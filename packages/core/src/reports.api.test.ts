// test-reads: none
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, Task } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { NO_GH, NO_HISTORY, SCRIPT, fakeAdapter, j, startServer, useCoreDaemon, waitFor } from "./api-test-harness.ts";

useCoreDaemon();

describe("POST /api/reports/query", () => {
  // the real adapters echo the prompt as a user message first; the events of each Task are what the counts below read
  const script: AgentEvent[] = [{ t: "message.delta", role: "user", text: "依頼文" }, ...SCRIPT];
  const daemon = (h: string) => startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(script, { lingers: true })], { port: 0, selfdevChecks: false, gh: NO_GH });
  const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

  test("reads the listed columns, filtered by Workspace, and refuses what is not listed; the database does not change", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-reports-api-"));
    const dirA = mkdtempSync(join(h, "ws-a-"));
    const dirB = mkdtempSync(join(h, "ws-b-"));
    const c = await daemon(h);
    const b = `http://127.0.0.1:${c.server.port}`;
    try {
      const wsA = c.db.upsertWorkspace({ path: dirA, name: "a", kind: "repo" }).id;
      const wsB = c.db.upsertWorkspace({ path: dirB, name: "b", kind: "repo" }).id;
      const create = (workspaceId: string, title: string) => fetch(`${b}/api/tasks`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ workspaceId, title, prompt: "依頼文", runner: "claude" }) }).then(j) as Promise<Task>;
      const ta = await create(wsA, "task a");
      const tb = await create(wsB, "task b");
      expect(ta.workspaceId).toBe(wsA);
      expect(tb.workspaceId).toBe(wsB);
      const query = (sql: string, params: unknown[] = []) => post(`${b}/api/reports/query`, { sql, params }).then(async (r) => ({ status: r.status, body: await r.json() }));

      // (a) a listed table and column, per Workspace: each answer holds only that Workspace's Task
      const rowsOf = async (ws: string) => (await query("SELECT id, title FROM tasks WHERE workspace_id = ? ORDER BY title", [ws])).body;
      expect(await rowsOf(wsA)).toEqual({ columns: ["id", "title"], rows: [[ta.id, "task a"]] });
      expect(await rowsOf(wsB)).toEqual({ columns: ["id", "title"], rows: [[tb.id, "task b"]] });
      expect(await query("SELECT count(*) AS n FROM events WHERE task_id = ?", [ta.id])).toEqual({ status: 200, body: { columns: ["n"], rows: [[expect.any(Number)]] } });

      // (b) anything that is not one SELECT answers 400 and leaves the rows as they were
      const counts = () => c.db.sqlite.query("SELECT (SELECT count(*) FROM tasks) AS t, (SELECT count(*) FROM events) AS e").get();
      const before = counts();
      for (const sql of [
        "DELETE FROM tasks",
        "INSERT INTO workspaces (id, name, path, kind, created_at) VALUES ('x', 'x', '/x', 'git', 1)",
        "UPDATE tasks SET title = 'changed'",
        "CREATE TABLE evil (x)",
        "DROP TABLE tasks",
        "ALTER TABLE tasks ADD COLUMN evil TEXT",
        "ATTACH DATABASE '/tmp/elsewhere.db' AS other",
        "PRAGMA journal_mode = delete",
        "VACUUM",
        "SELECT 1; DELETE FROM tasks",
      ]) expect((await query(sql)).status, sql).toBe(400);
      expect(counts()).toEqual(before);

      // (c) what is not listed answers 403, in every spelling
      for (const sql of [
        "SELECT json FROM settings",
        "SELECT key AS k, json AS v FROM (SELECT * FROM settings)",
        "SELECT runner_session_id FROM tasks",
        "SELECT name FROM sqlite_master",
        "SELECT * FROM tasks",
        "SELECT id FROM passkeys",
        "SELECT count(*) FROM task_grants",
        "SELECT count(*) FROM merge_grants",
        "SELECT config FROM workspaces",
        "WITH c AS (SELECT json FROM settings) SELECT json FROM c",
        "SELECT id FROM tasks WHERE runner_session_id IS NOT NULL",
        "SELECT * FROM pragma_table_info('settings')",
      ]) expect((await query(sql)).status, sql).toBe(403);

      // (d) the body: a SELECT with no sql, or too many values, is a 400 before the query runs
      expect((await post(`${b}/api/reports/query`, {})).status).toBe(400);
      expect((await post(`${b}/api/reports/query`, { sql: "SELECT 1", params: Array.from({ length: 51 }, () => 1) })).status).toBe(400);
      expect((await fetch(`${b}/api/reports/query`, { method: "POST", body: "not json" })).status).toBe(400);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  });
});

