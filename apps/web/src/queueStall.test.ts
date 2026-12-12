import { expect, test } from "bun:test";
import { issueLinkTarget } from "./issueLink.ts";
import type { Ask } from "@switchboard/protocol";
import { STALL_RECHECK_GRACE_MS, readStall, stallAskOf, stallReused, STALL_REUSE_MS, stallRecheckIn, stallRows } from "./queueStall.ts";

const ask = (over: Partial<Ask>): Ask => ({
  id: "a", kind: "decision", needs: "person", state: "open", at: 1, changedAt: 1, workspace: null, pbi: null, issue: null, task: null, reason: null, question: null, choices: [], questions: [], grants: [], grant: null, recommendation: null, next: null,
  source: { label: "記録", url: null, taskId: null }, route: "none", conditions: [], answers: [], place: null, mockups: [], blockers: [], resume: null, subject: null, policy: { scopes: [], note: null, defaults: null, applied: null, previous: null }, unblocks: [], waiting: [], priority: null, lastReply: null, stall: null, ...over,
});

const ws = { id: "w1", name: "switchboard" };
const pbi = (n: number) => ({ number: n, title: `PBI ${n}`, url: `https://github.com/o/r/issues/${n}` });
const stalled = ask({
  id: "notice:queue-stall@1000",
  kind: "notice",
  question: "キューが 1 時間 20 分止まっています",
  reason: "始められる PBI が無い（実装の Task 0 件）",
  stall: {
    since: 1000,
    person: [
      { askId: "stop:t1", workspace: ws, pbi: pbi(5796), label: "止まり: PR #5838 のマージの許可", taskId: "task_1", url: "https://github.com/o/r/issues/5797", held: 13, headMoved: true },
      { askId: "decision:5664", workspace: ws, pbi: pbi(5664), label: "判断待ち: 進め方の問い", taskId: null, url: "https://github.com/o/r/issues/5664", held: 8, headMoved: false },
    ],
    holders: [
      { workspace: ws, ref: "#4045 の順番", url: "https://github.com/o/r/issues/4045", pbi: pbi(4045), held: 16, working: null },
      { workspace: ws, ref: "PR #5845", url: "https://github.com/o/r/pull/5845", pbi: null, held: 9, working: false },
      { workspace: ws, ref: "Task #5841", url: null, pbi: null, held: 4, working: true },
    ],
  },
});

test("stallAskOf picks the stalled queue's notice and nothing else", () => {
  expect(stallAskOf([ask({ id: "decision:1" }), stalled, ask({ id: "notice:tag-ci@1", kind: "notice" })])?.id).toBe("notice:queue-stall@1000");
  expect(stallAskOf([ask({ id: "decision:1" }), ask({ id: "notice:tag-ci@1", kind: "notice" })])).toBeNull();
});

test("stall rows say the holders and the person's waits", () => {
  const rows = stallRows(stalled);
  expect(rows.person).toEqual([
    { text: "#5796 止まり: PR #5838 のマージの許可", count: "13 件待ち", badge: "回答の後に head が動いた", link: { workspaceId: "w1", number: 5796, url: "https://github.com/o/r/issues/5797" }, taskId: "task_1", openAsks: false, workspace: null },
    { text: "#5664 判断待ち: 進め方の問い", count: "8 件待ち", badge: null, link: { workspaceId: "w1", number: 5664, url: "https://github.com/o/r/issues/5664" }, taskId: null, openAsks: false, workspace: null },
  ]);
  expect(rows.holders).toEqual([
    { text: "#4045 の順番 — 16 件", link: { workspaceId: "w1", number: 4045, url: "https://github.com/o/r/issues/4045" }, workspace: null },
    { text: "PR #5845 — 9 件（作業していない）", link: { workspaceId: "w1", url: "https://github.com/o/r/pull/5845" }, workspace: null },
    { text: "Task #5841 — 4 件（作業中）", link: null, workspace: null },
  ]);
  expect(rows.more).toBe(0);
  expect(stallRows(ask({ id: "notice:x", kind: "notice" }))).toEqual({ person: [], more: 0, holders: [] });
});

const withPerson = (n: number, over: Partial<NonNullable<Ask["stall"]["person"][number]>> = {}) =>
  ask({
    ...stalled,
    stall: { ...stalled.stall!, person: Array.from({ length: n }, (_, i) => ({ askId: `d:${i}`, workspace: ws, pbi: pbi(100 + i), label: `判断待ち ${i}`, taskId: `task_${i}`, url: null, held: 10 - i, headMoved: false, ...over })) },
  });

test("Home names the first three answers and counts the rest", () => {
  const a = withPerson(5);
  const home = stallRows(a, { shown: 3 });
  expect(home.person.map((r) => r.text)).toEqual(["#100 判断待ち 0", "#101 判断待ち 1", "#102 判断待ち 2"]);
  expect(home.more).toBe(2);
  const all = stallRows(a);
  expect(all.person).toHaveLength(5);
  expect(all.more).toBe(0);
});

test("rows name their workspace only when the notice names two", () => {
  expect(stallRows(withPerson(2)).person.every((r) => r.workspace === null)).toBe(true);
  const two = ask({ ...withPerson(2), stall: { ...withPerson(2).stall!, holders: [{ workspace: { id: "w2", name: "other" }, ref: "PR #1", url: null, pbi: null, held: 1, working: false }] } });
  const rows = stallRows(two);
  expect(rows.person.map((r) => r.workspace)).toEqual([ws, ws]);
  expect(rows.holders.map((r) => r.workspace)).toEqual([{ id: "w2", name: "other" }]);
  // only the rows Home shows count: a second workspace on a hidden answer names no row
  const hidden = ask({ ...withPerson(4), stall: { ...withPerson(4).stall!, person: withPerson(4).stall!.person.map((p, i) => (i === 3 ? { ...p, workspace: { id: "w2", name: "other" } } : p)) } });
  expect(stallRows(hidden, { shown: 3 }).person.every((r) => r.workspace === null)).toBe(true);
  expect(stallRows(hidden).person.map((r) => r.workspace)).toEqual([ws, ws, ws, { id: "w2", name: "other" }]);
});

test("an answer with no Task and no link opens the questions", () => {
  const rows = stallRows(ask({ ...withPerson(0), stall: { ...stalled.stall!, person: [
    { askId: "a", workspace: ws, pbi: pbi(1), label: "x", taskId: null, url: null, held: 1, headMoved: false },
    { askId: "b", workspace: ws, pbi: pbi(2), label: "y", taskId: "task_2", url: null, held: 1, headMoved: false },
    { askId: "c", workspace: ws, pbi: pbi(3), label: "z", taskId: null, url: "https://github.com/o/r/issues/3", held: 1, headMoved: false },
  ] } })).person;
  expect(rows.map((r) => r.openAsks)).toEqual([true, false, false]);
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
  const kept = ask({ ...stalled, stall: { ...stalled.stall!, holders: [
    { workspace: { id: "w1", name: "one" }, ref: "#41 の順番", url: "", pbi: null, held: 2, working: null },
    { workspace: { id: "w1", name: "one" }, ref: "PR #9", url: "", pbi: null, held: 1, working: false },
  ] } });
  const [issue, pr] = stallRows(kept).holders;
  expect(issue!.link).toEqual({ workspaceId: "w1", number: 41, url: "" });
  expect(issueLinkTarget(issue!.link!)).toMatchObject({ kind: "app", path: "/backlog/w1/41" });
  expect(pr!.link).toBeNull();
});
