import { beforeAll, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { myTurnAsks, type AgentEvent, type Ask, type EventEnvelope } from "@switchboard/protocol";
import { unanswered } from "../../../packages/core/src/asks.ts";
import { needsItems } from "./asks.ts";
import { ConductorReports } from "./components/ConductorReports.tsx";
import { NeedsRow } from "./components/NeedsList.tsx";
import { conductorRows, conversationAsks, hideConductFences, resultLinks, turnState, type Report, type ReportsRow, type ResultRow } from "./conductor.ts";

beforeAll(() => {
  Object.assign(globalThis, { localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined } });
});

const log = (...evs: AgentEvent[]): EventEnvelope[] => evs.map((ev, i) => ({ taskId: "tk_c", seq: i + 1, ts: 1_000 + i, ev }));
const said = (role: "user" | "assistant", text: string, messageId?: string): AgentEvent => ({ t: "message.delta", role, text, ...(messageId ? { messageId } : {}) });
const texts = (events: EventEnvelope[]) => conductorRows(events).map((r) => (r.kind === "end" ? r.status : r.kind === "reports" ? `reports ${r.reports.map((x) => x.pbi.number).join(" ")}` : r.text));
const fence = '```switchboard-conduct\n{"op":"answer","ask":"a","choice":"A"}\n```';
const mk = (over: Partial<Ask>): Ask =>
  ({ ...unanswered, id: "x", kind: "decision", needs: "person", state: "open", at: 1, changedAt: 1, workspace: null, pbi: null, issue: null, task: null, reason: null, question: null, choices: [], recommendation: null, next: null, source: { label: "記録", url: null, taskId: null }, route: "none", conditions: [], ...over }) as Ask;

test("a reply is shown without its fences, one still being written included; other code blocks stay", () => {
  expect(hideConductFences(`A にします。\n${fence}\nよろしく`)).toBe("A にします。\nよろしく");
  // the closing line has not come yet, and then the opening line is half written
  expect(hideConductFences('始めます。\n```switchboard-conduct\n{"op":"sta')).toBe("始めます。");
  expect(hideConductFences("始めます。\n```switchbo")).toBe("始めます。");
  const quoted = "書き方:\n````\n```switchboard-conduct\n{}\n```\n````";
  expect(hideConductFences(quoted)).toBe(quoted);
  const code = "例:\n```ts\nx\n```";
  expect(hideConductFences(code)).toBe(code);
  // deltas of one message are one text before the fence is looked for
  expect(texts(log(said("assistant", "はい\n```switch", "m"), said("assistant", "board-conduct\n{}\n```\n", "m")))).toEqual(["はい"]);
  // a reply that was the fence alone leaves no empty row
  expect(texts(log(said("user", "A で"), said("assistant", fence)))).toEqual(["A で"]);
});

test("the conversation holds what was said, what was carried out and why something did not go, in order, and no tool call", () => {
  const events = log(
    said("user", "365 は A"),
    { t: "tool.call", id: "c", name: "Bash", input: {}, summary: "ops-kit backlog list" } as AgentEvent,
    { t: "tool.result", id: "c", ok: true, summary: "" } as AgentEvent,
    said("assistant", `A にします。\n${fence}`),
    { t: "session.end", status: "ok" } as AgentEvent,
    { t: "conduct.result", op: "answer", ok: true, text: "回答しました", askId: "a", taskId: "tk_1", workspaceId: "ws_1" },
    said("user", "もう一つ"),
    { t: "error", message: "ランナーが止まりました" } as AgentEvent,
    { t: "session.end", status: "error", summary: "limit" } as AgentEvent,
  );
  expect(texts(events)).toEqual(["365 は A", "A にします。", "回答しました", "もう一つ", "ランナーが止まりました", "error"]);
  expect(conductorRows(events)[2]).toEqual({ kind: "result", key: "6", at: 1_005, ok: true, text: "回答しました", askId: "a", taskId: "tk_1", workspaceId: "ws_1" });
});

test("a result links to its Task, to the question's Issue, or to the approvals screen", () => {
  const row = (over: Partial<ResultRow>): ResultRow => ({ kind: "result", key: "1", at: 1, ok: true, text: "", ...over });
  const asks = [mk({ id: "d", workspace: { id: "ws_1", name: "w" }, issue: { number: 7, title: "選ぶ", url: "https://example.test/7" }, route: "issue" })];
  expect(resultLinks(row({ taskId: "tk_1" }), asks)).toEqual({ taskId: "tk_1", issue: null, asksScreen: false });
  // one link is enough
  expect(resultLinks(row({ askId: "gone", taskId: "tk_1" }), asks)).toEqual({ taskId: "tk_1", issue: null, asksScreen: false });
  // a refused operation names only a Task that exists: the one already at work is opened from it
  expect(resultLinks(row({ ok: false, taskId: "tk_running" }), asks).taskId).toBe("tk_running");
  expect(resultLinks(row({ ok: false }), asks).taskId).toBeNull();
  expect(resultLinks(row({ askId: "d" }), asks)).toMatchObject({ issue: { workspaceId: "ws_1", number: 7 }, asksScreen: false });
  // gone from the list, or never there
  expect(resultLinks(row({ askId: "gone" }), asks)).toEqual({ taskId: null, issue: null, asksScreen: true });
  expect(resultLinks(row({ workspaceId: "ws_1" }), asks)).toEqual({ taskId: null, issue: null, asksScreen: false });
});

