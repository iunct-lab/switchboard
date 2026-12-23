import { expect, test } from "bun:test";
import { issueLinkTarget } from "./issueLink.ts";
import type { Ask, StallRow } from "@switchboard/protocol";
import { STALL_RECHECK_GRACE_MS, readStall, stallAskOf, stallReused, STALL_REUSE_MS, stallRecheckIn, stallRows } from "./queueStall.ts";

const ask = (over: Partial<Ask>): Ask => ({
  id: "a", kind: "decision", needs: "person", state: "open", at: 1, changedAt: 1, workspace: null, pbi: null, issue: null, task: null, reason: null, question: null, choices: [], questions: [], grants: [], grant: null, recommendation: null, next: null,
  source: { label: "記録", url: null, taskId: null }, route: "none", conditions: [], answers: [], place: null, mockups: [], blockers: [], resume: null, subject: null, policy: { scopes: [], note: null, defaults: null, applied: null, previous: null }, unblocks: [], waiting: [], priority: null, lastReply: null, stall: null, ...over,
});

const ws = { id: "w1", name: "switchboard" };
const pbi = (n: number) => ({ number: n, title: `PBI ${n}`, url: `https://github.com/o/r/issues/${n}` });
const HOUR = 3_600_000;
const pr = (n: number) => ({ ref: `PR #${n}`, url: `https://github.com/o/r/pull/${n}` });
const owner = (taskId: string, state: NonNullable<StallRow["owner"]>["state"]) => ({ taskId, title: `${taskId} の題`, state, since: 0 });
const row = (over: Partial<StallRow>): StallRow => ({ workspace: ws, owner: null, refs: [], pbi: null, held: 1, headMoved: false, askId: null, ...over });
const notice = (rows: StallRow[]) => ask({ id: "notice:queue-stall@1000", kind: "notice", question: "キューが 1 時間 20 分止まっています", reason: "始められる PBI が無い（実装の Task 0 件）", stall: { since: 1000, rows } });
const stalled = notice([
  row({ owner: owner("task_1", "needs"), refs: [pr(1239), pr(1237), pr(1236)], pbi: pbi(1117), held: 8, headMoved: true, askId: "stop:task_1" }),
  row({ refs: [pr(90)] }),
]);
const rowsOf = (a: Ask, opts?: { shown?: number }) => stallRows(a, { ...opts, now: 15 * HOUR });

test("stallAskOf picks the stalled queue's notice and nothing else", () => {
  expect(stallAskOf([ask({ id: "decision:1" }), stalled, ask({ id: "notice:tag-ci@1", kind: "notice" })])?.id).toBe("notice:queue-stall@1000");
  expect(stallAskOf([ask({ id: "decision:1" }), ask({ id: "notice:tag-ci@1", kind: "notice" })])).toBeNull();
});

test("one line per owner: its PBI, state, since when, the PR numbers in it and how many it holds", () => {
  const { rows, more } = rowsOf(stalled);
  expect(rows).toEqual([
    {
      title: "#1117 PBI 1117", state: "要対応", since: "15 時間",
      refs: [["PR #1239", 1239], ["#1237", 1237], ["#1236", 1236]].map(([text, n]) => ({ text: text as string, href: { workspaceId: "w1", url: `https://github.com/o/r/pull/${n}` } })),
      count: "8 件を止めている", badge: "回答の後に head が動いた", action: "問いへ移る", taskId: "task_1", href: null, openAsks: false, workspace: null,
    },
    // no owner: the ref is the title, no state is said, and it opens the PR
    { title: "PR #90", state: null, since: null, refs: [], count: "1 件を止めている", badge: null, action: "開く", taskId: null, href: { workspaceId: "w1", url: "https://github.com/o/r/pull/90" }, openAsks: false, workspace: null },
  ]);
  expect(more).toBe(0);
  expect(rowsOf(ask({ id: "notice:x", kind: "notice" }))).toEqual({ rows: [], more: 0 });
});

test("a waited-for Issue with no owner opens its page", () => {
  const url = "https://github.com/o/r/issues/12";
  expect(rowsOf(notice([row({ refs: [{ ref: "Issue #12", url }] })])).rows[0]).toMatchObject({ title: "Issue #12", href: { workspaceId: "w1", number: 12, url } });
});

