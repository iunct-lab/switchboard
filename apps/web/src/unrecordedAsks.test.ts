import { describe, expect, test } from "bun:test";
import type { Ask, Task } from "@switchboard/protocol";
import { deployApprovedText, SSO_REST_TEXT, SSO_RESUME_TEXT } from "../../../packages/core/src/approval-batch.ts";
import { AWS_RESUME_TEXT } from "../../../packages/core/src/aws-session.ts";
import { basisLine } from "../../../packages/core/src/server/asks.ts";
import { retryResumePrompt } from "../../../packages/core/src/stop-retry.ts";
import type { Item } from "./transcript.ts";
import { looksLikeAnswer, typedAnswers, unrecordedAsks } from "./unrecordedAsks.ts";

const task: Pick<Task, "id" | "workspaceId"> = { id: "task_me", workspaceId: "ws_1" };

const ask = (over: Partial<Ask> & { n: number }): Ask => {
  const { n, ...rest } = over;
  return {
    id: `decision:${n}`,
    kind: "decision",
    state: "open",
    at: 100,
    workspace: { id: "ws_1", name: "app" },
    pbi: { number: n, title: `PBI ${n}`, url: "" },
    issue: null,
    task: null,
    answers: ["choice", "text"],
    choices: ["A: 今のまま — 影響: 月 約 $60", "B: 大きくする — 影響: 月 約 $120"],
    grant: null,
    grants: [null, null],
    questions: [],
    blockers: [],
    recommendation: { choice: "A", why: "安い" },
    route: "backlog",
    deferred: null,
    ...rest,
  } as Ask;
};

let seq = 0;
const row = (kind: "user" | "assistant", text: string, at = 1000 + seq): Item => ({ kind, key: String(++seq), text, at });
const start = () => row("user", "#1 と #2 を進めて", 500);
const ids = (asks: Ask[], items: Item[], fromStart?: boolean) => unrecordedAsks(asks, task, items, fromStart).map((a) => a.id);
const listing = (n: number) => row("assistant", `#${n} の問いです。\n\n- A: 今のまま\n- B: 大きくする`);
const typed = (shown: Ask[], text: string, items: Item[] = []) => typedAnswers(shown, text, items).map((r) => [r.ask.id, r.answer.kind === "choice" ? r.answer.choice.slice(0, 1) : r.answer.kind]);

describe("unrecordedAsks: asked", () => {
  test("asked: a Task's reply that lists the choices shows the question before any reply, in every choice form", () => {
    const forms = [
      "A: 今のまま\nB: 大きくする",
      "Ａ：今のまま\nＢ：大きくする",
      "| 案 | 中身 | 費用 |\n|---|---|---|\n| A | 今のまま | 約 $60 |\n| B | 大きくする | 約 $120 |",
      "- A 今のまま\n- B 大きくする",
      "- **A**: 今のまま\n- **B**: 大きくする",
      "**A（推奨）** 今のまま\n**B** 大きくする",
      "**A: 今のまま**\n**B: 大きくする**",
    ];
    for (const form of forms) expect([form, ids([ask({ n: 7937 })], [start(), row("assistant", `#7937 の問いです。\n\n${form}`)])]).toEqual([form, ["decision:7937"]]);
  });

  test("asked: the question tool's reply and a typed reply that name the Issue show it, the PBI's number or the Task Issue's", () => {
    const asks = [ask({ n: 8246 }), ask({ n: 8530, state: "held" }), ask({ n: 8852, proceeding: true }), ask({ n: 5, issue: { number: 6, url: "" } }), ask({ n: 9 })];
    const items = [start(), row("user", "- #8246 の 4: 1 か所にまとめますか: B\n- #8530（残り）: A\n- #8852: A"), row("user", "#6 は見ます")];
    expect(ids(asks, items)).toEqual(["decision:8246", "decision:8530", "decision:8852", "decision:5"]);
  });

  test("asked: with several Issues named, the one whose choices the reply writes out", () => {
    const other = ask({ n: 8663, choices: ["A: 画面で確かめた", "B: まだ"] });
    const items = [start(), row("assistant", "前に #8663 にも触れました。#7937 の問いです。\n\n| A | 今のまま | 約 $60 |\n| B | 大きくする | 約 $120 |")];
    expect(ids([ask({ n: 7937 }), other], items)).toEqual(["decision:7937"]);
  });
});

