// test-reads: none
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobRequest, Provenance, Task } from "@switchboard/protocol";
import { StopReport } from "./stops.ts";
import { editStoredIssue } from "./backlog-edit.ts";
import type { DriveChild } from "./server/pr-drive.ts";
import { loadConfig } from "./config.ts";
import { NO_HISTORY, startServer } from "./api-test-harness.ts";

// after the drive closed a merged PR, is the close taken again by a later look?
// Real daemon and backlog; fake are the jobs' commands, the runner and the children.

let root: string;
let task: string;
const savedCache = process.env.XDG_CACHE_HOME;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "drive-close-"));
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

const boot = async (home: string) => {
  process.env.XDG_CACHE_HOME = join(root, "cache");
  const jobCommand = (req: JobRequest) => {
    if (req.kind === "local-ci") return { argv: ["bash", "-c", 'printf "%s" "$0" > "$J/result.json"', JSON.stringify({ head: SHA, base: SHA, ci: { outcome: "pass" } })], tail: "" };
    if (req.kind === "review") return { argv: ["bash", "-c", 'printf "%s\\n" "$0" > "$JOB_OUT"', "[codex] review\n### Findings\n- none"], tail: "" };
    return { argv: ["bash", "-c", 'printf "%s" "$0" > "$J/result.json"', JSON.stringify({ head: SHA, verdict: "merge", ask: [], recheck: [], reasons: [], allowLarge: false, reviewSkipped: false, merged: true })], tail: "" };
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
  const core = await startServer(loadConfig({ SWITCHBOARD_HOME: join(root, home), SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [], { port: 0, selfdevChecks: false, dryRunRestart: true, jobCommand: jobCommand as never, driveChild });
  core.tasks.send = (async (id: string, text: string) => {
    core.db.appendEvent(id, { t: "message.delta", role: "user", text });
    return claudeTask("t-drive");
  }) as unknown as typeof core.tasks.send;
  return core;
};
type Core = Awaited<ReturnType<typeof boot>>;

/** PBI 1 (one line waits for the person) with its only Task 2; the drive goes through a merged verdict and closes. */
const closed = async (home: string) => {
  const core = await boot(home);
  const base = `http://127.0.0.1:${core.server.port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const dir = mkdtempSync(join(root, "w-"));
  const ws = (await (await post("/api/workspaces", { path: dir, backlog: "switchboard" })).json()) as { id: string };
  expect((await post("/api/backlog", { workspaceId: ws.id, title: "PBI: x", body: "## 到達点 / 受け入れ条件\n\n- [x] 1. a\n- [ ] 2. （利用者確認: b）\n", labels: ["type:pbi"] })).status).toBe(202);
  expect((await post("/api/backlog", { workspaceId: ws.id, title: "Task: y", labels: ["type:task"], parent: 1 })).status).toBe(202);
  core.db.insertTask({ ...claudeTask("t-drive"), workspaceId: ws.id, stage: { issue: 1, action: "complete" } });
  core.db.setTaskProvenance("t-drive", provenance);
  core.tasks.recordStop("t-drive", StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
  expect((await post("/api/drive", { taskId: "t-drive", pr: 12, cwd: task })).status).toBe(202);
  for (let i = 0; i < 300 && !(core.db.listJobs(0).length >= 3 && core.db.listJobs(0).every((x) => x.status !== "running")); i++) await Bun.sleep(20);
  await Bun.sleep(300);
  const view = async (c: Core, n: number) => (await (await fetch(`http://127.0.0.1:${c.server.port}/api/backlog/${n}?workspaceId=${ws.id}`)).json()) as { issue: { state: string }; comments: Array<{ body: string }>; fields: Record<string, unknown> | null };
  const releases = async (c: Core) => (await view(c, 1)).comments.filter((x) => x.body.includes("pbi-complete:release")).length;
  expect(await releases(core)).toBe(1);
  // the person checks the waiting line and closes the PBI
  editStoredIssue(core.db, core.db.getWorkspaceBacklogSource(ws.id)!, 1, { state: "CLOSED", stateReason: "COMPLETED", fields: { Status: "Done" } });
  const state = async (c: Core) => {
    const pbi = await view(c, 1);
    return { state: pbi.issue.state, status: pbi.fields?.Status, releases: await releases(c), taskComments: (await view(c, 2)).comments.length };
  };
  return { core, state };
};
const AFTER = { state: "CLOSED", status: "Done", releases: 1, taskComments: 1 };

describe("a merged PR is closed once", () => {
  test("a later turn of the Task does not write the close again", async () => {
    const { core, state } = await closed("h-turn");
    try {
      core.db.appendEvent("t-drive", { t: "message.delta", role: "user", text: "どうなった？" });
      const listeners = (core.tasks as unknown as { turnEndListeners: Set<(id: string, t: unknown, turn: unknown) => void> }).turnEndListeners;
      for (const l of listeners) l("t-drive", core.db.getTask("t-drive"), { end: { status: "ok" }, errors: [] });
      await Bun.sleep(500);
      expect(await state(core)).toEqual(AFTER);
    } finally {
      await core.stop();
    }
  }, 60000);

  test("a daemon started again does not write the close again", async () => {
    const first = await closed("h-restart");
    await first.core.stop();
    const second = await boot("h-restart");
    try {
      await Bun.sleep(800);
      expect(await first.state(second)).toEqual(AFTER);
    } finally {
      await second.stop();
    }
  }, 60000);
});
