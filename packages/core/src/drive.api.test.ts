// test-reads: none
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choicePatch, type JobRequest, type Provenance, type RunnerAdapter, type Task } from "@switchboard/protocol";
import { StopReport } from "./stops.ts";
import type { DriveChild } from "./server/pr-drive.ts";
import { loadConfig } from "./config.ts";
import { DAEMON_MERGE_GATE, jobCommand } from "./jobs.ts";
import { NO_HISTORY, holdingClaude, j, startServer } from "./api-test-harness.ts";

// `POST /api/drive` through the daemon's own route: only a Task started under `p4-drive` is taken, and the job it asks for
// is the local CI (or the merge verdict, for `from: "gate"`) in that Task's name. Only the job's command is fake (it runs `true`).

let root: string;
let repo: string;
let task: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "switchboard-drive-api-"));
  repo = join(root, "repo");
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
afterAll(() => rmSync(root, { recursive: true, force: true }));

const claudeTask = (id: string): Task => {
  const at = Date.now();
  return { id, workspaceId: null, title: "t", stage: null, runner: "claude", cwd: task, scope: [task], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: at, createdAt: at, updatedAt: at } as unknown as Task;
};
const settled = async (core: { db: { listJobs(s: number): Array<{ status: string }> } }) => {
  for (let i = 0; i < 100 && core.db.listJobs(0).some((x) => x.status === "running"); i++) await Bun.sleep(20);
};
const provenance = (process: string | null): Provenance => ({ v: 1, process: process ? { id: process, version: 1 } : null, processReason: null, bundle: { skills: null, repoSkills: null, claudeMd: null, processes: null }, repo: { head: null }, runner: "claude", model: null, effort: null, permissionMode: null, instructionBytes: null, recordedAt: Date.now() });

