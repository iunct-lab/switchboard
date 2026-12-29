import { beforeAll, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { myTurnAsks, type AgentEvent, type Ask, type EventEnvelope } from "@switchboard/protocol";
import { unanswered } from "../../../packages/core/src/asks.ts";
import { needsItems } from "./asks.ts";
import { NeedsRow } from "./components/NeedsList.tsx";
import { conductorRows, conversationAsks, hideConductFences, resultLinks, turnState, type ResultRow } from "./conductor.ts";

beforeAll(() => {
  Object.assign(globalThis, { localStorage: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined } });
});

const log = (...evs: AgentEvent[]): EventEnvelope[] => evs.map((ev, i) => ({ taskId: "tk_c", seq: i + 1, ts: 1_000 + i, ev }));
const said = (role: "user" | "assistant", text: string, messageId?: string): AgentEvent => ({ t: "message.delta", role, text, ...(messageId ? { messageId } : {}) });
const texts = (events: EventEnvelope[]) => conductorRows(events).map((r) => (r.kind === "end" ? r.status : r.text));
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
  // one link is enough, and a refused operation may name a Task that does not exist
  expect(resultLinks(row({ askId: "gone", taskId: "tk_1" }), asks)).toEqual({ taskId: "tk_1", issue: null, asksScreen: false });
  expect(resultLinks(row({ ok: false, taskId: "tk_none" }), asks).taskId).toBeNull();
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