describe("unrecordedAsks: not shown", () => {
  test("not shown: a number the report only touches, a question with no choices, one symbol, or a reply before the question", () => {
    const asks = [ask({ n: 3 })];
    for (const text of ["#3 は済みました", "#3 の A: は直しました", "#3 の件です。\nA: は直しました", "#3 を A か B で迷いました", "- A: 今のまま\n- B: 大きくする", "#4 の問いです。\nA: 今のまま\nB: 大きくする"]) expect([text, ids(asks, [start(), row("assistant", text)])]).toEqual([text, []]);
    expect(ids(asks, [start(), row("assistant", "#3\nA: x\nB: y", 50)])).toEqual([]);
    expect(ids([ask({ n: 3, choices: [], answers: ["text"] })], [start(), row("user", "#3 はあとで")])).toEqual([]);
    expect(ids(asks, [start(), row("user", "状況確認して")])).toEqual([]);
    // the Task named it, the person did not
    expect(ids(asks, [start(), row("assistant", "#3 は済みました"), row("user", "状況確認して")])).toEqual([]);
  });

  test("not shown: answered, another workspace, put off, not answerable, not a decision, the Task's own", () => {
    const items = [start(), row("user", "#3 は A", 1000)];
    const out = [
      ask({ n: 3, state: "answered" }),
      ask({ n: 3, state: "resolved" }),
      ask({ n: 3, workspace: { id: "ws_2", name: "other" } }),
      ask({ n: 3, at: 2000 }),
      ask({ n: 3, deferred: "due" }),
      ask({ n: 3, answers: [] }),
      ask({ n: 3, kind: "confirmation", answers: ["confirm"] }),
      ask({ n: 3, task: { id: "task_me", title: null } }),
    ];
    expect(ids(out, items)).toEqual([]);
    expect(ids([ask({ n: 3, task: { id: "task_other", title: null } })], items)).toEqual(["decision:3"]);
  });

  test("not shown: numbers in the first instruction, in what another Task, the conductor or the app sent, and owner/name#N", () => {
    const items = [
      start(),
      row("user", "[Switchboard: 止まったときの報告] #3"),
      row("user", "（Task task_x からの返信）\n\n#3 は A"),
      row("user", "（指揮からの連絡。利用者の言葉そのものではありません）\n\n#3 は A"),
      row("user", "acme/app#3 を参考に"),
    ];
    expect(ids([ask({ n: 1 }), ask({ n: 3 })], items)).toEqual([]);
    const policy = { id: "pol_1", scope: "pbi", op: "merge", target: "PR", when: [], expiresAt: null } as unknown as Parameters<typeof basisLine>[1];
    for (const text of [retryResumePrompt({ op: "git push #3" }, 1, 2), "PR #3: ローカル CI が失敗しました\n\n（進行型 job#3）", `${basisLine(null, policy, null)}\n\n#3 は A`, AWS_RESUME_TEXT, SSO_RESUME_TEXT, SSO_REST_TEXT, deployApprovedText("PR #3 の配備")]) {
      expect([text, ids([ask({ n: 3 })], [start(), row("user", text)])]).toEqual([text, []]);
    }
  });

  test("not shown: another Task's approval, stop and question tool, which no Issue holds", () => {
    const task = { id: "task_other", title: null };
    const out = [ask({ n: 3, kind: "approval", route: "approval", task }), ask({ n: 3, kind: "stop", route: "task", task }), ask({ n: 3, kind: "check", route: "task", task })];
    expect(ids(out, [start(), row("user", "#3 は A")])).toEqual([]);
  });

  test("not shown: with older pages still unread, the first row held is a reply and counts", () => {
    const items = [row("user", "#3 は A")];
    expect(ids([ask({ n: 3 })], items)).toEqual([]);
    expect(ids([ask({ n: 3 })], items, false)).toEqual(["decision:3"]);
  });
});

