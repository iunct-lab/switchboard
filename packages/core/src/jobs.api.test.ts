// test-reads: none
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job, Task } from "@switchboard/protocol";
import { defaultConfig } from "../../../ops-kit/src/config.ts";
import { loadConfig } from "./config.ts";
import { NO_HISTORY, j, startServer } from "./api-test-harness.ts";

// The recheck of a review job through the daemon's own route: the settings PATCH decides which runner the app picks for
// `as: "recheck"` with no runner named. Only the job's command is fake (it runs `true`).

let root: string;
let repo: string;
let task: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "switchboard-jobs-api-"));
  repo = join(root, "repo");
  task = join(root, "task");
  mkdirSync(repo);
  const sh = (...argv: string[]) => {
    const r = Bun.spawnSync(argv, { cwd: repo, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${r.stderr}`);
  };
  sh("git", "init", "-q");
  sh("git", "remote", "add", "origin", "https://github.com/acme/app.git");
  sh("git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root");
  // the Task works in its own worktree; `repo` is the review's separate checkout
  sh("git", "worktree", "add", "-q", "--detach", task);
  writeFileSync(join(repo, "prompt.md"), "review");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const claudeTask = (id: string): Task => {
  const at = Date.now();
  return { id, workspaceId: null, title: "t", stage: null, runner: "claude", cwd: task, scope: [task], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at } as unknown as Task;
};

describe("/api/jobs recheck", () => {
  test("recheck follows the review setting when unset; a saved recheck setting wins", async () => {
    const home = join(root, "home");
    const core = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [], { port: 0, selfdevChecks: false, dryRunRestart: true, jobCommand: () => ({ argv: ["true"], tail: "" }) });
    try {
      core.db.insertTask(claudeTask("t-claude"));
      // a recheck follows a review of the PR that has ended
      const first = core.db.insertJob({ kind: "review", taskId: "t-claude", pr: 5, runner: "codex", cwd: repo, startedAt: Date.now(), repo: "", head: null, as: null, kinds: [] });
      core.db.finishJob(first.id, { status: "pass", exitCode: 0, summary: "", endedAt: Date.now() });
      const base = `http://127.0.0.1:${core.server.port}`;
      const patch = async (body: unknown) => expect((await fetch(`${base}/api/settings`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status).toBe(200);
      const recheck = async () => {
        const r = await fetch(`${base}/api/jobs`, { method: "POST", body: JSON.stringify({ kind: "review", taskId: "t-claude", pr: 5, as: "recheck", cwd: repo, promptFile: "prompt.md", outFile: "out.md" }) });
        expect(r.status).toBe(202);
        const job = (await j(r)) as Job;
        for (let i = 0; i < 100 && core.db.getJob(job.id)!.status === "running"; i++) await Bun.sleep(20);
        return job.runner;
      };
      // nothing saved: the review setting is other (the main reviewer is codex), so the recheck is not the main reviewer's: claude
      expect(await recheck()).toBe("claude");
      // review setting same only: the main reviewer is claude, and the recheck follows it — the runner that implemented, not codex
      await patch({ reviewRunner: "same" });
      expect(await recheck()).toBe("claude");
      // a saved recheck setting wins over the review setting: other than the main reviewer (claude) is codex
      await patch({ recheckRunner: "other" });
      expect(await recheck()).toBe("codex");
    } finally {
      await core.stop();
    }
  }, 20000);
  test("a main review asked twice on the same head with no commit between is accepted both times and recorded with that head", async () => {
    const home = join(root, "home-same-head");
    const core = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [], { port: 0, selfdevChecks: false, dryRunRestart: true, jobCommand: () => ({ argv: ["true"], tail: "" }) });
    try {
      core.db.insertTask(claudeTask("t-same"));
      const base = `http://127.0.0.1:${core.server.port}`;
      const ask = async () => {
        const r = await fetch(`${base}/api/jobs`, { method: "POST", body: JSON.stringify({ kind: "review", taskId: "t-same", pr: 7, cwd: repo, promptFile: "prompt.md", outFile: "out.md" }) });
        expect(r.status).toBe(202);
        const job = (await j(r)) as Job;
        for (let i = 0; i < 100 && core.db.getJob(job.id)!.status === "running"; i++) await Bun.sleep(20);
        return core.db.getJob(job.id)!;
      };
      const first = await ask();
      const second = await ask();
      expect(second.id).not.toBe(first.id);
      expect(first.head).toBeTruthy();
      expect(second.head).toBe(first.head);
      expect(core.db.getJob(first.id)!.head).toBe(second.head);
    } finally {
      await core.stop();
    }
  }, 20000);
});

