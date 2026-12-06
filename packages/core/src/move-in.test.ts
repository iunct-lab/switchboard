// test-reads: none
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@switchboard/protocol";
import { loadConfig } from "./config.ts";
import { Db } from "./db.ts";
import { moveIn, planMoveIn } from "./move-in.ts";
import { exportHistory, importHistory, type Manifest, writeTarZst } from "./transfer.ts";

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
  return rehome(root, out, OLD);
}

/** The package with its manifest saying the exporting machine's HOME was `oldHome` (it was whatever this one's is); `edit` may change the manifest too. */
async function rehome(root: string, out: string, oldHome: string, edit?: (m: Manifest) => void): Promise<string> {
  const dir = join(root, "unpacked");
  mkdirSync(dir);
  writeFileSync(join(root, "pkg.tar"), Bun.zstdDecompressSync(readFileSync(out)));
  expect(Bun.spawnSync(["tar", "-xf", join(root, "pkg.tar"), "-C", dir]).exitCode).toBe(0);
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest;
  manifest.home = oldHome;
  edit?.(manifest);
  const entries = readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((p) => p !== "manifest.json" && statSync(join(dir, p)).isFile())
    .map((name) => ({ name, bytes: readFileSync(join(dir, name)) }));
  const file = join(root, "moved.tar.zst");
  await writeTarZst(file, [{ name: "manifest.json", bytes: Buffer.from(JSON.stringify(manifest)) }, ...entries]);
  return file;
}

const gitIn = (cwd: string, ...args: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString();
};

/**
 * Real folders under `<root>/old`: a repository whose folder name is not its origin's name, a repository with no
 * remote that has a linked worktree outside its folder (with an untracked file), a folder with no git (a switchboard
 * backlog), and a workspace whose folder is gone. Tasks work in the worktree, in the gone folder and in the first one.
 */
