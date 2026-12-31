import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BacklogEditInput, type BacklogIssueData, type BacklogItem, type BacklogSource } from "@switchboard/protocol";
import { autoHeldOf } from "./server/start.ts";
import { PROCEED_CONFIRMED, PROCEED_OVERTURNED, proceedAnswerLine, proceedingAnswer, ANSWER_HEADING } from "./backlog-comments.ts";
import { shownRecords, storedEnds } from "./backlog-stored.ts";
import { answerStoredDecision, BacklogEditError, createStoredIssue, editStoredIssue, commentStoredIssue } from "./backlog-edit.ts";
import { askWithdrawnPrereqs, mergePrereqs, prereqOf } from "./backlog-waits.ts";
import { isUnblocked, overlapIn, pickNext, heldIn, autoActionsOf, flowCounted, notResumed } from "./backlog-pick.ts";
import { withStageTask, readStoredBacklog, readStoredIssue, readStoredPull, readStoredRecords, workspaceSyncOf } from "./backlog-stored.ts";
import { withActive } from "./server/backlog-read.ts";
import { asksFromBacklog } from "./asks.ts";
import { overlapLine, turnWorks } from "./backlog-overlap.ts";
import { readOthers, storedMaterial } from "../../../scripts/parallel-guard.ts";
import { Db, type BacklogSnapshotEntry } from "./db.ts";
import { appAnswered, appWrote } from "./answers-harness.ts";
import { startSentShrink } from "./backlog-sent.ts";

