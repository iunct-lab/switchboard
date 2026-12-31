import type { Ask, Task } from "@switchboard/protocol";
import { taskLane } from "@switchboard/protocol";
import { answersOf, lastReplyOf, REPLY_SOURCE_LABEL, safeRecommendation, safeReplyChoices, unanswered, type SummaryAsk } from "./asks.ts";

export { safeReplyChoices };

/** The id prefix of a question made for a Task that needs the person and has no recorded question: `reply:<taskId>@<statusAt>`. */
export const REPLY_PREFIX = "reply:";

export interface ReplyAskInput {
  /** The Tasks to look at (all that need the person, and the stage Tasks that may have taken one over). */
  tasks: Task[];
  /** The questions already built: the person's open and held ones count as this Task's question. */
  asks: Ask[];
  /** The key of a Task's last stop series (`lastStopMark`); null = it has no stop record. */
  markKey: (t: Task) => string | null;
  /** A Task's last reply (the newest `session.end`'s summary). */
  lastReply: (taskId: string) => string | null;
  workspaceName: (id: string) => string | null;
  /** The question, choices, background and recommendation read from a Task's last reply (the summary's `ask`, while that reply is the Task's last word); null = none. */
  summaryAsk: (taskId: string) => SummaryAsk | null;
}

/**
 * A line for each Task that needs the person ({@link taskLane} `needs`) and has no question of its own: no open or held
 * question for the person on its own id, or on its stage Issue, and no newer stage Task of that Issue that took it over.
 * The question is the one read from the last reply (with its choices, and its background and recommendation where written) when there is one, else the one-line reason the Task was judged by, or "返事待ち". Nothing is stored: it is made each time, and the
 * reply goes to the Task as any check's does. Tasks of one stop series are one line, the newest Task's. Archived Tasks and
 * another machine's Tasks make no line (the callers' lists are not all filtered on either).
 */
export function replyAsks(input: ReplyAskInput): Ask[] {
  const { tasks, asks } = input;
  // a confirmation before its 期日 stands for no Task: nobody can answer it yet, so the Task keeps its own line. One the
  // person put off (`later`) still stands for its Task: putting it off moves that row, and no new line takes its place
  const open = asks.filter((a) => a.needs === "person" && (a.state === "open" || a.state === "held") && a.deferred !== "due");
  const covered = (t: Task): boolean => {
    const n = t.workspaceId ? (t.stage?.issue ?? null) : null;
    return open.some((a) => {
      if (a.task?.id === t.id) return true;
      if (n === null || a.workspace?.id !== t.workspaceId) return false;
      return [a.pbi?.number, a.issue?.number, a.task?.stageIssue].includes(n);
    });
  };
  const handedOver = (t: Task): boolean => {
    const n = t.workspaceId ? (t.stage?.issue ?? null) : null;
    return n !== null && tasks.some((o) => o.id !== t.id && o.workspaceId === t.workspaceId && (o.stage?.issue ?? null) === n && o.createdAt > t.updatedAt);
  };
  const series = new Map<string, Task>();
  for (const t of tasks) {
    // the lane does not read these two: an archived Task is hidden, and another machine's Task cannot be replied to from here
    if (t.archivedAt !== null || (t.machine ?? null) !== null) continue;
    if (taskLane(t) !== "needs" || covered(t) || handedOver(t)) continue;
    const key = input.markKey(t) ?? `task:${t.id}`;
    const best = series.get(key);
    if (!best || t.updatedAt > best.updatedAt) series.set(key, t);
  }
  return [...series.values()].map((t) => {
    const read = input.summaryAsk(t.id);
    const ask: Ask = {
      ...unanswered,
      id: `${REPLY_PREFIX}${t.id}@${t.statusAt}`,
      kind: "check",
      needs: "person",
      state: "open",
      at: t.updatedAt,
      changedAt: t.updatedAt,
      workspace: t.workspaceId ? { id: t.workspaceId, name: input.workspaceName(t.workspaceId) ?? t.workspaceId } : null,
      pbi: null,
      issue: null,
      task: { id: t.id, title: t.title, stageIssue: t.stage?.issue ?? null },
      reason: t.status === "error" || t.outcome === "failed" ? "失敗" : "返事待ち",
      question: read?.question ?? t.judgedReason ?? "返事待ち",
      choices: read ? safeReplyChoices(read.choices) : [],
      background: read?.background ?? null,
      recommendation: read ? safeRecommendation(read) : null,
      next: `Task「${t.title}」の続き`,
      source: { label: read ? REPLY_SOURCE_LABEL : "Task の会話", url: null, taskId: t.id },
      route: "task",
      conditions: [],
      lastReply: lastReplyOf(input.lastReply(t.id)),
    };
    return { ...ask, answers: answersOf(ask) };
  });
}
