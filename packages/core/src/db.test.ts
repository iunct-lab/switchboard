// test-reads: packages/core/src/db/migrations/
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import type { AgentEvent, BacklogIssueData, BacklogRepositoryKey, Task } from "@switchboard/protocol";
import { InvalidTaskOutcomeError } from "./task-status.ts";
import { abortOrphanedTasks, copyRoom, createdIssuesOf, createdPullsOf, Db, deferredOf, schemaLevel, DEFERRED_WORDS, eventsByPrefixSql, EVENTS_PAGE_MAX, issuesInText, needsMigration, scheduledIssuesSince, sizeClass, snapshotBeforeMigrate, type BacklogSnapshotEntry, type NewBacklogOperation } from "./db.ts";
import { FIRST_SAY_SQL, permissionEventsSql } from "./db/events.ts";
import { sessionStartTasksSql } from "./db/tasks.ts";
import { MIGRATIONS } from "./db/migrations/index.ts";
import { columnsOf } from "./db/migrate.ts";
import { SCHEMA } from "./db/schema.ts";
import { delegatedNote, ruleMetrics } from "./evals.ts";
import { readPolicies } from "./policies.ts";
import { backlogFieldValue, conflictRevision } from "./backlog-merge.ts";

// The stored backlog: records per repository, kept across a restart and a backup.

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard-db-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const A: BacklogRepositoryKey = { service: "github", host: "github.com", repository: "acme/app" };
const B: BacklogRepositoryKey = { service: "github", host: "github.com", repository: "acme/tool" };

const issue = (over: Partial<BacklogIssueData> = {}): BacklogIssueData => ({
  number: 12, title: "PBI: stored", url: "https://github.com/acme/app/issues/12", state: "OPEN", stateReason: null, body: "## ユーザーストーリー\n本文",
  labels: ["type:pbi", "needs-decision"], milestone: "Phase 2 — 同期", parent: 3, subIssues: [20, 21],
  createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z", closedAt: null, ...over,
});

/** An Issue with one comment and its Project item: everything one import stores for it. */
const entries = (data: BacklogIssueData, id = "I_12"): BacklogSnapshotEntry[] => [
  { objectKind: "issue", externalId: id, remote: data, fetchState: "fetched" },
  { objectKind: "comment", externalId: `${id}_c1`, remote: { issue: data.number, body: "## 回答\nA", createdAt: "2026-10-02T01:00:00Z" }, fetchState: "fetched" },
  { objectKind: "project-item", externalId: `${id}_p`, remote: { issue: data.number, owner: "acme", project: 1, fields: { Status: "Ready", Priority: "P1", "Story Points": 5, Phase: null } }, fetchState: "fetched" },
];

const remotes = (db: Db, repo: BacklogRepositoryKey) => db.listBacklogRecords(repo).map((r) => ({ kind: r.objectKind, id: r.externalId, remote: r.remote, state: r.fetchState }));

test("an import keeps every attribute, per repository: the same Issue number of two repositories does not mix", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: "c1", syncedAt: 1000 });
  db.putBacklogSnapshot(B, { records: entries(issue({ title: "other", url: "https://github.com/acme/tool/issues/12", labels: [] }), "I_other"), cursor: "c2", syncedAt: 2000 });

  expect(db.listBacklogRecords(A, "issue").map((r) => r.remote)).toEqual([issue()]);
  expect(db.listBacklogRecords(B, "issue").map((r) => (r.remote as BacklogIssueData).title)).toEqual(["other"]);
  expect(remotes(db, A).map((r) => r.id)).toEqual(["I_12_c1", "I_12", "I_12_p"]);
  expect(db.getBacklogRecord({ ...A, objectKind: "project-item", externalId: "I_12_p" })).toEqual({
    ...A, objectKind: "project-item", externalId: "I_12_p", remote: { issue: 12, owner: "acme", project: 1, fields: { Status: "Ready", Priority: "P1", "Story Points": 5, Phase: null } },
    base: { issue: 12, owner: "acme", project: 1, fields: { Status: "Ready", Priority: "P1", "Story Points": 5, Phase: null } }, local: null, fetchedAt: 1000, fetchState: "fetched",
  });
  expect(db.getBacklogRecord({ ...B, objectKind: "issue", externalId: "I_12" })).toBeNull();
  expect(db.getBacklogRepository(A)).toEqual({ ...A, cursor: "c1", lastSuccessfulSync: 1000, retryAt: null });
  expect(db.getBacklogRepository(B)).toEqual({ ...B, cursor: "c2", lastSuccessfulSync: 2000, retryAt: null });
  db.close();
});

test("close and reopen are stored as they are, and every attribute survives reopening the database", () => {
  const path = join(dir, "switchboard.db");
  let db = new Db(path);
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  db.putBacklogSnapshot(A, { records: entries(issue({ state: "CLOSED", updatedAt: "2026-10-03T00:00:00Z" })), cursor: null, syncedAt: 2000 });
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_12" })?.remote).toEqual(issue({ state: "CLOSED", updatedAt: "2026-10-03T00:00:00Z" }));
  db.putBacklogSnapshot(A, { records: entries(issue({ updatedAt: "2026-10-04T00:00:00Z" })), cursor: null, syncedAt: 3000 });
  const before = db.listBacklogRecords(A);
  db.close();

  db = new Db(path);
  expect(db.listBacklogRecords(A)).toEqual(before);
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_12" })).toMatchObject({ remote: issue({ updatedAt: "2026-10-04T00:00:00Z" }), fetchedAt: 3000 });
  db.close();
});

test("a new database file starts with the current schema and the connection settings, empty and independent of the next one", () => {
  const first = new Db(join(dir, "first.db"));
  const second = new Db(join(dir, "second.db"));
  first.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  expect(second.listBacklogRecords(A)).toEqual([]);
  expect(first.sqlite.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
  expect(first.sqlite.query("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
  expect(first.sqlite.query("PRAGMA foreign_keys").get()).toEqual({ foreign_keys: 1 });
  expect(second.sqlite.query("SELECT count(*) AS n FROM tasks").get()).toEqual({ n: 0 });
  first.close();
  second.close();
  expect(needsMigration(join(dir, "first.db"))).toBe(false);
  expect(needsMigration(join(dir, "second.db"))).toBe(false);
  expect(readdirSync(dir).filter((f) => f.includes(".new-"))).toEqual([]);
  expect(statSync(join(dir, "first.db")).mode & 0o777).toBe(0o644 & ~process.umask());
});

test("a record not read keeps what it had and says why; one never read says unfetched with no value", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: "c1", syncedAt: 1000 });
  db.putBacklogSnapshot(A, {
    records: [
      { objectKind: "issue", externalId: "I_12", remote: null, fetchState: "forbidden" },
      { objectKind: "comment", externalId: "I_12_c1", remote: null, fetchState: "unavailable" },
      { objectKind: "issue", externalId: "I_99", remote: null, fetchState: "unfetched" },
    ],
    cursor: "c2",
    syncedAt: 2000,
  });
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_12" })).toMatchObject({ remote: issue(), fetchedAt: 1000, fetchState: "forbidden" });
  expect(db.getBacklogRecord({ ...A, objectKind: "comment", externalId: "I_12_c1" })).toMatchObject({ remote: { body: "## 回答\nA" }, fetchState: "unavailable" });
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_99" })).toMatchObject({ remote: null, base: null, fetchedAt: null, fetchState: "unfetched" });
  db.close();
});

test("an import that fails half-way stores nothing: the records and the sync state stay as the last complete one left them", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: "c1", syncedAt: 1000 });
  const before = db.listBacklogRecords(A);
  const broken = [...entries(issue({ title: "changed" })), { objectKind: "issue", externalId: "I_13", remote: null, fetchState: "fetched" } as BacklogSnapshotEntry];
  expect(() => db.putBacklogSnapshot(A, { records: broken, cursor: "c2", syncedAt: 2000 })).toThrow("has no value");
  expect(db.listBacklogRecords(A)).toEqual(before);
  expect(db.getBacklogRepository(A)).toMatchObject({ cursor: "c1", lastSuccessfulSync: 1000 });

  db.setBacklogRetryAt(A, 5000);
  expect(db.getBacklogRepository(A)).toEqual({ ...A, cursor: "c1", lastSuccessfulSync: 1000, retryAt: 5000 });
  db.putBacklogSnapshot(A, { records: [], cursor: "c3", syncedAt: 6000 });
  expect(db.getBacklogRepository(A)).toEqual({ ...A, cursor: "c3", lastSuccessfulSync: 6000, retryAt: null });
  db.close();
});

test("an import does not move the base of a record with an edit waiting to be sent", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  db.applyBacklogEdit(A, { records: [{ objectKind: "issue", externalId: "I_12", local: issue({ title: "edited here" }) }], operations: [{ issue: "I_12", targetKind: "issue", target: "I_12", kind: "set", field: "title", payload: "edited here", base: "PBI: stored" }] });
  db.putBacklogSnapshot(A, { records: entries(issue({ title: "edited there" })), cursor: null, syncedAt: 2000 });
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_12" })).toMatchObject({ remote: { title: "edited there" }, base: { title: "PBI: stored" }, local: { title: "edited here" } });
  db.close();
});

test("putBacklogSnapshot: a write that throws midway keeps the stored values and the next import catches up", () => {
  const path = join(dir, "switchboard.db");
  let db = new Db(path);
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: "c1", syncedAt: 1000 });
  db.applyBacklogEdit(A, { records: [{ objectKind: "issue", externalId: "I_12", local: issue({ title: "edited here" }) }], operations: [{ issue: "I_12", targetKind: "issue", target: "I_12", kind: "set", field: "title", payload: "edited here", base: "PBI: stored" }] });
  const before = db.listBacklogRecords(A);
  const moved = issue({ updatedAt: "2026-10-05T00:00:00Z" });
  // the bad record sits between good ones: what came before it in the same write must not stay either
  const [first, ...rest] = entries(moved);
  const broken = [first!, { objectKind: "issue", externalId: "I_13", remote: null, fetchState: "fetched" } as BacklogSnapshotEntry, ...rest];
  expect(() => db.putBacklogSnapshot(A, { records: broken, cursor: "c2", syncedAt: 2000 })).toThrow("has no value");
  expect(db.listBacklogRecords(A)).toEqual(before);
  expect(db.getBacklogRepository(A)).toEqual({ ...A, cursor: "c1", lastSuccessfulSync: 1000, retryAt: null });
  db.close();

  // the daemon stopped there; the next start opens the same file and imports again
  db = new Db(path);
  expect(db.listBacklogRecords(A)).toEqual(before);
  db.putBacklogSnapshot(A, { records: entries(moved), cursor: "c2", syncedAt: 2000 });
  expect(db.getBacklogRepository(A)).toEqual({ ...A, cursor: "c2", lastSuccessfulSync: 2000, retryAt: null });
  expect(remotes(db, A).map((r) => [r.id, r.state])).toEqual([["I_12_c1", "fetched"], ["I_12", "fetched"], ["I_12_p", "fetched"]]);
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_12" })).toMatchObject({ remote: moved, base: issue(), local: issue({ title: "edited here", updatedAt: "2026-10-05T00:00:00Z" }), fetchedAt: 2000 });
  db.close();
});

test("the backlog operations are found by their target", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const sqlite = new Database(path, { readonly: true });
  expect(sqlite.query("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'backlog_operations_target'").get()).toEqual({ name: "backlog_operations_target" });
  // the same SELECT an import runs for every record it read (mergeBacklogRecord)
  const plan = sqlite
    .query("EXPLAIN QUERY PLAN SELECT * FROM backlog_operations WHERE service = ? AND host = ? AND repository = ? AND target_kind = ? AND target = ? AND kind = 'set' AND status != 'done' ORDER BY seq")
    .all("github", "github.com", "acme/app", "issue", "I_12") as Array<{ detail: string }>;
  expect(plan.map((p) => p.detail).join("\n")).toContain("USING INDEX backlog_operations_target");
  sqlite.close();
});

test("a backup (snapshotTo) restores the stored backlog and the sync state", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: "c1", syncedAt: 1000 });
  db.putBacklogSnapshot(B, { records: entries(issue({ labels: [] }), "I_b"), cursor: "c2", syncedAt: 2000 });
  db.snapshotTo(join(dir, "backup.db"));
  const restored = new Db(join(dir, "backup.db"));
  for (const repo of [A, B]) {
    expect(restored.listBacklogRecords(repo)).toEqual(db.listBacklogRecords(repo));
    expect(restored.getBacklogRepository(repo)).toEqual(db.getBacklogRepository(repo));
  }
  restored.close();
  db.close();
});

test("a database from before the backlog import gains the backlog tables and keeps its rows", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  raw.exec("DROP TABLE backlog_records; DROP TABLE backlog_repositories; DROP TABLE backlog_operations");
  raw.query("INSERT INTO settings (key, json) VALUES ('k', '{\"a\":1}')").run();
  raw.close();

  const db = new Db(path);
  expect(db.sqlite.query("SELECT json FROM settings WHERE key = 'k'").get()).toEqual({ json: '{"a":1}' });
  expect(db.listBacklogRecords(A)).toEqual([]);
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  expect(db.listBacklogRecords(A)).toHaveLength(3);
  expect(db.listPendingBacklogOperations()).toEqual([]);
  db.close();
});

test("a pull request stored before the PR's closes were kept reads as closing nothing; one with closes keeps them", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  const put = raw.query("INSERT INTO backlog_records (service, host, repository, object_kind, external_id, remote, base, local, fetched_at, fetch_state) VALUES ('github', 'github.com', 'acme/app', ?, ?, ?, ?, NULL, 1000, 'fetched')");
  put.run("pull-request", "PR_40", '{"number":40,"state":"OPEN","isDraft":false,"labels":[],"updatedAt":"x","files":[]}', '{"number":40,"state":"OPEN","isDraft":false,"labels":[],"updatedAt":"x","files":[]}');
  put.run("pull-request", "PR_41", '{"number":41,"state":"OPEN","isDraft":false,"labels":[],"closes":[7],"updatedAt":"x","files":[]}', null);
  raw.close();

  const db = new Db(path);
  const byId = Object.fromEntries(db.listBacklogRecords(A).map((r) => [r.externalId, r]));
  expect(byId.PR_40).toMatchObject({ remote: { number: 40, closes: [] }, base: { number: 40, closes: [] }, local: null });
  expect(byId.PR_41).toMatchObject({ remote: { number: 41, closes: [7] }, base: null });
  db.close();
});

test("a pull request stored before its changed files were kept (no updatedAt / files) is dropped, so the next import reads it again", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  const put = raw.query("INSERT INTO backlog_records (service, host, repository, object_kind, external_id, remote, base, local, fetched_at, fetch_state) VALUES ('github', 'github.com', 'acme/app', 'pull-request', ?, ?, NULL, NULL, 1000, 'fetched')");
  put.run("PR_40", '{"number":40,"state":"OPEN","isDraft":false,"labels":[],"closes":[],"mergeCommit":null}');
  put.run("PR_41", '{"number":41,"state":"OPEN","isDraft":false,"labels":[],"closes":[],"mergeCommit":null,"updatedAt":"x","files":["a.ts"]}');
  raw.close();
  const db = new Db(path);
  expect(db.listBacklogRecords(A).map((r) => r.externalId)).toEqual(["PR_41"]);
  db.close();
});

test("migration: a local change stored before reviewedHead existed gains reviewedHead as null, once; one with it keeps it", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  const put = raw.query("INSERT INTO backlog_records (service, host, repository, object_kind, external_id, remote, base, local, fetched_at, fetch_state) VALUES ('github', 'github.com', 'acme/app', 'issue', ?, ?, ?, ?, 1000, 'fetched')");
  const issue = (n: number, change: string) => `{"number":${n},"title":"t","url":"","state":"CLOSED","stateReason":null,"body":"","labels":[],"milestone":null,"parent":null,"subIssues":[],"createdAt":"x","updatedAt":"x","closedAt":"x"${change}}`;
  const before = issue(2, ',"change":{"head":"sb/2-x","base":"main","mergeCommit":"m","mergedAt":"x"}');
  put.run("I_2", before, before, before);
  put.run("I_3", issue(3, ',"change":{"head":"sb/3-x","base":"main","mergeCommit":"m","mergedAt":"x","reviewedHead":"r"}'), null, null);
  put.run("I_4", issue(4, ""), null, null);
  raw.close();

  const db = new Db(path);
  const byId = Object.fromEntries(db.listBacklogRecords(A).map((r) => [r.externalId, r]));
  for (const col of ["remote", "base", "local"] as const) expect((byId.I_2![col] as BacklogIssueData).change).toEqual({ head: "sb/2-x", base: "main", mergeCommit: "m", mergedAt: "x", reviewedHead: null, pr: null, reportedAt: null });
  expect((byId.I_3!.remote as BacklogIssueData).change?.reviewedHead).toBe("r");
  expect(byId.I_4!.remote).not.toHaveProperty("change"); // an Issue that is not a change gains nothing
  db.close();
});

test("migration: records stored before closedAt / mergedAt existed gain closedAt / mergedAt as null, and the next import reads every Issue again, once", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  const put = raw.query("INSERT INTO backlog_records (service, host, repository, object_kind, external_id, remote, base, local, fetched_at, fetch_state) VALUES ('github', 'github.com', 'acme/app', ?, ?, ?, ?, NULL, 1000, 'fetched')");
  const issue = '{"number":12,"title":"t","url":"","state":"CLOSED","stateReason":"COMPLETED","body":"","labels":[],"milestone":null,"parent":null,"subIssues":[],"createdAt":"x","updatedAt":"x"}';
  const pr = '{"number":40,"state":"MERGED","isDraft":false,"labels":[],"closes":[],"mergeCommit":"m","updatedAt":"x","files":[]}';
  put.run("issue", "I_12", issue, issue);
  put.run("pull-request", "PR_40", pr, null);
  raw.query("INSERT INTO backlog_repositories (service, host, repository, cursor, last_successful_sync, retry_at) VALUES ('github', 'github.com', 'acme/app', '2026-10-01T00:00:00Z', 1000, NULL)").run();
  raw.close();

  let db = new Db(path);
  const byId = Object.fromEntries(db.listBacklogRecords(A).map((r) => [r.externalId, r]));
  expect(byId.I_12).toMatchObject({ remote: { number: 12, closedAt: null, stateReason: "COMPLETED" }, base: { closedAt: null }, local: null });
  expect(byId.PR_40).toMatchObject({ remote: { number: 40, closedAt: null, mergedAt: null, mergeCommit: "m" } });
  expect(db.getBacklogRepository(A)).toMatchObject({ cursor: null, lastSuccessfulSync: 1000 }); // the next import starts from the beginning
  db.putBacklogSnapshot(A, { records: [], cursor: "2026-10-02T00:00:00Z", syncedAt: 2000 });
  db.close();
  db = new Db(path); // once: the cursor stored after it stays
  expect(db.getBacklogRepository(A)).toMatchObject({ cursor: "2026-10-02T00:00:00Z" });
  db.close();
});