test("a ## 判断待ち opens the PBI's page unless its owner needs the person; a Task's own question opens the Task", () => {
  const at = (state: "needs" | "waits" | "ended", askId: string) => rowsOf(notice([row({ owner: owner("tk", state), pbi: pbi(7), askId })])).rows[0]!;
  const page = { workspaceId: "w1", number: 7, url: pbi(7).url };
  expect(at("ended", "decision:w1#7@x")).toMatchObject({ taskId: null, href: page, action: "開く", state: "終了" });
  expect(at("needs", "decision:w1#7@x")).toMatchObject({ taskId: "tk", href: null, action: "問いへ移る" });
  expect(at("waits", "stop:tk|x@1")).toMatchObject({ taskId: "tk", href: null, action: "開く" });
  expect(issueLinkTarget(page)).toMatchObject({ kind: "app", path: "/backlog/w1/7" });
  // with no owner the question's page too, the row named by the PBI's number and title
  expect(rowsOf(notice([row({ refs: [{ ref: "#7", url: null }], pbi: pbi(7), askId: "decision:w1#7@x" })])).rows[0]).toMatchObject({ title: "#7 PBI 7", state: null, refs: [], taskId: null, href: page, openAsks: false });
  // a question with no page to name opens the questions
  expect(rowsOf(notice([row({ refs: [{ ref: "#7", url: null }], askId: "stop:gone" })])).rows[0]).toMatchObject({ href: null, openAsks: true });
});

test("Home keeps the first three rows and counts the rest; a row names its workspace only when the rows shown name two", () => {
  const five = (other: number) => notice(Array.from({ length: 5 }, (_, i) => row({ refs: [pr(i)], workspace: i === other ? { id: "w2", name: "other" } : ws })));
  const home = rowsOf(five(3), { shown: 3 });
  expect(home.rows.map((r) => r.title)).toEqual(["PR #0", "PR #1", "PR #2"]);
  expect(home.more).toBe(2);
  expect(home.rows.every((r) => r.workspace === null)).toBe(true);
  expect(rowsOf(five(3)).rows.map((r) => r.workspace?.name)).toEqual(["switchboard", "switchboard", "switchboard", "other", "switchboard"]);
});

test("Home reads the queue again when the stall reaches the limit", () => {
  const MIN = 60_000;
  const q = { enabled: true, stall: { since: 0 } };
  expect(stallRecheckIn(q, 60 * MIN, 10 * MIN)).toBe(50 * MIN + 1000);
  expect(stallRecheckIn(q, 60 * MIN, 70 * MIN)).toBeNull();
  // past the limit, within the grace: once more at its end (a read that crossed the limit, a browser clock ahead)
  expect(stallRecheckIn(q, 60 * MIN, 60 * MIN + 100)).toBe(STALL_RECHECK_GRACE_MS - 100);
  expect(stallRecheckIn(q, 60 * MIN, 60 * MIN + STALL_RECHECK_GRACE_MS)).toBeNull();
  expect(stallRecheckIn({ enabled: false, stall: { since: 0 } }, 60 * MIN, 10 * MIN)).toBeNull();
  expect(stallRecheckIn({ enabled: true, stall: null }, 60 * MIN, 10 * MIN)).toBeNull();
});

test("Home's read clears the card and sets a clock only while the notice is not there", async () => {
  const MIN = 60_000;
  const api = (o: { settings?: "fail" }) => ({
    backlogQueue: async () => ({ enabled: true, stall: { since: 0 } }),
    settings: async () => {
      if (o.settings === "fail") throw new Error("network");
      return { quotaAndResume: { queueStallMs: 60 * MIN } };
    },
  });
  expect(await readStall(api({}), 10 * MIN, [stalled])).toEqual({ ask: stalled, wait: null });
  expect(await readStall(api({}), 10 * MIN, [])).toEqual({ ask: null, wait: 50 * MIN + 1000 });
  // the limit cannot be read: no clock, and the card that was shown is still cleared
  expect(await readStall(api({ settings: "fail" }), 10 * MIN, [])).toEqual({ ask: null, wait: null });
});

test("stallReused: a read of the queue stands for 30 s with its clock, and is made again when none, old, or run out", () => {
  expect(stallReused(null, 1000)).toBeNull();
  // no stall was found: a stall that begins inside the 30 s is found by a read when they end, not left with no clock
  expect(stallReused({ at: 1000, due: null }, 20_000)).toEqual({ wait: 1000 + STALL_REUSE_MS - 20_000 });
  expect(stallReused({ at: 1000, due: 100_000 }, 20_000)).toEqual({ wait: 80_000 });
  expect(stallReused({ at: 1000, due: null }, 31_000)).toBeNull();
  expect(stallReused({ at: 1000, due: 10_000 }, 20_000)).toBeNull();
});

test("a holder in a backlog kept here (no url) opens its Issue's page by the ref's number; a PR with no url has no link", () => {
  const [issue, pull] = rowsOf(notice([row({ refs: [{ ref: "#41 の順番", url: "" }] }), row({ refs: [{ ref: "PR #9", url: "" }] })])).rows;
  expect(issue!.href).toEqual({ workspaceId: "w1", number: 41, url: "" });
  expect(issueLinkTarget(issue!.href!)).toMatchObject({ kind: "app", path: "/backlog/w1/41" });
  expect(pull!.href).toBeNull();
});
