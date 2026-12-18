import type { Ask, AskBatch, AskBatchResult, DeviceAuthView, StopRecord, Task } from "@switchboard/protocol";
import { IN_FLIGHT, TERMINAL } from "./task-status.ts";
import { askIdBase, stopAskId } from "./asks.ts";
import { reduceStops, stopKey } from "./stops.ts";
import { isAwsSessionStop } from "./aws-session.ts";

/**
 * SSO logins and refused deploys across Tasks (docs/design/asks.md): each Task stopped on one of them shows once in
 * a batch of its kind, so one login or one approval moves them all. A batch only bundles the questions — each stop stays
 * its own question, answered or folded as before (dedupeAsks).
 */

/** A permission stop is a deploy when its op or target (lower-cased) has one of these. A fixed list, not a setting. */
export const DEPLOY_WORDS = ["promote", "昇格", "sam deploy", "cloudformation", "changeset", "変更セット", "iam", "deploy", "配置"];

export type BatchKind = AskBatch["kind"];

/** sso = an SSO login wait, deploy = a deploy the runner refused, aws = a Bedrock Task's lost AWS session; null = neither, or resolved. */
export function batchKindOf(s: Pick<StopRecord, "id" | "work" | "reason" | "op" | "target" | "state">): BatchKind | null {
  if (s.state === "resolved") return null;
  if (s.reason === "auth") return isAwsSessionStop(s) ? "aws" : "sso";
  if (s.reason !== "permission") return null;
  const text = `${s.op} ${s.target}`.toLowerCase();
  return DEPLOY_WORDS.some((w) => text.includes(w)) ? "deploy" : null;
}

/** A Task that runs a turn, waits on a tool approval (a turn sent now would end it as denied), or was stopped, waits on no batch. */
const NOT_WAITING = new Set<Task["status"]>([...IN_FLIGHT, "aborted"]);

/** Right before an AWS resume is handed over: the Task still waits in its runner's aws batch (as `approvalBatches` picks it). */
export function awsStillWaiting(task: Task | null | undefined, records: StopRecord[], runner: string): boolean {
  if (!task || NOT_WAITING.has(task.status) || task.shadowOf) return false;
  const newest = waitingStop(records);
  return !!newest && batchKindOf(newest.stop) === "aws" && newest.stop.target === runner;
}

/**
 * The Task's newest stop (by when it stopped) when it waits on the person: open (waiting / exhausted — not one retrying
 * by itself) and not answered since it stopped. Only an answer the daemon saw counts (`seq:`, as `reduceStops`: a reply of
 * the person's answers the stops its `answers` names — every open stop of its Task for one typed in its conversation, the
 * approved stop's series for a deploy batch approval, tasks/sending.ts `send`); a runner's pointer to a comment does not, and a stop
 * again at the same place carries the earlier answer given to a stop with the same grant (`recordStop`), older than the stop. A newer stop of any kind, even
 * resolved, means the Task went on past it.
 */
function waitingStop(records: StopRecord[]): { stop: StopRecord; at: number } | null {
  const newest = eachStop(records).at(-1);
  if (!newest) return null;
  const { stop: r, stoppedAt } = newest;
  const answered = !!r.answer && r.answer.ref.startsWith("seq:") && r.answer.at >= stoppedAt;
  return (r.state === "waiting" || r.state === "exhausted") && !answered ? newest : null;
}

/**
 * Each stop's newest record, when it first stopped (`at`) and when it last did (`stoppedAt`: its newest record that did not
 * only add an answer — the runner reporting it again), oldest stop first.
 */
function eachStop(records: StopRecord[]): { stop: StopRecord; at: number; stoppedAt: number }[] {
  const out = new Map<string, { stop: StopRecord; at: number; stoppedAt: number }>();
  for (const r of [...records].sort((a, b) => a.at - b.at)) {
    const had = out.get(r.id);
    const answerOnly = !!had && r.answer?.ref !== had.stop.answer?.ref;
    out.set(r.id, { stop: r, at: had?.at ?? r.at, stoppedAt: answerOnly ? had.stoppedAt : r.at });
  }
  return [...out.values()].sort((a, b) => a.at - b.at);
}

/**
 * The version of the Task's waiting stop: its id as a question (`stop:<series>@<time its op, reason and grant took their
 * present form>`, which moves with the stop even when the list folds the stop into a check) and its series key. null =
 * the Task waits on no stop.
 */
