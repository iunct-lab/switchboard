// test-reads: none
import { describe, expect, test } from "bun:test";
import { JOB_USAGE, runJob, stopExample } from "./job-client.ts";

// `ops-kit job`: a Task asks the app for its local CI / review as the app's job, through BACKLOG_URL's origin.

const ENV = { BACKLOG_URL: "http://127.0.0.1:4777/api/backlog", OPS_KIT_TASK_ID: "task_1" };

function run(argv: string[], answer: (url: string, init?: RequestInit) => Response | Promise<Response>, env: Record<string, string | undefined> = ENV) {
  const calls: Array<{ url: string; method: string; body: unknown }> = [];
  const out: string[] = [];
  const err: string[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return answer(url, init);
  };
  return runJob(argv, env, { out: (s) => out.push(s), err: (s) => err.push(s) }, { fetch, cwd: "/work/app" }).then((code) => ({ code, calls, out: out.join("\n"), err: err.join("\n") }));
}
const job = (over: Record<string, unknown> = {}) => Response.json({ id: 7, kind: "local-ci", taskId: "task_1", pr: 12, runner: null, status: "running", exitCode: null, ...over }, { status: 202 });

describe("ops-kit job", () => {
  test("request local-ci posts the kind, PR, cwd and Task, and prints job#<id> and the stop to paste", async () => {
    const r = await run(["request", "local-ci", "12"], () => job());
    expect(r.code).toBe(0);
    expect(r.calls).toEqual([{ url: "http://127.0.0.1:4777/api/jobs", method: "POST", body: { kind: "local-ci", taskId: "task_1", pr: 12, cwd: "/work/app" } }]);
    expect(r.out.split("\n")[0]).toBe("job#7");
    expect(r.out).toContain(stopExample({ id: 7, kind: "local-ci", pr: 12 }));
    expect(r.out).toContain('"conditions":[{"key":"job#7","value":"done","met":false}]');
    expect(r.out).toContain('"reason":"depends"');
  });

  test("request local-ci --local sends local: true; a review with --local is a usage error (1)", async () => {
    const ok = await run(["request", "local-ci", "12", "--local"], () => job());
    expect(ok.code).toBe(0);
    expect(ok.calls[0]!.body).toEqual({ kind: "local-ci", taskId: "task_1", pr: 12, cwd: "/work/app", local: true });
    const bad = await run(["request", "review", "12", "--runner", "codex", "--prompt", "p", "--out", "o", "--local"], () => job());
    expect(bad.code).toBe(1);
    expect(bad.calls).toHaveLength(0);
  });

  test("request local-ci --fixtures sends the absolute folder; a relative one and one on a review are usage errors (1) and call nothing", async () => {
    const ok = await run(["request", "local-ci", "12", "--fixtures", "/home/u/fixtures"], () => job());
    expect(ok.code).toBe(0);
    expect(ok.calls[0]!.body).toEqual({ kind: "local-ci", taskId: "task_1", pr: 12, cwd: "/work/app", fixtures: "/home/u/fixtures" });
    for (const argv of [["request", "local-ci", "12", "--fixtures", "fixtures"], ["request", "review", "12", "--runner", "codex", "--prompt", "p", "--out", "o", "--fixtures", "/home/u/f"]]) {
      const r = await run(argv, () => job());
      expect(r.code, argv.join(" ")).toBe(1);
      expect(r.calls).toEqual([]);
    }
  });

  test("request review sends the runner and the files resolved against --cwd", async () => {
    const r = await run(["request", "review", "12", "--runner", "codex", "--prompt", "_review/prompt.md", "--out", "_review/codex.md", "--cwd", "/tmp/clone"], () => job({ kind: "review", runner: "codex" }));
    expect(r.code).toBe(0);
    expect(r.calls[0]!.body).toEqual({ kind: "review", taskId: "task_1", pr: 12, runner: "codex", cwd: "/tmp/clone", promptFile: "/tmp/clone/_review/prompt.md", outFile: "/tmp/clone/_review/codex.md" });
  });

  test("request review without --runner leaves the reviewer to the app; --as says why another runner is named and needs --runner", async () => {
    const files = ["--prompt", "p.md", "--out", "o.md", "--cwd", "/tmp/clone"];
    const none = await run(["request", "review", "12", ...files], () => job({ kind: "review", runner: "claude" }));
    expect(none.code).toBe(0);
    expect(none.calls[0]!.body).toEqual({ kind: "review", taskId: "task_1", pr: 12, cwd: "/tmp/clone", promptFile: "/tmp/clone/p.md", outFile: "/tmp/clone/o.md" });
    const stand = await run(["request", "review", "12", "--runner", "claude", "--as", "fallback", ...files], () => job({ kind: "review", runner: "claude" }));
    expect(stand.calls[0]!.body).toMatchObject({ runner: "claude", as: "fallback" });
    const unknown = await run(["request", "review", "12", "--runner", "claude", "--as", "because", ...files], () => job());
    expect(unknown.code).toBe(1);
    expect(unknown.calls).toEqual([]);
    const alone = await run(["request", "review", "12", "--as", "audit", ...files], () => job());
    expect(alone.code).toBe(1);
    expect(alone.err).toContain("--runner");
    expect(alone.calls).toEqual([]);
    // a recheck leaves the runner to the app (the recheck setting)
    const recheck = await run(["request", "review", "12", "--as", "recheck", ...files], () => job({ kind: "review", runner: "claude" }));
    expect(recheck.code).toBe(0);
    expect(recheck.calls[0]!.body).toEqual({ kind: "review", taskId: "task_1", pr: 12, as: "recheck", cwd: "/tmp/clone", promptFile: "/tmp/clone/p.md", outFile: "/tmp/clone/o.md" });
    // an arbiter does the same, and takes no kinds
    const arbiter = await run(["request", "review", "12", "--as", "arbiter", ...files], () => job({ kind: "review", runner: "claude" }));
    expect(arbiter.code).toBe(0);
    expect(arbiter.calls[0]!.body).toEqual({ kind: "review", taskId: "task_1", pr: 12, as: "arbiter", cwd: "/tmp/clone", promptFile: "/tmp/clone/p.md", outFile: "/tmp/clone/o.md" });
    expect((await run(["request", "review", "12", "--as", "arbiter", "--kinds", "size", ...files], () => job())).code).toBe(1);
  });

  test("request review --as exhaust leaves the runner to the app and takes no kinds", async () => {
    const files = ["--prompt", "p.md", "--out", "o.md", "--cwd", "/tmp/clone"];
    const sent = await run(["request", "review", "12", "--as", "exhaust", ...files], () => job({ kind: "review", runner: "claude" }));
    expect(sent.code).toBe(0);
    expect(sent.calls[0]!.body).toEqual({ kind: "review", taskId: "task_1", pr: 12, as: "exhaust", cwd: "/tmp/clone", promptFile: "/tmp/clone/p.md", outFile: "/tmp/clone/o.md" });
    expect((await run(["request", "review", "12", "--as", "exhaust", "--kinds", "size", ...files], () => job())).code).toBe(1);
    const unknown = await run(["request", "review", "12", "--as", "exhausted", ...files], () => job());
    expect([unknown.code, unknown.err]).toEqual([1, expect.stringContaining("exhaust")]);
  });

  test("request review --as attack sends as in the body and needs --runner", async () => {
    const files = ["--prompt", "p.md", "--out", "o.md", "--cwd", "/tmp/clone"];
    const sent = await run(["request", "review", "12", "--runner", "codex", "--as", "attack", ...files], () => job({ kind: "review", runner: "codex" }));
    expect(sent.code).toBe(0);
    expect(sent.calls[0]!.body).toMatchObject({ kind: "review", runner: "codex", as: "attack" });
    const alone = await run(["request", "review", "12", "--as", "attack", ...files], () => job());
    expect(alone.code).toBe(1);
    expect(alone.err).toContain("--runner");
    expect(alone.calls).toEqual([]);
  });

  test("--kinds and --change travel in the body, and --as recheck without --kinds is sent", async () => {
    const files = ["--prompt", "p.md", "--out", "o.md", "--cwd", "/tmp/clone"];
    const bare = await run(["request", "review", "12", "--runner", "codex", "--as", "recheck", ...files], () => job({ kind: "review", runner: "codex" }));
    expect(bare.code).toBe(0);
    expect(bare.calls[0]!.body).toMatchObject({ as: "recheck" });
    expect(bare.calls[0]!.body).not.toHaveProperty("kinds");
    const stray = await run(["request", "review", "12", "--runner", "codex", "--as", "attack", "--kinds", "size", ...files], () => job());
    expect(stray.code).toBe(1);
    expect(stray.calls).toEqual([]);
    const sent = await run(["request", "review", "12", "--runner", "codex", "--as", "recheck", "--kinds", "size,migration", "--change", ...files], () => job({ kind: "review", runner: "codex" }));
    expect(sent.code).toBe(0);
    expect(sent.calls[0]!.body).toMatchObject({ as: "recheck", kinds: ["size", "migration"], change: true });
    const ci = await run(["request", "local-ci", "3", "--change"], () => job());
    expect(ci.calls[0]!.body).toMatchObject({ kind: "local-ci", pr: 3, change: true });
  });

  test("the command recheck job is gone: the kind and --kind are usage errors (1) calling nothing", async () => {
    const files = ["--prompt", "p.md", "--out", "o.md", "--cwd", "/tmp/clone"];
    for (const argv of [["request", "recheck", "12", "--kind", "security:lockfile", "--change"], ["request", "recheck", "12"], ["request", "local-ci", "12", "--kind", "rescue"], ["request", "review", "12", "--kind", "rescue", ...files]]) {
      const r = await run(argv, () => job());
      expect([r.code, r.calls.length]).toEqual([1, 0]);
    }
    expect(JOB_USAGE).not.toContain(["job request", "recheck"].join(" "));
  });

  test("job request tag-ci takes no PR: it sends the kind and the folder, and a PR or another flag is a usage error (1) calling nothing", async () => {
    const sent = await run(["request", "tag-ci"], () => job({ kind: "tag-ci", pr: 0 }));
    expect(sent.code).toBe(0);
    expect(sent.calls[0]!.body).toEqual({ kind: "tag-ci", taskId: "task_1", cwd: "/work/app" });
    expect(sent.out).toContain("job#7");
    expect(sent.out).toContain("タグの CI");
    for (const argv of [["request", "tag-ci", "12"], ["request", "tag-ci", "--change"], ["request", "tag-ci", "--local"], ["request", "tag-ci", "--kind", "rescue"]]) {
      const r = await run(argv, () => job());
      expect([r.code, r.calls.length]).toEqual([1, 0]);
    }
  });

  test("request test-changed posts the kind and cwd only, and prints job#<id>", async () => {
    const sent = await run(["request", "test-changed"], () => job({ kind: "test-changed", pr: 0 }));
    expect(sent.code).toBe(0);
    expect(sent.calls).toEqual([{ url: "http://127.0.0.1:4777/api/jobs", method: "POST", body: { kind: "test-changed", taskId: "task_1", cwd: "/work/app" } }]);
    expect(sent.out.split("\n")[0]).toBe("job#7");
    expect(sent.out).toContain("job#7");
    expect(sent.out).toContain("関係するテスト");
    for (const argv of [["request", "test-changed", "12"], ["request", "test-changed", "--runner", "codex"], ["request", "test-changed", "--local"], ["request", "test-changed", "--change"]]) {
      const r = await run(argv, () => job());
      expect([argv.join(" "), r.code, r.calls.length]).toEqual([argv.join(" "), 1, 0]);
    }
  });

  test("job request outline sends the kind, the ref and the switches, names no PR, and a flag for another kind is a usage error (1) calling nothing", async () => {
    const sent = await run(["request", "outline", "--ref", "v1.2.0", "--attach", "--dups"], () => job({ kind: "outline", pr: 0 }));
    expect(sent.code).toBe(0);
    expect(sent.calls[0]!.body).toEqual({ kind: "outline", taskId: "task_1", cwd: "/work/app", ref: "v1.2.0", attach: true, dups: true });
    expect(sent.out.split("\n")[0]).toBe("job#7");
    expect(sent.out).toContain("全体像");
    // no ref: the app takes the newest local `v*` tag; a bare request names nothing else
    const bare = await run(["request", "outline"], () => job({ kind: "outline", pr: 0 }));
    expect(bare.calls[0]!.body).toEqual({ kind: "outline", taskId: "task_1", cwd: "/work/app" });
    // a PR, a runner, --attach without --ref, or a ref on another kind are usage errors
    for (const argv of [["request", "outline", "12"], ["request", "outline", "--fresh"], ["request", "outline", "--runner", "codex"], ["request", "outline", "--attach"], ["request", "local-ci", "12", "--ref", "v1"], ["request", "review", "12", "--fresh", "--prompt", "p", "--out", "o"], ["request", "local-ci", "12", "--dups"]]) {
      const r = await run(argv, () => job());
      expect([argv.join(" "), r.code, r.calls.length]).toEqual([argv.join(" "), 1, 0]);
    }
    expect(JOB_USAGE).toContain("job request outline [--ref <tag|sha>] [--attach] [--dups] [--resume <job id>] [--cwd <dir>]");
    // `--resume` names the failed job to continue: its id (with or without `job#`), sent as a number; a value that is not an id is a usage error
    const resumed = await run(["request", "outline", "--resume", "job#7"], () => job({ kind: "outline", pr: 0 }));
    expect(resumed.code).toBe(0);
    expect(resumed.calls[0]!.body).toEqual({ kind: "outline", taskId: "task_1", cwd: "/work/app", resume: 7 });
    const withAttach = await run(["request", "outline", "--resume", "12", "--attach", "--dups"], () => job({ kind: "outline", pr: 0 }));
    expect(withAttach.calls[0]!.body).toEqual({ kind: "outline", taskId: "task_1", cwd: "/work/app", resume: 12, attach: true, dups: true });
    const plain = await run(["request", "outline", "--resume", "12"], () => job({ kind: "outline", pr: 0 }));
    expect(plain.calls[0]!.body).toEqual({ kind: "outline", taskId: "task_1", cwd: "/work/app", resume: 12 });
    for (const argv of [["request", "outline", "--resume", "x"], ["request", "outline", "--resume", "0"], ["request", "local-ci", "12", "--resume", "7"]]) {
      const r = await run(argv, () => job());
      expect([argv.join(" "), r.code, r.calls.length]).toEqual([argv.join(" "), 1, 0]);
    }
  });

  test("usage errors are 1 and call nothing; the app's 400 is 1", async () => {
    for (const argv of [["request", "review", "12", "--runner", "codex"], ["request", "review", "12", "--runner", "gemini", "--prompt", "p", "--out", "o"], ["request", "shell", "12"], ["request", "local-ci", "x"], ["wait", "7"]]) {
      const r = await run(argv, () => job());
      expect(r.code, argv.join(" ")).toBe(1);
      expect(r.calls).toEqual([]);
    }
    const refused = await run(["request", "local-ci", "12"], () => Response.json({ error: "cwd is not a checkout of the task's repository" }, { status: 400 }));
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("cwd is not a checkout");
  });

  test("outside the app's Task, or with the app not reached, it cannot tell: 2", async () => {
    expect((await run(["request", "local-ci", "12"], () => job(), {})).code).toBe(2);
    expect((await run(["request", "local-ci", "12"], () => job(), { BACKLOG_URL: ENV.BACKLOG_URL })).code).toBe(2);
    const down = await run(["list"], () => {
      throw new Error("Unable to connect");
    });
    expect(down.code).toBe(2);
    expect(down.err).toContain("届きません");
  });

  test("list prints a line per job, a review's with the model / effort it ran with", async () => {
    const r = await run(["list"], () => Response.json([{ id: 7, kind: "review", taskId: "task_1", pr: 12, runner: "codex", status: "fail", exitCode: 1, as: null, model: "m1", effort: null }, { id: 8, kind: "local-ci", taskId: "task_1", pr: 12, runner: null, status: "pass", exitCode: 0, as: null, model: null, effort: null }]));
    expect(r.code).toBe(0);
    expect(r.calls[0]).toMatchObject({ url: "http://127.0.0.1:4777/api/jobs", method: "GET" });
    expect(r.out).toBe("job#7\treview(codex m1 / -)\tPR #12\tfail(1)\ttask_1\njob#8\tlocal-ci\tPR #12\tpass(0)\ttask_1");
  });
});
