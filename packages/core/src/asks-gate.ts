import type { Ask, Job, Task } from "@switchboard/protocol";
import { taskLane } from "@switchboard/protocol";
import { answersOf, lastReplyOf, unanswered } from "./asks.ts";

/** The id prefix of a question made from a Task's merge verdict: `gate:<taskId>@<job id>`. */
export const GATE_PREFIX = "gate:";

export interface GateAskInput {
  /** The Tasks to look at (the ones that may need the person). */
  tasks: Task[];
  /** The questions already built: an open one of the person's on the same Task and PR makes this one needless. */
  asks: Ask[];
  /** The newest merge verdict (gate job with a result) of each Task id. */
  lastGate: (taskIds: string[]) => Map<string, Job>;
  /** The head the app stored of an open PR of the Task's workspace; null = not stored, not open, or another repository's. */
  prHead: (workspaceId: string, repo: string, pr: number) => string | null;
  workspaceName: (id: string) => string | null;
  lastReply: (taskId: string) => string | null;
}

/** The merge sentence the question's choice grants. */
export const mergeSentence = (pr: number) => `PR #${pr} をマージしてよい`;

export interface Verdict { pr: number; reasons: string[]; heads: Array<{ pr: number; head: string }> }

/**
 * What a gate job's result says when the verdict stopped to ask (`verdict: "stop"`, a kind in `ask`): the PR it was run for, its `[聞く]` reasons,
 * and the head judged of each PR it covers (a stack's verdict has an entry for each PR, as `gateRecordsOf` reads it). null = it asked nothing.
 */
export function askedVerdict(j: Job): Verdict | null {
  const g = (j.result as { gate?: { head?: unknown; verdict?: unknown; ask?: unknown; reasons?: unknown; stack?: unknown } } | null)?.gate;
  if (!g || g.verdict !== "stop" || j.pr <= 0) return null;
  const strs = (x: unknown) => (Array.isArray(x) ? x.filter((k): k is string => typeof k === "string") : []);
  let asked = strs(g.ask).length > 0;
  const heads: Verdict["heads"] = [];
  if (Array.isArray(g.stack)) {
    for (const e of g.stack as Array<{ pr?: unknown; head?: unknown; ask?: unknown }>) {
      if (typeof e?.pr !== "number" || typeof e.head !== "string") return null;
      if (strs(e.ask).length) asked = true;
      heads.push({ pr: e.pr, head: e.head.toLowerCase() });
    }
    if (!heads.some((h) => h.pr === j.pr)) return null;
  } else if (typeof g.head === "string") heads.push({ pr: j.pr, head: g.head.toLowerCase() });
  if (!asked || !heads.length) return null;
  return { pr: j.pr, reasons: strs(g.reasons).filter((r) => r.startsWith("[聞く]")), heads };
}

/**
 * A question for each Task that needs the person ({@link taskLane} `needs`) whose newest merge verdict stopped to ask ([聞く]) and that has no
 * open question of the person's of its own on the same PR. Its one choice grants `PR #<n> をマージしてよい` as a stop's grant does, so the grant is
 * recorded from the person's answer with the head read then. It is made only from the app's record of the verdict, and only while every PR the
 * verdict judged still has, in the app's stored read, the head it judged: a head that moved, or one not stored, makes no question. Nothing is
 * stored: it is made each time, and `replyAsks` leaves the Task's "返事待ち" line out for it.
 */
export function gateAsks(input: GateAskInput): Ask[] {
  const candidates = input.tasks.filter((t) => t.archivedAt === null && (t.machine ?? null) === null && t.workspaceId && taskLane(t) === "needs");
  if (!candidates.length) return [];
  const last = input.lastGate(candidates.map((t) => t.id));
  const open = input.asks.filter((a) => a.needs === "person" && (a.state === "open" || a.state === "held"));
  const out: Ask[] = [];
  for (const t of candidates) {
    const job = last.get(t.id);
    const v = job && askedVerdict(job);
    if (!job || !v) continue;
    const sentence = mergeSentence(v.pr);
    if (open.some((a) => a.task?.id === t.id && (a.place?.pr === v.pr || a.grant === sentence || a.grants.includes(sentence)))) continue;
    if (!v.heads.every((h) => input.prHead(t.workspaceId!, job.repo, h.pr)?.toLowerCase() === h.head)) continue;
    const choice = `マージしてよい — 許可: ${sentence}`;
    const ask: Ask = {
      ...unanswered,
      id: `${GATE_PREFIX}${t.id}@${job.id}`,
      kind: "check",
      needs: "person",
      state: "open",
      at: job.endedAt ?? job.startedAt,
      changedAt: t.updatedAt,
      workspace: { id: t.workspaceId!, name: input.workspaceName(t.workspaceId!) ?? t.workspaceId! },
      pbi: null,
      issue: null,
      task: { id: t.id, title: t.title, stageIssue: t.stage?.issue ?? null },
      reason: "マージ判定",
      question: [`PR #${v.pr} をマージしてよいか`, ...v.reasons].join("\n"),
      choices: [choice],
      grants: [sentence],
      place: { text: `PR #${v.pr}`, pr: v.pr, reasons: v.reasons, diff: null },
      recommendation: null,
      next: `Task「${t.title}」の続き`,
      source: { label: "マージ判定の記録", url: null, taskId: t.id },
      route: "task",
      conditions: [],
      lastReply: lastReplyOf(input.lastReply(t.id)),
    };
    out.push({ ...ask, answers: answersOf(ask) });
  }
  return out;
}