test("migration: records stored before stateReason / mergeCommit existed gain stateReason / mergeCommit as null, and the next import reads every Issue again", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  const put = raw.query("INSERT INTO backlog_records (service, host, repository, object_kind, external_id, remote, base, local, fetched_at, fetch_state) VALUES ('github', 'github.com', 'acme/app', ?, ?, ?, ?, NULL, 1000, 'fetched')");
  const issue = '{"number":12,"title":"t","url":"","state":"CLOSED","body":"","labels":[],"milestone":null,"parent":null,"subIssues":[],"createdAt":"x","updatedAt":"x"}';
  put.run("issue", "I_12", issue, issue);
  put.run("pull-request", "PR_40", '{"number":40,"state":"MERGED","isDraft":false,"labels":[],"closes":[],"updatedAt":"x","files":[]}', null);
  raw.query("INSERT INTO backlog_repositories (service, host, repository, cursor, last_successful_sync, retry_at) VALUES ('github', 'github.com', 'acme/app', '2026-10-01T00:00:00Z', 1000, NULL)").run();
  raw.close();
  // made here and not sent: only `local`; the remote records already have both fields, so only it is old
  let db = new Db(path);
  db.close();
  const old = new Database(path);
  old.query("INSERT INTO backlog_records (service, host, repository, object_kind, external_id, remote, base, local, fetched_at, fetch_state) VALUES ('github', 'github.com', 'acme/app', 'issue', 'local:x', NULL, NULL, ?, NULL, 'unfetched')").run(issue.replace('"number":12', '"number":0'));
  old.close();

  db = new Db(path);
  expect(db.listBacklogRecords(A).find((r) => r.externalId === "local:x")).toMatchObject({ local: { number: 0, stateReason: null } });
  db.close();
  db = new Db(path);
  const byId = Object.fromEntries(db.listBacklogRecords(A).map((r) => [r.externalId, r]));
  expect(byId.I_12).toMatchObject({ remote: { number: 12, stateReason: null }, base: { stateReason: null }, local: null });
  expect(byId.PR_40).toMatchObject({ remote: { number: 40, mergeCommit: null } });
  expect(db.getBacklogRepository(A)).toMatchObject({ cursor: null, lastSuccessfulSync: 1000 });
  // once: a cursor stored after it stays
  db.putBacklogSnapshot(A, { records: [], cursor: "2026-10-02T00:00:00Z", syncedAt: 2000 });
  db.close();
  db = new Db(path);
  expect(db.getBacklogRepository(A)).toMatchObject({ cursor: "2026-10-02T00:00:00Z" });
  db.close();
});

// Edits made here and the operations that send them.

const set = (field: string, value: unknown, base: unknown, issue = "I_12"): NewBacklogOperation => ({ issue, targetKind: "issue", target: issue, kind: "set", field, payload: value, base });
const comment = (body: string, issue = "I_12"): NewBacklogOperation => ({ issue, targetKind: "comment", target: `local:${body}`, kind: "comment", payload: { body } });
const ops = (db: Db, repo?: BacklogRepositoryKey) => db.listPendingBacklogOperations(repo).map((o) => [o.kind, o.field, o.payload]);

test("an edit and its operations are stored together: a failure half-way stores neither", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  const local = issue({ title: "edited here" });
  // the second operation cannot be stored (its payload is not JSON), after the record and the first one were
  expect(() => db.applyBacklogEdit(A, { records: [{ objectKind: "issue", externalId: "I_12", local }], operations: [set("title", "edited here", "PBI: stored"), set("body", 1n, "")] })).toThrow();
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_12" })?.local).toBeNull();
  expect(db.listPendingBacklogOperations()).toEqual([]);

  db.applyBacklogEdit(A, { records: [{ objectKind: "issue", externalId: "I_12", local }], operations: [set("title", "edited here", "PBI: stored")] });
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_12" })?.local).toEqual(local);
  expect(db.listPendingBacklogOperations(A)).toMatchObject([{ kind: "set", field: "title", payload: "edited here", base: "PBI: stored", status: "pending", attempt: 0, retryAt: null, remoteId: null }]);
  db.close();
});

test("the same Issue number of two repositories keeps its own operations", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.applyBacklogEdit(A, { records: [], operations: [set("title", "a", "x")] });
  db.applyBacklogEdit(B, { records: [], operations: [set("title", "b", "x")] });
  expect(ops(db, A)).toEqual([["set", "title", "a"]]);
  expect(ops(db, B)).toEqual([["set", "title", "b"]]);
  expect(ops(db)).toHaveLength(2);
  db.close();
});

test("edits of one field not sent yet become one operation with the last value; comments stay one each, in order", () => {
  const db = new Db(join(dir, "switchboard.db"));
  for (const [i, body] of ["one", "two", "three"].entries()) db.applyBacklogEdit(A, { records: [], operations: [set("body", body, i === 0 ? "orig" : "ignored")] });
  for (const body of ["c1", "c2", "c3"]) db.applyBacklogEdit(A, { records: [], operations: [comment(body)] });
  expect(ops(db)).toEqual([["set", "body", "three"], ["comment", null, { body: "c1" }], ["comment", null, { body: "c2" }], ["comment", null, { body: "c3" }]]);
  // the base stays the value the first edit was made on
  expect(db.listPendingBacklogOperations()[0]?.base).toBe("orig");
  // one already out is not changed: the next edit is its own operation
  db.setBacklogOperationResult(db.listPendingBacklogOperations()[0]!.id, { status: "sending" });
  db.applyBacklogEdit(A, { records: [], operations: [set("body", "four", "three")] });
  expect(ops(db).filter((o) => o[0] === "set")).toEqual([["set", "body", "three"], ["set", "body", "four"]]);
  db.close();
});

test("an answer is followed by its label change: a label edit queued before the answer is not moved after it", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.applyBacklogEdit(A, { records: [], operations: [set("label:needs-decision", true, false)] });
  db.applyBacklogEdit(A, { records: [], operations: [comment("## 回答\n\nA"), set("label:needs-decision", false, true)] });
  expect(ops(db)).toEqual([["set", "label:needs-decision", true], ["comment", null, { body: "## 回答\n\nA" }], ["set", "label:needs-decision", false]]);
  // a later edit of the label merges into the one after the answer
  db.applyBacklogEdit(A, { records: [], operations: [set("label:needs-decision", true, false)] });
  expect(ops(db)).toEqual([["set", "label:needs-decision", true], ["comment", null, { body: "## 回答\n\nA" }], ["set", "label:needs-decision", true]]);
  db.close();
});

test("a request out when the daemon stopped is unknown after a restart; a backup restores the edits and their operations", () => {
  const path = join(dir, "switchboard.db");
  const db = new Db(path);
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  db.applyBacklogEdit(A, { records: [{ objectKind: "issue", externalId: "I_12", local: issue({ title: "edited" }) }], operations: [set("title", "edited", "PBI: stored"), comment("c1"), comment("c2")] });
  const [first, second] = db.listPendingBacklogOperations();
  db.setBacklogOperationResult(first!.id, { status: "done" });
  db.setBacklogOperationResult(second!.id, { status: "sending", attempt: 1 });
  db.snapshotTo(join(dir, "backup.db"));
  const before = db.listPendingBacklogOperations();
  db.close();

  for (const p of [path, join(dir, "backup.db")]) {
    const reopened = new Db(p);
    // opening the file changes nothing (main.ts export opens it while the daemon runs); the sender's start does
    expect(reopened.listPendingBacklogOperations()).toEqual(before);
    reopened.recoverBacklogOperations();
    expect(reopened.listPendingBacklogOperations()).toEqual(before.map((o) => (o.status === "sending" ? { ...o, status: "unknown" } : o)));
    expect(reopened.listPendingBacklogOperations().map((o) => o.status)).toEqual(["unknown", "pending"]);
    expect(reopened.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_12" })?.local).toMatchObject({ title: "edited" });
    reopened.close();
  }
});

test("a field no import could apply is refused; an edit given only as operations shows on the record", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  expect(() => db.applyBacklogEdit(A, { records: [], operations: [set("assignee", "me", null)] })).toThrow("has no field assignee");
  expect(() => db.applyBacklogEdit(A, { records: [], operations: [{ ...set("title", "x", ""), field: undefined }] })).toThrow();
  expect(() => db.applyBacklogEdit(A, { records: [], operations: [{ issue: "I_12", targetKind: "project-item", target: "I_12_p", kind: "set", field: "title", payload: "x" }] })).toThrow();
  expect(db.listPendingBacklogOperations()).toEqual([]);
  db.applyBacklogEdit(A, { records: [], operations: [set("label:needs-decision", false, true), { issue: "I_12", targetKind: "project-item", target: "I_12_p", kind: "set", field: "field:Status", payload: "In progress", base: "Ready" }] });
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_12" })?.local).toMatchObject({ labels: ["type:pbi"] });
  expect(db.getBacklogRecord({ ...A, objectKind: "project-item", externalId: "I_12_p" })?.local).toMatchObject({ fields: { Status: "In progress", Priority: "P1" } });
  db.putBacklogSnapshot(A, { records: entries(issue({ title: "read again" })), cursor: null, syncedAt: 2000 });
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_12" })?.local).toMatchObject({ title: "read again", labels: ["type:pbi"] });
  // an edit of a record not imported yet shows once the import stores it
  db.applyBacklogEdit(A, { records: [], operations: [set("title", "edited first", "", "I_13")] });
  db.putBacklogSnapshot(A, { records: entries(issue({ number: 13 }), "I_13"), cursor: null, syncedAt: 3000 });
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_13" })?.local).toMatchObject({ number: 13, title: "edited first" });
  db.close();
});

test("an import shows an edit not sent on top of what was read; once sent, the record follows the service again", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  db.applyBacklogEdit(A, { records: [{ objectKind: "issue", externalId: "I_12", local: issue({ title: "edited here" }) }], operations: [set("title", "edited here", "PBI: stored")] });
  db.putBacklogSnapshot(A, { records: entries(issue({ body: "changed there" })), cursor: null, syncedAt: 2000 });
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_12" })).toMatchObject({ local: { title: "edited here", body: "changed there" }, base: { title: "PBI: stored" } });
  db.setBacklogOperationResult(db.listPendingBacklogOperations()[0]!.id, { status: "done" });
  db.putBacklogSnapshot(A, { records: entries(issue({ title: "edited here", body: "changed there" })), cursor: null, syncedAt: 3000 });
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_12" })).toMatchObject({ local: null, base: { title: "edited here" } });
  db.close();
});

test("a new Issue is told apart by its local id until created; then it and the operations after it take the service's id", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const draft = issue({ number: 0, url: "", labels: ["type:pbi"], parent: null, subIssues: [] });
  const [create] = db.applyBacklogEdit(A, { records: [{ objectKind: "issue", externalId: "local:u1", local: draft }], operations: [{ issue: "local:u1", targetKind: "issue", target: "local:u1", kind: "create", payload: draft }] });
  // while it is pending, an edit of it replaces what is created
  db.applyBacklogEdit(A, { records: [{ objectKind: "issue", externalId: "local:u1", local: { ...draft, title: "renamed" } }], operations: [{ issue: "local:u1", targetKind: "issue", target: "local:u1", kind: "create", payload: { ...draft, title: "renamed" }, replace: create }] });
  db.setBacklogOperationResult(create!, { status: "sending", attempt: 1 });
  expect(() => db.applyBacklogEdit(A, { records: [], operations: [{ ...set("title", "x", ""), replace: create }] })).toThrow("no longer pending");
  // a replace names an operation of the same record and field: another one's payload is not overwritten
  const [title] = db.applyBacklogEdit(A, { records: [], operations: [set("title", "t", "")] });
  expect(() => db.applyBacklogEdit(A, { records: [], operations: [{ ...set("body", "b", ""), replace: title }] })).toThrow("no longer pending");
  expect(db.getBacklogOperation(title!)?.payload).toBe("t");
  db.setBacklogOperationResult(title!, { status: "done" });
  db.applyBacklogEdit(A, { records: [], operations: [set("label:needs-decision", true, false, "local:u1")] });
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "local:u1" })).toMatchObject({ remote: null, fetchState: "unfetched", local: { number: 0, title: "renamed" } });

  const created = { ...draft, title: "renamed", number: 30, url: "https://github.com/acme/app/issues/30" };
  db.setBacklogOperationResult(create!, { status: "done", remoteId: "I_30", record: { externalId: "I_30", remote: created }, follow: [set("parent", 12, null, "I_30")] });
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "local:u1" })).toBeNull();
  // the operations queued after the create show on it at once
  expect(db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_30" })).toMatchObject({ remote: created, base: created, fetchState: "fetched", local: { number: 30, labels: ["type:pbi", "needs-decision"], parent: 12 } });
  expect(db.listPendingBacklogOperations().map((o) => [o.issue, o.target, o.field])).toEqual([["I_30", "I_30", "label:needs-decision"], ["I_30", "I_30", "parent"]]);
  expect(db.getBacklogOperation(create!)).toMatchObject({ status: "done", remoteId: "I_30" });
  db.close();
});

// What an import decides about the edits waiting to be sent, and the user's choice on a conflict (初期方式 A).

const statusOf = (db: Db) => Object.fromEntries(db.listPendingBacklogOperations(A).map((o) => [o.field ?? o.kind, o.status]));
const issueRec = (db: Db) => db.getBacklogRecord({ ...A, objectKind: "issue", externalId: "I_12" })!;
const op = (db: Db, field: string) => db.listPendingBacklogOperations(A).find((o) => o.field === field)!;
const revision = (db: Db, field: string) => conflictRevision(op(db, field), backlogFieldValue("issue", issueRec(db).remote, field));

test("an import compares each edit with GitHub's value: one side taken, other fields merged, both sides on one field held", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  db.applyBacklogEdit(A, { records: [], operations: [set("title", "here", "PBI: stored"), set("body", "same", "## ユーザーストーリー\n本文"), set("state", "CLOSED", "OPEN"), set("label:needs-decision", false, true), set("parent", 4, 3)] });
  db.applyBacklogEdit(A, { records: [], operations: [{ issue: "I_12", targetKind: "project-item", target: "I_12_p", kind: "set", field: "field:Status", payload: "Done", base: "Ready" }] });
  // GitHub: the same body, another parent, a new milestone (a field not edited here); the rest as it was
  db.putBacklogSnapshot(A, { records: entries(issue({ body: "same", parent: 7, milestone: "Phase 3" })), cursor: null, syncedAt: 2000 });

  // the body GitHub already has is done (not listed as waiting any more)
  expect(statusOf(db)).toEqual({ title: "pending", state: "pending", "label:needs-decision": "pending", parent: "conflict", "field:Status": "pending" });
  expect(op(db, "parent").error).toContain("GitHub は 7");
  // all three are kept: the edit's base and value with it, GitHub's as remote; the screen shows the edits on GitHub's
  expect(op(db, "parent")).toMatchObject({ base: 3, payload: 4 });
  expect(issueRec(db).remote).toMatchObject({ parent: 7, milestone: "Phase 3" });
  expect(issueRec(db).local).toMatchObject({ title: "here", body: "same", state: "CLOSED", labels: ["type:pbi"], parent: 4, milestone: "Phase 3" });
  db.close();
});

test("overwritten: a conflict found after the write survives an import at the local value; remote sends the found value back, none there is 409, an old revision 409", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  db.applyBacklogEdit(A, { records: [], operations: [set("title", "v3", "PBI: stored"), set("body", "b3", "## ユーザーストーリー\n本文")] });
  // the send wrote v3 and found, in the history, that someone wrote v2 between the check and the write
  const found = { value: "v2", editor: "them", at: "2026-10-12T10:00:00Z" };
  db.setBacklogOperationResult(op(db, "title").id, { status: "conflict", error: "書く直前に them が v2 にしていました", overwritten: found });
  // (a) GitHub reads back the local value: the conflict stays, its reason too
  db.putBacklogSnapshot(A, { records: entries(issue({ title: "v3" })), cursor: null, syncedAt: 2000 });
  expect(op(db, "title")).toMatchObject({ status: "conflict", error: "書く直前に them が v2 にしていました", overwritten: found });
  // (d) a choice on an older screen is refused
  const seen = revision(db, "title");
  db.setBacklogOperationResult(op(db, "title").id, { status: "conflict", overwritten: { ...found, at: "2026-10-12T10:00:01Z" } });
  expect(() => db.resolveBacklogConflict(A, op(db, "title").id, "remote", seen)).toThrow(expect.objectContaining({ status: 409 }));
  // (b) remote: the found value goes back as a new set on GitHub's current value; the local view shows it
  db.resolveBacklogConflict(A, op(db, "title").id, "remote", revision(db, "title"));
  expect(op(db, "title")).toMatchObject({ status: "pending", payload: "v2", base: "v3", overwritten: null, error: null });
  expect(issueRec(db).local).toMatchObject({ title: "v2" });
  // (c) a found edit whose revision content is gone: remote is refused, local goes on at GitHub's value
  db.setBacklogOperationResult(op(db, "body").id, { status: "conflict", error: "版の内容は履歴から消されています", overwritten: { editor: "them", at: "2026-10-12T10:00:00Z" } });
  db.putBacklogSnapshot(A, { records: entries(issue({ title: "v3", body: "b3" })), cursor: null, syncedAt: 3000 });
  expect(op(db, "body").status).toBe("conflict");
  expect(() => db.resolveBacklogConflict(A, op(db, "body").id, "remote", revision(db, "body"))).toThrow(expect.objectContaining({ status: 409 }));
  db.resolveBacklogConflict(A, op(db, "body").id, "local", revision(db, "body"));
  expect(op(db, "body")).toMatchObject({ status: "pending", payload: "b3", base: "b3", overwritten: null });
  db.close();
});

test("resumeReason: a database made before the column gets it on open, and its rows read as null", () => {
  const path = join(dir, "old-tasks.db");
  const raw = new Database(path);
  raw.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, workspace_id TEXT, title TEXT NOT NULL, runner TEXT NOT NULL, cwd TEXT NOT NULL, scope TEXT NOT NULL, status TEXT NOT NULL, runner_session_id TEXT, model TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, routing TEXT, budget_usd REAL, schedule_id TEXT, permission_mode TEXT, origin TEXT NOT NULL DEFAULT 'switchboard', resume_at INTEGER, shadow_of TEXT, shadow_stopped INTEGER NOT NULL DEFAULT 0, workspace_reason TEXT, outcome TEXT NOT NULL DEFAULT 'unknown', reviewed_at INTEGER, judged_result TEXT, judged_reason TEXT, judged_by TEXT, execution_mode TEXT NOT NULL DEFAULT 'local', cloud_session TEXT, source_cloud_task_id TEXT, effort TEXT)");
  raw.exec("INSERT INTO tasks (id, title, runner, cwd, scope, status, created_at, updated_at, resume_at) VALUES ('t_old', 'old', 'claude', '/work/app', '[]', 'done', 1, 1, 1000)");
  raw.close();
  const db = new Db(path);
  expect((db.sqlite.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((c) => c.name)).toEqual(expect.arrayContaining(["resume_reason", "resume_window", "resume_since", "resume_planned_at"])); // the early-resume columns too
  expect(db.getTask("t_old")).toMatchObject({ resumeAt: 1000, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null });
  db.close();
});

test("archivedAt: listTasks() leaves archived Tasks out, listTasks(true) lists only them, and null brings one back", () => {
  const db = new Db(join(dir, "archive.db"));
  const mk = (id: string, updatedAt: number) => db.insertTask({ id, workspaceId: null, title: id, runner: "claude", cwd: "/work/app", scope: ["/work/app"], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "finished", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: updatedAt, createdAt: updatedAt, updatedAt });
  mk("t_a", 1);
  mk("t_b", 2);
  expect(db.updateTask("t_a", { archivedAt: 5, updatedAt: 1 })).toMatchObject({ archivedAt: 5, updatedAt: 1 });
  expect(db.listTasks().map((t) => t.id)).toEqual(["t_b"]);
  expect(db.listTasks(true).map((t) => t.id)).toEqual(["t_a"]);
  expect(db.getTask("t_a")!.archivedAt).toBe(5);
  db.updateTask("t_a", { archivedAt: null, updatedAt: 1 });
  expect(db.listTasks().map((t) => t.id)).toEqual(["t_b", "t_a"]);
  expect(db.listTasks(true)).toEqual([]);
  db.close();
});

