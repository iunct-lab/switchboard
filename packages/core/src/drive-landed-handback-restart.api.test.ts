// test-reads: none
// A hand-back that would have been held for background jobs under the admission hold is sent once that work empties (stored in the
// reply queue as before a promotion), and the daemon restarts before anything else asks the drive about the Task.
// Real TaskManager, Db, setupDriveAfterListen and advanceDrive; only the runner is a fake.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, Job, Provenance, RunnerAdapter, RunnerSession } from "@switchboard/protocol";
import { abortOrphanedTasks, Db } from "./db.ts";
import { TaskManager } from "./tasks/manager.ts";
import { advanceDrive, setupDrive, setupDriveAfterListen } from "./server/pr-drive.ts";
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
  home = mkdtempSync(join(tmpdir(), "review-drive-landed-"));
  db = new Db(join(home, "db.sqlite"));
});
afterEach(async () => {
  await tasks.shutdown();
  await sleep(20);
  db.close();
  rmSync(home, { recursive: true, force: true });
});

describe("a held hand-back that landed, then a restart", () => {
  test("the next daemon leaves the handed-back Task to the current process", async () => {
    let hold: { wait: string; detail: string } | null = null;
    const daemon = (t: TaskManager) => {
      const sc: Record<string, unknown> = { db, tasks: t, opts: { driveChild: async () => ({ code: 0, stdout: "", stderr: "" }) }, cfg: { uplink: { mode: null }, tokenPath: join(home, "token") }, localUrl: () => "http://127.0.0.1:1", jobDeps: { db, dir: join(home, "jobs"), env: {} }, metaWorkspace: () => null };
      sc.advanceDrive = (j: Job) => advanceDrive(sc as never, j);
      setupDrive(sc as never);
      return sc;
    };
    tasks = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 10_000, admissionHold: () => hold, drainTickMs: 3_600_000 });
    const first = daemon(tasks);
    const wsId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
    const t = tasks.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    db.setTaskProvenance(t.id, provenance);
    tasks.recordStop(t.id, StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
    emit({ t: "background", count: 1 });
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };

    // the local CI ended without judging: the hand-back is held for the background job
    const row = db.insertJob({ taskId: t.id, pr: 12, cwd: home, startedAt: Date.now() - 5000, repo: "acme/app", head: null, as: null, kinds: [], kind: "local-ci", runner: null });
    db.finishJob(row.id, { status: "aborted", exitCode: null, summary: "cut", endedAt: Date.now() });
    await advanceDrive(first as never, db.getJob(row.id)!);
    // the drive sends nothing that would only be held: the step waits
    expect(db.hasMessageWith(t.id, `（進行型 job#${row.id}）`)).toBe(false);

    // the background job ends while the hold stands: the process is closed and the hand-back goes to the stored queue
    emit({ t: "background", count: 0 });
    await sleep(100);
    expect(db.hasMessageWith(t.id, `（進行型 job#${row.id}）`)).toBe(true);

    // the promotion restarts the daemon; the next one delivers the queued hand-back
    await tasks.shutdown();
    await sleep(20);
    abortOrphanedTasks(db);
    hold = null;
    tasks = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 10_000, drainTickMs: 3_600_000 });
    const next = daemon(tasks);
    setupDriveAfterListen(next as never);
    tasks.drain();
    await sleep(200);
    const said = () => db.listEvents(t.id).flatMap((e) => (e.ev.t === "message.delta" && e.ev.role === "user" ? [e.ev.text] : [])).join("\n");
    expect(said()).toContain("進行型から外れました");

    // the Task, now in the current process, asks its own local CI while its first wait on the PR is still open
    const own = db.insertJob({ taskId: t.id, pr: 12, cwd: home, startedAt: Date.now(), repo: "acme/app", head: null, as: null, kinds: [], kind: "local-ci", runner: null });
    db.finishJob(own.id, { status: "fail", exitCode: 1, summary: "FAIL own-run", endedAt: Date.now() });
    db.setJobResult(own.id, { result: { ci: { outcome: "fail" } } } as never);
    await advanceDrive(next as never, db.getJob(own.id)!);
    await sleep(200);
    expect(said()).not.toContain("FAIL own-run");
  }, 30000);
});