function stopVersion(records: StopRecord[]): { stopId: string; key: string } | null {
  const newest = waitingStop(records);
  if (!newest) return null;
  const key = stopKey(newest.stop);
  const summary = reduceStops(records).find((x) => x.key === key);
  return summary ? { stopId: stopAskId(summary), key } : null;
}

/**
 * The batches of these Tasks' stop records (each Task's own): per Task its newest stop, when it waits on the person and is
 * sso / deploy (outcome `needs_action`) or aws (any outcome: its turn ended on the lost session); per kind one batch, oldest Task
 * first, none for a kind with no Task; aws is one batch per runner (`batch:aws:<runner>`). A shadow waits on nothing either.
 * `asks` = the questions as listed, for the one each Task shows as (its stop, or the check it folded into). A Task's
 * `askId` is that listed question's id itself — the version the person sees, which an approval is checked against
 * (`BatchAnswers`) — so a Task whose deploy stop is tied to no listed question is in no batch: it shows as its own card or
 * not at all. A login (sso) is checked against no id: such a Task stays in its batch, under its stop's id without the time.
 * `stopId` = the stop's own version (`stopVersion`), the one a deploy approval is checked against right before it is handed over.
 */
export function approvalBatches(entries: { task: Task; records: StopRecord[] }[], asks: Ask[]): AskBatch[] {
  const lists: Record<"sso" | "deploy", AskBatch["asks"]> = { sso: [], deploy: [] };
  // aws: one batch per runner (its login is the runner's), in the order its first Task came
  const aws = new Map<string, AskBatch["asks"]>();
  for (const { task, records } of [...entries].sort((a, b) => a.task.createdAt - b.task.createdAt)) {
    // not running, not an approval waiting on a tool, not stopped by the person, not a shadow
    if (NOT_WAITING.has(task.status) || task.shadowOf) continue;
    const newest = waitingStop(records);
    const kind = newest ? batchKindOf(newest.stop) : null;
    if (!newest || !kind) continue;
    // the person is wanted when the Task's outcome says so (written from its stop records); the stop only says which batch.
    // An AWS session's loss is an error end (outcome failed), so it is read from its stop alone
    if (kind !== "aws" && task.outcome !== "needs_action") continue;
    // the stop's question as listed, found by its id up to the time (the list knows when the stop took its present content)
    const id = askIdBase(stopAskId({ key: stopKey(newest.stop), contentAt: 0 }));
    const shown = asks.find((a) => a.kind === "stop" && a.task?.id === task.id && askIdBase(a.id) === id) ?? asks.find((a) => a.task?.id === task.id && a.state === "open" && (a.kind === "stop" || a.kind === "check"));
    // an approval is checked against the listed id (deploy); a login is asked of every Task that waits for it, listed or not
    if (!shown && kind === "deploy") continue;
    const item = { askId: shown?.id ?? id, stopId: stopVersion(records)?.stopId ?? id, taskId: task.id, title: task.title, workspaceId: task.workspaceId, op: newest.stop.op, at: newest.at };
    if (kind === "aws") {
      const runner = newest.stop.target;
      aws.set(runner, [...(aws.get(runner) ?? []), item]);
    } else lists[kind].push(item);
  }
  const plain = (["sso", "deploy"] as const).filter((k) => lists[k].length > 0).map((k) => ({ id: `batch:${k}` as const, kind: k, asks: lists[k], runner: null, awsLogin: null, awsCommand: false, loggingIn: null, deviceAuth: null }));
  const perRunner = [...aws].map(([runner, asks]) => ({ id: `batch:aws:${runner}` as const, kind: "aws" as const, asks, runner, awsLogin: null, awsCommand: false, loggingIn: null, deviceAuth: null }));
  return [...plain, ...perRunner];
}

/** What the SSO batch's one Task is sent: it logs in for all of them (the runners share the host's SSO cache, docs/design/device-auth.md). */
export const SSO_RESUME_TEXT = "利用者がまとめてログインを始めました。device-auth で SSO にログインしてから続けてください。";
/** What the others are sent once that Task went on. */
export const SSO_REST_TEXT = "ほかの Task で SSO のログインが済みました。続けてください。";
/** What a Task the person chose in the deploy batch is sent: the person's approval of its own operation, nothing more. */
export const deployApprovedText = (op: string) => `利用者が ${op} を承認しました。続けてください。`;