describe("/api/drive", () => {
  test("a Task started under p4-drive gets a local-ci job in its name; a p0-pipeline Task is refused with 409 and no job", async () => {
    const core = await startServer(loadConfig({ SWITCHBOARD_HOME: join(root, "home"), SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [], { port: 0, selfdevChecks: false, dryRunRestart: true, jobCommand: () => ({ argv: ["true"], tail: "" }) });
    try {
      core.db.insertTask(claudeTask("t-drive"));
      core.db.setTaskProvenance("t-drive", provenance("p4-drive"));
      core.db.insertTask(claudeTask("t-p0"));
      core.db.setTaskProvenance("t-p0", provenance("p0-pipeline"));
      core.db.insertTask(claudeTask("t-none"));
      const base = `http://127.0.0.1:${core.server.port}`;
      const post = (body: unknown) => fetch(`${base}/api/drive`, { method: "POST", body: JSON.stringify(body) });

      const ok = await post({ taskId: "t-drive", pr: 12, cwd: task });
      expect(ok.status).toBe(202);
      const started = (await j(ok)) as { jobId: number; step: string };
      expect(started.step).toBe("local-ci");
      const jobs = core.db.listJobs(0);
      expect(jobs.map((x) => [x.id, x.kind, x.taskId, x.pr])).toEqual([[started.jobId, "local-ci", "t-drive", 12]]);

      for (const taskId of ["t-p0", "t-none"]) {
        const refused = await post({ taskId, pr: 12, cwd: task });
        expect(refused.status).toBe(409);
        expect(await refused.text()).toContain("進行型（p4-drive）で始めていません");
      }
      expect(core.db.listJobs(0)).toHaveLength(1);

      expect((await post({ taskId: "t-drive", pr: "x", cwd: task })).status).toBe(400);
      expect((await post({ taskId: "t-drive", pr: 12, cwd: "relative" })).status).toBe(400);
      expect(core.db.listJobs(0)).toHaveLength(1);
    } finally {
      await settled(core);
      await core.stop();
    }
  }, 20000);

  test("from gate asks the merge verdict that merges, with the Task's own consent", async () => {
    const asked: Array<Record<string, unknown>> = [];
    const core = await startServer(loadConfig({ SWITCHBOARD_HOME: join(root, "home-gate"), SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [], { port: 0, selfdevChecks: false, dryRunRestart: true, jobCommand: (req) => { asked.push({ ...req }); return { argv: ["true"], tail: "" }; } });
    try {
      core.db.insertTask(claudeTask("t-drive"));
      core.db.setTaskProvenance("t-drive", provenance("p4-drive"));
      const r = await fetch(`http://127.0.0.1:${core.server.port}/api/drive`, { method: "POST", body: JSON.stringify({ taskId: "t-drive", pr: 12, cwd: task, from: "gate" }) });
      expect(r.status).toBe(202);
      const started = (await j(r)) as { jobId: number; step: string };
      expect(started.step).toBe("gate");
      const job = core.db.getJob(started.jobId)!;
      expect([job.kind, job.taskId, job.pr]).toEqual(["gate", "t-drive", 12]);
      expect(asked).toHaveLength(1);
      expect([asked[0]!.merge, asked[0]!.allowLarge]).toEqual(["merge", true]);
    } finally {
      await settled(core);
      await core.stop();
    }
  }, 20000);
});

// The drive's steps after the Task's PR is out: the real `onFinish` -> `resumeDepends` -> `advanceDrive` and the real `requestJob`;
// fake are the jobs' commands (they write the results a run leaves), the runner, and the two children (`review-prep`, `post-review`).
describe("advance", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const CLEAN = "[codex] review\n### Findings\n- none";
  const SHOULD_FIX = "[codex] review\n### Findings\n- [should-fix] `src/a.ts:12` the loop never ends";
  const savedCache = process.env.XDG_CACHE_HOME;
  afterAll(() => {
    if (savedCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = savedCache;
  });

  /** `gate`: what the merge verdict's run leaves (`result.json`); `"cut"` = a run that left none (exit 2). Without it the verdict asks the person (a stop that wakes no Task). */
  type GateFile = { verdict: "merge" | "stop"; ask: string[]; recheck: string[]; reasons: string[]; allowLarge: boolean; reviewSkipped: boolean; merged: boolean };
  /** `ci`: pass (a result file), fail (a result file and exit 1), reuse (exit 0 and no result file: an earlier pass reused), cut (exit 2, no result: it judged nothing). */
  type Plan = { ci: "pass" | "fail" | "reuse" | "cut"; review: string; gate?: Partial<GateFile> | "cut" };
  /** A daemon whose jobs and children are fake; `sent` is every turn the drive sent a Task, `children` the argv of every child it ran. */
  const boot = async (home: string, plan: Plan, prepFails = false, adapters: RunnerAdapter[] = []) => {
    process.env.XDG_CACHE_HOME = join(root, "cache");
    const reqs: JobRequest[] = [];
    const children: string[][] = [];
    const jobCommand = (req: JobRequest) => {
      reqs.push(req);
      if (req.kind === "local-ci") {
        if (plan.ci === "pass") return { argv: ["bash", "-c", 'printf "%s" "$0" > "$J/result.json"', JSON.stringify({ head: SHA, base: SHA, ci: { outcome: "pass" } })], tail: "" };
        if (plan.ci === "fail") return { argv: ["bash", "-c", 'printf "%s" "$0" > "$J/result.json"; echo "FAIL tests/x.test.ts: expected 1"; exit 1', JSON.stringify({ head: SHA, base: SHA, ci: { outcome: "fail" } })], tail: "" };
        if (plan.ci === "reuse") return { argv: ["bash", "-c", 'echo "already passed (job#1)"'], tail: "" };
        return { argv: ["bash", "-c", 'echo "the off-host build did not start"; exit 2'], tail: "" };
      }
      if (req.kind === "review") return { argv: ["bash", "-c", 'printf "%s\\n" "$0" > "$JOB_OUT"', plan.review], tail: "" };
      if (req.kind === "gate" && plan.gate === "cut") return { argv: ["bash", "-c", "exit 2"], tail: "" };
      if (req.kind === "gate") {
        const file: GateFile = { verdict: "stop", ask: ["security:docs"], recheck: [], reasons: ["[聞く] セキュリティ（security:docs）: docs/x.md"], allowLarge: false, reviewSkipped: false, merged: false, ...(plan.gate as Partial<GateFile>) };
        return { argv: ["bash", "-c", `printf "%s" "$0" > "$J/result.json"; exit ${file.verdict === "merge" ? 0 : 1}`, JSON.stringify({ head: SHA, ...file })], tail: "" };
      }
      return { argv: ["true"], tail: "" };
    };
    const driveChild: DriveChild = async (argv) => {
      children.push(argv);
      if (argv[1] === "review-prep") {
        if (prepFails) return { code: 1, stdout: "", stderr: "review-prep: no clone", };
        const out = argv[4]!;
        mkdirSync(join(out, "_review"), { recursive: true });
        for (const a of [["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/app.git"], ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "root"]]) Bun.spawnSync(["git", ...a], { cwd: out });
        writeFileSync(join(out, "_review/prompt.md"), "review this\n");
      }
      return { code: 0, stdout: "", stderr: "" };
    };
    const core = await startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), adapters, { port: 0, selfdevChecks: false, dryRunRestart: true, jobCommand: jobCommand as never, driveChild });
    const sent: string[] = [];
    // the runner is fake: a turn sent to the Task is only recorded (the Task has no session to resume here)
    core.tasks.send = (async (id: string, text: string) => {
      sent.push(text);
      core.db.appendEvent(id, { t: "message.delta", role: "user", text });
      return claudeTask("t-drive");
    }) as unknown as typeof core.tasks.send;
    return { core, reqs, children, sent };
  };
  const until = async (pred: () => boolean) => {
    for (let i = 0; i < 300 && !pred(); i++) await Bun.sleep(20);
    expect(pred()).toBe(true);
  };
  const kinds = (core: { db: { listJobs(s: number): Array<{ id: number; kind: string }> } }) => core.db.listJobs(0).sort((a, b) => a.id - b.id).map((x) => x.kind);
  const startTask = (core: Awaited<ReturnType<typeof boot>>["core"]) => {
    core.db.insertTask(claudeTask("t-drive"));
    core.db.setTaskProvenance("t-drive", provenance("p4-drive"));
    // the Task has put its PR out and stopped on it, as the entry says
    core.tasks.recordStop("t-drive", StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
  };
  const drive = (core: Awaited<ReturnType<typeof boot>>["core"]) => fetch(`http://127.0.0.1:${core.server.port}/api/drive`, { method: "POST", body: JSON.stringify({ taskId: "t-drive", pr: 12, cwd: task }) });

  test("a passing run goes local-ci, review, gate with no turn sent to the Task; the review job runs on the primary reviewer (no turn while the drive runs)", async () => {
    const { core, reqs, children, sent } = await boot(join(root, "h-ok"), { ci: "pass", review: CLEAN });
    try {
      startTask(core);
      expect((await drive(core)).status).toBe(202);
      await until(() => kinds(core).join() === "local-ci,review,gate" && core.db.listJobs(0).every((x) => x.status !== "running"));
      await Bun.sleep(100);
      expect(sent).toEqual([]);
      expect(children.map((c) => c.slice(0, 3))).toEqual([["ops-kit", "review-prep", "12"], ["ops-kit", "pr", "post-review"]]);
      expect(children[1]).toContain("codex");
      // the Task is claude's and the setting is `other`: the app chose the other runner without being told one
      const review = core.db.listJobs(0).find((x) => x.kind === "review")!;
      expect(review.runner).toBe("codex");
      expect(review.cwd).toBe(join(root, "cache/ops-kit/review/app.review12"));
      // the verdict that merges is asked on the Task's own folder, without the Task's consent flag
      expect(reqs.find((r) => r.kind === "gate")).toMatchObject({ merge: "merge", cwd: task });
      expect(reqs.find((r) => r.kind === "gate")).not.toHaveProperty("allowLarge");
    } finally {
      await settled(core);
      await core.stop();
    }
  }, 30000);

  test("a failing local CI wakes the Task once with the failing lines and nothing else follows", async () => {
    const { core, children, sent } = await boot(join(root, "h-ci"), { ci: "fail", review: CLEAN });
    try {
      startTask(core);
      await drive(core);
      await until(() => sent.length === 1);
      await Bun.sleep(100);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("PR #12");
      expect(sent[0]).toContain("FAIL tests/x.test.ts: expected 1");
      expect(sent[0]).toContain("ops-kit drive 12");
      expect(sent[0]).not.toMatch(/SKILL|p4-drive|スキル/);
      expect(kinds(core)).toEqual(["local-ci"]);
      expect(children).toEqual([]);
    } finally {
      await settled(core);
      await core.stop();
    }
  }, 30000);

  test("a should-fix review is posted and wakes the Task once with its place; no gate is asked", async () => {
    const { core, children, sent } = await boot(join(root, "h-fix"), { ci: "pass", review: SHOULD_FIX });
    try {
      startTask(core);
      await drive(core);
      await until(() => sent.length === 1);
      await Bun.sleep(100);
      expect(sent).toHaveLength(1);
      // the finding's own words, read from the job's copy of the output (a finding outside the diff has no thread)
      expect(sent[0]).toContain("[should-fix] `src/a.ts:12` the loop never ends");
      expect(sent[0]).not.toMatch(/SKILL|p4-drive|スキル/);
      expect(kinds(core)).toEqual(["local-ci", "review"]);
      const post = children.find((c) => c[2] === "post-review")!;
      expect(post.slice(3, 7)).toEqual(["12", "--who", "codex", "--file"]);
      // the job's own copy, which the reviewer cannot write, not the file in the reviewer's checkout
      const review = core.db.listJobs(0).find((x) => x.kind === "review")!;
      expect(post[7]!.endsWith(`/${review.id}/out.md`)).toBe(true);
      expect(post[7]).not.toContain("_review");
    } finally {
      await settled(core);
      await core.stop();
    }
  }, 30000);

  test("material that cannot be made hands the Task a line with the reason and asks no review", async () => {
    const { core, sent } = await boot(join(root, "h-prep"), { ci: "pass", review: CLEAN }, true);
    try {
      startTask(core);
      await drive(core);
      await until(() => sent.length === 1);
      expect(sent[0]).toContain("review-prep: no clone");
      expect(kinds(core)).toEqual(["local-ci"]);
    } finally {
      await settled(core);
      await core.stop();
    }
  }, 30000);

  test("a daemon started again goes on from a local CI that passed and left no step, and does not repeat a step that was taken", async () => {
    const home = join(root, "h-restart");
    const first = await boot(home, { ci: "pass", review: CLEAN });
    startTask(first.core);
    // the daemon stopped between the local CI's pass and the review: its record is there, no step after it
    const ci = first.core.db.insertJob({ kind: "local-ci", taskId: "t-drive", pr: 12, runner: null, cwd: task, startedAt: Date.now(), repo: "acme/app", head: null, as: null, kinds: [] });
    first.core.db.finishJob(ci.id, { status: "pass", exitCode: 0, summary: "pass", endedAt: Date.now() });
    first.core.db.setJobResult(ci.id, { head: SHA, base: SHA, result: { ci: { outcome: "pass" } } });
    await first.core.stop();

    const second = await boot(home, { ci: "pass", review: CLEAN });
    try {
      await until(() => kinds(second.core).join() === "local-ci,review,gate" && second.core.db.listJobs(0).every((x) => x.status !== "running"));
      await Bun.sleep(100);
      expect(second.sent).toEqual([]);
      expect(second.children.filter((c) => c[1] === "review-prep")).toHaveLength(1);
    } finally {
      await settled(second.core);
      await second.core.stop();
    }

    // started again once more: the local CI has later jobs, so nothing is asked and no child runs
    const third = await boot(home, { ci: "pass", review: CLEAN });
    try {
      await Bun.sleep(300);
      expect(kinds(third.core)).toEqual(["local-ci", "review", "gate"]);
      expect(third.children).toEqual([]);
      expect(third.sent).toEqual([]);
    } finally {
      await settled(third.core);
      await third.core.stop();
    }
  }, 60000);
  test("a local CI that reuses an earlier pass (exit 0, no result file) goes on to the review", async () => {
    const { core, sent } = await boot(join(root, "h-reuse"), { ci: "reuse", review: CLEAN });
    try {
      startTask(core);
      await drive(core);
      await until(() => kinds(core).join() === "local-ci,review,gate" && core.db.listJobs(0).every((x) => x.status !== "running"));
      expect(sent).toEqual([]);
    } finally {
      await settled(core);
      await core.stop();
    }
  }, 30000);

  test("a local CI that judged nothing (exit 2, no result) does not tell the Task to fix and push; it says the drive left its path", async () => {
    const { core, sent } = await boot(join(root, "h-cut"), { ci: "cut", review: CLEAN });
    try {
      startTask(core);
      await drive(core);
      await until(() => sent.length === 1);
      expect(sent[0]).toContain("進行型から外れました");
      expect(sent[0]).not.toContain("直して push");
      expect(kinds(core)).toEqual(["local-ci"]);
    } finally {
      await settled(core);
      await core.stop();
    }
  }, 30000);

  test("a step that comes while the Task's turn is still running is taken when that turn ends, once", async () => {
    const { core, sent } = await boot(join(root, "h-busy"), { ci: "fail", review: CLEAN });
    try {
      startTask(core);
      core.db.updateTask("t-drive", { status: "running" });
      await drive(core);
      await until(() => core.db.listJobs(0).every((x) => x.status !== "running"));
      await Bun.sleep(200);
      expect(sent).toEqual([]);
      core.db.updateTask("t-drive", { status: "done" });
      const listeners = (core.tasks as unknown as { turnEndListeners: Set<(id: string, t: unknown, turn: unknown) => void> }).turnEndListeners;
      for (const l of listeners) l("t-drive", core.db.getTask("t-drive"), { end: { status: "ok" }, errors: [] });
      await until(() => sent.length === 1);
      for (const l of listeners) l("t-drive", core.db.getTask("t-drive"), { end: { status: "ok" }, errors: [] });
      await Bun.sleep(200);
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("FAIL tests/x.test.ts: expected 1");
    } finally {
      await settled(core);
      await core.stop();
    }
  }, 30000);

  test("a Task that no longer waits on its PR is left alone", async () => {
    const { core, sent } = await boot(join(root, "h-left"), { ci: "pass", review: CLEAN });
    try {
      startTask(core);
      core.tasks.recordStop("t-drive", StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", state: "resolved", conditions: [{ key: "pr#12", value: "open", met: true }] }));
      await drive(core);
      await until(() => core.db.listJobs(0).every((x) => x.status !== "running"));
      await Bun.sleep(300);
      expect(kinds(core)).toEqual(["local-ci"]);
      expect(sent).toEqual([]);
    } finally {
      await settled(core);
      await core.stop();
    }
  }, 30000);

  test("a daemon started again after a review ended, with no step taken, goes on to the gate", async () => {
    const home = join(root, "h-after-review");
    const first = await boot(home, { ci: "pass", review: CLEAN });
    startTask(first.core);
    const base = { taskId: "t-drive", pr: 12, cwd: task, startedAt: Date.now(), repo: "acme/app", head: null, as: null, kinds: [] };
    const ci = first.core.db.insertJob({ ...base, kind: "local-ci", runner: null });
    first.core.db.finishJob(ci.id, { status: "pass", exitCode: 0, summary: "pass", endedAt: Date.now() });
    first.core.db.setJobResult(ci.id, { head: SHA, base: SHA, result: { ci: { outcome: "pass" } } });
    const rv = first.core.db.insertJob({ ...base, kind: "review", runner: "codex" });
    first.core.db.finishJob(rv.id, { status: "pass", exitCode: 0, summary: "pass", endedAt: Date.now() });
    first.core.db.setJobResult(rv.id, { result: { review: { findings: [], firstLine: "x" } } });
    await first.core.stop();
    const second = await boot(home, { ci: "pass", review: CLEAN });
    try {
      await until(() => kinds(second.core).join() === "local-ci,review,gate");
      expect(second.children.map((c) => c[2])).toEqual(["post-review"]);
      expect(second.sent).toEqual([]);
    } finally {
      await settled(second.core);
      await second.core.stop();
    }
  }, 60000);

  // A local workspace holds PBI 1 (the acceptance lines below) and its only Task 2; the drive Task works on PBI 1 there.
  const PBI_BODY = "## 到達点 / 受け入れ条件\n\n- [x] 1. 一つ目\n- [ ] 2. 二つ目\n";
  const seed = async (core: Awaited<ReturnType<typeof boot>>["core"], pbiBody = PBI_BODY) => {
    const base = `http://127.0.0.1:${core.server.port}`;
    const dir = mkdtempSync(join(root, "w-"));
    const ws = (await (await fetch(`${base}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: dir, backlog: "switchboard" }) })).json()) as { id: string };
    const create = (input: object) => fetch(`${base}/api/backlog`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId: ws.id, ...input }) });
    expect((await create({ title: "PBI: x", body: pbiBody, labels: ["type:pbi"] })).status).toBe(202);
    expect((await create({ title: "Task: y", labels: ["type:task"], parent: 1 })).status).toBe(202);
    const view = async (n: number) => (await (await fetch(`${base}/api/backlog/${n}?workspaceId=${ws.id}`)).json()) as { issue: { state: string; body: string }; comments: Array<{ body: string }>; fields: Record<string, unknown> | null };
    core.db.insertTask({ ...claudeTask("t-drive"), workspaceId: ws.id, stage: { issue: 1, action: "complete" } });
    core.db.setTaskProvenance("t-drive", provenance("p4-drive"));
    core.tasks.recordStop("t-drive", StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
    return { view };
  };
  const throughGate = async (home: string, gate: Plan["gate"], pbiBody?: string) => {
    const w = await boot(home, { ci: "pass", review: CLEAN, gate });
    const { view } = await seed(w.core, pbiBody);
    expect((await drive(w.core)).status).toBe(202);
    await until(() => kinds(w.core).join() === "local-ci,review,gate" && w.core.db.listJobs(0).every((x) => x.status !== "running"));
    await Bun.sleep(150);
    return { ...w, view };
  };
  const decisions = (core: Awaited<ReturnType<typeof boot>>["core"]) => core.db.listStopRecords(["t-drive"]).filter((r) => r.reason === "decision");

  test("gate: a verdict that merged closes the Task and the PBI, writes the result and gives the claim back, with no turn to the Task", async () => {
    const w = await throughGate(join(root, "h-merged"), { verdict: "merge", merged: true });
    try {
      expect(w.sent).toEqual([]);
      const [task, pbi] = [await w.view(2), await w.view(1)];
      expect(task.issue.state).toBe("CLOSED");
      expect(task.comments.at(-1)!.body).toContain("PR #12 がマージされました");
      expect(task.fields).toMatchObject({ Status: "Done" });
      expect(pbi.issue.state).toBe("CLOSED");
      expect(pbi.fields).toMatchObject({ Status: "Done" });
      // the result keeps the acceptance lines as they were
      expect(pbi.issue.body).toContain("## 結果");
      expect(pbi.issue.body.split("## 結果")[1]).toContain("- [ ] 2. 二つ目");
      expect(pbi.comments.at(-1)!.body).toMatch(/^<!-- pbi-complete:release -->\n\/pbi-complete 終了: /);
    } finally {
      await settled(w.core);
      await w.core.stop();
    }
  }, 30000);

  test("gate: a PBI with a line still waiting for the person stays open at In review", async () => {
    const w = await throughGate(join(root, "h-waiting"), { verdict: "merge", merged: true }, "## 到達点 / 受け入れ条件\n\n- [x] 1. 一つ目\n- [ ] 2. （利用者確認: 見た目）\n");
    try {
      expect((await w.view(2)).issue.state).toBe("CLOSED");
      const pbi = await w.view(1);
      expect(pbi.issue.state).toBe("OPEN");
      expect(pbi.fields).toMatchObject({ Status: "In review" });
      expect(pbi.issue.body).toContain("## 結果");
    } finally {
      await settled(w.core);
      await w.core.stop();
    }
  }, 30000);

  test("merges only on the gate's merge verdict", async () => {
    // a stop for a reason that is neither the person's to answer nor a recheck, and a merge verdict that did not merge, and a record that says merged under a stop: nothing is closed, the Task goes back to the current process
    const cases: Array<[string, Partial<GateFile>]> = [["stop", { verdict: "stop", ask: [], reasons: ["CI のチェック build が FAILURE"] }], ["unmerged", { verdict: "merge", ask: [], reasons: [], merged: false }], ["said-merged-on-stop", { verdict: "stop", ask: [], merged: true, reasons: ["CI のチェック build が FAILURE"] }]];
    for (const [name, gate] of cases) {
      const w = await throughGate(join(root, `h-nomerge-${name}`), gate);
      try {
        expect((await w.view(2)).issue.state).toBe("OPEN");
        expect((await w.view(1)).issue.state).toBe("OPEN");
        expect(w.sent).toHaveLength(1);
        expect(w.sent[0]).toContain("進行型から今の工程に戻しました");
        // the words of the current process's resume entry, for the PBI the Task works on
        expect(w.sent[0]).toContain("PBI #1 は実装中のまま止まっています");
        // the merge is the verdict job's own: it is asked once, to merge only on a merge verdict and without the Task's consent flag; no child ran a merge
        const gates = w.reqs.filter((r) => r.kind === "gate");
        expect(gates).toHaveLength(1);
        expect(gates[0]).toMatchObject({ merge: "merge" });
        expect(gates[0]).not.toHaveProperty("allowLarge");
        const argv = jobCommand({ ...gates[0]!, cwd: task } as never).argv;
        expect(argv).toContain(DAEMON_MERGE_GATE);
        expect(argv).toContain("--merge");
        expect(argv).not.toContain("--allow-large");
        expect(w.children.flat().filter((a) => a === "merge" || a === "gh")).toEqual([]);
      } finally {
        await settled(w.core);
        await w.core.stop();
      }
    }
  }, 60000);

  test("the way back to the current process names the subagent definition when a Task model is chosen", async () => {
    const w = await boot(join(root, "h-nomerge-agent"), { ci: "pass", review: CLEAN, gate: { verdict: "stop", ask: [], reasons: ["CI のチェック build が FAILURE"] } }, false, [holdingClaude().adapter]);
    try {
      expect((await fetch(`http://127.0.0.1:${w.core.server.port}/api/settings`, { method: "PATCH", body: JSON.stringify(choicePatch("completeTask", { model: "claude-sonnet-5-5" })) })).status).toBe(200);
      await seed(w.core);
      expect((await drive(w.core)).status).toBe(202);
      await until(() => w.sent.length > 0);
      expect(w.sent[0]).toContain("`subagent_type` に `task-implementer`");
    } finally {
      await settled(w.core);
      await w.core.stop();
    }
  }, 30000);

  test("ask reason goes to the person before any merge", async () => {
    const w = await throughGate(join(root, "h-ask"), { verdict: "stop", ask: ["security:docs"], reasons: ["[聞く] セキュリティ（security:docs）: docs/x.md"] });
    try {
      // one decision stop with the fixed sentence; no turn, no second verdict, nothing closed
      const stops = decisions(w.core);
      expect(stops).toHaveLength(1);
      expect(stops[0]).toMatchObject({ reason: "decision", grant: "PR #12 をマージしてよい", target: "PR #12" });
      expect(stops[0]!.evidence).toContain("docs/x.md");
      expect(w.sent).toEqual([]);
      expect(kinds(w.core)).toEqual(["local-ci", "review", "gate"]);
      expect((await w.view(2)).issue.state).toBe("OPEN");
      expect((await w.view(1)).issue.state).toBe("OPEN");
      // every verdict the daemon asked of itself is without the consent flag; the flag is the Task's own call (`from: "gate"`)
      expect(w.reqs.filter((r) => r.kind === "gate").every((r) => !("allowLarge" in r))).toBe(true);
    } finally {
      await settled(w.core);
      await w.core.stop();
    }
  }, 30000);

  test("gate: a recheck reason, a cut run and an ask that the person's grant did not lift each hand the Task the current process's entry once", async () => {
    const cases: Array<[string, Plan["gate"], string]> = [
      ["recheck", { verdict: "stop", recheck: ["security:docs"], reasons: ["[再チェック security:docs] docs/x.md"] }, "再チェックが要ります"],
      ["cut", "cut", "マージ判定の結果を読めませんでした"],
      ["asked", { verdict: "stop", ask: ["security:docs"], allowLarge: true, reasons: ["[聞く] Switchboard の側の設定に確かめていない変更がある"] }, "マージ判定が止めました"],
    ];
    for (const [name, gate, said] of cases) {
      const w = await throughGate(join(root, `h-off-${name}`), gate);
      try {
        expect(w.sent).toHaveLength(1);
        expect(w.sent[0]).toContain(said);
        expect(w.sent[0]).toContain("PBI #1 は実装中のまま止まっています");
        expect(decisions(w.core)).toEqual([]);
        expect((await w.view(1)).issue.state).toBe("OPEN");
      } finally {
        await settled(w.core);
        await w.core.stop();
      }
    }
  }, 90000);
});
