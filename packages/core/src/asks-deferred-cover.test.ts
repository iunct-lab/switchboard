import { expect, test } from "bun:test";
import type { BacklogItem, StopSummary, Task } from "@switchboard/protocol";
import { asksFromBacklog, dedupeAsks, rankAsks } from "./asks.ts";
import { replyAsks } from "./asks-reply.ts";
import { withDeferred } from "./asks-deferred.ts";

const NOW = Date.parse("2026-12-05T03:00:00Z");

const item = (over: Partial<BacklogItem>): BacklogItem => ({
  number: 5, title: "t", url: "https://github.com/o/r/issues/5", type: "pbi", createdInApp: false, createdBy: null, creatorTaskId: null, stage: "in-progress", priority: null, storyPoints: null, createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-12-05T00:00:00Z", commentedAt: null, tasks: null, pbis: null, estimate: null, decision: null, activeTaskId: null, projectStatus: null, lastTask: null, replyWaiting: false, report: null, answeredAt: null, heldAt: null, unconfirmed: [], unconfirmedRecorded: [], confirmations: [], postMerge: [], closable: false, autoHeld: null, lastWorkAt: null, progress: { closableByApi: false, closesOnAnswer: null, checking: false }, onHold: false, claim: null, flow: false, kind: null, requestFrom: null, origin: null, labels: [], waits: [], waitsAt: null, waitsUntil: null, overlap: null, prereqs: [], events: [], stopSummary: [], mockupTask: null, mockups: [], sync: { state: "synced", reason: null, lastSuccessfulSync: null, retryAt: null, pendingCount: 0, conflicts: [], guarantee: "A" }, workspaceId: "ws_meta", workspaceName: "switchboard", ...over,
});

const failed = { id: "tk_5", title: "実装 #5", workspaceId: "ws_meta", stage: { issue: 5, action: "complete", auto: true }, status: "done", outcome: "needs_action", reviewedAt: null, archivedAt: null, queuedAt: null, resumeAt: null, createdAt: NOW - 3_600_000, updatedAt: NOW - 3_600_000, statusAt: NOW - 3_600_000, judgedReason: "マージの許可を待っています" } as unknown as Task;

// the server marks the questions before it asks which Tasks have none (`currentAsks`)
const lines = (i: BacklogItem) => (later: Record<string, number>) => {
  const built = withDeferred(asksFromBacklog([i], NOW), later);
  const replies = replyAsks({ tasks: [failed], asks: built, markKey: () => null, lastReply: () => null, workspaceName: () => "switchboard", summaryAsk: () => null });
  return rankAsks(withDeferred(dedupeAsks([...built, ...replies]), later), [i]);
};

test("a stage Task that needs the person keeps an answerable line when its PBI only has a confirmation before its 期日", () => {
  const all = lines(item({ confirmations: [{ n: 1, text: "1. x（利用者確認: 期日 2026-12-20T00:00:00Z 以降 — 確認）", after: "2026-12-20T00:00:00Z" }] }))({});
  expect(all.filter((a) => a.needs === "person" && a.state === "open" && !a.deferred).map((a) => a.id)).toEqual([`reply:tk_5@${NOW - 3_600_000}`]);
});

test("a confirmation the person put off still stands for its PBI's stage Task: putting it off moves the row, and no new line takes its place", () => {
  const i = item({ confirmations: [{ n: 1, text: "1. x（利用者確認: 実機）", after: null }] });
  expect(lines(i)({}).filter((a) => a.id.startsWith("reply:"))).toEqual([]);
  const all = lines(i)({ "confirm:ws_meta#5:1": NOW });
  expect(all.filter((a) => a.id.startsWith("reply:"))).toEqual([]);
  expect(all.find((a) => a.kind === "confirmation")).toMatchObject({ state: "held", deferred: "later" });
});

test("a stop with a merge grant is never deferred", () => {
  const stop: StopSummary = {
    id: "s1", key: "ws_meta#5\u0000gh pr merge\u0000#7\u0000permission\u0000", work: { workspaceId: "ws_meta", issue: 5, taskId: "tk_5" }, op: "gh pr merge", target: "#7", reason: "permission", evidence: "merge-gate stop",
    safety: "unknown", count: 1, state: "waiting", firstAt: NOW - 3_600_000, lastAt: NOW - 3_600_000, contentAt: NOW - 3_600_000, lastAnswer: null, answered: false, grant: "PR #7 をマージしてよい", conditions: [], actions: [], changes: [], unchanged: false, next: "decide",
  };
  const i = item({ stopSummary: [stop], waits: [{ kind: "issue", number: 9, open: true } as BacklogItem["waits"][number]], lastTask: { id: "tk_5", status: "done", statusAt: NOW, createdAt: NOW, updatedAt: NOW, action: "complete", outcome: "needs_action", reviewedAt: null, resumeAt: null, started: true, lane: "ended" as const } });
  const ask = withDeferred(dedupeAsks(asksFromBacklog([i], NOW)), {}).find((a) => a.kind === "stop")!;
  expect(ask.grant).toBe("PR #7 をマージしてよい");
  expect(ask.deferred).toBeNull();
});

const stopOf = (over: Partial<StopSummary>): StopSummary => ({
  id: "s1", key: "k1", work: { workspaceId: "ws_meta", issue: 5, taskId: "tk_5" }, op: "gh pr merge", target: "#7", reason: "permission", evidence: "e",
  safety: "unknown", count: 1, state: "waiting", firstAt: NOW - 3_600_000, lastAt: NOW - 3_600_000, contentAt: NOW - 3_600_000, lastAnswer: null, answered: false, grant: null, conditions: [], actions: [], changes: [], unchanged: false, next: "decide", ...over,
});

test("a merge grant stop folded behind another stop of the same Task is not moved out of the person's group", () => {
  const i = item({
    stopSummary: [stopOf({ id: "a", key: "ka", op: "ask", target: "x", reason: "input" }), stopOf({ id: "b", key: "kb", grant: "PR #7 をマージしてよい" })],
    waits: [{ kind: "issue", number: 9, open: true } as BacklogItem["waits"][number]],
    lastTask: { id: "tk_5", status: "done", statusAt: NOW, createdAt: NOW, updatedAt: NOW, action: "complete", outcome: "needs_action", reviewedAt: null, resumeAt: null, started: true, lane: "ended" as const },
  });
  const before = asksFromBacklog([i], NOW);
  const stops = withDeferred(dedupeAsks(before), {}, before).filter((a) => a.kind === "stop");
  expect(stops.map((a) => a.deferred)).toEqual([null]);
});

test("a confirmation before its 期日 lets nothing go on: the PBIs that wait on it are waiting, not unblocked", () => {
  const due = item({ progress: { closableByApi: false, closesOnAnswer: 1, checking: false }, confirmations: [{ n: 1, text: "1. x（利用者確認: 期日 2026-12-20T00:00:00Z 以降 — 確認）", after: "2026-12-20T00:00:00Z" }] });
  const waiter = item({ number: 6, prereqs: [{ number: 5, state: "pending" } as BacklogItem["prereqs"][number]] });
  const [a] = rankAsks(asksFromBacklog([due], NOW), [due, waiter]).filter((x) => x.kind === "confirmation");
  expect(a).toMatchObject({ deferred: "due", unblocks: [], waiting: [{ number: 6 }] });
});
