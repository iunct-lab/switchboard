/** What the tests of answers share: a stored `## 回答` made the app's own. Tests only. */
import type { BacklogRepositoryKey } from "@switchboard/protocol";
import type { Db } from "./db.ts";
import { ANSWER_HEADING } from "./backlog-comments.ts";

/**
 * Makes every stored `## 回答` one the app wrote: an operation of the app's own for it, already sent. A test that means
 * "the person answered" calls this after the import — a `## 回答` the app has no operation for is only a comment on the
 * service, and decides nothing (backlog-answers.ts).
 */
export function appAnswered(db: Db, source: BacklogRepositoryKey): void {
  appWrote(db, source, ANSWER_HEADING);
}

/**
 * The same for the stored comments that start with `heading` (`pick`: the comment's external id, to choose some only):
 * the app wrote them, so they are on its record. A comment no operation of the app's covers stays a comment on the service.
 */
export function appWrote(db: Db, source: BacklogRepositoryKey, heading: string, pick: (externalId: string) => boolean = () => true): void {
  const records = db.listBacklogRecords(source);
  const issueId = new Map(records.flatMap((r) => (r.objectKind === "issue" && r.remote ? [[r.remote.number, r.externalId] as const] : [])));
  const made = new Set(db.listBacklogAnswerOperations(source, heading).map((o) => o.target));
  for (const r of records) {
    if (r.objectKind !== "comment" || !r.remote || !r.remote.body.trimStart().startsWith(heading) || made.has(r.externalId) || !pick(r.externalId)) continue;
    const issue = issueId.get(r.remote.issue);
    if (!issue) continue;
    db.applyBacklogEdit(source, { records: [], operations: [{ issue, targetKind: "comment", target: r.externalId, kind: "comment", payload: { body: r.remote.body } }] });
    // written when the comment says it was: the app keeps a comment of its own by the time it was written
    db.sqlite.run("UPDATE backlog_operations SET status = 'done', retry_at = NULL, created_at = ?, updated_at = ? WHERE kind = 'comment' AND target = ?", [Date.parse(r.remote.createdAt), Date.parse(r.remote.createdAt), r.externalId]);
  }
}
