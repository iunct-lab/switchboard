// test-reads: none
// The drive takes the step it could not take when its job ended: after a turn, background work emptying, a restart, and a wake list with an unreadable line.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provenance, Task } from "@switchboard/protocol";
import { StopReport } from "./stops.ts";
import type { DriveChild } from "./server/pr-drive.ts";
import { loadConfig } from "./config.ts";
import { NO_HISTORY, startServer } from "./api-test-harness.ts";
import { TaskManager } from "./tasks/manager.ts";

let root: string;
let task: string;
const savedCache = process.env.XDG_CACHE_HOME;
const SHA = "0123456789abcdef0123456789abcdef01234567";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "review-drive2-"));
  const repo = join(root, "repo");
  task = join(root, "task");
  mkdirSync(repo);
  for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/app.git"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root"], ["worktree", "add", "-q", "--detach", task]]) Bun.spawnSync(["git", ...a], { cwd: repo });
  process.env.XDG_CACHE_HOME = join(root, "cache");
});
afterAll(() => {
  if (savedCache === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = savedCache;
  rmSync(root, { recursive: true, force: true });
});

const claudeTask = (status: string): Task => {
  const at = Date.now();
  return { id: "t-drive", workspaceId: null, title: "t", stage: null, runner: "claude", cwd: task, scope: [task], status, runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at } as unknown as Task;
};
const provenance: Provenance = { v: 1, process: { id: "p4-drive", version: 1 }, processReason: null, bundle: { skills: null, repoSkills: null, claudeMd: null, processes: null }, repo: { head: null }, runner: "claude", model: null, effort: null, permissionMode: null, instructionBytes: null, recordedAt: Date.now() };

const boot = async (home: string, review = "### Findings\n- none") => {
  const jobCommand = (req: { kind: string }) => {
    if (req.kind === "local-ci") return { argv: ["bash", "-c", 'printf "%s" "$0" > "$J/result.json"', JSON.stringify({ head: SHA, base: SHA, ci: { outcome: "pass" } })], tail: "" };
    if (req.kind === "review") return { argv: ["bash", "-c", 'printf "%s\\n" "$0" > "$JOB_OUT"', review], tail: "" };
    return { argv: ["true"], tail: "" };
  };
  const children: string[][] = [];
  const driveChild: DriveChild = async (argv) => {
    children.push(argv);
    if (argv[1] === "review-prep") {
      const out = argv[4]!;
      mkdirSync(join(out, "_review"), { recursive: true });
      for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/app.git"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root"]]) Bun.spawnSync(["git", ...a], { cwd: out });
      writeFileSync(join(out, "_review/prompt.md"), "review this\n");
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  const core = await startServer(loadConfig({ SWITCHBOARD_HOME: join(root, home), SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [], { port: 0, selfdevChecks: false, dryRunRestart: true, jobCommand: jobCommand as never, driveChild });
  const sent: string[] = [];
  // the runner is fake; the turn is recorded as the runner records the prompt it was given (a user message)
  core.tasks.send = (async (id: string, text: string) => {
    sent.push(text);
    core.db.appendEvent(id, { t: "message.delta", role: "user", text });
    return core.db.getTask(id)!;
  }) as typeof core.tasks.send;
  return { core, sent, children };
};
type Core = Awaited<ReturnType<typeof boot>>["core"];
const stopOnPr = (core: Core) => core.tasks.recordStop("t-drive", StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
const start = (core: Core, status = "done") => {
  core.db.insertTask(claudeTask(status));
  core.db.setTaskProvenance("t-drive", provenance);
  stopOnPr(core);
};
const drive = (core: Core) => fetch(`http://127.0.0.1:${core.server.port}/api/drive`, { method: "POST", body: JSON.stringify({ taskId: "t-drive", pr: 12, cwd: task }) });
const kinds = (core: Core) => core.db.listJobs(0).sort((a, b) => a.id - b.id).map((x) => x.kind);
const settle = async (core: Core) => {
  await Bun.sleep(1500);
  for (let i = 0; i < 100 && core.db.listJobs(0).some((x) => x.status === "running"); i++) await Bun.sleep(20);
};
const turnEnd = (core: Core) => {
  const listeners = (core.tasks as unknown as { turnEndListeners: Set<(id: string, t: unknown, turn: unknown) => void> }).turnEndListeners;
  for (const l of listeners) l("t-drive", core.db.getTask("t-drive"), { end: { status: "ok" }, errors: [] });
};
const endedJob = (core: Core, kind: "local-ci", status: "pass" | "fail", outcome: "pass" | "fail") => {
  const j = core.db.insertJob({ taskId: "t-drive", pr: 12, cwd: task, startedAt: Date.now() - 5000, repo: "acme/app", head: null, as: null, kinds: [], kind, runner: null });
  core.db.finishJob(j.id, { status, exitCode: status === "pass" ? 0 : 1, summary: `${status}\nFAIL x`, endedAt: Date.now() - 1000 });
  core.db.setJobResult(j.id, { head: SHA, base: SHA, result: { ci: { outcome } } });
};

describe("the drive takes the step it could not take when the job ended", () => {
  test("background: a turn that ends with a background process left does not hold the step (background work is no turn)", async () => {
    const { core } = await boot("h-bg");
    try {
      start(core, "running");
      await drive(core);
      await settle(core);
      // the turn ends ok with a background process left (events.ts: session.end -> background): the end of that turn takes the step
      core.db.updateTask("t-drive", { status: "background" });
      turnEnd(core);
      await settle(core);
      expect(kinds(core)).toEqual(["local-ci", "review", "gate"]);
    } finally {
      await core.stop();
    }
  }, 30000);

  test("restart-lost: the CI ended before the Task's turn wrote its stop, the daemon stopped while the material was made", async () => {
    const first = await boot("h-lost");
    first.core.db.insertTask(claudeTask("done"));
    first.core.db.setTaskProvenance("t-drive", provenance);
    endedJob(first.core, "local-ci", "pass", "pass"); // a reused pass ends within seconds
    stopOnPr(first.core); // the Task's turn ends after it, as the entry says
    await first.core.stop();
    const second = await boot("h-lost");
    try {
      await settle(second.core);
      expect(kinds(second.core)).toEqual(["local-ci", "review", "gate"]);
    } finally {
      await second.core.stop();
    }
  }, 30000);

  test("restart-resend: a Task already woken, which then stopped on a decision, is not sent the same list at the next start", async () => {
    const first = await boot("h-resend");
    start(first.core);
    await Bun.sleep(20);
    const j = first.core.db.insertJob({ taskId: "t-drive", pr: 12, cwd: task, startedAt: Date.now(), repo: "acme/app", head: null, as: null, kinds: [], kind: "local-ci", runner: null });
    first.core.db.finishJob(j.id, { status: "fail", exitCode: 1, summary: "fail\nFAIL x", endedAt: Date.now() });
    first.core.db.setJobResult(j.id, { head: SHA, base: SHA, result: { ci: { outcome: "fail" } } });
    await Bun.sleep(20);
    // the wake was sent (the runner records it as a user message) and the woken turn asks the person something and ends;
    // the pr#12 record is not written again
    first.core.db.appendEvent("t-drive", { t: "message.delta", role: "user", text: `PR #12: ローカル CI が失敗しました\n\n（進行型 job#${j.id}）` });
    first.core.tasks.recordStop("t-drive", StopReport.parse({ id: "s2", op: "fix", target: "PR #12", reason: "decision", conditions: [] }));
    await first.core.stop();
    // the wake at start is sent inside startServer, before boot() puts its fake on the instance: watch the class
    const atStart: string[] = [];
    const real = TaskManager.prototype.send;
    TaskManager.prototype.send = async function (this: TaskManager, id: string, text: string) {
      atStart.push(text);
      return this.db.getTask(id)!;
    } as typeof real;
    try {
      const second = await boot("h-resend");
      try {
        await settle(second.core);
        expect([...atStart, ...second.sent]).toEqual([]);
      } finally {
        await second.core.stop();
      }
    } finally {
      TaskManager.prototype.send = real;
    }
  }, 30000);

  test("list: a blocking line off the format is not dropped from the wake without a word", async () => {
    const { core, sent } = await boot("h-list", "### Findings\n- [should-fix] `src/a.ts:12` the loop never ends\n- **[blocker]** `src/b.ts:3` deletes the data");
    try {
      start(core);
      await drive(core);
      await settle(core);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatch(/src\/b\.ts|読めなかった/);
    } finally {
      await core.stop();
    }
  }, 30000);
});
