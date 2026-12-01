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

// The real daemon, real send, stop records and asks; fake are the jobs' commands, the runner and the children.

let root: string;
let task: string;
const savedCache = process.env.XDG_CACHE_HOME;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "drive-ask-"));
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

const boot = async (name: string, plan: { ci: "pass" | "fail" }) => {
  process.env.XDG_CACHE_HOME = join(root, "cache");
  const jobCommand = (req: JobRequest) => {
    if (req.kind === "local-ci") {
      if (plan.ci === "fail") return { argv: ["bash", "-c", 'printf "%s" "$0" > "$J/result.json"; echo "FAIL x"; exit 1', JSON.stringify({ head: SHA, base: SHA, ci: { outcome: "fail" } })], tail: "" };
      return { argv: ["bash", "-c", 'printf "%s" "$0" > "$J/result.json"', JSON.stringify({ head: SHA, base: SHA, ci: { outcome: "pass" } })], tail: "" };
    }
    if (req.kind === "review") return { argv: ["bash", "-c", 'printf "%s\\n" "$0" > "$JOB_OUT"', "[codex] review\n### Findings\n- none"], tail: "" };
    return { argv: ["bash", "-c", 'printf "%s" "$0" > "$J/result.json"; exit 1', JSON.stringify({ head: SHA, verdict: "stop", ask: ["security:docs"], recheck: [], reasons: ["[聞く] セキュリティ（security:docs）: docs/x.md"], allowLarge: false, reviewSkipped: false, merged: false })], tail: "" };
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
  const sends: string[] = [];
  const adapter = fakeAdapter([{ t: "session.end", status: "ok", summary: "ok" }], { sends, modes: ["auto"], defaultMode: "auto" });
  // like the real adapters, a started session echoes its prompt as the user message
  const start = adapter.start.bind(adapter);
  adapter.start = (o, emit) => {
    const s = start(o, emit);
    emit({ t: "message.delta", role: "user", text: o.prompt });
    return s;
  };
  const core = await startServer(loadConfig({ SWITCHBOARD_HOME: join(root, name), SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter], { port: 0, selfdevChecks: false, dryRunRestart: true, jobCommand: jobCommand as never, driveChild });
  const base = `http://127.0.0.1:${core.server.port}`;
  const post = (path: string, body: unknown) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const dir = mkdtempSync(join(root, "w-"));
  const ws = (await (await post("/api/workspaces", { path: dir, backlog: "switchboard" })).json()) as { id: string };
  expect((await post("/api/backlog", { workspaceId: ws.id, title: "PBI: x", body: "## 到達点 / 受け入れ条件\n\n- [ ] 1. x\n", labels: ["type:pbi"] })).status).toBe(202);
  expect((await post("/api/backlog", { workspaceId: ws.id, title: "Task: y", labels: ["type:task"], parent: 1 })).status).toBe(202);
  core.db.insertTask({ ...claudeTask("t-drive"), workspaceId: ws.id, stage: { issue: 1, action: "complete" } });
  core.db.setTaskProvenance("t-drive", provenance);
  /** The Task's stop of p4-drive step 3. */
  const waitStop = (id: string) => core.tasks.recordStop("t-drive", StopReport.parse({ id, op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
  const idle = async (count: number) => {
    for (let i = 0; i < 300 && !(core.db.listJobs(0).length >= count && core.db.listJobs(0).every((x) => x.status !== "running")); i++) await Bun.sleep(20);
    await Bun.sleep(500);
  };
  const drive = async () => expect((await post("/api/drive", { taskId: "t-drive", pr: 12, cwd: task })).status).toBe(202);
  const kinds = () => core.db.listJobs(0).sort((a, b) => a.id - b.id).map((x) => x.kind).join();
  type A = { id: string; needs: string; state: string; grant: string | null; answers: string[]; blockers: Array<{ detail: string }> };
  const mergeAsks = async () => ((await (await fetch(`${base}/api/asks`)).json()) as { asks: A[] }).asks.filter((a) => a.grant === "PR #12 をマージしてよい");
  return { core, post, sends, waitStop, idle, drive, mergeAsks };
};

describe("the merge question after a fix round and after an earlier answer", () => {
  test("after a fix round that reported its wait under another id, the ask still takes the grant", async () => {
    const plan: { ci: "pass" | "fail" } = { ci: "fail" };
    const w = await boot("h-two-waits", plan);
    try {
      w.waitStop("drive-1");
      await w.drive();
      await w.idle(1);
      // the drive woke the Task with the failure to fix, as a real turn
      expect(w.core.db.hasMessageWith("t-drive", "PR #12: ローカル CI が失敗しました")).toBe(true);
      // the Task fixed, stopped again (another short name for the stop) and asked the drive again
      plan.ci = "pass";
      w.waitStop("drive-2");
      await w.drive();
      await w.idle(4);
      const asks = await w.mergeAsks();
      expect(asks.map((a) => a.answers.includes("grant"))).toEqual([true]);
    } finally {
      await w.core.stop();
    }
  }, 60000);

  test("a second ask verdict, after the person answered the first in words, is open again", async () => {
    const w = await boot("h-ask-again", { ci: "pass" });
    try {
      w.waitStop("drive-1");
      await w.drive();
      await w.idle(3);
      const [first] = await w.mergeAsks();
      expect([first!.needs, first!.state]).toEqual(["person", "open"]);
      // as the screen sends it: the grant the question showed when the person wrote the answer
      const r = await w.post("/api/asks/answer", { id: first!.id, seenGrant: first!.grant ?? null, answer: { kind: "text", text: "まだ許可しません。docs を直してください" } });
      expect(r.status).toBe(200);
      await Bun.sleep(500);
      // the Task fixed, asked the drive again and stopped again; the verdict asks for the same PR
      w.waitStop("drive-1");
      await w.drive();
      await w.idle(6);
      const asks = await w.mergeAsks();
      // the new verdict is its own open question with the grant; the one the person answered stays answered
      expect(asks.filter((a) => a.state !== "answered").map((a) => [a.needs, a.state, a.answers.includes("grant")])).toEqual([["person", "open", true]]);
      expect(asks.filter((a) => a.state === "answered")).toHaveLength(1);
    } finally {
      await w.core.stop();
    }
  }, 60000);
});