test("listEventsTail / listEventsBefore: the last `limit` events, and the page before a seq, both in seq order", () => {
  const db = new Db(join(dir, "events.db"));
  db.sqlite.query("INSERT INTO tasks (id, title, runner, cwd, scope, status, origin, shadow_stopped, outcome, created_at, updated_at, status_at) VALUES ('t_ev', 't', 'claude', '/work/app', '[]', 'done', 'switchboard', 0, 'finished', 1, 1, 1)").run();
  for (let i = 0; i < 500; i++) db.appendEvent("t_ev", { t: "message.delta", role: "assistant", text: `${i}` });
  const seqs = (es: Array<{ seq: number }>) => es.map((e) => e.seq);
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  expect(seqs(db.listEventsTail("t_ev", 200))).toEqual(range(301, 500));
  expect(seqs(db.listEventsBefore("t_ev", 301, 200))).toEqual(range(101, 300));
  expect(seqs(db.listEventsBefore("t_ev", 101, 200))).toEqual(range(1, 100));
  expect(db.listEventsBefore("t_ev", 1, 200)).toEqual([]);
  expect(db.listEventsTail("t_nope", 200)).toEqual([]);
  db.close();
});

test("instructionEvents: the events up to the first user message with text, at most 50, read through events_user_say", () => {
  const db = new Db(join(dir, "instruction.db"));
  for (const id of ["t_in", "t_far", "t_none"]) db.sqlite.query("INSERT INTO tasks (id, title, runner, cwd, scope, status, origin, shadow_stopped, outcome, created_at, updated_at, status_at) VALUES (?, 't', 'claude', '/work/app', '[]', 'done', 'switchboard', 0, 'finished', 1, 1, 1)").run(id);
  const say = (id: string, text: string, role: "user" | "assistant" = "user") => db.appendEvent(id, { t: "message.delta", role, text });
  db.appendEvent("t_in", { t: "attachment", id: "a", name: "a.png", mime: "image/png", size: 1 });
  say("t_in", "");
  say("t_in", "読みます", "assistant");
  say("t_in", "最初の依頼");
  say("t_in", "テストも直して");
  expect(db.instructionEvents("t_in").map((e) => e.seq)).toEqual([1, 2, 3, 4]);
  for (let i = 0; i < 60; i++) db.appendEvent("t_far", { t: "status", text: `${i}` });
  say("t_far", "依頼");
  const far = db.instructionEvents("t_far").map((e) => e.seq);
  expect([far.length, far[0], far.at(-1)]).toEqual([50, 12, 61]);
  say("t_none", "ok", "assistant");
  expect(db.instructionEvents("t_none")).toEqual([]);
  const plan = (db.sqlite.query(`EXPLAIN QUERY PLAN ${FIRST_SAY_SQL}`).all("t_in") as Array<{ detail: string }>).map((p) => p.detail).join("\n");
  expect(plan).toContain("INDEX events_user_say");
  db.close();
});

test("ui-layers migration: a schedule of the old kind becomes a prompt schedule with the check's sentence, once; its id, title, cron, enabled, last run and runner stay", () => {
  const file = join(dir, "ui-layers-kind.db");
  let db = new Db(file);
  db.sqlite.query("INSERT INTO schedules (id, title, cron, workspace_id, runner, prompt, action, enabled, last_run_at, last_task_id, next_run_at, created_at) VALUES ('s_ui', 'my check', '30 8 2 * *', 'ws_m', 'claude', '', 'ui-layers', 0, 1234, 't_last', 5678, 1)").run();
  db.sqlite.query("INSERT INTO schedules (id, title, cron, workspace_id, runner, prompt, action, created_at) VALUES ('s_p', 'nightly', '0 3 * * *', 'ws_m', 'codex', 'mine', 'prompt', 1)").run();
  db.close();
  const row = (id: string) => db.sqlite.query("SELECT id, title, cron, workspace_id, runner, prompt, action, enabled, last_run_at, last_task_id, next_run_at FROM schedules WHERE id = ?").get(id);
  db = new Db(file);
  const moved = row("s_ui");
  expect(moved).toMatchObject({ id: "s_ui", title: "my check", cron: "30 8 2 * *", workspace_id: "ws_m", runner: "claude", action: "prompt", enabled: 0, last_run_at: 1234, last_task_id: "t_last", next_run_at: 5678 });
  expect((moved as { prompt: string }).prompt).toContain("docs/design/ui-layers.md の「The monthly check」");
  expect(row("s_p")).toMatchObject({ runner: "codex", prompt: "mine", action: "prompt" });
  // the person edits the prompt; the next start does not put the sentence back
  db.sqlite.query("UPDATE schedules SET prompt = 'edited' WHERE id = 's_ui'").run();
  db.close();
  db = new Db(file);
  expect(row("s_ui")).toMatchObject({ prompt: "edited", action: "prompt" });
  db.close();
});

/** A done task row for the events of the weekly request-count readers. */
const eventsTask = (db: Db, id: string) =>
  db.sqlite.query("INSERT INTO tasks (id, title, runner, cwd, scope, status, origin, shadow_stopped, outcome, created_at, updated_at, status_at) VALUES (?, 't', 'claude', '/work/app', '[]', 'done', 'switchboard', 0, 'finished', 1, 1, 1)").run(id);

test("scheduledIssuesSince: the Issues that a schedule's Tasks in any workspace opened since a time, under the schedule's title less a trailing parenthesis, oldest Task first", () => {
  const db = new Db(join(dir, "scheduled.db"));
  const schedule = (id: string, title: string, ws: string) =>
    db.sqlite.query("INSERT INTO schedules (id, title, cron, workspace_id, runner, prompt, created_at) VALUES (?, ?, '0 * * * *', ?, 'claude', 'p', 1)").run(id, title, ws);
  const task = (id: string, scheduleId: string | null, ws: string, createdAt: number, endAt: number, url: string) => {
    db.sqlite.query("INSERT INTO tasks (id, workspace_id, title, runner, cwd, scope, status, origin, shadow_stopped, outcome, schedule_id, created_at, updated_at, status_at) VALUES (?, ?, 't', 'claude', '/work/app', '[]', 'done', 'switchboard', 0, 'finished', ?, ?, 1, 1)").run(id, ws, scheduleId, createdAt);
    db.appendEventAt(id, { t: "tool.call", id: "a", name: "Bash", input: { command: "gh issue create --title x" }, summary: "create" }, endAt - 2);
    db.appendEventAt(id, { t: "tool.result", id: "a", ok: true, summary: url }, endAt - 1);
    db.appendEventAt(id, { t: "session.end", status: "ok" }, endAt);
  };
  schedule("s_trend", "動向からの案（全 workspace）", "ws_a");
  schedule("s_audit", "merge-audit", "ws_a");
  task("t_audit", "s_audit", "ws_a", 20, 2_000, "https://github.com/acme/app/issues/7");
  task("t_trend", "s_trend", "ws_b", 10, 2_000, "https://github.com/acme/other/issues/7");
  task("t_old", "s_audit", "ws_a", 5, 500, "https://github.com/acme/app/issues/8");
  task("t_hand", null, "ws_a", 30, 2_000, "https://github.com/acme/app/issues/9");
  expect(scheduledIssuesSince(db.sqlite, 1_000)).toEqual([
    { schedule: "動向からの案", issues: [{ repo: "acme/other", number: 7 }] },
    { schedule: "merge-audit", issues: [{ repo: "acme/app", number: 7 }] },
  ]);
  db.close();
});

test("createdPullsOf: the pull URLs in the successful results of gh pr create, once each; other commands' URLs, failed creates and Issue URLs are not read", () => {
  const db = new Db(join(dir, "created-pulls.db"));
  eventsTask(db, "t_p");
  const run = (id: string, command: string, summary: string, ok = true) => {
    db.appendEvent("t_p", { t: "tool.call", id, name: "Bash", input: { command }, summary: command });
    db.appendEvent("t_p", { t: "tool.result", id, ok, summary });
  };
  run("a", 'gh pr create -R "$REPO" --fill', "https://github.com/Acme/App/pull/41");
  run("b", "gh pr view 7 --json url", "https://github.com/acme/app/pull/7");
  run("c", "gh pr create --fill", "https://github.com/acme/app/pull/43", false);
  run("d", "gh pr create --fill", "https://github.com/acme/app/pull/41");
  run("e", "gh pr create -R other/tool --fill", "https://github.com/other/tool/pull/5\nhttps://github.com/acme/app/issues/9");
  expect(createdPullsOf(db.sqlite, "t_p")).toEqual([{ repo: "acme/app", number: 41 }, { repo: "other/tool", number: 5 }]);
  expect(createdPullsOf(db.sqlite, "t_none")).toEqual([]);
  db.close();
});

test("createdPullsOf: gh stack submit counts only the PRs it Created; the ones listed as up to date are not this Task's", () => {
  const db = new Db(join(dir, "created-pulls-stack.db"));
  eventsTask(db, "t_s");
  const run = (id: string, command: string, summary: string, ok = true) => {
    db.appendEvent("t_s", { t: "tool.call", id, name: "Bash", input: { command }, summary: command });
    db.appendEvent("t_s", { t: "tool.result", id, ok, summary });
  };
  const created = (n: number) => `✓ Created PR #${n} (https://github.com/Acme/App/pull/${n}) for sb/${n}-x`;
  const upToDate = (n: number) => `PR #${n} (https://github.com/acme/app/pull/${n}) for sb/${n}-x is up to date`;
  run("a", "cd /w && gh stack submit --auto --open 2>&1 | tail -5", `Checking stack state...\nPushing to origin...\n${upToDate(10)}\n${created(11)}\n${created(12)}\n✓ Stack created on GitHub with 3 PRs (stack #13)\n✓ Pushed and synced 3 branches`);
  run("b", "gh stack submit --auto --open", `${upToDate(10)}\n${upToDate(11)}\n✓ Stack updated on GitHub with 2 PRs (stack #13)`);
  run("c", "gh stack submit --auto --open", created(14), false);
  run("d", "gh stack push", created(15));
  expect(createdPullsOf(db.sqlite, "t_s")).toEqual([{ repo: "acme/app", number: 11 }, { repo: "acme/app", number: 12 }]);
  db.close();
});

test("created issues from events: the Issue URLs in the successful results of gh issue create / request_issue.sh, and the app's stored creates by localId, once each", () => {
  const db = new Db(join(dir, "created.db"));
  eventsTask(db, "t_c");
  const call = (id: string, command: string) => db.appendEvent("t_c", { t: "tool.call", id, name: "Bash", input: { command }, summary: command });
  const result = (id: string, summary: string, ok = true) => db.appendEvent("t_c", { t: "tool.result", id, ok, summary });
  call("a", 'gh issue create -R "$REPO" --title x --body-file b.md');
  result("a", "https://github.com/Acme/App/issues/41");
  call("b", "bash scripts/setup/request_issue.sh --title y");
  result("b", "created: https://github.com/acme/app/issues/42\nproject: added");
  call("c", "gh issue view 7 --json url");
  result("c", "https://github.com/acme/app/issues/7");
  call("d", "gh issue create --title z");
  result("d", "https://github.com/acme/app/issues/43", false);
  call("e", "gh issue create --title again");
  result("e", "https://github.com/acme/app/issues/41");
  call("f", "gh issue create -R other/tool --title w");
  result("f", "https://github.com/other/tool/issues/5");
  expect(createdIssuesOf(db.sqlite, "t_c")).toEqual([
    { repo: "acme/app", number: 41 },
    { repo: "acme/app", number: 42 },
    { repo: "other/tool", number: 5 },
  ]);
  expect(createdIssuesOf(db.sqlite, "t_none")).toEqual([]);

  // in the app's Task the create is stored first and printed as its localId, whatever command ran it; read back once it has a number
  const draft = issue({ number: 0, url: "", labels: ["type:request"], parent: null, subIssues: [] });
  const store = (localId: string) => db.applyBacklogEdit(A, { records: [{ objectKind: "issue", externalId: `local:${localId}`, local: draft }], operations: [{ id: localId, issue: `local:${localId}`, targetKind: "issue", target: `local:${localId}`, kind: "create", payload: draft }] });
  const sent = "11111111-1111-4111-8111-111111111111", waiting = "22222222-2222-4222-8222-222222222222";
  eventsTask(db, "t_app");
  db.appendEventAt("t_app", { t: "tool.call", id: "g", name: "Bash", input: { command: "bun scripts/check-models.ts" }, summary: "check-models" }, Date.now() - 1);
  const [create] = store(sent);
  store(waiting);
  db.setBacklogOperationResult(create!, { status: "done", remoteId: "I_50", record: { externalId: "I_50", remote: { ...draft, number: 50, url: "https://github.com/acme/app/issues/50" } } });
  db.appendEvent("t_app", { t: "tool.result", id: "g", ok: true, summary: `作りました（送信待ち）: localId ${sent}。番号が付く前も backlog view ${sent} で読める\n作りました（送信待ち）: localId ${waiting}。` });
  db.appendEvent("t_app", { t: "tool.call", id: "h", name: "Bash", input: { command: "ops-kit backlog create --title x" }, summary: "create" });
  db.appendEvent("t_app", { t: "tool.result", id: "h", ok: true, summary: `#50 を作りました（localId ${sent}）` });
  expect(createdIssuesOf(db.sqlite, "t_app")).toEqual([{ repo: "acme/app", number: 50 }]);
  // the same line shown again later (a log read back) is another Task's create, stored before this call ran
  eventsTask(db, "t_reader");
  db.appendEventAt("t_reader", { t: "tool.call", id: "r", name: "Bash", input: { command: "cat task.log" }, summary: "cat" }, Date.now() + 60_000);
  db.appendEventAt("t_reader", { t: "tool.result", id: "r", ok: true, summary: `作りました（送信待ち）: localId ${sent}。` }, Date.now() + 61_000);
  expect(createdIssuesOf(db.sqlite, "t_reader")).toEqual([]);
  expect(issuesInText("https://github.com/acme/app/issues/12#issuecomment-1 https://github.com/acme/app/pull/13")).toEqual([{ repo: "acme/app", number: 12 }]);
  db.close();
});

test("deferred from final summary: the last session.end's summary has a word that puts something off", () => {
  const db = new Db(join(dir, "deferred.db"));
  ["残した", "見送り", "後回し", "スコープ外", "別 Issue", "別Issue"].forEach((word, i) => {
    eventsTask(db, `t_${i}`);
    db.appendEvent(`t_${i}`, { t: "session.end", status: "ok", summary: `完了。${word}: #12` });
    expect(deferredOf(db.sqlite, `t_${i}`)).toBe(true);
  });
  eventsTask(db, "t_earlier");
  db.appendEvent("t_earlier", { t: "session.end", status: "ok", summary: "後回しにした" });
  db.appendEvent("t_earlier", { t: "session.end", status: "ok", summary: "全部できた" });
  expect(deferredOf(db.sqlite, "t_earlier")).toBe(false);
  eventsTask(db, "t_open");
  db.appendEvent("t_open", { t: "message.delta", role: "assistant", text: "見送り" });
  expect(deferredOf(db.sqlite, "t_open")).toBe(false);
  expect(DEFERRED_WORDS.test("全部できた")).toBe(false);
  db.close();
});

test("listEventsBefore: a page that starts inside a streamed message reaches back to the message's first delta", () => {
  const db = new Db(join(dir, "events-msg.db"));
  db.sqlite.query("INSERT INTO tasks (id, title, runner, cwd, scope, status, origin, shadow_stopped, outcome, created_at, updated_at, status_at) VALUES ('t_msg', 't', 'claude', '/work/app', '[]', 'done', 'switchboard', 0, 'finished', 1, 1, 1)").run();
  db.appendEvent("t_msg", { t: "tool.call", id: "c1", name: "Read", summary: "Read a" }); // 1
  for (let i = 0; i < 10; i++) db.appendEvent("t_msg", { t: "message.delta", role: "assistant", text: `a${i}`, messageId: "m1" }); // 2..11
  db.appendEvent("t_msg", { t: "status", text: "thinking" }); // 12
  for (let i = 0; i < 10; i++) db.appendEvent("t_msg", { t: "message.delta", role: "assistant", text: `b${i}`, messageId: "m2" }); // 13..22
  db.appendEvent("t_msg", { t: "session.end", status: "ok" }); // 23
  const seqs = (es: Array<{ seq: number }>) => es.map((e) => e.seq);
  const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);
  expect(seqs(db.listEventsTail("t_msg", 5))).toEqual(range(13, 23)); // starts at m2's first delta
  expect(seqs(db.listEventsTail("t_msg", 12))).toEqual(range(12, 23)); // starts on a status: nothing to reach for
  expect(seqs(db.listEventsBefore("t_msg", 12, 3))).toEqual(range(2, 11)); // inside m1
  expect(seqs(db.listEventsBefore("t_msg", 2, 3))).toEqual([1]);
  // seqs with holes (events moved to S3): the message's first delta is found by rows, not by seq distance
  db.sqlite.query("INSERT INTO events (task_id, seq, ts, json) VALUES ('t_hole', 1, 1, ?), ('t_hole', 9000, 2, ?), ('t_hole', 9001, 3, ?)").run(JSON.stringify({ t: "message.delta", role: "assistant", text: "a", messageId: "mh" }), JSON.stringify({ t: "message.delta", role: "assistant", text: "b", messageId: "mh" }), JSON.stringify({ t: "message.delta", role: "assistant", text: "c", messageId: "mh" }));
  expect(seqs(db.listEventsTail("t_hole", 1))).toEqual([1, 9000, 9001]);
  // a message longer than a page is cut at EVENTS_PAGE_MAX
  db.sqlite.transaction(() => {
    for (let i = 0; i < EVENTS_PAGE_MAX + 100; i++) db.appendEvent("t_msg", { t: "message.delta", role: "assistant", text: "c", messageId: "m3" });
  })();
  const page = db.listEventsTail("t_msg", 200);
  expect(page).toHaveLength(EVENTS_PAGE_MAX);
  expect(page.at(-1)!.seq).toBe(23 + EVENTS_PAGE_MAX + 100);
  db.close();
});

test("overwritten: a database made before the column gets it on open", () => {
  const path = join(dir, "old.db");
  const raw = new Database(path);
  raw.exec("CREATE TABLE backlog_operations (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, service TEXT NOT NULL, host TEXT NOT NULL, repository TEXT NOT NULL, issue TEXT NOT NULL, target_kind TEXT NOT NULL, target TEXT NOT NULL, kind TEXT NOT NULL, field TEXT, payload TEXT NOT NULL, base TEXT, status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 0, retry_at INTEGER, remote_id TEXT, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)");
  raw.close();
  const db = new Db(path);
  expect((db.sqlite.query("PRAGMA table_info(backlog_operations)").all() as Array<{ name: string }>).map((c) => c.name)).toContain("overwritten");
  db.close();
});

test("an import decides on the first edit of a field only: the next one was made on the value the first sends", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  // on, an answer, off again: the second edit's base is the first one's value, which GitHub does not have yet
  db.applyBacklogEdit(A, { records: [], operations: [set("label:needs-decision", false, true)] });
  db.applyBacklogEdit(A, { records: [], operations: [comment("## 回答\nA"), set("label:needs-decision", true, false)] });
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 2000 });
  expect(db.listPendingBacklogOperations(A).map((o) => o.status)).toEqual(["pending", "pending", "pending"]);
  db.close();
});

test("a record not read in full decides nothing, and GitHub's own read-back of a sent edit queues nothing", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  db.applyBacklogEdit(A, { records: [], operations: [set("title", "here", "PBI: stored")] });
  db.putBacklogSnapshot(A, { records: [{ objectKind: "issue", externalId: "I_12", remote: null, fetchState: "unavailable" }], cursor: null, syncedAt: 2000 });
  expect(statusOf(db)).toEqual({ title: "pending" });

  // sent; the import after it reads it back
  db.setBacklogOperationResult(op(db, "title").id, { status: "done" });
  db.putBacklogSnapshot(A, { records: entries(issue({ title: "here" })), cursor: null, syncedAt: 3000 });
  expect(db.listPendingBacklogOperations(A)).toEqual([]);
  expect(issueRec(db).local).toBeNull();
  db.close();
});

