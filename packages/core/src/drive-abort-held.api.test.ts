// test-reads: none
// The person presses 中断 during a turn while a drive wake is held for background jobs.
// The Task must stay stopped: no turn started or queued by the drive. Real TaskManager, Db, setupDrive and advanceDrive;
// only the runner is a fake, which (as a real process does) reports the aborted turn's end a moment after abort().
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
let starts: string[] = [];
const adapter: RunnerAdapter = {
  id: "claude",
  async detect() {
    return { available: true };
  },
  start(opts, e) {
    emit = e;
    starts.push(opts.prompt);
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
  starts = [];
  home = mkdtempSync(join(tmpdir(), "review-drive-abort-"));
  db = new Db(join(home, "db.sqlite"));
});
afterEach(async () => {
  await tasks.shutdown();
  await sleep(20);
  db.close();
  rmSync(home, { recursive: true, force: true });
});

describe("中断 while a drive wake is held", () => {
  test("the Task stays stopped: the drive starts and queues no turn", async () => {
    let hold: { wait: string; detail: string } | null = null;
    tasks = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 10_000, admissionHold: () => hold, drainTickMs: 3_600_000 });
    const sc: Record<string, unknown> = { db, tasks, opts: {}, cfg: { uplink: { mode: null }, tokenPath: join(home, "token") }, localUrl: () => "http://127.0.0.1:1", jobDeps: { db, dir: join(home, "jobs"), env: {} } };
    sc.advanceDrive = (j: Job) => advanceDrive(sc as never, j);
    setupDrive(sc as never);
    const wsId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
    const t = tasks.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    db.setTaskProvenance(t.id, provenance);
    tasks.recordStop(t.id, StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
    emit({ t: "background", count: 1 });
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };

    const row = db.insertJob({ taskId: t.id, pr: 12, cwd: home, startedAt: Date.now() - 5000, repo: "acme/app", head: null, as: null, kinds: [], kind: "local-ci", runner: null });
    db.finishJob(row.id, { status: "fail", exitCode: 1, summary: "FAIL typecheck", endedAt: Date.now() });
    db.setJobResult(row.id, { result: { ci: { outcome: "fail" } } } as never);
    await advanceDrive(sc as never, db.getJob(row.id)!);
    // the drive sends nothing that would only be held: the step waits
    expect(db.hasMessageWith(t.id, `（進行型 job#${row.id}）`)).toBe(false);

    // the runner starts a turn of its own on a background job's notice; the person presses 中断 during it
    emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    expect(db.getTask(t.id)!.status).toBe("running");
    await tasks.abort(t.id);
    await sleep(200);

    const after = db.getTask(t.id)!;
    expect({ status: after.status, queued: after.queuedAt !== null, starts: starts.length }).toEqual({ status: "aborted", queued: false, starts: 1 });
  }, 30000);

  test("an aborted Task's finished review is posted once when it ends; its wake waits for the turn the person sends", async () => {
    tasks = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 10_000, drainTickMs: 3_600_000 });
    const posted: string[][] = [];
    const sc: Record<string, unknown> = { db, tasks, opts: { driveChild: async (argv: string[]) => (posted.push(argv), { code: 0, stdout: "", stderr: "" }) }, cfg: { uplink: { mode: null }, tokenPath: join(home, "token") }, localUrl: () => "http://127.0.0.1:1", jobDeps: { db, dir: join(home, "jobs"), env: {} } };
    sc.advanceDrive = (j: Job) => advanceDrive(sc as never, j);
    setupDrive(sc as never);
    const wsId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
    const t = tasks.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    db.setTaskProvenance(t.id, provenance);
    tasks.recordStop(t.id, StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
    emit({ t: "background", count: 1 });
    emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    await tasks.abort(t.id);
    await sleep(200);
    expect(db.getTask(t.id)!.status).toBe("aborted");

    const row = db.insertJob({ taskId: t.id, pr: 12, cwd: home, startedAt: Date.now() - 5000, repo: "acme/app", head: null, as: null, kinds: [], kind: "review", runner: "codex" });
    mkdirSync(join(home, "jobs", String(row.id)), { recursive: true });
    writeFileSync(join(home, "jobs", String(row.id), "out.md"), "### Findings\n- [should-fix] `src/a.ts:12` the loop never ends\n");
    db.finishJob(row.id, { status: "pass", exitCode: 0, summary: "ok", endedAt: Date.now() });
    db.setJobResult(row.id, { result: { review: { findings: [{ severity: "should-fix", path: "src/a.ts", line: 12 }], unreadable: 0 } } as never });
    // the daemon's start and the end of other turns look again and again: posted once, nothing sent
    for (let i = 0; i < 3; i++) await advanceDrive(sc as never, db.getJob(row.id)!);
    expect({ posted: posted.length, woken: db.hasMessageWith(t.id, `（進行型 job#${row.id}）`) }).toEqual({ posted: 1, woken: false });

    // the person sends a turn; at its end the step is taken: posted once, the list handed over once
    await tasks.send(t.id, "続けてください");
    await sleep(200);
    const marks = db.listEvents(t.id).flatMap((e) => (e.ev.t === "message.delta" && e.ev.role === "user" ? [e.ev.text] : [])).join("\n").split(`（進行型 job#${row.id}）`).length - 1;
    expect({ posted: posted.length, listsHandedOver: marks }).toEqual({ posted: 1, listsHandedOver: 1 });
  }, 30000);
});
