import { describe, expect, test } from "bun:test";
import type { BacklogItem } from "@switchboard/protocol";
import { asksFromBacklog } from "./asks.ts";
import { pendingRejection, rejectLine, rejectionsOf } from "./asks-rejected.ts";

const NOW = Date.parse("2026-12-06T12:00:00Z");
const SENT = "2026-12-06T00:55:00Z";
const LINE1 = "画面で見える（利用者確認: 画面）";
const LINE2 = "別の項目（利用者確認: 画面）";

// the fields an item always has; the test sets the ones it reads
const item = (over: Partial<BacklogItem>): BacklogItem => ({
  number: 7, title: "t", url: "https://github.com/o/r/issues/7", type: "pbi", createdInApp: false, createdBy: null, creatorTaskId: null, stage: "in-progress", priority: null, storyPoints: null, createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-12-05T00:00:00Z", commentedAt: null, tasks: null, pbis: null, estimate: null, decision: null, activeTaskId: null, projectStatus: null, lastTask: null, replyWaiting: false, report: null, answeredAt: null, heldAt: null, unconfirmed: [], unconfirmedRecorded: [], confirmations: [], postMerge: [], closable: false, autoHeld: null, lastWorkAt: null, progress: { closableByApi: false, closesOnAnswer: null, checking: false }, onHold: false, claim: null, flow: false, kind: null, requestFrom: null, origin: null, labels: [], waits: [], waitsAt: null, waitsUntil: null, overlap: null, prereqs: [], events: [], stopSummary: [], mockupTask: null, mockups: [], sync: { state: "synced", reason: null, lastSuccessfulSync: null, retryAt: null, pendingCount: 0, conflicts: [], guarantee: "A" }, workspaceId: "ws_x", workspaceName: "x", ...over,
});
const rejected = { n: 1, text: LINE1, reason: "スマホで崩れる", at: SENT };
const waiting = (over: Partial<BacklogItem> = {}) => item({ confirmations: [{ n: 1, text: LINE1, after: null }, { n: 2, text: LINE2, after: null }], rejected: [rejected], answeredAt: SENT, tasks: { total: 2, done: 1, doneAt: "2026-12-06T00:00:00Z" }, ...over });
const confirms = (i: BacklogItem, now = NOW) => asksFromBacklog([i], now, { startedBy: () => null }).filter((a) => a.kind === "confirmation");

describe("a confirmation answered 違う waits to be fixed", () => {
  test("it is an answered question with the reason, the time and the link, and the others stay open", () => {
    const [fix, open] = confirms(waiting());
    expect(fix).toMatchObject({ id: "confirm:ws_x#7:1", state: "answered", answers: [], rejected: { reason: "スマホで崩れる", at: Date.parse(SENT) }, source: { label: "#7 の ## 回答", url: "https://github.com/o/r/issues/7" }, resume: { state: "queued" } });
    expect(open).toMatchObject({ id: "confirm:ws_x#7:2", state: "open", rejected: null });
    // the answer the work waited on is the confirmation's own card: no second one about a decision
    expect(asksFromBacklog([waiting()], NOW).filter((a) => a.kind === "decision")).toEqual([]);
  });

  test("it is still shown a day later", () => {
    expect(confirms(waiting(), NOW + 25 * 3_600_000).map((a) => a.state)).toEqual(["answered", "open"]);
  });

  test("a line the open Tasks keep out of confirmations is shown too", () => {
    expect(confirms(waiting({ confirmations: [] })).map((a) => [a.id, a.state])).toEqual([["confirm:ws_x#7:1", "answered"]]);
  });

  test("it opens again when the line changed or every Task closed after the answer, and is gone once checked", () => {
    expect(rejectionsOf([{ body: rejectLine(1, LINE1, "x"), createdAt: SENT }], [{ n: 1, text: "書き換えた行（利用者確認: 画面）" }])).toEqual([]);
    expect(rejectionsOf([{ body: rejectLine(1, LINE1, "x"), createdAt: SENT }], [{ n: 2, text: LINE2 }])).toEqual([]);
    expect(pendingRejection(waiting({ tasks: { total: 2, done: 2, doneAt: "2026-12-06T09:00:00Z" } }), 1)).toBeNull();
    expect(confirms(waiting({ tasks: { total: 2, done: 2, doneAt: "2026-12-06T09:00:00Z" } })).map((a) => a.state)).toEqual(["open", "open"]);
    // Tasks that closed before the answer, an open Task, and no Task yet leave it waiting
    expect(pendingRejection(waiting({ tasks: { total: 2, done: 2, doneAt: "2026-12-05T09:00:00Z" } }), 1)).not.toBeNull();
    expect(pendingRejection(waiting({ tasks: { total: 3, done: 2, doneAt: "2026-12-06T09:00:00Z" } }), 1)).not.toBeNull();
    expect(pendingRejection(waiting({ tasks: null }), 1)).not.toBeNull();
    expect(pendingRejection(waiting({ tasks: { total: 0, done: 0, doneAt: null } }), 1)).not.toBeNull();
    // checked: the line is in neither list
    expect(confirms(waiting({ confirmations: [{ n: 2, text: LINE2, after: null }], rejected: undefined })).map((a) => a.id)).toEqual(["confirm:ws_x#7:2"]);
  });

  test("a 確認しました after the 違う ends the wait", () => {
    const comments = [
      { body: rejectLine(1, LINE1, "x"), createdAt: SENT },
      { body: `## 回答\n\n受け入れ条件 1「${LINE1}」を確認しました。`, createdAt: "2026-12-06T03:00:00Z" },
    ];
    expect(rejectionsOf(comments, [{ n: 1, text: LINE1 }])).toEqual([]);
    expect(rejectionsOf(comments.slice(0, 1), [{ n: 1, text: LINE1 }])).toEqual([{ n: 1, text: LINE1, reason: "x", at: SENT }]);
  });

  test("an earlier 違う answer to a line that holds 「」 is read against the line", () => {
    const text = "実際に「違うと送る」を押した直後に、カードが直し待ちの節へ移る（利用者確認: 昇格の後、「違うと送る」を送り、読めるか）";
    const at = SENT;
    expect(rejectionsOf([{ body: `## 回答\n\n受け入れ条件 6「${text}」は違います: 送ったのに「直し待ち」が出ない\n二行目`, createdAt: at }], [{ n: 6, text }])).toEqual([{ n: 6, text, reason: "送ったのに「直し待ち」が出ない\n二行目", at }]);
    expect(rejectionsOf([{ body: `## 回答\n\n受け入れ条件 6「${text}」を確認しました。`, createdAt: at }], [{ n: 6, text }])).toEqual([]);
    expect(rejectionsOf([{ body: "## 回答\n\nA", createdAt: at }], [{ n: 6, text }])).toEqual([]);
  });
});