test("a conflict is chosen on with the revision it was seen at: an old one is refused, GitHub's value or the local one is kept", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  db.applyBacklogEdit(A, { records: [], operations: [set("title", "here", "PBI: stored"), set("body", "mine", "## ユーザーストーリー\n本文")] });
  db.putBacklogSnapshot(A, { records: entries(issue({ title: "theirs", body: "theirs too" })), cursor: null, syncedAt: 2000 });
  const seen = revision(db, "title");

  // GitHub moved again after the screen read it: that choice is refused, and nothing changed
  db.putBacklogSnapshot(A, { records: entries(issue({ title: "theirs again", body: "theirs too" })), cursor: null, syncedAt: 3000 });
  expect(op(db, "title").error).toContain('GitHub は "theirs again"');
  // back to the base on GitHub: still held (it was chosen on by no one), its reason names the value now
  db.putBacklogSnapshot(A, { records: entries(issue({ title: "PBI: stored", body: "theirs too" })), cursor: null, syncedAt: 3500 });
  expect(op(db, "title")).toMatchObject({ status: "conflict", error: expect.stringContaining('GitHub は "PBI: stored"') });
  db.putBacklogSnapshot(A, { records: entries(issue({ title: "theirs again", body: "theirs too" })), cursor: null, syncedAt: 3600 });
  expect(() => db.resolveBacklogConflict(A, op(db, "title").id, "local", seen)).toThrow(expect.objectContaining({ status: 409 }));
  expect(statusOf(db)).toEqual({ title: "conflict", body: "conflict" });
  expect(() => db.resolveBacklogConflict(B, op(db, "title").id, "local", revision(db, "title"))).toThrow(expect.objectContaining({ status: 404 }));

  // the local value: sent again, now made on GitHub's value
  db.resolveBacklogConflict(A, op(db, "title").id, "local", revision(db, "title"));
  expect(op(db, "title")).toMatchObject({ status: "pending", base: "theirs again", payload: "here", error: null });
  expect(issueRec(db).local).toMatchObject({ title: "here" });
  // GitHub's value: the edit is dropped and GitHub's shows
  const body = op(db, "body").id;
  db.resolveBacklogConflict(A, body, "remote", revision(db, "body"));
  expect(db.getBacklogOperation(body)).toMatchObject({ status: "done", payload: "mine" });
  expect(issueRec(db).local).toMatchObject({ title: "here", body: "theirs too" });
  // chosen once: not a conflict any more
  expect(() => db.resolveBacklogConflict(A, op(db, "title").id, "remote", revision(db, "title"))).toThrow(expect.objectContaining({ status: 409 }));
  db.close();
});

test("a conflict whose value GitHub came to is done; the local value of one GitHub cannot read is not sent", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: null, syncedAt: 1000 });
  db.applyBacklogEdit(A, { records: [], operations: [set("title", "here", "PBI: stored"), set("body", "mine", "## ユーザーストーリー\n本文")] });
  db.putBacklogSnapshot(A, { records: entries(issue({ title: "theirs", body: "theirs" })), cursor: null, syncedAt: 2000 });
  db.putBacklogSnapshot(A, { records: entries(issue({ title: "here", body: "theirs" })), cursor: null, syncedAt: 3000 });
  expect(statusOf(db)).toEqual({ body: "conflict" });

  db.putBacklogSnapshot(A, { records: [{ objectKind: "issue", externalId: "I_12", remote: null, fetchState: "forbidden" }], cursor: null, syncedAt: 4000 });
  const r = conflictRevision(op(db, "body"), undefined);
  expect(() => db.resolveBacklogConflict(A, op(db, "body").id, "local", r)).toThrow(expect.objectContaining({ status: 409 }));
  db.resolveBacklogConflict(A, op(db, "body").id, "remote", r);
  expect(db.listPendingBacklogOperations(A)).toEqual([]);
  db.close();
});

test("opening the database while another connection writes waits instead of failing (BUSY_SNAPSHOT)", async () => {
  const path = join(dir, "busy.sqlite");
  new Db(path).sqlite.close();
  // a busy daemon: small write transactions one after another for about 2 s
  const writer = Bun.spawn(
    ["bun", "-e", `import { Database } from "bun:sqlite"; const d = new Database(process.argv[1]); d.exec("PRAGMA busy_timeout = 5000"); d.exec("CREATE TABLE IF NOT EXISTS w (x)"); console.log("ready"); const end = Date.now() + 2000; while (Date.now() < end) { d.exec("BEGIN IMMEDIATE"); d.exec("INSERT INTO w VALUES (1)"); d.exec("COMMIT"); }`, path],
    { stdout: "pipe" },
  );
  const reader = writer.stdout.getReader();
  await reader.read(); // "ready"
  let opened = 0;
  while (writer.exitCode === null) {
    new Db(path).sqlite.close(); // the CLI (events-archive) opens the file the same way while the daemon writes
    opened++;
    await Bun.sleep(1);
  }
  expect(await writer.exited).toBe(0);
  expect(opened).toBeGreaterThan(0);
}, 15_000);

test("opening the database: a write by another connection between the move's read and its write does not fail the open", () => {
  const path = join(dir, "snapshot.sqlite");
  const first = new Db(path);
  first.sqlite.exec("INSERT INTO quota (runner, window, utilization, resets_at, ts) VALUES ('claude', 'five_hour', 0.5, 1, 1)");
  first.sqlite.exec("DELETE FROM settings WHERE key = 'quota.byAccountMoved'");
  first.close();
  // the move asks for the account after reading `quota`: another connection writes right then
  let wrote = false;
  const db = new Db(path, {
    accountOf: () => {
      const other = new Database(path);
      try {
        other.exec("PRAGMA busy_timeout = 0");
        other.exec("INSERT INTO settings (key, json) VALUES ('other', '1') ON CONFLICT(key) DO NOTHING");
        wrote = true;
      } catch {
        // the move holds the write lock: the other connection waits (here: gives up) instead of the move failing
      } finally {
        other.close();
      }
      return "acct";
    },
  });
  expect(wrote).toBe(false);
  expect(db.sqlite.query("SELECT account FROM quota_by_account").all()).toEqual([{ account: "acct" }]);
  db.close();
});

test("startup: a migrated `background` task whose jobs died with the daemon goes back to done and plans its resume", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.insertTask({ id: "t_bg", workspaceId: "ws", title: "t_bg", runner: "claude", cwd: "/work/app", scope: ["/work/app"], status: "background", runnerSessionId: "s1", executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "needs_action", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1, createdAt: 1, updatedAt: 1 });
  db.setTaskBackground("t_bg", { jobs: ["tests"], since: 1 });
  expect(abortOrphanedTasks(db, 10)).toEqual(["t_bg"]);
  const t = db.getTask("t_bg")!;
  expect(t.status).toBe("done");
  expect(t.background).toBeNull();
  expect(t.resumeAt).not.toBeNull();
  db.close();
});

test("stage: whether a stage Task waits on a job is asked without reading all of jobs", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const sqlite = (db as unknown as { sqlite: Database }).sqlite;
  const query = sqlite.query.bind(sqlite);
  const asked: string[] = [];
  sqlite.query = ((sql: string) => (asked.push(sql), query(sql))) as typeof sqlite.query;
  db.activeStageTask("ws", 7);
  db.workingStageTask("ws", 7);
  sqlite.query = query as typeof sqlite.query;
  expect(asked).toHaveLength(2);
  for (const sql of asked) {
    const plan = (query(`EXPLAIN QUERY PLAN ${sql}`).all("ws", 7) as Array<{ detail: string }>).map((r) => r.detail).join("\n");
    expect(plan).toContain("jobs");
    expect(plan).not.toContain("SCAN jobs");
  }
  db.close();
});

test("stage: a stage Task in `background` status, with a daemon job or a reply being judged is still active, until that ends", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const mk = (id: string, status: "done" | "error" | "running" | "background", issue: number, updatedAt: number) => db.insertTask({ id, workspaceId: "ws", title: id, runner: "claude", cwd: "/work/app", scope: ["/work/app"], status, runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: status === "done" || status === "background" ? "needs_action" : "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: { issue, action: "complete" }, statusAt: updatedAt, createdAt: updatedAt, updatedAt });
  mk("t_bg", "background", 3621, 1);
  mk("t_err", "error", 7, 2);
  mk("t_plain", "done", 8, 3);
  db.setTaskBackground("t_bg", { jobs: ["Run Codex review of PR 4048 in background"], since: 1 });
  db.setTaskBackground("t_err", { jobs: ["tests"], since: 2 });
  expect(db.activeStageTask("ws", 3621)!.id).toBe("t_bg");
  expect(db.workingStageTask("ws", 3621)!.id).toBe("t_bg");
  // a failed turn keeps the mark but is not working: its Issue is free
  expect(db.activeStageTask("ws", 7)).toBeNull();
  expect(db.activeStageTask("ws", 8)).toBeNull();
  expect(db.listActiveStageTasks().map((t) => t.id)).toEqual(["t_bg"]);
  expect(db.listWorkingTasks("gate").map((t) => t.id)).toEqual(["t_bg"]);
  // the jobs ended (or the runner went): the Issue is free again
  db.updateTask("t_bg", { status: "done" });
  db.setTaskBackground("t_bg", null);
  expect(db.activeStageTask("ws", 3621)).toBeNull();
  expect(db.listActiveStageTasks()).toEqual([]);
  expect(db.listWorkingTasks("gate")).toEqual([]);
  // a failed one with its resume planned holds its Issue (dedupe) but takes no slot of the backlog's capacity
  db.updateTask("t_err", { resumeAt: 100 });
  expect(db.activeStageTask("ws", 7)!.id).toBe("t_err");
  expect(db.listActiveStageTasks()).toEqual([]);
  // the overlap judgement does not count it: nothing of it changes before the resume
  expect(db.workingStageTask("ws", 7)).toBeNull();
  db.updateTask("t_err", { resumeAt: null });
  // a job it asked the daemon for keeps it active until the job ends
  const job = db.insertJob({ kind: "local-ci", taskId: "t_plain", pr: 1, runner: null, cwd: "/work/app", startedAt: 4, repo: "", head: null, as: null, kinds: [] });
  expect(db.activeStageTask("ws", 8)!.id).toBe("t_plain");
  db.finishJob(job.id, { status: "pass", exitCode: 0, summary: "", endedAt: 5 });
  expect(db.activeStageTask("ws", 8)).toBeNull();
  // so does its last reply being judged: until then a question it ended on does not show
  db.updateTask("t_plain", { judgingAt: 6, updatedAt: 3 });
  expect(db.activeStageTask("ws", 8)!.id).toBe("t_plain");
  expect(db.workingStageTask("ws", 8)!.id).toBe("t_plain"); // a reply being judged is work under way, for the overlap check too
  db.updateTask("t_plain", { judgingAt: null, updatedAt: 3 });
  expect(db.activeStageTask("ws", 8)).toBeNull();
  db.close();
});

test("StageIssues: the Issue sets are what workingStageTask / activeStageTask find, per workspace", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const mk = (id: string, ws: string, issue: number | null, status: "done" | "error" | "running", updatedAt: number) => db.insertTask({ id, workspaceId: ws, title: id, runner: "claude", cwd: "/work/app", scope: ["/work/app"], status, runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: issue === null ? null : { issue, action: "complete" }, statusAt: updatedAt, createdAt: updatedAt, updatedAt });
  mk("t_run", "ws", 10, "running", 1);
  mk("t_run2", "ws", 10, "running", 2); // two Tasks of one Issue: one member
  mk("t_other_ws", "ws2", 11, "running", 3);
  mk("t_done", "ws", 12, "done", 4);
  mk("t_plan", "ws", 13, "error", 5);
  mk("t_nostage", "ws", null, "running", 6);
  db.updateTask("t_plan", { resumeAt: 100 }); // a resume planned: held (dedupe), not working (slot)
  expect([...db.workingStageIssues("ws")]).toEqual([10]);
  expect([...db.activeStageIssues("ws")].sort()).toEqual([10, 13]);
  expect([...db.workingStageIssues("ws2")]).toEqual([11]);
  for (const n of [10, 11, 12, 13, 14]) {
    expect(db.workingStageIssues("ws").has(n)).toBe(!!db.workingStageTask("ws", n));
    expect(db.activeStageIssues("ws").has(n)).toBe(!!db.activeStageTask("ws", n));
  }
  expect(db.workingStageIssues("none").size).toBe(0);
  db.close();
});

test("listPermissionEvents: only the given Tasks' ask and resolved events, oldest first, from the partial indexes", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.appendEventAt("t_a", { t: "permission.resolved", id: "p1", decision: "allow" } as AgentEvent, 30);
  db.appendEventAt("t_a", { t: "permission.ask", id: "p1", kind: "other", tool: "T", detail: "d" }, 10);
  db.appendEventAt("t_a", { t: "message.delta", role: "assistant", text: "x" }, 15);
  db.appendEventAt("t_b", { t: "permission.ask", id: "p2", kind: "other", tool: "T", detail: "d" }, 20);
  db.appendEventAt("t_c", { t: "permission.ask", id: "p3", kind: "other", tool: "T", detail: "d" }, 5);
  const got = db.listPermissionEvents(["t_a", "t_b"]);
  expect(got.map((e) => [e.taskId, e.ev.t, e.ts])).toEqual([["t_a", "permission.ask", 10], ["t_b", "permission.ask", 20], ["t_a", "permission.resolved", 30]]);
  expect(db.listPermissionEvents([])).toEqual([]);
  // ties on (ts, seq) across Tasks (each Task's first event, at the same time) keep the order of the ids asked for
  db.appendEventAt("t_d", { t: "permission.resolved", id: "p4", decision: "allow" } as AgentEvent, 40);
  db.appendEventAt("t_e", { t: "permission.ask", id: "p5", kind: "other", tool: "T", detail: "d" }, 40);
  expect(db.listPermissionEvents(["t_d", "t_e"]).map((e) => e.taskId)).toEqual(["t_d", "t_e"]);
  expect(db.listPermissionEvents(["t_e", "t_d"]).map((e) => e.taskId)).toEqual(["t_e", "t_d"]);
  // the query the function runs reads the partial index of each kind, not every event of the Task
  const sqlite = (db as unknown as { sqlite: Database }).sqlite;
  const plan = (p: string) => sqlite.query(`EXPLAIN QUERY PLAN ${permissionEventsSql(p, 2)}`).all("t_a", "t_b").map((r) => (r as { detail: string }).detail).join("\n");
  expect(plan('{"t":"permission.ask",')).toContain("events_ask");
  expect(plan('{"t":"permission.resolved",')).toContain("events_resolved");
  db.close();
});

test("stage: lastEndedStageTask picks the stage Task that left its slot last, not the one created last", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const mk = (id: string, status: "done" | "running", action: "complete" | "to-tasks", createdAt: number, statusAt: number) => db.insertTask({ id, workspaceId: "ws", title: id, runner: "claude", cwd: "/work/app", scope: ["/work/app"], status, runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: status === "done" ? "needs_action" : "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: { issue: Number(id.slice(2)), action }, statusAt, createdAt, updatedAt: statusAt });
  mk("t_1", "done", "complete", 1, 30); // created first, ended last
  mk("t_2", "done", "complete", 2, 20); // created later, ended earlier
  mk("t_3", "running", "complete", 3, 40); // still in its slot
  mk("t_4", "done", "to-tasks", 4, 50); // not an action asked for
  expect(db.lastEndedStageTask("ws", ["complete", "close"])!.id).toBe("t_1");
  expect(db.lastEndedStageTask("other", ["complete", "close"])).toBeNull();
  db.close();
});

test("endedStageRanAt: whether a stage Task of the Issue that left its slot ran at the time, any of them; a running one and another workspace's are not read", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const mk = (id: string, ws: string, issue: number, status: "done" | "error" | "running", createdAt: number, statusAt: number) => db.insertTask({ id, workspaceId: ws, title: id, runner: "claude", cwd: "/work/app", scope: ["/work/app"], status, runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: { issue, action: "complete" }, statusAt, createdAt, updatedAt: statusAt });
  mk("t_a", "ws", 5, "done", 10, 20);
  mk("t_b", "ws", 5, "error", 30, 40); // the last to end
  mk("t_c", "ws", 5, "done", 1, 15); // ended earlier
  mk("t_d", "ws", 6, "running", 50, 50); // still running: not read
  mk("t_e", "other", 7, "done", 1, 2);
  expect([12, 35, 18, 2].map((at) => db.endedStageRanAt("ws", 5, at))).toEqual([true, true, true, true]);
  expect([25, 41].map((at) => db.endedStageRanAt("ws", 5, at))).toEqual([false, false]);
  expect([db.endedStageRanAt("ws", 6, 50), db.endedStageRanAt("ws", 7, 1), db.endedStageRanAt("other", 7, 1)]).toEqual([false, false, true]);
  db.close();
});

test("listStageTasks: the stage Tasks of one Issue in one workspace, newest first, archived ones too; another workspace's same number is not mixed in", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const mk = (id: string, ws: string, issue: number | null, createdAt: number, action: "complete" | "check" = "complete", archivedAt: number | null = null) => db.insertTask({ id, workspaceId: ws, title: `題 ${id}`, runner: "claude", cwd: "/work/app", scope: ["/work/app"], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: issue === null ? null : { issue, action }, statusAt: createdAt, createdAt, updatedAt: createdAt });
  mk("t_old", "ws", 5, 10, "check", 15);
  mk("t_new", "ws", 5, 30);
  mk("t_other_issue", "ws", 6, 20);
  mk("t_other_ws", "other", 5, 40);
  mk("t_plain", "ws", null, 50);
  expect(db.listStageTasks("ws", 5)).toEqual([{ id: "t_new", title: "題 t_new", status: "done", action: "complete", createdAt: 30 }, { id: "t_old", title: "題 t_old", status: "done", action: "check", createdAt: 10 }]);
  expect(db.listStageTasks("other", 5).map((t) => t.id)).toEqual(["t_other_ws"]);
  expect(db.listStageTasks("ws", 99)).toEqual([]);
  db.close();
});

test("stage: a database from before the stage columns takes the Issue and stage of a stage Task from its title once, and four lookups read the columns", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  raw.exec("DROP INDEX tasks_stage; ALTER TABLE tasks DROP COLUMN stage_issue; ALTER TABLE tasks DROP COLUMN stage_action");
  const put = raw.query("INSERT INTO tasks (id, workspace_id, title, runner, cwd, scope, status, created_at, updated_at, status_at) VALUES (?1, 'ws', ?2, 'claude', '/tmp', '[]', ?3, ?4, ?5, ?5)");
  put.run("t_impl", "#305 実装: 題", "running", 1, 1);
  put.run("t_check", "#305 状況確認: 題", "done", 2, 2);
  put.run("t_memo", "#12 メモ", "running", 3, 3);
  put.run("t_renamed", "#305 実装 (改名)", "running", 4, 4);
  raw.close();

  const db = new Db(path);
  expect(db.getTask("t_impl")!.stage).toEqual({ issue: 305, action: "complete" });
  expect(db.getTask("t_check")!.stage).toEqual({ issue: 305, action: "check" });
  expect(db.getTask("t_memo")!.stage).toBeNull();
  expect(db.getTask("t_renamed")!.stage).toBeNull();
  expect(db.activeStageTask("ws", 305)!.id).toBe("t_impl");
  expect(db.lastStageTask("ws", 305)!.id).toBe("t_check");
  expect(db.lastStageTask("ws", 305, "complete")!.id).toBe("t_impl");
  expect(db.lastStageTask("other", 305)).toBeNull();
  expect(db.stageTaskIds("ws", 305).sort()).toEqual(["t_check", "t_impl"]);
  expect(db.listActiveStageTasks().map((t) => t.id)).toEqual(["t_impl"]);

  const t = { ...db.getTask("t_impl")!, id: "t_new", stage: { issue: 9, action: "close" as const } };
  db.insertTask(t);
  expect(db.getTask("t_new")!.stage).toEqual({ issue: 9, action: "close" });
  db.close();
  // opening again does not read the titles a second time: a title that now looks like a stage Task's stays a plain Task
  const raw2 = new Database(path);
  raw2.query("UPDATE tasks SET title = '#306 実装: 後から' WHERE id = 't_memo'").run();
  raw2.close();
  const again = new Db(path);
  expect(again.getTask("t_memo")!.stage).toBeNull();
  again.close();
});

