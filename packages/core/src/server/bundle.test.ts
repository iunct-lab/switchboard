// The functions of a bundle's hold, called with a context made by hand: no daemon, port or runner.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Db } from "../db.ts";
import { Scheduler } from "../scheduler.ts";
import type { TaskManager } from "../tasks/manager.ts";
import { BUNDLE_HOLD_KEY, type Workspace } from "@switchboard/protocol";
import { migration } from "../db/migrations/0065-bundle-hold-promotion.ts";
import { bundleHold, bundlePromotionHold, holdForBundle, releaseBundle } from "./bundle.ts";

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

const add = (title: string, enabled = true) => scheduler.create({ title, cron: "0 3 * * *", workspaceId: wsId, runner: "claude", prompt: "p", enabled });
const enabledOf = () => Object.fromEntries(scheduler.list().map((s) => [s.title, s.enabled]));

describe("a bundle's hold without a server", () => {
  test("the meta workspace's hold stops every enabled schedule and holds promotion", () => {
    const a = add("a");
    add("off", false);
    const c = add("c");
    const hold = holdForBundle({ db, scheduler }, "tsk_1", "abc123", meta);
    expect(hold).toMatchObject({ taskId: "tsk_1", base: "abc123", schedules: [a.id, c.id], promotion: true });
    expect(bundlePromotionHold({ db })).toEqual(hold);
    expect(enabledOf()).toEqual({ a: false, off: false, c: false });
    expect(bundleHold({ db })).toEqual(hold);
    expect(db.getSetting<unknown>(BUNDLE_HOLD_KEY, null)).toEqual(hold);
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
    expect(releaseBundle({ db, scheduler })).toEqual({ released: true, restored: [d.id] });
    expect(enabledOf()).toEqual({ a: true, off: false, d: true, later: false });
    expect(bundleHold({ db })).toBeNull();
  });

  test("a second release does nothing", () => {
    add("a");
    holdForBundle({ db, scheduler }, "tsk_1", null, meta);
    expect(releaseBundle({ db, scheduler }).released).toBe(true);
    // turned off by the person after the release: a second release must not turn it back on
    scheduler.update(scheduler.list()[0]!.id, { enabled: false });
    expect(releaseBundle({ db, scheduler })).toEqual({ released: false, restored: [] });
    expect(enabledOf()).toEqual({ a: false });
  });

  test("a second hold throws", () => {
    add("a");
    holdForBundle({ db, scheduler }, "tsk_1", null, meta);
    expect(() => holdForBundle({ db, scheduler }, "tsk_2", null, meta)).toThrow(/tsk_1/);
    expect(bundleHold({ db })?.taskId).toBe("tsk_1");
  });

  test("an unreadable record holds promotion, and its release turns nothing on", () => {
    add("off", false);
    db.setSetting(BUNDLE_HOLD_KEY, { taskId: "tsk_1" });
    expect(bundleHold({ db })).toEqual({ taskId: "不明", since: 0, schedules: [], base: null, promotion: true });
    expect(bundlePromotionHold({ db })?.taskId).toBe("不明");
    expect(releaseBundle({ db, scheduler })).toEqual({ released: true, restored: [] });
    expect(bundleHold({ db })).toBeNull();
    expect(enabledOf()).toEqual({ off: false });
  });

  test("a hold for another workspace stops only that workspace's enabled schedules and does not hold promotion", () => {
    mkdirSync(join(home, "o"));
    const other = db.upsertWorkspace({ name: "o", path: join(home, "o"), kind: "repo" });
    const mine = add("mine");
    const theirs = scheduler.create({ title: "theirs", cron: "0 3 * * *", workspaceId: other.id, runner: "claude", prompt: "p", enabled: true });
    scheduler.create({ title: "theirs-off", cron: "0 3 * * *", workspaceId: other.id, runner: "claude", prompt: "p", enabled: false });
    const hold = holdForBundle({ db, scheduler }, "tsk_1", null, other);
    expect(hold).toMatchObject({ schedules: [theirs.id], promotion: false });
    expect(enabledOf()).toEqual({ mine: true, theirs: false, "theirs-off": false });
    expect(bundleHold({ db })).toEqual(hold);
    expect(bundlePromotionHold({ db })).toBeNull();
    expect(releaseBundle({ db, scheduler })).toEqual({ released: true, restored: [theirs.id] });
    expect(enabledOf()).toEqual({ mine: true, theirs: true, "theirs-off": false });
    expect(mine.enabled).toBe(true);
  });

  test("migration: bundle.hold without promotion becomes promotion: true; null and a record with promotion stay", () => {
    const raw = (db as unknown as { sqlite: import("bun:sqlite").Database }).sqlite;
    const put = (v: unknown) => raw.query("INSERT OR REPLACE INTO settings (key, json) VALUES (?, ?)").run(BUNDLE_HOLD_KEY, JSON.stringify(v));
    const old = { taskId: "tsk_1", since: 5, schedules: ["a"], base: null };
    put(old);
    migration.run(raw, () => new Set());
    expect(db.getSetting<unknown>(BUNDLE_HOLD_KEY, null)).toEqual({ ...old, promotion: true });
    put({ ...old, promotion: false });
    migration.run(raw, () => new Set());
    expect(db.getSetting<unknown>(BUNDLE_HOLD_KEY, null)).toEqual({ ...old, promotion: false });
    put(null);
    migration.run(raw, () => new Set());
    expect(db.getSetting<unknown>(BUNDLE_HOLD_KEY, null)).toBeNull();
  });
});
