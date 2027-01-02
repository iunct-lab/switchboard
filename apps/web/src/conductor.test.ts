import { beforeAll, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { myTurnAsks, type AgentEvent, type Ask, type ConductOp, type EventEnvelope } from "@switchboard/protocol";
import { unanswered } from "../../../packages/core/src/asks.ts";
import { needsItems } from "./asks.ts";
import { ConductorPatrol } from "./components/ConductorPatrol.tsx";
import { Result } from "./components/Conductor.tsx";
import { ConductorReports } from "./components/ConductorReports.tsx";
import { ConductorReturn } from "./components/ConductorReturn.tsx";
import { NeedsRow } from "./components/NeedsList.tsx";
import { GATE_PREFIX } from "../../../packages/core/src/asks-gate.ts";
import { pickOptions, shownState, conductorRows, conversationAsks, conversationMarkdown, countArrived, readCount, unreadFrom, followUpText, hideConductFences, partedByPerson, proposalTarget, resultLinks, rowText, turnState, type PatrolRow, type Report, type ReportsRow, type ResultRow, type ReturnRow } from "./conductor.ts";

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

test("where the conversation is parted is a row of its own, in its place, and the person's last cut leaves nothing to part", () => {
  const app: AgentEvent = { t: "conduct.cut", by: "app", exchanges: 6 };
  const person: AgentEvent = { t: "conduct.cut", by: "person", exchanges: 0 };
  const evs: AgentEvent[] = [said("user", "一"), { t: "conduct.result", op: "request", ok: true, text: "要望にしました" }, person, app, said("user", "二"), report(1), app, report(2)];
  expect(conductorRows(log(...evs)).map((r) => (r.kind === "cut" ? `${r.by}:${r.exchanges}` : r.kind))).toEqual(["user", "result", "person:0", "app:6", "user", "reports", "app:6", "reports"]);
  // the button is pressed again only after a message: what the app records, and a report, part nothing for the person
  expect([[], [said("user", "一")], [said("user", "一"), person], [said("user", "一"), person, report(1)], [said("user", "一"), app], [person, said("user", "二")]].map((e) => partedByPerson(log(...e)))).toEqual([false, false, true, true, false, false]);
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
  t: "conduct.report", workspaceId: "ws_1", workspaceName: "app", pbi: { id: `I_${n}`, number: n, title: `題 ${n}`, url: `https://github.com/acme/app/issues/${n}` }, state: "closed", endedAt: Date.UTC(2026, 11, 1, 3, n), tasks: [], workedBy: [],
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
  const draw = (...reports: Report[]) => renderToStaticMarkup(createElement(ConductorReports, { row: { kind: "reports", key: "1", at: 1, reports, looks: reports.filter((r) => r.look.length).length }, onError: () => undefined, onOpenTask: () => undefined }));
  const one = draw(report(7, {
    pbi: { id: "I_7", number: 7, title: "<b>太字</b> **x**", url: "https://github.com/acme/app/issues/7" }, state: "checking",
    changed: [{ title: "作る", pulls: [40], changes: [2] }, { title: "文書", pulls: [], changes: [] }],
    look: [{ kind: "after-merge", text: "<img src=x>" }, { kind: "confirm", text: "使う" }], artifacts: [{ id: "a", taskId: "t", title: "画面", url: null }, { id: "b", taskId: "t", title: "外の頁", url: "https://example.com/x" }],
  }));
  expect(one).toStartWith('<div class="card conduct-reports">');
  for (const s of ["&lt;b&gt;太字&lt;/b&gt; **x**", "確認中", 'href="https://github.com/acme/app/pull/40"', "変更 #2", '文書 <span class="refs">PR の記録なし</span>', "受け入れ条件 1 件中 1 件を確認済み", "マージの後に確かめる</span>: &lt;img src=x&gt;", "あなたの確認</span>: 使う", ">成果物: 画面</button>", '<a href="https://example.com/x" target="_blank" rel="noreferrer">成果物: 外の頁</a>', "PBI #7"]) expect(one).toContain(s);
  expect(one).not.toContain("結果の記録なし");
  // the Tasks that worked on it, after the links
  const worked = draw(report(9, { workedBy: [{ taskId: "tk_a", pull: 30, action: null }, { taskId: "tk_b", pull: null, action: "complete" }, { taskId: "tk_c", pull: null, action: "to-tasks" }] }));
  expect(worked).toMatch(/<dt>リンク<\/dt>.*<dt>Task<\/dt><dd class="needs-foot report-tasks"><button class="ghost link">PR #30 を出した Task<\/button><button class="ghost link">工程: 実装<\/button><button class="ghost link">工程: Task に分解<\/button><\/dd>/);
  expect(one).toContain("<dt>Task</dt><dd>記録なし</dd>");

  const bare = draw(report(8, { changed: [], checked: { done: 0, total: 0, items: [] }, hasResult: false }));
  for (const s of ["Task の記録なし", "記録なし", "結果の記録なし", "<dd>なし</dd>"]) expect(bare).toContain(s);

  const two = draw(report(1), report(2, { look: [{ kind: "left", text: "#30" }] }));
  expect(two).toStartWith('<details class="card conduct-reports"><summary><b>終わったこと 2 件</b> 見てほしい所あり 1 件');
  expect(two).toMatch(/最後は [^<]*「題 2」/);
  expect(two.indexOf("app #1")).toBeLessThan(two.indexOf("app #2"));
});

const returned = (over: Partial<Extract<AgentEvent, { t: "conduct.return" }>> = {}): AgentEvent => ({ t: "conduct.return", taskId: "task_a1", title: "費用を調べる", status: "ok", asks: false, text: "結論: 二重ではない", cut: false, endedAt: 1, ...over });

test("a result that arrives while a reply is written goes below the whole reply, one row each", () => {
  const rows = conductorRows(log(said("user", "状況は"), said("assistant", "調べ", "m"), returned(), returned({ taskId: "task_b2" }), said("assistant", "ます", "m"), said("user", "はい")));
  expect(rows.map((r) => (r.kind === "return" ? r.taskId : "text" in r ? r.text : r.kind))).toEqual(["状況は", "調べます", "task_a1", "task_b2", "はい"]);
  expect(rows[2]).toEqual({ kind: "return", key: "3", at: 1_002, taskId: "task_a1", title: "費用を調べる", status: "ok", asks: false, text: "結論: 二重ではない", cut: false });
});

test("a follow-up names the Task ahead of what is being written, once", () => {
  const row = { taskId: "task_a1", title: "費用を調べる" };
  expect(followUpText(row, "")).toBe("task_a1「費用を調べる」について: ");
  expect(followUpText(row, "内訳も")).toBe("task_a1「費用を調べる」について: 内訳も");
  expect(followUpText(row, "task_a1 の内訳も")).toBe("task_a1 の内訳も");
});

test("a result's card says how the Task ended, that there is no report, and that there is more; its words stay text", () => {
  const draw = (over: Parameters<typeof returned>[0]) => renderToStaticMarkup(createElement(ConductorReturn, { row: conductorRows(log(returned(over)))[0] as ReturnRow, workspaces: [], onError: () => undefined, onOpenTask: () => undefined, onFollowUp: () => undefined }));
  const ok = draw({ text: "**結論** <img src=x onerror=y>", title: "<b>題</b>" });
  for (const s of ["<b>調べた結果</b>", "<strong>結論</strong>", "&lt;img src=x onerror=y&gt;", "&lt;b&gt;題&lt;/b&gt;", ">Task を開く</button>", ">これについて続きを頼む</button>"]) expect(ok).toContain(s);
  expect(ok).not.toContain("<img");
  expect(ok).not.toContain("続きは Task に");
  expect(draw({ asks: true, cut: true })).toMatch(/<b>調べた結果・あなたの答えを待っています<\/b>.*続きは Task に/);
  const failed = draw({ status: "error", asks: true, text: "" });
  for (const s of ["<b>失敗しました</b>", "報告はありません。Task を開いて確かめてください", ">Task を開く</button>"]) expect(failed).toContain(s);
  expect(draw({ status: "aborted", text: "" })).toContain("<b>中断されました</b>");
});

test("each row is copied as the screen says it, and the whole conversation keeps the order, a heading per message", () => {
  const rows = conductorRows(log(
    said("user", "365 は A"),
    said("assistant", `A にします。\n${fence}`),
    { t: "session.end", status: "ok" } as AgentEvent,
    { t: "conduct.result", op: "answer", ok: true, text: "回答しました" },
    { t: "conduct.result", op: "send", ok: false, text: "実行していません" },
    returned({ cut: true }),
    report(7, { changed: [{ title: "作る", pulls: [40], changes: [2] }], look: [{ kind: "confirm", text: "使う" }] }),
    { t: "conduct.cut", by: "person", exchanges: 0 },
    said("user", "もう一つ"),
    { t: "session.end", status: "error", summary: "limit" } as AgentEvent,
  ));
  expect(rows.map((r) => r.kind)).toEqual(["user", "assistant", "result", "result", "return", "reports", "cut", "user", "end"]);
  const [asked, reply, ok, ng, back, reports, cut, , end] = rows.map(rowText);
  expect([asked, reply, ok, ng]).toEqual(["365 は A", "A にします。", "✓ 回答しました", "✕ 実行していません"]);
  expect(back).toBe("調べた結果\n費用を調べる\n結論: 二重ではない\n続きは Task に");
  for (const s of ["app #7 閉じた ", "変えたこと: 題 7\n- 作る PR #40 · 変更 #2", "確かめたこと: 受け入れ条件 1 件中 1 件を確認済み\n✓ ", "見てほしい所:\n- あなたの確認: 使う", "PBI #7: https://"]) expect(reports).toContain(s);
  expect(cut).toStartWith("ここから新しい話 ");
  expect(end).toBe("— エラー: limit —");
  const whole = conversationMarkdown(rows);
  expect(whole).toBe(["### YOU\n\n365 は A", "### 指揮\n\nA にします。", ok, ng, back, reports, cut, "### YOU\n\nもう一つ", end].join("\n\n"));
  expect(whole).not.toContain("switchboard-conduct");
});

const ended = { t: "session.end", status: "ok" } as AgentEvent;
/** The rows as their kinds, the unread line with its count, parted where the read position `readSeq` puts it. */
const parted = (events: EventEnvelope[], readSeq: number) => {
  const from = unreadFrom(events, readSeq);
  return conductorRows(events, from === null ? undefined : { from, readSeq }).map((r) => (r.kind === "unread" ? `unread ${r.n}` : r.kind === "reports" ? `reports ${r.reports.map((x) => x.pbi.number).join(" ")}` : r.kind === "user" || r.kind === "assistant" ? r.text : r.kind));
};

test("the unread line stands before the first that arrived after the read position, and parts the reports there", () => {
  const events = log(said("user", "状況は"), said("assistant", "はい", "a"), ended, report(1), report(2), report(3));
  expect(unreadFrom(events, 4)).toBe(5);
  expect(parted(events, 4)).toEqual(["状況は", "はい", "reports 1", "unread 2", "reports 2 3"]);
  // all read, and nothing but the person's own words and a parting after it
  expect(unreadFrom(events, 6)).toBeNull();
  expect(unreadFrom(log(ended, { t: "conduct.cut", by: "person", exchanges: 0 }, said("user", "次")), 1)).toBeNull();
  // the line is the screen's: the copy of the conversation holds none of it
  expect(conversationMarkdown(conductorRows(events, { from: 5, readSeq: 4 }))).not.toContain("未読");
});

test("a turn that ended with nothing to show still has its line: the screen marks nothing read before it stands there", () => {
  expect(parted(log(ended, said("user", "確認して"), ended), 1)).toEqual(["確認して", "unread 1"]);
});

test("a reply closed on while it was written is unread from its head, and so is what came in the middle of one", () => {
  const events = log(ended, said("user", "調べて"), said("assistant", "調べ", "m"), said("assistant", "ました", "m"), ended);
  // read up to the first piece: the end of the turn is what arrived after it
  expect(unreadFrom(events, 3)).toBe(3);
  expect(parted(events, 3)).toEqual(["調べて", "unread 1", "調べました"]);
  const between = log(ended, said("user", "状況は"), said("assistant", "調べ", "m"), report(1), said("assistant", "ます", "m"), ended);
  expect(unreadFrom(between, 1)).toBe(3);
  expect(parted(between, 1)).toEqual(["状況は", "unread 2", "調べます", "reports 1"]);
  // the report was seen while the reply was written: the reply is still unread from its head, and counts for one
  expect(parted(between, 4)).toEqual(["状況は", "unread 1", "調べます", "reports 1"]);
  // a report between turns is its own head, whatever reply comes after it
  expect(unreadFrom(log(ended, report(1), said("user", "はい"), said("assistant", "ええ", "n"), ended), 1)).toBe(2);
});

test("what arrives in the conductor's conversation is counted once, and nothing else", () => {
  const at = (seq: number, ev: AgentEvent, taskId = "tk_c"): EventEnvelope => ({ taskId, seq, ts: seq, ev });
  let held = readCount({ taskId: "tk_c", readSeq: 4, unread: 1 });
  const step = (env: EventEnvelope) => (held = countArrived(held, env, null)).unread;
  expect(step(at(4, ended))).toBe(1);
  expect(step(at(5, said("user", "x")))).toBe(1);
  expect(step(at(6, { t: "conduct.cut", by: "app", exchanges: 2 }))).toBe(1);
  expect(step(at(7, ended, "tk_other"))).toBe(1);
  expect(step(at(7, ended))).toBe(2);
  expect(step(at(7, ended))).toBe(2);
  // while there is no conversation: the app's record names its Task, and so does the Task itself
  const none = readCount({ taskId: null, readSeq: 0, unread: 0 });
  expect(countArrived(none, at(1, report(1)), null)).toMatchObject({ taskId: "tk_c", unread: 1 });
  expect(countArrived(none, at(3, ended), "tk_c")).toMatchObject({ taskId: "tk_c", unread: 1 });
  expect(countArrived(none, at(3, ended, "tk_other"), null)).toBe(none);
});

const send: ConductOp = { op: "send", taskId: "task_a1", text: "何を待っているかを確かめてください。" };
const request: ConductOp = { op: "request", workspaceId: "ws_1", text: "定期実行を見直す" };
const patrolled = (over: Partial<Extract<AgentEvent, { t: "conduct.patrol" }>> = {}): AgentEvent => ({ t: "conduct.patrol", morning: false, text: "状況タブの調査が止まっています", proposals: [send, request], ...over });
const ran = (seq: number, index: number, ok = true): AgentEvent => ({ t: "conduct.result", op: "send", ok, text: ok ? "Task に渡しました" : "実行していません", proposal: { seq, index } });
const patrolRows = (events: EventEnvelope[]) => conductorRows(events).filter((r): r is PatrolRow => r.kind === "patrol");

test("a patrol is a row of its own that goes below the whole reply it came in, and two in a row stay two", () => {
  const rows = conductorRows(log(said("user", "状況は"), said("assistant", "調べ", "m"), patrolled(), said("assistant", "ます", "m"), patrolled({ morning: true, proposals: [] }), patrolled({ proposals: [] }), said("user", "はい")));
  expect(rows.map((r) => (r.kind === "patrol" ? `patrol ${r.seq}` : "text" in r ? r.text : r.kind))).toEqual(["状況は", "調べます", "patrol 3", "patrol 5", "patrol 6", "はい"]);
  expect(rows[2]).toEqual({ kind: "patrol", key: "3", seq: 3, at: 1_002, morning: false, text: "状況タブの調査が止まっています", proposals: [{ op: send, done: false }, { op: request, done: false }] });
});

test("a proposal is done when a press of that one succeeded, on whichever side of the unread line its result stands", () => {
  // the second patrol's proposals have the same places as the first's; a refused press leaves a proposal to press again
  const events = log(patrolled(), patrolled(), ran(1, 1), ran(1, 0, false), { t: "conduct.result", op: "send", ok: true, text: "渡しました" }, ran(2, 0));
  expect(patrolRows(events).map((r) => r.proposals.map((p) => p.done))).toEqual([[false, true], [true, false]]);
  const lined = conductorRows(events, { from: 2, readSeq: 1 }).filter((r): r is PatrolRow => r.kind === "patrol");
  expect(lined.map((r) => r.proposals.map((p) => p.done))).toEqual([[false, true], [true, false]]);
});

test("a patrol counts as unread and the line stands before it, above a reply it came in the middle of", () => {
  const events = log(ended, patrolled());
  expect(unreadFrom(events, 1)).toBe(2);
  expect(conductorRows(events, { from: 2, readSeq: 1 }).map((r) => (r.kind === "unread" ? `unread ${r.n}` : r.kind))).toEqual(["unread 1", "patrol"]);
  const between = log(ended, said("user", "状況は"), said("assistant", "調べ", "m"), patrolled(), said("assistant", "ます", "m"), ended);
  expect(unreadFrom(between, 1)).toBe(3);
  expect(countArrived(readCount({ taskId: "tk_c", readSeq: 0, unread: 0 }), between[3]!, null).unread).toBe(1);
});

const names = { workspaces: [{ id: "ws_1", name: "demo" }], tasks: [{ id: "task_a1", title: "状況タブの調査" }] };

test("a proposal names where it goes, and says so when the screen does not know the place", () => {
  const to = (op: ConductOp) => proposalTarget(op, names);
  expect(to(send)).toBe("状況タブの調査");
  expect(to({ ...send, taskId: "task_gone" } as ConductOp)).toBe("見つからない Task（task_gone）");
  expect(to(request)).toBe("demo");
  expect(to({ op: "request", workspaceId: "ws_gone", text: "x" })).toBe("知らない workspace（ws_gone）");
  expect(to({ op: "stage", workspaceId: "ws_1", issue: 12, do: "close", text: "x" })).toBe("demo #12");
  expect(to({ op: "start", workspaceId: "ws_1", issue: 12, text: "x" })).toBe("demo #12");
  expect(to({ op: "start", workspaceId: "ws_1", text: "x" })).toBe("demo");
});

const drawPatrol = (ev: AgentEvent, tasks = names.tasks) =>
  renderToStaticMarkup(createElement(ConductorPatrol, { row: patrolRows(log(ev))[0]!, workspaces: names.workspaces as never, tasks: tasks as never, onError: () => undefined, onOpenTask: () => undefined }));
/** The markup of the button that carries the proposal out. */
const runButton = (html: string) => /<button[^>]*data-do="run"[^>]*>[^<]*<\/button>/.exec(html)?.[0];

test("a patrol is drawn with its head, its words as a reply and each proposal's kind, place and whole text, never as markup", () => {
  const html = drawPatrol(patrolled({ text: "**急ぎ** <img src=x>", proposals: [{ ...send, text: "[読む](https://example.com/x) <img src=y> **強く**" } as ConductOp] }));
  for (const s of ["指揮（見回り）", "<strong>急ぎ</strong>", "&lt;img src=x&gt;", "案: Task に渡す", "状況タブの調査", "渡す文（全文）", "[読む](https://example.com/x) &lt;img src=y&gt; **強く**", ">Task を開く</button>"]) expect(html).toContain(s);
  expect(html).not.toContain("<img");
  expect(runButton(html)).toContain(">渡す</button>");
  expect(runButton(html)).not.toContain("disabled");
  expect(drawPatrol(patrolled({ morning: true }))).toContain("指揮（朝のまとめ）");
});

test("each kind of proposal has a button named for what it does, a stage by what it does to the Issue", () => {
  const button = (op: ConductOp) => runButton(drawPatrol(patrolled({ proposals: [op] })))?.replace(/<[^>]*>/g, "") ?? null;
  const stage = (act: "advance" | "check" | "close"): ConductOp => ({ op: "stage", workspaceId: "ws_1", issue: 12, do: act, text: "x" });
  expect([stage("advance"), stage("check"), stage("close"), request, { op: "start", workspaceId: "ws_1", text: "x" } as ConductOp, send].map(button)).toEqual(["工程を進める", "状況を確かめる", "閉じる工程を始める", "要望にする", "Task を始める", "渡す"]);
  for (const [act, word] of [["advance", "進める"], ["check", "確かめる"], ["close", "閉じる"]] as const) expect(drawPatrol(patrolled({ proposals: [stage(act)] }))).toContain(`案: 工程を始める（${word}）`);
  // no button for what a patrol does not propose
  expect(button({ op: "answer", ask: "a", text: "x" })).toBeNull();
  expect(button({ op: "notify", text: "朝だけ" })).toBeNull();
});

test("a long text is shown cut, saying so, and its button cannot be pressed", () => {
  for (const text of [`${"あ".repeat(990)}ここが終わりです。`, Array.from({ length: 9 }, (_, i) => `${i} 行目`).join("\n")]) {
    const html = drawPatrol(patrolled({ proposals: [{ ...send, text } as ConductOp] }));
    expect(html).not.toContain(text);
    expect(html).not.toContain("（全文）");
    expect(html).toContain(`全文を表示（${[...text].length.toLocaleString()} 字）`);
    expect(runButton(html)).toContain("disabled");
  }
});

test("a proposal for a Task the screen does not hold cannot be pressed until the Task is looked up, and one already carried out has no button", () => {
  const looking = drawPatrol(patrolled({ proposals: [send] }), []);
  expect(looking).toContain("task_a1");
  expect(runButton(looking)).toContain("disabled");
  const done = renderToStaticMarkup(createElement(ConductorPatrol, { row: patrolRows(log(patrolled({ proposals: [send] }), ran(1, 0)))[0]!, workspaces: [], tasks: names.tasks as never, onError: () => undefined, onOpenTask: () => undefined }));
  expect(done).toContain("実行しました");
  expect(runButton(done)).toBeUndefined();
});

test("a patrol is copied with its proposals' places and whole texts", () => {
  const rows = conductorRows(log(patrolled({ morning: true, proposals: [{ ...send, text: `${"あ".repeat(400)}。` } as ConductOp] }), ran(1, 0)));
  const copy = rowText(rows[0]!, names);
  for (const s of ["指揮（朝のまとめ）", "状況タブの調査が止まっています", "案: Task に渡す", "状況タブの調査", `${"あ".repeat(400)}。`, "実行しました"]) expect(copy).toContain(s);
  expect(conversationMarkdown(rows, names)).toContain(copy);
  // the screen's list holds no archived Task: the copy gives the id, and does not say the Task is gone
  const unlisted = rowText(rows[0]!, { workspaces: [], tasks: [] });
  expect(unlisted).toContain("task_a1");
  expect(unlisted).not.toContain("見つからない");
});

const askable = (over: Partial<Ask>): Ask => mk({ answers: ["choice", "text"], choices: ["A: 置き換える — 影響: 移行が要る", "B: 並べる"], recommendation: { choice: "A", why: "戻せる" }, ...over });

test("one press confirms only the questions that permit nothing and take a choice or a recommendation", () => {
  expect(pickOptions(askable({}))!.map((o) => [o.head, o.sub, o.recommended, o.answer])).toEqual([
    ["A: 置き換える", "影響: 移行が要る", true, { kind: "choice", choice: "A: 置き換える — 影響: 移行が要る" }],
    ["B: 並べる", null, false, { kind: "choice", choice: "B: 並べる" }],
  ]);
  // one the work went on from: the recommended choice is its confirmation
  expect(pickOptions(askable({ proceeding: true, answers: ["confirm", "choice", "text"] }))!.map((o) => o.answer)).toEqual([{ kind: "confirm", ok: true }, { kind: "choice", choice: "B: 並べる" }]);
  const not: Array<Partial<Ask>> = [
    { kind: "approval", answers: ["allow", "deny"] },
    { grant: "PR #1 をマージしてよい", answers: ["grant", "choice"] },
    { grants: [null, "PR #1 をマージしてよい"] },
    { choices: ["A: 進める — 許可: PR #1 をマージしてよい", "B: 待つ"] },
    { id: "config:ws_1:3" },
    { id: `${GATE_PREFIX}ws_1:7` },
    // the daemon reads a permission from these words too, or the person has to see which PR they speak of
    { choices: ["A: 今すぐ入れる。PR #12 を判定の外でマージしてよい", "B: 待つ"] },
    { choices: ["A: 変更 L3 をマージしてよい", "B: 待つ"] },
    { choices: ["A: PR #12 を入れる", "B: 待つ"] },
    { recommendation: { choice: "PR #12 をマージしてよい", why: "x" }, proceeding: true, answers: ["confirm", "text"], choices: [] },
    { grantHeads: [{ repo: "acme/app", pr: 12, head: null }] },
    { blockers: [{ kind: "runner", detail: "拒んだ" }] as Ask["blockers"] },
    // its own card says what an answer does not take away
    { blockers: [{ kind: "depends", detail: "PR を待つ" }] as Ask["blockers"] },
    // words alone, and a person's own check
    { kind: "stop", answers: ["text"], choices: [] },
    { kind: "confirmation", answers: ["confirm", "text"], choices: [] },
    { kind: "check", answers: ["questions"] },
    { kind: "wait", answers: ["choice"] },
  ];
  for (const over of not) expect([over, pickOptions(askable(over))]).toEqual([over, null]);
});

test("a shown question is drawn as it is now: chosen by the person's words, on its own card, or answered", () => {
  const open = askable({ id: "a" });
  expect(shownState({ askId: "a", choice: "B: 並べる" }, [open])).toMatchObject({ state: "pick", said: "B: 並べる" });
  // nothing is chosen for the person without their words, and none the question no longer has
  expect(shownState({ askId: "a" }, [open])).toMatchObject({ state: "pick", said: null });
  expect(shownState({ askId: "a", choice: "C: 消えた" }, [open])).toMatchObject({ state: "pick", said: null });
  expect(shownState({ askId: "a" }, [askable({ id: "a", grants: ["x", null] })])).toMatchObject({ state: "card" });
  expect(shownState({ askId: "a" }, [askable({ id: "a", state: "answered" })])).toMatchObject({ state: "done" });
  expect(shownState({ askId: "a" }, [])).toEqual({ state: "done", ask: null });
  expect(shownState({ askId: "a" }, [askable({ id: "a", deferred: "blocked" })])).toMatchObject({ state: "later" });
});

test("the questions of results in a row are drawn together under the last, and one named again only further down", () => {
  const result = (shows: Array<{ askId: string; choice?: string }>): AgentEvent => ({ t: "conduct.result", op: "show", ok: true, text: "出しました", shows });
  const shows = (events: EventEnvelope[]) => conductorRows(events).flatMap((r) => (r.kind === "result" ? [r.shows ?? []] : []));
  expect(shows(log(result([{ askId: "a", choice: "A" }]), result([{ askId: "b" }]), result([{ askId: "a" }])))).toEqual([[], [], [{ askId: "a", choice: "A" }, { askId: "b" }]]);
  expect(shows(log(result([{ askId: "a" }, { askId: "b" }]), said("user", "もう一度"), result([{ askId: "a" }])))).toEqual([[{ askId: "b" }], [{ askId: "a" }]]);
});

const stageOp = (issue: number, act: "advance" | "check" | "close" = "check"): ConductOp => ({ op: "stage", workspaceId: "ws_1", issue, do: act, text: "確かめてください" });
const blockedOf = (over: Partial<{ op: ConductOp; why: string; todo: string; askIds: string[] }> = {}) => ({ op: stageOp(1054), why: "前提: #1054（PR #1126 リリース待ち）", todo: "ありません。", askIds: [], ...over });
const patrolBlocked = (blocked: ReturnType<typeof blockedOf>[], over: Partial<Extract<AgentEvent, { t: "conduct.patrol" }>> = {}): AgentEvent => patrolled({ proposals: [], blocked, ...over });

test("a blocked operation is kept in its patrol's row; a patrol without one keeps the row it had", () => {
  const [row] = patrolRows(log(patrolBlocked([blockedOf({ askIds: ["ask_1"] })])));
  expect(row!.blocked).toEqual([blockedOf({ askIds: ["ask_1"] })]);
  expect(patrolRows(log(patrolled()))[0]).not.toHaveProperty("blocked");
});

test("a blocked card has no button to run, says what stops it and what the person does, and draws both as words, never as markup", () => {
  const html = drawPatrol(patrolBlocked([blockedOf({ why: "**前提**: <b>#1054</b>", todo: "[読む](https://example.com/x) をする" })]));
  for (const s of ["いまは始められません: demo #1054", "止めているもの", "あなたがすること", "**前提**: &lt;b&gt;#1054&lt;/b&gt;", "[読む](https://example.com/x) をする"]) expect(html).toContain(s);
  expect(html).not.toContain("<b>#1054");
  expect(html).not.toContain("<strong>前提");
  expect(html).not.toContain('data-do="run"');
  expect(html).not.toContain('href="https://example.com/x"');
});

test("a blocked card opens its questions in one press, its Issue for a stage and its Task for a send, and has no button for what it has neither", () => {
  const html = drawPatrol(patrolBlocked([blockedOf({ askIds: ["ask_1", "ask_2"] })]));
  expect(html).toContain('data-do="asks"');
  expect(html).toMatch(/<a [^>]*href="[^"]*ws_1\/1054"[^>]*>Issue を開く<\/a>/);
  // no question: no button to open one
  expect(drawPatrol(patrolBlocked([blockedOf()]))).not.toContain('data-do="asks"');
  const sent = drawPatrol(patrolBlocked([{ op: { op: "send", taskId: "task_a1", text: "x" }, why: "返事待ち", todo: "答えてください", askIds: [] }]));
  expect(sent).toContain('data-do="open"');
  expect(sent).toContain("Task を開く");
  expect(sent).not.toContain("Issue を開く");
  // a request has no number yet, so there is no Issue to open
  const asked = drawPatrol(patrolBlocked([{ op: { op: "request", workspaceId: "ws_1", text: "x" }, why: "w", todo: "t", askIds: [] }]));
  expect(asked).not.toContain("Issue を開く");
  expect(asked).not.toMatch(/<button[^>]*data-do=/);
});

test("a patrol's copy names a blocked operation with its place, what stops it and what the person does, after its proposals", () => {
  const [row] = conductorRows(log(patrolBlocked([blockedOf({ askIds: ["ask_1"] })])));
  const copy = rowText(row!, names);
  expect(copy.split("\n").slice(-3)).toEqual(["いまは始められません: demo #1054", "止めているもの: 前提: #1054（PR #1126 リリース待ち）", "あなたがすること: ありません。"]);
  // the copy of a patrol without a blocked operation is what it was
  expect(rowText(conductorRows(log(patrolled({ proposals: [] })))[0]!, names)).toBe("指揮（見回り）\n\n状況タブの調査が止まっています");
});

test("a refused press with a next proposal keeps it, and the next is done once its press succeeded, also on the other side of the unread line", () => {
  const next = stageOp(6941, "check");
  const refused: AgentEvent = { t: "conduct.result", op: "stage", ok: false, text: "重なりがあります", proposal: { seq: 1, index: 0 }, next };
  const shown = (events: EventEnvelope[]) => conductorRows(events).filter((r): r is ResultRow => r.kind === "result");
  expect(shown(log(patrolled({ proposals: [send] }), refused))[0]).toEqual({ kind: "result", key: "2", at: 1_001, ok: false, text: "重なりがあります", next: { op: next, done: false } });
  const pressed = log(patrolled({ proposals: [send] }), refused, { t: "conduct.result", op: "stage", ok: true, text: "始めました", proposal: { seq: 2, index: 0 } });
  expect(shown(pressed)[0]!.next).toEqual({ op: next, done: true });
  expect(rowText(shown(pressed)[0]!)).toBe("✕ 重なりがあります\n次にできること: 下の案を実行しました");
  expect(conductorRows(pressed, { from: 2, readSeq: 1 }).filter((r): r is ResultRow => r.kind === "result" && r.key === "2")[0]!.next).toEqual({ op: next, done: true });
  // a refused press that did not succeed leaves the next one to press
  expect(shown(log(patrolled({ proposals: [send] }), refused, { t: "conduct.result", op: "stage", ok: false, text: "また断られました", proposal: { seq: 2, index: 0 } }))[0]!.next).toEqual({ op: next, done: false });
});

test("a refused result without a next proposal keeps what the person does, and is copied with it", () => {
  const refused: AgentEvent = { t: "conduct.result", op: "stage", ok: false, text: "前提が取り下げられました", todo: "止めているもの: 前提。あなたがすること: 何もありません。" };
  const [row] = conductorRows(log(refused)) as ResultRow[];
  expect(row).toEqual({ kind: "result", key: "1", at: 1_000, ok: false, text: "前提が取り下げられました", todo: "止めているもの: 前提。あなたがすること: 何もありません。" });
  expect(rowText(row!)).toBe("✕ 前提が取り下げられました\n次にできること: 止めているもの: 前提。あなたがすること: 何もありません。");
  // a result without either is copied as it was
  expect(rowText(conductorRows(log({ t: "conduct.result", op: "stage", ok: false, text: "断られました" }))[0]!)).toBe("✕ 断られました");
});

test("a refused result with a next proposal draws that proposal's card under it, pressed once, and says what to do next when there is none", () => {
  const next = stageOp(6941, "check");
  const draw = (events: EventEnvelope[]) => {
    const row = conductorRows(events).find((r): r is ResultRow => r.kind === "result")!;
    return renderToStaticMarkup(createElement(Result, { row, onError: () => undefined, asks: null, workspaces: names.workspaces as never, tasks: names.tasks as never, onOpenTask: () => undefined, onOpenAsks: () => undefined }));
  };
  const refused: AgentEvent = { t: "conduct.result", op: "stage", ok: false, text: "重なりがあります", proposal: { seq: 1, index: 0 }, next };
  const html = draw(log(patrolled({ proposals: [send] }), refused));
  expect(html).toContain("重なりがあります");
  expect(html).toContain("次にできること");
  expect(html).toContain("下の案を押すと始まります");
  expect(html).toContain('data-proposal="2:0"');
  expect(runButton(html)).toContain(">状況を確かめる</button>");
  expect(runButton(html)).not.toContain("disabled");
  // pressed once: the card says so, and has no button
  const pressed = draw(log(patrolled({ proposals: [send] }), refused, { t: "conduct.result", op: "stage", ok: true, text: "始めました", proposal: { seq: 2, index: 0 } }));
  expect(pressed).toContain("実行しました");
  expect(runButton(pressed)).toBeUndefined();
  expect(pressed).toContain("下の案を実行しました");
  expect(pressed).not.toContain("下の案を押すと始まります");
  // no next: what the person does is said, and no card is drawn
  const todo = draw(log({ t: "conduct.result", op: "stage", ok: false, text: "前提が取り下げられました", todo: "止めているもの: 前提。あなたがすること: 何もありません。" }));
  expect(todo).toContain("次にできること");
  expect(todo).toContain("止めているもの: 前提。あなたがすること: 何もありません。");
  expect(todo).not.toContain("data-proposal");
});
