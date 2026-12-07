// test-reads: packages/core/src/server/helpers.ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { loadConfig } from "./config.ts";
import { Db } from "./db.ts";
import { fakeAdapter, NO_GH, NO_HISTORY, SCRIPT, startServer } from "./api-test-harness.ts";

// A daemon's child (a Task or a job) that starts a server must not open the daemon's own database.

const MARKS = ["SWITCHBOARD_DAEMON_HOME", "SWITCHBOARD_DAEMON_DB", "SWITCHBOARD_TASK_ID"] as const;
let root: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "switchboard-test-dbguard-"));
  saved = Object.fromEntries(MARKS.map((k) => [k, process.env[k]]));
  for (const k of MARKS) delete process.env[k];
});
afterEach(() => {
  for (const k of MARKS) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  rmSync(root, { recursive: true, force: true });
});

const start = (home: string, env: Record<string, string> = {}) => startServer(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_PORT: "0", ...NO_HISTORY, ...env }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH });
const makeHome = (name: string) => {
  const home = join(root, name);
  mkdirSync(home, { recursive: true });
  new Db(join(home, "switchboard.db")).close();
  return home;
};

describe("startServer under a running daemon's mark", () => {
  test("the daemon's own database, even through a symlinked home, is refused before anything is written", async () => {
    const daemonHome = makeHome("daemon");
    const link = join(root, "link");
    symlinkSync(daemonHome, link);
    process.env.SWITCHBOARD_DAEMON_HOME = daemonHome;
    const file = join(daemonHome, "switchboard.db");
    const before = statSync(file);
    await expect(start(link)).rejects.toThrow("running daemon");
    const after = statSync(file);
    expect(after.mtimeMs).toBe(before.mtimeMs);
    expect(after.size).toBe(before.size);
    expect(existsSync(`${file}-wal`) ? statSync(`${file}-wal`).size : 0).toBe(0);
  });

  test("a Task's start on a relative path to the daemon's database is refused", async () => {
    const daemonHome = makeHome("daemon");
    process.env.SWITCHBOARD_DAEMON_HOME = daemonHome;
    process.env.SWITCHBOARD_TASK_ID = "task_guard";
    const file = join(daemonHome, "switchboard.db");
    const before = statSync(file);
    await expect(start(makeHome("other"), { SWITCHBOARD_DB: relative(process.cwd(), file) })).rejects.toThrow("running daemon");
    expect(statSync(file).mtimeMs).toBe(before.mtimeMs);
  });

  test("a daemon database moved out of the home (SWITCHBOARD_DB) is refused through its own mark", async () => {
    process.env.SWITCHBOARD_DAEMON_HOME = makeHome("daemon");
    const moved = join(makeHome("data"), "switchboard.db");
    process.env.SWITCHBOARD_DAEMON_DB = moved;
    const before = statSync(moved);
    await expect(start(makeHome("other"), { SWITCHBOARD_DB: moved })).rejects.toThrow("running daemon");
    expect(statSync(moved).mtimeMs).toBe(before.mtimeMs);
  });

  test("a copy in another home starts and stops", async () => {
    process.env.SWITCHBOARD_DAEMON_HOME = makeHome("daemon");
    const core = await start(makeHome("copy"));
    await core.stop();
  });

  test("without the mark the same home starts", async () => {
    delete process.env.SWITCHBOARD_DAEMON_HOME;
    const core = await start(makeHome("daemon"));
    await core.stop();
  });
});
