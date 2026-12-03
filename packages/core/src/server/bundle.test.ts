// The functions of a bundle's hold, called with a context made by hand: no daemon, port or runner.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "../db.ts";
import { Scheduler } from "../scheduler.ts";
import type { TaskManager } from "../tasks/manager.ts";
import { BUNDLE_HOLDS_KEY, type Workspace } from "@switchboard/protocol";
import { migration } from "../db/migrations/0068-bundle-holds.ts";
import { bundleHolds, bundlePromotionHold, holdForBundle, releaseBundle } from "./bundle.ts";

let home: string;
let db: Db;
let scheduler: Scheduler;
let wsId: string;
let meta: Workspace;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "switchboard-test-bundle-"));
  db = new Db(join(home, "db.sqlite"));
  scheduler = new Scheduler(db, {} as TaskManager);
  meta = db.upsertWorkspace({ name: "w", path: home, kind: "meta" });
  wsId = meta.id;
});
afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

const add = (title: string, enabled = true, workspaceId = wsId) => scheduler.create({ title, cron: "0 3 * * *", workspaceId, runner: "claude", prompt: "p", enabled });
const enabledOf = () => Object.fromEntries(scheduler.list().map((s) => [s.title, s.enabled]));

const repo = (name: string) => {
  mkdirSync(join(home, name));
  return db.upsertWorkspace({ name, path: join(home, name), kind: "repo" });
};
const putRaw = (key: string, v: unknown) => (db as unknown as { sqlite: import("bun:sqlite").Database }).sqlite.query("INSERT OR REPLACE INTO settings (key, json) VALUES (?, ?)").run(key, JSON.stringify(v));