describe("POST /api/reports/query under its limits", () => {
  const script: AgentEvent[] = [{ t: "message.delta", role: "user", text: "依頼文" }, ...SCRIPT];
  // A query that never ends by itself: the sum of an unbounded recursion. (The authorizer refuses count(*) over a CTE name, as it
  // reads the CTE as a table that is not listed, so these queries sum a column instead.)
  const forever = "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT sum(n) AS n FROM c";

  // One daemon for the test, with the limits it names (SWITCHBOARD_REPORT_QUERY_*); the others keep their defaults.
  async function withDaemon<T>(env: Record<string, string>, fn: (b: string) => Promise<T>): Promise<T> {
    const h = mkdtempSync(join(tmpdir(), "switchboard-reports-limits-"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY, ...env }), [fakeAdapter(script, { lingers: true })], { port: 0, selfdevChecks: false, gh: NO_GH });
    try {
      return await fn(`http://127.0.0.1:${c.server.port}`);
    } finally {
      await c.stop();
      rmSync(h, { recursive: true, force: true });
    }
  }
  const query = (b: string, sql: string, params: unknown[] = []) =>
    fetch(`${b}/api/reports/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sql, params }) }).then(async (r) => ({ status: r.status, body: await r.json() }));

  // The report query children of this test process still running. `ps` lists every process on the machine (other daemons and
  // other checkouts run the same children), so only the ones whose parent is this process count.
  async function reportChildren(): Promise<number> {
    const p = Bun.spawn(["ps", "-eo", "ppid=,args="], { stdout: "pipe", stderr: "ignore" });
    const out = await new Response(p.stdout).text();
    await p.exited;
    return out.split("\n").filter((line) => {
      const [ppid, ...args] = line.trim().split(/\s+/);
      return Number(ppid) === process.pid && args.join(" ").includes("report-query-child.ts");
    }).length;
  }

  test("a query over its time limit is killed and answers 422 time; the daemon answers meanwhile, and no child is left", async () => {
    await withDaemon({ SWITCHBOARD_REPORT_QUERY_MS: "300" }, async (b) => {
      const t0 = performance.now();
      let ended = false;
      const q = query(b, forever).then((r) => {
        ended = true;
        return r;
      });
      await waitFor(async () => (await reportChildren()) === 1, 2000);
      const health = await fetch(`${b}/api/health`);
      expect(health.status).toBe(200);
      expect(performance.now() - t0).toBeLessThan(1000);
      expect(ended).toBe(false);
      const r = await q;
      expect(r).toEqual({ status: 422, body: { error: expect.any(String), limit: "time" } });
      expect(performance.now() - t0).toBeLessThan(300 + 1000);
      expect(await reportChildren()).toBe(0);
    });
  }, 20_000);

  test("a query that gives more rows than the limit is answered 422 rows at once; a query at the limit is answered in full", async () => {
    await withDaemon({ SWITCHBOARD_REPORT_QUERY_ROWS: "3" }, async (b) => {
      const t0 = performance.now();
      const over = await query(b, "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c) SELECT n FROM c");
      expect(over).toEqual({ status: 422, body: { error: expect.any(String), limit: "rows" } });
      expect(performance.now() - t0).toBeLessThan(1000);
      expect(await query(b, "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c LIMIT 3) SELECT n FROM c")).toEqual({ status: 200, body: { columns: ["n"], rows: [[1], [2], [3]] } });
    });
  }, 20_000);

  test("an answer over the byte limit is cut off and answered 422 bytes; a small answer is answered", async () => {
    await withDaemon({ SWITCHBOARD_REPORT_QUERY_BYTES: "100000" }, async (b) => {
      expect(await query(b, "SELECT hex(randomblob(200000)) AS x")).toEqual({ status: 422, body: { error: expect.any(String), limit: "bytes" } });
      expect(await query(b, "SELECT 'small' AS x")).toEqual({ status: 200, body: { columns: ["x"], rows: [["small"]] } });
      expect(await reportChildren()).toBe(0);
    });
  }, 20_000);

  test("a child that grows past the memory limit is killed and answered 422 memory; a small query under the same limit is answered", async () => {
    // a sort of 300,000 rows of 400 characters: it holds about 120 MB while it sorts, and the time limit is not what should stop it
    const sort = "WITH RECURSIVE c(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM c LIMIT 300000) SELECT sum(length(x)) AS n FROM (SELECT hex(randomblob(200)) AS x, n FROM c ORDER BY x)";
    await withDaemon({ SWITCHBOARD_REPORT_QUERY_MEM_MB: "80", SWITCHBOARD_REPORT_QUERY_MS: "30000" }, async (b) => {
      expect(await query(b, sort)).toEqual({ status: 422, body: { error: expect.any(String), limit: "memory" } });
      expect(await reportChildren()).toBe(0);
      expect(await query(b, "SELECT 1 AS n")).toEqual({ status: 200, body: { columns: ["n"], rows: [[1]] } });
    });
  }, 60_000);

  test("a query that arrives with 20 already waiting answers 429 and does not start; the children run one at a time", async () => {
    await withDaemon({ SWITCHBOARD_REPORT_QUERY_MS: "300" }, async (b) => {
      let maxChildren = 0;
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          maxChildren = Math.max(maxChildren, await reportChildren());
          await Bun.sleep(20);
        }
      })();
      const first = query(b, forever);
      await waitFor(async () => (await reportChildren()) === 1, 2000);
      // the first runs for its time limit; these 21 arrive while it runs, so 20 wait and the 21st is refused
      const rest = await Promise.all(Array.from({ length: 21 }, () => query(b, "SELECT id FROM tasks")));
      const statuses = [(await first).status, ...rest.map((r) => r.status)];
      sampling = false;
      await sampler;
      expect(statuses.filter((s) => s === 429).length).toBe(1);
      expect(statuses.filter((s) => s === 422).length).toBe(1);
      expect(statuses.filter((s) => s === 200).length).toBe(20);
      expect(maxChildren).toBe(1);
      expect(await reportChildren()).toBe(0);
    });
  }, 30_000);
});
