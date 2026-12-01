// test-reads: none
// The drive posts the review, then its wake is not sent (refused, or the state changed while the posting child ran): does a
// later look post the same review again? Real TaskManager, Db, setupDrive and advanceDrive; only the runner and the child are fakes.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, Job, Provenance, RunnerAdapter, RunnerSession } from "@switchboard/protocol";
import { Db } from "./db.ts";
import { TaskManager } from "./tasks/manager.ts";
import { advanceDrive, setupDrive } from "./server/pr-drive.ts";
import { StopReport } from "./stops.ts";

let emit: (ev: AgentEvent) => void;
const adapter: RunnerAdapter = {
  id: "claude",
  async detect() {
    return { available: true };
  },
  start(opts, e) {
    emit = e;
    let done!: (c: number | null) => void;
    const exited = new Promise<number | null>((r) => (done = r));
    queueMicrotask(() => {
      e({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
      e({ t: "message.delta", role: "user", text: opts.prompt });
      e({ t: "session.end", status: "ok", summary: "待ちます" });
    });
    const session: RunnerSession = {
      send: (text) => void e({ t: "message.delta", role: "user", text }),
      respondPermission: () => undefined,
      abort: async () => {
        await Bun.sleep(10);
        e({ t: "session.end", status: "aborted", summary: "中断" });
        done(null);
      },
      close: async () => done(0),
      exited,
    };
    return session;
  },
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const provenance: Provenance = { v: 1, process: { id: "p4-drive", version: 1 }, processReason: null, bundle: { skills: null, repoSkills: null, claudeMd: null, processes: null }, repo: { head: null }, runner: "claude", model: null, effort: null, permissionMode: null, instructionBytes: null, recordedAt: Date.now() };

let home: string;
let db: Db;
let tasks: TaskManager;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "review-drive-repost-unsent-"));
  db = new Db(join(home, "db.sqlite"));
});
afterEach(async () => {
  await tasks.shutdown();
  await sleep(20);
  db.close();
  rmSync(home, { recursive: true, force: true });
});

async function world(hold: () => { wait: string; detail: string } | null, onPost: (taskId: string) => Promise<void>) {
  tasks = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 10_000, admissionHold: hold, drainTickMs: 3_600_000 });
  const wsId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
  const t = tasks.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
  await sleep(0);
  db.setTaskProvenance(t.id, provenance);
  tasks.recordStop(t.id, StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
  const posted: string[][] = [];
  const sc: Record<string, unknown> = { db, tasks, opts: { driveChild: async (argv: string[]) => { posted.push(argv); await onPost(t.id); return { code: 0, stdout: "", stderr: "" }; } }, cfg: { uplink: { mode: null }, tokenPath: join(home, "token") }, localUrl: () => "http://127.0.0.1:1", jobDeps: { db, dir: join(home, "jobs"), env: {} } };
  sc.advanceDrive = (j: Job) => advanceDrive(sc as never, j);
  const review = () => {
    const row = db.insertJob({ taskId: t.id, pr: 12, cwd: home, startedAt: Date.now() - 5000, repo: "acme/app", head: null, as: null, kinds: [], kind: "review", runner: "codex" });
    mkdirSync(join(home, "jobs", String(row.id)), { recursive: true });
    writeFileSync(join(home, "jobs", String(row.id), "out.md"), "### Findings\n- [should-fix] `src/a.ts:12` the loop never ends\n");
    db.finishJob(row.id, { status: "pass", exitCode: 0, summary: "ok", endedAt: Date.now() });
    db.setJobResult(row.id, { result: { review: { findings: [{ severity: "should-fix", path: "src/a.ts", line: 12 }], unreadable: 0 } } as never });
    return row;
  };
  return { t, sc, posted, review };
}

describe("a posted review whose wake is not sent", () => {
  test("a refused wake (a resume is planned): the looks do not post the review again", async () => {
    const w = await world(() => null, async () => undefined);
    await sleep(50);
    tasks.setResumeAt(w.t.id, Date.now() + 3_600_000);
    const row = w.review();
    for (let i = 0; i < 3; i++) await advanceDrive(w.sc as never, db.getJob(row.id)!);
    expect(w.posted.length).toBeLessThanOrEqual(1);
  }, 30000);

  test("中断 while the posting child runs: the review is posted once", async () => {
    let first = true;
    const w = await world(() => null, async (id) => {
      if (first) { first = false; await tasks.abort(id); await sleep(100); }
    });
    setupDrive(w.sc as never);
    emit({ t: "background", count: 1 });
    const row = w.review();
    await advanceDrive(w.sc as never, db.getJob(row.id)!);
    expect(db.getTask(w.t.id)!.status).toBe("aborted");
    await tasks.send(w.t.id, "続けてください");
    await sleep(200);
    expect(w.posted.length).toBe(1);
  }, 30000);

  test("the admission hold starts while the posting child runs: the review is posted once", async () => {
    let hold: { wait: string; detail: string } | null = null;
    const w = await world(() => hold, async () => { if (w.posted.length === 1) hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" }; });
    setupDrive(w.sc as never);
    emit({ t: "background", count: 1 });
    const row = w.review();
    await advanceDrive(w.sc as never, db.getJob(row.id)!);
    hold = null;
    tasks.resumeAdmission();
    await sleep(200);
    expect(w.posted.length).toBe(1);
  }, 30000);

  // aborted Task: the step waits. In the turn the person sends, the Task asks the drive again (a later job of the PR) before that turn ends.
  test("the deferred review still reaches the PR when a later job is asked before the look", async () => {
    const w = await world(() => null, async () => undefined);
    setupDrive(w.sc as never);
    emit({ t: "background", count: 1 });
    emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    await tasks.abort(w.t.id);
    await sleep(200);
    const row = w.review();
    await advanceDrive(w.sc as never, db.getJob(row.id)!);
    // what `ops-kit drive 12` records during the person's turn
    db.insertJob({ taskId: w.t.id, pr: 12, cwd: home, startedAt: Date.now(), repo: "acme/app", head: null, as: null, kinds: [], kind: "local-ci", runner: null });
    await tasks.send(w.t.id, "直して drive をもう一度");
    await sleep(200);
    expect(w.posted.length).toBe(1);
  }, 30000);

  // aborted Task, nothing to fix: the posting exits non-zero (as when the review was sent and the summary comment failed), the hand-back wake is not sent
  test("an aborted Task whose posting exits non-zero: the looks do not run the posting again", async () => {
    const w = await world(() => null, async () => undefined);
    w.sc.metaWorkspace = () => undefined;
    (w.sc.opts as { driveChild: unknown }).driveChild = async (argv: string[]) => (w.posted.push(argv), { code: 1, stdout: "", stderr: "review sent, summary failed" });
    emit({ t: "background", count: 1 });
    emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    await tasks.abort(w.t.id);
    await sleep(200);
    const row = w.review();
    db.setJobResult(row.id, { result: { review: { findings: [], unreadable: 0 } } as never });
    for (let i = 0; i < 3; i++) await advanceDrive(w.sc as never, db.getJob(row.id)!);
    expect(w.posted.length).toBe(1);
  }, 30000);
});
