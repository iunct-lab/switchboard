// test-reads: none
// a drive wake stored in the run-slot queue counts as taken even when the list it carries
// quotes the words of the held-reply status line. Real TaskManager, Db, advanceDrive and setupDriveAfterListen; fake runner and CI.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, Job, Provenance, RunnerAdapter, RunnerSession } from "@switchboard/protocol";
import { REPLY_HELD } from "@switchboard/protocol";
import { Db } from "./db.ts";
import { TaskManager } from "./tasks/manager.ts";
import { advanceDrive, setupDriveAfterListen } from "./server/pr-drive.ts";
import { StopReport } from "./stops.ts";

const adapter: RunnerAdapter = {
  id: "claude",
  async detect() {
    return { available: true };
  },
  start(opts, e: (ev: AgentEvent) => void) {
    let done!: (c: number | null) => void;
    const exited = new Promise<number | null>((r) => (done = r));
    queueMicrotask(() => {
      e({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
      e({ t: "message.delta", role: "user", text: opts.prompt });
      e({ t: "session.end", status: "ok", summary: "止まります" });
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
  home = mkdtempSync(join(tmpdir(), "review-drive-quote-"));
  db = new Db(join(home, "db.sqlite"));
});
afterEach(async () => {
  await tasks.shutdown();
  await sleep(20);
  db.close();
  rmSync(home, { recursive: true, force: true });
});

describe("a queued drive wake that quotes the held-reply words", () => {
  test("queued-quote: it is not taken again at the next start", async () => {
    let hold: { wait: string; detail: string } | null = null;
    tasks = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 10_000, admissionHold: () => hold, drainTickMs: 3_600_000 });
    const wsId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
    const t = tasks.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    db.setTaskProvenance(t.id, provenance);
    tasks.recordStop(t.id, StopReport.parse({ id: "s1", op: "ops-kit drive", target: "PR #12", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };

    const row = db.insertJob({ taskId: t.id, pr: 12, cwd: home, startedAt: Date.now() - 5000, repo: "acme/app", head: null, as: null, kinds: [], kind: "local-ci", runner: null });
    // a failing test whose name holds the words
    db.finishJob(row.id, { status: "fail", exitCode: 1, summary: `(fail) status line says ${REPLY_HELD}`, endedAt: Date.now() });
    db.setJobResult(row.id, { result: { ci: { outcome: "fail" } } as never });
    const sc = { db, tasks, opts: {}, cfg: { uplink: { mode: null } }, jobDeps: { db, dir: join(home, "jobs"), env: {} } };
    await advanceDrive(sc as never, db.getJob(row.id)!);
    // stored in the run-slot queue: it survives a restart
    expect(db.getTask(t.id)!.queuedAt).not.toBeNull();

    const again: Job[] = [];
    setupDriveAfterListen({ db, cfg: sc.cfg, advanceDrive: async (j: Job) => void again.push(j) } as never);
    expect(again.map((j) => j.id)).toEqual([]);
  }, 30000);
});