async function world(root: string, edit?: (m: Manifest) => void) {
  const old = join(root, "old");
  const [named, solo, notes, gone, wt] = [join(old, "checkout-a"), join(old, "solo"), join(old, "notes"), join(old, "gone"), join(root, "elsewhere", "wt-solo")];
  for (const d of [named, solo, join(notes, "sub"), join(notes, "empty")]) mkdirSync(d, { recursive: true });
  gitIn(named, "init", "-q");
  gitIn(named, "remote", "add", "origin", "https://example.invalid/team/the-real-name.git");
  writeFileSync(join(named, "a.txt"), "a\n");
  gitIn(named, "add", "a.txt");
  gitIn(named, "commit", "-qm", "one");
  writeFileSync(join(named, "a.txt"), "changed\n");
  writeFileSync(join(named, "untracked.txt"), "u\n");
  gitIn(solo, "init", "-q");
  writeFileSync(join(solo, "s.txt"), "s\n");
  gitIn(solo, "add", "s.txt");
  gitIn(solo, "commit", "-qm", "solo");
  gitIn(solo, "worktree", "add", "-q", "-b", "feature", wt);
  writeFileSync(join(wt, "wip.txt"), "wip\n");
  writeFileSync(join(notes, "sub", "n.md"), "# notes\n");
  const src = home(join(root, "src"));
  const db = new Db(src.dbPath);
  for (const [id, cwd] of [["t0", wt], ["t1", gone], ["t2", named]] as const) db.insertTask(task(id, cwd));
  db.close();
  const sql = new Database(src.dbPath);
  for (const [id, path, backlog] of [["w0", named, null], ["w1", solo, null], ["w2", notes, '{"kind":"switchboard"}'], ["w3", gone, null]] as const) {
    sql.run("INSERT INTO workspaces (id, name, path, kind, backlog_source, created_at) VALUES (?, ?, ?, 'repo', ?, 1)", [id, id, path, backlog]);
  }
  sql.close();
  const out = join(root, "pkg.tar.zst");
  const manifest = await exportHistory(src, out, { home: old });
  const status = (d: string) => gitIn(d, "status", "--porcelain");
  const head = (d: string) => gitIn(d, "rev-parse", "HEAD");
  return { file: await rehome(root, out, old, edit), manifest, old, named, solo, notes, gone, wt, status, head, snapshot: { named: [head(named), status(named)], solo: [head(solo), status(solo)], wt: [head(wt), status(wt)] } };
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
    expect(planMoveIn(db, OLD, NEW, []).map((p) => p.from)).toEqual(["/srv/a/sub", "/srv/a", OLD]);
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
    expect(planMoveIn(db, OLD, NEW, [])).toEqual([
      { from: `${OLD}/current`, to: `${NEW}/repos/current` },
      { from: OLD, to: NEW },
    ]);
    expect(planMoveIn(planOf("meta-same", [`meta:${NEW}/.switchboard/releases/current`, `${NEW}/repos/a`]), NEW, NEW, [])).toEqual([]);
    // a data folder somewhere else (SWITCHBOARD_HOME): its releases/current is still not a repository
    expect(planMoveIn(planOf("meta-elsewhere", ["meta:/srv/sb/releases/current"]), OLD, NEW, [])).toEqual([{ from: OLD, to: NEW }]);
    // a repository whose path ends the same way is still a repository
    expect(planMoveIn(planOf("repo-current", ["/srv/app/releases/current"]), OLD, NEW, [])).toEqual([
      { from: "/srv/app/releases/current", to: `${NEW}/repos/current` },
      { from: OLD, to: NEW },
    ]);
  });

  test("two folders that would share one Claude session folder name stop it", () => {
    expect(() => planMoveIn(planOf("dots", ["/srv/my.app", "/srv/x/my-app"]), OLD, NEW, [])).toThrow(/\(\/srv\/my\.app, \/srv\/x\/my-app\)/);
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

  describe("with the repositories", () => {
    const workspaceRows = (cfg: ReturnType<typeof home>) => {
      const sql = new Database(cfg.dbPath, { readonly: true });
      try {
        return sql.query("SELECT id, path FROM workspaces ORDER BY id").all() as Array<{ id: string; path: string }>;
      } finally {
        sql.close();
      }
    };

    test("every workspace comes back with the same id at its new folder, and a worktree outside them is rebuilt where its Task points", async () => {
      const root = join(tmp, "r1");
      const w = await world(root);
      expect(w.manifest.repos.map((r) => r.kind)).toEqual(["git", "git", "files"]);
      expect(w.manifest.notCarried.map((n) => n.path)).toEqual([w.gone]);
      const cfg = home(join(root, "dst"));
      const newHome = join(root, "newhome");
      const r = await moveIn(cfg, w.file, { newHome });
      const at = (n: string) => join(newHome, "repos", n);
      expect(workspaceRows(cfg)).toEqual([{ id: "w0", path: at("checkout-a") }, { id: "w1", path: at("solo") }, { id: "w2", path: at("notes") }, { id: "w3", path: at("gone") }]);
      expect(r.repos.sort()).toEqual([at("checkout-a"), at("notes"), at("solo")].sort());
      expect([w.head(at("checkout-a")), w.status(at("checkout-a"))]).toEqual(w.snapshot.named);
      expect([w.head(at("solo")), w.status(at("solo"))]).toEqual(w.snapshot.solo);
      // the linked worktree was outside every workspace: it is at repos/<its folder name>, and the Task's cwd is there
      expect([w.head(at("wt-solo")), w.status(at("wt-solo"))]).toEqual(w.snapshot.wt);
      expect(dump(cfg).cwds).toEqual([at("wt-solo"), at("gone"), at("checkout-a")]);
      expect(readFileSync(join(at("notes"), "sub", "n.md"), "utf8")).toBe("# notes\n");
      expect(existsSync(join(at("notes"), "empty"))).toBe(true);
      expect(existsSync(join(at("notes"), ".git"))).toBe(false);
      // what is not here is named, with the Tasks that work in it
      expect(r.notCarried.map((n) => n.path)).toEqual([w.gone, at("gone")]);
      expect(r.notCarried[1]?.why).toContain("1 Task");
    });

    test("a destination that is not empty stops it before anything is placed and names the path", async () => {
      const root = join(tmp, "r2");
      const w = await world(root);
      const cfg = home(join(root, "dst"));
      const newHome = join(root, "newhome");
      mkdirSync(join(newHome, "repos", "solo"), { recursive: true });
      writeFileSync(join(newHome, "repos", "solo", "keep.txt"), "mine\n");
      await expect(moveIn(cfg, w.file, { newHome })).rejects.toThrow(`${join(newHome, "repos", "solo")} exists and is not empty`);
      expect(existsSync(cfg.dbPath)).toBe(false);
      expect(existsSync(join(newHome, "repos", "checkout-a"))).toBe(false);
      expect(existsSync(join(newHome, "repos", "wt-solo"))).toBe(false);
      expect(readFileSync(join(newHome, "repos", "solo", "keep.txt"), "utf8")).toBe("mine\n");
      expect(readdirSync(cfg.home).filter((n) => n.startsWith("import-"))).toEqual([]);
    });

    test("an empty folder as the destination is filled", async () => {
      const root = join(tmp, "r3");
      const w = await world(root);
      const newHome = join(root, "newhome");
      mkdirSync(join(newHome, "repos", "notes"), { recursive: true });
      await moveIn(home(join(root, "dst")), w.file, { newHome });
      expect(existsSync(join(newHome, "repos", "notes", "sub", "n.md"))).toBe(true);
    });

    test("one repository that cannot be rebuilt is named, the others are placed, and the move still ends", async () => {
      const root = join(tmp, "r4");
      const w = await world(root, (m) => {
        const first = m.repos[0];
        if (first?.kind === "git" && first.pack.worktrees[0]) first.pack.worktrees[0].index = "a".repeat(40); // a commit the bundle does not have
      });
      const cfg = home(join(root, "dst"));
      const newHome = join(root, "newhome");
      const r = await moveIn(cfg, w.file, { newHome });
      const failed = r.notCarried.find((n) => n.path === w.named);
      expect(failed?.why).toContain("could not be placed");
      expect(r.repos).toContain(join(newHome, "repos", "solo"));
      expect(r.repos).not.toContain(join(newHome, "repos", "checkout-a"));
      expect(workspaceRows(cfg).map((x) => x.id)).toEqual(["w0", "w1", "w2", "w3"]);
    });

    test("import alone places no repository", async () => {
      const root = join(tmp, "r5");
      const w = await world(root);
      const cfg = home(join(root, "dst"));
      const m = await importHistory(cfg, w.file);
      expect(m.repos).toHaveLength(3);
      expect(existsSync(join(homedir(), "repos", "checkout-a"))).toBe(false);
      expect(workspaceRows(cfg).map((x) => x.path)).toEqual([w.named, w.solo, w.notes, w.gone]);
    });
  });
});
