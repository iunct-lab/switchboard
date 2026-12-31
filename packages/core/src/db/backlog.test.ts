import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BacklogCommentData, BacklogIssueData, BacklogSource } from "@switchboard/protocol";
import { ANSWER_HEADING, DECISION_HEADING } from "../backlog-comments.ts";
import { storedAnswers } from "../backlog-answers.ts";
import { buildBacklogExport } from "../backlog-export.ts";
import { screenAnswer } from "../backlog-edit.ts";
import { heldParentRefusal } from "../backlog-worker.ts";
import { Db } from "../db.ts";
import { backlogSentKeepMs } from "../backlog-sent.ts";

// The sent operations of the backlog are shrunk once they are older than the keep time (shrinkSentBacklogOperations).
// Every row here is written through the real Db functions; a read is compared before and after the shrink.

const DAY = 24 * 3600 * 1000;
const NOW = Date.now();
const OLD = NOW - 8 * DAY;
const FRESH = NOW - DAY;
const BEFORE = NOW - 7 * DAY;
const SOURCE: BacklogSource = { service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } };
const REPO = { service: SOURCE.service, host: SOURCE.host, repository: SOURCE.repository };
const issue = (number: number, more: Partial<BacklogIssueData> = {}): BacklogIssueData => ({ number, title: `Issue ${number}`, url: "", state: "OPEN", stateReason: null, body: "本文", labels: ["type:pbi"], milestone: null, parent: null, subIssues: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z", closedAt: null, ...more });
const comment = (n: number, body: string, createdAt: string): BacklogCommentData => ({ issue: n, body, createdAt });
const ISO = new Date(OLD - 1000).toISOString();

let dir: string;
let db: Db;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard-sent-shrink-"));
  db = new Db(join(dir, "switchboard.db"));
  db.setWorkspaceBacklogSource(db.upsertWorkspace({ path: "/srv/app", name: "app", kind: "repo" }).id, SOURCE);
  db.putBacklogSnapshot(REPO, { records: [{ objectKind: "issue", externalId: "I_12", remote: issue(12, { title: "PBI" }), fetchState: "fetched" }, { objectKind: "issue", externalId: "I_3", remote: issue(3, { title: "親" }), fetchState: "fetched" }], cursor: null, syncedAt: OLD });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** One operation made at `at`, then its result (`done` when sent). Returns its id. */
function op(at: number, o: { id: string; kind: "create" | "set" | "comment"; targetKind: "issue" | "comment"; target: string; issue: string; payload: unknown; field?: string; base?: unknown; taskId?: string | null }) {
  db.applyBacklogEdit(REPO, { records: [], operations: [{ id: o.id, issue: o.issue, targetKind: o.targetKind, target: o.target, kind: o.kind, payload: o.payload, field: o.field, base: o.base, taskId: o.taskId ?? null }] }, at);
  return o.id;
}

/** The rows the rules touch or must leave alone, by id, as stored. */
const rowsOf = (ids: string[]) =>
  ids.map((id) => db.sqlite.query("SELECT id, kind, target_kind, target, status, payload, base, remote_id, task_id, overwritten, created_at, updated_at FROM backlog_operations WHERE id = ?").get(id) ?? null);

/** Every read the task names, as it answers now. */
function readsOf() {
  return {
    createTargets: [...db.listBacklogCreateTargets(REPO).keys()].sort(),
    taskOfComment: db.backlogOperationTask(REPO, "C_2"),
    taskOfOpenComment: db.backlogOperationTask(REPO, "local:fresh"),
    createdIssues: db.createdIssuesOf("t-1"),
    stored: db.asBacklogStored(REPO, [{ objectKind: "comment", externalId: "C_2", remote: comment(12, "進捗です", "2026-12-01T00:00:00Z"), fetchState: "fetched" }]),
    answersOfExport: buildBacklogExport(db, "pc1", "acme/app")?.answers ?? null,
    exportOperations: buildBacklogExport(db, "pc1", "acme/app")?.operations ?? null,
    storedAnswers: [...storedAnswers(db, REPO, db.listBacklogRecords(REPO)).entries()],
    screen: screenAnswer(db, SOURCE, 12),
    parentRefusal: heldParentRefusal(db, SOURCE, 12, null),
    answerOps: db.listBacklogAnswerOperations(REPO, ANSWER_HEADING).map((o) => [o.id, o.payload, o.status]),
    commentOps: db.listBacklogCommentOperations(REPO, "I_12").map((o) => [o.id, o.status]),
  };
}

test("the rules shrink what is sent and read the same afterwards; what is not sent is left alone", () => {
  // the sent operations, all made 8 days ago
  op(OLD, { id: "create-a", kind: "create", targetKind: "issue", target: "local:a", issue: "local:a", payload: { title: "子", body: "本文", parent: 12, labels: ["type:task"] }, taskId: "t-1" });
  op(OLD, { id: "create-former", kind: "create", targetKind: "issue", target: "local:f", issue: "local:f", payload: { title: "旧", body: "x", parent: 3, former: { number: 5, body: "x", parent: 3 } } });
  op(OLD, { id: "set-title", kind: "set", targetKind: "issue", target: "I_12", issue: "I_12", payload: "新しい題", field: "title", base: "PBI", taskId: "t-1" });
  op(OLD, { id: "comment-progress", kind: "comment", targetKind: "comment", target: "local:c1", issue: "I_12", payload: { body: "進捗です" }, taskId: "t-1" });
  op(OLD, { id: "comment-answer", kind: "comment", targetKind: "comment", target: "local:ans", issue: "I_12", payload: { body: "## 回答\n\n承認します", screen: true }, taskId: null });
  // a comment's `set` (an edit of a comment's body): no writer makes one now, so the row is turned into that shape here
  op(OLD, { id: "set-comment", kind: "comment", targetKind: "comment", target: "local:c1", issue: "I_12", payload: { body: "" }, taskId: "t-1" });
  db.sqlite.query("UPDATE backlog_operations SET kind = 'set', field = 'body', payload = '\"編集後\"', base = '\"進捗です\"' WHERE id = 'set-comment'").run();
  op(OLD, { id: "set-overwritten", kind: "set", targetKind: "issue", target: "I_3", issue: "I_3", payload: "親の新しい題", field: "title", base: "親" });
  op(OLD, { id: "m:pc1:machine-comment", kind: "comment", targetKind: "comment", target: "local:m1", issue: "I_12", payload: { body: "作業場の一言" } });
  // kept whole: not sent, or sent recently
  op(FRESH, { id: "fresh-comment", kind: "comment", targetKind: "comment", target: "local:fresh", issue: "I_12", payload: { body: "昨日の一言" }, taskId: "t-2" });
  op(OLD, { id: "pending-comment", kind: "comment", targetKind: "comment", target: "local:p1", issue: "I_12", payload: { body: "まだ送らない" }, taskId: "t-1" });
  op(OLD, { id: "failed-set", kind: "set", targetKind: "issue", target: "I_3", issue: "I_3", payload: "失敗", field: "body", base: "本文" });
  op(OLD, { id: "conflict-set", kind: "set", targetKind: "issue", target: "I_12", issue: "I_12", payload: "競合", field: "body", base: "本文" });

  // the results: sent (done) with what GitHub made, or held
  db.setBacklogOperationResult("create-a", { status: "done", remoteId: "I_99", record: { externalId: "I_99", remote: issue(99, { title: "子", parent: 12 }) } }, OLD);
  db.setBacklogOperationResult("create-former", { status: "done", remoteId: "I_98", record: { externalId: "I_98", remote: issue(98, { title: "旧" }) } }, OLD);
  db.setBacklogOperationResult("set-title", { status: "done" }, OLD);
  db.setBacklogOperationResult("comment-progress", { status: "done", remoteId: "C_2", record: { externalId: "C_2", remote: comment(12, "進捗です", ISO) } }, OLD);
  db.setBacklogOperationResult("comment-answer", { status: "done", remoteId: "C_3", record: { externalId: "C_3", remote: comment(12, "## 回答\n\n承認します", ISO) } }, OLD);
  db.setBacklogOperationResult("set-comment", { status: "done" }, OLD);
  db.setBacklogOperationResult("set-overwritten", { status: "done", overwritten: { value: "前の題", editor: "someone", at: null } }, OLD);
  db.setBacklogOperationResult("m:pc1:machine-comment", { status: "done" }, OLD);
  db.setBacklogOperationResult("fresh-comment", { status: "done" }, FRESH);
  db.setBacklogOperationResult("failed-set", { status: "failed", error: "権限がありません" }, OLD);
  db.setBacklogOperationResult("conflict-set", { status: "conflict" }, OLD);
  db.putBacklogSnapshot(REPO, { records: [{ objectKind: "comment", externalId: "C_2", remote: comment(12, "進捗です", ISO), fetchState: "fetched" }, { objectKind: "comment", externalId: "C_3", remote: comment(12, "## 回答\n\n承認します", ISO), fetchState: "fetched" }], cursor: null, syncedAt: OLD });

  const machine = ["m:pc1:machine-comment"];
  const kept = ["create-former", "pending-comment", "failed-set", "conflict-set", "fresh-comment", "set-overwritten", "comment-answer", ...machine];
  const removed = ["set-title"];
  const shrunk = ["create-a", "comment-progress", "set-comment"];

  const before = readsOf();
  const keptBefore = rowsOf(kept);
  expect(keptBefore.every((r) => r !== null)).toBe(true);
  const shrunkBefore = rowsOf(shrunk);
  expect(before.screen).not.toBeNull();
  expect(before.answerOps.length).toBe(1);

  const first = db.shrinkSentBacklogOperations(BEFORE, [ANSWER_HEADING]);
  expect(first).toEqual({ deleted: 1, shrunk: 3 });

  // (c) every read answers as it did
  expect(readsOf()).toEqual(before);

  // (a) what is not sent, or sent inside the keep time, is untouched; so is an answer, a former create and the machine's
  expect(rowsOf(kept)).toEqual(keptBefore);
  // deleted: the Issue's set is gone
  expect(rowsOf(removed)).toEqual([null]);
  // shrunk: the body is gone, the create keeps title and parent, base cleared
  const [create, commentRow, setComment] = rowsOf(shrunk).map((r) => r as Record<string, unknown>) as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
  expect(create.payload).toBe(JSON.stringify({ title: "子", parent: 12 }));
  expect(create.status).toBe("done");
  expect(create.remote_id).toBe("I_99");
  expect(create.task_id).toBe("t-1");
  expect(commentRow.payload).toBe("null");
  expect(commentRow.base).toBeNull();
  expect(commentRow.created_at).toBe((shrunkBefore[1] as Record<string, unknown>).created_at);
  expect(commentRow.updated_at).toBe((shrunkBefore[1] as Record<string, unknown>).updated_at);
  expect(setComment.payload).toBe("null");
  expect(setComment.base).toBeNull();
  // an answer's body is still there whole
  expect(rowsOf(["comment-answer"])[0]).toMatchObject({ payload: JSON.stringify({ body: "## 回答\n\n承認します", screen: true }) });

  // a second run finds nothing left to change
  expect(db.shrinkSentBacklogOperations(BEFORE, [ANSWER_HEADING])).toEqual({ deleted: 0, shrunk: 0 });
  expect(readsOf()).toEqual(before);
});

test("a shrink without a sent operation older than the keep time changes nothing", () => {
  op(FRESH, { id: "fresh", kind: "comment", targetKind: "comment", target: "local:x", issue: "I_12", payload: { body: "新しい" } });
  db.setBacklogOperationResult("fresh", { status: "done" }, FRESH);
  const rows = rowsOf(["fresh"]);
  expect(db.shrinkSentBacklogOperations(BEFORE, [ANSWER_HEADING])).toEqual({ deleted: 0, shrunk: 0 });
  expect(rowsOf(["fresh"])).toEqual(rows);
});

test("the keep time is 7 days, or SWITCHBOARD_BACKLOG_SENT_KEEP_DAYS when that is a positive number", () => {
  expect(backlogSentKeepMs({})).toBe(7 * DAY);
  expect(backlogSentKeepMs({ SWITCHBOARD_BACKLOG_SENT_KEEP_DAYS: "2" })).toBe(2 * DAY);
  for (const bad of ["0", "-3", "x", ""]) expect(backlogSentKeepMs({ SWITCHBOARD_BACKLOG_SENT_KEEP_DAYS: bad })).toBe(7 * DAY);
});

/** The query plan of each statement `read` prepares, joined into one string per statement. */
function plansOf(read: () => unknown): string[] {
  const spy = spyOn(db.sqlite, "query");
  let sqls: string[];
  try {
    read();
    sqls = spy.mock.calls.map((c) => String(c[0]));
  } finally {
    spy.mockRestore();
  }
  return sqls.map((sql) => (db.sqlite.query(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map((r) => r.detail).join("\n"));
}

test("the reads every list and ask makes go through their indexes", () => {
  // by rowid from the two id indexes, not through an index that reads every row of the repository
  const [task] = plansOf(() => db.backlogOperationTask(REPO, "C_2"));
  expect(task).toContain("SEARCH backlog_operations USING INTEGER PRIMARY KEY");
  expect(task).toContain("backlog_operations_target_id (target=?)");
  expect(task).toContain("backlog_operations_remote_id (remote_id=?)");
  expect(plansOf(() => db.listBacklogAnswerOperations(REPO, ANSWER_HEADING))[0]).toContain("USING INDEX backlog_operations_heading (service=? AND host=? AND repository=? AND <expr>=?)");
  expect(plansOf(() => db.listBacklogCreateTargets(REPO))[0]).toContain("USING COVERING INDEX backlog_operations_create (");
  expect(plansOf(() => db.recentJobSpans("local-ci", 0, 50))[0]).toContain("USING INDEX jobs_kind_ended (");
});

test("the Task of a target is the newest operation's, by the id before and after it is sent, in that repository only", () => {
  op(OLD, { id: "c", kind: "comment", targetKind: "comment", target: "local:c", issue: "I_12", payload: { body: "一言" }, taskId: "t-1" });
  expect(db.backlogOperationTask(REPO, "local:c")).toBe("t-1");
  // sent, with no record read back: the row keeps the draft's id as its target and has the service's beside it
  db.setBacklogOperationResult("c", { status: "done", remoteId: "C_9" }, OLD);
  expect(db.backlogOperationTask(REPO, "local:c")).toBe("t-1");
  expect(db.backlogOperationTask(REPO, "C_9")).toBe("t-1");
  // a newer operation that names the id GitHub gave wins over the older one that only got it back
  op(FRESH, { id: "c2", kind: "comment", targetKind: "comment", target: "C_9", issue: "I_12", payload: { body: "直し" }, taskId: "t-2" });
  expect(db.backlogOperationTask(REPO, "C_9")).toBe("t-2");
  // the same ids in another repository are not this one's
  const other = { ...REPO, repository: "acme/other" };
  db.applyBacklogEdit(other, { records: [], operations: [{ id: "o", issue: "I_12", targetKind: "comment", target: "C_9", kind: "comment", payload: { body: "別" }, taskId: "t-other" }] }, FRESH);
  expect(db.backlogOperationTask(REPO, "C_9")).toBe("t-2");
  expect(db.backlogOperationTask(other, "C_9")).toBe("t-other");
  expect(db.backlogOperationTask(other, "local:c")).toBeNull();
});

test("the comment operations of a heading are those whose words start with it, after leading white space", () => {
  for (const [id, body] of [["a", "## 回答\n\nはい"], ["b", " \n\t## 回答\n\nいいえ"], ["c", "## 回\n\n別の見出し"], ["d", "## 判断待ち\n\n問い"], ["e", "前置き\n## 回答"]] as const)
    op(OLD, { id, kind: "comment", targetKind: "comment", target: `local:${id}`, issue: "I_12", payload: { body } });
  expect(db.listBacklogAnswerOperations(REPO, ANSWER_HEADING).map((o) => o.id)).toEqual(["a", "b"]);
  expect(db.listBacklogAnswerOperations(REPO, DECISION_HEADING).map((o) => o.id)).toEqual(["d"]);
});
