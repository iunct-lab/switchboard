// test-reads: none
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { Db } from "./db.ts";
import { moveIn, planMoveIn } from "./move-in.ts";
import { exportHistory, type Manifest, writeTarZst } from "./transfer.ts";

const tmp = mkdtempSync(join(tmpdir(), "sb-move-in-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const OLD = "/home/old";
const NEW = "/home/switchboard";

function task(id: string, cwd: string): Task {
  return { id, workspaceId: null, title: id, runner: "claude", cwd, scope: [cwd], status: "done", runnerSessionId: null, executionMode: "local" as const, cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: 1_000, createdAt: 1_000, updatedAt: 1_000 };
}

function home(root: string) {
  return loadConfig({
    SWITCHBOARD_HOME: join(root, "sb"),
    SWITCHBOARD_CLAUDE_PROJECTS: join(root, "claude", "projects"),
    SWITCHBOARD_CODEX_HOME: join(root, "codex"),
    SWITCHBOARD_KNOWLEDGE: join(root, "Knowledge"),
    SWITCHBOARD_PORT: String(closedPort()),
  });
}

/** A port nothing listens on: bound once, then released. */
function closedPort(): number {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = s.port as number;
  void s.stop(true);
  return port;
}

/** An export of a HOME whose workspaces are at `repos`; the package says the exporting HOME was /home/old. */
async function pack(root: string, repos: string[]): Promise<string> {
  const src = home(join(root, "src"));
  const db = new Db(src.dbPath);
  repos.forEach((r, i) => db.insertTask(task(`t${i}`, r)));
  db.close();
  const sql = new Database(src.dbPath);
  repos.forEach((r, i) => sql.run("INSERT INTO workspaces (id, name, path, kind, created_at) VALUES (?, ?, ?, 'repo', 1)", [`w${i}`, `r${i}`, r]));
  sql.close();
  mkdirSync(join(src.claudeProjectsDir, "-home-old-a"), { recursive: true });
  writeFileSync(join(src.claudeProjectsDir, "-home-old-a", "s.jsonl"), '{"type":"user"}\n');
  const out = join(root, "pkg.tar.zst");
  await exportHistory(src, out);
  // The exporting machine's HOME is whatever this one's was: say it was /home/old.
  const dir = join(root, "unpacked");
  mkdirSync(dir);
  writeFileSync(join(root, "pkg.tar"), Bun.zstdDecompressSync(readFileSync(out)));
  expect(Bun.spawnSync(["tar", "-xf", join(root, "pkg.tar"), "-C", dir]).exitCode).toBe(0);
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
  manifest.home = OLD;
  const entries = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((p) => p !== "manifest.json" && statSync(join(dir, p)).isFile())
    .map((name) => ({ name, bytes: readFileSync(join(dir, name)) }));
  const file = join(root, "moved.tar.zst");
  await writeTarZst(file, [{ name: "manifest.json", bytes: Buffer.from(JSON.stringify(manifest)) }, ...entries]);
  return file;
}

function dump(cfg: ReturnType<typeof home>) {
  const sql = new Database(cfg.dbPath, { readonly: true });
  try {
    return {
      workspaces: (sql.query("SELECT path FROM workspaces ORDER BY id").all() as Array<{ path: string }>).map((r) => r.path),
      cwds: (sql.query("SELECT cwd FROM tasks ORDER BY id").all() as Array<{ cwd: string }>).map((r) => r.cwd),
    };
  } finally {
    sql.close();
  }
}

describe("move-in", () => {
  test("repos directly in the old HOME go to <HOME>/repos/<name> and the rest of the old HOME to the new one", async () => {
    const root = join(tmp, "a");
    const file = await pack(root, [`${OLD}/a`, `${OLD}/b`]);
    const cfg = home(join(root, "dst"));
    const r = await moveIn(cfg, file, { newHome: NEW });
    expect(r.relocated.map(({ from, to }) => ({ from, to }))).toEqual([
      { from: `${OLD}/a`, to: `${NEW}/repos/a` },
      { from: `${OLD}/b`, to: `${NEW}/repos/b` },
      { from: OLD, to: NEW },
    ]);
    expect(dump(cfg)).toEqual({ workspaces: [`${NEW}/repos/a`, `${NEW}/repos/b`], cwds: [`${NEW}/repos/a`, `${NEW}/repos/b`] });
    expect(readdirSync(cfg.claudeProjectsDir)).toEqual(["-home-switchboard-repos-a"]);
  });

  test("repos in another folder go to <HOME>/repos/<name>", async () => {
    const root = join(tmp, "b");
    const file = await pack(root, ["/srv/code/a", "/srv/code/b"]);
    const cfg = home(join(root, "dst"));
    await moveIn(cfg, file, { newHome: NEW });
    expect(dump(cfg).workspaces).toEqual([`${NEW}/repos/a`, `${NEW}/repos/b`]);
    expect(dump(cfg).cwds).toEqual([`${NEW}/repos/a`, `${NEW}/repos/b`]);
  });

  test("paths that are already the new ones are not rewritten", async () => {
    const root = join(tmp, "c");
    const file = await pack(root, [`${NEW}/repos/a`]);
    const cfg = home(join(root, "dst"));
    const r = await moveIn(cfg, file, { newHome: NEW });
    expect(r.relocated.map((p) => p.from)).toEqual([OLD]);
    expect(dump(cfg).workspaces).toEqual([`${NEW}/repos/a`]);
    const same = await pack(join(tmp, "c2"), [`${OLD}/repos/a`]);
    expect((await moveIn(home(join(tmp, "c2", "dst")), same, { newHome: OLD })).relocated).toEqual([]);
  });

  test("two workspaces with the same folder name stop it before anything is written", async () => {
    const root = join(tmp, "d");
    const file = await pack(root, ["/srv/x/app", "/srv/y/app", "/srv/z/other"]);
    const cfg = home(join(root, "dst"));
    await expect(moveIn(cfg, file, { newHome: NEW })).rejects.toThrow(/\(\/srv\/x\/app, \/srv\/y\/app\); nothing was changed/);
    expect(existsSync(cfg.dbPath)).toBe(false);
    expect(readdirSync(cfg.home).filter((n) => n.startsWith("import-") || n.startsWith("move-in-"))).toEqual([]);
    expect(existsSync(cfg.claudeProjectsDir)).toBe(false);
  });

  test("a folder inside another workspace's folder is moved first, to its own name", () => {
    const db = join(tmp, "nested.db");
    const sql = new Database(db);
    sql.run("CREATE TABLE workspaces (id TEXT, path TEXT, kind TEXT)");
    sql.run("INSERT INTO workspaces VALUES ('1', '/srv/a', 'repo'), ('2', '/srv/a/sub', 'repo')");
    sql.close();
    expect(planMoveIn(db, OLD, NEW).map((p) => p.from)).toEqual(["/srv/a/sub", "/srv/a", OLD]);
  });

  // a path is a repository; `meta:<path>` is the meta workspace
  const planOf = (name: string, paths: string[]) => {
    const db = join(tmp, `${name}.db`);
    const sql = new Database(db);
    sql.run("CREATE TABLE workspaces (id TEXT, path TEXT, kind TEXT)");
    paths.forEach((p, i) => sql.run("INSERT INTO workspaces VALUES (?, ?, ?)", [String(i), p.replace(/^meta:/, ""), p.startsWith("meta:") ? "meta" : "repo"]));
    sql.close();
    return db;
  };

  test("the workspace of an install from a Release (in the data folder) follows the HOME, it is not a repository", () => {
    const db = planOf("meta", [`meta:${OLD}/.switchboard/releases/current`, `${OLD}/current`]);
    expect(planMoveIn(db, OLD, NEW)).toEqual([
      { from: `${OLD}/current`, to: `${NEW}/repos/current` },
      { from: OLD, to: NEW },
    ]);
    expect(planMoveIn(planOf("meta-same", [`meta:${NEW}/.switchboard/releases/current`, `${NEW}/repos/a`]), NEW, NEW)).toEqual([]);
    // a data folder somewhere else (SWITCHBOARD_HOME): its releases/current is still not a repository
    expect(planMoveIn(planOf("meta-elsewhere", ["meta:/srv/sb/releases/current"]), OLD, NEW)).toEqual([{ from: OLD, to: NEW }]);
    // a repository whose path ends the same way is still a repository
    expect(planMoveIn(planOf("repo-current", ["/srv/app/releases/current"]), OLD, NEW)).toEqual([
      { from: "/srv/app/releases/current", to: `${NEW}/repos/current` },
      { from: OLD, to: NEW },
    ]);
  });

  test("two folders that would share one Claude session folder name stop it", () => {
    expect(() => planMoveIn(planOf("dots", ["/srv/my.app", "/srv/x/my-app"]), OLD, NEW)).toThrow(/\(\/srv\/my\.app, \/srv\/x\/my-app\)/);
  });

  test("- reads the package from standard input and leaves no temporary file", async () => {
    const root = join(tmp, "e");
    const file = await pack(root, [`${OLD}/a`]);
    const cfg = home(join(root, "dst"));
    const bytes = readFileSync(file);
    const stdin = new Response(bytes).body as ReadableStream<Uint8Array>;
    await moveIn(cfg, "-", { newHome: NEW, stdin });
    expect(dump(cfg).workspaces).toEqual([`${NEW}/repos/a`]);
    expect(readdirSync(cfg.home).filter((n) => n.startsWith("move-in-"))).toEqual([]);
  });
});
