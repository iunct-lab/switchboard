/**
 * The conductor's patrol: after the look for nudges, when one is due, one read-only turn outside its conversation reads
 * what moved and writes what it makes of it there (`conduct.patrol`). What it writes is recorded and nothing else: no
 * Task is started or told, no question answered, nothing permitted.
 */
import type { Ask, Backlog, ConductOp, PatrolState } from "@switchboard/protocol";
import { quietAsk } from "../asks-holds.ts";
import { heldOf, isRetry, patrolDue, patrolNext, morningOf, parsePatrol, patrolPrompt, refusedBefore, settleProposals, type Judge, type PatrolChange } from "../conductor-patrol.ts";
import { rulesOf } from "../conductor-rules.ts";
import { patrolsOf } from "../conductor-context.ts";
import type { Db } from "../db.ts";
import type { NudgeRow } from "../db/nudges.ts";
import { ledgerRowFor } from "../pricing.ts";
import { runSuggestionTurn } from "../suggest-llm.ts";
import { conductorRun, ensureConductor } from "./conductor.ts";
import { hiddenNow, lookForNudges, raiseQuiet, shownNudges } from "./conductor-nudges.ts";
import { judgeProposal, refusalOf, type ProposalCtx } from "./conductor-proposals.ts";
import { returnOf } from "./conductor-returns.ts";
import { watchNow } from "./conductor-watch.ts";
import type { ServerContext } from "./context.ts";

const TIMEOUT_MS = 180_000;
const REPLY_CHARS = 300;
/** What the row holds until the turn ends: a patrol the daemon stopped under is a failed one. */
const CUT_OFF = "見回りの途中でデーモンが止まりました";
const DAY_MS = 24 * 3600_000;

type Context = Pick<ServerContext, "db" | "cfg" | "tasks" | "adapterMap" | "choiceOf" | "autoRunner" | "settings" | "opts" | "judgeStop" | "pricingTable" | "readModel" | "loginKindOf" | "lastAsks" | "watch" | "broadcast"> & ProposalCtx;

/** The stored Issue a stage proposal is about, from the backlog read before the turn (null: none of that workspace and number). */
const itemOf = (backlog: Backlog, op: ConductOp) => (op.op === "stage" ? (backlog.items.find((i) => i.workspaceId === op.workspaceId && i.number === op.issue) ?? null) : null);

/** The judgement of the proposals on the backlog and the questions the patrol read: nothing is read again. */
const judgeOn = (sc: Context, got: { asks: Ask[]; backlog: Backlog }): Judge => (op) => judgeProposal(sc, op, itemOf(got.backlog, op), got.asks);

/** The labels of the stages that can start on a PBI now, by the same judgement (`refusalOf`), memoized for one patrol. */
const startsOn = (sc: Context, got: { backlog: Backlog }) => {
  const memo = new Map<string, string[]>();
  const labels = { advance: "進める", check: "確かめる", close: "閉じる" } as const;
  return (workspaceId: string, number: number): string[] => {
    const key = `${workspaceId}#${number}`;
    const known = memo.get(key);
    if (known) return known;
    const item = itemOf(got.backlog, { op: "stage", workspaceId, issue: number, do: "advance", text: "" });
    const found = (["advance", "check", "close"] as const).filter((doing) => refusalOf(sc, { op: "stage", workspaceId, issue: number, do: doing, text: "" }, item) === null).map((doing) => labels[doing]);
    memo.set(key, found);
    return found;
  };
};

/** One patrol at a time, and one look at a time before it. */
const patrolling = new WeakSet<Db>();
const looking = new WeakSet<Db>();

/** The look for nudges, then the patrol when one is due: the patrol is given what that look told. */
export async function lookAndPatrol(sc: Context & Parameters<typeof lookForNudges>[0]): Promise<void> {
  if (looking.has(sc.db)) return;
  const clock = () => sc.opts.patrolNow?.() ?? Date.now();
  looking.add(sc.db);
  try {
    await lookForNudges(sc, clock());
  } finally {
    looking.delete(sc.db);
  }
  // timed now, not from before the look: other work ran while it read the questions.
  // not awaited: the looks go on while a patrol's turn runs
  void patrol(sc, clock()).catch((e) => console.error(`[conductor] patrol: ${String((e as Error)?.message ?? e)}`));
}

