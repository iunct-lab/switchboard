import { expect, test } from "bun:test";
import { bundle } from "./bundle.ts";

const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
const base = { base: "http://127.0.0.1:1", token: "tok", taskId: "tsk_1" };
const hold = (taskId: string, o: Partial<{ schedules: string[]; promotion: boolean }> = {}) => ({ taskId, workspaceId: "ws_1", since: 0, schedules: ["a"], base: null, promotion: true, ...o });

test("release calls DELETE /api/bundle with its own Task id and says how many schedules came back", async () => {
  const seen: Array<[string, string | undefined, string | null]> = [];
  const f = (async (url: string, init?: RequestInit) => {
    seen.push([url, init?.method, new Headers(init?.headers).get("authorization")]);
    return new Response(JSON.stringify({ released: true, restored: ["a", "b"] }));
  }) as unknown as typeof fetch;
  expect(await bundle({ cmd: "release", ...base, taskId: "tsk 1/x", fetch: f })).toEqual({ code: 0, out: "止めを解いた。戻した定期実行 2 件" });
  expect(seen).toEqual([["http://127.0.0.1:1/api/bundle?taskId=tsk%201%2Fx", "DELETE", "Bearer tok"]]);
});

test("release without SWITCHBOARD_TASK_ID is exit 2 and does not call the daemon", async () => {
  let called = false;
  const f = (async () => { called = true; return new Response("{}"); }) as unknown as typeof fetch;
  const r = await bundle({ cmd: "release", ...base, taskId: undefined, fetch: f });
  expect(r.code).toBe(2);
  expect(r.out).toContain("SWITCHBOARD_TASK_ID");
  expect(called).toBe(false);
});

test("release with no hold exits 0 and says so; an unreachable daemon or a refusal is exit 2", async () => {
  expect(await bundle({ cmd: "release", ...base, fetch: reply(200, { released: false, restored: [] }) })).toEqual({ code: 0, out: "この Task の止めはありません（ほかの Task の止めは残る）" });
  const down = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;
  expect((await bundle({ cmd: "release", ...base, fetch: down })).code).toBe(2);
  expect((await bundle({ cmd: "release", ...base, fetch: reply(401, { error: "no" }) })).code).toBe(2);
  expect((await bundle({ cmd: "other", ...base, fetch: down })).code).toBe(2);
});

test("status prints one line per hold, marks its own Task's line, and says when none stands", async () => {
  const r = await bundle({ cmd: "status", ...base, fetch: reply(200, [hold("tsk_2", { promotion: false, schedules: [] }), hold("tsk_1")]) });
  expect(r.code).toBe(0);
  expect(r.out.split("\n")).toEqual([
    "止め中: Task tsk_2、workspace ws_1、1970-01-01T00:00:00.000Z から、止めた定期実行 0 件、昇格は止めていない",
    "この Task: 止め中: Task tsk_1、workspace ws_1、1970-01-01T00:00:00.000Z から、止めた定期実行 1 件、昇格も止めている",
  ]);
  expect(await bundle({ cmd: "status", ...base, fetch: reply(200, []) })).toEqual({ code: 0, out: "止めはありません" });
});