describe("typedAnswers", () => {
  test("typed: a symbol alone answers the one question shown, with the person's words quoted", () => {
    for (const text of ["B", "b", "B です", "Bで", "B でお願いします", "Ｂ", "B です。", " B\n"]) expect([text, typed([ask({ n: 306 })], text, [listing(306)])]).toEqual([text, [["decision:306", "B"]]]);
    expect(typedAnswers([ask({ n: 306 })], "B です", [listing(306)])[0]!.answer).toEqual({ kind: "choice", choice: "B: 大きくする — 影響: 月 約 $120", note: "利用者の発言（Task の会話）:\n> B です" });
  });

  test("typed: the turn that asks may go on after the choices, with a tool call and a closing line", () => {
    const tool = { kind: "tool", key: "tool-1", at: 1 } as unknown as Item;
    expect(typed([ask({ n: 3 })], "A", [row("assistant", "確かめました。"), listing(3), tool, row("assistant", "お返事を待っています。")])).toEqual([["decision:3", "A"]]);
    // a turn after it that does not ask: the symbol is not an answer to an older one
    expect(typed([ask({ n: 3 })], "A", [listing(3), row("user", "状況は?"), row("assistant", "お返事を待っています。")])).toEqual([]);
  });

  test("typed: numbered symbols answer each question named", () => {
    const shown = [ask({ n: 306 }), ask({ n: 314, issue: { number: 315, url: "" } })];
    expect(typed(shown, "#306 は B")).toEqual([["decision:306", "B"]]);
    expect(typed(shown, "#306 は B、#315 は Aです")).toEqual([["decision:306", "B"], ["decision:314", "A"]]);
    expect(typed(shown, "#306はA\n#314は B")).toEqual([["decision:306", "A"], ["decision:314", "B"]]);
  });

  test("typed: the recommendation of one the work went on from confirms it, another choice is a choice", () => {
    const shown = [ask({ n: 3, proceeding: true, answers: ["confirm", "choice", "text"] })];
    expect(typedAnswers(shown, "A", [listing(3)])[0]!.answer).toEqual({ kind: "confirm", ok: true });
    expect(typed(shown, "B", [listing(3)])).toEqual([["decision:3", "B"]]);
  });

  test("not recorded: words besides the symbol, a symbol the question has not, or one that fits no single question", () => {
    const one = [ask({ n: 306 })];
    for (const text of ["A はどういう意味?", "A と B の違いは", "1A 2C", "A でも B でもいい", "A?", "Aにしないで", "C", "#306 は C", "#999 は A", "#306 は A です、ほかは後で", "#306 は B でよい？", "状況確認して", "はい", ""]) expect([text, typed(one, text, [listing(306)])]).toEqual([text, []]);
    const two = [ask({ n: 306 }), ask({ n: 314 })];
    expect(typed(two, "A", [listing(306)])).toEqual([]);
    expect(typed(two, "#306 は A、#314 は C")).toEqual([]);
    expect(typed(two, "#306 は A、#306 は B")).toEqual([]);
    expect(typed([ask({ n: 306 }), ask({ n: 306, id: "decision:306b" })], "#306 は A")).toEqual([]);
  });

  test("not recorded: nothing shown", () => {
    expect(typed([], "A")).toEqual([]);
    expect(typed([], "#306 は A")).toEqual([]);
  });

  test("not recorded: a symbol alone after the Task listed the same symbols for something else", () => {
    const items = [listing(3), row("assistant", "テストが落ちました。\n\nA: もう一度回す\nB: 止める")];
    expect(typed([ask({ n: 3 })], "A", items)).toEqual([]);
    expect(typed([ask({ n: 3 })], "#3 は A", items)).toEqual([["decision:3", "A"]]);
    // the same while that reply names the Issue: its words are not this question's
    const naming = [row("assistant", "#3 のテストが落ちました。\n\nA: もう一度回す\nB: 止める")];
    expect(typed([ask({ n: 3 })], "A", naming)).toEqual([]);
    expect(typed([ask({ n: 3 })], "#3 は A", naming)).toEqual([["decision:3", "A"]]);
  });

  test("not recorded: a symbol alone when the Task's last reply asks something else, or nothing", () => {
    const sentence = row("assistant", "テストが落ちました。もう一度回すなら A、止めるなら B と返してください。");
    expect(typed([ask({ n: 3 })], "A", [listing(3), sentence])).toEqual([]);
    expect(typed([ask({ n: 3 })], "A", [row("user", "#3 は後で考える"), sentence])).toEqual([]);
    expect(typed([ask({ n: 3 })], "A", [])).toEqual([]);
    expect(typed([ask({ n: 3 })], "A", [sentence, listing(3)])).toEqual([["decision:3", "A"]]);
  });

  test("not recorded: a reply of symbols that records nothing is told, words are not", () => {
    const shown = [ask({ n: 306 })];
    // every choice reworded: whether it asks this question cannot be told from the text
    const reworded = [row("assistant", "#306 の問いです。\n\n- A: 現状を維持する\n- B: 拡大する")];
    expect(typed(shown, "B です", reworded)).toEqual([]);
    for (const text of ["B です", "a", "1A 2B です", "1A\n2B\nです", "#306 は B"]) expect([text, looksLikeAnswer(shown, text)]).toEqual([text, true]);
    for (const text of ["状況確認して", "はい", "A はどういう意味?", "C", ""]) expect([text, looksLikeAnswer(shown, text)]).toEqual([text, false]);
    expect(looksLikeAnswer([], "A")).toBe(false);
  });

  test("permission: a question with a grant or a blocker is answered by its button only", () => {
    const held = [
      ask({ n: 3, grant: "PR #41 をマージしてよい" }),
      ask({ n: 3, grants: ["PR #41 をマージしてよい", null] }),
      ask({ n: 3, choices: ["A: マージする — 許可: PR #41 をマージしてよい", "B: 待つ"], grants: [] }),
      ask({ n: 3, blockers: [{ detail: "PR #9 が open" }] as unknown as Ask["blockers"] }),
    ];
    for (const a of held) {
      expect(typed([a], "B", [listing(3)])).toEqual([]);
      expect(typed([a], "#3 は B")).toEqual([]);
      // one such question leaves the whole line unrecorded
      expect(typed([a, ask({ n: 4 })], "#3 は B、#4 は A")).toEqual([]);
    }
  });
});
