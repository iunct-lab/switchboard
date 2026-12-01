// test-reads: none
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobRequest, Provenance, Task } from "@switchboard/protocol";
import { StopReport } from "./stops.ts";
import type { DriveChild } from "./server/pr-drive.ts";
import { loadConfig } from "./config.ts";
import { fakeAdapter, NO_HISTORY, startServer } from "./api-test-harness.ts";

// the hand-back turn waits in the run-slot queue behind a person's reply.
// Real daemon, real send / queue / drain; fake are the jobs' commands, the runner and the children.

let root: string;
let task: string;
const savedCache = process.env.XDG_CACHE_HOME;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "drive-queued-"));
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
  return { id, workspaceId: null, title: "t", stage: null, runner: "claude", cwd: task, scope: [task], status: "done", runnerSessionId: "sess-1", executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at } as unknown as Task;
};
const provenance: Provenance = { v: 1, process: { id: "p4-drive", version: 1 }, processReason: null, bundle: { skills: null, repoSkills: null, claudeMd: null, processes: null }, repo: { head: null }, runner: "claude", model: null, effort: null, permissionMode: null, instructionBytes: null, recordedAt: Date.now() };

describe("a hand-back that waited in the queue", () => {
  test("the drive leaves the Task to the current process also when the hand-back was queued behind a reply", async () => {
    process.env.XDG_CACHE_HOME = join(root, "cache");
    const jobCommand = (req: JobRequest) => {
      if (req.kind === "local-ci") return { argv: ["bash", "-c", 'printf "%s" "$0" > "$J/result.json"', JSON.stringify({ head: SHA, base: SHA, ci: { outcome: "pass" } })], tail: "" };
      if (req.kind === "review") return { argv: ["bash", "-c", 'printf "%s\\n" "$0" > "$JOB_OUT"', "[codex] review\n### Findings\n- none"], tail: "" };
      // the verdict waits a moment so that the person's reply is queued before it ends
      return { argv: ["bash", "-c", 'sleep 1; printf "%s" "$0" > "$J/result.json"; exit 1', JSON.stringify({ head: SHA, verdict: "stop", ask: [], recheck: ["security:docs"], reasons: ["[再チェック security:docs] docs/x.md"], allowLarge: false, reviewSkipped: false, merged: false })], tail: "" };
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
    const adapter = fakeAdapter([{ t: "session.end", status: "ok", summary: "ok" }], { sends: [], modes: ["auto"], defaultMode: "auto" });
    const start = adapter.start.bind(adapter);
    adapter.start = (o, emit) => {
      const s = start(o, emit);
      emit({ t: "message.delta", role: "user", text: o.prompt });
      return s;
    };
    const core = await startServer(loadConfig({ SWITCHBOARD_HOME: join(root, "h"), SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, jobCommand: jobCommand as never, driveChild });
    try {
      const post = (path: string, body: unknown) => fetch(`http://127.0.0.1:${core.server.port}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      core.db.insertTask(claudeTask("t-drive"));
      core.db.setTaskProvenance("t-drive", provenance);
      core.tasks.recordStop("t-drive", StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
      const idle = async (count: number) => {
        for (let i = 0; i < 300 && !(core.db.listJobs(0).length >= count && core.db.listJobs(0).every((x) => x.status !== "running")); i++) await Bun.sleep(20);
        await Bun.sleep(500);
      };
      const kinds = () => core.db.listJobs(0).sort((a, b) => a.id - b.id).map((x) => x.kind);
      expect((await post("/api/drive", { taskId: "t-drive", pr: 12, cwd: task })).status).toBe(202);
      for (let i = 0; i < 300 && !kinds().includes("gate"); i++) await Bun.sleep(10);
      // a reply is already waiting for a run slot when the verdict ends
      core.db.queueReply("t-drive", "状況は？", Date.now(), [], { resume: false });
      await idle(3);
      expect(core.db.getTask("t-drive")!.queuedAt).not.toBeNull();
      core.tasks.drain();
      await Bun.sleep(500);
      const delivered = core.db.listEvents("t-drive").flatMap((e) => (e.ev.t === "message.delta" && e.ev.role === "user" ? [e.ev.text] : []));
      expect(delivered.join("\n")).toContain("理由:");
      // the Task, now in the current process, asks its own local CI while its first wait on the PR is still open
      expect((await post("/api/jobs", { kind: "local-ci", taskId: "t-drive", pr: 12, cwd: task })).status).toBe(202);
      await idle(6);
      expect(kinds()).toEqual(["local-ci", "review", "gate", "local-ci"]);
    } finally {
      await core.stop();
    }
  }, 60000);
});