export interface BatchDeps {
  /** `answers` = which of the Task's stops the reply answers, `going` = the last check right before the hand-over (throws to stop it). */
  send: (taskId: string, text: string, opts: { answers?: (s: StopRecord) => boolean; going?: () => void }) => Promise<unknown>;
  task: (taskId: string) => Task | null;
  stopRecords: (taskId: string) => StopRecord[];
  /** The batches as GET /api/asks lists them now (decorated). */
  batches: () => Promise<AskBatch[]>;
  deviceAuth: (taskId: string) => DeviceAuthView | null;
  /** The person pressed the login (or approved the deploy) for this Task: it may show its code (device-auth.ts). Not called for the rest of the SSO batch. */
  arm: (taskId: string) => void;
}

type Answered = { status: number; body: AskBatchResult | { error: string; batch?: AskBatch | null; sent?: string[] } };

/** A chosen Task's stop is not the version the screen showed, found right before the approval was handed to it. */
class StopMoved extends Error {}

/**
 * The answers to a batch. sso: one click sends the batch's oldest Task on to log in, and once its turn ends
 * without a new login stop the rest are sent on. A background process left (`device-auth` runs behind the turn until
 * the person has logged in) is still the login going on, so the wait covers it too — the wait is `pendingSso`, memory only (a restart forgets it;
 * the rest stay in the batch, and one more click starts again). deploy: each Task the person chose is sent its approval
 * once; the others wait. The approval comes with the ids the screen showed for the chosen Tasks: the listed question's
 * (`askIds`) and the stop's own version (`stopIds`, which moves with the stop's operation even where the list folds it into
 * a check). A chosen Task that is not in the batch now, or whose ids are others (its stop was reported again with another
 * operation or grant since the screen was drawn), was not seen as it is — nothing is sent to any Task, and the answer is
 * 409 with the batch now. Each send checks its Task's stop version again right before the hand-over: one that moved while
 * the Tasks before it were sent gets nothing, the rest are not sent, and the 409 carries who was already sent (`sent`; that
 * approval was of the version seen). The reply answers only the approved stop's series, the Task's other stops stay open.
 * Nothing is saved as a policy, and nothing is sent that the person did not press.
 */
