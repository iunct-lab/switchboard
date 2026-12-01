// test-reads: none
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobRequest, Provenance, Task } from "@switchboard/protocol";
import { StopReport } from "./stops.ts";
import type { DriveChild } from "./server/pr-drive.ts";
import { loadConfig } from "./config.ts";
import { NO_HISTORY, startServer } from "./api-test-harness.ts";

// the real daemon (onFinish -> advanceDrive -> recordStop); fake are the jobs' commands, the runner and the children.

let root: string;
let task: string;
const savedCache = process.env.XDG_CACHE_HOME;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "drive-review-"));
  const repo = join(root, "repo");
  task = join(root, "task");
  mkdirSync(repo);
  const sh = (cwd: string, ...argv: string[]) => {
    const r = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${r.stderr}`);
  };
  sh(repo, "git", "init", "-q");
  sh(repo, "git", "remote", "add", "origin", "https://github.com/acme/app.git");
  sh(repo, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root");
  sh(repo, "git", "worktree", "add", "-q", "--detach", task);
});
afterAll(() => {
  if (savedCache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = savedCache;
  rmSync(root, { recursive: true, force: true });
});

const SHA = "0123456789abcdef0123456789abcdef01234567";
const claudeTask = (id: string): Task => {
  const at = Date.now();
  return { id, workspaceId: null, title: "t", stage: null, runner: "claude", cwd: task, scope: [task], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at } as unknown as Task;
};
const provenance: Provenance = { v: 1, process: { id: "p4-drive", version: 1 }, processReason: null, bundle: { skills: null, repoSkills: null, claudeMd: null, processes: null }, repo: { head: null }, runner: "claude", model: null, effort: null, permissionMode: null, instructionBytes: null, recordedAt: Date.now() };

const run = async (name: string, gate: object) => {
  process.env.XDG_CACHE_HOME = join(root, "cache");
  const jobCommand = (req: JobRequest) => {
    if (req.kind === "local-ci") return { argv: ["bash", "-c", 'printf "%s" "$0" > "$J/result.json"', JSON.stringify({ head: SHA, base: SHA, ci: { outcome: "pass" } })], tail: "" };
    if (req.kind === "review") return { argv: ["bash", "-c", 'printf "%s\\n" "$0" > "$JOB_OUT"', "[codex] review\n### Findings\n- none"], tail: "" };
    // `--scope` prints material and judges nothing: the real script exits 0 and writes no result.json
    if (req.kind === "gate" && req.scope) return { argv: ["true"], tail: "" };
    if (req.kind === "gate") return { argv: ["bash", "-c", 'printf "%s" "$0" > "$J/result.json"; exit 1', JSON.stringify({ head: SHA, verdict: "stop", ask: [], recheck: [], reasons: [], allowLarge: false, reviewSkipped: false, merged: false, ...gate })], tail: "" };
    return { argv: ["true"], tail: "" };
  };
  const driveChild: DriveChild = async (argv) => {
    if (argv[1] === "review-prep") {
      const out = argv[4]!;
      mkdirSync(join(out, "_review"), { recursive: true });
      for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/app.git"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root"]]) Bun.spawnSync(["git", ...a], { cwd: out });
      writeFileSync(join(out, "_review/prompt.md"), "review this\n");
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const core = await startServer(loadConfig({ SWITCHBOARD_HOME: join(root, name), SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [], { port: 0, selfdevChecks: false, dryRunRestart: true, jobCommand: jobCommand as never, driveChild });
  const sent: string[] = [];
  // the runner is fake; the turn is recorded as the runner records the prompt it was given (a user message)
  core.tasks.send = (async (id: string, text: string) => {
    sent.push(text);
    core.db.appendEvent(id, { t: "message.delta", role: "user", text });
    return claudeTask("t-drive");
  }) as unknown as typeof core.tasks.send;
  const base = `http://127.0.0.1:${core.server.port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const dir = mkdtempSync(join(root, "w-"));
  const ws = (await (await post("/api/workspaces", { path: dir, backlog: "switchboard" })).json()) as { id: string };
  expect((await post("/api/backlog", { workspaceId: ws.id, title: "PBI: x", body: "## 到達点 / 受け入れ条件\n\n- [ ] 1. x\n", labels: ["type:pbi"] })).status).toBe(202);
  expect((await post("/api/backlog", { workspaceId: ws.id, title: "Task: y", labels: ["type:task"], parent: 1 })).status).toBe(202);
  core.db.insertTask({ ...claudeTask("t-drive"), workspaceId: ws.id, stage: { issue: 1, action: "complete" } });
  core.db.setTaskProvenance("t-drive", provenance);
  core.tasks.recordStop("t-drive", StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
  const idle = async (count: number) => {
    for (let i = 0; i < 300 && !(core.db.listJobs(0).length >= count && core.db.listJobs(0).every((x) => x.status !== "running")); i++) await Bun.sleep(20);
    await Bun.sleep(300);
  };
  expect((await post("/api/drive", { taskId: "t-drive", pr: 12, cwd: task })).status).toBe(202);
  await idle(3);
  return { core, base, post, sent, idle };
};

describe("the drive after the merge verdict", () => {
  test("an ask verdict puts a question to the person that takes the grant", async () => {
    const w = await run("h-ask", { ask: ["security:docs"], reasons: ["[聞く] セキュリティ（security:docs）: docs/x.md"] });
    try {
      const { asks } = (await (await fetch(`${w.base}/api/asks`)).json()) as { asks: Array<{ kind: string; needs: string; state: string; grant: string | null; answers?: string[]; next: string | null }> };
      const mine = asks.filter((a) => a.grant === "PR #12 をマージしてよい");
      expect(w.core.db.getTask("t-drive")!.outcome).toBe("needs_action");
      expect(mine.map((a) => [a.needs, a.state])).toEqual([["person", "open"]]);
      // the grant is one of the answers the person can pick (an open wait on the PR would empty them)
      expect(mine[0]!.answers ?? []).toContain("grant");
    } finally {
      await w.core.stop();
    }
  }, 60000);

  test("every ask reason is in what the person is shown, also after a long first one", async () => {
    const paths = Array.from({ length: 12 }, (_, i) => `scripts/merge-gate-part-${i}.ts`).join(", ");
    const w = await run("h-long", { ask: ["security:gates", "security:lockfile"], reasons: [`[聞く] セキュリティ（security:gates）: ${paths}`, "[聞く] セキュリティ（security:lockfile）: bun.lock"] });
    try {
      const stop = w.core.db.listStopRecords(["t-drive"]).find((r) => r.reason === "decision")!;
      expect(stop.evidence).toContain("security:lockfile");
    } finally {
      await w.core.stop();
    }
  }, 60000);

  test("a local CI the Task asks after it was handed back does not make the daemon drive it again", async () => {
    const w = await run("h-ci-after", { recheck: ["security:docs"], reasons: ["[再チェック security:docs] docs/x.md"] });
    try {
      expect(w.sent).toHaveLength(1);
      expect((await w.post("/api/jobs", { kind: "local-ci", taskId: "t-drive", pr: 12, cwd: task })).status).toBe(202);
      await w.idle(6);
      const kinds = w.core.db.listJobs(0).sort((a, b) => a.id - b.id).map((x) => x.kind);
      expect(kinds).toEqual(["local-ci", "review", "gate", "local-ci"]);
    } finally {
      await w.core.stop();
    }
  }, 60000);

  test("a Task handed back to the current process is not woken again by its own --scope material job", async () => {
    const w = await run("h-scope", { recheck: ["security:docs"], reasons: ["[再チェック security:docs] docs/x.md"] });
    try {
      expect(w.sent).toHaveLength(1);
      expect((await w.post("/api/jobs", { kind: "gate", taskId: "t-drive", pr: 12, cwd: task, scope: true })).status).toBe(202);
      await w.idle(4);
      expect(w.sent).toHaveLength(1);
    } finally {
      await w.core.stop();
    }
  }, 60000);
});