describe("a bundle's hold without a server", () => {
  test("the meta workspace's hold stops every enabled schedule and holds promotion", () => {
    const a = add("a");
    add("off", false);
    const c = add("c");
    const hold = holdForBundle({ db, scheduler }, "tsk_1", "abc123", meta);
    expect(hold).toMatchObject({ taskId: "tsk_1", workspaceId: meta.id, base: "abc123", schedules: [a.id, c.id], promotion: true });
    expect(bundlePromotionHold({ db })).toEqual(hold);
    expect(enabledOf()).toEqual({ a: false, off: false, c: false });
    expect(bundleHolds({ db })).toEqual([hold]);
    expect(db.getSetting<unknown>(BUNDLE_HOLDS_KEY, null)).toEqual([hold]);
  });

  test("release restores only the held schedules", () => {
    const a = add("a");
    const b = add("b");
    add("off", false);
    const d = add("d");
    holdForBundle({ db, scheduler }, "tsk_1", null, meta);
    // meanwhile the person turned `a` on again, deleted `b`, and a schedule made later stays as it is
    scheduler.update(a.id, { enabled: true });
    db.deleteSchedule(b.id);
    add("later", false);
    expect(releaseBundle({ db, scheduler }, "tsk_1")).toEqual({ released: true, restored: [d.id] });
    expect(enabledOf()).toEqual({ a: true, off: false, d: true, later: false });
    expect(bundleHolds({ db })).toEqual([]);
  });

  test("a second release does nothing, and a Task without a hold releases nothing", () => {
    add("a");
    holdForBundle({ db, scheduler }, "tsk_1", null, meta);
    expect(releaseBundle({ db, scheduler }, "tsk_other")).toEqual({ released: false, restored: [] });
    expect(bundleHolds({ db })).toHaveLength(1);
    expect(releaseBundle({ db, scheduler }, "tsk_1").released).toBe(true);
    // turned off by the person after the release: a second release must not turn it back on
    scheduler.update(scheduler.list()[0]!.id, { enabled: false });
    expect(releaseBundle({ db, scheduler }, "tsk_1")).toEqual({ released: false, restored: [] });
    expect(enabledOf()).toEqual({ a: false });
  });

  test("a second hold in the same workspace throws; another workspace's stands beside it", () => {
    add("a");
    const o = repo("o");
    holdForBundle({ db, scheduler }, "tsk_1", null, meta);
    expect(() => holdForBundle({ db, scheduler }, "tsk_2", null, meta)).toThrow(/tsk_1/);
    holdForBundle({ db, scheduler }, "tsk_3", null, o);
    expect(bundleHolds({ db }).map((h) => h.taskId)).toEqual(["tsk_1", "tsk_3"]);
  });

  test("an unreadable record holds promotion and refuses every workspace, and its release turns nothing on", () => {
    add("off", false);
    putRaw(BUNDLE_HOLDS_KEY, [{ taskId: "tsk_1" }]);
    const unreadable = { taskId: "不明", workspaceId: "不明", since: 0, schedules: [], base: null, promotion: true };
    expect(bundleHolds({ db })).toEqual([unreadable]);
    expect(bundlePromotionHold({ db })?.taskId).toBe("不明");
    expect(() => holdForBundle({ db, scheduler }, "tsk_2", null, repo("o"))).toThrow(/不明/);
    expect(releaseBundle({ db, scheduler }, "不明")).toEqual({ released: true, restored: [] });
    expect(bundleHolds({ db })).toEqual([]);
    expect(enabledOf()).toEqual({ off: false });
    // a value that is not a list at all is one such hold too
    putRaw(BUNDLE_HOLDS_KEY, { taskId: "tsk_1" });
    expect(bundleHolds({ db })).toEqual([unreadable]);
  });

  test("a hold for another workspace stops only that workspace's enabled schedules and does not hold promotion", () => {
    const other = repo("o");
    const mine = add("mine");
    const theirs = add("theirs", true, other.id);
    add("theirs-off", false, other.id);
    const hold = holdForBundle({ db, scheduler }, "tsk_1", null, other);
    expect(hold).toMatchObject({ schedules: [theirs.id], workspaceId: other.id, promotion: false });
    expect(enabledOf()).toEqual({ mine: true, theirs: false, "theirs-off": false });
    expect(bundleHolds({ db })).toEqual([hold]);
    expect(bundlePromotionHold({ db })).toBeNull();
    expect(releaseBundle({ db, scheduler }, "tsk_1")).toEqual({ released: true, restored: [theirs.id] });
    expect(enabledOf()).toEqual({ mine: true, theirs: true, "theirs-off": false });
    expect(mine.enabled).toBe(true);
  });

  test("two holds on the same schedule: releasing one leaves it off until the other is released, whichever began first", () => {
    for (const first of ["repo", "meta"] as const) {
      const other = repo(`o-${first}`);
      const shared = add(`shared-${first}`, true, other.id);
      const own = add(`own-${first}`);
      const order = first === "repo" ? [other, meta] : [meta, other];
      holdForBundle({ db, scheduler }, "tsk_a", null, order[0]!);
      holdForBundle({ db, scheduler }, "tsk_b", null, order[1]!);
      // both hold `shared` (the later one sees it already off) and the meta's holds `own` too
      const [a, b] = bundleHolds({ db });
      expect(a!.schedules).toContain(shared.id);
      expect(b!.schedules).toContain(shared.id);
      const metaTask = first === "repo" ? "tsk_b" : "tsk_a";
      const repoTask = first === "repo" ? "tsk_a" : "tsk_b";
      expect(releaseBundle({ db, scheduler }, repoTask).restored).toEqual([]);
      expect(scheduler.list().find((s) => s.id === shared.id)?.enabled).toBe(false);
      expect(releaseBundle({ db, scheduler }, metaTask).restored).toEqual(expect.arrayContaining([shared.id, own.id]));
      expect(scheduler.list().filter((s) => [shared.id, own.id].includes(s.id)).every((s) => s.enabled)).toBe(true);
    }
  });

  test("a schedule the person turns on during two holds, or deletes, is not touched by the releases", () => {
    const other = repo("o");
    const shared = add("shared", true, other.id);
    const gone = add("gone", true, other.id);
    holdForBundle({ db, scheduler }, "tsk_a", null, other);
    holdForBundle({ db, scheduler }, "tsk_b", null, meta);
    scheduler.update(shared.id, { enabled: true });
    db.deleteSchedule(gone.id);
    expect(releaseBundle({ db, scheduler }, "tsk_a").restored).toEqual([]);
    expect(releaseBundle({ db, scheduler }, "tsk_b").restored).toEqual([]);
    expect(enabledOf()).toEqual({ shared: true });
  });

  test("migration: bundle.hold becomes a one-element bundle.holds with the Task's workspace; null leaves an empty list; the old row is left (an older release reads it)", () => {
    const old = { taskId: "tsk_1", since: 5, schedules: ["a"], base: null, promotion: true };
    const sqlite = (db as unknown as { sqlite: import("bun:sqlite").Database }).sqlite;
    const run = (v: unknown) => {
      sqlite.query("DELETE FROM settings WHERE key = ?").run(BUNDLE_HOLDS_KEY); // each case starts from a database that has not moved yet
      putRaw("bundle.hold", v);
      migration.run((db as unknown as { sqlite: import("bun:sqlite").Database }).sqlite, () => new Set());
      return db.getSetting<unknown>(BUNDLE_HOLDS_KEY, null);
    };
    // a Task that exists gives its workspace; one that does not gives 不明
    const at = Date.now();
    db.insertTask({ id: "tsk_1", workspaceId: meta.id, title: "t", stage: null, runner: "claude", cwd: home, scope: [home], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", shadowStopped: false, workspaceReason: null, outcome: "unknown", titlePending: false, statusAt: at, createdAt: at, updatedAt: at } as never);
    expect(run(old)).toEqual([{ ...old, workspaceId: meta.id }]);
    expect(run({ ...old, taskId: "tsk_gone" })).toEqual([{ ...old, taskId: "tsk_gone", workspaceId: "不明" }]);
    expect(run("garbage")).toEqual(["garbage"]);
    expect(run(null)).toEqual([]);
    // what moved is read as a hold of the same bundle: the same workspace is refused
    expect(run(old)).toHaveLength(1);
    expect(() => holdForBundle({ db, scheduler }, "tsk_2", null, meta)).toThrow(/tsk_1/);
    // and a record that cannot be read still holds promotion
    run("garbage");
    expect(bundlePromotionHold({ db })?.taskId).toBe("不明");
  });

  test("migration: once bundle.holds is there, opening the database again does not write the old row over it", () => {
    const path = join(home, "reopen.sqlite");
    const first = new Db(path);
    (first as unknown as { sqlite: import("bun:sqlite").Database }).sqlite.query("INSERT OR REPLACE INTO settings (key, json) VALUES ('bundle.hold', ?)").run(JSON.stringify({ taskId: "tsk_old", since: 1, schedules: [], base: null, promotion: true }));
    first.close();
    // the next start moves it once
    const moved = new Db(path);
    expect(bundleHolds({ db: moved }).map((h) => h.taskId)).toEqual(["tsk_old"]);
    // released, then a new hold made: neither comes undone on the start after
    const fresh = { taskId: "tsk_new", workspaceId: "ws_x", since: 2, schedules: ["a"], base: null, promotion: true };
    moved.setSetting(BUNDLE_HOLDS_KEY, [fresh]);
    moved.close();
    const again = new Db(path);
    expect(bundleHolds({ db: again })).toEqual([fresh]);
    again.setSetting(BUNDLE_HOLDS_KEY, []);
    again.close();
    const last = new Db(path);
    expect(bundleHolds({ db: last })).toEqual([]);
    last.close();
  });
});
