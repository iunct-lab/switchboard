// test-reads: none
import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { loadConfig } from "../packages/core/src/config.ts";
import { isolateDaemonEnv, queueWatch } from "./test-preload.ts";

const armed = (): Set<{ stopQueue(): void }> => (globalThis as unknown as Record<symbol, Set<{ stopQueue(): void }>>)[Symbol.for("switchboard.armed-queue-timers")]!;

test("a queue timer left armed across test files is stopped and reported with the file and line that made it", () => {
  // a set and a watch of their own: the run's (the preload's) does not see these
  const set = new Set<{ stopQueue(): void }>();
  let file = "a.test.ts";
  const w = queueWatch(set, () => file);
  w.watch();
  let stopped = 0;
  const q = { stopQueue: () => void stopped++ };
  set.add(q);
  // the file that made it may keep it between its own tests (a server shared by a beforeAll)
  w.sweep();
  expect(stopped).toBe(0);
  expect(set.has(q)).toBe(true);
  file = "b.test.ts";
  const mine = { stopQueue: () => void stopped++ };
  set.add(mine);
  w.sweep();
  expect(stopped).toBe(1);
  expect([set.has(q), set.has(mine)]).toEqual([false, true]);
  const lines = w.report();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toStartWith("a.test.ts: TaskManager のキューのタイマーを 1 個止めずに終わった（shutdown() か startServer の stop() を呼ぶ）。作った行: test-preload.test.ts:");
  expect(w.report()).toEqual([]);
  // the last sweep also takes what the current file left
  w.sweep(true);
  expect(stopped).toBe(2);
  expect(w.report()).toHaveLength(1);
});

test("a TaskManager is in the armed set until its queue is stopped, and never with holdQueue", async () => {
  const { stopArmedQueues } = await import("../packages/core/src/tasks/state.ts");
  const { TaskManager } = await import("../packages/core/src/tasks/manager.ts");
  const { Db } = await import("../packages/core/src/db.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const home = mkdtempSync(join(tmpdir(), "switchboard.preload-test."));
  const db = new Db(join(home, "t.db"));
  try {
    const before = armed().size;
    const held = new TaskManager(db, new Map(), () => undefined, { holdQueue: true });
    expect(armed().size).toBe(before);
    const tm = new TaskManager(db, new Map(), () => undefined);
    expect(armed().has(tm)).toBe(true);
    await tm.shutdown();
    expect(armed().has(tm)).toBe(false);
    // the test helper: every queue a file's tests left armed, at once
    const a = new TaskManager(db, new Map(), () => undefined);
    const b = new TaskManager(db, new Map(), () => undefined);
    expect(stopArmedQueues()).toBe(2);
    expect([armed().has(a), armed().has(b)]).toEqual([false, false]);
    await held.shutdown();
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test("isolateDaemonEnv replaces the daemon's home with a temp folder and drops the db and supervised variables", () => {
  const env: Record<string, string | undefined> = { SWITCHBOARD_HOME: "/home/someone/.switchboard", SWITCHBOARD_DB: "/home/someone/.switchboard/x.db", SWITCHBOARD_SUPERVISED: "1", KEEP: "1" };
  const home = isolateDaemonEnv(env);
  try {
    expect(env.SWITCHBOARD_HOME).toBe(home);
    expect(home.startsWith(tmpdir())).toBe(true);
    expect([env.SWITCHBOARD_DB, env.SWITCHBOARD_SUPERVISED, env.KEEP]).toEqual([undefined, undefined, "1"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a test that forgets the home opens a temp db, and so does a child started with the process env", async () => {
  expect(process.env.SWITCHBOARD_SUPERVISED).toBeUndefined();
  expect(process.env.SWITCHBOARD_DB).toBeUndefined();
  expect(loadConfig(process.env).dbPath.startsWith(tmpdir())).toBe(true);
  const p = Bun.spawn([process.execPath, "-e", "console.log(process.env.SWITCHBOARD_HOME)"], { env: { ...process.env }, stdout: "pipe" });
  expect((await new Response(p.stdout).text()).trim()).toBe(process.env.SWITCHBOARD_HOME!);
});