// A confirm (`as: "confirm"`) through the daemon's route: its pr is the PBI's number, its output's `### Lines` is kept as the job's result.
describe("/api/jobs confirm", () => {
  test("a confirm is the main reviewer's unless the runner is named, its lines are kept as the result, and no review result is recorded", async () => {
    const home = join(root, "home-confirm");
    const out = join(root, "confirm-out.md");
    writeFileSync(out, ["[codex] confirm", "", "### Lines", "- 1: confirmed — `a.test.ts` の 3 pass", "- 2: unmet — 文が無い", "- 3: cannot — [画面] 撮れない", ""].join("\n"));
    const core = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [], { port: 0, selfdevChecks: false, dryRunRestart: true, jobCommand: () => ({ argv: ["sh", "-c", `cat '${out}' > "$JOB_OUT"`], tail: "" }) });
    try {
      core.db.insertTask(claudeTask("t-confirm"));
      const base = `http://127.0.0.1:${core.server.port}`;
      const ask = async (extra: Record<string, unknown> = {}) => {
        const r = await fetch(`${base}/api/jobs`, { method: "POST", body: JSON.stringify({ kind: "review", taskId: "t-confirm", pr: 7761, cwd: repo, promptFile: "prompt.md", outFile: "out-confirm.md", as: "confirm", ...extra }) });
        expect(r.status).toBe(202);
        const job = (await j(r)) as Job;
        for (let i = 0; i < 100 && core.db.getJob(job.id)!.status === "running"; i++) await Bun.sleep(20);
        return core.db.getJob(job.id)!;
      };
      // no runner named: the main reviewer (codex for a claude Task under the default setting)
      const plain = await ask();
      expect(plain).toMatchObject({ as: "confirm", pr: 7761, runner: "codex", status: "pass" });
      expect(plain.result?.confirm).toEqual({ lines: [{ n: 1, verdict: "confirmed", where: "`a.test.ts` の 3 pass" }, { n: 2, verdict: "unmet", where: "文が無い" }, { n: 3, verdict: "cannot", where: "[画面] 撮れない" }] });
      // the output's lines are not a review: no findings, no `review` result
      expect(plain.result?.review).toBeUndefined();
      expect(readFileSync(join(repo, "out-confirm.md"), "utf8")).toContain("### Lines");
      // another runner is accepted by name, as attack is: a confirm is not a stand-in that needs a reason on record
      const named = await ask({ runner: "claude" });
      expect(named).toMatchObject({ as: "confirm", runner: "claude", status: "pass" });
      expect(named.result?.confirm?.lines).toHaveLength(3);
      // both are kept under the PBI's number
      expect(core.db.jobsOf("acme/app", [7761]).length).toBe(2);
    } finally {
      await core.stop();
    }
  }, 20000);
});