test("ask_answers: an answer and a failed start are kept apart, one never drops the other, and the old ones are pruned", () => {
  const db = new Db(join(dir, "asks.db"));
  const result = { ask: null, already: false, changes: [] };
  db.rememberAskAnswer("a", { at: 100, failure: { at: 100, reason: "no runner" } });
  expect(db.askAnswer("a")).toEqual({ at: 100, result: null, failure: { at: 100, reason: "no runner" } });
  db.rememberAskAnswer("a", { at: 200, result });
  expect(db.askAnswer("a")).toEqual({ at: 200, result, failure: { at: 100, reason: "no runner" } });
  db.rememberAskAnswer("b", { at: 300, result });
  expect(db.askAnswer("nothing")).toBeNull();
  db.pruneAskAnswers(200); // 200 itself stays
  expect(db.askAnswer("a")).not.toBeNull();
  db.pruneAskAnswers(201);
  expect(db.askAnswer("a")).toBeNull();
  expect(db.askAnswer("b")).not.toBeNull();
  db.close();
});

test("ledger day is the JST date: a row at 15:30 UTC falls on the next day, whatever the daemon's time zone", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const row = (ts: number, costUsd: number) => ({ session: null, taskId: "t1", runner: "claude" as const, model: null, inputTokens: 1, outputTokens: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd, billedUsd: 0, billing: "claude.ai" as const, source: "reported", ts });
  db.insertLedger(row(Date.parse("2026-10-19T14:59:00Z"), 1)); // 23:59 JST on 10/19
  db.insertLedger(row(Date.parse("2026-10-19T15:30:00Z"), 2)); // 00:30 JST on 10/20
  const now = Date.parse("2026-10-19T16:00:00Z"); // 01:00 JST on 10/20
  expect(db.ledgerDaily(2, now).map((r) => [r.day, r.costUsd])).toEqual([["2026-10-19", 1], ["2026-10-20", 2]]);
  expect(db.ledgerSummary(now).todayUsd).toBe(2);
  expect(db.ledgerDaily(1, now).map((r) => r.day)).toEqual(["2026-10-20"]);
  db.close();
});

test("statusAt moves only on a status change: title, outcome, 確認済み and a patch to the same status leave it", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const base = { id: "t1", workspaceId: null, title: "t", runner: "claude" as const, cwd: "/w", scope: ["/w"], status: "running" as const, runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard" as const, resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown" as const, reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1_000, createdAt: 1_000, updatedAt: 1_000 };
  db.insertTask(base);
  expect(db.getTask("t1")!.statusAt).toBe(1_000);
  db.updateTask("t1", { title: "renamed", updatedAt: 2_000 });
  db.updateTask("t1", { status: "running", updatedAt: 2_500 });
  expect(db.getTask("t1")!).toMatchObject({ statusAt: 1_000, updatedAt: 2_500 });
  db.updateTask("t1", { status: "done", updatedAt: 3_000 });
  expect(db.getTask("t1")!.statusAt).toBe(3_000);
  db.updateTask("t1", { outcome: "finished", updatedAt: 4_000 });
  db.updateTask("t1", { reviewedAt: 5_000, updatedAt: 5_000 });
  db.updateTask("t1", { judgedResult: "finished", judgedReason: "ok", judgedBy: "claude:x", updatedAt: 6_000 });
  expect(db.getTask("t1")!).toMatchObject({ status: "done", statusAt: 3_000, updatedAt: 6_000 });
  // a reply runs it again: running from that turn on
  db.updateTask("t1", { status: "running", updatedAt: 7_000 });
  expect(db.getTask("t1")!).toMatchObject({ statusAt: 7_000, createdAt: 1_000 });
  db.close();
});

test("migration: outcome from stops — a done Task takes the outcome its open stop records decide; a reviewed one, one without records or open stops and a running one are left", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  const put = raw.query("INSERT INTO tasks (id, workspace_id, title, runner, cwd, scope, status, outcome, reviewed_at, created_at, updated_at, status_at) VALUES (?, 'ws', ?, 'claude', '/tmp', '[]', ?, ?, ?, 1000, 9000, 9000)");
  const stopJson = (id: string, reason: string, state: string, conditions: unknown[] = []) => JSON.stringify({ t: "stop.record", stop: { id, work: { workspaceId: "ws", issue: null, taskId: "x" }, op: "ask", target: "t", reason, evidence: "e", safety: "unknown", conditions, answer: null, actions: [], state, at: 1 } });
  const ev = raw.query("INSERT INTO events (task_id, seq, ts, json) VALUES (?, 1, 1, ?)");
  put.run("t_decision", "d", "done", "finished", null);
  ev.run("t_decision", stopJson("s", "decision", "waiting"));
  put.run("t_depends", "w", "done", "needs_action", null);
  ev.run("t_depends", stopJson("s", "depends", "waiting", [{ key: "pr#12", value: "open", met: false }]));
  put.run("t_reviewed", "r", "done", "finished", 5000);
  ev.run("t_reviewed", stopJson("s", "decision", "waiting"));
  put.run("t_none", "n", "done", "unknown", null);
  // its stop was resolved and a later turn without a stop was judged: the judge's outcome stays
  put.run("t_closed", "c", "done", "needs_action", null);
  ev.run("t_closed", stopJson("s", "decision", "resolved"));
  put.run("t_running", "g", "running", "unknown", null);
  ev.run("t_running", stopJson("s", "decision", "waiting"));
  raw.exec("PRAGMA user_version = 6");
  raw.close();
  const db = new Db(path);
  const outcomes = Object.fromEntries(["t_decision", "t_depends", "t_reviewed", "t_none", "t_closed", "t_running"].map((id) => [id, db.getTask(id)!.outcome]));
  expect(outcomes).toEqual({ t_decision: "needs_action", t_depends: "waits", t_reviewed: "finished", t_none: "unknown", t_closed: "needs_action", t_running: "unknown" });
  expect(db.getTask("t_decision")!.updatedAt).toBe(9000);
  db.close();
  // run once: a person's later change is not undone by the next open
  const again = new Database(path);
  again.query("UPDATE tasks SET outcome = 'finished' WHERE id = 't_decision'").run();
  again.close();
  const reopened = new Db(path);
  expect(reopened.getTask("t_decision")!.outcome).toBe("finished");
  reopened.close();
});

test("statusAt migration: a tasks table without status_at gets each row's updated_at", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  raw.exec("ALTER TABLE tasks DROP COLUMN status_at");
  const put = raw.query("INSERT INTO tasks (id, workspace_id, title, runner, cwd, scope, status, created_at, updated_at) VALUES (?, 'ws', ?, 'claude', '/tmp', '[]', ?, ?, ?)");
  put.run("t_old", "old", "done", 1_000, 9_000);
  put.run("t_run", "run", "running", 2_000, 3_000);
  raw.close();
  const db = new Db(path);
  expect(db.getTask("t_old")!).toMatchObject({ statusAt: 9_000, updatedAt: 9_000 });
  expect(db.getTask("t_run")!).toMatchObject({ statusAt: 3_000, updatedAt: 3_000 });
  db.close();
  const check = new Database(path);
  expect((check.query("SELECT count(*) AS n FROM tasks WHERE status_at IS NULL").get() as { n: number }).n).toBe(0);
  check.close();
});

test("migration: grants move under their task's repository as the person's, once; the answers remembered as used become spent sources", () => {
  const path = join(dir, "switchboard.db");
  const pre = new Db(path);
  const a = pre.upsertWorkspace({ name: "a", path: "/w/a", kind: "repo" });
  const none = pre.upsertWorkspace({ name: "none", path: "/w/none", kind: "repo" });
  pre.setWorkspaceBacklogSource(a.id, { service: "github", host: "github.com", repository: "O/A", project: { owner: "O", number: 1 } });
  pre.setSetting("mergeGrantAnswers", ["op_1", "op_2"]);
  pre.close();
  const raw = new Database(path);
  const put = raw.query("INSERT INTO tasks (id, workspace_id, title, runner, cwd, scope, status, outcome, created_at, updated_at, status_at) VALUES (?, ?, 't', 'claude', '/tmp', '[]', 'done', 'unknown', 1, 1, 1)");
  put.run("t_a", a.id);
  put.run("t_none", none.id);
  raw.exec("DELETE FROM task_grants");
  raw.exec("INSERT INTO merge_grants (task_id, kind, target, at) VALUES ('t_a', 'merge', 12, 100), ('t_a', 'scope', 7, 300), ('t_none', 'merge', 12, 100), ('t_gone', 'merge', 12, 100)");
  raw.exec("PRAGMA user_version = 7");
  raw.close();
  const db = new Db(path);
  expect(db.sqlite.query("SELECT task_id, repo, kind, target, by, source, at FROM task_grants ORDER BY kind, source, target").all()).toEqual([
    { task_id: "t_a", repo: "o/a", kind: "merge", target: 12, by: "owner", source: "", at: 100 },
    { task_id: "t_a", repo: "o/a", kind: "scope", target: 7, by: "owner", source: "", at: 300 },
    { task_id: "", repo: "", kind: "spent", target: 0, by: "owner", source: "op_1", at: 0 },
    { task_id: "", repo: "", kind: "spent", target: 0, by: "owner", source: "op_2", at: 0 },
  ]);
  // a merge grant from before grants had a head answers for no head (the person is asked again); the table keeps the old scope row, which nothing reads
  const H = "a".repeat(40);
  expect([db.hasMergeGrant("t_a", "O/A", "merge", 12, H), db.hasMergeGrant("t_a", "O/A", "merge", 12), db.hasMergeGrant("t_a", "o/b", "merge", 12, H), db.hasMergeGrant("t_none", "o/a", "merge", 12, H)]).toEqual([false, false, false, false]);
  // a grant recorded with the head answers for that head of that repository only, whatever case the sha is asked in
  db.recordMergeGrant({ taskId: "t_a", repo: "O/A", kind: "merge", target: 12, by: "owner", head: H }, 100);
  expect([db.hasMergeGrant("t_a", "O/A", "merge", 12, H.toUpperCase()), db.hasMergeGrant("t_a", "o/a", "merge", 12, "b".repeat(40)), db.hasMergeGrant("t_a", "o/b", "merge", 12, H)]).toEqual([true, false, false]);
  expect([db.mergeGrantSourceSpent("op_1"), db.mergeGrantSourceSpent("op_3")]).toEqual([true, false]);
  // an old scope row is not read: an answer that only it names is not spent
  db.sqlite.query("INSERT INTO task_grants (task_id, repo, kind, target, by, source, at) VALUES ('t_a', 'o/a', 'scope', 8, 'owner', 'op_s', 400)").run();
  expect(db.mergeGrantSourceSpent("op_s")).toBe(false);
  // the setting stays where a rolled-back release reads it: that release must still know the answers it already used
  expect(db.getSetting<unknown>("mergeGrantAnswers", null)).toEqual(["op_1", "op_2"]);
  // a grant another Task's text left does not answer, and does not hide the person's
  db.recordMergeGrant({ taskId: "t_a", repo: "o/a", kind: "merge", target: 13, by: "task:t_x", head: H });
  db.recordMergeGrant({ taskId: "t_a", repo: "o/a", kind: "merge", target: 13, by: "api", head: H });
  expect(db.hasMergeGrant("t_a", "o/a", "merge", 13, H)).toBe(false);
  db.recordMergeGrant({ taskId: "t_a", repo: "o/a", kind: "merge", target: 12, by: "task:t_x", head: H }, 999);
  expect(db.mergeGrantAt("t_a", "o/a", "merge", 12, H)).toBe(100);
  db.close();
  // run once: the old rows stay where a rolled-back release reads them, and are not moved again
  const again = new Database(path);
  again.exec("DELETE FROM task_grants WHERE kind = 'merge'");
  again.close();
  const reopened = new Db(path);
  expect(reopened.hasMergeGrant("t_a", "o/a", "merge", 12, H)).toBe(false);
  expect(reopened.sqlite.query("SELECT COUNT(*) AS n FROM merge_grants").get()).toEqual({ n: 4 });
  reopened.close();
  // a release rolled back to remembers the answers it used in the setting again: back on this release they are spent too,
  // although the move above ran long ago
  const rolledBack = new Database(path);
  rolledBack.query("UPDATE settings SET json = ? WHERE key = 'mergeGrantAnswers'").run(JSON.stringify(["op_1", "op_2", "op_9"]));
  rolledBack.close();
  const back = new Db(path);
  expect([back.mergeGrantSourceSpent("op_9"), back.mergeGrantSourceSpent("op_1"), back.getSetting<unknown>("mergeGrantAnswers", null)]).toEqual([true, true, ["op_1", "op_2", "op_9"]]);
  back.close();
});
test("start: every answer the grants' table knows as spent is in the list the release before reads, in its form and bound, so a rollback does not give its grants again", () => {
  const path = join(dir, "switchboard.db");
  // the release before this one, copied: an answer gives its grants unless the setting's array includes its id; then the id is appended and the newest 200 kept
  const olderReleaseWouldGrant = (db: Db, answerId: string) => !db.getSetting<string[]>("mergeGrantAnswers", []).includes(answerId);
  const olderReleaseRecords = (db: Db, answerId: string) => db.setSetting("mergeGrantAnswers", [...db.getSetting<string[]>("mergeGrantAnswers", []), answerId].slice(-200));
  const list = (db: Db) => db.getSetting<unknown>("mergeGrantAnswers", null);
  const H = "a".repeat(40);
  // answers spent while only the table was written (no list at all), in two grants each
  const pre = new Db(path);
  expect(list(pre)).toBeNull(); // nothing spent: no list is made
  for (const [id, at] of [["op_b", 2_000], ["op_a", 1_000]] as const) for (const target of [12, 13]) pre.recordMergeGrant({ taskId: "t1", repo: "o/a", kind: "merge", target, by: "owner", source: id, head: H }, at);
  pre.recordMergeGrant({ taskId: "t1", repo: "o/a", kind: "answer", target: 7, by: "owner" }, 500); // a grant no answer gave names no id
  expect(list(pre)).toBeNull();
  expect(olderReleaseWouldGrant(pre, "op_a")).toBe(true); // the state a rollback would have met
  pre.close();
  // a database this release has not carried yet (the mark of the one carrying is absent)
  const uncarried = (set?: string[]) => {
    const raw = new Database(path);
    raw.query("DELETE FROM settings WHERE key = 'mergeGrantAnswersCarried'").run();
    if (set) raw.query("INSERT INTO settings (key, json) VALUES ('mergeGrantAnswers', ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json").run(JSON.stringify(set));
    raw.close();
  };
  uncarried();
  const db = new Db(path);
  expect(list(db)).toEqual(["op_a", "op_b"]); // an array of id strings, in the order they were spent
  expect([olderReleaseWouldGrant(db, "op_a"), olderReleaseWouldGrant(db, "op_b"), olderReleaseWouldGrant(db, "op_new")]).toEqual([false, false, true]);
  db.close();
  // a short list from the release before: what it holds stays in its place, the missing ones follow
  uncarried(["op_old", "op_b"]);
  const merged = new Db(path);
  expect(list(merged)).toEqual(["op_old", "op_b", "op_a"]);
  expect(merged.mergeGrantSourceSpent("op_old")).toBe(true);
  // the next start changes nothing, and that release's own write goes on from it
  const json = () => (merged.sqlite.query("SELECT json FROM settings WHERE key = 'mergeGrantAnswers'").get() as { json: string }).json;
  const was = json();
  merged.close();
  const again = new Db(path);
  expect((again.sqlite.query("SELECT json FROM settings WHERE key = 'mergeGrantAnswers'").get() as { json: string }).json).toBe(was);
  olderReleaseRecords(again, "op_new");
  expect(list(again)).toEqual(["op_old", "op_b", "op_a", "op_new"]);
  again.close();
  // a full list at the first carrying: the bound is that release's, and what goes is the list's own oldest, never its
  // newest — an answer that release spent a moment ago, while rolled back, which this table has no time for
  uncarried([...Array.from({ length: 199 }, (_, i) => `op_x${i}`), "op_rolled_back"]);
  const bounded = new Db(path);
  const kept = list(bounded) as string[];
  expect(kept).toHaveLength(200);
  expect(kept.slice(0, 2)).toEqual(["op_x2", "op_x3"]);
  expect(kept.slice(-3)).toEqual(["op_rolled_back", "op_a", "op_b"]);
  expect([olderReleaseWouldGrant(bounded, "op_a"), olderReleaseWouldGrant(bounded, "op_b"), olderReleaseWouldGrant(bounded, "op_rolled_back")]).toEqual([false, false, false]);
  bounded.close();
  // carried once: start after start the list stays as it is (an id the bound dropped does not come back to push out the
  // next one), so the answer spent while rolled back is still known after any number of starts
  for (let i = 0; i < 5; i++) {
    const next = new Db(path);
    expect(list(next)).toEqual(kept);
    next.close();
  }
});
test("migration: the global backlogSweep moves to every workspace once and leaves settings", () => {
  const path = join(dir, "switchboard.db");
  const pre = new Db(path);
  pre.upsertWorkspace({ name: "sb", path: "/w/sb", kind: "meta" });
  pre.upsertWorkspace({ name: "lib", path: "/w/lib", kind: "repo" });
  pre.setSetting("settings", { backlogSweep: { implement: 2, plan: 0 }, titles: { auto: false } });
  pre.close();
  const raw = new Database(path);
  raw.exec("ALTER TABLE workspaces DROP COLUMN sweep_implement");
  raw.exec("ALTER TABLE workspaces DROP COLUMN sweep_plan");
  raw.close();
  const db = new Db(path);
  expect(db.listWorkspaces().map((w) => [w.name, w.sweep])).toEqual([["lib", { implement: 2, plan: 0 }], ["sb", { implement: 2, plan: 0 }]]);
  const settings = db.getSetting<Record<string, unknown>>("settings", {});
  expect(settings).toMatchObject({ titles: { auto: false } });
  expect("backlogSweep" in settings).toBe(false);
  // once: a later change is not undone by the next open, and a new workspace starts with 1 / 1
  db.setWorkspaceSweep(db.listWorkspaces().find((w) => w.name === "lib")!.id, { plan: 3 });
  db.close();
  const again = new Db(path);
  expect(again.listWorkspaces().map((w) => [w.name, w.sweep])).toEqual([["lib", { implement: 2, plan: 3 }], ["sb", { implement: 2, plan: 0 }]]);
  expect(again.upsertWorkspace({ name: "app", path: "/w/app", kind: "repo" }).sweep).toEqual({ implement: 1, plan: 1 });
  expect(again.listWorkspaces().find((w) => w.name === "app")!.sweep).toEqual({ implement: 1, plan: 1 });
  again.close();
});