test("the count and the first ten are myTurnAsks'", () => {
  const asks = [
    mk({ id: "later", deferred: "later" }),
    mk({ id: "auto", needs: "auto" }),
    mk({ id: "done", state: "answered" }),
    mk({ id: "held", state: "held" }),
    ...Array.from({ length: 12 }, (_, i) => mk({ id: `q${i}` })),
  ];
  const got = conversationAsks(asks);
  expect(got.total).toBe(myTurnAsks(asks).length);
  expect(got.total).toBe(13);
  expect(got.top).toEqual(myTurnAsks(asks).slice(0, 10));
  expect(got.rest).toBe(3);
});

test("a question that grants a permission keeps its whole text in the conversation", () => {
  const question = `${Array.from({ length: 9 }, (_, i) => `${i + 1} 行目の事情`).join("\n")}\n最後の行: テンプレートの変更を含む`;
  const ask = mk({ id: "g", question, grant: "PR #12 をマージしてよい", grants: ["PR #12 をマージしてよい"], choices: ["マージする"], answers: ["grant", "hold"] });
  const draw = (whole: boolean) => renderToStaticMarkup(createElement(NeedsRow as never, { item: needsItems([ask])[0], whole, asks: [ask], approvals: [], tasks: [], workspaces: [], stopMarks: null, onAnswer: async () => undefined, onOpenTask: () => undefined, onOpenAsks: () => undefined, onError: () => undefined, now: 2 } as never));
  // the text under the title: a title is cut to two lines on screen
  const lead = (html: string) => /<div class="needs-(?:lead|whole)">([^<]*)</.exec(html)![1]!;
  expect(lead(draw(true))).toContain("最後の行");
  expect(lead(draw(false))).not.toContain("最後の行");
});

test("one question drawn twice on a page has a radio group for each drawing", () => {
  const questions = [{ question: "どれ", options: [{ label: "A" }, { label: "B" }], multiSelect: false }] as Ask["questions"];
  const ask = mk({ id: "check:tk:1", kind: "check", questions, answers: ["questions"] });
  const row = (key: string) => createElement(NeedsRow as never, { key, item: needsItems([ask])[0], asks: [ask], approvals: [], tasks: [], workspaces: [], stopMarks: null, onAnswer: async () => undefined, onOpenTask: () => undefined, onOpenAsks: () => undefined, onError: () => undefined, now: 2 } as never);
  const names = [...renderToStaticMarkup(createElement("div", null, row("conversation"), row("card"))).matchAll(/type="radio" name="([^"]*)"/g)].map((m) => m[1]);
  expect(names).toHaveLength(4);
  expect(new Set(names).size).toBe(2);
});

test("the turn under way and the waits are told apart", () => {
  const t = (over: object) => ({ status: "done" as const, queuedAt: null, resumeAt: null, ...over });
  expect(turnState(t({}), undefined)).toBeNull();
  expect(turnState(t({ status: "running" }), "thinking")).toEqual({ kind: "working" });
  expect(turnState(t({ status: "background" }), undefined)).toEqual({ kind: "background" });
  // a first message waits as idle, a later one as done; the line names the wait and not the message again
  expect(turnState(t({ status: "idle", queuedAt: 1 }), "空きメモリ不足のため待機（空き 1 MB / 安全弁 2 MB、待ち 1 番目）")).toEqual({ kind: "queued", why: "空きメモリ不足のため待機（空き 1 MB / 安全弁 2 MB、待ち 1 番目）" });
  expect(turnState(t({ queuedAt: 1 }), "実行枠待ちに返信を入れました（昇格のため待機、待ち 1 番目）: 「ゴール」")).toEqual({ kind: "queued", why: "実行枠待ちに返信を入れました（昇格のため待機、待ち 1 番目）" });
});

