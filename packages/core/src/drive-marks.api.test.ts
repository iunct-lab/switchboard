// test-reads: none
// The drive reads its own marks: a wake refused while a person's turn ran, a wake queued for a run slot, and a step cut by a restart in a turn.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Provenance, Task } from "@switchboard/protocol";
import { REPLY_QUEUED } from "@switchboard/protocol";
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
  root = mkdtempSync(join(tmpdir(), "review-drive3-"));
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

type Send = (id: string, text: string, n: number, db: Awaited<ReturnType<typeof startServer>>["db"]) => void;
const record: Send = (id, text, _n, db) => void db.appendEvent(id, { t: "message.delta", role: "user", text });

const boot = async (home: string, o: { review?: string; send?: Send } = {}) => {
  const review = o.review ?? "### Findings\n- none";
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
  let calls = 0;
  core.tasks.send = (async (id: string, text: string) => {
    (o.send ?? record)(id, text, ++calls, core.db);
    sent.push(text);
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

describe("the drive reads its own marks: a refused, a queued and a restarted step", () => {
  test("restart-in-turn: the CI ended while the Task was still in its turn and the daemon stopped; the next start takes the step", async () => {
    const first = await boot("h-turn");
    start(first.core, "running");
    const j = first.core.db.insertJob({ taskId: "t-drive", pr: 12, cwd: task, startedAt: Date.now() - 5000, repo: "acme/app", head: null, as: null, kinds: [], kind: "local-ci", runner: null });
    first.core.db.finishJob(j.id, { status: "pass", exitCode: 0, summary: "pass", endedAt: Date.now() - 1000 });
    await first.core.stop();
    const second = await boot("h-turn");
    try {
      await settle(second.core);
      expect(kinds(second.core)).toEqual(["local-ci", "review", "gate"]);
    } finally {
      await second.core.stop();
    }
  }, 30000);

  test("person-first: a wake refused because a person's turn started after the job ended is delivered when that turn ends", async () => {
    const { core, sent } = await boot("h-person", {
      review: "### Findings\n- [should-fix] `src/a.ts:12` the loop never ends",
      send: (id, text, n, db) => {
        if (n === 1) {
          // the person's reply came while post-review ran: its turn is running, so the daemon's send is refused (preflight)
          db.appendEvent(id, { t: "message.delta", role: "user", text: "状況は？" });
          db.updateTask(id, { status: "running" });
          throw new Error("the task is running");
        }
        db.appendEvent(id, { t: "message.delta", role: "user", text });
      },
    });
    try {
      start(core);
      await drive(core);
      await settle(core);
      core.db.updateTask("t-drive", { status: "done" });
      turnEnd(core);
      await settle(core);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("src/a.ts:12");
    } finally {
      await core.stop();
    }
  }, 30000);

  test("queued-wake: a wake that waits in the run-slot queue is not posted and sent again at the next start", async () => {
    const review = "### Findings\n- [should-fix] `src/a.ts:12` the loop never ends";
    const first = await boot("h-queued", {
      review,
      // no free slot: send() queues the reply (TaskSending.queueReply) and records only the status line, no user message
      send: (id, text, _n, db) => {
        db.queueReply(id, text, Date.now(), [], { resume: true });
        db.appendEvent(id, { t: "status", text: `${REPLY_QUEUED}: ${text}` });
      },
    });
    start(first.core);
    await drive(first.core);
    await settle(first.core);
    expect(first.sent).toHaveLength(1);
    await first.core.stop();
    const atStart: string[] = [];
    const real = TaskManager.prototype.send;
    TaskManager.prototype.send = async function (this: TaskManager, id: string, text: string) {
      atStart.push(text);
      return this.db.getTask(id)!;
    } as typeof real;
    try {
      const second = await boot("h-queued", { review });
      try {
        await settle(second.core);
        expect({ posted: second.children.filter((a) => a[2] === "post-review").length, sends: atStart.length + second.sent.length }).toEqual({ posted: 0, sends: 0 });
      } finally {
        await second.core.stop();
      }
    } finally {
      TaskManager.prototype.send = real;
    }
  }, 30000);
});