// The test-changed job through the daemon's route with no fake command: the checkout's own settings name the command, and the
// real `jobCommand` runs it in that checkout. The fake `ran.txt` and `pass.flag` files are the command's only effect.
describe("/api/jobs test-changed", () => {
  let tcRoot: string;
  let meta: string;
  let lib: string;
  let none: string;
  let broken: string;
  let up: string;
  const CHANGED = "echo ran > ran.txt; test -e pass.flag";
  const checkout = (name: string, origin: string, settings: string | null) => {
    const dir = join(tcRoot, name);
    mkdirSync(dir);
    const sh = (...argv: string[]) => {
      const r = Bun.spawnSync(argv, { cwd: dir, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${r.stderr}`);
    };
    sh("git", "init", "-q");
    sh("git", "remote", "add", "origin", origin);
    if (settings !== null) writeFileSync(join(dir, "ops.config.json"), settings);
    return dir;
  };
  const withChanged = (changedTests: string) => JSON.stringify({ ...defaultConfig(), changedTests });
  beforeAll(() => {
    tcRoot = mkdtempSync(join(tmpdir(), "switchboard-test-changed-"));
    meta = checkout("meta", "https://github.com/acme/app.git", withChanged("echo meta > meta-ran.txt"));
    lib = checkout("lib", "https://github.com/acme/lib.git", withChanged(CHANGED));
    none = checkout("none", "https://github.com/acme/none.git", JSON.stringify(defaultConfig()));
    broken = checkout("broken", "https://github.com/acme/broken.git", "{ not json");
    up = checkout("up", "https://github.com/else/up.git", withChanged(CHANGED));
  });
  afterAll(() => rmSync(tcRoot, { recursive: true, force: true }));

  const boot = async (home: string) => {
    const core = await startServer(loadConfig({ SWITCHBOARD_HOME: join(tcRoot, home), SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [], { port: 0, selfdevChecks: false, dryRunRestart: true });
    core.db.upsertWorkspace({ name: "app", path: meta, kind: "meta" });
    core.db.upsertWorkspace({ name: "lib", path: lib, kind: "repo" });
    core.db.upsertWorkspace({ name: "none", path: none, kind: "repo" });
    core.db.upsertWorkspace({ name: "broken", path: broken, kind: "repo" });
    core.db.upsertWorkspace({ name: "up", path: up, kind: "repo", upstream: "https://github.com/else/up.git" });
    for (const dir of [lib, none, broken, up]) core.db.insertTask({ ...claudeTask(`t-${dir.split("/").pop()}`), cwd: dir, scope: [dir] });
    return { core, base: `http://127.0.0.1:${core.server.port}` };
  };
  const count = (core: { db: { listJobs(n: number): unknown[] } }) => core.db.listJobs(Number.MAX_SAFE_INTEGER).length;
  const ask = (base: string, body: Record<string, unknown>) => fetch(`${base}/api/jobs`, { method: "POST", body: JSON.stringify(body) });

  test("the checkout's changedTests runs in that checkout and records pass or fail; another repository's checkout is run the same way", async () => {
    const { core, base } = await boot("home-pass");
    try {
      const run = async (pass: boolean, cwd = lib) => {
        if (pass) writeFileSync(join(lib, "pass.flag"), "");
        else rmSync(join(lib, "pass.flag"), { force: true });
        const r = await ask(base, { kind: "test-changed", taskId: "t-lib", cwd });
        expect(r.status).toBe(202);
        const job = (await j(r)) as Job;
        expect(job).toMatchObject({ kind: "test-changed", pr: 0, head: null });
        for (let i = 0; i < 300 && core.db.getJob(job.id)!.status === "running"; i++) await Bun.sleep(20);
        return core.db.getJob(job.id)!;
      };
      expect((await run(true)).status).toBe("pass");
      expect(existsSync(join(lib, "ran.txt"))).toBe(true);
      expect((await run(false)).status).toBe("fail");
      // asked from a folder below the root, the checkout's settings are read and its command runs at the root
      const below = join(lib, "packages");
      mkdirSync(below);
      rmSync(join(lib, "ran.txt"));
      expect((await run(true, below)).status).toBe("pass");
      expect([existsSync(join(lib, "ran.txt")), existsSync(join(below, "ran.txt"))]).toEqual([true, false]);
      // the meta checkout's own settings are not read for another repository's checkout
      expect(existsSync(join(meta, "meta-ran.txt"))).toBe(false);
    } finally {
      await core.stop();
    }
  }, 20000);

  test("the request's own words are not the command: an extra key is refused with no job row, and nothing runs", async () => {
    const { core, base } = await boot("home-strict");
    try {
      const before = count(core);
      const r = await ask(base, { kind: "test-changed", taskId: "t-lib", cwd: lib, command: "echo hacked > hacked.txt" });
      expect(r.status).toBe(400);
      expect(count(core)).toBe(before);
      expect(existsSync(join(lib, "hacked.txt"))).toBe(false);
    } finally {
      await core.stop();
    }
  }, 20000);

  test("a checkout whose settings name no changedTests, or whose settings cannot be read, is refused with 400 and no job row", async () => {
    const { core, base } = await boot("home-none");
    try {
      const before = count(core);
      const noKey = await ask(base, { kind: "test-changed", taskId: "t-none", cwd: none });
      expect(noKey.status).toBe(400);
      expect(await noKey.text()).toContain("changedTests");
      const badFile = await ask(base, { kind: "test-changed", taskId: "t-broken", cwd: broken });
      expect(badFile.status).toBe(400);
      expect(count(core)).toBe(before);
    } finally {
      await core.stop();
    }
  }, 20000);

  test("someone else's repository (a workspace with an upstream) is refused with 409 and no job row", async () => {
    const { core, base } = await boot("home-up");
    try {
      const before = count(core);
      const r = await ask(base, { kind: "test-changed", taskId: "t-up", cwd: up });
      expect(r.status).toBe(409);
      expect(count(core)).toBe(before);
      expect(existsSync(join(up, "ran.txt"))).toBe(false);
    } finally {
      await core.stop();
    }
  }, 20000);
});