test("a result recorded while the next reply is written goes below it, and the fence stays hidden", () => {
  const evs: AgentEvent[] = [
    { t: "message.delta", role: "assistant", text: '次です。\n```switchboard-conduct\n{"op":"start",', messageId: "m2" },
    { t: "conduct.result", op: "request", ok: true, text: "要望にしました" },
    { t: "message.delta", role: "assistant", text: '"text":"x"}\n```\n', messageId: "m2" },
    { t: "message.delta", role: "user", text: "ありがとう" },
  ];
  const rows = conductorRows(evs.map((ev, i) => ({ taskId: "tk_c", seq: i + 1, ts: 1_000 + i, ev })));
  expect(rows.map((r) => ("text" in r ? r.text : r.kind))).toEqual(["次です。", "要望にしました", "ありがとう"]);
});

const report = (n: number, over: Partial<Report> = {}): Report => ({
  t: "conduct.report", workspaceId: "ws_1", workspaceName: "app", pbi: { id: `I_${n}`, number: n, title: `題 ${n}`, url: `https://github.com/acme/app/issues/${n}` }, state: "closed", endedAt: Date.UTC(2026, 11, 1, 3, n), tasks: [],
  changed: [{ title: "作る", pulls: [n + 100], changes: [] }], checked: { done: 1, total: 1, items: [{ text: "一覧に出る", ok: true }] }, look: [], artifacts: [], hasResult: true, ...over,
});

test("reports in a row are one row, what is said between them parts them, and what is not shown does not", () => {
  const ten = Array.from({ length: 10 }, (_, i) => report(i + 1, i < 2 ? { look: [{ kind: "left", text: "x" }] } : {}));
  const rows = conductorRows(log(...ten));
  expect(rows).toMatchObject([{ kind: "reports", key: "1", looks: 2 }]);
  expect((rows[0] as ReportsRow).reports.map((r) => r.pbi.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  // recorded one workspace after another, shown in the order they ended
  expect(texts(log(report(2), report(4), report(1), report(3)))).toEqual(["reports 1 2 3 4"]);
  expect(texts(log(report(1), said("user", "確認"), report(2), { t: "status", text: "thinking" }, report(3)))).toEqual(["reports 1", "確認", "reports 2 3"]);
  expect(texts(log(report(1), { t: "conduct.result", op: "start", ok: true, text: "始めました" }, report(2)))).toEqual(["reports 1", "始めました", "reports 2"]);
});

test("a report that comes while a reply is written goes below the whole reply", () => {
  expect(texts(log(said("user", "状況は"), said("assistant", "3 件", "m"), report(1), said("assistant", "動いています", "m"), report(2), said("user", "はい")))).toEqual(["状況は", "3 件動いています", "reports 1 2", "はい"]);
});

test("a report is drawn with its four parts, and what an Issue wrote stays text", () => {
  const draw = (...reports: Report[]) => renderToStaticMarkup(createElement(ConductorReports, { row: { kind: "reports", key: "1", at: 1, reports, looks: reports.filter((r) => r.look.length).length }, onError: () => undefined }));
  const one = draw(report(7, {
    pbi: { id: "I_7", number: 7, title: "<b>太字</b> **x**", url: "https://github.com/acme/app/issues/7" }, state: "checking",
    changed: [{ title: "作る", pulls: [40], changes: [2] }, { title: "文書", pulls: [], changes: [] }],
    look: [{ kind: "after-merge", text: "<img src=x>" }, { kind: "confirm", text: "使う" }], artifacts: [{ id: "a", taskId: "t", title: "画面", url: null }, { id: "b", taskId: "t", title: "外の頁", url: "https://example.com/x" }],
  }));
  expect(one).toStartWith('<div class="card conduct-reports">');
  for (const s of ["&lt;b&gt;太字&lt;/b&gt; **x**", "確認中", 'href="https://github.com/acme/app/pull/40"', "変更 #2", '文書 <span class="refs">PR の記録なし</span>', "受け入れ条件 1 件中 1 件を確認済み", "マージの後に確かめる</span>: &lt;img src=x&gt;", "あなたの確認</span>: 使う", ">成果物: 画面</button>", '<a href="https://example.com/x" target="_blank" rel="noreferrer">成果物: 外の頁</a>', "PBI #7"]) expect(one).toContain(s);
  expect(one).not.toContain("結果の記録なし");

  const bare = draw(report(8, { changed: [], checked: { done: 0, total: 0, items: [] }, hasResult: false }));
  for (const s of ["Task の記録なし", "記録なし", "結果の記録なし", "<dd>なし</dd>"]) expect(bare).toContain(s);

  const two = draw(report(1), report(2, { look: [{ kind: "left", text: "#30" }] }));
  expect(two).toStartWith('<details class="card conduct-reports"><summary><b>終わったこと 2 件</b> 見てほしい所あり 1 件');
  expect(two).toMatch(/最後は [^<]*「題 2」/);
  expect(two.indexOf("app #1")).toBeLessThan(two.indexOf("app #2"));
});
