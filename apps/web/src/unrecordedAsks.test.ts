import { describe, expect, test } from "bun:test";
import type { Ask, Task } from "@switchboard/protocol";
import { deployApprovedText, SSO_REST_TEXT, SSO_RESUME_TEXT } from "../../../packages/core/src/approval-batch.ts";
import { AWS_RESUME_TEXT } from "../../../packages/core/src/aws-session.ts";
import { basisLine } from "../../../packages/core/src/server/asks.ts";
import { retryResumePrompt } from "../../../packages/core/src/stop-retry.ts";
import type { Item } from "./transcript.ts";
import { unrecordedAsks } from "./unrecordedAsks.ts";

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
    answers: ["choice"],
    route: "backlog",
    deferred: null,
    ...rest,
  } as Ask;
};

let seq = 0;
const row = (kind: "user" | "assistant", text: string, at = 1000 + seq): Item => ({ kind, key: String(++seq), text, at });
const start = () => row("user", "#1 と #2 を進めて", 500);
const ids = (asks: Ask[], items: Item[], fromStart?: boolean) => unrecordedAsks(asks, task, items, fromStart).map((a) => a.id);

describe("unrecordedAsks", () => {
  test("a question tool's reply that names Issues shows their open questions", () => {
    const asks = [ask({ n: 8246 }), ask({ n: 8530, state: "held" }), ask({ n: 8852, proceeding: true }), ask({ n: 9 })];
    const items = [start(), row("assistant", "#9 も見ました"), row("user", "- #8246 の 4: 1 か所にまとめますか: B\n- #8530（残り）: A\n- #8852: A")];
    expect(ids(asks, items)).toEqual(["decision:8246", "decision:8530", "decision:8852"]);
  });

  test("a typed reply finds the question by its Issue number, the PBI's or the Task Issue's", () => {
    const asks = [ask({ n: 5, issue: { number: 6, url: "" } }), ask({ n: 7, pbi: null, issue: { number: 7, url: "" } })];
    expect(ids(asks, [start(), row("user", "#6 は B、#7 は A で")])).toEqual(["decision:5", "decision:7"]);
  });

  test("a reply without a number takes the Issues the Task's replies since the previous reply named", () => {
    const asks = [ask({ n: 3 }), ask({ n: 4 }), ask({ n: 5 })];
    const items = [start(), row("assistant", "#3 は済みました"), row("user", "わかった"), row("assistant", "#4 の問いです"), row("user", "[Switchboard 自動再開] 続きを"), row("assistant", "1 と 2 は #5 です"), row("user", "1A 2C です")];
    expect(ids(asks, items)).toEqual(["decision:3", "decision:4", "decision:5"]);
    // asked after "わかった": only the last answer can take it, and its replies since then do not name it
    expect(ids([ask({ n: 3, at: items[2]!.at! + 1 }), ask({ n: 4 }), ask({ n: 5 })], items)).toEqual(["decision:4", "decision:5"]);
  });

  test("a reply without a number does not reach the Task's replies when it names a number itself", () => {
    const items = [start(), row("assistant", "#4 の問いです"), row("user", "#3 は A")];
    expect(ids([ask({ n: 3 }), ask({ n: 4 })], items)).toEqual(["decision:3"]);
  });

  test("not shown: answered, another workspace, asked after the reply, put off, not answerable, the Task's own", () => {
    const items = [start(), row("user", "#3 は A", 1000)];
    const out = [
      ask({ n: 3, state: "answered" }),
      ask({ n: 3, state: "resolved" }),
      ask({ n: 3, workspace: { id: "ws_2", name: "other" } }),
      ask({ n: 3, at: 2000 }),
      ask({ n: 3, deferred: "due" }),
      ask({ n: 3, answers: [] }),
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
  });

  test("not shown: what the app sends by itself, and it leaves the Task's numbers to the person's next reply", () => {
    const policy = { id: "pol_1", scope: "pbi", op: "merge", target: "PR", when: [], expiresAt: null } as unknown as Parameters<typeof basisLine>[1];
    for (const text of [retryResumePrompt({ op: "git push #3" }, 1, 2), "PR #3: ローカル CI が失敗しました\n\n（進行型 job#3）", `${basisLine(null, policy, null)}\n\n#3 は A`, AWS_RESUME_TEXT, SSO_RESUME_TEXT, SSO_REST_TEXT, deployApprovedText("PR #3 の配備")]) {
      const items = [start(), row("assistant", "#3 の問いです"), row("user", text)];
      expect(ids([ask({ n: 3 })], items)).toEqual([]);
      expect(ids([ask({ n: 3 })], [...items, row("assistant", "続けます"), row("user", "1A です")])).toEqual(["decision:3"]);
    }
  });

  test("not shown: another Task's approval, stop and question tool, which no Issue holds", () => {
    const task = { id: "task_other", title: null };
    const out = [ask({ n: 3, kind: "approval", route: "approval", task }), ask({ n: 3, kind: "stop", route: "task", task }), ask({ n: 3, kind: "check", route: "task", task })];
    expect(ids(out, [start(), row("user", "#3 は A")])).toEqual([]);
  });

  test("with older pages still unread, the first row held is a reply and counts", () => {
    const items = [row("user", "#3 は A")];
    expect(ids([ask({ n: 3 })], items)).toEqual([]);
    expect(ids([ask({ n: 3 })], items, false)).toEqual(["decision:3"]);
  });
});