test("api requests: saved as given, rows older than 7 days dropped on the next save", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const DAY = 24 * 3600 * 1000;
  const now = Date.now();
  const row = (ts: number, route: string) => ({ ts, method: "GET", route, status: 200, ms: 1.5, bytes: null });
  db.insertApiRequests([row(now - 8 * DAY, "/api/old")], now - 8 * DAY);
  db.insertApiRequests([row(now - 6 * DAY, "/api/kept"), { ts: now, method: "POST", route: "/api/tasks/:id/send", status: 202, ms: 80.25, bytes: 17 }], now);
  expect(db.sqlite.query("SELECT method, route, status, ms, bytes FROM api_requests ORDER BY ts").all()).toEqual([
    { method: "GET", route: "/api/kept", status: 200, ms: 1.5, bytes: null },
    { method: "POST", route: "/api/tasks/:id/send", status: 202, ms: 80.25, bytes: 17 },
  ]);
  db.close();
});

test("size classes: small up to 1,000 events, medium up to 5,000, large above; no count is no class", () => {
  expect([0, 1000, 1001, 5000, 5001, null].map(sizeClass)).toEqual(["small", "small", "medium", "medium", "large", null]);
});

test("ledger migration: a Task's Claude rows become the difference of the running totals; one-shot rows stay", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  raw.exec("ALTER TABLE ledger DROP COLUMN reported_total");
  const put = raw.query("INSERT INTO ledger (task_id, runner, model, input_tokens, output_tokens, cache_read, cache_write, cost_usd, billed_usd, source, ts) VALUES (?, ?, 'm', 1, 1, 0, 0, ?, ?, ?, ?)");
  const ev = raw.query("INSERT INTO events (task_id, seq, ts, json) VALUES (?, ?, ?, ?)");
  const usage = (source: string) => JSON.stringify({ t: "usage", source, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 });
  // t1: three turns of one process (1.0 → 1.5 → 2.25), a repeat (2.25), then a new session that started from 0 (0.4)
  // t1 resumes s1 on its next turn; t2 has no session to resume
  raw.query("INSERT INTO tasks (id, workspace_id, title, runner, cwd, scope, status, status_at, created_at, updated_at, runner_session_id) VALUES (?, 'ws', 't', 'claude', '/w', '[]', 'done', 1, 1, 1, ?)").run("t1", "s1");
  [1.0, 1.5, 2.25, 2.25, 0.4].forEach((c, i) => {
    put.run("t1", "claude", c, i === 1 ? 7 : c, "reported", 100 + i);
    ev.run("t1", i + 1, 100 + i, usage("reported"));
  });
  put.run("t1", "claude", 0.02, 0.02, "reported", 500); // the judge's one-shot row: no usage event at its time
  put.run("t2", "claude", 3.0, 0, "reported", 600);
  ev.run("t2", 1, 600, usage("reported"));
  put.run("t3", "codex", 0.5, 0.5, "priced", 700); // other runners: left alone
  ev.run("t3", 1, 700, usage("turn"));
  raw.close();
  new Db(path).close();
  const check = new Database(path);
  expect(check.query("SELECT task_id AS t, cost_usd AS c, billed_usd AS b, reported_total AS r FROM ledger ORDER BY id").all()).toEqual([
    { t: "t1", c: 1.0, b: 1.0, r: '{"costUsd":1,"migrated":true,"session":"s1"}' },
    { t: "t1", c: 0.5, b: 7, r: '{"costUsd":1.5,"migrated":true,"session":"s1"}' }, // a billed figure that was not the cost stays
    { t: "t1", c: 0.75, b: 0.75, r: '{"costUsd":2.25,"migrated":true,"session":"s1"}' },
    { t: "t1", c: 0, b: 0, r: '{"costUsd":2.25,"migrated":true,"session":"s1"}' },
    { t: "t1", c: 0.4, b: 0.4, r: '{"costUsd":0.4,"migrated":true,"session":"s1"}' },
    { t: "t1", c: 0.02, b: 0.02, r: null },
    { t: "t2", c: 3.0, b: 0, r: '{"costUsd":3,"migrated":true}' },
    { t: "t3", c: 0.5, b: 0.5, r: null },
  ]);
  check.close();
  // the next start does not move them again
  new Db(path).close();
  const again = new Database(path);
  expect((again.query("SELECT SUM(cost_usd) AS s FROM ledger WHERE task_id = 't1'").get() as { s: number }).s).toBeCloseTo(2.67, 10);
  again.close();
});

test("listStopRecords uses the events_stop index", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const stop = (id: string, taskId: string, at: number) => ({ id, work: { workspaceId: null, issue: 7, taskId }, op: "git push", target: "", reason: "permission" as const, evidence: "", safety: "before-effect" as const, conditions: [], answer: null, actions: [], state: "waiting" as const, at });
  db.appendEventAt("t1", { t: "message.delta", role: "assistant", text: "a" }, 1000);
  db.appendEventAt("t1", { t: "stop.record", stop: stop("s1", "t1", 1001) }, 1001);
  db.appendEventAt("t2", { t: "stop.record", stop: stop("s2", "t2", 1002) }, 1002);
  db.appendEventAt("t1", { t: "message.delta", role: "user", text: '{"t":"stop.record",' }, 1003);
  db.appendEventAt("t1", { t: "stop.record", stop: stop("s3", "t1", 1004) }, 1004);
  db.appendEventAt("t3", { t: "stop.record", stop: stop("s4", "t3", 1005) }, 1005);
  expect(db.listStopRecords(["t2", "t1"]).map((s) => s.id)).toEqual(["s1", "s2", "s3"]);
  const plan = db.sqlite.query(`EXPLAIN QUERY PLAN SELECT ts, seq, json FROM events WHERE task_id = ? AND substr(json, 1, 19) = '{"t":"stop.record",'`).all("t1") as Array<{ detail: string }>;
  expect(plan.map((p) => p.detail).join("\n")).toContain("USING INDEX events_stop");
});

test("listEventsByPrefix reads the partial indexes and returns the rows oldest first", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const ask = { t: "permission.ask", id: "a1", tool: "Bash", input: {} } as unknown as AgentEvent;
  db.appendEventAt("t1", { t: "message.delta", role: "assistant", text: "x" }, 1000);
  db.appendEventAt("t2", { t: "message.delta", role: "user", text: "hello" }, 1004);
  db.appendEventAt("t1", ask, 1002);
  db.appendEventAt("t1", { t: "permission.resolved", id: "a1", allow: true } as unknown as AgentEvent, 1003);
  db.appendEventAt("t1", { t: "message.delta", role: "user", text: '{"t":"permission.ask",' }, 1001);
  db.appendEventAt("t3", { t: "session.end", summary: "s" } as unknown as AgentEvent, 1005);
  db.appendEventAt("t3", { t: "stop.record", stop: { id: "s1" } } as unknown as AgentEvent, 1006);
  const all = db.listEventsByPrefix(['{"t":"permission.ask",', '{"t":"permission.resolved",', '{"t":"message.delta","role":"user"', '{"t":"stop.record",']);
  expect(all.map((e) => [e.taskId, e.ts, e.ev.t])).toEqual([["t1", 1001, "message.delta"], ["t1", 1002, "permission.ask"], ["t1", 1003, "permission.resolved"], ["t2", 1004, "message.delta"], ["t3", 1006, "stop.record"]]);
  expect(db.listEventsByPrefix(['{"t":"stop.record",']).map((e) => e.ev.t)).toEqual(["stop.record"]);
  expect(() => db.listEventsByPrefix(['{"t":"session.end",'])).toThrow();
  expect(db.listEventsByPrefix([])).toEqual([]);
  const plan = (db.sqlite.query(`EXPLAIN QUERY PLAN ${eventsByPrefixSql(['{"t":"permission.ask",', '{"t":"permission.resolved",', '{"t":"message.delta","role":"user"', '{"t":"stop.record",'])}`).all() as Array<{ detail: string }>).map((p) => p.detail).join("\n");
  for (const name of ["events_ask", "events_resolved", "events_user_say", "events_stop"]) expect(plan).toContain(`INDEX ${name}`);
  expect(plan).not.toMatch(/SCAN events$/m); // a bare SCAN is the full table; "SCAN events USING INDEX" reads the partial index only
});

test("listBacklogRecords keeps a copy until the repository's records change", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.putBacklogSnapshot(A, { records: entries(issue()), cursor: "c1", syncedAt: 1000 });
  db.putBacklogSnapshot(B, { records: entries(issue({ title: "other" }), "I_other"), cursor: "c2", syncedAt: 2000 });
  const title = () => (db.listBacklogRecords(A, "issue")[0]!.remote as BacklogIssueData).title;
  const key = { ...A, objectKind: "issue" as const, externalId: "I_12" };

  const first = db.listBacklogRecords(A);
  expect(db.listBacklogRecords(A)).toBe(first);
  expect(Object.isFrozen(first)).toBe(true);
  expect(Object.isFrozen((first.find((r) => r.objectKind === "issue")!.remote as BacklogIssueData).labels)).toBe(true);
  expect(db.listBacklogRecords(A, "comment").map((r) => r.externalId)).toEqual(["I_12_c1"]);

  // another repository's write keeps the copy
  db.setBacklogRecordRemote({ ...B, objectKind: "issue", externalId: "I_other" }, issue({ title: "b2" }));
  expect(db.listBacklogRecords(A)).toBe(first);

  // every kind of write is seen: an import, a stored remote, an edit, a delete, an UPDATE no method wraps
  db.putBacklogSnapshot(A, { records: entries(issue({ title: "imported" })), cursor: "c3", syncedAt: 3000 });
  expect(title()).toBe("imported");
  db.setBacklogRecordRemote(key, issue({ title: "remote" }));
  expect(title()).toBe("remote");
  const before = db.listBacklogRecords(A);
  expect(before.find((r) => r.objectKind === "comment")).toBe(db.listBacklogRecords(A).find((r) => r.objectKind === "comment")!);
  db.setBacklogRecordRemote(key, issue({ title: "one row" }));
  expect(db.listBacklogRecords(A).find((r) => r.objectKind === "comment")).toBe(before.find((r) => r.objectKind === "comment")!); // only the written row is read again
  expect(title()).toBe("one row");
  db.sqlite.query("INSERT INTO backlog_records (service, host, repository, object_kind, external_id, fetch_state) VALUES (?, ?, ?, 'issue', 'I_11', 'unfetched')").run(A.service, A.host, A.repository);
  expect(db.listBacklogRecords(A, "issue").map((r) => r.externalId)).toEqual(["I_11", "I_12"]); // the order of the table
  db.sqlite.query("DELETE FROM backlog_records WHERE external_id = 'I_11'").run();
  db.sqlite.query("UPDATE backlog_records SET fetch_state = 'forbidden' WHERE external_id = 'I_12'").run();
  expect(db.listBacklogRecords(A, "issue")[0]!.fetchState).toBe("forbidden");
  db.deleteBacklogRecord(key);
  expect(db.listBacklogRecords(A, "issue")).toEqual([]);

  // an edit (only `local` changes), the result of a send under a new id (the old id goes), a move to another repository
  db.applyBacklogEdit(A, { records: [{ objectKind: "issue", externalId: "local:1", local: issue({ title: "made here" }) }], operations: [] });
  expect(db.listBacklogRecords(A, "issue").map((r) => (r.local as BacklogIssueData).title)).toEqual(["made here"]);
  db.applyBacklogEdit(A, { records: [{ objectKind: "issue", externalId: "local:1", local: issue({ title: "edited again" }) }], operations: [] });
  expect(db.listBacklogRecords(A, "issue").map((r) => (r.local as BacklogIssueData).title)).toEqual(["edited again"]);
  const [create] = db.applyBacklogEdit(A, { records: [], operations: [{ issue: "local:1", targetKind: "issue", target: "local:1", kind: "create", payload: { title: "made here" } }] });
  db.setBacklogOperationResult(create!, { status: "done", remoteId: "I_99", record: { externalId: "I_99", remote: issue({ number: 99, title: "sent" }) } });
  expect(db.listBacklogRecords(A, "issue").map((r) => [r.externalId, (r.remote as BacklogIssueData).title])).toEqual([["I_99", "sent"]]);
  const C = { ...A, repository: "acme/moved" };
  db.listBacklogRecords(C);
  db.moveBacklogRecords(A, C);
  expect(db.listBacklogRecords(A)).toEqual([]);
  expect(db.listBacklogRecords(C, "issue").map((r) => r.externalId)).toEqual(["I_99"]);
  db.moveBacklogRecords(C, A);

  // read inside a transaction that is rolled back: the rows of that transaction are not kept
  db.setBacklogRecordRemote({ ...key, objectKind: "comment", externalId: "I_12_c1" }, { issue: 12, body: "before", createdAt: "2026-10-02T01:00:00Z" });
  const comment = () => (db.listBacklogRecords(A, "comment")[0]!.remote as { body: string }).body;
  expect(comment()).toBe("before");
  expect(() => db.sqlite.transaction(() => {
    db.setBacklogRecordRemote({ ...key, objectKind: "comment", externalId: "I_12_c1" }, { issue: 12, body: "rolled back", createdAt: "2026-10-02T01:00:00Z" });
    expect(comment()).toBe("rolled back");
    throw new Error("rollback");
  })()).toThrow("rollback");
  expect(comment()).toBe("before");
  db.close();
});

test("listPendingBacklogOperations uses the backlog_operations_open index", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const plan = db.sqlite.query("EXPLAIN QUERY PLAN SELECT * FROM backlog_operations WHERE status != 'done' AND (?1 IS NULL OR (service = ?1 AND host = ?2 AND repository = ?3)) ORDER BY seq").all(null, null, null) as Array<{ detail: string }>;
  expect(plan.map((p) => p.detail).join("\n")).toContain("USING INDEX backlog_operations_open");
  db.close();
});

test("outbound: an existing DB keeps both on, a new DB has both off", () => {
  const path = join(dir, "db.sqlite");
  const fresh = new Db(path);
  expect(fresh.getSetting<unknown>("settings", null)).toBeNull();
  fresh.insertTask({ id: "t1", workspaceId: null, title: "t1", runner: "claude", cwd: "/work/app", scope: ["/work/app"], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "finished", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1, createdAt: 1, updatedAt: 1 });
  fresh.setSetting("settings", { titles: { auto: false } });
  fresh.close();
  // from before this migration: it has Tasks
  const old = new Database(path);
  old.exec("PRAGMA user_version = 3");
  old.close();
  const again = new Db(path);
  expect(again.getSetting<unknown>("settings", null)).toMatchObject({ titles: { auto: false }, outbound: { classifierLog: true, runnerTelemetry: true } }); // what was saved stays
  again.close();
  // without Tasks (a new environment) nothing is written
  const empty = new Db(join(dir, "empty.sqlite"));
  expect(empty.getSetting<unknown>("settings", null)).toBeNull();
  empty.close();
  const old2 = new Database(join(dir, "empty.sqlite"));
  old2.exec("PRAGMA user_version = 3");
  old2.close();
  const reopened = new Db(join(dir, "empty.sqlite"));
  expect(reopened.getSetting<unknown>("settings", null)).toBeNull();
  reopened.close();
});