// The backlog read from what the last import stored: no GitHub involved — readStoredBacklog takes no gh at all.

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard-stored-"));
  db = new Db(join(dir, "switchboard.db"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const SOURCE: BacklogSource = { service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } };

const issue = (n: number, labels: string[], over: Partial<BacklogIssueData> = {}): BacklogSnapshotEntry => ({
  objectKind: "issue", externalId: `I_${n}`, fetchState: "fetched",
  remote: { number: n, title: `#${n}`, url: `https://github.com/acme/app/issues/${n}`, state: "OPEN", stateReason: null, body: "", labels, milestone: null, parent: null, subIssues: [], createdAt: `2026-10-01T00:00:${String(n % 60).padStart(2, "0")}Z`, updatedAt: "2026-10-02T00:00:00Z", closedAt: null, ...over },
});
const comment = (n: number, id: string, body: string, createdAt: string): BacklogSnapshotEntry => ({ objectKind: "comment", externalId: id, remote: { issue: n, body, createdAt }, fetchState: "fetched" });
const item = (n: number, fields: Record<string, string | number>, owner = "acme"): BacklogSnapshotEntry => ({ objectKind: "project-item", externalId: `PVTI_${owner}_${n}`, remote: { issue: n, owner, project: 1, fields }, fetchState: "fetched" });

/** A workspace whose last import stored `records`. */
function imported(records: BacklogSnapshotEntry[]) {
  const ws = db.upsertWorkspace({ name: "app", path: "/Users/dev/app", kind: "repo" });
  db.putBacklogSnapshot(SOURCE, { records, cursor: null, syncedAt: 5000 });
  db.setWorkspaceBacklogSource(ws.id, SOURCE);
  return ws;
}

const byNumber = (ws: { id: string; name: string; path: string }) => Object.fromEntries(readStoredBacklog(db, ws).items.map((i) => [i.number, i]));

test("a GitHub Issue 12 and a GitLab Issue 12 are two records: each workspace reads its own, with its comments", () => {
  const LAB: BacklogSource = { service: "gitlab", host: "gitlab.example.com", repository: "acme/app", project: { owner: "acme/app", number: 0 } };
  const hub = imported([issue(12, ["type:pbi"], { title: "GitHub の #12" }), comment(12, "IC_1", "GitHub のコメント", "2026-10-02T00:00:00Z")]);
  const lab = db.upsertWorkspace({ name: "lab", path: "/Users/dev/lab", kind: "repo" });
  db.putBacklogSnapshot(LAB, { records: [{ ...issue(12, ["type:pbi"], { title: "GitLab の #12", url: "https://gitlab.example.com/acme/app/-/issues/12" }), externalId: "gitlab:issue:900" }, { ...comment(12, "gitlab:note:5", "GitLab のコメント", "2026-10-02T00:00:00Z") }], cursor: null, syncedAt: 6000 });
  db.setWorkspaceBacklogSource(lab.id, LAB);
  expect(byNumber(hub)[12]).toMatchObject({ title: "GitHub の #12" });
  expect(byNumber(lab)[12]).toMatchObject({ title: "GitLab の #12" });
  expect(readStoredIssue(db, hub, 12)!.comments.map((c) => c.body)).toEqual(["GitHub のコメント"]);
  expect(readStoredIssue(db, lab, 12)!.comments.map((c) => c.body)).toEqual(["GitLab のコメント"]);
  // the same external id under the other key is another record too
  expect(db.listBacklogRecords(SOURCE).map((r) => r.externalId).sort()).toEqual(["IC_1", "I_12"]);
  expect(db.listBacklogRecords(LAB).map((r) => r.externalId).sort()).toEqual(["gitlab:issue:900", "gitlab:note:5"]);
});

test("a comment made here keeps its seq across the send", () => {
  const ws = imported([issue(12, ["type:pbi"]), comment(12, "IC_old", "取り込んだだけ", "2026-10-01T00:00:00Z")]);
  const first = commentStoredIssue(db, SOURCE, 12, "1 件目", Date.parse("2026-10-03T00:00:00Z")).operation;
  commentStoredIssue(db, SOURCE, 12, "2 件目", Date.parse("2026-10-03T00:00:01Z"));
  const seqs = () => Object.fromEntries(readStoredIssue(db, ws, 12)!.comments.map((c) => [c.body, c.seq]));
  const before = seqs();
  expect(before["1 件目"]!).toBeLessThan(before["2 件目"]!);
  expect(before["取り込んだだけ"]).toBeNull();

  // GitHub's node id, and a time after the second comment's local one (which the record does not take: it keeps the time it was written)
  db.setBacklogOperationResult(first, { status: "done", remoteId: "IC_sent", record: { externalId: "IC_sent", remote: { issue: 12, body: "1 件目", createdAt: "2026-10-03T00:05:00Z" } } });
  expect(readStoredIssue(db, ws, 12)!.comments.find((c) => c.body === "1 件目")).toMatchObject({ id: "IC_sent", createdAt: "2026-10-03T00:00:00.000Z" });
  expect(seqs()).toEqual(before);

  // sent again when GitHub is turned on on a backlog kept here: a comment made in between does not come before it
  db.applyBacklogEdit(SOURCE, { records: [], operations: [{ issue: "I_12", targetKind: "comment", target: "IC_sent", kind: "comment", payload: { body: "1 件目" } }] });
  expect(seqs()).toEqual(before);
});

test("a page's comments read only their own Issue's operations: another Issue's answer or comment is not carried over", () => {
  const ws = imported([issue(12, ["type:pbi"]), issue(13, ["type:pbi"]), comment(13, "IC_13", "## 回答\n\nA", "2026-10-01T00:00:00Z")]);
  const mine = commentStoredIssue(db, SOURCE, 12, "## 回答\n\nA", Date.parse("2026-10-03T00:00:00Z")).operation;
  const other = commentStoredIssue(db, SOURCE, 13, "13 の新しい", Date.parse("2026-10-03T00:00:01Z")).operation;
  const on12 = readStoredIssue(db, ws, 12)!.comments;
  expect(on12.map((c) => [c.body, c.recorded ?? false])).toEqual([["## 回答\n\nA", true]]);
  expect(on12[0]!.seq).toBe(db.getBacklogOperation(mine)!.seq);
  const on13 = readStoredIssue(db, ws, 13)!.comments;
  expect(on13.map((c) => [c.body, c.recorded ?? false, c.seq === null])).toEqual([["## 回答\n\nA", false, true], ["13 の新しい", false, false]]);
  expect(on13[1]!.seq).toBe(db.getBacklogOperation(other)!.seq);
});

test("a workspace never imported answers no items with no fetchedAt — not an empty list as if read", () => {
  const ws = db.upsertWorkspace({ name: "app", path: "/Users/dev/app", kind: "repo" });
  expect(readStoredBacklog(db, ws)).toEqual({ fetchedAt: null, items: [], changes: [] });
  db.setWorkspaceBacklogSource(ws.id, SOURCE); // a source with no complete import yet
  expect(readStoredBacklog(db, ws)).toEqual({ fetchedAt: null, items: [], changes: [] });
});

test("stages, Project fields of the workspace's Project and Task counts come from the stored records", () => {
  const ws = imported([
    issue(1, ["type:request"]),
    issue(2, ["type:request"], { body: "## 派生 PBI\n- #3" }),
    issue(3, ["type:pbi"], { subIssues: [30, 31] }), item(3, { Status: "Ready", Priority: "P1", "Story Points": 5, Kind: "bug" }),
    issue(30, ["type:task"], { state: "CLOSED" }), issue(31, ["type:task"]),
    issue(4, ["type:pbi"]), item(4, { Status: "Ready" }, "other"), // another owner's Project 1
    issue(5, ["type:pbi"]), item(5, { Status: "In review" }),
    issue(6, ["type:pbi"], { state: "CLOSED" }),
    { ...issue(7, ["type:pbi"]), fetchState: "unavailable" },
  ]);
  const got = readStoredBacklog(db, ws);
  expect(got.fetchedAt).toBe(5000);
  expect(got.items.map((i) => [i.number, i.stage])).toEqual([[5, "in-progress"], [4, "needs-tasks"], [3, "ready"], [2, "derived"], [1, "request"]]);
  expect(got.items.find((i) => i.number === 3)).toMatchObject({ priority: "P1", storyPoints: 5, kind: "bug", projectStatus: "Ready", tasks: { total: 2, done: 1 }, workspaceId: ws.id, workspaceName: "app" });
  expect(got.items.find((i) => i.number === 4)).toMatchObject({ projectStatus: null, priority: null, kind: null });
});

test("doneAt is when the Task closed, not when a later comment moved the Task's updatedAt", () => {
  const ws = imported([
    issue(3, ["type:pbi"], { subIssues: [30, 31] }), item(3, { Status: "In progress" }),
    issue(30, ["type:task"], { state: "CLOSED", closedAt: "2026-10-03T00:00:00Z", updatedAt: "2026-10-09T00:00:00Z" }),
    issue(31, ["type:task"], { state: "CLOSED", closedAt: "2026-10-05T00:00:00Z", updatedAt: "2026-10-06T00:00:00Z" }),
  ]);
  expect(byNumber(ws)[3]!.tasks).toMatchObject({ total: 2, done: 2, doneAt: "2026-10-05T00:00:00Z" });
});

test("commentedAt is the newest written time of the Issue's own comments, null when it has none", () => {
  const ws = imported([
    issue(3, ["type:pbi"]), comment(3, "IC_a", "一つ目", "2026-10-03T00:00:00Z"), comment(3, "IC_b", "二つ目", "2026-10-04T00:00:00Z"),
    issue(4, ["type:pbi"]),
  ]);
  expect([byNumber(ws)[3]!.commentedAt, byNumber(ws)[4]!.commentedAt]).toEqual(["2026-10-04T00:00:00Z", null]);
  // a written time with milliseconds and GitHub's to the second are compared as times
  const same = imported([issue(5, ["type:pbi"]), comment(5, "IC_c", "書いた", "2026-10-04T00:00:00.500Z"), comment(5, "IC_d", "GitHub", "2026-10-04T00:00:00Z")]);
  expect(byNumber(same)[5]!.commentedAt).toBe("2026-10-04T00:00:00.500Z");
});

test("questions, reports and answers are read from every stored comment, a Task's question holding its PBI", () => {
  const ws = imported([
    issue(10, ["type:pbi", "needs-decision"]),
    comment(10, "c1", "## 判断待ち\n古い問い", "2026-10-02T00:00:00Z"), comment(10, "c2", "## 判断待ち\n今の問い", "2026-10-03T00:00:00Z"),
    issue(11, ["type:pbi"], { subIssues: [110] }), item(11, { Status: "In progress" }), issue(110, ["type:task"]),
    comment(11, "c3", "## 状況\n動いている", "2026-10-02T00:00:00Z"), comment(110, "c4", "## 回答\nA", "2026-10-04T00:00:00Z"),
    issue(12, ["type:pbi"], { subIssues: [120] }), item(12, { Status: "In progress" }), issue(120, ["type:task", "needs-decision"]),
    comment(120, "c5", "## 判断待ち\nTask の問い", "2026-10-05T00:00:00Z"),
  ]);
  // the Task's ## 回答 is only a comment on the service until the app has its own record of writing it
  expect(byNumber(ws)[11]!.answeredAt).toBeNull();
  appAnswered(db, SOURCE);
  const items = byNumber(ws);
  expect(items[10]).toMatchObject({ stage: "needs-decision", decision: { body: "## 判断待ち\n今の問い", at: "2026-10-03T00:00:00Z", issue: 10 } });
  expect(items[11]).toMatchObject({ stage: "in-progress", report: { body: "## 状況\n動いている" }, answeredAt: "2026-10-04T00:00:00Z", decision: null });
  expect(items[12]).toMatchObject({ stage: "needs-decision", decision: { body: "## 判断待ち\nTask の問い", issue: 120 } });
});

test("a PBI's waits carry the stored states; a Draft or needs-decision pull request is not waited for, nor a decision Task in an overlap wait", () => {
  const pr = (n: number, isDraft: boolean, labels: string[] = []): BacklogSnapshotEntry => ({ objectKind: "pull-request", externalId: `PR_${n}`, remote: { number: n, state: "OPEN", isDraft, labels, closes: [], mergeCommit: null, updatedAt: "2026-10-01T00:00:00Z", files: [], closedAt: null, mergedAt: null, head: null, headRefName: null, baseRefName: null, baseRefOid: null, mergeStateStatus: null, headCommittedAt: null, fileChanges: null, backlogTask: null }, fetchState: "fetched" });
  const ws = imported([
    issue(20, ["type:pbi"]), item(20, { Status: "Ready" }),
    comment(20, "c1", "<!-- pbi-complete:release waits=40,41,42,13,14 -->", "2026-10-02T00:00:00Z"),
    issue(21, ["type:pbi"]), item(21, { Status: "Ready" }),
    comment(21, "c2", "<!-- pbi-complete:release overlap=14,40 -->", "2026-10-02T00:00:00Z"),
    issue(13, ["type:task"], { state: "CLOSED" }), issue(14, ["type:task", "needs-decision"]),
    pr(40, false), pr(41, true), pr(42, false, ["needs-decision"]),
  ]);
  const items = byNumber(ws);
  // a prerequisite waits for a Task even while it asks; an overlap wait does not
  expect(items[20]).toMatchObject({ waits: [{ number: 40, kind: "pr", open: true }, { number: 13, kind: "issue", open: false }, { number: 14, kind: "issue", open: true }], waitsAt: "2026-10-02T00:00:00Z" });
  expect(items[21]!.waits).toEqual([{ number: 40, kind: "pr", open: true, state: "pending", reason: "overlap", pbi: null }]);
});

test("waiting: each wait says why (overlap / prerequisite) and the PBI that moves it (an Issue's parent, the parent of what a PR closes); a number not stored stays, neither open nor closed", () => {
  const ws = imported([
    issue(20, ["type:pbi"]), item(20, { Status: "In progress" }),
    comment(20, "c1", "<!-- pbi-complete:release waits=13,99 -->", "2026-10-02T00:00:00Z"),
    issue(21, ["type:pbi"]), item(21, { Status: "Ready" }),
    comment(21, "c2", "<!-- pbi-complete:release overlap=13,40 -->", "2026-10-02T00:00:00Z"),
    issue(13, ["type:task"], { state: "CLOSED", parent: 30 }), issue(30, ["type:pbi"]),
    { objectKind: "pull-request", externalId: "PR_40", remote: { number: 40, state: "MERGED", isDraft: false, labels: [], closes: [13], mergeCommit: "m40", updatedAt: "2026-10-01T00:00:00Z", files: [], closedAt: null, mergedAt: null, head: null, headRefName: null, baseRefName: null, baseRefOid: null, mergeStateStatus: null, headCommittedAt: null, fileChanges: null, backlogTask: null }, fetchState: "fetched" },
  ]);
  const items = byNumber(ws);
  expect(items[20]!.waits).toEqual([
    { number: 13, kind: "issue", open: false, state: "met", reason: "prerequisite", pbi: { number: 30, title: "#30" } },
    { number: 99, kind: "issue", open: null, state: "missing", reason: "prerequisite", pbi: null },
  ]);
  expect(items[21]!.waits).toEqual([
    { number: 13, kind: "issue", open: false, state: "met", reason: "overlap", pbi: { number: 30, title: "#30" } },
    { number: 40, kind: "pr", open: false, state: "met", reason: "overlap", pbi: { number: 30, title: "#30" } },
  ]);
  // not read is not closed: Issue 20 is held and listed under 待ち, Issue 21 (all closed) goes on
  expect(heldIn(Object.values(items), "implement").map((h) => h.item.number)).toEqual([20]);
  expect(isUnblocked(items[20]!)).toBe(false);
  expect(pickNext([items[20]!], "implement")).toBeNull();
  expect(pickNext([items[20]!, items[21]!], "implement")).toMatchObject({ item: { number: 21 }, action: "complete" });
});

describe("pickNext prerequisite", () => {
  const pbi = (n: number, priority: string, body = "", over: Partial<BacklogIssueData> = {}) => [issue(n, ["type:pbi"], { body, ...over }), item(n, { Status: "Ready", Priority: priority })];
  const closed = (n: number, stateReason: BacklogIssueData["stateReason"]) => issue(n, ["type:pbi"], { state: "CLOSED", stateReason });
  const pick = (ws: { id: string; name: string; path: string }) => pickNext(readStoredBacklog(db, ws).items, "implement")?.item.number ?? null;

  test("A waits on B: B goes first, then A once B is done; B withdrawn holds A as stuck while C goes on", () => {
    const ws = imported([...pbi(1, "P0", "**前提**: #2"), ...pbi(2, "P1"), ...pbi(3, "P2")]);
    expect(byNumber(ws)[1]!.prereqs).toEqual([{ number: 2, kind: "issue", need: "done", state: "pending", via: [], confirming: false }]);
    expect(pick(ws)).toBe(2);
    expect(heldIn(readStoredBacklog(db, ws).items, "implement")).toMatchObject([{ item: { number: 1 }, pending: [{ number: 2 }], stuck: [] }]);
    db.putBacklogSnapshot(SOURCE, { records: [closed(2, "COMPLETED")], cursor: null, syncedAt: 6000 });
    expect(pick(ws)).toBe(1);
    db.putBacklogSnapshot(SOURCE, { records: [closed(2, "NOT_PLANNED")], cursor: null, syncedAt: 7000 });
    expect(pick(ws)).toBe(3);
    expect(heldIn(readStoredBacklog(db, ws).items, "implement")).toMatchObject([{ item: { number: 1 }, pending: [], stuck: [{ number: 2, state: "withdrawn" }] }]);
  });

  test("a PBI is held by its Tasks' prerequisites only when every open Task has one not met; its own Tasks are its order", () => {
    const ws = imported([
      ...pbi(1, "P0", "", { subIssues: [10, 11] }), issue(10, ["type:task"], { body: "**前提**: #2" }), issue(11, ["type:task"], { body: "**前提**: #10, #40（リリース）" }),
      ...pbi(2, "P1"),
      { objectKind: "pull-request", externalId: "PR_40", remote: { number: 40, state: "MERGED", isDraft: false, labels: [], closes: [], mergeCommit: "m40", updatedAt: "2026-10-01T00:00:00Z", files: [], closedAt: null, mergedAt: null, head: null, headRefName: null, baseRefName: null, baseRefOid: null, mergeStateStatus: null, headCommittedAt: null, fileChanges: null, backlogTask: null }, fetchState: "fetched" },
    ]);
    expect(byNumber(ws)[1]!.prereqs).toEqual([
      { number: 2, kind: "issue", need: "done", state: "pending", via: [10], confirming: false },
      { number: 40, kind: "pr", need: "release", state: "unknown", via: [11], confirming: false },
    ]);
    expect(pick(ws)).toBe(2);
    // released: Issue 11 is free to go, so the PBI goes on
    const released = readStoredBacklog(db, ws, { released: (oid) => oid === "m40" }).items;
    expect(released.find((i) => i.number === 1)!.prereqs).toEqual([]);
    expect(pickNext(released, "implement")?.item.number).toBe(1);
  });

  test("a prerequisite named by several Tasks is listed once", () => {
    const ws = imported([
      ...pbi(1, "P0", "**前提**: #2", { subIssues: [12, 10, 11] }),
      issue(10, ["type:task"], { body: "**前提**: #2" }), issue(11, ["type:task"], { body: "**前提**: #2, #3" }), issue(12, ["type:task"], { body: "**前提**: #2" }),
      ...pbi(2, "P1"), ...pbi(3, "P1"),
    ]);
    // `#2` once, with the Tasks that name it in order; `#3` after it, named by one Task
    expect(byNumber(ws)[1]!.prereqs).toEqual([
      { number: 2, kind: "issue", need: "done", state: "pending", via: [10, 11, 12], confirming: false },
      { number: 3, kind: "issue", need: "done", state: "pending", via: [11], confirming: false },
    ]);
    // so the firing's log and the row name it once
    expect(heldIn(readStoredBacklog(db, ws).items, "implement").find((h) => h.item.number === 1)!.pending.map((p) => p.number)).toEqual([2, 3]);
  });

  test("a closed Task or a prerequisite the last import could not read (unread) counts the same for the daemon and the parallel guard", async () => {
    const left = "## 到達点 / 受け入れ条件\n- [x] 作る\n- [ ] 目で見る（利用者確認: 画面を見る）";
    const base = (extra: BacklogSnapshotEntry[]) => [
      ...pbi(1, "P0", "**前提**: #2", { subIssues: [10] }), issue(10, ["type:task"]),
      issue(2, ["type:pbi"], { body: left, subIssues: [20, 21] }), issue(20, ["type:task"], { state: "CLOSED" }),
      ...extra,
    ];
    const both = async (ws: { id: string; name: string; path: string }) => {
      const daemon = readStoredBacklog(db, ws).items.find((i) => i.number === 1)!.prereqs.map(({ number, state, confirming }) => ({ number, state, confirming }));
      const guard = prereqOf(await storedMaterial(readStoredRecords(db, ws)!, 10).target(2), "done", () => null);
      return { daemon, guard };
    };
    // every Task read as closed: left with only the user's check, met and confirming — the same on both sides
    const ws = imported(base([issue(21, ["type:task"], { state: "CLOSED" })]));
    expect(await both(ws)).toEqual({ daemon: [{ number: 2, state: "met", confirming: true }], guard: { state: "met", confirming: true } });
    // (a) one Task stored CLOSED but not read in full: not counted closed, so the PBI is not left with only the check
    db.putBacklogSnapshot(SOURCE, { records: [{ ...issue(21, ["type:task"], { state: "CLOSED" }), fetchState: "forbidden" }], cursor: null, syncedAt: 6000 });
    expect(await both(ws)).toEqual({ daemon: [{ number: 2, state: "pending", confirming: false }], guard: { state: "pending", confirming: false } });
    // (b) the prerequisite itself not read in full: not judged (missing), however it was stored
    db.putBacklogSnapshot(SOURCE, { records: [issue(21, ["type:task"], { state: "CLOSED" }), { ...issue(2, ["type:pbi"], { body: left, subIssues: [20, 21] }), fetchState: "unavailable" }], cursor: null, syncedAt: 7000 });
    expect(await both(ws)).toEqual({ daemon: [{ number: 2, state: "missing", confirming: false }], guard: { state: "missing", confirming: false } });
    // (c) a number stored as both an Issue and a PR (a workspace kept only here numbers its own): the Issue on both sides
    db.putBacklogSnapshot(SOURCE, { records: [issue(2, ["type:pbi"], { body: left, subIssues: [20, 21] }), { objectKind: "pull-request", externalId: "PR_2", remote: { number: 2, state: "OPEN", isDraft: false, labels: [], closes: [], mergeCommit: null, updatedAt: "2026-10-01T00:00:00Z", files: [], closedAt: null, mergedAt: null, head: null, headRefName: null, baseRefName: null, baseRefOid: null, mergeStateStatus: null, headCommittedAt: null, fileChanges: null, backlogTask: null }, fetchState: "fetched" }], cursor: null, syncedAt: 8000 });
    expect(await both(ws)).toEqual({ daemon: [{ number: 2, state: "met", confirming: true }], guard: { state: "met", confirming: true } });
  });

  test("a child of the prerequisite kept here and not sent yet keeps it from being left with only the user's check, for the daemon and the parallel guard alike", async () => {
    const left = "## 到達点 / 受け入れ条件\n- [x] 作る\n- [ ] 目で見る（利用者確認: 画面を見る）";
    const ws = imported([...pbi(1, "P0", "**前提**: #2", { subIssues: [10] }), issue(10, ["type:task"]), issue(2, ["type:pbi"], { body: left, subIssues: [20] }), issue(20, ["type:task"], { state: "CLOSED" })]);
    const both = async () => ({
      daemon: readStoredBacklog(db, ws).items.find((i) => i.number === 1)!.prereqs.map(({ state, confirming }) => ({ state, confirming })),
      guard: prereqOf(await storedMaterial(readStoredRecords(db, ws)!, 10).target(2), "done", () => null),
    });
    expect(await both()).toEqual({ daemon: [{ state: "met", confirming: true }], guard: { state: "met", confirming: true } });
    // an open child made here, not numbered yet: the prerequisite still has a Task to do, on both sides
    db.applyBacklogEdit(SOURCE, { records: [{ objectKind: "issue", externalId: "local:L9", local: { ...issue(0, ["type:task"], { parent: 2 }).remote!, title: "child", url: "" } }], operations: [{ issue: "local:L9", targetKind: "issue", target: "local:L9", kind: "create", payload: { title: "child", parent: 2 } }] }, 1);
    expect(await both()).toEqual({ daemon: [{ state: "pending", confirming: false }], guard: { state: "pending", confirming: false } });
  });

  test("mergePrereqs: the entry kept is the one that holds the PBI most (a cycle, else one not met), with every naming Task", () => {
    const p = (state: "met" | "pending" | "cycle", via: number[], need: "done" | "release" = "done") => ({ number: 7, kind: "pr" as const, need, state, via, confirming: false });
    expect(mergePrereqs([p("met", []), p("pending", [11], "release"), p("met", [10])])).toEqual([p("pending", [10, 11], "release")]);
    expect(mergePrereqs([p("pending", [12]), p("cycle", [11]), p("pending", [11])])).toEqual([p("cycle", [11, 12])]);
    expect(mergePrereqs([p("met", [])])).toEqual([p("met", [])]);
  });

  test("a withdrawn prerequisite asks once", () => {
    const NOW = Date.parse("2026-11-01T00:00:00Z");
    const ws = imported([
      ...pbi(1, "P0", "**前提**: #2"), closed(2, "NOT_PLANNED"),
      // in progress, the withdrawn one named by its open Task
      issue(4, ["type:pbi"], { subIssues: [40] }), item(4, { Status: "In progress" }), issue(40, ["type:task"], { body: "**前提**: #2" }),
      // on hold: left; pending or missing: not withdrawn
      issue(5, ["type:pbi", "on-hold"], { body: "**前提**: #2" }), item(5, { Status: "Ready" }),
      ...pbi(6, "P1", "**前提**: #7, #99"), ...pbi(7, "P1"),
    ]);
    const read = () => readStoredBacklog(db, ws).items;
    const ops = () => db.listPendingBacklogOperations(SOURCE).map((o) => [o.kind, o.field, typeof (o.payload as { body?: unknown } | null)?.body === "string" ? (o.payload as { body: string }).body : o.payload]);
    expect(askWithdrawnPrereqs(db, SOURCE, read(), NOW)).toEqual([4, 1]);
    const written = ops();
    expect(written.map((o) => [o[0], o[1]])).toEqual([["comment", null], ["set", "label:needs-decision"], ["comment", null], ["set", "label:needs-decision"]]);
    const text = written[2]![2] as string;
    expect(text.startsWith("## 判断待ち\n**問い**: 前提 #2 は取り下げられた")).toBe(true);
    expect(text).toContain("- A: 前提の行から #2 を外して進める");
    expect(text).toContain("<!-- prereq-withdrawn:2 -->");
    expect(written[0]![2]).toContain("前提 #2（Task #40 の前提） は取り下げられた");
    // from this read on they are the person's questions, not 進められない
    const items = read();
    expect(items.filter((i) => i.stage === "needs-decision").map((i) => i.number).sort()).toEqual([1, 4]);
    expect(heldIn(items, "implement").flatMap((h) => h.stuck.map((x) => `${h.item.number}:${x.number}`)).sort()).toEqual(["5:2", "6:99"]);
    expect(asksFromBacklog(items, NOW).filter((a) => a.kind === "decision" && a.state === "open").map((a) => a.pbi!.number).sort()).toEqual([1, 4]);
    // the next firing writes nothing more
    expect(askWithdrawnPrereqs(db, SOURCE, read(), NOW + 1000)).toEqual([]);
    expect(ops()).toHaveLength(4);
    // answered with the line left as it is: Ready again and held as before, but not asked a second time
    answerStoredDecision(db, SOURCE, 1, "A", NOW + 2000, { question: { at: new Date(NOW).toISOString() } });
    expect(read().find((i) => i.number === 1)).toMatchObject({ stage: "ready", prereqs: [{ number: 2, state: "withdrawn" }] });
    expect(askWithdrawnPrereqs(db, SOURCE, read(), NOW + 3000)).toEqual([]);
    // another prerequisite withdrawn later is a new question, about that one only
    db.putBacklogSnapshot(SOURCE, { records: [issue(1, ["type:pbi"], { body: "**前提**: #2, #7" }), closed(7, "DUPLICATE")], cursor: null, syncedAt: 6000 });
    expect(askWithdrawnPrereqs(db, SOURCE, read(), NOW + 4000)).toEqual([6, 1]);
    const last = ops().filter((o) => o[0] === "comment").map((o) => o[2] as string);
    expect(last.at(-1)).toContain("**問い**: 前提 #7 は取り下げられた");
    expect(last.at(-1)).not.toContain("prereq-withdrawn:2");
  });

  test("A and D wait on each other: both are a cycle, and the independent C goes on", () => {
    const ws = imported([...pbi(1, "P0", "**前提**: #4"), ...pbi(4, "P0", "", { subIssues: [40] }), issue(40, ["type:task"], { body: "**前提**: #1" }), ...pbi(3, "P2")]);
    const items = byNumber(ws);
    expect(items[1]!.prereqs).toEqual([{ number: 4, kind: "issue", need: "done", state: "cycle", via: [], confirming: false }]);
    expect(items[4]!.prereqs).toEqual([{ number: 1, kind: "issue", need: "done", state: "cycle", via: [40], confirming: false }]);
    expect(pick(ws)).toBe(3);
  });

  test("a closed PBI's open Tasks lead nowhere: A → B → closed C (whose open Task names A) is pending, not a cycle", () => {
    const ws = imported([...pbi(1, "P0", "**前提**: #2"), ...pbi(2, "P1", "**前提**: #3"), issue(3, ["type:pbi"], { state: "CLOSED", stateReason: "COMPLETED", subIssues: [30] }), issue(30, ["type:task"], { body: "**前提**: #1" })]);
    expect(byNumber(ws)[1]!.prereqs).toEqual([{ number: 2, kind: "issue", need: "done", state: "pending", via: [], confirming: false }]);
  });

  test("a prerequisite not stored is missing and holds; the fenced and the free-text ones are not read", () => {
    const ws = imported([...pbi(1, "P0", "**前提**: #99\n前提: #3 が Done"), ...pbi(3, "P2", "```\n**前提**: #1\n```")]);
    const items = byNumber(ws);
    expect(items[1]!.prereqs).toEqual([{ number: 99, kind: null, need: "done", state: "missing", via: [], confirming: false }]);
    expect(items[3]!.prereqs).toEqual([]);
    expect(pick(ws)).toBe(3);
  });
});

test("waiting: a waits= pull request closed unmerged holds the PBI as withdrawn; an overlap= one closed unmerged lets it go on", () => {
  const ws = imported([
    issue(20, ["type:pbi"]), item(20, { Status: "In progress" }), comment(20, "c1", "<!-- pbi-complete:release waits=40 -->", "2026-10-02T00:00:00Z"),
    issue(21, ["type:pbi"]), item(21, { Status: "In progress" }), comment(21, "c2", "<!-- pbi-complete:release overlap=40 -->", "2026-10-02T00:00:00Z"),
    { objectKind: "pull-request", externalId: "PR_40", remote: { number: 40, state: "CLOSED", isDraft: false, labels: [], closes: [], mergeCommit: null, updatedAt: "2026-10-01T00:00:00Z", files: [], closedAt: null, mergedAt: null, head: null, headRefName: null, baseRefName: null, baseRefOid: null, mergeStateStatus: null, headCommittedAt: null, fileChanges: null, backlogTask: null }, fetchState: "fetched" },
  ]);
  const items = byNumber(ws);
  expect(items[20]!.waits).toEqual([{ number: 40, kind: "pr", open: null, state: "withdrawn", reason: "prerequisite", pbi: null }]);
  expect(items[21]!.waits).toEqual([{ number: 40, kind: "pr", open: false, state: "met", reason: "overlap", pbi: null }]);
  expect(isUnblocked(items[20]!)).toBe(false);
  expect(heldIn([items[20]!, items[21]!], "implement")).toMatchObject([{ item: { number: 20 }, stuck: [{ number: 40, state: "withdrawn" }] }]);
  expect(pickNext([items[20]!, items[21]!], "implement")).toMatchObject({ item: { number: 21 }, action: "complete" });
});

/** A stage Task of the PBI that left its slot (an error) between `from` and `to`. */
const endedStage = (ws: { id: string }, pbiNo: number, from: string, to: string, auto = false) => db.insertTask({ id: `t_${pbiNo}_${from}`, workspaceId: ws.id, title: "t", runner: "claude", cwd: "/work/app", scope: ["/work/app"], status: "error", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: { issue: pbiNo, action: "complete", ...(auto ? { auto: true as const } : {}) }, statusAt: Date.parse(to), createdAt: Date.parse(from), updatedAt: Date.parse(to) });

describe("a request with derived PBIs", () => {
  const ASKED = "2026-10-03T00:00:00Z";
  const ANSWERED = Date.parse("2026-10-04T00:00:00Z");
  /** Request 20 (PBIs 21, 22 closed, 23) asks, and the app keeps the answer to it. */
  function answered(text = "B: PBI を足す", opts: { screen?: boolean; comments?: BacklogSnapshotEntry[] } = {}) {
    const ws = imported([
      issue(20, ["type:request", "needs-decision"], { body: "## 派生 PBI\n- #21\n- #22\n- #23\n" }),
      issue(21, ["type:pbi"]), issue(22, ["type:pbi"], { state: "CLOSED", closedAt: "2026-10-02T00:00:00Z" }), issue(23, ["type:request"]),
      comment(20, "q1", "## 判断待ち\nどうする", ASKED),
      ...(opts.comments ?? []),
    ]);
    const question = { at: ASKED };
    answerStoredDecision(db, SOURCE, 20, text, ANSWERED, opts.screen === false ? { question, by: "task:t_x" } : { question, screen: true, heads: {} });
    return ws;
  }
  const answerLeft = (ws: { id: string; name: string; path: string }) => withStageTask(db, byNumber(ws)[20]!).pbis!.answerLeft;

  test("is listed as derived with how many of its PBIs are closed", () => {
    const ws = imported([
      issue(20, ["type:request"], { body: "## 派生 PBI\n- #21\n- #22\n- #23\n- #99（保存に無い）\n" }),
      issue(21, ["type:pbi"]), issue(22, ["type:pbi"], { state: "CLOSED", closedAt: "2026-10-02T00:00:00Z" }), issue(23, ["type:request"]),
    ]);
    expect(byNumber(ws)[20]).toMatchObject({ type: "request", stage: "derived", pbis: { total: 3, done: 1, answerLeft: false } });
    expect(byNumber(ws)[21]!.pbis).toBeNull();
    expect(byNumber(ws)[23]).toMatchObject({ stage: "request", pbis: null });
  });

  test("a screen answer is left to carry out until a stage Task works after it", () => {
    const ws = answered();
    expect(byNumber(ws)[20]!.stage).toBe("derived");
    expect(answerLeft(ws)).toBe(true);
    endedStage(ws, 20, "2026-10-03T01:00:00Z", "2026-10-03T02:00:00Z");
    expect(answerLeft(ws)).toBe(true);
    endedStage(ws, 20, "2026-10-04T01:00:00Z", "2026-10-04T02:00:00Z");
    expect(answerLeft(ws)).toBe(false);
  });

  test("a confirmation of the recommendation leaves nothing to carry out", () => {
    expect(answerLeft(answered(proceedAnswerLine({ at: ASKED, recommended: "A" }, { same: true })))).toBe(false);
  });

  test("an answer that was not given on the screen leaves nothing to carry out", () => {
    expect(answerLeft(answered("B", { screen: false }))).toBe(false);
  });

  test("a ## 結果 written after the answer ends it", () => {
    expect(answerLeft(answered("B", { comments: [comment(20, "r1", "## 結果\nPBI を足した", "2026-10-05T00:00:00Z")] }))).toBe(false);
  });

  test("a ## 結果 from before the answer does not end it", () => {
    expect(answerLeft(answered("B", { comments: [comment(20, "r1", "## 結果\n前の回", "2026-10-02T00:00:00Z")] }))).toBe(true);
  });
});

describe("overlap wait on a Task", () => {
  // PBI 21 waits on Task 14 (open), whose PBI is 30
  const world = (marks: string[], withParent = true, parentRead: BacklogSnapshotEntry["fetchState"] = "fetched") => imported([
    issue(21, ["type:pbi"]), item(21, { Status: "Ready" }), comment(21, "c2", "<!-- pbi-complete:release overlap=14 -->", "2026-10-02T00:00:00Z"),
    issue(14, ["type:task"], withParent ? { parent: 30 } : {}), { ...issue(30, ["type:pbi"], { subIssues: [14] }), fetchState: parentRead },
    ...marks.map((m, k) => comment(30, `c30_${k}`, m, `2026-10-03T0${k}:00:00Z`)),
  ]);
  const waits = (ws: { id: string; name: string; path: string }, active?: (n: number) => boolean) => {
    const items = readStoredBacklog(db, ws, active ? { active } : {}).items;
    return { wait: items.find((i) => i.number === 21)!, items };
  };

  test("an overlap wait on a Task of a PBI no session works on is met", () => {
    for (const marks of [[], ["<!-- pbi-complete:claim t1 -->", "<!-- pbi-complete:release -->"]]) {
      const { wait, items } = waits(world(marks));
      expect(wait.waits).toEqual([{ number: 14, kind: "issue", open: false, state: "met", reason: "overlap", pbi: { number: 30, title: "#30" } }]);
      expect(pickNext(items, "implement")).toMatchObject({ item: { number: 21 }, action: "complete" });
    }
  });

  test("an overlap wait on a Task of a PBI a session works on still waits", () => {
    const pending = (r: ReturnType<typeof waits>) => {
      expect(r.wait.waits).toMatchObject([{ number: 14, state: "pending", open: true }]);
      expect(pickNext(r.items, "implement")).toBeNull();
    };
    // first: a later world's marks stay stored for a PBI whose next read is not complete
    pending(waits(world([], true, "unavailable")));
    pending(waits(world([]), (n) => n === 30));
    pending(waits(world(["<!-- pbi-complete:claim t1 -->"])));
    pending(waits(world([], false)));
    pending(waits(world(["<!-- pbi-complete:claim t1 -->", "<!-- pbi-complete:release -->", "<!-- pbi-complete:takeover t2 -->"])));
  });

  test("a claim left by a stage Task that ended does not count as work on the PBI", () => {
    // the claim of PBI 30 (2026-10-03T00:00Z) was written while its stage Task ran, and the Task ended without a release
    const ws = world(["<!-- pbi-complete:claim t1 -->"]);
    expect(waits(ws).wait.waits).toMatchObject([{ number: 14, state: "pending" }]);
    endedStage(ws, 30, "2026-10-02T23:00:00Z", "2026-10-03T01:00:00Z");
    const { wait, items } = waits(ws);
    expect(wait.waits).toEqual([{ number: 14, kind: "issue", open: false, state: "met", reason: "overlap", pbi: { number: 30, title: "#30" } }]);
    expect(pickNext(items, "implement")).toMatchObject({ item: { number: 21 }, action: "complete" });
    // its place does not hold the PBI either, and a stage Task that runs again makes it work again
    expect(waits(ws, (n) => n === 30).wait.waits).toMatchObject([{ number: 14, state: "pending" }]);
    // a resume only planned (parked) keeps the claim as work
    expect(readStoredBacklog(db, ws, { parked: (n) => n === 30 }).items.find((i) => i.number === 21)!.waits).toMatchObject([{ number: 14, state: "pending" }]);
    expect(readStoredBacklog(db, ws).unheld).toEqual([30]);
    // a later stage Task that wrote no claim (a check) ends after it: the claim was still left by the earlier one
    endedStage(ws, 30, "2026-10-03T02:00:00Z", "2026-10-03T03:00:00Z");
    expect(waits(ws).wait.waits).toMatchObject([{ number: 14, state: "met" }]);
    expect(readStoredBacklog(db, ws).unheld).toEqual([30]);
  });

  test("a claim written after the stage Task ended still counts", () => {
    const ws = world(["<!-- pbi-complete:claim t1 -->"]);
    endedStage(ws, 30, "2026-10-02T21:00:00Z", "2026-10-02T22:00:00Z");
    expect(waits(ws).wait.waits).toMatchObject([{ number: 14, state: "pending", open: true }]);
    expect(readStoredBacklog(db, ws).unheld).toEqual([]);
  });

  test("a claim left by an ended stage Task does not hold the guard", async () => {
    const task = (n: number, parent: number, over: Partial<BacklogIssueData> = {}) => issue(n, ["type:task"], { body: "触る場所: `src/a.ts`", parent, ...over });
    const ws = imported([
      issue(21, ["type:pbi"], { subIssues: [22] }), item(21, { Status: "Ready" }), task(22, 21),
      issue(30, ["type:pbi"], { subIssues: [14] }), item(30, { Status: "In progress" }), task(14, 30, { updatedAt: new Date().toISOString() }), item(14, { Status: "In progress" }),
      comment(30, "c30", "<!-- pbi-complete:claim t1 -->", "2026-10-03T00:00:00Z"),
    ]);
    const others = async () => {
      const read = readStoredBacklog(db, ws);
      return (await readOthers(22, storedMaterial({ ...readStoredRecords(db, ws)!, turns: read.turns, unheld: read.unheld }, 22))).others.map((o) => o.ref);
    };
    expect(await others()).toEqual(["Task #14"]);
    endedStage(ws, 30, "2026-10-02T23:00:00Z", "2026-10-03T01:00:00Z");
    expect(await others()).toEqual([]);
  });
});

test("the Project owner is compared without case; changing the workspace's Project variable forgets the stored source", () => {
  const ws = imported([issue(3, ["type:pbi"]), item(3, { Status: "Ready" }, "Acme")]);
  expect(byNumber(ws)[3]!.stage).toBe("ready");
  db.setWorkspaceProjectVar(ws.id, "OTHER_PROJECT_URL");
  expect(readStoredBacklog(db, ws)).toEqual({ fetchedAt: null, items: [], changes: [] });
});

test("a database restored from a backup (snapshotTo) answers the same backlog and questions", () => {
  const ws = imported([issue(10, ["type:pbi", "needs-decision"]), comment(10, "c1", "## 判断待ち\n問い", "2026-10-03T00:00:00Z"), issue(1, ["type:request"])]);
  const before = readStoredBacklog(db, ws);
  db.snapshotTo(join(dir, "backup.db"));
  const restored = new Db(join(dir, "backup.db"));
  try {
    expect(readStoredBacklog(restored, ws)).toEqual(before);
    expect(before.items.find((i) => i.number === 10)!.decision!.body).toBe("## 判断待ち\n問い");
  } finally {
    restored.close();
  }
});

describe("pickNext overlap", () => {
  // PBI n with one open Task n0 naming `file`, Ready
  const pbi = (n: number, priority: string, file: string, status = "Ready") => [
    issue(n, ["type:pbi"], { subIssues: [n * 10] }), item(n, { Status: status, Priority: priority }), issue(n * 10, ["type:task"], { body: `触る場所: \`${file}\``, parent: n }),
  ];
  const pr = (n: number, files: string[] | null, over: { isDraft?: boolean; labels?: string[]; closes?: number[]; state?: "OPEN" | "CLOSED" | "MERGED"; updatedAt?: string } = {}): BacklogSnapshotEntry => ({
    objectKind: "pull-request", externalId: `PR_${n}`, fetchState: "fetched",
    remote: { number: n, state: over.state ?? "OPEN", isDraft: over.isDraft ?? false, labels: over.labels ?? [], closes: over.closes ?? [], mergeCommit: null, updatedAt: over.updatedAt ?? new Date().toISOString(), files, closedAt: null, mergedAt: null, head: null, headRefName: null, baseRefName: null, baseRefOid: null, mergeStateStatus: null, headCommittedAt: null, fileChanges: null, backlogTask: null },
  });
  const pick = (ws: { id: string; name: string; path: string }) => pickNext(readStoredBacklog(db, ws).items, "implement")?.item.number ?? null;

  test("a PBI whose Task names a file an open PR changes is skipped; the next one that does not overlap is picked, and all overlapping picks nothing", () => {
    const ws = imported([...pbi(1, "P0", "src/a.ts"), ...pbi(2, "P1", "src/b.ts"), pr(50, ["src/a.ts"], { closes: [9] })]);
    expect(byNumber(ws)[1]!.overlap).toEqual({ hits: [{ ref: "PR #50", path: "src/a.ts", pbi: null }], unknown: null, uncounted: [] });
    expect(byNumber(ws)[2]!.overlap).toBeNull();
    expect(pick(ws)).toBe(2);
    db.putBacklogSnapshot(SOURCE, { records: [pr(51, ["src/b.ts"])], cursor: null, syncedAt: 6000 });
    expect(pick(ws)).toBeNull();
    expect(overlapIn(readStoredBacklog(db, ws).items, "implement").map((i) => i.number)).toEqual([1, 2]);
  });

  test("a Draft or needs-decision PR, and the PBI's own PR, are not the other work; a closed PR is gone from the next pick", () => {
    const ws = imported([...pbi(1, "P0", "src/a.ts"), pr(50, ["src/a.ts"], { isDraft: true }), pr(51, ["src/a.ts"], { labels: ["needs-decision"] }), pr(53, ["src/a.ts"], { closes: [1] })]);
    expect(pick(ws)).toBe(1);
    db.putBacklogSnapshot(SOURCE, { records: [pr(54, ["src/a.ts"])], cursor: null, syncedAt: 6000 });
    expect(pick(ws)).toBeNull();
    // its only Task has an open PR of its own: the review and the merge are left, which no overlap holds
    db.putBacklogSnapshot(SOURCE, { records: [pr(52, ["src/a.ts"], { closes: [10] })], cursor: null, syncedAt: 6500 });
    expect(pick(ws)).toBe(1);
    db.putBacklogSnapshot(SOURCE, { records: [pr(52, ["src/a.ts"], { closes: [10], state: "CLOSED" })], cursor: null, syncedAt: 6600 });
    expect(pick(ws)).toBeNull();
    db.putBacklogSnapshot(SOURCE, { records: [pr(54, ["src/a.ts"], { state: "MERGED" })], cursor: null, syncedAt: 7000 });
    expect(pick(ws)).toBe(1);
  });

  test("an In progress Task of another PBI is the other work unless it asks (needs-decision); a PR untouched for 72 hours does not hold", () => {
    const ws = imported([...pbi(1, "P0", "src/a.ts"), issue(60, ["type:task"], { body: "`src/a.ts`", parent: 6, updatedAt: new Date().toISOString() }), item(60, { Status: "In progress" }), comment(6, "c6", "<!-- pbi-complete:claim t1 -->", "2026-10-02T00:00:00Z")]);
    expect(byNumber(ws)[1]!.overlap).toEqual({ hits: [{ ref: "Task #60", path: "src/a.ts", pbi: 6 }], unknown: null, uncounted: [] });
    db.putBacklogSnapshot(SOURCE, { records: [issue(60, ["type:task", "needs-decision"], { body: "`src/a.ts`", parent: 6, updatedAt: new Date().toISOString() })], cursor: null, syncedAt: 6000 });
    expect(pick(ws)).toBe(1);
    db.putBacklogSnapshot(SOURCE, { records: [pr(61, ["src/a.ts"], { updatedAt: "2026-01-01T00:00:00Z" })], cursor: null, syncedAt: 7000 });
    expect(pick(ws)).toBe(1);
  });

  // PBI 1 names src/a.ts; Task 60 of PBI 6 (In progress) names it too
  const idleWorld = (...marks: string[]) => imported([
    ...pbi(1, "P0", "src/a.ts"),
    issue(6, ["type:pbi"], { subIssues: [60] }),
    issue(60, ["type:task"], { body: "`src/a.ts`", parent: 6, updatedAt: new Date().toISOString() }), item(60, { Status: "In progress" }),
    ...marks.map((m, k) => comment(6, `c6_${k}`, m, `2026-10-02T00:0${k}:00Z`)),
  ]);
  const hitsOf = (ws: { id: string; name: string; path: string }, active?: (n: number) => boolean) => readStoredBacklog(db, ws, { active }).items.find((i) => i.number === 1)!.overlap;

  test("an In progress Task of a PBI no session works on is not other work", () => {
    // no mark at all, and a claim that a release ended: nobody holds PBI 6 and no stage Task runs
    expect(hitsOf(idleWorld())).toBeNull();
    db.putBacklogSnapshot(SOURCE, { records: [comment(6, "c6_9", "<!-- pbi-complete:claim t1 -->", "2026-10-02T00:00:00Z"), comment(6, "c6_10", "<!-- pbi-complete:release -->", "2026-10-02T01:00:00Z")], cursor: null, syncedAt: 6000 });
    expect(hitsOf(idleWorld())).toBeNull();
    // a Task with no parent is still counted
    const ws = imported([...pbi(1, "P0", "src/a.ts"), issue(61, ["type:task"], { body: "`src/a.ts`", updatedAt: new Date().toISOString() }), item(61, { Status: "In progress" })]);
    expect(hitsOf(ws)).toEqual({ hits: [{ ref: "Task #61", path: "src/a.ts", pbi: null }], unknown: null, uncounted: [] });
  });

  test("an In progress Task of a PBI a session works on is still other work", () => {
    // a stage Task runs (active) with no claim: counted, and shown as at work. PBI 7 has no comment stored at all
    const ws = imported([...pbi(1, "P0", "src/a.ts"), issue(7, ["type:pbi"], { subIssues: [70] }), issue(70, ["type:task"], { body: "`src/a.ts`", parent: 7, updatedAt: new Date().toISOString() }), item(70, { Status: "In progress" })]);
    expect(hitsOf(ws)).toBeNull(); // nobody works on PBI 7 yet
    expect(hitsOf(ws, (n) => n === 7)).toEqual({ hits: [{ ref: "Task #70", path: "src/a.ts", pbi: 7 }], unknown: null, uncounted: [] });
    // PBI 7's last read was not complete: a claim may not be stored yet, so it counts, as the guard counts it
    db.putBacklogSnapshot(SOURCE, { records: [{ ...issue(7, ["type:pbi"], { subIssues: [70] }), fetchState: "unavailable" }], cursor: null, syncedAt: 6000 });
    expect(hitsOf(ws)!.hits.map((h) => h.ref)).toEqual(["Task #70"]);
    // held: a claim only (PBI 6)
    const held = idleWorld("<!-- pbi-complete:claim t1 -->");
    expect(hitsOf(held)!.hits).toContainEqual({ ref: "Task #60", path: "src/a.ts", pbi: 6 });
  });

  test("the guard counts no In progress Task the app does not count", async () => {
    const guardRefs = async (ws: { id: string; name: string; path: string }) => (await readOthers(10, storedMaterial(readStoredRecords(db, ws)!, 10))).others.map((o) => o.ref);
    const ws = idleWorld();
    expect(hitsOf(ws)).toBeNull();
    expect(await guardRefs(ws)).toEqual([]);
    // a claim: both count it
    db.putBacklogSnapshot(SOURCE, { records: [comment(6, "c6_0", "<!-- pbi-complete:claim t1 -->", "2026-10-02T00:00:00Z")], cursor: null, syncedAt: 6000 });
    expect(hitsOf(ws)!.hits.map((h) => h.ref)).toEqual(["Task #60"]);
    expect(await guardRefs(ws)).toEqual(["Task #60"]);
  });

  test("pickNext overlap: a free Task lets the PBI go while another of its Tasks overlaps; a Task waiting on its sibling does not count", () => {
    const task = (n: number, parent: number, file: string, prereq = "") => issue(n, ["type:task"], { body: `触る場所: \`${file}\`${prereq}`, parent });
    const two = (a: BacklogSnapshotEntry, b: BacklogSnapshotEntry) => [issue(1, ["type:pbi"], { subIssues: [10, 11] }), item(1, { Status: "Ready" }), a, b];
    const busy = pr(50, ["src/a.ts", "src/c.ts"]);
    // one of the two overlaps: the PBI goes
    {
      const ws = imported([...two(task(10, 1, "src/a.ts"), task(11, 1, "src/b.ts")), busy]);
      expect(byNumber(ws)[1]!.overlap).toBeNull();
      expect(pick(ws)).toBe(1);
    }
    // both overlap: skipped, the hits of both
    {
      const ws = imported([...two(task(10, 1, "src/a.ts"), task(11, 1, "src/c.ts")), busy]);
      expect(byNumber(ws)[1]!.overlap).toEqual({ hits: [{ ref: "PR #50", path: "src/a.ts", pbi: null }, { ref: "PR #50", path: "src/c.ts", pbi: null }], unknown: null, uncounted: [] });
      expect(pick(ws)).toBeNull();
    }
    // the free one names the overlapping one: only that one can start, and the hit is its alone
    {
      const ws = imported([...two(task(10, 1, "src/a.ts"), task(11, 1, "src/b.ts", "\n\n**前提**: #10")), busy]);
      expect(byNumber(ws)[1]!.overlap).toEqual({ hits: [{ ref: "PR #50", path: "src/a.ts", pbi: null }], unknown: null, uncounted: [] });
      expect(pick(ws)).toBeNull();
    }
    // the free one waits on another PBI: only the overlapping one can start
    {
      const ws = imported([...two(task(10, 1, "src/a.ts"), task(11, 1, "src/b.ts", "\n\n**前提**: #70")), issue(70, ["type:pbi"]), busy]);
      expect(byNumber(ws)[1]!.overlap).toEqual({ hits: [{ ref: "PR #50", path: "src/a.ts", pbi: null }], unknown: null, uncounted: [] });
      expect(pick(ws)).toBeNull();
    }
    // none can start: all the open Tasks as one, as before
    {
      const ws = imported([...two(task(10, 1, "src/a.ts", "\n\n**前提**: #70"), task(11, 1, "src/b.ts", "\n\n**前提**: #70")), issue(70, ["type:pbi"]), busy]);
      expect(byNumber(ws)[1]!.overlap).toEqual({ hits: [{ ref: "PR #50", path: "src/a.ts", pbi: null }], unknown: null, uncounted: [] });
    }
    // a Task naming no path cannot be judged by the guard in the Task, so it does not count as free
    {
      const ws = imported([...two(task(10, 1, "src/a.ts"), issue(11, ["type:task"], { body: "パスの名指し無し", parent: 1 })), busy]);
      expect(byNumber(ws)[1]!.overlap).toEqual({ hits: [{ ref: "PR #50", path: "src/a.ts", pbi: null }], unknown: null, uncounted: [] });
      expect(pick(ws)).toBeNull();
    }
    // a PR not judged stays on the whole PBI, a free Task or not
    {
      const ws = imported([...two(task(10, 1, "src/a.ts"), task(11, 1, "src/b.ts")), busy, pr(51, null)]);
      expect(byNumber(ws)[1]!.overlap).toEqual({ hits: [], unknown: "PR #51 の変更ファイルが記録に無い", uncounted: [] });
      expect(pick(ws)).toBeNull();
    }
    // so it does when the only Task that can start names no path, as long as an open Task names one
    {
      const ws = imported([...two(issue(10, ["type:task"], { body: "パスの名指し無し", parent: 1 }), task(11, 1, "src/b.ts", "\n\n**前提**: #10")), pr(51, null)]);
      expect(byNumber(ws)[1]!.overlap).toEqual({ hits: [], unknown: "PR #51 の変更ファイルが記録に無い", uncounted: [] });
    }
  });

  // marks a few hours old: the places are read from release marks, which stop holding after 72 hours
  const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();

  test("backlog-next overlap: two PBIs that yielded to each other: one starts", () => {
    // PBI 1 (P0) and 2 (P1) name one path; each released naming the other's Task, 1 first. No stage Task, no claim: each waits for the other, so its place does not hold the other back
    const ws = imported([
      ...pbi(1, "P0", "src/a.ts"), ...pbi(2, "P1", "src/a.ts"),
      comment(1, "c1", "<!-- pbi-complete:release overlap=20 -->", ago(3)),
      comment(2, "c2", "<!-- pbi-complete:release overlap=10 -->", ago(2)),
    ]);
    const items = byNumber(ws);
    expect(items[1]!.overlap).toBeNull();
    expect(items[2]!.overlap).toBeNull();
    expect(pick(ws)).toBe(1);
  });

  test("a place of a PBI that cannot start does not block the guard", async () => {
    // P (2) and Q (3) yielded to merged PRs; Q's Task names P's path too, so Q waits for P's place and holds none; R (4) names what Q's place would hold
    const task = (n: number, parent: number, ...files: string[]) => issue(n, ["type:task"], { body: `触る場所: ${files.map((f) => `\`${f}\``).join("、")}`, parent });
    const ws = imported([
      issue(2, ["type:pbi"], { subIssues: [20] }), item(2, { Status: "Ready" }), task(20, 2, "src/a.ts"),
      issue(3, ["type:pbi"], { subIssues: [30, 901, 902] }), item(3, { Status: "Ready" }), task(30, 3, "src/a.ts", "src/q.ts"),
      issue(4, ["type:pbi"], { subIssues: [40] }), item(4, { Status: "Ready" }), task(40, 4, "src/q.ts"),
      pr(90, ["src/a.ts"], { state: "MERGED" }), pr(91, ["src/q.ts"], { state: "MERGED" }),
      comment(2, "c2", "<!-- pbi-complete:release overlap=90 -->", ago(3)),
      comment(3, "c3", "<!-- pbi-complete:release overlap=91 -->", ago(2)),
    ]);
    const { turns } = readStoredBacklog(db, ws);
    expect(turns!.map((t) => t.pbi)).toEqual([2]);
    expect(byNumber(ws)[4]!.overlap).toBeNull();
    // the guard in R's Task reads the same list: Q's place is not among the others, so R is not put behind it
    const { others } = await readOthers(40, storedMaterial({ ...readStoredRecords(db, ws)!, turns }, 40));
    expect(others.map((o) => o.ref)).toEqual(["Task #20"]);
    expect(others.some((o) => o.turn === 3)).toBe(false);
  });

  test("a place of a PBI the queue does not resume does not block the guard", async () => {
    // P (2) is In progress and yielded to a merged PR; B (3) names P's path. P's place holds B back, until the gate holds P (its last automatic Task failed with no event since)
    const task = (n: number, parent: number, ...files: string[]) => issue(n, ["type:task"], { body: `触る場所: ${files.map((f) => `\`${f}\``).join("、")}`, parent });
    const ws = imported([
      issue(2, ["type:pbi"], { subIssues: [20] }), item(2, { Status: "In progress" }), task(20, 2, "src/a.ts"),
      issue(3, ["type:pbi"], { subIssues: [30, 901, 902] }), item(3, { Status: "Ready" }), task(30, 3, "src/a.ts"),
      pr(90, ["src/a.ts"], { state: "MERGED" }),
      comment(2, "c2", "<!-- pbi-complete:release overlap=90 -->", ago(3)),
    ]);
    const guardRefs = async () => {
      const read = readStoredBacklog(db, ws);
      return (await readOthers(30, storedMaterial({ ...readStoredRecords(db, ws)!, turns: read.turns }, 30))).others.map((o) => o.turn);
    };
    // no stage Task on record: it keeps its place, in the app and in the guard
    expect(readStoredBacklog(db, ws).turns!.map((t) => t.pbi)).toEqual([2]);
    expect(await guardRefs()).toEqual([2]);
    // its last automatic stage Task failed after the release and no event came since: the gate holds its next start, so the queue does not resume it and it holds no place
    const from = ago(2);
    endedStage(ws, 2, from, ago(1), true);
    const read = readStoredBacklog(db, ws);
    expect(read.turns).toEqual([]);
    expect(read.items.find((i) => i.number === 3)!.overlap).toBeNull();
    expect(await guardRefs()).toEqual([]);
    // a stage Task that runs on it holds the place whatever its last Task
    expect(readStoredBacklog(db, ws, { active: (n) => n === 2 }).turns!.map((t) => t.pbi)).toEqual([2]);
    // an event after the Task ended (the person marks it reviewed) lets the queue resume it: the same place, the same since
    db.updateTask(`t_2_${from}`, { reviewedAt: Date.now() });
    expect(readStoredBacklog(db, ws).turns).toEqual([{ pbi: 2, since: readStoredBacklog(db, ws, { active: (n) => n === 2 }).turns![0]!.since, task: 20, paths: ["src/a.ts"] }]);
    expect(await guardRefs()).toEqual([2]);
  });

  test("a PBI with no stage Task on record keeps its place, even when its ## 状況 says it did not move", async () => {
    // P (2) still waits for the PR it yielded to, and has a resume's ## 状況 that says it did not move,
    // but this daemon has no stage Task of it
    const task = (n: number, parent: number, ...files: string[]) => issue(n, ["type:task"], { body: `触る場所: ${files.map((f) => `\`${f}\``).join("、")}`, parent });
    const ws = imported([
      issue(2, ["type:pbi"], { subIssues: [20] }), item(2, { Status: "In progress" }), task(20, 2, "src/a.ts"),
      issue(3, ["type:pbi"], { subIssues: [30, 901, 902] }), item(3, { Status: "Ready" }), task(30, 3, "src/a.ts"),
      pr(90, ["src/a.ts"]),
      comment(2, "c2", "<!-- pbi-complete:release overlap=90 -->", ago(3)),
      comment(2, "c2s", "## 状況\n進んでいない", ago(2)),
    ]);
    const read = readStoredBacklog(db, ws);
    expect(read.items.find((i) => i.number === 2)!.report).not.toBeNull();
    expect(read.turns!.map((t) => t.pbi)).toEqual([2]);
    const others = (await readOthers(30, storedMaterial({ ...readStoredRecords(db, ws)!, turns: read.turns }, 30))).others;
    expect(others.some((o) => o.turn === 2)).toBe(true);
  });

  test("a Task whose body changed is read for its paths again", () => {
    const ws = imported([...pbi(1, "P0", "src/a.ts"), ...pbi(2, "P1", "src/a.ts")]);
    const hits = () => readStoredBacklog(db, ws, { active: (n) => n === 1 }).items.find((i) => i.number === 2)!.overlap;
    expect(hits()).toEqual({ hits: [{ ref: "Task #10", path: "src/a.ts", pbi: 1 }], unknown: null, uncounted: [] });
    db.putBacklogSnapshot(SOURCE, { records: [issue(20, ["type:task"], { body: "触る場所: `src/z.ts`", parent: 2 })], cursor: null, syncedAt: 6000 });
    expect(hits()).toBeNull();
  });

  test("a Task at work whose body changed is read for its paths again", () => {
    const ws = imported([...pbi(1, "P0", "src/a.ts"), issue(60, ["type:task"], { body: "`src/a.ts`", parent: 6, updatedAt: new Date().toISOString() }), item(60, { Status: "In progress" }), comment(6, "c6", "<!-- pbi-complete:claim t1 -->", "2026-10-02T00:00:00Z")]);
    const hits = () => readStoredBacklog(db, ws).items.find((i) => i.number === 1)!.overlap;
    expect(hits()).toEqual({ hits: [{ ref: "Task #60", path: "src/a.ts", pbi: 6 }], unknown: null, uncounted: [] });
    db.putBacklogSnapshot(SOURCE, { records: [issue(60, ["type:task"], { body: "`src/z.ts`", parent: 6, updatedAt: new Date().toISOString() })], cursor: null, syncedAt: 6000 });
    expect(hits()).toBeNull();
    db.putBacklogSnapshot(SOURCE, { records: [issue(60, ["type:task"], { body: "`src/a.ts`", parent: 6, updatedAt: new Date().toISOString() })], cursor: null, syncedAt: 7000 });
    expect(hits()).toEqual({ hits: [{ ref: "Task #60", path: "src/a.ts", pbi: 6 }], unknown: null, uncounted: [] });
  });

  test("a PBI whose stage Task runs (active) holds its open Tasks as the other work, Ready or not; one that does not overlap starts too; without active nothing changes", () => {
    const ws = imported([...pbi(1, "P0", "src/a.ts"), ...pbi(2, "P1", "src/a.ts"), ...pbi(3, "P2", "src/c.ts")]);
    const read = (active?: (n: number) => boolean) => readStoredBacklog(db, ws, { active }).items;
    const at = (items: ReturnType<typeof read>, n: number) => items.find((i) => i.number === n)!;
    const on = read((n) => n === 1);
    expect(at(on, 2).overlap).toEqual({ hits: [{ ref: "Task #10", path: "src/a.ts", pbi: 1 }], unknown: null, uncounted: [] });
    expect(at(on, 1).overlap).toBeNull();
    expect(at(on, 3).overlap).toBeNull();
    expect(pickNext(on.filter((i) => i.number !== 1), "implement")?.item.number).toBe(3);
    // both start when the paths do not overlap
    expect(at(read((n) => n === 3), 2).overlap).toBeNull();
    expect(pickNext(read((n) => n === 3).filter((i) => i.number !== 3), "implement")?.item.number).toBe(1);
    // the default: nobody is active
    expect(at(read(), 2).overlap).toBeNull();
    expect(at(read(() => false), 2).overlap).toBeNull();
  });

  describe("what counts as working for the overlap judgement (workingStageTask)", () => {
    const stage = (id: string, issueNo: number, over: Record<string, unknown> = {}) => {
      const ws = db.listWorkspaces()[0]!;
      return db.insertTask({ id, workspaceId: ws.id, title: id, runner: "claude", cwd: "/work/app", scope: ["/work/app"], status: "running", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: { issue: issueNo, action: "complete" }, statusAt: 1, createdAt: 1, updatedAt: 1, ...over } as Parameters<Db["insertTask"]>[0]);
    };
    const overlapOf = (ws: { id: string; name: string; path: string }, n: number) => readStoredBacklog(db, ws, { active: (m) => !!db.workingStageTask(ws.id, m) }).items.find((i) => i.number === n)!.overlap;
    const two = () => imported([...pbi(1, "P0", "src/a.ts"), ...pbi(2, "P1", "src/a.ts")]);

    test("a planned resume does not make the PBI's unstarted Tasks overlap", () => {
      const ws = two();
      stage("t_resume", 2, { status: "error", resumeAt: Date.now() + 3_600_000, resumeReason: "usage-limit" });
      expect(db.activeStageTask(ws.id, 2)).not.toBeNull();
      expect(db.workingStageTask(ws.id, 2)).toBeNull();
      expect(overlapOf(ws, 1)).toBeNull();
    });

    test("the Tasks overlap again once the resume runs", () => {
      const ws = two();
      stage("t_resume", 2, { status: "error", resumeAt: Date.now() + 3_600_000, resumeReason: "usage-limit" });
      expect(overlapOf(ws, 1)).toBeNull();
      db.updateTask("t_resume", { status: "running", resumeAt: null, resumeReason: null });
      expect(overlapOf(ws, 1)).toEqual({ hits: [{ ref: "Task #20", path: "src/a.ts", pbi: 2 }], unknown: null, uncounted: [] });
    });

    test("a running stage Task keeps its unstarted Tasks as other work", () => {
      const hit = { hits: [{ ref: "Task #20", path: "src/a.ts", pbi: 2 }], unknown: null, uncounted: [] };
      const ws = two();
      stage("t_run", 2);
      expect(overlapOf(ws, 1)).toEqual(hit);
      db.updateTask("t_run", { status: "waiting" });
      expect(overlapOf(ws, 1)).toEqual(hit);
      db.updateTask("t_run", { status: "done" });
      expect(overlapOf(ws, 1)).toBeNull();
      // waiting for a run slot
      stage("t_queued", 2, { status: "idle" });
      db.setQueued("t_queued", "続き", 5, []);
      expect(overlapOf(ws, 1)).toEqual(hit);
      db.updateTask("t_queued", { status: "running" });
      db.updateTask("t_queued", { status: "done" });
      expect(overlapOf(ws, 1)).toBeNull();
      // a job it asked the daemon for, after its turn ended
      db.insertJob({ kind: "local-ci", taskId: "t_run", pr: 1, runner: null, cwd: "/work/app", startedAt: 4, repo: "", head: null, as: null, kinds: [] });
      expect(overlapOf(ws, 1)).toEqual(hit);
    });

    test("a Task whose PRs are merged and that only waits for a check is not other work", () => {
      const prOf = (n: number, closes: number[], state: "OPEN" | "MERGED", files: string[]): BacklogSnapshotEntry => ({
        objectKind: "pull-request", externalId: `PR_${n}`, fetchState: "fetched",
        remote: { number: n, state, isDraft: false, labels: [], closes, mergeCommit: null, updatedAt: new Date().toISOString(), files, closedAt: null, mergedAt: null, head: null, headRefName: null, baseRefName: null, baseRefOid: null, mergeStateStatus: null, headCommittedAt: null, fileChanges: null, backlogTask: null },
      });
      // the child of a PBI whose stage Task runs: In progress or not, a check-only Task is not other work either
      const ws2 = imported([...pbi(1, "P0", "src/a.ts"), ...pbi(2, "P1", "src/a.ts"), prOf(63, [20], "MERGED", ["src/a.ts"])]);
      stage("t_run", 2);
      expect(overlapOf(ws2, 1)).toBeNull();
      db.putBacklogSnapshot(SOURCE, { records: [item(20, { Status: "In progress" })], cursor: null, syncedAt: 7000 });
      expect(overlapOf(ws2, 1)).toBeNull();
      const checking = [issue(60, ["type:task"], { body: "`src/a.ts`", parent: 6, updatedAt: new Date().toISOString() }), item(60, { Status: "In progress" }), comment(6, "c6", "<!-- pbi-complete:claim t1 -->", "2026-10-02T00:00:00Z")];
      const ws = imported([...pbi(1, "P0", "src/a.ts"), ...checking, prOf(61, [60], "MERGED", ["src/a.ts"])]);
      expect(overlapOf(ws, 1)).toBeNull();
      db.putBacklogSnapshot(SOURCE, { records: [prOf(62, [60], "OPEN", ["src/a.ts"])], cursor: null, syncedAt: 6000 });
      expect(overlapOf(ws, 1)).toEqual({ hits: [{ ref: "PR #62", path: "src/a.ts", pbi: 6 }], unknown: null, uncounted: [] });
    });
  });

  test("a PR whose files are not all stored cannot be judged: it is not started and says why", () => {
    const ws = imported([...pbi(1, "P0", "src/a.ts"), pr(50, null)]);
    expect(byNumber(ws)[1]!.overlap).toEqual({ hits: [], unknown: "PR #50 の変更ファイルが記録に無い", uncounted: [] });
    expect(pick(ws)).toBeNull();
  });

  test("a directory only a Draft PR adds is still read as a directory in the Tasks' bodies (the vocabulary is every open PR's)", () => {
    const task = (n: number, parent: number) => issue(n, ["type:task"], { body: "`fresh/component/`", parent, updatedAt: new Date().toISOString() });
    const ws = imported([
      issue(1, ["type:pbi"], { subIssues: [10] }), item(1, { Status: "Ready" }), task(10, 1),
      issue(60, ["type:task"], { body: "fresh/component/ に足す", parent: 6, updatedAt: new Date().toISOString() }), item(60, { Status: "In progress" }), comment(6, "c6", "<!-- pbi-complete:claim t1 -->", "2026-10-02T00:00:00Z"),
      pr(50, ["fresh/component/a.ts"], { isDraft: true }),
    ]);
    expect(byNumber(ws)[1]!.overlap).toEqual({ hits: [{ ref: "Task #60", path: "fresh/component/", pbi: 6 }], unknown: null, uncounted: [] });
  });

  test("a PR that overlaps and one whose files are not all stored are both told: hits and the reason it cannot be judged", () => {
    const ws = imported([...pbi(1, "P0", "src/a.ts"), pr(50, ["src/a.ts"]), pr(51, null)]);
    expect(byNumber(ws)[1]!.overlap).toEqual({ hits: [{ ref: "PR #50", path: "src/a.ts", pbi: null }], unknown: "PR #51 の変更ファイルが記録に無い", uncounted: [] });
  });

  test("a PBI whose Tasks name no path is not judged", () => {
    const ws = imported([issue(1, ["type:pbi"], { subIssues: [10] }), item(1, { Status: "Ready" }), issue(10, ["type:task"], { body: "ふつうの文", parent: 1 }), pr(50, ["src/a.ts"])]);
    expect(byNumber(ws)[1]!.overlap).toBeNull();
    expect(pick(ws)).toBe(1);
  });
});

describe("sync of each item and of the workspace", () => {
  const NOW = 10_000;
  const sync = (ws: { id: string; name: string; path: string }, over: Parameters<typeof readStoredBacklog>[2] = {}) =>
    Object.fromEntries(readStoredBacklog(db, ws, { now: NOW, ...over }).items.map((i) => [i.number, i.sync]));
  const edit = (ws: { id: string }, n: number, value: string) => {
    const [id] = db.applyBacklogEdit(SOURCE, { records: [], operations: [{ issue: `I_${n}`, targetKind: "issue", target: `I_${n}`, kind: "set", field: "title", payload: value, base: `#${n}` }] }, 1);
    return id!;
  };

  test("a read Issue with nothing waiting is synced, with the time it was read", () => {
    const ws = imported([issue(1, ["type:request"])]);
    expect(sync(ws)[1]).toEqual({ state: "synced", reason: null, lastSuccessfulSync: 5000, retryAt: null, pendingCount: 0, conflicts: [], guarantee: "A" });
  });

  test("an incremental import vouches for an Issue it did not return: the last complete import is its time", () => {
    const ws = imported([issue(1, ["type:request"]), issue(2, ["type:request"])]);
    db.putBacklogSnapshot(SOURCE, { records: [issue(2, ["type:request"], { title: "changed" })], cursor: "C", syncedAt: 7000 });
    expect(sync(ws)[1]!.lastSuccessfulSync).toBe(7000);
  });

  test("an edit kept for a Task of a PBI is the PBI's pending too (its stage and completion come from the Tasks)", () => {
    const ws = imported([issue(1, ["type:pbi"], { subIssues: [10] }), item(1, { Status: "In progress" }), issue(10, ["type:task"])]);
    expect(sync(ws)[1]).toMatchObject({ state: "synced", pendingCount: 0 });
    edit(ws, 10, "task title");
    expect(sync(ws)[1]).toMatchObject({ state: "pending", pendingCount: 1 });
    // its detail says the same as its row
    expect(readStoredIssue(db, ws, 1, { now: NOW })!.sync).toMatchObject({ state: "pending", pendingCount: 1 });
    // the Task no longer readable (403) keeps its edit, in the row and in the detail alike
    db.putBacklogSnapshot(SOURCE, { records: [{ ...issue(10, ["type:task"]), fetchState: "forbidden", remote: null }], cursor: null, syncedAt: 6000 });
    expect(sync(ws)[1]).toMatchObject({ state: "pending", pendingCount: 1 });
    expect(readStoredIssue(db, ws, 1, { now: NOW })!.sync).toMatchObject({ state: "pending", pendingCount: 1 });
  });

  test("a stored edit is pending, a lost answer is pending as unknown, a refused one is an error", () => {
    const ws = imported([issue(1, ["type:request"]), issue(2, ["type:request"]), issue(3, ["type:request"])]);
    edit(ws, 1, "one");
    db.setBacklogOperationResult(edit(ws, 2, "two"), { status: "unknown" });
    db.setBacklogOperationResult(edit(ws, 3, "three"), { status: "failed", error: "permission" });
    const got = sync(ws);
    expect(got[1]).toMatchObject({ state: "pending", reason: null, pendingCount: 1 });
    expect(got[2]).toMatchObject({ state: "pending", reason: "unknown", pendingCount: 1 });
    expect(got[3]).toMatchObject({ state: "error", reason: "failed", pendingCount: 1 });
  });

  test("a held conflict carries the field and the three values, and wins over what waits", () => {
    const ws = imported([issue(1, ["type:request"])]);
    db.setBacklogOperationResult(edit(ws, 1, "mine"), { status: "conflict", error: "moved" });
    edit(ws, 1, "mine again");
    const c = sync(ws)[1]!;
    expect(c.state).toBe("conflict");
    expect(c.conflicts).toHaveLength(1);
    expect(c.conflicts[0]).toMatchObject({ field: "title", base: "#1", local: "mine", revision: expect.any(String) });
  });

  test("an import that failed or is held back is an error, and the last successful time does not move", () => {
    const ws = imported([issue(1, ["type:request"])]);
    db.setBacklogRetryAt(SOURCE, NOW + 60_000);
    expect(sync(ws)[1]).toMatchObject({ state: "error", reason: "import", lastSuccessfulSync: 5000, retryAt: NOW + 60_000 });
    db.setBacklogRetryAt(SOURCE, NOW - 1);
    expect(sync(ws)[1]).toMatchObject({ state: "synced", retryAt: null });
    expect(sync(ws, { importFailed: true })[1]).toMatchObject({ state: "error", reason: "import", lastSuccessfulSync: 5000 });
  });

  test("an edit waiting while GitHub is out of reach is pending (reason import, retryAt), not an error", () => {
    const ws = imported([issue(1, ["type:request"])]);
    edit(ws, 1, "one");
    db.setBacklogRetryAt(SOURCE, NOW + 60_000);
    expect(sync(ws)[1]).toMatchObject({ state: "pending", reason: "import", pendingCount: 1, retryAt: NOW + 60_000 });
  });

  test("a record GitHub no longer shows is not listed; its detail tells how it was last answered", () => {
    const ws = imported([issue(1, ["type:request"]), issue(2, ["type:request"]), issue(3, ["type:request"])]);
    // the next import: GitHub answered 404 / 403 for them; they keep the value they had
    db.putBacklogSnapshot(SOURCE, { records: [issue(1, ["type:request"]), { ...issue(2, ["type:request"]), fetchState: "unavailable", remote: null }, { ...issue(3, ["type:request"]), fetchState: "forbidden", remote: null }], cursor: null, syncedAt: 6000 });
    expect(Object.keys(sync(ws))).toEqual(["1"]);
    expect(readStoredIssue(db, ws, 1, { now: NOW })!.sync.state).toBe("synced");
    expect(readStoredIssue(db, ws, 2, { now: NOW })!.sync).toMatchObject({ state: "error", reason: "unavailable", lastSuccessfulSync: 5000 });
    expect(readStoredIssue(db, ws, 3, { now: NOW })!.sync).toMatchObject({ state: "error", reason: "forbidden" });
  });

  test("the workspace is told apart from another's: never imported is unfetched, an Issue made here has a localId and no number", () => {
    const other = db.upsertWorkspace({ name: "other", path: "/work/other", kind: "repo" });
    expect(workspaceSyncOf(db, other, { now: NOW }).sync).toMatchObject({ state: "error", reason: "unfetched", lastSuccessfulSync: null });
    const ws = imported([issue(1, ["type:request"])]);
    expect(workspaceSyncOf(db, ws, { now: NOW }).sync).toMatchObject({ state: "synced", lastSuccessfulSync: 5000 });
    const [id] = db.applyBacklogEdit(SOURCE, {
      records: [{ objectKind: "issue", externalId: "local:L1", local: { number: 0, title: "new", url: "", state: "OPEN", stateReason: null, body: "", labels: [], milestone: null, parent: null, subIssues: [], createdAt: "", updatedAt: "" } }],
      operations: [{ issue: "local:L1", targetKind: "issue", target: "local:L1", kind: "create", payload: { title: "new" } }],
    }, 1);
    const w = workspaceSyncOf(db, ws, { now: NOW });
    expect(w.creates).toEqual([{ localId: id!, title: "new", state: "pending" }]);
    expect(w.sync).toMatchObject({ state: "pending", pendingCount: 1 });
    // the items stay the numbered ones: nothing is started on a number not given yet
    expect(readStoredBacklog(db, ws).items.map((i) => i.number)).toEqual([1]);
    // its detail says pending too, not unfetched; an unknown send is told by its reason
    db.setBacklogOperationResult(id!, { status: "unknown" });
    expect(readStoredIssue(db, ws, id!, { now: NOW })!.sync).toMatchObject({ state: "pending", reason: "unknown" });
    expect(workspaceSyncOf(db, ws, { now: NOW }).creates[0]).toMatchObject({ state: "pending" });
  });

  test("a child kept here and not sent yet counts as the PBI's Task", () => {
    const ws = imported([issue(10, ["type:pbi"]), item(10, { Status: "Backlog" })]);
    expect(byNumber(ws)[10]!.tasks).toMatchObject({ total: 0 });
    const child = (n: number, over: Partial<BacklogIssueData>) => ({ ...issue(n, ["type:task"], { parent: 10, ...over }).remote!, title: `child ${n}` });
    // not numbered yet
    db.applyBacklogEdit(SOURCE, { records: [{ objectKind: "issue", externalId: "local:L9", local: { ...child(0, {}), url: "" } }], operations: [{ issue: "local:L9", targetKind: "issue", target: "local:L9", kind: "create", payload: { title: "child 0", parent: 10 } }] }, 1);
    expect(byNumber(ws)[10]!.tasks).toMatchObject({ total: 1, done: 0 });
    expect(readStoredIssue(db, ws, 10)!.waitingSubIssues).toEqual([{ localId: "L9", number: 0, title: "child 0", state: "OPEN" }]);
    // numbered, not in the parent's list yet: still one
    db.putBacklogSnapshot(SOURCE, { records: [issue(10, ["type:pbi"]), item(10, { Status: "Backlog" }), issue(11, ["type:task"], { parent: 10 })], cursor: null, syncedAt: 6000 });
    expect(readStoredIssue(db, ws, 10)!.waitingSubIssues.map((w) => w.number).sort((a, b) => a - b)).toEqual([0, 11]);
    // closed before GitHub lists it: counted as done
    db.putBacklogSnapshot(SOURCE, { records: [issue(10, ["type:pbi"]), item(10, { Status: "Backlog" }), issue(11, ["type:task"], { parent: 10, state: "CLOSED" })], cursor: null, syncedAt: 6500 });
    expect(byNumber(ws)[10]!.tasks).toMatchObject({ total: 2, done: 1 });
    // GitHub put it in the parent's list: counted once, no longer waiting
    db.putBacklogSnapshot(SOURCE, { records: [issue(10, ["type:pbi"], { subIssues: [11] }), item(10, { Status: "Backlog" }), issue(11, ["type:task"], { parent: 10 })], cursor: null, syncedAt: 7000 });
    expect(byNumber(ws)[10]!.tasks).toMatchObject({ total: 2 });
    expect(readStoredIssue(db, ws, 10)!.waitingSubIssues.map((w) => w.number)).toEqual([0]);
  });

  test("the workspace is the worst of its Issues; a create that GitHub already numbered is not a numberless one", () => {
    const ws = imported([issue(1, ["type:request"]), issue(2, ["type:request"])]);
    db.putBacklogSnapshot(SOURCE, { records: [issue(1, ["type:request"]), { ...issue(2, ["type:request"]), fetchState: "forbidden", remote: null }], cursor: null, syncedAt: 6000 });
    expect(workspaceSyncOf(db, ws, { now: NOW }).sync).toMatchObject({ state: "error", reason: "forbidden" });
    const [id] = db.applyBacklogEdit(SOURCE, { records: [], operations: [{ issue: "I_1", targetKind: "issue", target: "I_1", kind: "create", payload: { title: "made" } }] }, 1);
    db.setBacklogOperationResult(id!, { status: "pending", remoteId: "I_9" });
    expect(workspaceSyncOf(db, ws, { now: NOW }).creates).toEqual([]);
  });

  test("the workspace lists the Issues that hold operations, Closed ones too, by number", () => {
    const ws = imported([issue(1, ["type:pbi"]), issue(2, ["type:pbi"], { state: "CLOSED" }), issue(3, ["type:pbi"], { state: "CLOSED" }), issue(4, ["type:pbi"], { state: "CLOSED" })]);
    db.setBacklogOperationResult(edit(ws, 2, "mine"), { status: "conflict", error: "moved" });
    db.applyBacklogEdit(SOURCE, { records: [], operations: [{ issue: "I_3", targetKind: "comment", target: "local:c3", kind: "comment", payload: { body: "hi" } }] }, 1);
    db.setBacklogOperationResult(edit(ws, 4, "sent"), { status: "done" });
    const url = (n: number) => `https://github.com/acme/app/issues/${n}`;
    expect(workspaceSyncOf(db, ws, { now: NOW }).issues).toEqual([
      // the title as shown: the edit held in the conflict over what GitHub answered
      { number: 2, title: "mine", url: url(2), closed: true, state: "conflict", pendingCount: 1, conflictCount: 1 },
      { number: 3, title: "#3", url: url(3), closed: true, state: "pending", pendingCount: 1, conflictCount: 0 },
    ]);
    // they are not items: the list keeps the open ones
    expect(readStoredBacklog(db, ws).items.map((i) => i.number)).toEqual([1]);
  });

  test("the detail of an Issue is an error while the workspace's import failed, as its list row is", () => {
    const ws = imported([issue(1, ["type:request"])]);
    expect(readStoredIssue(db, ws, 1, { now: NOW, importFailed: true })!.sync).toMatchObject({ state: "error", reason: "import" });
    expect(readStoredIssue(db, ws, 1, { now: NOW })!.sync.state).toBe("synced");
  });
});

describe("close with a reason", () => {
  const reasonOf = (ws: { id: string }, ref: number | string) => {
    const i = readStoredIssue(db, ws, ref)!.issue;
    return { state: i.state, stateReason: i.stateReason };
  };
  const ops = () => db.listPendingBacklogOperations(SOURCE).map((o) => ({ field: o.field, payload: o.payload, base: o.base, status: o.status }));

  test("an open Issue closed NOT_PLANNED shows it while the edit waits: the close, then the reason changed from completed", () => {
    const ws = imported([issue(1, ["type:task"])]);
    editStoredIssue(db, SOURCE, 1, { state: "CLOSED", stateReason: "NOT_PLANNED" });
    expect(reasonOf(ws, 1)).toEqual({ state: "CLOSED", stateReason: "NOT_PLANNED" });
    expect(ops()).toEqual([
      { field: "state", payload: "CLOSED", base: "OPEN", status: "pending" },
      { field: "stateReason", payload: "NOT_PLANNED", base: "COMPLETED", status: "pending" },
    ]);
    // an import before the close is sent: GitHub's open Issue is not in conflict with the reason waiting on the close
    db.putBacklogSnapshot(SOURCE, { records: [issue(1, ["type:task"])], cursor: null, syncedAt: 6000 });
    expect(ops().map((o) => o.status)).toEqual(["pending", "pending"]);
    expect(reasonOf(ws, 1)).toEqual({ state: "CLOSED", stateReason: "NOT_PLANNED" });
  });

  test("a reason change of one closed, reopened on GitHub before it is sent, is held as a conflict", () => {
    imported([issue(1, ["type:task"], { state: "CLOSED", stateReason: "COMPLETED" })]);
    editStoredIssue(db, SOURCE, 1, { state: "CLOSED", stateReason: "NOT_PLANNED" });
    db.putBacklogSnapshot(SOURCE, { records: [issue(1, ["type:task"], { stateReason: "REOPENED" })], cursor: null, syncedAt: 6000 });
    expect(ops()).toEqual([{ field: "stateReason", payload: "NOT_PLANNED", base: "COMPLETED", status: "conflict" }]);
  });

  test("a completed Issue gets its reason changed alone; COMPLETED on an open one is the close alone", () => {
    const ws = imported([issue(1, ["type:task"], { state: "CLOSED", stateReason: "COMPLETED" }), issue(2, ["type:task"])]);
    editStoredIssue(db, SOURCE, 1, { state: "CLOSED", stateReason: "NOT_PLANNED" });
    editStoredIssue(db, SOURCE, 2, { state: "CLOSED", stateReason: "COMPLETED" });
    expect(ops()).toEqual([
      { field: "stateReason", payload: "NOT_PLANNED", base: "COMPLETED", status: "pending" },
      { field: "state", payload: "CLOSED", base: "OPEN", status: "pending" },
    ]);
    expect(reasonOf(ws, 1)).toEqual({ state: "CLOSED", stateReason: "NOT_PLANNED" });
    // the same reason again changes nothing
    expect(editStoredIssue(db, SOURCE, 1, { state: "CLOSED", stateReason: "NOT_PLANNED" }).operations).toEqual([]);
  });

  test("a reason added while a close without one waits is changed from completed, what GitHub has once the close is sent", () => {
    const ws = imported([issue(1, ["type:task"])]);
    editStoredIssue(db, SOURCE, 1, { state: "CLOSED" });
    editStoredIssue(db, SOURCE, 1, { state: "CLOSED", stateReason: "NOT_PLANNED" });
    expect(ops()).toEqual([
      { field: "state", payload: "CLOSED", base: "OPEN", status: "pending" },
      { field: "stateReason", payload: "NOT_PLANNED", base: "COMPLETED", status: "pending" },
    ]);
    expect(reasonOf(ws, 1)).toEqual({ state: "CLOSED", stateReason: "NOT_PLANNED" });
  });

  test("a reopened Issue (REOPENED) closed and then given a reason: changed from completed; GitHub's null reason is the base as it is", () => {
    const ws = imported([issue(1, ["type:task"], { stateReason: "REOPENED" }), issue(2, ["type:task"], { state: "CLOSED", stateReason: null })]);
    editStoredIssue(db, SOURCE, 1, { state: "CLOSED" });
    expect(reasonOf(ws, 1)).toEqual({ state: "CLOSED", stateReason: "COMPLETED" });
    editStoredIssue(db, SOURCE, 1, { state: "CLOSED", stateReason: "NOT_PLANNED" });
    editStoredIssue(db, SOURCE, 2, { state: "CLOSED", stateReason: "NOT_PLANNED" });
    expect(ops()).toEqual([
      { field: "state", payload: "CLOSED", base: "OPEN", status: "pending" },
      { field: "stateReason", payload: "NOT_PLANNED", base: "COMPLETED", status: "pending" },
      { field: "stateReason", payload: "NOT_PLANNED", base: null, status: "pending" },
    ]);
  });

  test("a reopen, a comment, then a close NOT_PLANNED of one closed NOT_PLANNED: an import before the send leaves the reason to the send", () => {
    const ws = imported([issue(1, ["type:task"], { state: "CLOSED", stateReason: "NOT_PLANNED" })]);
    editStoredIssue(db, SOURCE, 1, { state: "OPEN" });
    expect(reasonOf(ws, 1)).toEqual({ state: "OPEN", stateReason: null });
    // the comment keeps the reopen apart from the close: both are sent, and GitHub's reason after them is completed
    commentStoredIssue(db, SOURCE, 1, "重複でした");
    editStoredIssue(db, SOURCE, 1, { state: "CLOSED", stateReason: "NOT_PLANNED" });
    db.putBacklogSnapshot(SOURCE, { records: [issue(1, ["type:task"], { state: "CLOSED", stateReason: "NOT_PLANNED" })], cursor: null, syncedAt: 6000 });
    expect(ops().filter((o) => o.field === "stateReason")).toEqual([{ field: "stateReason", payload: "NOT_PLANNED", base: "COMPLETED", status: "pending" }]);
    expect(reasonOf(ws, 1)).toEqual({ state: "CLOSED", stateReason: "NOT_PLANNED" });
  });

  test("a reopen still waiting taken back by a close COMPLETED of one closed NOT_PLANNED: the reason is changed from GitHub's", () => {
    const ws = imported([issue(1, ["type:task"], { state: "CLOSED", stateReason: "NOT_PLANNED" })]);
    editStoredIssue(db, SOURCE, 1, { state: "OPEN" });
    editStoredIssue(db, SOURCE, 1, { state: "CLOSED", stateReason: "COMPLETED" });
    // the two state edits are one that writes nothing; the reason is what changes GitHub
    expect(ops()).toEqual([
      { field: "state", payload: "CLOSED", base: "CLOSED", status: "pending" },
      { field: "stateReason", payload: "COMPLETED", base: "NOT_PLANNED", status: "pending" },
    ]);
    expect(reasonOf(ws, 1)).toEqual({ state: "CLOSED", stateReason: "COMPLETED" });
  });

  test("a reason still waiting from before the reopen: closing back to GitHub's reason takes it back", () => {
    const ws = imported([issue(1, ["type:task"], { state: "CLOSED", stateReason: "NOT_PLANNED" })]);
    editStoredIssue(db, SOURCE, 1, { state: "CLOSED", stateReason: "COMPLETED" });
    editStoredIssue(db, SOURCE, 1, { state: "OPEN" });
    editStoredIssue(db, SOURCE, 1, { state: "CLOSED", stateReason: "NOT_PLANNED" });
    // the reason waiting is one with the new one: GitHub already has it, so the send writes nothing
    expect(ops()).toEqual([
      { field: "stateReason", payload: "NOT_PLANNED", base: "NOT_PLANNED", status: "pending" },
      { field: "state", payload: "CLOSED", base: "CLOSED", status: "pending" },
    ]);
    expect(reasonOf(ws, 1)).toEqual({ state: "CLOSED", stateReason: "NOT_PLANNED" });
  });

  test("an Issue whose create is not sent is refused with 409 and nothing kept", () => {
    const ws = imported([]);
    const { localId } = createStoredIssue(db, SOURCE, { title: "new", body: "", labels: [], milestone: null, parent: null, fields: null });
    const before = ops();
    let err: unknown;
    try {
      editStoredIssue(db, SOURCE, localId, { state: "CLOSED", stateReason: "NOT_PLANNED" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BacklogEditError);
    expect((err as BacklogEditError).status).toBe(409);
    expect(ops()).toEqual(before);
    expect(reasonOf(ws, localId)).toEqual({ state: "OPEN", stateReason: null });
  });

  test("the API input takes a reason only with state CLOSED (400 otherwise), and no DUPLICATE", () => {
    const ok = (e: object) => BacklogEditInput.safeParse({ workspaceId: "ws", ...e }).success;
    expect(ok({ state: "CLOSED", stateReason: "NOT_PLANNED" })).toBe(true);
    expect(ok({ state: "CLOSED", stateReason: "COMPLETED" })).toBe(true);
    expect(ok({ stateReason: "NOT_PLANNED" })).toBe(false);
    expect(ok({ state: "OPEN", stateReason: "NOT_PLANNED" })).toBe(false);
    expect(ok({ state: "CLOSED", stateReason: "DUPLICATE" })).toBe(false);
  });
});

describe("questions the work goes on from with their recommendation", () => {
  const GO = "## 判断待ち\n\n**問い**: どちらか\n**選択肢**:\n- A: 置き換える\n- B: 足す\n**推奨**: A — 戻せる\n**進め方**: 推奨で進める — 戻せる変更\n#901 を先にするか、#902 を先にするか";
  const WAIT = "## 判断待ち\n\n**問い**: 公開するか\n**進め方**: 止めて待つ — 公開";
  const NOW = Date.parse("2026-10-06T00:00:00Z");
  // the workspace's checkout (a folder the read can list)
  const checkout = () => { mkdirSync(join(dir, "checkout", "src"), { recursive: true }); return join(dir, "checkout"); };
  const read = (ws: { id: string; name: string; path: string }) => readStoredBacklog(db, { ...ws, path: checkout() }, { now: NOW });

  test("pickNext: an item with only a proceeding question (no label) is not asked as a waiting decision and is held from 実装 while the recommendation is unconfirmed; one with a question that waits (labelled) is not picked", () => {
    const ws = imported([
      issue(1, ["type:pbi"], { subIssues: [901, 902] }), item(1, { Status: "Ready", Priority: "P1" }), comment(1, "c1", GO, "2026-10-05T00:00:00Z"),
      issue(2, ["type:pbi", "needs-decision"]), item(2, { Status: "Ready", Priority: "P0" }), comment(2, "c2", WAIT, "2026-10-05T00:00:00Z"),
    ]);
    const b = read(ws);
    expect(Object.fromEntries(b.items.map((i) => [i.number, i.stage]))).toEqual({ 1: "ready", 2: "needs-decision" });
    // the recommendation is not confirmed yet: the 実装 slot does not take it (`unconfirmed`); the labelled one waits as before
    expect(pickNext(b.items, "implement")).toBeNull();
    expect(b.items.find((i) => i.number === 1)?.unconfirmed).toEqual([1]);
    expect(b.proceeding).toEqual([{ workspaceId: ws.id, workspaceName: "app", issue: { number: 1, url: "https://github.com/acme/app/issues/1" }, pbi: { number: 1, title: "#1", url: "https://github.com/acme/app/issues/1", open: true }, body: GO, at: "2026-10-05T00:00:00Z", answer: null, withdrawn: null, closedAt: null, recorded: false }]);
  });

  test("a Task's question belongs to its parent PBI, closed Tasks too; a PBI closed within the day is listed as closed, one closed earlier is not; the newest question of a labelled Issue is the waiting one", () => {
    const ws = imported([
      issue(3, ["type:pbi"], { subIssues: [30, 901, 902] }), item(3, { Status: "In progress" }), issue(30, ["type:task"], { parent: 3, state: "CLOSED" }), comment(30, "c1", GO, "2026-10-04T00:00:00Z"),
      issue(4, ["type:pbi"], { state: "CLOSED", closedAt: "2026-10-05T12:00:00Z", subIssues: [901, 902] }), comment(4, "c2", GO, "2026-10-04T00:00:00Z"),
      issue(5, ["type:pbi"], { state: "CLOSED", closedAt: "2026-10-01T00:00:00Z", subIssues: [901, 902] }), comment(5, "c3", GO, "2026-09-30T00:00:00Z"),
      // labelled by mistake with a proceeding line: the label says it waits, so it is the item's waiting decision only
      issue(6, ["type:pbi", "needs-decision"]), comment(6, "c4", GO, "2026-10-03T00:00:00Z"), comment(6, "c5", GO.replace("どちらか", "次の問い"), "2026-10-04T00:00:00Z"),
    ]);
    const b = read(ws);
    expect(b.proceeding!.map((q) => [q.issue.number, q.pbi.number, q.pbi.open, q.closedAt, q.at])).toEqual([
      [30, 3, true, null, "2026-10-04T00:00:00Z"],
      [4, 4, false, "2026-10-05T12:00:00Z", "2026-10-04T00:00:00Z"],
      [6, 6, true, null, "2026-10-03T00:00:00Z"],
    ]);
    expect(b.items.find((i) => i.number === 6)).toMatchObject({ stage: "needs-decision", decision: { at: "2026-10-04T00:00:00Z" } });
  });

  test("answers: one that names its question answers that one only; one written by hand answers the newest question before it; a confirmation is not the answer a stage waits for", () => {
    const q1 = "2026-10-03T00:00:00Z";
    const q2 = "2026-10-04T00:00:00Z";
    const confirm = `## 回答\n\n${proceedAnswerLine({ at: "2026-10-03T00:00:00.000Z", recommended: "A" }, { same: true, batch: true })}`;
    expect(confirm).toBe(`## 回答\n\n${PROCEED_CONFIRMED} A（まとめて） — 問い 2026-10-03T00:00:00.000Z`);
    expect(proceedAnswerLine({ at: q2, recommended: "A" }, { same: false, choice: "B" })).toBe(`${PROCEED_OVERTURNED} A → B — 問い ${q2}`);
    expect(proceedAnswerLine({ at: q2, recommended: "A" }, { same: false, choice: null })).toBe(`${PROCEED_OVERTURNED} A → 自由文 — 問い ${q2}`);
    const nodes = [{ body: GO, createdAt: q1 }, { body: GO, createdAt: q2 }, { body: confirm, createdAt: "2026-10-05T00:00:00Z" }];
    expect(proceedingAnswer(nodes, { at: q1 })?.at).toBe("2026-10-05T00:00:00Z");
    expect(proceedingAnswer(nodes, { at: q2 })).toBeNull();
    // an answer made while the question carried the time the service received it (a send delay after it was written)
    const written = [{ body: GO, createdAt: "2026-10-03T00:00:00.000Z" }, { body: GO, createdAt: "2026-10-04T00:00:00.000Z" }];
    const named = (at: string) => ({ body: `## 回答\n\n${proceedAnswerLine({ at, recommended: "A" }, { same: false, choice: "B" })}`, createdAt: "2026-10-05T00:00:00Z" });
    expect(proceedingAnswer([...written, named("2026-10-03T00:01:00Z")], { at: written[0]!.createdAt })?.at).toBe("2026-10-05T00:00:00Z");
    expect(proceedingAnswer([...written, named("2026-10-03T00:01:00Z")], { at: written[1]!.createdAt })).toBeNull();
    expect(proceedingAnswer([...written, named("2026-10-04T00:01:00Z")], { at: written[0]!.createdAt })).toBeNull();
    expect(proceedingAnswer([...written, named("2026-10-04T00:01:00Z")], { at: written[1]!.createdAt })?.at).toBe("2026-10-05T00:00:00Z");
    // a question sent at once: GitHub's time is its written time cut to the second
    const atOnce = [{ body: GO, createdAt: "2026-10-03T00:00:00.300Z" }];
    expect(proceedingAnswer([...atOnce, named("2026-10-03T00:00:00Z")], { at: atOnce[0]!.createdAt })?.at).toBe("2026-10-05T00:00:00Z");
    const hand = [...nodes.slice(0, 2), { body: "## 回答\nB で", createdAt: "2026-10-05T00:00:00Z" }];
    expect(proceedingAnswer(hand, { at: q1 })).toBeNull();
    expect(proceedingAnswer(hand, { at: q2 })?.body).toBe("## 回答\nB で");

    const ws = imported([issue(7, ["type:pbi"], { subIssues: [901, 902] }), item(7, { Status: "Ready" }), comment(7, "c1", GO, q1), comment(7, "c2", confirm, "2026-10-05T12:00:00Z")]);
    expect(read(ws).proceeding).toMatchObject([{ issue: { number: 7 }, answer: null }]);
    appAnswered(db, SOURCE);
    const b = read(ws);
    expect(b.items[0]).toMatchObject({ number: 7, answeredAt: null });
    expect(b.proceeding).toMatchObject([{ issue: { number: 7 }, answer: { at: "2026-10-05T12:00:00Z" } }]);
    // answered more than a day ago: no longer listed
    expect(readStoredBacklog(db, ws, { now: NOW + 2 * 86_400_000 }).proceeding).toEqual([]);
  });

  test("unconfirmed: an unanswered question holds its PBI, the request the PBI came from, and a Task's question its parent PBI; a `## 回答` the app did not write holds on, the app's own answer releases", () => {
    const ws = imported([
      // a request asked on directly: its PBI (from the request) and the request itself are held
      issue(20, ["type:request"]), comment(20, "q20", GO, "2026-10-05T00:00:00Z"),
      issue(21, ["type:pbi"], { body: "## 元要望\n#20 の要望\n" }), item(21, { Status: "Ready" }),
      // a question on a Task of a PBI holds the PBI
      issue(23, ["type:pbi"], { subIssues: [231] }), item(23, { Status: "Ready" }), issue(231, ["type:task"], { parent: 23 }), comment(231, "q231", GO, "2026-10-04T00:00:00Z"),
      // a question on a PBI, answered on GitHub by hand: not an answer the app wrote, so it still holds
      issue(27, ["type:pbi"]), item(27, { Status: "Ready" }), comment(27, "q27", GO, "2026-10-04T00:00:00Z"), comment(27, "a27", "## 回答\n\nB で", "2026-10-05T01:00:00Z"),
    ]);
    expect(Object.fromEntries(read(ws).items.map((i) => [i.number, i.unconfirmed]))).toEqual({ 20: [20], 21: [20], 23: [231], 27: [27] });
    // the app's own answer to that question releases it (the PBI and the request it came from keep the others' holds)
    appAnswered(db, SOURCE);
    expect(Object.fromEntries(read(ws).items.map((i) => [i.number, i.unconfirmed]))).toEqual({ 20: [20], 21: [20], 23: [231], 27: [] });
  });

  test("unconfirmed: a closed PBI's question holds nothing, and a PBI with no question holds nothing", () => {
    const ws = imported([
      issue(28, ["type:pbi"], { state: "CLOSED", closedAt: "2026-10-05T12:00:00Z" }), comment(28, "q28", GO, "2026-10-04T00:00:00Z"),
      issue(29, ["type:pbi"]), item(29, { Status: "Ready" }),
    ]);
    expect(read(ws).items.map((i) => [i.number, i.unconfirmed])).toEqual([[29, []]]);
  });

  test("a question the app wrote is on record: the view marks it and its PBI holds it as recorded; one put on the service by hand is not", () => {
    const ws = imported([
      issue(40, ["type:pbi"]), item(40, { Status: "Ready" }), comment(40, "q40", GO, "2026-10-05T00:00:00Z"),
      issue(41, ["type:pbi"]), item(41, { Status: "Ready" }), comment(41, "q41", GO, "2026-10-05T00:00:00Z"),
    ]);
    appWrote(db, SOURCE, "## 判断待ち", (id) => id === "q40");
    const b = read(ws);
    const asked = (n: number) => b.proceeding!.find((q) => q.issue.number === n);
    expect(asked(40)?.recorded).toBe(true);
    expect(asked(41)?.recorded).toBe(false);
    expect(Object.fromEntries(b.items.map((i) => [i.number, [i.unconfirmed, i.unconfirmedRecorded]]))).toEqual({ 40: [[40], [40]], 41: [[41], []] });
    expect(readStoredIssue(db, ws, 40)?.comments.find((c) => c.id === "q40")).toMatchObject({ recordedQuestion: true });
    expect(readStoredIssue(db, ws, 41)?.comments.find((c) => c.id === "q41")?.recordedQuestion).toBeUndefined();
  });

  test("a question the app wrote and someone rewrote on the service is no longer on record: no mark, not held as recorded", () => {
    const rows = (body: string) => [issue(40, ["type:pbi"]), item(40, { Status: "Ready" }), comment(40, "q40", body, "2026-10-05T00:00:00Z")];
    const ws = imported(rows(GO));
    appWrote(db, SOURCE, "## 判断待ち");
    expect(read(ws).items[0]?.unconfirmedRecorded).toEqual([40]);
    db.putBacklogSnapshot(SOURCE, { records: rows(GO.replace("**推奨**:", "**推奨**: B — 書き換えた。元は")), cursor: null, syncedAt: Date.now() });
    const b = read(ws);
    expect(b.proceeding!.find((q) => q.issue.number === 40)?.recorded).toBe(false);
    // still held from starting on its own (the hold counts any question), but not named to the planning stages
    expect([b.items[0]?.unconfirmed, b.items[0]?.unconfirmedRecorded]).toEqual([[40], []]);
    expect(readStoredIssue(db, ws, 40)?.comments.find((c) => c.id === "q40")?.recordedQuestion).toBeUndefined();
  });

  test("answerStoredDecision takes the label off only where it is on", () => {
    imported([issue(8, ["type:pbi"]), issue(9, ["type:pbi", "needs-decision"])]);
    answerStoredDecision(db, SOURCE, 8, "A");
    answerStoredDecision(db, SOURCE, 9, "A");
    expect(db.listPendingBacklogOperations(SOURCE).map((o) => [o.issue, o.kind, o.field])).toEqual([["I_8", "comment", null], ["I_9", "comment", null], ["I_9", "set", "label:needs-decision"]]);
  });

  test("storedEnds: a closed Issue, a merged and a closed PR have ended, with when; an open one and a number not stored have not", () => {
    const pr = (n: number, state: "OPEN" | "CLOSED" | "MERGED", over: object = {}): BacklogSnapshotEntry => ({ objectKind: "pull-request", externalId: `PR_${n}`, fetchState: "fetched", remote: { number: n, state, isDraft: false, labels: [], closes: [], mergeCommit: null, updatedAt: "2026-10-02T00:00:00Z", files: [], closedAt: null, mergedAt: null, head: null, headRefName: null, baseRefName: null, baseRefOid: null, mergeStateStatus: null, headCommittedAt: null, fileChanges: null, backlogTask: null, ...over } });
    const ws = imported([issue(1, ["type:pbi"]), issue(2, ["type:task"], { state: "CLOSED", closedAt: "2026-10-03T00:00:00Z" }), pr(11, "OPEN"), pr(12, "MERGED", { mergedAt: "2026-10-04T00:00:00Z" }), pr(13, "CLOSED", { closedAt: "2026-10-05T00:00:00Z" })]);
    const end = storedEnds(db, ws);
    expect([1, 2, 11, 12, 13, 99].map(end)).toEqual([null, { kind: "issue", state: "CLOSED", at: Date.parse("2026-10-03T00:00:00Z") }, null, { kind: "pr", state: "MERGED", at: Date.parse("2026-10-04T00:00:00Z") }, { kind: "pr", state: "CLOSED", at: Date.parse("2026-10-05T00:00:00Z") }, null]);
  });
});

test("a claim counts while the Task that wrote it works or waits for the person", () => {
  const ws = imported([30, 31, 32, 33, 34, 35, 36].flatMap((n) => [issue(n, ["type:pbi"]), item(n, { Status: "Ready" })]).concat(comment(36, "c36", "<!-- pbi-complete:claim t1 -->", "2026-10-03T00:00:00Z")));
  const now = Date.now();
  const make = (id: string, over: Record<string, unknown>) => db.insertTask({ id, workspaceId: ws.id, title: id, runner: "claude", cwd: "/work/app", scope: ["/work/app"], status: "running", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: now, createdAt: now - 5000, updatedAt: now, ...over } as Parameters<Db["insertTask"]>[0]);
  // conversation Tasks (no stage): at work, finished, asking the person; a stage Task of PBI 35 that wrote its claim and ended
  make("t_work", {});
  make("t_done", { status: "done", outcome: "finished" });
  make("t_asks", { status: "done", outcome: "needs_action" });
  make("t_stage", { status: "error", stage: { issue: 35, action: "complete" }, statusAt: now + 60_000 });
  const claim = (n: number, by: string, at = now) => commentStoredIssue(db, SOURCE, n, "<!-- pbi-complete:claim t1 -->", at, by);
  claim(30, "t_work");
  claim(31, "t_done");
  claim(32, "t_asks");
  claim(33, "t_work");
  commentStoredIssue(db, SOURCE, 33, "<!-- pbi-complete:release -->", now + 1000, "t_work");
  claim(34, "t_gone");
  claim(35, "t_stage");
  const read = () => readStoredBacklog(db, ws);
  const claimOf = (n: number) => read().items.find((i) => i.number === n)!.claim;
  expect(claimOf(30)).toEqual({ taskId: "t_work" });
  expect(claimOf(32)).toEqual({ taskId: "t_asks" });
  // finished with nothing asked, released, a Task whose row is gone, a claim its own stage Task left when it ended: no claim, and the list says the guard counts none of them as work
  for (const n of [31, 33, 34, 35]) expect(claimOf(n)).toBeNull();
  expect(read().unheld).toEqual([31, 34, 35]);
  // a claim whose Task is not known (written outside the app) counts as before: it is a claim, with no Task
  expect(claimOf(36)).toEqual({ taskId: null });
  // the stage Task's own claim ends with it; a stage Task running on the PBI makes it work, as it always did
  expect(readStoredBacklog(db, ws, { active: (n) => n === 35 }).unheld).toEqual([31, 34]);
  // the Ready PBIs held by a Task are picked for no stage; the rest are
  const items = read().items;
  expect(items.filter((i) => i.claim).map((i) => i.number).sort()).toEqual([30, 32, 36]);
  expect(pickNext(items, "implement")).toMatchObject({ item: { number: 31 } });
  expect(pickNext(items.filter((i) => ![31, 33, 34, 35].includes(i.number)), "implement")).toBeNull();
});

describe("autoHeld is the gate's answer", () => {
  // A real Db with an automatic stage Task, a button's stage Task and none; an item with and without a later event. The item
  // carries `autoHeld` and `startStage` asks `autoHeldOf` the same: the two never differ for the same item and stage.
  const task = (ws: { id: string }, id: string, no: number, action: "complete" | "close" | "direct" | "to-pbi", auto: boolean, at: number, over: Record<string, unknown> = {}) =>
    db.insertTask({ id, workspaceId: ws.id, title: id, runner: "claude", cwd: "/work/app", scope: ["/work/app"], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: { issue: no, action, ...(auto ? { auto: true as const } : {}) }, statusAt: at + 10, createdAt: at, updatedAt: at + 10, ...over } as Parameters<Db["insertTask"]>[0]);

  test("an item carries what the gate answers, for every stage, Task and event", () => {
    const ws = imported([issue(5, ["type:pbi"])]);
    const base = readStoredBacklog(db, ws).items.find((i) => i.number === 5)!;
    const cases: Array<[string, BacklogItem["stage"], boolean, "complete" | "close" | null, boolean, "none" | "event" | "reviewed"]> = [];
    for (const stage of ["ready", "in-progress"] as const)
      for (const closable of [false, true])
        for (const prev of ["complete", "close", null] as const)
          for (const auto of [true, false])
            for (const ev of ["none", "event", "reviewed"] as const) cases.push([`${stage}`, stage, closable, prev, auto, ev]);
    let n = 0;
    let held = 0;
    for (const [, stage, closable, prev, auto, ev] of cases) {
      const no = 100 + n++;
      if (prev) task(ws, `t_${no}`, no, prev, auto, 1000, ev === "reviewed" ? { reviewedAt: 2000 } : {});
      const i: BacklogItem = { ...base, number: no, stage, closable, events: ev === "event" ? [{ key: "pr:1", at: 3000 }] : [] };
      const got = withStageTask(db, i);
      const action = autoActionsOf(got)[0]!;
      expect(action).toBe(stage === "in-progress" && closable ? "close" : "complete");
      // the events the gate sees when a start is made: the item's, and the person's check of the last Task
      expect(got.events).toEqual(ev === "reviewed" && prev ? [{ key: `reviewed:t_${no}`, at: 2000 }] : i.events);
      const asked = autoHeldOf({ db }, ws as never, got, action);
      expect([stage, closable, prev, auto, ev, got.autoHeld]).toEqual([stage, closable, prev, auto, ev, asked && { ...asked, action }]);
      if (asked) held++;
    }
    // the cases do hold some and let some go, so an always-null answer would not pass
    expect(held).toBeGreaterThan(0);
    expect(held).toBeLessThan(cases.length);
    // a stage with no automatic start of its own carries none
    expect(withStageTask(db, { ...base, stage: "needs-decision" }).autoHeld).toBeNull();
  });

  test("a met wait is used up by one automatic start", () => {
    const ws = imported([issue(5, ["type:pbi"])]);
    const base = readStoredBacklog(db, ws).items.find((i) => i.number === 5)!;
    const wait = { number: 9, kind: "issue" as const, open: false, state: "met" as const, reason: "overlap" as const, pbi: null };
    const waited = (events: BacklogItem["events"]): BacklogItem => ({ ...base, stage: "in-progress", flow: true, closable: false, tasks: { total: 3, done: 1, doneAt: null }, waits: [wait], waitsAt: new Date(500).toISOString(), events });
    // PBI 5 yielded to PR 90 (a.ts) and has one open Task naming a.ts
    const issues = new Map([[5, { subIssues: [51] }], [51, { state: "OPEN", parent: 5 }]]) as never;
    const pulls = [{ number: 90, state: "OPEN", closes: [], files: ["a.ts"] }] as never;
    const comments = () => [{ body: "<!-- pbi-complete:release overlap=90 -->", createdAt: new Date(1500).toISOString() }] as never;
    const where = (i: BacklogItem) => ({
      unblocked: isUnblocked(i),
      picked: pickNext([i], "implement")?.item.number ?? null,
      counted: flowCounted([i]).length,
      turn: turnWorks([i], issues, pulls, new Map(), comments, (n) => (n === 51 ? ["a.ts"] : []), 2000, () => false, notResumed).length,
      asked: asksFromBacklog([i], 2000).filter((a) => a.kind === "wait").length,
    });
    // the wait closed and nothing started since: it is taken, counted, and shown as a wait that went on
    const fresh = withStageTask(db, waited([]));
    expect(fresh.autoHeld).toBeNull();
    expect(where(fresh)).toEqual({ unblocked: true, picked: 5, counted: 1, turn: 1, asked: 1 });
    // an automatic 実装 started after it (it is on record as an automatic stage Task): none of the five
    task(ws, "t_auto", 5, "complete", true, 1000);
    const used = withStageTask(db, waited([]));
    expect(used.autoHeld).toMatchObject({ previousTaskId: "t_auto", action: "complete" });
    expect(used.waitsAt).not.toBeNull();
    expect(where(used)).toEqual({ unblocked: false, picked: null, counted: 0, turn: 0, asked: 0 });
    // a new event after it lets the gate go: the PBI goes on as any stalled one (the work went on since the waits, so they
    // no longer lift it and the inbox has no wait for it)
    expect(where(withStageTask(db, waited([{ key: "pr:1", at: 3000 }])))).toEqual({ unblocked: false, picked: 5, counted: 1, turn: 1, asked: 0 });
  });

  test("autoHeld is about the stage pickNext starts next", () => {
    const ws = imported([issue(5, ["type:pbi"]), issue(6, ["type:request"])]);
    const base = readStoredBacklog(db, ws).items.find((i) => i.number === 5)!;
    // a closable PBI answered after its automatic 閉じる starts 実装, not 閉じる: the item answers for 実装
    task(ws, "t_close", 5, "close", true, 1000);
    const answered = withStageTask(db, { ...base, stage: "in-progress", closable: true, answeredAt: new Date(5000).toISOString(), events: [] });
    const picked = pickNext([answered], "implement")!;
    expect(picked.action).toBe("complete");
    expect(answered.autoHeld).toEqual(((h) => h && { ...h, action: picked.action })(autoHeldOf({ db }, ws as never, answered, picked.action)));
    expect(answered.events).toEqual([]);
    // a request starts in p0-pipeline (`to-pbi`) by itself, the only way the sweep has: a direct Task (the button's) does not hold it
    const req = readStoredBacklog(db, ws).items.find((i) => i.number === 6)!;
    task(ws, "t_direct", 6, "direct", true, 1000);
    const one = withStageTask(db, { ...req, events: [] });
    expect(one.autoHeld).toBeNull();
    expect(autoHeldOf({ db }, ws as never, one, "to-pbi")).toBeNull();
    expect(pickNext([one], "plan")!.action).toBe("to-pbi");
    task(ws, "t_topbi", 6, "to-pbi", true, 1100);
    expect(withStageTask(db, { ...req, events: [] }).autoHeld).toMatchObject({ previousTaskId: expect.any(String) });
  });
});

test("a request whose direct Task has an id but no session its runner reported is picked again; one that ran is not", () => {
  const ws = imported([issue(6, ["type:request"])]);
  const at = Date.now() - 60_000;
  // the row as it is after a process that exited at once: the id saved before the start, and no `session.start`
  db.insertTask({ id: "t_direct", workspaceId: ws.id, title: "t", runner: "claude", cwd: "/work/app", scope: ["/work/app"], status: "error", runnerSessionId: "chosen", executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: { issue: 6, action: "direct" }, statusAt: at, createdAt: at, updatedAt: at });
  db.appendEvent("t_direct", { t: "session.end", status: "error", summary: "runner exited (1)" });
  const read = () => withStageTask(db, byNumber(ws)[6]!);
  expect(read().lastTask).toMatchObject({ id: "t_direct", started: false });
  expect(pickNext([read()], "plan")).toMatchObject({ item: { number: 6 }, action: "to-pbi" });
  db.appendEvent("t_direct", { t: "session.start", runner: "claude", runnerSessionId: "chosen", cwd: "/work/app" });
  expect(read().lastTask).toMatchObject({ started: true });
  expect(pickNext([read()], "plan")).toBeNull();
});

describe("readStoredPull", () => {
  const pr = (n: number, head: string, base: string, over: Partial<BacklogSnapshotEntry["remote"]> & { fetchState?: "fetched" | "missing" } = {}): BacklogSnapshotEntry => {
    const { fetchState = "fetched", ...rest } = over;
    return { objectKind: "pull-request", externalId: `PR_${n}`, fetchState, remote: { number: n, state: "OPEN", isDraft: false, labels: [], closes: [], mergeCommit: null, updatedAt: "2026-10-01T00:00:00Z", files: [], closedAt: null, mergedAt: null, head: `sha${n}`, headRefName: head, baseRefName: base, baseRefOid: null, mergeStateStatus: null, headCommittedAt: null, fileChanges: null, backlogTask: null, ...rest } } as BacklogSnapshotEntry;
  };
  test("the open PRs below and above are found by branch names; a closed one, a PR not read as current and a missing number are not", () => {
    const ws = imported([pr(1, "a", "main"), pr(2, "b", "a"), pr(3, "c", "b"), pr(4, "d", "b"), pr(5, "e", "b", { state: "CLOSED" }), pr(6, "f", "b", { fetchState: "missing" }), pr(7, "a", "main", { state: "MERGED" })]);
    expect(readStoredPull(db, ws, 2)).toMatchObject({ pull: { number: 2, head: "sha2" }, stack: { below: 1, above: [3, 4] } });
    expect(readStoredPull(db, ws, 1)!.stack).toEqual({ below: null, above: [2] });
    expect(readStoredPull(db, ws, 6)).toBeNull();
    expect(readStoredPull(db, ws, 99)).toBeNull();
  });
  test("a PR stored before the fields were added reads them as null, not as missing keys", () => {
    const old = pr(8, "h", "main");
    const remote = { ...(old.remote as Record<string, unknown>) };
    for (const k of ["headRefName", "baseRefName", "baseRefOid", "mergeStateStatus", "headCommittedAt", "fileChanges", "backlogTask"]) delete remote[k];
    const ws = imported([{ ...old, remote } as BacklogSnapshotEntry]);
    expect(readStoredPull(db, ws, 8)!.pull).toMatchObject({ headRefName: null, baseRefName: null, mergeStateStatus: null, fileChanges: null, backlogTask: null });
  });
});

describe("pickNext with the queue's order in the 計画 slot", () => {
  test("a 計画 slot takes only the queued items, in the queue's order (Priority after it), and never a decision or an on-hold one", () => {
    const ws = imported([
      issue(1, ["type:pbi"]), item(1, { Status: "Backlog", Priority: "P0" }),
      issue(2, ["type:pbi", "on-hold"]), item(2, { Status: "Backlog", Priority: "P0" }),
      issue(3, ["type:pbi", "needs-decision"]), item(3, { Status: "Backlog", Priority: "P0" }),
      issue(4, ["type:pbi"]), item(4, { Status: "Backlog", Priority: "P2" }),
      issue(5, ["type:pbi"]), item(5, { Status: "Backlog", Priority: "P1" }),
    ]);
    const items = readStoredBacklog(db, ws).items;
    // the queue's order beats Priority: 4 (P2) first, 1 (P0) behind it, 5 is not queued
    expect(pickNext(items, "plan", [4, 1])).toMatchObject({ item: { number: 4 }, action: "to-tasks" });
    expect(pickNext(items, "plan", [1, 4])).toMatchObject({ item: { number: 1 }, action: "to-tasks" });
    // the on-hold and the decision PBIs are left, whatever the order says
    expect(pickNext(items, "plan", [2, 3, 5])).toMatchObject({ item: { number: 5 } });
    expect(pickNext(items, "plan", [2, 3])).toBeNull();
  });
});

test("createdInApp: an Issue the app created is true, also after GitHub numbered it; an Issue imported from GitHub is false", () => {
  const ws = imported([issue(5, ["type:pbi"])]);
  const { localId } = createStoredIssue(db, SOURCE, { title: "made here", body: "", labels: ["type:pbi"], milestone: null, parent: null, fields: null });
  // the create is sent: GitHub gives the Issue its number and the record its remote id
  db.setBacklogOperationResult(localId, { status: "done", remoteId: "I_77", record: { externalId: "I_77", remote: issue(77, ["type:pbi"]).remote } });
  expect(byNumber(ws)[77]).toMatchObject({ createdInApp: true });
  expect(byNumber(ws)[5]).toMatchObject({ createdInApp: false });
});

test("createdInApp: an Issue the app created is matched by its local id too, while its create has no remote id yet", () => {
  const ws = imported([]);
  const { localId } = createStoredIssue(db, SOURCE, { title: "made here, numbered first", body: "", labels: ["type:pbi"], milestone: null, parent: null, fields: null });
  db.setBacklogOperationResult(localId, { status: "pending", record: { externalId: `local:${localId}`, remote: issue(78, ["type:pbi"]).remote } });
  expect(byNumber(ws)[78]).toMatchObject({ createdInApp: true });
});

describe("createdBy and creatorTaskId: the Task that asked for the create, while that Task works", () => {
  test("an Issue created by a Task is held while that Task runs, and let go once it is idle; an Issue made on the screen has no creator", () => {
    const ws = imported([]);
    // the creating Task: a stage Task row, running
    const maker = "t_80_2026-12-16T00:00:00Z";
    endedStage(ws, 80, "2026-12-16T00:00:00Z", "2026-12-16T00:01:00Z");
    db.updateTask(maker, { status: "running" });
    const made = (title: string, by: string | null) => {
      const { localId } = createStoredIssue(db, SOURCE, { title, body: "", labels: ["type:pbi"], milestone: null, parent: null, fields: null }, Date.now(), by);
      return localId;
    };
    const byTask = made("made by a task", maker);
    db.setBacklogOperationResult(byTask, { status: "pending", record: { externalId: `local:${byTask}`, remote: issue(78, ["type:pbi"]).remote } });
    // a Task id with no Task on record: not held
    const byGone = made("made by a task that is gone", "t_gone");
    db.setBacklogOperationResult(byGone, { status: "pending", record: { externalId: `local:${byGone}`, remote: issue(79, ["type:pbi"]).remote } });
    const onScreen = made("made on the screen", null);
    db.setBacklogOperationResult(onScreen, { status: "pending", record: { externalId: `local:${onScreen}`, remote: issue(81, ["type:pbi"]).remote } });
    // the read of the server: withActive puts creatorTaskId on the items whose creating Task is at work
    const read = (n: number) => withActive({ db, activeStageTask: () => null, mockupsOf: () => [] } as never, { fetchedAt: 0, items: readStoredBacklog(db, ws).items, errors: [], changes: [], syncs: [] }).items.find((i) => i.number === n)!;
    expect(byNumber(ws)[78]).toMatchObject({ createdInApp: true, createdBy: maker });
    expect(byNumber(ws)[81]).toMatchObject({ createdInApp: true, createdBy: null });
    expect(read(78)).toMatchObject({ creatorTaskId: maker });
    expect(read(79)).toMatchObject({ createdBy: "t_gone", creatorTaskId: null });
    expect(read(81)).toMatchObject({ creatorTaskId: null });
    // its turn is over: let go
    db.updateTask(maker, { status: "idle" });
    expect(read(78)).toMatchObject({ creatorTaskId: null });
  });
});

describe("withdrawn questions", () => {
  const GO = "## 判断待ち\n\n**問い**: どちらか\n**推奨**: A — 戻せる\n**進め方**: 推奨で進める — 戻せる変更";
  const WAIT = "## 判断待ち\n\n**問い**: 公開するか\n**進め方**: 止めて待つ — 公開";
  const take = (at?: string) => `## 判断待ちの取り下げ\n計画を直したので要らない\n詳しくは決定ログ${at ? ` — 問い ${at}` : ""}`;
  const NOW = Date.parse("2026-10-06T00:00:00Z");
  const Q1 = "2026-10-05T00:00:00.100Z";
  const Q2 = "2026-10-05T00:00:00.700Z"; // the same second as Q1
  const W = "2026-10-05T01:00:00.000Z";
  const read = (ws: { id: string; name: string; path: string }, now = NOW) => {
    mkdirSync(join(dir, "checkout"), { recursive: true });
    return readStoredBacklog(db, { ...ws, path: join(dir, "checkout") }, { now });
  };
  const state = (ws: { id: string; name: string; path: string }) => read(ws).proceeding!.map((q) => [q.at, q.withdrawn?.at ?? null]);
  const pbi = (...comments: BacklogSnapshotEntry[]) => [issue(1, ["type:pbi"]), item(1, { Status: "Ready" }), ...comments];

  test("a withdrawn question holds nothing, and only the one named is withdrawn — of two asked in one second too", () => {
    const ws = imported(pbi(comment(1, "q1", GO, Q1), comment(1, "q2", GO, Q2), comment(1, "w1", take(Q1), W)));
    appWrote(db, SOURCE, "## 判断待ち");
    expect(state(ws)).toEqual([[Q2, null], [Q1, W]]);
    expect(read(ws).proceeding!.find((q) => q.at === Q1)).toMatchObject({ answer: null, withdrawn: { at: W, reason: "計画を直したので要らない\n詳しくは決定ログ" } });
    expect(read(ws).items[0]!.unconfirmed).toEqual([1]);
    db.applyBacklogEdit(SOURCE, { records: [{ objectKind: "comment", externalId: "local:w2", local: { issue: 1, body: take(Q2), createdAt: W } }], operations: [{ issue: "I_1", targetKind: "comment", target: "local:w2", kind: "comment", payload: { body: take(Q2) } }] });
    expect(state(ws)).toEqual([[Q2, W], [Q1, W]]);
    expect(read(ws).items[0]!.unconfirmed).toEqual([]);
  });

  test("a withdrawn mark that names no question is to the one just before it", () => {
    const ws = imported(pbi(comment(1, "q1", GO, Q1), comment(1, "q2", GO, Q2), comment(1, "w1", take(), W)));
    appWrote(db, SOURCE, "## 判断待ち");
    expect(state(ws)).toEqual([[Q2, W], [Q1, null]]);
  });

  test("a withdrawn mark the app has no record of writing ends no question and lets no 実装 start", () => {
    const ws = imported(pbi(comment(1, "q1", GO, Q1), comment(1, "w1", take(Q1), W)));
    appWrote(db, SOURCE, "## 判断待ち", (id) => id !== "w1");
    expect(state(ws)).toEqual([[Q1, null]]);
    expect(read(ws).items[0]).toMatchObject({ unconfirmed: [1], unconfirmedRecorded: [1] });
  });

  test("a withdrawn question of a labelled Issue is not its decision, and neither is the withdrawal", () => {
    const ws = imported([
      issue(2, ["type:pbi", "needs-decision"]), comment(2, "q1", WAIT, Q1), comment(2, "q2", WAIT.replace("公開するか", "次の問い"), Q2), comment(2, "w1", take(Q2), W),
      issue(3, ["type:pbi", "needs-decision"]), comment(3, "q3", WAIT, Q1), comment(3, "w2", take(Q1), W),
    ]);
    appWrote(db, SOURCE, "## 判断待ち");
    const items = Object.fromEntries(read(ws).items.map((i) => [i.number, i]));
    expect(items[2]!.decision).toMatchObject({ at: Q1, body: WAIT });
    expect(items[3]!.decision).toBeNull();
  });

  test("with the newer question withdrawn, an answer to the older one of a labelled Issue is taken and takes the label off; the withdrawn one takes none", () => {
    imported([issue(2, ["type:pbi", "needs-decision"]), comment(2, "q1", WAIT, Q1), comment(2, "q2", WAIT, "2026-10-05T00:10:00.000Z"), comment(2, "w1", take("2026-10-05T00:10:00.000Z"), W)]);
    appWrote(db, SOURCE, "## 判断待ち");
    const answer = (at: string) => () => answerStoredDecision(db, SOURCE, 2, "A", NOW, { question: { at } });
    expect(answer("2026-10-05T00:10:00.000Z")).toThrow("この問いは取り下げられました");
    answer(Q1)();
    expect(db.listPendingBacklogOperations(SOURCE).map((o) => [o.kind, o.field])).toEqual([["comment", null], ["set", "label:needs-decision"]]);
  });

  test("of an answer and a withdrawn mark the first one stands, and a withdrawn question leaves the list a day later", () => {
    const answer = `${ANSWER_HEADING}\n\n${proceedAnswerLine({ at: Q1, recommended: "A" }, { same: true })}`;
    const ws = imported([
      ...pbi(comment(1, "q1", GO, Q1), comment(1, "a1", answer, "2026-10-05T00:30:00.000Z"), comment(1, "w1", take(Q1), W)),
      issue(4, ["type:pbi"]), item(4, { Status: "Ready" }), comment(4, "q4", GO, Q1), comment(4, "w4", take(Q1), "2026-10-05T00:30:00.000Z"), comment(4, "a4", answer, W),
    ]);
    appWrote(db, SOURCE, "## 判断待ち");
    appAnswered(db, SOURCE);
    const of = (n: number) => read(ws).proceeding!.find((q) => q.issue.number === n)!;
    expect(of(1)).toMatchObject({ answer: { at: "2026-10-05T00:30:00.000Z" }, withdrawn: null });
    expect(of(4)).toMatchObject({ answer: null, withdrawn: { at: "2026-10-05T00:30:00.000Z" } });
    expect(read(ws, NOW + 2 * 86_400_000).proceeding).toEqual([]);
  });

  test("a withdrawn question stays withdrawn after the sent operations are shrunk", () => {
    const ws = imported(pbi(comment(1, "q1", GO, Q1), comment(1, "w1", take(Q1), W)));
    appWrote(db, SOURCE, "## 判断待ち");
    const stop = startSentShrink(db, {});
    stop();
    expect(state(ws)).toEqual([[Q1, W]]);
  });
});

describe("the list after a change", () => {
  const NOW = Date.parse("2026-10-09T00:00:00Z");
  const AFTER = "2026-10-10T00:00:00Z";
  const PR: BacklogSnapshotEntry = { objectKind: "pull-request", externalId: "PR_60", fetchState: "fetched", remote: { number: 60, state: "MERGED", isDraft: false, labels: [], closes: [], mergeCommit: "m60", updatedAt: "2026-10-01T00:00:00Z", files: [], closedAt: null, mergedAt: "2026-10-01T00:00:00Z", head: null, headRefName: null, baseRefName: null, baseRefOid: null, mergeStateStatus: null, headCommittedAt: null, fileChanges: null, backlogTask: null } };
  const world = () => imported([
    issue(20, ["type:pbi"], { subIssues: [22] }), item(20, { Status: "Ready" }),
    issue(22, ["type:task"], { parent: 20, body: "触る場所: `src/a.ts`" }), PR,
    issue(21, ["type:pbi"], { body: "**前提**: #60（リリース）" }), item(21, { Status: "Ready" }), comment(21, "c21", `<!-- pbi-complete:release waits=22 after=${AFTER} -->`, "2026-10-02T00:00:00Z"),
    issue(23, ["type:pbi", "needs-decision"]), comment(23, "c23", "## 判断待ち\nどうする", "2026-10-03T00:00:00Z"),
  ]);

  /** What the daemon answers from `d`: the stored read, then the stage Tasks of each item (withActive). */
  const view = (d: Db, ws: { id: string; name: string; path: string }, at: { now: number; released: boolean }) => {
    const working = d.workingStageIssues(ws.id);
    const stage = d.activeStageIssues(ws.id);
    const read = readStoredBacklog(d, ws, { now: at.now, released: () => at.released, runningSince: NOW - 1000, active: (n) => working.has(n), parked: (n) => !working.has(n) && stage.has(n) });
    const sc = { db: d, activeStageTask: (w: string, n: number) => d.activeStageTask(w, n), mockupsOf: () => [] } as never;
    return { ...read, items: withActive(sc, { fetchedAt: 0, items: read.items, errors: [], changes: [], syncs: [] }).items };
  };

  test("each change is in the next read, the same as a database opened anew reads it", () => {
    const ws = world();
    const at = { now: NOW, released: false };
    let last = view(db, ws, at);
    const changed = (what: string) => {
      const kept = view(db, ws, at);
      const fresh = new Db(join(dir, "switchboard.db"));
      try {
        expect({ what, view: kept }).toEqual({ what, view: view(fresh, ws, at) });
      } finally {
        fresh.close();
      }
      // a step that changes nothing would compare nothing
      expect({ what, view: kept }).not.toEqual({ what, view: last });
      last = kept;
    };
    const stored = (records: BacklogSnapshotEntry[]) => db.putBacklogSnapshot(SOURCE, { records, cursor: null, syncedAt: 5000 });

    stored([issue(20, ["type:pbi", "needs-decision"], { body: "本文を直した", subIssues: [22] })]);
    changed("an Issue's body and labels");
    stored([issue(22, ["type:task"], { parent: 20, body: "触る場所: `src/a.ts`", state: "CLOSED", closedAt: "2026-10-05T00:00:00Z" })]);
    changed("an Issue's state");
    // against a value too: what was judged once and kept for the process would read the same from both databases
    expect(last.items.find((i) => i.number === 21)!.waits).toMatchObject([{ number: 22, state: "met" }]);
    stored([comment(20, "c20", "## 判断待ち\n問い", "2026-10-04T00:00:00Z")]);
    changed("a comment");
    answerStoredDecision(db, SOURCE, 23, "B で", Date.parse("2026-10-05T00:00:00Z"), { question: { at: "2026-10-03T00:00:00Z" }, screen: true, heads: {} });
    changed("an answer");
    editStoredIssue(db, SOURCE, 20, { title: "直した題" }, Date.parse("2026-10-06T00:00:00Z"));
    changed("an edit not sent yet");
    db.applyBacklogEdit(SOURCE, { records: [], operations: [{ issue: "I_20", targetKind: "project-item", target: "PVTI_acme_20", kind: "set", field: "member", payload: false, base: true }] });
    changed("an edit that takes it out of the Project");

    // the row of a Task of an Issue not stored, taken as the pattern of this one's
    db.insertTask({ ...endedStage(ws, 99, "2026-10-07T00:00:00Z", "2026-10-07T01:00:00Z"), id: "t_run", status: "running", stage: { issue: 20, action: "complete" } });
    changed("a stage Task starts");
    expect(last.items.find((i) => i.number === 20)!.activeTaskId).toBe("t_run");
    db.updateTask("t_run", { status: "error", resumeAt: NOW + 3_600_000 });
    changed("its resume is only planned (parked)");
    db.updateTask("t_run", { resumeAt: null });
    changed("it ends");
    expect(last.items.find((i) => i.number === 20)!.activeTaskId).toBeNull();

    at.now = Date.parse(AFTER) + 1;
    changed("the after: date passes");
    at.released = true;
    changed("the release holds the prerequisite (promotion)");
  });

  test("a stored record is shown as one frozen object until it changes; an edit out of the Project hides it all the same", () => {
    world();
    const of = (id: string) => shownRecords(db, SOURCE).find((r) => r.externalId === id);
    const before = of("I_20")!;
    expect(of("I_20")).toBe(before);
    expect([Object.isFrozen(before), Object.isFrozen(before.remote)]).toEqual([true, true]);
    editStoredIssue(db, SOURCE, 20, { title: "直した題" });
    expect(of("I_20")).not.toBe(before);
    expect(of("I_20")!.remote).toMatchObject({ title: "直した題" });
    const held = of("PVTI_acme_20");
    expect(held).toBeDefined();
    db.applyBacklogEdit(SOURCE, { records: [], operations: [{ issue: "I_20", targetKind: "project-item", target: "PVTI_acme_20", kind: "set", field: "member", payload: false, base: true }] });
    expect(of("PVTI_acme_20")).toBeUndefined();
  });
});
