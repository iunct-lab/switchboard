// test-reads: none
// A wake held in memory for background jobs is not the record of a step taken: a restart before it is handed over takes the step again.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, Job, Provenance, RunnerAdapter, RunnerSession } from "@switchboard/protocol";
import { abortOrphanedTasks, Db } from "./db.ts";
import { TaskManager } from "./tasks/manager.ts";
import { advanceDrive, setupDriveAfterListen } from "./server/pr-drive.ts";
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
  home = mkdtempSync(join(tmpdir(), "review-drive-held-"));
  db = new Db(join(home, "db.sqlite"));
});
afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

describe("a held wake and a restart", () => {
  test("held-wake: a wake held for background jobs under the admission hold is taken again after the daemon restarts", async () => {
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

    const row = db.insertJob({ taskId: t.id, pr: 12, cwd: home, startedAt: Date.now() - 5000, repo: "acme/app", head: null, as: null, kinds: [], kind: "local-ci", runner: null });
    db.finishJob(row.id, { status: "fail", exitCode: 1, summary: "FAIL typecheck", endedAt: Date.now() });
    db.setJobResult(row.id, { result: { ci: { outcome: "fail" } } as never });
    const sc = { db, tasks, opts: {}, cfg: { uplink: { mode: null } }, jobDeps: { db, dir: join(home, "jobs"), env: {} } };
    await advanceDrive(sc as never, db.getJob(row.id)!);

    // the daemon stops while the reply is still held: it is in memory only and is dropped
    await tasks.shutdown();
    await sleep(20);
    abortOrphanedTasks(db);
    const delivered = db.listEvents(t.id).filter((e) => e.ev.t === "message.delta" && e.ev.role === "user" && e.ev.text.includes("FAIL typecheck"));
    expect(delivered).toHaveLength(0);
    expect(db.getTask(t.id)!.queuedAt).toBeNull();

    // the next daemon's start look must take the step again
    const again: Job[] = [];
    // the next daemon has its own task manager, which holds nothing
    tasks = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 10_000, drainTickMs: 3_600_000 });
    setupDriveAfterListen({ db, cfg: sc.cfg, tasks, advanceDrive: async (j: Job) => void again.push(j) } as never);
    expect(again.map((j) => j.id)).toEqual([row.id]);
    await tasks.shutdown();
  }, 30000);
});