test("delegated model note migration: the （試験） tail of the status note is dropped once; a tool call that quotes it stays", () => {
  const path = join(dir, "db.sqlite");
  const oldNote = "Task ごとの実装は claude-sonnet-5-5 に任せます（試験）";
  const d = new Db(path);
  d.appendEvent("t1", { t: "status", text: oldNote });
  d.appendEvent("t1", { t: "tool.call", id: "c1", name: "Bash", input: { command: `echo "${oldNote}"` } } as AgentEvent);
  d.appendEvent("t1", { t: "status", text: "Task ごとの実装は  に任せます（試験）" }); // no model: not a note
  d.close();
  const old = new Database(path);
  old.exec("PRAGMA user_version = 4");
  old.close();
  const again = new Db(path);
  const evs = again.listEvents("t1");
  expect(evs[0]!.ev).toEqual({ t: "status", text: delegatedNote("claude-sonnet-5-5") });
  expect(ruleMetrics(evs).delegatedModel).toBe("claude-sonnet-5-5");
  expect(JSON.stringify(evs[1]!.ev)).toContain(oldNote);
  expect(evs[2]!.ev).toEqual({ t: "status", text: "Task ごとの実装は  に任せます（試験）" });
  expect((again.sqlite.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(13);
  again.close();
});

test("human answer migration: extra none becomes complexity and detour none, extra some is dropped, other rows stay", () => {
  const path = join(dir, "db.sqlite");
  const d = new Db(path);
  d.upsertEval({ taskId: "a", source: "human", by: "user", rubric: null, json: { rating: 1, comment: "c", intent: "wrong", extra: "none", value: "unused", by: "user", ts: 1 }, ts: 1 });
  d.upsertEval({ taskId: "b", source: "human", by: "user", rubric: null, json: { rating: 3, comment: "", extra: "some", by: "user", ts: 2 }, ts: 2 });
  d.upsertEval({ taskId: "c", source: "human", by: "user", rubric: null, json: { rating: 4, comment: "", by: "user", ts: 3 }, ts: 3 });
  d.close();
  const old = new Database(path);
  old.exec("PRAGMA user_version = 5");
  old.close();
  const again = new Db(path);
  expect(again.getEval("a", "human")!.json).toEqual({ rating: 1, comment: "c", intent: "wrong", complexity: "none", detour: "none", value: "unused", by: "user", ts: 1 });
  expect(again.getEval("b", "human")!.json).toEqual({ rating: 3, comment: "", by: "user", ts: 2 });
  expect(again.getEval("c", "human")!.json).toEqual({ rating: 4, comment: "", by: "user", ts: 3 });
  expect((again.sqlite.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(13);
  again.close();
});

test("repeated thinking status is folded once at open", () => {
  const path = join(dir, "db.sqlite");
  const thinking = { t: "status", text: "thinking" } as const;
  const d = new Db(path);
  for (let i = 0; i < 5; i++) d.appendEvent("a", thinking);
  d.appendEvent("a", { t: "message.delta", role: "assistant", text: "答え" });
  for (let i = 0; i < 3; i++) d.appendEvent("a", thinking);
  d.appendEvent("b", thinking);
  d.appendEvent("b", thinking);
  d.appendEvent("b", { t: "status", text: "使用上限で止まりました" });
  d.appendEvent("b", { t: "status", text: "使用上限で止まりました" });
  d.close();
  // from before this migration
  const old = new Database(path);
  old.exec("PRAGMA user_version = 1");
  old.close();
  const kinds = (db: Db, id: string) => db.listEvents(id).map((e) => (e.ev.t === "status" ? e.ev.text : e.ev.t));
  const again = new Db(path);
  expect(kinds(again, "a")).toEqual(["thinking", "message.delta", "thinking"]);
  expect(kinds(again, "b")).toEqual(["thinking", "使用上限で止まりました", "使用上限で止まりました"]);
  // the task's last row stays: its last seq and ts do not move
  expect(again.listEvents("a").at(-1)!.seq).toBe(9);
  expect((again.sqlite.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(13);
  // once: a run written after it (an old daemon's copy restored, say) is not read again at the next open
  again.appendEvent("a", thinking);
  again.close();
  const third = new Db(path);
  expect(kinds(third, "a")).toEqual(["thinking", "message.delta", "thinking", "thinking"]);
  third.close();
});

test("migration: a session.start without effort gets its task's effort (null = \"\"), and a second open changes nothing", () => {
  const path = join(dir, "db-effort.sqlite");
  const d = new Db(path);
  const base = { workspaceId: null, title: "t", runner: "claude", cwd: "/x", scope: ["/x"] as string[], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1, createdAt: 1, updatedAt: 1 } as const;
  d.insertTask({ ...base, id: "hi", effort: "high" });
  d.insertTask({ ...base, id: "none", effort: null });
  const start = { t: "session.start", runner: "claude", cwd: "/x" } as const;
  d.appendEvent("hi", start);
  d.appendEvent("hi", { ...start, effort: "low" }); // already stamped: left alone
  d.appendEvent("none", start);
  d.appendEvent("hi", { t: "status", text: "x" });
  d.close();
  const efforts = (db: Db, id: string) => db.listEvents(id).filter((e) => e.ev.t === "session.start").map((e) => (e.ev as { effort?: string }).effort);
  const again = new Db(path);
  expect(efforts(again, "hi")).toEqual(["high", "low"]);
  expect(efforts(again, "none")).toEqual([""]);
  again.close();
  const third = new Db(path);
  expect(efforts(third, "hi")).toEqual(["high", "low"]);
  expect(efforts(third, "none")).toEqual([""]);
  third.close();
});

// Before the schema is moved on, the old file is kept where the rescue page's "restore the database" lists it.
const oldDb = (path: string) => {
  new Db(path).close();
  const raw = new Database(path);
  raw.exec("ALTER TABLE tasks DROP COLUMN background; INSERT INTO workspaces (id, name, path, kind, created_at) VALUES ('w', 'w', '/x', 'git', 1)");
  raw.close();
};

test("migrate: a database without queued_at / queued_prompt gets both columns added and keeps its rows", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  raw.exec("ALTER TABLE tasks DROP COLUMN queued_at; ALTER TABLE tasks DROP COLUMN queued_prompt; ALTER TABLE tasks DROP COLUMN queued_attachments");
  raw.exec("INSERT INTO tasks (id, title, runner, cwd, scope, status, created_at, updated_at, status_at) VALUES ('t_old', 'old', 'claude', '/x', '[]', 'idle', 1, 1, 1)");
  raw.close();
  const db = new Db(path);
  const cols = (db.sqlite.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).map((c) => c.name);
  expect(cols).toContain("queued_at");
  expect(cols).toContain("queued_prompt");
  expect(cols).toContain("queued_attachments");
  expect(db.getTask("t_old")!.queuedAt).toBeNull();
  db.setQueued("t_old", "p", 5, []);
  expect(db.getTask("t_old")!.queuedAt).toBe(5);
  db.close();
  const again = new Db(path); // idempotent, and the wait survives a reopen
  expect(again.listQueuedTasks().map((t) => t.id)).toEqual(["t_old"]);
  again.close();
});

test("queued_at / queued_prompt are written only by setQueued / takeQueued, and a status that leaves idle clears both", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const base = { workspaceId: null, title: "t", runner: "claude" as const, cwd: "/w", scope: ["/w"], status: "idle" as const, runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard" as const, resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown" as const, reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1, createdAt: 1, updatedAt: 1 };
  const prompt = (id: string) => (db.sqlite.query("SELECT queued_prompt FROM tasks WHERE id = ?").get(id) as { queued_prompt: string | null }).queued_prompt;
  // a row is never inserted waiting: the wait has no prompt then
  expect(db.insertTask({ ...base, id: "t_in", queuedAt: 7 }).queuedAt).toBeNull();
  expect(db.getTask("t_in")!.queuedAt).toBeNull();
  expect(db.listQueuedTasks()).toEqual([]);
  db.insertTask({ ...base, id: "t_q" });
  db.setQueued("t_q", "p", 5, []);
  expect(db.updateTask("t_q", { title: "renamed" })!.queuedAt).toBe(5); // another patch keeps the wait
  expect(prompt("t_q")).toBe("p");
  db.queueReply("t_q", "again", 6, ["att_a"], { resume: false });
  db.queueReply("t_q", "more", 7, ["att_b"], { resume: false });
  expect(db.takeQueued("t_q")).toEqual({ prompt: "p\n\nagain\n\nmore", attachmentIds: ["att_a", "att_b"], resume: false, synthetic: false }); // ids follow the replies, the columns are cleared
  expect(db.takeQueued("t_q")).toBeNull();
  // an automatic wait stays automatic only while every turn in it is: a person's reply makes it theirs
  db.queueReply("t_q", "auto", 8, [], { resume: true });
  expect(db.isQueuedResume("t_q")).toBe(true);
  db.queueReply("t_q", "auto 2", 9, [], { resume: true });
  expect(db.isQueuedResume("t_q")).toBe(true);
  db.queueReply("t_q", "person", 10, [], { resume: false });
  expect(db.isQueuedResume("t_q")).toBe(false);
  db.queueReply("t_q", "auto 3", 11, [], { resume: true });
  expect(db.isQueuedResume("t_q")).toBe(false);
  expect(db.takeQueued("t_q")).toMatchObject({ resume: false });
  db.queueReply("t_q", "auto", 12, [], { resume: true });
  expect(db.takeQueued("t_q")).toMatchObject({ resume: true });
  expect(db.isQueuedResume("t_q")).toBe(false);
  // a wait is marked not the person's while any turn in it is (synthetic); taking it out clears the mark
  db.queueReply("t_q", "from another", 13, [], { resume: false, synthetic: true });
  db.queueReply("t_q", "person", 14, [], { resume: false });
  expect(db.takeQueued("t_q")).toMatchObject({ synthetic: true });
  db.queueReply("t_q", "person", 15, [], { resume: false });
  expect(db.takeQueued("t_q")).toMatchObject({ synthetic: false });
  expect(db.isQueuedResume("t_q")).toBe(false);
  db.setQueued("t_q", "p", 5, ["att_x"]);
  expect(db.updateTask("t_q", { status: "running" })!.queuedAt).toBeNull(); // started without takeQueued: the wait is gone
  expect((db.sqlite.query("SELECT queued_attachments FROM tasks WHERE id = 't_q'").get() as { queued_attachments: string | null }).queued_attachments).toBeNull();
  expect(db.getTask("t_q")!.queuedAt).toBeNull();
  expect(prompt("t_q")).toBeNull();
  db.updateTask("t_q", { status: "idle" }); // back to idle later: it does not come back into the queue
  expect(db.listQueuedTasks()).toEqual([]);
  db.close();
});

test("migrate: an older database is copied to snapshots/*-before-migrate.db.gz as it was, a current one and a missing one are not", async () => {
  const path = join(dir, "switchboard.db");
  expect(needsMigration(path)).toBe(false);
  expect(await snapshotBeforeMigrate(path, dir)).toBeNull(); // no file
  new Db(path).close();
  expect(needsMigration(path)).toBe(false);
  expect(await snapshotBeforeMigrate(path, dir)).toBeNull(); // current shape
  expect(existsSync(join(dir, "snapshots"))).toBe(false);
  oldDb(path);
  expect(needsMigration(path)).toBe(true);
  const name = await snapshotBeforeMigrate(path, dir, new Date("2026-11-08T01:02:03.456Z"));
  expect(name).toBe("2026-11-08T01-02-03-456Z-before-migrate.db.gz");
  expect(readdirSync(join(dir, "snapshots"))).toEqual([name!]); // no .db / .tmp / .part left
  const copy = join(dir, "restored.db");
  await Bun.write(copy, gunzipSync(readFileSync(join(dir, "snapshots", name!))));
  const snap = new Database(copy, { readonly: true });
  expect((snap.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).some((c) => c.name === "background")).toBe(false);
  expect(snap.query("SELECT id FROM workspaces").all()).toEqual([{ id: "w" }]);
  snap.close();
  expect(needsMigration(path)).toBe(true); // the database itself was not touched
  new Db(path).close();
  expect(needsMigration(path)).toBe(false);
});

test("snapshotBeforeMigrate: with less free disk than copyRoom needs it throws needs/free and leaves no file in snapshots/; with enough it makes the .db.gz", async () => {
  const path = join(dir, "switchboard.db"); oldDb(path);
  const probe = new Database(path, { readonly: true }), need = copyRoom(probe); probe.close();
  await expect(snapshotBeforeMigrate(path, dir, new Date(), () => need - 1)).rejects.toThrow(/needs \d+ MB, \d+ MB free/);
  expect(readdirSync(join(dir, "snapshots"))).toEqual([]); expect((await snapshotBeforeMigrate(path, dir, new Date(), () => need))!.endsWith(".db.gz")).toBe(true);
});

test("snapshotBeforeMigrate with a stand-in: a migration whose stand-in file is in snapshots/ writes no copy and returns the stand-in's name; a missing one is copied as before; a missing one with too little disk throws", async () => {
  const path = join(dir, "switchboard.db"); oldDb(path);
  const standIn = "2026-12-10T19-08-45-000Z-before-e3ef30d.db.gz";
  mkdirSync(join(dir, "snapshots"), { recursive: true });
  await Bun.write(join(dir, "snapshots", standIn), "stands in for the copy from before the migration");
  expect(await snapshotBeforeMigrate(path, dir, new Date("2026-12-10T19:09:00.000Z"), undefined, standIn)).toBe(standIn);
  expect(readdirSync(join(dir, "snapshots"))).toEqual([standIn]); // no before-migrate copy was written
  expect(needsMigration(path)).toBe(true); // the caller migrates next
  new Db(path).close();
  expect(needsMigration(path)).toBe(false);

  const other = join(dir, "other"); mkdirSync(other); oldDb(join(other, "switchboard.db"));
  const missing = "2026-12-10T19-08-45-000Z-before-gone.db.gz";
  expect(await snapshotBeforeMigrate(join(other, "switchboard.db"), other, new Date("2026-12-10T19:09:00.000Z"), undefined, missing)).toMatch(/-before-migrate\.db\.gz$/);
  expect(readdirSync(join(other, "snapshots")).some((n) => n.endsWith("-before-migrate.db.gz"))).toBe(true);

  const short = join(dir, "short"); mkdirSync(short); oldDb(join(short, "switchboard.db"));
  const probe = new Database(join(short, "switchboard.db"), { readonly: true }), need = copyRoom(probe); probe.close();
  await expect(snapshotBeforeMigrate(join(short, "switchboard.db"), short, new Date(), () => need - 1, missing)).rejects.toThrow(/needs \d+ MB, \d+ MB free/);
  expect(existsSync(join(short, "snapshots")) ? readdirSync(join(short, "snapshots")) : []).toEqual([]);
});

test("a Db opened with a longer busyTimeoutMs waits out another connection's write lock held past the default 5 s", async () => {
  const path = join(dir, "wait.sqlite");
  new Db(path).close();
  // another process holds the write lock for 6 s, a little longer than the default wait
  const writer = Bun.spawn(["bun", "-e", `import { Database } from "bun:sqlite"; const d = new Database(process.argv[1]); d.exec("BEGIN IMMEDIATE"); d.exec("CREATE TABLE IF NOT EXISTS w (x)"); console.log("locked"); await Bun.sleep(6000); d.exec("COMMIT");`, path], { stdout: "pipe" });
  const reader = writer.stdout.getReader();
  expect(new TextDecoder().decode((await reader.read()).value)).toContain("locked");
  const started = Date.now();
  const db = new Db(path, { busyTimeoutMs: 30_000 });
  expect(Date.now() - started).toBeGreaterThan(5000);
  db.close();
  await writer.exited;
}, 20_000);

// The columns that receive another machine's rows, and the database's version.

const cols = (sqlite: Database, table: string) => (sqlite.query(`SELECT name FROM pragma_table_info(?)`).all(table) as Array<{ name: string }>).map((c) => c.name);

test("a new database has machine on tasks and src_id on ledger and routing_log, and one row per (task, src_id)", () => {
  const db = new Db(join(dir, "switchboard.db"));
  expect(cols(db.sqlite, "tasks")).toContain("machine");
  expect(cols(db.sqlite, "ledger")).toContain("src_id");
  expect(cols(db.sqlite, "routing_log")).toContain("src_id");
  const put = (task: string, src: number | null) => db.sqlite.query("INSERT INTO ledger (task_id, runner, input_tokens, output_tokens, cache_read, cache_write, cost_usd, source, ts, src_id) VALUES (?, 'claude', 0, 0, 0, 0, 0, 'x', 1, ?)").run(task, src);
  put("t1", 7);
  expect(() => put("t1", 7)).toThrow();
  put("t2", 7); // another Task's row of the same remote id is another row
  put("t1", null);
  put("t1", null); // our own rows have no src_id and never collide
  db.close();
});

const machineTask = (id: string, machine: string | null) => ({ id, workspaceId: null, title: id, runner: "claude" as const, cwd: "/work/app", scope: ["/work/app"], status: "done" as const, runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard" as const, resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "finished" as const, reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1, createdAt: 1, updatedAt: 1, machine });

test("a Task keeps the machine it ran on through insertTask and getTask; none is this instance's", () => {
  const db = new Db(join(dir, "switchboard.db"));
  db.insertTask(machineTask("t_pc", "pc1"));
  db.insertTask(machineTask("t_here", null));
  expect(db.getTask("t_pc")?.machine).toBe("pc1");
  expect(db.getTask("t_here")?.machine).toBeNull();
  db.close();
});

test("a database from before the columns gains them and keeps its rows (a Task with no machine is this instance's)", () => {
  const path = join(dir, "switchboard.db");
  const first = new Db(path);
  first.sqlite.query("INSERT INTO ledger (task_id, runner, input_tokens, output_tokens, cache_read, cache_write, cost_usd, source, ts) VALUES ('t1', 'claude', 1, 2, 3, 4, 5, 'x', 1)").run();
  first.insertTask(machineTask("t1", null));
  first.close();
  const raw = new Database(path);
  raw.exec("DROP INDEX ledger_src; DROP INDEX routing_log_src; ALTER TABLE tasks DROP COLUMN machine; ALTER TABLE ledger DROP COLUMN src_id; ALTER TABLE routing_log DROP COLUMN src_id");
  expect(cols(raw, "ledger")).not.toContain("src_id");
  raw.close();

  const db = new Db(path);
  expect(cols(db.sqlite, "tasks")).toContain("machine");
  expect(cols(db.sqlite, "routing_log")).toContain("src_id");
  expect(db.sqlite.query("SELECT task_id AS t, input_tokens AS i, src_id AS s FROM ledger").all()).toEqual([{ t: "t1", i: 1, s: null }]);
  expect(db.getTask("t1")).toMatchObject({ id: "t1", title: "t1", machine: null });
  db.close();
});

test("schemaLevel is the column count of the shape this code writes, not of an open file", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const tables = (db.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%'").all() as Array<{ name: string }>).map((t) => t.name);
  const total = tables.reduce((n, t) => n + cols(db.sqlite, t).length, 0);
  expect(schemaLevel()).toBe(total);
  expect(total).toBeGreaterThan(100);
  // a long-used file keeps a column the code no longer declares: the level stays the code's
  db.sqlite.exec("ALTER TABLE settings ADD COLUMN leftover TEXT");
  db.close();
  const again = new Db(join(dir, "switchboard.db"));
  expect(schemaLevel()).toBe(total);
  again.close();
});

test("cleanup status after the end does not count in the task's duration", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const T0 = 1_000_000;
  const mk = (id: string): Task => ({ id, workspaceId: null, title: id, runner: "claude", cwd: "/w", scope: ["/w"], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: { suggested: "claude", ruleId: "r", reason: "x", overridden: false, suggestedModel: null, chosenModel: null, llm: null }, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "finished", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: T0, createdAt: T0, updatedAt: T0 + 60_000 });
  const durations = () => Object.fromEntries(db.routingLog().map((r) => [r.taskId, r.durationMs]));
  const medians = () => db.routingStats(30, T0 + 1000).byRunner[0]!.medianDurationMs;

  db.insertTask(mk("work"));
  db.appendEventAt("work", { t: "session.start", runner: "claude", cwd: "/w" }, T0 + 1000);
  db.appendEventAt("work", { t: "session.end", status: "ok", summary: "s" }, T0 + 10_000);
  db.insertTask(mk("notes"));
  db.appendEventAt("notes", { t: "status", text: "a" }, T0 + 2000);
  db.appendEventAt("notes", { t: "status", text: "b" }, T0 + 4000);
  const before = { durations: durations(), median: medians() };
  expect(before.durations).toEqual({ work: 10_000, notes: 4000 }); // only `status` events: up to the last event

  db.appendEventAt("work", { t: "status", text: "コンテナの片付けを飛ばしました（dockerd が応答しません）" }, T0 + 15_000);
  db.appendEventAt("work", { t: "status", text: "stop note" }, T0 + 20_000);
  expect({ durations: durations(), median: medians() }).toEqual(before);
  expect(db.listEvents("work").at(-1)!.ev).toEqual({ t: "status", text: "stop note" });
  db.close();
});

test("evalsList carries the judge's result beside the outcome, to be compared on the list", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const base = { workspaceId: null, runner: "claude" as const, cwd: "/work/app", scope: ["/work/app"], runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard" as const, resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, reviewedAt: null, archivedAt: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1, createdAt: 1, updatedAt: 1 };
  db.insertTask({ ...base, id: "n", title: "n", status: "done", outcome: "finished", judgedResult: null, judgedReason: null, judgedBy: null });
  db.insertTask({ ...base, id: "j", title: "j", status: "done", outcome: "finished", judgedResult: "needs_action", judgedReason: "r", judgedBy: "codex:m" });
  const rows = db.evalsList({ limit: 10 });
  expect(rows.find((r) => r.taskId === "n")).toMatchObject({ outcome: "finished", judgedResult: null });
  expect(rows.find((r) => r.taskId === "j")).toMatchObject({ outcome: "finished", judgedResult: "needs_action" });
  db.close();
});

test("stored outcome: a waiting or failed Task is never written needs_action / failed, and an impossible pair is refused", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const base = { workspaceId: null, runner: "claude" as const, cwd: "/work/app", scope: ["/work/app"], runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard" as const, resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1, createdAt: 1, updatedAt: 1 };
  const stored = (id: string) => (db.sqlite.query("SELECT outcome FROM tasks WHERE id = ?").get(id) as { outcome: string }).outcome;
  db.insertTask({ ...base, id: "t", title: "t", status: "running", outcome: "unknown" });
  for (const [status, shown] of [["waiting", "needs_action"], ["done", "needs_action"], ["error", "failed"]] as const) {
    expect(db.updateTask("t", { status })?.outcome).toBe(shown);
    // what is read is derived; what is written is not
    expect(db.getTask("t")?.outcome).toBe(shown);
    expect(stored("t")).toBe(status === "done" ? "needs_action" : "unknown");
    if (status === "done") db.updateTask("t", { outcome: "unknown" });
    if (status === "error") expect(() => db.updateTask("t", { outcome: "finished" })).toThrow(InvalidTaskOutcomeError);
  }
  db.updateTask("t", { status: "running" });
  expect(() => db.updateTask("t", { outcome: "finished" })).toThrow(InvalidTaskOutcomeError);
  expect(() => db.updateTask("t", { status: "waiting", outcome: "finished" })).toThrow(InvalidTaskOutcomeError);
  expect(db.getTask("t")).toMatchObject({ status: "running", outcome: "unknown" });
  expect(stored("t")).toBe("unknown");
  // a row written with the outcome it shows is stored without it
  db.insertTask({ ...base, id: "w", title: "w", status: "waiting", outcome: "needs_action" });
  expect(stored("w")).toBe("unknown");
  expect(db.getTask("w")?.outcome).toBe("needs_action");
  expect(() => db.insertTask({ ...base, id: "x", title: "x", status: "error", outcome: "finished" })).toThrow(InvalidTaskOutcomeError);
  // the reads in SQL agree with the derived value
  db.insertTask({ ...base, id: "e", title: "e", status: "error", outcome: "failed" });
  expect(db.evalsList({ limit: 10 }).find((r) => r.taskId === "e")?.outcome).toBe("failed");
  expect(db.evalsList({ limit: 10 }).find((r) => r.taskId === "w")?.outcome).toBe("needs_action");
  db.close();
});

test("migration fills the policies' totals: a policy saved without them gets the count and the oldest of its kept uses, and stays in the list", () => {
  const path = join(dir, "switchboard.db");
  const subject = { kind: "approval", op: "exec", target: "bun test", conditions: [], head: null };
  const old = (id: string, uses: number[]) => ({
    id, scope: "repo", workspaceId: "w", pbi: null, askId: null, kind: "approval", op: "exec", target: "bun test*", when: [], answer: { kind: "allow" },
    expiresAt: null, revokedAt: null, createdAt: 1, updatedAt: 1, from: subject, uses: uses.map((at) => ({ at, askId: `a${at}`, taskId: null, issue: null, subject })),
  });
  const pre = new Db(path);
  // as stored before the totals existed: two without them (one used, one not), one that has them already, and an entry that is no policy
  pre.setSetting("answerPolicies", [old("pol_used", [300, 100, 200]), old("pol_unused", []), { ...old("pol_new", [500]), useCount: 42, firstUsedAt: 7 }, "junk"]);
  expect(readPolicies(pre).map((p) => p.id)).toEqual(["pol_new"]); // without the migration the old ones are dropped from the list
  pre.close();
  const db = new Db(path);
  const list = readPolicies(db);
  expect(list.map((p) => [p.id, p.useCount, p.firstUsedAt, p.uses.length])).toEqual([["pol_used", 3, 100, 3], ["pol_unused", 0, null, 0], ["pol_new", 42, 7, 1]]);
  const stored = db.getSetting<unknown[]>("answerPolicies", []);
  expect(stored[3]).toBe("junk"); // what is not a policy is left as it was
  db.close();
  // a second open changes nothing
  const again = new Db(path);
  expect(again.getSetting<unknown[]>("answerPolicies", [])).toEqual(stored);
  again.close();
});

test("ledger billing migration: rows from before the billing kind get the kind their own figures say; no row and no figure changes", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  raw.exec("ALTER TABLE ledger DROP COLUMN billing");
  const put = raw.query("INSERT INTO ledger (task_id, runner, model, input_tokens, output_tokens, cache_read, cache_write, cost_usd, billed_usd, source, ts) VALUES ('t', ?, ?, 1, 1, 0, 0, ?, ?, 'reported', ?)");
  const rows: Array<[string, string | null, number, number]> = [
    ["claude", "claude-opus-5-5", 1.5, 0], // under the plan
    ["claude", "claude-opus-5-5", 0.5, 0.5], // charged: the same model on another kind
    ["claude", "global.anthropic.claude-haiku-5-5", 0.25, 0.25], // Amazon Bedrock by its model id
    ["claude", null, 0.1, 0],
    ["codex", "gpt-6-luna", 2, 0],
    ["custom:sample", "gemini-3", 3, 3],
    ["custom:sample", "gemini-unknown", 0, 0], // cost nothing: follows the charged rows
  ];
  rows.forEach((r, i) => put.run(r[0], r[1], r[2], r[3], 1000 + i));
  const before = raw.query("SELECT COUNT(*) AS n, SUM(billed_usd) AS billed, SUM(cost_usd) AS cost FROM ledger").get();
  raw.close();
  expect(needsMigration(path)).toBe(true);
  const db = new Db(path);
  expect(db.sqlite.query("SELECT COUNT(*) AS n, SUM(billed_usd) AS billed, SUM(cost_usd) AS cost FROM ledger").get()).toEqual(before);
  expect((db.sqlite.query("SELECT billing FROM ledger ORDER BY ts").all() as Array<{ billing: string }>).map((r) => r.billing)).toEqual(["claude.ai", "console", "bedrock", "claude.ai", "subscription", "api", "api"]);
  // a row recorded from now on keeps the kind it is given
  db.insertLedger({ session: null, taskId: "t", runner: "claude", model: "m", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 1, billedUsd: 1, billing: "console", source: "reported", ts: 2000 });
  db.insertLedger({ session: null, taskId: "t", runner: "codex", model: "m", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 1, billedUsd: 0, billing: "subscription", source: "reported", ts: 2001 });
  expect((db.sqlite.query("SELECT billing FROM ledger WHERE ts >= 2000 ORDER BY ts").all() as Array<{ billing: string }>).map((r) => r.billing)).toEqual(["console", "subscription"]);
  db.close();
  expect(needsMigration(path)).toBe(false);
});

// Usage limits per runner and account: an account's rows are what its provider last reported, whichever machine heard it.
const accounts = (map: Record<string, string>) => ({ accountOf: (r: string) => map[r] ?? "" });

test("quota: two accounts of one runner are two rows; quotaFor reads only the account logged in here", () => {
  const db = new Db(join(dir, "switchboard.db"), accounts({ claude: "aaaaaaaaaaaaaaaa" }));
  db.upsertQuota("claude", "five_hour", 0.2, 100, 1000);
  db.upsertQuota("claude", "five_hour", 0.9, 200, 1000, "bbbbbbbbbbbbbbbb"); // a work machine's account, taken in
  expect(db.quotaAll().map((q) => [q.runner, q.account, q.utilization])).toEqual([["claude", "aaaaaaaaaaaaaaaa", 0.2], ["claude", "bbbbbbbbbbbbbbbb", 0.9]]);
  // what this daemon holds and resumes by: the other account at 90% does not stop this machine's Tasks
  expect(db.quotaFor("claude")).toEqual([{ window: "five_hour", utilization: 0.2, resetsAt: 100, ts: 1000 }]);
  db.close();
});

test("migrate: the per-runner quota rows move once to the account logged in here, and opening again adds nothing", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  // a database from before the per-account table: per-runner rows, no quota_by_account. (The test builds the old shape; db.ts itself never removes a table.)
  raw.exec("DROP " + "TABLE quota_by_account");
  raw.exec("INSERT INTO quota (runner, window, utilization, resets_at, ts) VALUES ('claude', 'five_hour', 0.4, 100, 10), ('claude', 'seven_day', 0.7, 900, 11), ('codex', 'five_hour', 0.1, 50, 12)");
  raw.close();
  const opts = accounts({ claude: "aaaaaaaaaaaaaaaa" }); // codex is not logged in: its rows keep the empty name
  let db = new Db(path, opts);
  const moved = [
    { runner: "claude", account: "aaaaaaaaaaaaaaaa", window: "five_hour", utilization: 0.4, resetsAt: 100, ts: 10 },
    { runner: "claude", account: "aaaaaaaaaaaaaaaa", window: "seven_day", utilization: 0.7, resetsAt: 900, ts: 11 },
    { runner: "codex", account: "", window: "five_hour", utilization: 0.1, resetsAt: 50, ts: 12 },
  ];
  expect(db.quotaAll()).toEqual(moved as never);
  expect(db.quotaFor("claude").map((q) => q.window)).toEqual(["five_hour", "seven_day"]);
  db.upsertQuota("claude", "five_hour", 0.5, 100, 20);
  db.close();
  // a second start: the old rows are not copied over the newer report, and another login does not re-file them
  db = new Db(path, accounts({ claude: "bbbbbbbbbbbbbbbb" }));
  expect(db.quotaAll()).toEqual([{ ...moved[0]!, utilization: 0.5, ts: 20 }, moved[1]!, moved[2]!] as never);
  db.close();
});

test("migrate: a start that stopped after making the per-account table still moves the per-runner quota rows on the next start", () => {
  const path = join(dir, "switchboard.db");
  new Db(path).close();
  const raw = new Database(path);
  // what the stopped start left: the new table exists and is empty, the old rows wait, nothing says the move ran
  raw.exec("INSERT INTO quota (runner, window, utilization, resets_at, ts) VALUES ('claude', 'five_hour', 0.4, 100, 10)");
  expect(raw.query("SELECT count(*) AS n FROM quota_by_account").get()).toEqual({ n: 0 });
  raw.close();
  let db = new Db(path, accounts({ claude: "aaaaaaaaaaaaaaaa" }));
  expect(db.quotaAll()).toEqual([{ runner: "claude", account: "aaaaaaaaaaaaaaaa", window: "five_hour", utilization: 0.4, resetsAt: 100, ts: 10 }] as never);
  db.close();
  // once: a later start under another login files nothing again
  db = new Db(path, accounts({ claude: "bbbbbbbbbbbbbbbb" }));
  expect(db.quotaAll().map((q) => q.account)).toEqual(["aaaaaaaaaaaaaaaa"]);
  db.close();
});

test("noteAccount: the account an adapter names on a report is this machine's from then on; rows kept before any was named become its rows", () => {
  const db = new Db(join(dir, "switchboard.db"));
  // before any account is named: reports wait under the empty name, and are what this machine reads
  db.upsertQuota("claude", "five_hour", 0.2, 100, 10);
  db.upsertQuota("claude", "seven_day", 0.3, 900, 10);
  db.upsertQuota("codex", "five_hour", 0.1, 50, 10);
  db.upsertQuota("claude", "five_hour", 0.9, 200, 5, "aaaaaaaaaaaaaaaa"); // the same account's older report, taken in from a work machine
  expect(db.quotaFor("claude").map((q) => q.utilization)).toEqual([0.2, 0.3]);
  db.noteAccount("claude", "aaaaaaaaaaaaaaaa");
  expect(db.accountOf("claude")).toBe("aaaaaaaaaaaaaaaa");
  // the newer of the two reports stays on the account's row; the window it did not have comes over; another runner's rows are untouched
  expect(db.quotaAll().map((q) => [q.runner, q.account, q.window, q.utilization])).toEqual([
    ["claude", "aaaaaaaaaaaaaaaa", "five_hour", 0.2],
    ["claude", "aaaaaaaaaaaaaaaa", "seven_day", 0.3],
    ["codex", "", "five_hour", 0.1],
  ]);
  db.upsertQuota("claude", "five_hour", 0.4, 100, 20);
  expect(db.quotaFor("claude").map((q) => q.utilization)).toEqual([0.4, 0.3]);
  // another login: its reports go to its own rows, and the first account's rows stay where they are
  db.noteAccount("claude", "bbbbbbbbbbbbbbbb");
  db.upsertQuota("claude", "five_hour", 0.05, 300, 30);
  expect(db.quotaFor("claude")).toEqual([{ window: "five_hour", utilization: 0.05, resetsAt: 300, ts: 30 }]);
  expect(db.quotaAll().filter((q) => q.account === "aaaaaaaaaaaaaaaa").map((q) => q.utilization)).toEqual([0.4, 0.3]);
  db.close();
  // the name is kept across a restart
  const again = new Db(join(dir, "switchboard.db"));
  expect(again.accountOf("claude")).toBe("bbbbbbbbbbbbbbbb");
  again.close();
});

test("ledgerSummary: quota rows carry a short account name, never the stored one whole; spend splits by machine and still sums", () => {
  const db = new Db(join(dir, "switchboard.db"), accounts({ claude: "aaaaaaaaaaaaaaaa" }));
  const now = Date.parse("2026-11-10T03:00:00Z");
  db.upsertQuota("claude", "five_hour", 0.2, 0, now);
  db.upsertQuota("claude", "five_hour", 0.9, 0, now, "bbbbbbbbbbbbbbbb");
  const row = (taskId: string, ts: number, costUsd: number, billedUsd = 0, billing: "claude.ai" | "console" | "bedrock" = billedUsd > 0 ? "console" : "claude.ai") => ({ session: null, taskId, runner: "claude" as const, model: null, inputTokens: 1, outputTokens: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd, billedUsd, billing, source: "reported", ts });
  db.insertTask(machineTask("t-here", null) as never);
  db.insertLedger(row("t-here", now - 1000, 1.5, 1));
  db.insertLedger(row("t-here", now - 1000, 0.5, 0, "bedrock"));
  // a machine that holds only its own Tasks has the one line per billing kind
  expect(db.ledgerSummary(now).byMachine).toEqual([
    { machine: null, billing: "bedrock", todayUsd: 0.5, weekUsd: 0.5, billedTodayUsd: 0, billedWeekUsd: 0 },
    { machine: null, billing: "console", todayUsd: 1.5, weekUsd: 1.5, billedTodayUsd: 1, billedWeekUsd: 1 },
  ]);
  db.insertTask(machineTask("t-pc", "pc") as never);
  db.insertLedger(row("t-pc", now - 1000, 3));
  db.insertLedger(row("t-pc", now - 3 * 24 * 3600 * 1000, 5, 0, "bedrock")); // this week, not today
  db.insertLedger(row("t-pc", now - 9 * 24 * 3600 * 1000, 100)); // before the week: nowhere
  const s = db.ledgerSummary(now);
  expect(s.quota.map((q) => [q.runner, q.account, q.utilization])).toEqual([["claude", "aaaaaaaa", 0.2], ["claude", "bbbbbbbb", 0.9]]);
  expect(s.byMachine).toEqual([
    { machine: null, billing: "bedrock", todayUsd: 0.5, weekUsd: 0.5, billedTodayUsd: 0, billedWeekUsd: 0 },
    { machine: null, billing: "console", todayUsd: 1.5, weekUsd: 1.5, billedTodayUsd: 1, billedWeekUsd: 1 },
    { machine: "pc", billing: "bedrock", todayUsd: 0, weekUsd: 5, billedTodayUsd: 0, billedWeekUsd: 0 },
    { machine: "pc", billing: "claude.ai", todayUsd: 3, weekUsd: 3, billedTodayUsd: 0, billedWeekUsd: 0 },
  ]);
  // each machine's kinds add up to what the machine spent
  const ofMachine = (machine: string | null) => s.byMachine.filter((r) => r.machine === machine).reduce((a, r) => [a[0]! + r.todayUsd, a[1]! + r.weekUsd, a[2]! + r.billedTodayUsd, a[3]! + r.billedWeekUsd], [0, 0, 0, 0]);
  expect([ofMachine(null), ofMachine("pc")]).toEqual([[2, 2, 1, 1], [3, 8, 0, 0]]);
  // and the machines' today of one kind adds up to that kind's today in the daily rows
  for (const [billing, today] of [["bedrock", 0.5], ["claude.ai", 3], ["console", 1.5]] as const) {
    const machines = s.byMachine.filter((r) => r.billing === billing).reduce((a, r) => a + r.todayUsd, 0);
    const daily = db.ledgerDaily(7, now, billing).filter((r) => r.day === "2026-11-10").reduce((a, r) => a + r.costUsd, 0);
    expect([billing, machines, daily]).toEqual([billing, today, today]);
  }
  expect([s.todayUsd, s.weekUsd]).toEqual([5, 10]); // the totals are every machine's
  expect(JSON.stringify(s)).not.toContain("aaaaaaaaaaaaaaaa");
  db.close();
});

test("migration stage-auto-history: the stage Tasks there before the first recorded automatic start count as automatic starts, once; a button's start stays 0", () => {
  const raw = new Database(":memory:");
  try {
    raw.exec(SCHEMA);
    const columns = columnsOf(raw);
    for (const m of MIGRATIONS) if (m.number < 55) m.run(raw, columns);
    const add = (id: string, issue: number | null, at = 1, auto = 0) => raw.query("INSERT INTO tasks (id, title, runner, cwd, scope, status, created_at, updated_at, status_at, stage_issue, stage_action, stage_auto) VALUES (?, ?, 'claude', '/w', '[]', 'done', ?, ?, ?, ?, ?, ?)").run(id, id, at, at, at, issue, issue === null ? null : "complete", auto);
    add("old_stage", 5);
    add("old_plain", null);
    // the entries were promoted before this: an automatic start they recorded, and a button's start after it (0 by design)
    add("first_auto", 6, 10, 1);
    add("button_before", 6, 20);
    expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 8 });
    const m55 = MIGRATIONS.find((m) => m.number === 55)!;
    m55.run(raw, columns);
    const autoOf = () => Object.fromEntries((raw.query("SELECT id, stage_auto AS a FROM tasks").all() as { id: string; a: number }[]).map((r) => [r.id, r.a]));
    expect(autoOf()).toEqual({ old_stage: 1, old_plain: 0, first_auto: 1, button_before: 0 });
    expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 9 });
    // a start by the button after it (0) is not turned into an automatic one by the next start of the daemon
    add("button", 5);
    m55.run(raw, columns);
    expect(autoOf()).toEqual({ old_stage: 1, old_plain: 0, first_auto: 1, button_before: 0, button: 0 });
  } finally {
    raw.close();
  }
});

