/**
 * The answers that decide what the app does: the `## 回答` comments this app wrote itself, read from its own record of
 * writing them (the comment operations), never from the comments a service holds. A comment anyone can write on the
 * service — or edit, or delete — is shown and read as material; it starts, resumes and answers nothing.
 */
import type { BacklogRecord, BacklogRepositoryKey } from "@switchboard/protocol";
import type { BacklogOperation } from "./db/backlog.ts";
import type { Db } from "./db.ts";
import { ANSWER_HEADING, type Comment } from "./backlog-comments.ts";

const isAnswer = (body: string) => body.trimStart().startsWith(ANSWER_HEADING);
/**
 * Whether an operation is an answer the app wrote: a comment whose words start with the answer heading, not one taken
 * back before it was sent or withdrawn (those are `done` with why). The one rule of what counts as the app's answer.
 */
export const isRecordedAnswer = (o: BacklogOperation): boolean => {
  const body = (o.payload as { body?: unknown } | null)?.body;
  return o.kind === "comment" && typeof body === "string" && isAnswer(body) && !(o.status === "done" && o.error !== null);
};

/**
 * The answers the app wrote, per Issue number, oldest first. `ops` = the repository's answer operations
 * (`Db.listBacklogAnswerOperations` with `ANSWER_HEADING`): the screen's, a saved policy's, the API's, and the ones a Task recorded from its
 * conversation — every writer inside the app. One taken back before it was sent, or withdrawn, is `done` with why and
 * is no answer. The words are the ones the app was given (`payload.body`), whatever the service's copy says now. The
 * time is the stored comment's (`sentAt`, by the comment's id) while that copy is there, so an answer keeps the time it
 * has always been known by; without the copy it is when the app took the answer.
 */
export function recordedAnswers(ops: BacklogOperation[], numberOf: (issueId: string) => number | undefined, sentAt: (commentId: string) => string | undefined): Map<number, Comment[]> {
  const out = new Map<number, Comment[]>();
  for (const o of ops) {
    if (!isRecordedAnswer(o)) continue;
    const body = (o.payload as { body: string }).body;
    const n = numberOf(o.issue);
    if (n === undefined) continue;
    const p = o.payload as { screen?: unknown; person?: unknown };
    const screen = p.screen === true || p.person === true;
    out.set(n, [...(out.get(n) ?? []), { body, createdAt: sentAt(o.target) ?? new Date(o.createdAt).toISOString(), ...(screen ? { screen: true as const } : {}) }]);
  }
  for (const list of out.values()) list.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  return out;
}

/**
 * An Issue's comments as the app judges by them, oldest first: every stored comment that is not an answer, and the
 * answers the app wrote (`answers`, of `recordedAnswers`). A stored `## 回答` the app has no record of writing is left
 * out — the one place that is decided, for every reader of who answered what.
 */
export function judgedComments(comments: readonly Comment[], answers: readonly Comment[]): Comment[] {
  return [...comments.filter((c) => !isAnswer(c.body)), ...answers].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}

/**
 * The answers the app wrote for a repository, per Issue number, against its stored `records`: an Issue is known by
 * its record as last read (`fetched`; one the last import could not read has no answers here, as it has no state),
 * and an answer's time is its stored comment's.
 */
export function storedAnswers(db: Pick<Db, "listBacklogAnswerOperations">, source: BacklogRepositoryKey, records: readonly BacklogRecord[]): Map<number, Comment[]> {
  const numbers = new Map(records.flatMap((r) => (r.objectKind === "issue" && r.fetchState === "fetched" && r.remote && (r.local ?? r.remote).number ? [[r.externalId, (r.local ?? r.remote).number] as const] : [])));
  const sentAt = new Map(records.flatMap((r) => (r.objectKind === "comment" && (r.local ?? r.remote) ? [[r.externalId, (r.local ?? r.remote)!.createdAt] as const] : [])));
  return recordedAnswers(db.listBacklogAnswerOperations(source, ANSWER_HEADING), (id) => numbers.get(id), (id) => sentAt.get(id));
}