export async function patrol(sc: Context, now: number): Promise<void> {
  const got = sc.lastAsks;
  // with no look there is nothing to read: a daemon that looks for no nudges patrols none
  if (!sc.opts.backlogAutoImport || !got || patrolling.has(sc.db) || sc.judgeStop.signal.aborted) return;
  const settings = sc.settings().conductor;
  const last = sc.db.lastPatrol();
  const empty = { retry: false, session: null, runner: null, changes: 0, wrote: false, error: null };
  if (!last) return void sc.db.addPatrol({ ...empty, at: now, morning: now >= morningOf(now, settings.morningAt) });
  const lastMorning = sc.db.lastMorning();
  const due = patrolDue({ last, lastMorning, now, settings });
  if (!due) return;
  const morning = due === "morning";
  const retry = isRetry(last, morning, now);
  raiseQuiet(sc, now, settings.quietMs, got.asks);
  // from the last that did not fail, so a failure loses nothing; the morning sums up since the morning before
  const since = morning ? Math.max(sc.db.lastMorning({ ok: true })?.at ?? 0, now - DAY_MS) : (sc.db.lastPatrol({ ok: true })?.at ?? 0);
  // the morning is given what a rule keeps for it
  const shown = new Set(shownNudges(sc.db, morning).map((n) => n.id));
  const hidden = hiddenNow(sc.db, morning);
  // a morning reaches back over the patrols of the day: what one of them was given of a quiet question is not given again,
  // unless a rule kept it from them
  const told = morning ? (sc.db.lastPatrol({ ok: true })?.at ?? 0) : 0;
  const quiet = new Set(got.asks.filter(quietAsk).map((a) => a.id));
  const hiddenThen = hiddenNow(sc.db);
  const again = (n: NudgeRow) => n.raisedAt <= told && n.askId !== null && quiet.has(n.askId) && !hiddenThen(n);
  const moved = sc.db.nudgesSince(since + 1).filter((n) => n.raises > 0 && n.goneAt === null && (n.doneAt !== null ? !hidden(n) : shown.has(n.id)) && !again(n));
  if (!morning && !moved.length) return void sc.db.addPatrol({ ...empty, at: now, morning, retry });
  const choice = sc.choiceOf("conductor");
  const start = sc.autoRunner(choice.runner);
  // at its limit: nothing is recorded, and a later look makes it
  if (start.held || start.runner !== choice.runner) return;

  patrolling.add(sc.db);
  const id = sc.db.addPatrol({ ...empty, at: now, morning, retry, runner: choice.runner, changes: moved.length, error: CUT_OFF });
  let session: string | null = null;
  try {
    const run = conductorRun(sc);
    const conductor = ensureConductor(sc);
    const events = sc.db.listEvents(conductor.id);
    const judge = judgeOn(sc, got);
    const prompt = patrolPrompt({
      morning,
      now,
      watch: watchNow(sc, now),
      changes: moved.map((n) => changeOf(sc.db, n, now)),
      asks: got.asks,
      workspaces: sc.db.listWorkspaces(),
      said: patrolsOf(events).at(-1)?.text ?? null,
      rules: rulesOf(sc.db),
      startable: startsOn(sc, got),
      held: heldOf(refusedBefore(events), judge),
      maxBytes: settings.situationBytes,
    });
    const text = await runSuggestionTurn(
      {
        adapter: sc.adapterMap.get(run.runner)!,
        cwd: run.cwd,
        model: run.model ?? undefined,
        effort: run.effort ?? undefined,
        permissionMode: run.permissionMode,
        onUsage: (ev, used) => {
          session = used;
          if (!sc.judgeStop.signal.aborted) sc.db.insertLedger(ledgerRowFor(sc.pricingTable(), sc.readModel, { id: conductor.id, runner: run.runner, model: ev.model ?? run.model }, ev, Date.now(), { session: used, login: sc.loginKindOf(run.runner) }));
        },
        log: (m) => console.warn(m),
      },
      prompt,
      AbortSignal.any([sc.judgeStop.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    );
    if (sc.judgeStop.signal.aborted) return;
    const { say, proposals } = parsePatrol(text);
    sc.db.sqlite.transaction(() => {
      if (say) {
        // judged before it is written: what cannot start is not offered, and what is told as blocked says what stops it
        const settled = settleProposals(proposals, judgeOn(sc, got), refusedBefore(sc.db.listEvents(conductor.id)));
        sc.tasks.record(conductor.id, { t: "conduct.patrol", morning, text: say, proposals: settled.proposals, ...(settled.blocked.length ? { blocked: settled.blocked } : {}) });
      }
      sc.db.endPatrol(id, { session, wrote: !!say, error: null });
    })();
  } catch (e) {
    // the daemon is stopping: the database may be closed, and the row already says it was cut off
    if (sc.judgeStop.signal.aborted) return;
    console.warn(`[conductor] patrol failed: ${String((e as Error)?.message ?? e)}`);
    sc.db.endPatrol(id, { session, wrote: false, error: String((e as Error)?.message ?? e).slice(0, 300) });
  } finally {
    patrolling.delete(sc.db);
  }
}

/** A nudge as a patrol is told of it: with the Task's own words where the person asked for the work, or it failed. */
function changeOf(db: Db, n: NudgeRow, now: number): PatrolChange {
  const task = n.taskId !== null && (n.kind === "failed" || (n.kind === "done" && !n.auto)) ? db.getTask(n.taskId) : null;
  const reply = task ? (returnOf(db, task, 0, now)?.text ?? "") : "";
  return { kind: n.kind, title: n.title, detail: n.detail, auto: n.auto, raises: n.raises, done: n.doneAt !== null, taskId: n.taskId, askId: n.askId, workspaceId: n.workspaceId, reply: [...reply].slice(0, REPLY_CHARS).join("") };
}

/** For the screen. `nextAt` null: this daemon starts no patrol, or has not looked yet. */
export function patrolState(sc: Pick<ServerContext, "db" | "settings" | "opts" | "afterTimer">): PatrolState {
  const last = sc.db.lastPatrol();
  if (!last) return { lastAt: null, nextAt: null, error: null };
  const running = patrolling.has(sc.db);
  const now = sc.opts.patrolNow?.() ?? Date.now();
  // the one under way has not failed
  const nextAt = sc.afterTimer && sc.opts.backlogAutoImport ? patrolNext({ last: running ? { ...last, error: null } : last, lastMorning: sc.db.lastMorning(), now, settings: sc.settings().conductor }) : null;
  return { lastAt: last.at, nextAt, error: running ? null : last.error };
}
