// test-reads: none
// A drive step while the Task is on background jobs under the admission hold: the wake would only be held, so the step waits for the hold
// to lift, and the review is posted and the list handed over once. 中断 drops nothing of the drive.
// Real TaskManager, Db, setupDrive and advanceDrive; only the runner and the drive's child process are fakes.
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
const handed: string[] = [];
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
      send: (text) => {
        handed.push(text);
        e({ t: "message.delta", role: "user", text });
      },
      respondPermission: () => undefined,
      abort: async () => done(null),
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
  home = mkdtempSync(join(tmpdir(), "review-drive-held-again-"));
  db = new Db(join(home, "db.sqlite"));
});
afterEach(async () => {
  await tasks.shutdown();
  await sleep(20);
  db.close();
  rmSync(home, { recursive: true, force: true });
});

describe("a held drive wake while the daemon runs", () => {
  test("held-again: a turn that ends before the held wake is handed over posts the review once and hands the list over once", async () => {
    let hold: { wait: string; detail: string } | null = null;
    tasks = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 10_000, admissionHold: () => hold, drainTickMs: 3_600_000 });
    const wsId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
    const t = tasks.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    db.setTaskProvenance(t.id, provenance);
    tasks.recordStop(t.id, StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
    emit({ t: "background", count: 1 });
    expect(db.getTask(t.id)!.status).toBe("background");
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };

    const posted: string[][] = [];
    const sc: Record<string, unknown> = { db, tasks, opts: { driveChild: async (argv: string[]) => (posted.push(argv), { code: 0, stdout: "", stderr: "" }) }, cfg: { uplink: { mode: null }, tokenPath: join(home, "token") }, localUrl: () => "http://127.0.0.1:1", jobDeps: { db, dir: join(home, "jobs"), env: {} } };
    sc.advanceDrive = (j: Job) => advanceDrive(sc as never, j);
    setupDrive(sc as never);

    const row = db.insertJob({ taskId: t.id, pr: 12, cwd: home, startedAt: Date.now() - 5000, repo: "acme/app", head: null, as: null, kinds: [], kind: "review", runner: "codex" });
    mkdirSync(join(home, "jobs", String(row.id)), { recursive: true });
    writeFileSync(join(home, "jobs", String(row.id), "out.md"), "### Findings\n- [should-fix] `src/a.ts:12` the loop never ends\n");
    db.finishJob(row.id, { status: "pass", exitCode: 0, summary: "ok", endedAt: Date.now() });
    db.setJobResult(row.id, { result: { review: { findings: [{ severity: "should-fix", path: "src/a.ts", line: 12 }], unreadable: 0 } } as never });
    await advanceDrive(sc as never, db.getJob(row.id)!);
    // a wake would only be held for the background job under the hold: the wake waits
    // the review goes to the PR when its job ends (posting wakes nobody); the wake waits (it would only be held)
    expect(posted).toHaveLength(1);

    // the runner starts a turn of its own on a background job's notice and ends it, a job still left; the hold stands
    emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    emit({ t: "session.end", status: "ok", summary: "まだ待ちます" });
    await sleep(100);

    // the hold ends: what was held is handed over
    hold = null;
    tasks.resumeAdmission();
    await sleep(100);
    const marks = handed.join("\n").split(`（進行型 job#${row.id}）`).length - 1;
    expect({ posted: posted.length, listsHandedOver: marks }).toEqual({ posted: 1, listsHandedOver: 1 });
  }, 30000);

  test("held-dropped: a wake that would have been held is not dropped by 中断; it is sent once after the hold lifts", async () => {
    let hold: { wait: string; detail: string } | null = null;
    tasks = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 10_000, admissionHold: () => hold, drainTickMs: 3_600_000 });
    const wsId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
    const t = tasks.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    db.setTaskProvenance(t.id, provenance);
    tasks.recordStop(t.id, StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
    emit({ t: "background", count: 1 });
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };

    const sc: Record<string, unknown> = { db, tasks, opts: { driveChild: async () => ({ code: 0, stdout: "", stderr: "" }) }, cfg: { uplink: { mode: null }, tokenPath: join(home, "token") }, localUrl: () => "http://127.0.0.1:1", jobDeps: { db, dir: join(home, "jobs"), env: {} } };
    sc.advanceDrive = (j: Job) => advanceDrive(sc as never, j);
    setupDrive(sc as never);

    // a local CI that judged and failed: its wake is held for the background job
    const row = db.insertJob({ taskId: t.id, pr: 12, cwd: home, startedAt: Date.now() - 5000, repo: "acme/app", head: null, as: null, kinds: [], kind: "local-ci", runner: null });
    db.finishJob(row.id, { status: "fail", exitCode: 1, summary: "FAIL x", endedAt: Date.now() });
    db.setJobResult(row.id, { head: "h", base: "b", result: { ci: { outcome: "fail" } } } as never);
    await advanceDrive(sc as never, db.getJob(row.id)!);
    // nothing is held for the drive, so 中断 drops nothing of it; the hold lifts, the person replies, and that turn ends with the wait open
    await tasks.abort(t.id);
    hold = null;
    tasks.resumeAdmission();
    await tasks.send(t.id, "続けてください");
    await sleep(200);
    // the list reaches the Task once (the dropped copy never did)
    const marks = db.listEvents(t.id).flatMap((e) => (e.ev.t === "message.delta" && e.ev.role === "user" ? [e.ev.text] : [])).join("\n").split(`（進行型 job#${row.id}）`).length - 1;
    expect(marks).toBe(1);
  }, 30000);
});
