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

// The hand-back is the daemon's own stop record. A list of things to fix that quotes
// the hand-back words must not hand the Task back. Real daemon; fake are the jobs' commands, `send` and the children.

let root: string;
let task: string;
const savedCache = process.env.XDG_CACHE_HOME;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "drive-quoted-"));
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

describe("a fix list that quotes the hand-back words", () => {
  test("the Task fixes it and the drive still takes its next `ops-kit drive`", async () => {
    process.env.XDG_CACHE_HOME = join(root, "cache");
    const review = "[codex] review\n### Findings\n- [should-fix] `src/a.ts:12` the log line `進行型から外れました。理由:` is never written";
    const jobCommand = (req: JobRequest) => {
      if (req.kind === "local-ci") return { argv: ["bash", "-c", 'printf "%s" "$0" > "$J/result.json"', JSON.stringify({ head: SHA, base: SHA, ci: { outcome: "pass" } })], tail: "" };
      return { argv: ["bash", "-c", 'printf "%s\\n" "$0" > "$JOB_OUT"', review], tail: "" };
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
    const core = await startServer(loadConfig({ SWITCHBOARD_HOME: join(root, "h"), SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [], { port: 0, selfdevChecks: false, dryRunRestart: true, jobCommand: jobCommand as never, driveChild });
    const sent: string[] = [];
    core.tasks.send = (async (id: string, text: string) => {
      sent.push(text);
      core.db.appendEvent(id, { t: "message.delta", role: "user", text });
      return claudeTask("t-drive");
    }) as unknown as typeof core.tasks.send;
    try {
      const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${core.server.port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      core.db.insertTask(claudeTask("t-drive"));
      core.db.setTaskProvenance("t-drive", provenance);
      core.tasks.recordStop("t-drive", StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
      expect((await post("/api/drive", { taskId: "t-drive", pr: 12, cwd: task })).status).toBe(202);
      for (let i = 0; i < 300 && sent.length < 1; i++) await Bun.sleep(20);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("主レビューの指摘です"); // a fix list, not a hand-back
      // the Task fixed it and asks the drive again, as its entry says
      const again = await post("/api/drive", { taskId: "t-drive", pr: 12, cwd: task });
      expect([again.status, await again.text()]).toEqual([202, expect.any(String)]);
    } finally {
      for (let i = 0; i < 100 && core.db.listJobs(0).some((x) => x.status === "running"); i++) await Bun.sleep(20);
      await core.stop();
    }
  }, 60000);
});