test("migration numbers: no two migrations carry the same number or the same user_version, and the list is the directory in order", () => {
  const numbers = MIGRATIONS.map((m) => m.number);
  expect(numbers.filter((n, i) => numbers.indexOf(n) !== i), "a number two migrations carry").toEqual([]);
  const versions = MIGRATIONS.flatMap((m) => (m.version === undefined ? [] : [m.version]));
  expect(versions.filter((v, i) => versions.indexOf(v) !== i), "a user_version two migrations carry").toEqual([]);
  // in the order they were written: a later one never runs before an earlier one
  expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
  expect(versions).toEqual([...versions].sort((a, b) => a - b));
  // one file each, named by its number and name, and every file is in the list (one left out would never run)
  const files = readdirSync(join(import.meta.dir, "db/migrations")).filter((f) => f !== "index.ts").sort();
  expect(MIGRATIONS.map((m) => `${String(m.number).padStart(4, "0")}-${m.name}.ts`)).toEqual(files);
  // `version` is what `run` leaves in the file, and a migration without one does not move it
  const raw = new Database(":memory:");
  try {
    raw.exec(SCHEMA);
    const version = () => (raw.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    // the same reader the daemon's `migrate` gives them: a table is read once in a run, so a migration that only passes when it is read again fails here too
    const columns = columnsOf(raw);
    for (const m of MIGRATIONS) {
      const before = version();
      m.run(raw, columns);
      expect(version(), `${m.number} ${m.name}`).toBe(m.version ?? before);
    }
    const seen = columnsOf(raw);
    expect(seen("settings").has("probe")).toBe(false);
    raw.exec("ALTER TABLE settings ADD COLUMN probe TEXT");
    expect(seen("settings").has("probe"), "a table is read once per run").toBe(false);
    expect(columnsOf(raw)("settings").has("probe")).toBe(true);
  } finally {
    raw.close();
  }
});

test("tasksOfSessionIds looks in the Tasks' session ids, then the Cloud sessions, then every session.start, and takes the first that has any", () => {
  const db = new Db(join(dir, "switchboard.db"));
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const add = (id: string, over: Partial<Task>) =>
    db.insertTask({ id, workspaceId: null, title: "t", stage: null, runner: "claude", cwd: dir, scope: [dir], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, statusAt: 1, createdAt: 1, updatedAt: 1, ...over } as Task);
  const start = (taskId: string, runnerSessionId: string) => db.appendEvent(taskId, { t: "session.start", runner: "claude", runnerSessionId, cwd: dir });
  add("task_now", { runner: "codex", runnerSessionId: uuid(1) });
  add("task_cloud", { executionMode: "cloud", cloudSession: { id: "session_01abcdefgh", url: "https://claude.ai/code/session_01abcdefgh" } });
  add("task_replaced", { runnerSessionId: uuid(3), archivedAt: 5 });
  start("task_replaced", uuid(2));
  start("task_replaced", uuid(2));
  start("task_replaced", uuid(3));
  // an id a Task holds now is that Task's, though another one once started with it
  add("task_earlier", {});
  start("task_earlier", uuid(1));
  db.appendEvent("task_earlier", { t: "session.end", status: "ok" });

  const found = db.tasksOfSessionIds([uuid(1), "session_01abcdefgh", uuid(2), uuid(9)]);
  expect([...found].map(([id, tasks]) => [id, tasks.map((t) => t.id)])).toEqual([[uuid(1), ["task_now"]], ["session_01abcdefgh", ["task_cloud"]], [uuid(2), ["task_replaced"]]]);
  expect(db.tasksOfSessionIds([]).size).toBe(0);
  const plan = db.sqlite.query(`EXPLAIN QUERY PLAN ${sessionStartTasksSql(2)}`).all(uuid(1), uuid(2)) as Array<{ detail: string }>;
  expect(plan.map((p) => p.detail).join("\n")).toContain("events_session");
  db.close();
});
