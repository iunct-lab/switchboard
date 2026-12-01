// test-reads: none
import { describe, expect, test } from "bun:test";
import { driveStopExample, runDrive } from "./drive-client.ts";

// `ops-kit drive`: a Task of the drive process asks the app to carry its PR forward, through BACKLOG_URL's origin.

const ENV = { BACKLOG_URL: "http://127.0.0.1:4777/api/backlog", OPS_KIT_TASK_ID: "task_1" };

function run(argv: string[], answer: (url: string, init?: RequestInit) => Response | Promise<Response>, env: Record<string, string | undefined> = ENV) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const out: string[] = [];
  const err: string[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return answer(url, init);
  };
  return runDrive(argv, env, { out: (s) => out.push(s), err: (s) => err.push(s) }, { fetch, cwd: "/work/app" }).then((code) => ({ code, calls, out: out.join("\n"), err: err.join("\n") }));
}
const started = () => Response.json({ jobId: 7, step: "local-ci" }, { status: 202 });

describe("ops-kit drive", () => {
  test("posts the Task, PR and cwd, and prints job#<id> and the depends stop on the PR", async () => {
    const r = await run(["12"], started);
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([{ url: "http://127.0.0.1:4777/api/drive", method: "POST", body: { taskId: "task_1", pr: 12, cwd: "/work/app", from: "start" } }]);
    expect(r.out.split("\n")[0]).toBe("job#7");
    expect(r.out).toContain(driveStopExample(12));
    expect(r.out).toContain('"conditions":[{"key":"pr#12","value":"open","met":false}]');
  });

  test("--gate starts from the merge verdict; --cwd is resolved against the working folder", async () => {
    const r = await run(["12", "--gate", "--cwd", "../task"], () => Response.json({ jobId: 8, step: "gate" }, { status: 202 }));
    expect(r.code).toBe(0);
    expect(r.calls[0]!.body).toEqual({ taskId: "task_1", pr: 12, cwd: "/work/task", from: "gate" });
  });

  test("a usage mistake is 1 and reaches no app", async () => {
    for (const argv of [[], ["x"], ["0"], ["12", "13"], ["12", "--cwd"], ["12", "--unknown"]]) {
      const r = await run(argv, started);
      expect(r.code, argv.join(" ")).toBe(1);
      expect(r.calls, argv.join(" ")).toEqual([]);
    }
  });

  test("the app's 409 is 1 with its reason; no app, or not reached, is 2", async () => {
    const refused = await run(["12"], () => Response.json({ error: "この Task は進行型（p4-drive）で始めていません" }, { status: 409 }));
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("進行型");
    expect((await run(["12"], started, { OPS_KIT_TASK_ID: "task_1" })).code).toBe(2);
    expect((await run(["12"], started, { BACKLOG_URL: ENV.BACKLOG_URL })).code).toBe(2);
    const down = await run(["12"], () => Promise.reject(new Error("ECONNREFUSED")));
    expect(down.code).toBe(2);
    expect((await run(["12"], () => new Response("boom", { status: 500 }))).code).toBe(2);
  });
});