export class BatchAnswers {
  /** `at` = when `first` was sent on: a login stop reported from then on (not the answer the send itself wrote) is a new one. */
  pendingSso: { first: string; rest: string[]; at: number } | null = null;
  /** One answer at a time: each reads the batch after the one before sent its turns, so a Task is sent once. */
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private deps: BatchDeps) {}

  /** `screen` = the press came in as the screen's (routes/asks.ts): only then is it the person's signal. */
  answer(id: string, taskIds: string[] | undefined, askIds: string[] | undefined, stopIds: string[] | undefined, screen = false): Promise<Answered> {
    const run = this.queue.then(() => this.answerNow(id, taskIds, askIds, stopIds, screen));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async answerNow(id: string, taskIds: string[] | undefined, askIds: string[] | undefined, stopIds: string[] | undefined, screen: boolean): Promise<Answered> {
    const batch = (await this.deps.batches()).find((b) => b.id === id);
    if (id === "batch:sso") {
      if (this.pendingSso && !this.dropIfGone()) return { status: 200, body: { sent: [], already: true, batch: batch ?? null } };
      if (!batch || batch.asks.length === 0) return { status: 409, body: { error: "SSO のログイン待ちの Task はもうありません" } };
      const [first, ...rest] = batch.asks.map((a) => a.taskId);
      const p = (this.pendingSso = { first: first!, rest, at: Date.now() });
      // the press is the person's signal: the one Task sent to log in may show its code; the rest, sent on later, do not
      if (screen) this.deps.arm(first!);
      try {
        // the press carries no grant: it answers the stops that show none, and a stop showing a grant stays the person's question
        await this.deps.send(first!, SSO_RESUME_TEXT, { answers: (s) => !s.grant });
      } catch (e) {
        if (this.pendingSso === p) this.pendingSso = null;
        return { status: 500, body: { error: `続きを送れませんでした: ${String((e as Error).message ?? e)}` } };
      }
      return { status: 200, body: { sent: [first!], already: false, batch: (await this.deps.batches()).find((b) => b.id === id) ?? null } };
    }
    if (id !== "batch:deploy") return { status: 400, body: { error: `unknown batch: ${id}` } };
    if (!taskIds?.length) return { status: 400, body: { error: "承認する Task を選んでください" } };
    // what is approved is what the screen showed, by id: without the ids nothing is
    if (!askIds) return { status: 400, body: { error: "画面に出ていた問いの id（askIds）が要ります" } };
    if (!stopIds) return { status: 400, body: { error: "画面に出ていた停止の id（stopIds）が要ります" } };
    if (!batch) return { status: 409, body: { error: "配備の承認待ちの Task はもうありません" } };
    const chosen = taskIds.map((t) => batch.asks.find((a) => a.taskId === t));
    // a chosen Task that left the batch (answered or resolved elsewhere) was not seen as it is now
    if (chosen.some((a) => !a)) return { status: 409, body: { error: "問いが新しくなりました", batch } };
    // every chosen Task is checked before anything is sent: one whose question or stop is not the one seen stops them all
    const seen = new Set(askIds);
    const seenStops = new Set(stopIds);
    if (chosen.some((a) => !seen.has(a!.askId) || !seenStops.has(a!.stopId))) return { status: 409, body: { error: "問いが新しくなりました", batch } };
    const sent: string[] = [];
    for (const a of new Set(chosen)) {
      // the stop's version is read again right before the hand-over (what `send` waits for comes before it): the approval
      // answers this stop's series only
      const key = stopVersion(this.deps.stopRecords(a!.taskId))?.key ?? null;
      // the person approved this Task's operation: a login it needs for it may show its code
      if (screen) this.deps.arm(a!.taskId);
      try {
        await this.deps.send(a!.taskId, deployApprovedText(a!.op), {
          answers: (s) => key !== null && stopKey(s) === key,
          going: () => {
            if (stopVersion(this.deps.stopRecords(a!.taskId))?.stopId !== a!.stopId) throw new StopMoved();
          },
        });
      } catch (e) {
        if (!(e instanceof StopMoved)) throw e;
        return { status: 409, body: { error: "問いが新しくなりました", batch: (await this.deps.batches()).find((b) => b.id === id) ?? null, sent } };
      }
      sent.push(a!.taskId);
    }
    return { status: 200, body: { sent, already: false, batch: (await this.deps.batches()).find((b) => b.id === id) ?? null } };
  }

  /**
   * A Task's turn ended, or its last background process is gone: when it is the one sent to log in and it is finished
   * (done, error, aborted), the wait is over. It went on (done, no login stop since it was sent) → the rest still in the
   * batch are sent on; still stopped on the login, or failed → nothing (they stay). While background processes are left
   * (`background`, or `running` again for their notification) the wait stays: `device-auth` runs behind the turn until the
   * person has logged in, and the rest are not sent on before; the empty background calls this again. `stopped` = the
   * login did not finish, whatever the Task does next: its background processes went with the runner (it exited, or was
   * closed), or its turn ended failed (a notification may start the next turn before the judgment reads the status). The
   * wait is over and nothing is sent (the rest stay in the batch).
   */
  async turnEnded(taskId: string, stopped = false): Promise<string[]> {
    const p = this.pendingSso;
    if (!p || p.first !== taskId) return [];
    if (stopped) {
      this.pendingSso = null;
      return [];
    }
    // one judgment at a time, after the answers before it: a turn's end and an empty background that come together judge once
    const run = this.queue.then(() => this.judgeLogin(p, taskId));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /**
   * The rest are read first; everything after is decided at once, against the state as it is then: the wait still the
   * same (no lost background, no other judgment, no drop meanwhile), the Task finished (a background mark that came after
   * its turn's end puts it back to `background`: the wait stays), and no login stop since it was sent. The wait is taken
   * before the sends, so nothing else sends on from it.
   */
  private async judgeLogin(p: NonNullable<BatchAnswers["pendingSso"]>, taskId: string): Promise<string[]> {
    const batches = await this.deps.batches();
    if (this.pendingSso !== p) return [];
    const status = this.deps.task(taskId)?.status;
    if (status && !TERMINAL.has(status)) return [];
    // the batch says who logs in until the rest are sent: the screen reads it again only while it does
    this.pendingSso = null;
    if (status !== "done" || loginStopSince(this.deps.stopRecords(taskId), p.at)) return [];
    const waiting = new Set(batches.find((b) => b.id === "batch:sso")?.asks.map((a) => a.taskId) ?? []);
    const sent: string[] = [];
    for (const t of p.rest.filter((x) => waiting.has(x))) {
      // one that fails to send stays in the batch; the others still go on
      await this.deps.send(t, SSO_REST_TEXT, { answers: (s) => !s.grant }).then(() => sent.push(t), () => {});
    }
    return sent;
  }

  /**
   * The Task sent to log in was stopped (aborted, or failed) without a turn's end or an empty background telling this —
   * an abort of its reply still queued for a slot, say: the wait is over, and the rest stay in the batch. true = dropped.
   */
  private dropIfGone(): boolean {
    const p = this.pendingSso;
    if (!p) return false;
    // only a stop since it was sent: a Task that had failed before the click is the one being sent on, not one stopped
    const t = this.deps.task(p.first);
    if (t && ((t.status !== "aborted" && t.status !== "error") || t.statusAt < p.at)) return false;
    this.pendingSso = null;
    return true;
  }

  /** The batches with the SSO login going on: who logs in and its device code (kept while that Task's turn runs). */
  decorate(batches: AskBatch[]): AskBatch[] {
    this.dropIfGone();
    const p = this.pendingSso;
    if (!p) return batches;
    const loggingIn = { taskId: p.first, title: this.deps.task(p.first)?.title ?? p.first };
    const sso = batches.find((b) => b.id === "batch:sso") ?? { id: "batch:sso" as const, kind: "sso" as const, asks: [], runner: null, awsLogin: null, awsCommand: false, loggingIn: null, deviceAuth: null };
    const asks = sso.asks.filter((a) => a.taskId !== p.first);
    return [{ ...sso, asks, loggingIn, deviceAuth: this.deps.deviceAuth(p.first) }, ...batches.filter((b) => b.id !== "batch:sso")];
  }
}

/**
 * A login stop reported from `since` on (a new one, or the same one again — a record that only adds an answer, as the send
 * writes, is not a report) that is not resolved.
 */
const loginStopSince = (records: StopRecord[], since: number) => eachStop(records).some(({ stop: r, stoppedAt }) => r.reason === "auth" && stoppedAt >= since && r.state !== "resolved");

const KIND_TITLE: Record<BatchKind, string> = { sso: "SSO のログイン待ち", deploy: "配備の承認待ち", aws: "AWS セッションの切れ" };

/**
 * The questions the work went on from with their recommendation that the person has not looked at yet, counted per
 * Workspace on one line (the most first, then by name): `推奨で進行中: switchboard 4 / other-repo 3`. A Workspace with
 * none is left out; null = none at all. Counted from the list 判断待ち shows, never read again.
 */
export function proceedingLine(asks: Ask[]): string | null {
  const by = new Map<string, number>();
  for (const a of asks) if (a.proceeding && a.state === "open") by.set(a.workspace?.name ?? "不明", (by.get(a.workspace?.name ?? "不明") ?? 0) + 1);
  if (by.size === 0) return null;
  return `推奨で進行中: ${[...by].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])).map(([name, n]) => `${name} ${n}`).join(" / ")}`;
}

/**
 * The once-a-day note of the batches still waiting (approval-window): its title has the count, its body a line per
 * Task under its batch, after the line of the questions going on by their recommendation when there are some. null =
 * no batch waits (no note: those questions wait on no one, so they alone make no notice for the person).
 */
export function approvalWindowNote(batches: AskBatch[], asks: Ask[] = []): { title: string; body: string } | null {
  const shown = batches.filter((b) => b.asks.length > 0);
  const n = shown.reduce((k, b) => k + b.asks.length, 0);
  if (n === 0) return null;
  const body = [...[proceedingLine(asks)].filter((l) => l !== null), ...shown.map((b) => [`${KIND_TITLE[b.kind]}（${b.asks.length} 件）`, ...b.asks.map((a) => `- ${a.title} — ${a.op}`)].join("\n"))].join("\n\n");
  return { title: `SSO・配備の承認待ち: ${n}`, body };
}

/** The line of an approval-window firing: the note's title and the proceeding line, `待ちなし` only when there is neither. */
export function approvalWindowLine(batches: AskBatch[], asks: Ask[]): string {
  return [approvalWindowNote(batches)?.title, proceedingLine(asks)].filter((l) => !!l).join(" / ") || "待ちなし";
}
