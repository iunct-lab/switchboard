// test-reads: packages/core/fixtures/ scripts/parallel-guard.ts
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { localBacklogSource } from "./backlog-gh.ts";
import { Db } from "./db.ts";
import { NO_GH, NO_HISTORY, SCRIPT, base, fakeAdapter, home, j, startServer, useCoreDaemon } from "./api-test-harness.ts";

useCoreDaemon();

describe("core daemon", () => {
  test("GET /api/workspaces/:id/brief writes the improvement prefix per workspace: Switchboard's map for meta, the repository itself otherwise", async () => {
    const list = (await fetch(`${base}/api/workspaces`).then(j)) as Array<{ id: string; kind: string; name: string; path: string }>;
    const meta = list.find((w) => w.kind === "meta")!;
    const metaBrief = await fetch(`${base}/api/workspaces/${meta.id}/brief`).then(j);
    expect(metaBrief.workspaceId).toBe(meta.id);
    expect(metaBrief.text.startsWith("あなたは Switchboard（このアプリ自身）のリポジトリで作業しています。")).toBe(true);
    expect(metaBrief.text.endsWith("やってほしいこと:\n")).toBe(true);

    // under `home` (removed in afterAll): later tests list workspaces and expect every path to exist
    const other = join(home, "sample-agent-repo");
    mkdirSync(other);
    {
      writeFileSync(join(other, "docker-compose.yml"), "services: {}\n");
      const r = await fetch(`${base}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ backlog: "github", path: other, name: "sample-agent-repo" }) });
      expect(r.status).toBe(201);
      const added = (await r.json()) as { id: string };
      const brief = await fetch(`${base}/api/workspaces/${added.id}/brief`).then(j);
      expect(brief.text.startsWith(`あなたは sample-agent-repo（${other}）のリポジトリで作業しています。`)).toBe(true);
      expect(brief.text).not.toContain("Switchboard");
      expect(brief.text).toContain("起動: `docker compose up`。");
    }
    expect((await fetch(`${base}/api/workspaces/ws_nope/brief`)).status).toBe(404);
  });

  test("workspace issueArtifacts: off by default, turned on only where GitHub is synced, on its own, survives reopening the DB", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-issue-artifacts-"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, gh: NO_GH });
    try {
      const b = `http://127.0.0.1:${c.server.port}`;
      const list = () => fetch(`${b}/api/workspaces`).then((r) => r.json() as Promise<Array<{ id: string; issueArtifacts: boolean }>>);
      const ws = (await list())[0]!;
      expect(ws.issueArtifacts).toBe(false);
      const patch = (body: unknown, id = ws.id) => fetch(`${b}/api/workspaces/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      const github = { service: "github" as const, host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } };
      // a workspace not imported from GitHub yet, one kept here only, and one whose sync is off: nothing to attach to
      expect((await patch({ issueArtifacts: true })).status).toBe(409);
      c.db.setWorkspaceBacklogSource(ws.id, { service: "switchboard", host: "local", repository: ws.id, project: { owner: "switchboard", number: 0 } });
      expect((await patch({ issueArtifacts: true })).status).toBe(409);
      c.db.setWorkspaceBacklogSource(ws.id, { ...github, disabled: true });
      expect((await patch({ issueArtifacts: true })).status).toBe(409);
      expect((await list()).find((w) => w.id === ws.id)!.issueArtifacts).toBe(false);
      c.db.setWorkspaceBacklogSource(ws.id, github);
      expect((await patch({ issueArtifacts: true }).then(j)).issueArtifacts).toBe(true);
      expect((await list()).find((w) => w.id === ws.id)!.issueArtifacts).toBe(true);
      for (const bad of ["true", 1, null]) expect((await patch({ issueArtifacts: bad })).status).toBe(400);
      expect((await patch({ issueArtifacts: false, sweep: { plan: 1 } })).status).toBe(400);
      expect((await patch({ issueArtifacts: true }, "ws_none")).status).toBe(404);
      expect((await list()).find((w) => w.id === ws.id)!.issueArtifacts).toBe(true);
    } finally {
      await c.stop();
    }
    const db = new Db(join(h, "switchboard.db"));
    try {
      expect(db.listWorkspaces()[0]!.issueArtifacts).toBe(true);
      expect(db.setWorkspaceIssueArtifacts(db.listWorkspaces()[0]!.id, false)!.issueArtifacts).toBe(false);
    } finally {
      db.close();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("workspace sweep: PATCH one side keeps the other, 0〜3 only, survives reopening the DB", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-sweep-"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, gh: NO_GH });
    try {
      const b = `http://127.0.0.1:${c.server.port}`;
      const list = () => fetch(`${b}/api/workspaces`).then((r) => r.json() as Promise<Array<{ id: string; sweep: unknown }>>);
      const ws = (await list())[0]!;
      expect(ws.sweep).toEqual({ implement: 1, plan: 1 });
      const patch = (body: unknown) => fetch(`${b}/api/workspaces/${ws.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await patch({ sweep: { implement: 2 } }).then(j)).sweep).toEqual({ implement: 2, plan: 1 });
      expect((await patch({ sweep: { plan: 0 } })).status).toBe(200);
      for (const bad of [{ implement: 4 }, { plan: -1 }, { implement: 1.5 }, { implement: "2" }, { other: 1 }, null]) expect((await patch({ sweep: bad })).status).toBe(400);
      expect((await patch({ sweep: { plan: 1 }, projectVar: "X" })).status).toBe(400);
      expect((await fetch(`${b}/api/workspaces/ws_none`, { method: "PATCH", body: JSON.stringify({ sweep: { plan: 1 } }) })).status).toBe(404);
      expect((await list()).find((w) => w.id === ws.id)!.sweep).toEqual({ implement: 2, plan: 0 });
    } finally {
      await c.stop();
    }
    const db = new Db(join(h, "switchboard.db"));
    try {
      expect(db.listWorkspaces()[0]!.sweep).toEqual({ implement: 2, plan: 0 });
    } finally {
      db.close();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("workspace devFlow: on by default, PATCH on its own, survives reopening the DB, can be turned back on", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-dev-flow-"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, gh: NO_GH });
    try {
      const b = `http://127.0.0.1:${c.server.port}`;
      const list = () => fetch(`${b}/api/workspaces`).then((r) => r.json() as Promise<Array<{ id: string; devFlow: boolean }>>);
      const ws = (await list())[0]!;
      expect(ws.devFlow).toBe(true);
      const patch = (body: unknown, id = ws.id) => fetch(`${b}/api/workspaces/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await patch({ devFlow: false }).then(j)).devFlow).toBe(false);
      expect((await list()).find((w) => w.id === ws.id)!.devFlow).toBe(false);
      for (const bad of ["false", 1, null]) expect((await patch({ devFlow: bad })).status).toBe(400);
      expect((await patch({ devFlow: true, sweep: { plan: 1 } })).status).toBe(400);
      expect((await patch({ devFlow: true, issueArtifacts: false })).status).toBe(400);
      expect((await patch({ devFlow: true }, "ws_none")).status).toBe(404);
      expect((await list()).find((w) => w.id === ws.id)!.devFlow).toBe(false);
    } finally {
      await c.stop();
    }
    const db = new Db(join(h, "switchboard.db"));
    try {
      expect(db.listWorkspaces()[0]!.devFlow).toBe(false);
      expect(db.setWorkspaceDevFlow(db.listWorkspaces()[0]!.id, true)!.devFlow).toBe(true);
    } finally {
      db.close();
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("migration devFlow: a workspaces table without dev_flow gains it as 1, so an existing workspace uses the development flow", () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-dev-flow-migration-"));
    try {
      const path = join(h, "switchboard.db");
      const first = new Db(path);
      first.upsertWorkspace({ name: "app", path: h, kind: "repo" });
      first.close();
      const raw = new Database(path);
      raw.exec("ALTER TABLE workspaces DROP COLUMN dev_flow");
      raw.close();
      const db = new Db(path);
      expect(db.listWorkspaces().map((w) => w.devFlow)).toEqual([true]);
      db.close();
      const check = new Database(path);
      expect((check.query("SELECT dev_flow AS v FROM workspaces").get() as { v: number }).v).toBe(1);
      check.close();
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("workspace queueCreated: off by default, PATCH on its own, survives reopening the DB, and a table without queue_created gains it as 0", async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-test-queue-created-"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, gh: NO_GH });
    try {
      const b = `http://127.0.0.1:${c.server.port}`;
      const list = () => fetch(`${b}/api/workspaces`).then((r) => r.json() as Promise<Array<{ id: string; queueCreated: boolean }>>);
      const ws = (await list())[0]!;
      expect(ws.queueCreated).toBe(false);
      const patch = (body: unknown, id = ws.id) => fetch(`${b}/api/workspaces/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await patch({ queueCreated: true }).then(j)).queueCreated).toBe(true);
      expect((await list()).find((w) => w.id === ws.id)!.queueCreated).toBe(true);
      expect((await patch({ queueCreated: false }).then(j)).queueCreated).toBe(false);
      for (const bad of ["true", 1, null]) expect((await patch({ queueCreated: bad })).status).toBe(400);
      expect((await patch({ queueCreated: true, devFlow: true })).status).toBe(400);
      expect((await patch({ queueCreated: true, issueArtifacts: false })).status).toBe(400);
      expect((await patch({ queueCreated: true, sweep: { plan: 1 } })).status).toBe(400);
      expect((await patch({ devFlow: true, queueCreated: true })).status).toBe(400);
      expect((await patch({ queueCreated: true }, "ws_none")).status).toBe(404);
      expect((await list()).find((w) => w.id === ws.id)!.queueCreated).toBe(false);
      expect((await patch({ queueCreated: true }).then(j)).queueCreated).toBe(true);
    } finally {
      await c.stop();
    }
    const db = new Db(join(h, "switchboard.db"));
    try {
      expect(db.listWorkspaces()[0]!.queueCreated).toBe(true);
    } finally {
      db.close();
    }
    const migrated = join(h, "migrated.db");
    const first = new Db(migrated);
    first.upsertWorkspace({ name: "app", path: h, kind: "repo" });
    first.close();
    const raw = new Database(migrated);
    raw.exec("ALTER TABLE workspaces DROP COLUMN queue_created");
    raw.close();
    const again = new Db(migrated);
    try {
      expect(again.listWorkspaces().map((w) => w.queueCreated)).toEqual([false]);
    } finally {
      again.close();
      rmSync(h, { recursive: true, force: true });
    }
  });
});

/** A checkout with `main` and a branch `sb/9-x` (one commit each); `origin` adds a remote the way a GitHub clone has one. */
function localChangesRepo(origin: boolean): string {
  const dir = mkdtempSync(join(tmpdir(), "switchboard-test-local-changes-"));
  const git = (...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgSign=false", ...args]);
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  };
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "a");
  git("checkout", "-q", "-b", "sb/9-x");
  git("commit", "-q", "--allow-empty", "-m", "b");
  git("checkout", "-q", "main");
  if (origin) git("remote", "add", "origin", "https://github.com/acme/app.git");
  return dir;
}

test("workspace localChanges: off by default; on needs an origin, no open PR and no unreported outage merge, off needs no open change; the switch toggles and survives reopening", async () => {
  const h = mkdtempSync(join(tmpdir(), "switchboard-test-local-changes-"));
  const repo = localChangesRepo(true);
  const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter(SCRIPT)], { port: 0, selfdevChecks: false, gh: NO_GH });
  try {
    const b = `http://127.0.0.1:${c.server.port}`;
    const patch = (body: unknown, id: string) => fetch(`${b}/api/workspaces/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const noOrigin = c.db.upsertWorkspace({ name: "plain", path: localChangesRepo(false), kind: "repo" });
    const ws = c.db.upsertWorkspace({ name: "app", path: repo, kind: "repo" });
    expect(ws.localChanges).toBe(false);
    expect((await patch({ localChanges: true }, noOrigin.id)).status).toBe(422);
    expect((await patch({ localChanges: "true" }, ws.id)).status).toBe(400);
    expect((await patch({ localChanges: true, devFlow: true }, ws.id)).status).toBe(400);
    expect((await patch({ localChanges: true }, "ws_none")).status).toBe(404);
    // an open PR stored for the workspace's GitHub repository: turning on is refused, and names it
    c.db.setWorkspaceBacklogSource(ws.id, { service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } });
    c.db.putBacklogSnapshot({ service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } } as never, { cursor: null, syncedAt: Date.now(), records: [{ objectKind: "pull-request", externalId: "PR_7", fetchState: "fetched", remote: { number: 7, state: "OPEN", isDraft: false, labels: [], closes: [], mergeCommit: null, updatedAt: "2026-12-01T00:00:00Z", files: null, closedAt: null, mergedAt: null, head: null } as never }] });
    const refused = await patch({ localChanges: true }, ws.id);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain("#7");
    c.db.putBacklogSnapshot({ service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } } as never, { cursor: null, syncedAt: Date.now(), records: [{ objectKind: "pull-request", externalId: "PR_7", fetchState: "fetched", remote: { number: 7, state: "CLOSED", isDraft: false, labels: [], closes: [], mergeCommit: null, updatedAt: "2026-12-01T00:00:00Z", files: null, closedAt: null, mergedAt: null, head: null } as never }] });
    // a merge made while GitHub was out that forge-resync has not reported: turning on is refused and names it
    const sha = (ref: string) => Bun.spawnSync(["git", "-C", repo, "rev-parse", ref]).stdout.toString().trim();
    const merged = (mergeCommit: string, reportedAt: string | null) => c.db.putBacklogSnapshot(localBacklogSource(ws.id), { cursor: null, syncedAt: Date.now(), records: [{ objectKind: "issue", externalId: "L_4", fetchState: "fetched", remote: { number: 4, title: "t", state: "CLOSED", body: "", change: { head: "sb/8-x", base: "main", pr: null, mergeCommit, mergedAt: "2026-12-01T00:00:00Z", reviewedHead: null, reportedAt } } as never }] });
    merged(sha("main"), null);
    const unreported = await patch({ localChanges: true }, ws.id);
    expect(unreported.status).toBe(409);
    expect(await unreported.text()).toContain("L4");
    // one whose landing was dropped (not on main) will never be reported: it does not hold the switch
    merged(sha("sb/9-x"), null);
    expect((await patch({ localChanges: true }, ws.id)).status).toBe(200);
    expect((await patch({ localChanges: false }, ws.id)).status).toBe(200);
    merged(sha("main"), "2026-12-02T00:00:00Z");
    expect((await patch({ localChanges: true }, ws.id)).status).toBe(200);
    expect((await patch({ localChanges: true }, ws.id)).status).toBe(200);
    expect(c.db.getWorkspace(ws.id)!.localChanges).toBe(true);
    // an open change kept for the workspace: turning off is refused and names it (the change is a backlog Issue kept in the app)
    const kept = localBacklogSource(ws.id);
    c.db.putBacklogSnapshot(kept, { cursor: null, syncedAt: Date.now(), records: [{ objectKind: "issue", externalId: "L_1", fetchState: "fetched", remote: { number: 5, title: "t", state: "OPEN", body: "", change: { head: "sb/9-x", base: "main", pr: null, mergeCommit: null, mergedAt: null, reviewedHead: null, reportedAt: null } } as never }] });
    const off = await patch({ localChanges: false }, ws.id);
    expect(off.status).toBe(409);
    expect(await off.text()).toContain("L5");
    expect((await patch({ localChanges: false, devFlow: false }, ws.id)).status).toBe(400);
    expect((await patch({ localChanges: false }, ws.id)).status).toBe(409);
  } finally {
    await c.stop();
  }
  const db = new Db(join(h, "switchboard.db"));
  try {
    expect(db.getWorkspace(db.listWorkspaces().find((w) => w.name === "app")!.id)!.localChanges).toBe(true);
  } finally {
    db.close();
    rmSync(h, { recursive: true, force: true });
  }
});
