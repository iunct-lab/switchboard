import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countsAsUnread, type AgentEvent, type Task } from "@switchboard/protocol";
import { Db } from "./db.ts";
import { conductorRead } from "./server/conductor.ts";

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "switchboard-conductor-read-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const task = (d: Db, id: string, origin: Task["origin"]) => d.insertTask({ id, workspaceId: null, title: id, runner: "claude", cwd: "/work/app", scope: ["/work/app"], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin, resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1, createdAt: 1, updatedAt: 1 });
/** As a database of the release before the read position was kept, opened again by this one. */
const upgraded = (path: string) => {
  const raw = new Database(path);
  raw.exec("DELETE FROM settings WHERE key = 'conductor.readSeq'; PRAGMA user_version = 12");
  raw.close();
  return new Db(path);
};

const said: AgentEvent = { t: "message.delta", role: "user", text: "x" };
const ended: AgentEvent = { t: "session.end", status: "ok" };

test("the query counts the kinds countsAsUnread names, kinds added later included", () => {
  const d = new Db(join(dir, "db.sqlite"));
  task(d, "t_conductor", "conductor");
  const kinds = [said, ended, { t: "conduct.cut", by: "person", exchanges: 0 }, { t: "conduct.result", op: "answer", ok: true, text: "x" }, { t: "conduct.later" }, { t: "status", text: "session.end" }, { t: "usage" }] as AgentEvent[];
  for (const ev of kinds) {
    const { seq } = d.appendEvent("t_conductor", ev);
    expect(d.unreadSince("t_conductor", seq - 1), ev.t).toBe(countsAsUnread(ev) ? 1 : 0);
  }
  d.close();
});

test("conductor-read migration: the conversation that was there starts read, what comes after is unread, and one made later starts at 0", () => {
  const path = join(dir, "db.sqlite");
  const first = new Db(path);
  task(first, "t_conductor", "conductor");
  for (const ev of [said, ended, said, ended]) first.appendEvent("t_conductor", ev);
  first.close();
  const moved = upgraded(path);
  expect(conductorRead({ db: moved })).toEqual({ taskId: "t_conductor", readSeq: 4, unread: 0 });
  moved.appendEvent("t_conductor", ended);
  expect(conductorRead({ db: moved })).toEqual({ taskId: "t_conductor", readSeq: 4, unread: 1 });
  moved.close();
  // none yet at the upgrade: opening again once there is one marks nothing of it as read
  const other = join(dir, "none.sqlite");
  new Db(other).close();
  const none = upgraded(other);
  expect(conductorRead({ db: none })).toEqual({ taskId: null, readSeq: 0, unread: 0 });
  task(none, "t_conductor", "conductor");
  none.appendEvent("t_conductor", ended);
  none.close();
  const again = new Db(other);
  expect(conductorRead({ db: again })).toEqual({ taskId: "t_conductor", readSeq: 0, unread: 1 });
  again.close();
});
