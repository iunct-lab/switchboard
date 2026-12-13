import { Database } from "bun:sqlite";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, constants, closeSync, cpSync, createReadStream, createWriteStream, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createZstdCompress, createZstdDecompress, type ZstdCompress } from "node:zlib";
import type { CoreConfig } from "./config.ts";
import { freeOn, liveBytes, notEnoughDisk } from "./db.ts";
import { type NotCarried, packRepo, type RepoPack } from "./move-repos.ts";
import { readTarStream } from "./tar-stream.ts";

/**
 * Moving the history to another machine: one tar.zst with the database snapshot, Claude Code's and Codex's
 * session logs, attachments and the Knowledge folder. Absolute paths are not rewritten here; `relocate` (relocate.ts)
 * matches them to the target's HOME and repository folder after the import (docs/design/cloud-hosting.md §5).
 */
export interface Manifest {
  version: 2;
  host: string;
  home: string;
  createdAt: string;
  /** Tasks in the snapshot; for the folders, files under them. Null when the source did not exist and was skipped. */
  counts: { tasks: number | null; claudeSessions: number | null; codexSessions: number | null; attachments: number | null; knowledge: number | null; /** Repositories (and plain folders) of the workspaces that are in the package. */ repos: number };
  /** Every regular file in the package except manifest.json, by path relative to the package root. */
  files: Record<string, string>;
  /** Permission bits of each file in `files` (the archive stores every entry as 0644; transcripts may be 0600, hooks 0755). */
  modes: Record<string, number>;
  /** Folders with nothing in them (the archive holds files only; an empty `.git/refs` still makes a repository). */
  emptyDirs: string[];
  /** The workspaces' folders: a git repository as a bundle with its pack, or any other folder as files, under `entry` (`repos/<n>`). */
  repos: Array<{ entry: string; kind: "git"; pack: RepoPack } | { entry: string; kind: "files"; from: string }>;
  /** What the export left out, by absolute path in the original, and why. */
  notCarried: NotCarried[];
}

/** Package layout: the database, then folder → where it comes from. */
const DB_ENTRY = "switchboard.db";
function packageDirs(cfg: CoreConfig) {
  return {
    claudeSessions: { entry: "claude/projects", source: cfg.claudeProjectsDir },
    codexSessions: { entry: "codex/sessions", source: join(cfg.codexHome, "sessions") },
    attachments: { entry: "attachments", source: cfg.attachmentsDir },
    knowledge: { entry: "knowledge", source: cfg.knowledgeDir },
  } as const;
}

/**
 * `encryptTo`: an age recipient (public key); the package is then readable only with the matching identity.
 * Files go into the package one at a time, straight from their sources: tar → zstd → (age) → `out`. The database's pages
 * come from `sqlite3` (packDatabase) and are not copied to disk either; the stage holds only the repositories being
 * packed, and no more than one read chunk is held at once, so the history never sits in memory or in a copy as a whole
 * (a 3.8 GB host was oom-killed doing that).
 */
export async function exportHistory(cfg: CoreConfig, out: string, opts: { encryptTo?: string; /** the history only, without the workspaces' folders (the daily archive, whose import places no repositories) */ withoutRepos?: boolean; /** tests: called before each file is opened */ beforePack?: (path: string) => void; /** tests: free bytes on the disk holding a folder */ freeBytes?: (dir: string) => number; /** tests: the HOME written in the manifest, whose data folder the workspaces' folders are told apart from (this machine's by default) */ home?: string } = {}): Promise<Manifest> {
  const ageBin = opts.encryptTo ? ageBinary() : null;
  const sqliteBin = existsSync(cfg.dbPath) ? sqliteBinary() : "";
  // wx: never overwrite (a mistyped <out> must not replace the database or a previous export); 0600: transcripts are private.
  const fd = openSync(out, "wx", 0o600);
  const written = fstatSync(fd); // the package itself, when <out> is inside a folder being exported
  // On the disk next to the database, not in tmpdir (RAM on the cloud host); named by pid so the next export can tell
  // a stage whose export was killed (oom-kill and SIGKILL skip the finally below) from one still running.
  const stage = join(cfg.home, `export-${process.pid}`);
  let zstd: ZstdCompress | undefined;
  let child: ChildProcess | null = null;
  let pages: ChildProcess | null = null;
  let dbWorkspaces: WorkspaceRow[] | null = null;
  let sink: Writable | undefined;
  let failed = false;
  try {
    sweepExportStages(cfg.home);
    rmSync(stage, { recursive: true, force: true }); // this pid's own leftover from an earlier, killed process
    mkdirSync(stage, { recursive: true, mode: 0o700 }); // the snapshot is as private as the database
    const z = (zstd = createZstdCompress());
    const age = (child = ageBin && opts.encryptTo ? spawn(ageBin, ["-r", opts.encryptTo], { stdio: ["pipe", fd, "pipe"] }) : null);
    let ageErr = "";
    age?.stderr?.on("data", (b: Buffer) => (ageErr += b.toString()));
    const exited = age ? new Promise<number | null>((ok) => age.on("close", ok)) : null;
    const done = pipeline(z, age?.stdin ?? (sink = createWriteStream("", { fd, autoClose: false })));
    done.catch(() => undefined); // awaited below; this only keeps an early failure from being reported as unhandled
    const write = async (b: Uint8Array) => {
      if (!z.write(b)) await Promise.race([once(z, "drain"), done]);
    };
    const counts: Manifest["counts"] = { tasks: null, claudeSessions: null, codexSessions: null, attachments: null, knowledge: null, repos: 0 };
    const files: Manifest["files"] = {};
    const modes: Manifest["modes"] = {};
    const emptyDirs: string[] = [];
    /**
     * One file into the tar: its size and mode from the open file, then its bytes, hashed as they are written. A file
     * removed after the walk listed it (a runner deleting its own session log meanwhile) is left out: false.
     */
    const pack = async (name: string, path: string): Promise<boolean> => {
      opts.beforePack?.(path);
      let f: number;
      try {
        f = openSync(path, "r");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw e;
      }
      try {
        const st = fstatSync(f);
        await write(tarHeader(name, st.size));
        const hash = new Bun.CryptoHasher("sha256");
        // Exactly st.size bytes: a log appended to meanwhile is cut at the size in the header, and its hash is of
        // the bytes in the package.
        for (let at = 0; at < st.size; ) {
          const chunk = Buffer.allocUnsafe(Math.min(CHUNK, st.size - at));
          const n = readSync(f, chunk, 0, chunk.length, at);
          if (n === 0) throw new Error(`${path} shrank while it was being exported`);
          hash.update(chunk.subarray(0, n));
          await write(chunk.subarray(0, n));
          at += n;
        }
        await write(new Uint8Array(tarPad(st.size)));
        files[name] = hash.digest("hex");
        modes[name] = st.mode & 0o777;
        return true;
      } finally {
        closeSync(f);
      }
    };
    if (existsSync(cfg.dbPath)) {
      // Read-only, not `new Db`: opening a Db runs the schema and the migrations, which take the write lock. The daemon holding
      // it past busy_timeout failed the 2026-10-24 00:00 archive with "database is locked"; a snapshot read waits for no writer.
      const dbMode = statSync(cfg.dbPath).mode & 0o777;
      const db = new Database(cfg.dbPath, { readonly: true });
      try {
        db.exec(`PRAGMA busy_timeout = ${SNAPSHOT_BUSY_TIMEOUT_MS}`); // Bun's default is 0: a checkpoint in progress would fail at once
        // Before the pages are read: the live pages P, the package O (the last one's size, P when none is recorded), and the
        // WAL that may grow by EXPORT_WAL_SHARE × P while the read transaction is open. On one disk they add up; with <out>
        // on another disk each is checked where it goes.
        const free = opts.freeBytes ?? freeOn;
        const P = liveBytes(db);
        const O = lastExportBytes(cfg.home) ?? P;
        const wal = Math.ceil(EXPORT_WAL_SHARE * P);
        const short = statSync(cfg.home).dev === statSync(dirname(out)).dev ? [[O + wal, cfg.home]] : [[wal, cfg.home], [O, dirname(out)]];
        for (const [need, dir] of short as Array<[number, string]>) {
          const has = free(dir);
          if (has < need) throw new Error(notEnoughDisk("the export", need, has));
        }
      } finally {
        db.close();
      }
      pages = spawn(sqliteBin, ["-init", "/dev/null", "-bail", "-readonly", cfg.dbPath], { stdio: ["pipe", "pipe", "pipe"] });
      const copy = await packDatabase(pages, write);
      counts.tasks = copy.tasks;
      files[DB_ENTRY] = copy.sha256;
      modes[DB_ENTRY] = dbMode;
      dbWorkspaces = copy.workspaces;
    }
    for (const [key, { entry, source }] of Object.entries(packageDirs(cfg)) as Array<[keyof typeof counts, { entry: string; source: string }]>) {
      if (!existsSync(source)) continue;
      const found = walk(source, entry, written);
      let packed = 0;
      for (const [name, path] of found.files) if (await pack(name, path)) packed++;
      emptyDirs.push(...found.emptyDirs);
      counts[key] = packed;
    }
    // The workspaces' folders, one at a time: a repository is packed into its own stage folder, written into the
    // package and removed, so the stage never holds more than one repository.
    const repos: Manifest["repos"] = [];
    const notCarried: NotCarried[] = [];
    if (!opts.withoutRepos && dbWorkspaces) {
      const covered = new Set<string>(); // folders already carried (a workspace may be a linked worktree of another one)
      for (const path of repoPathsFromRows(dbWorkspaces, opts.home ?? homedir())) {
        if (covered.has(path)) continue;
        const kind = folderKind(path, cfg.home);
        if ("why" in kind) {
          notCarried.push({ path, why: kind.why });
          continue;
        }
        const entry = `repos/${repos.length}`;
        if (kind.git) {
          const dir = join(stage, `repo-${repos.length}`);
          try {
            let r: ReturnType<typeof packRepo>;
            try {
              r = packRepo(path, dir);
            } catch (e) {
              notCarried.push({ path, why: `the repository could not be packed: ${(e as Error).message}` });
              continue;
            }
            notCarried.push(...r.notCarried);
            if (r.pack.worktrees.length === 0) continue; // packRepo named the whole repository
            if (r.bundle !== "" && !(await pack(`${entry}/repo.bundle`, r.bundle))) throw new Error(`${r.bundle} is gone`);
            for (const rel of r.pack.files) if (!(await pack(`${entry}/files/${rel}`, join(dir, "files", rel)))) throw new Error(`${rel} of ${path} is gone`);
            repos.push({ entry, kind: "git", pack: r.pack });
            covered.add(path);
            for (const wt of r.pack.worktrees) covered.add(wt.from);
          } finally {
            rmSync(dir, { recursive: true, force: true });
          }
        } else {
          let found: ReturnType<typeof walk>;
          try {
            found = walk(path, `${entry}/files`, written);
          } catch (e) {
            notCarried.push({ path, why: `the folder could not be read: ${(e as Error).message}` });
            continue;
          }
          for (const [name, file] of found.files) await pack(name, file);
          emptyDirs.push(...found.emptyDirs);
          repos.push({ entry, kind: "files", from: path });
          covered.add(path);
        }
      }
    }
    counts.repos = repos.length;
    const manifest: Manifest = { version: 2, host: hostname(), home: opts.home ?? homedir(), createdAt: new Date().toISOString(), counts, files, modes, emptyDirs, repos, notCarried };
    const json = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    await write(tarHeader("manifest.json", json.length));
    await write(json);
    await write(new Uint8Array(tarPad(json.length) + 1024)); // padding, then the two empty blocks that end a tar
    z.end();
    await done;
    if (exited) {
      const code = await exited;
      if (code !== 0) throw new Error(`age failed (${code}): ${ageErr.trim()}`);
    }
    try {
      const last = join(cfg.home, `${EXPORT_LAST}.tmp`);
      writeFileSync(last, `${statSync(out).size}\n`, { mode: 0o600 });
      renameSync(last, join(cfg.home, EXPORT_LAST));
    } catch (e) {
      console.error("export: the package's size could not be recorded for the next room check:", e); // the package is whole: not a reason to drop it
    }
    return manifest;
  } catch (e) {
    failed = true;
    zstd?.destroy();
    child?.kill();
    pages?.kill();
    rmSync(out, { force: true }); // never leave a partial package that looks like a finished one
    throw e;
  } finally {
    // EBADF: closing an fd that is already closed; the pipeline's own error is the one to report. Without this guard the
    // close threw in its place and the stage (a database copy, hundreds of MB) was never removed.
    try {
      try {
        await releaseFd(fd, sink, failed);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EBADF") throw e;
      }
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
}

const trimSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/** A row of the workspaces table: the folder's path, and whether it is the meta workspace (not a repository). */
export type WorkspaceRow = { path: string; meta: boolean };

/** The folders of the database's `dbPath` workspaces to carry; see `repoPathsFromRows`. Used by `planMoveIn`. */
export function workspaceRepoPaths(dbPath: string, oldHome: string): string[] {
  const db = new Database(dbPath, { readonly: true });
  let rows: WorkspaceRow[];
  try {
    // the meta workspace is told apart from a repository by its kind
    rows = (db.query("SELECT path, kind = 'meta' AS meta FROM workspaces").all() as Array<{ path: string; meta: number }>).map((r) => ({ path: r.path, meta: r.meta === 1 }));
  } finally {
    db.close();
  }
  return repoPathsFromRows(rows, oldHome);
}

/**
 * The folders of the workspaces (`rows`) that are repositories (or plain folders) to carry: not one inside the data
 * folder, and not the meta workspace of an install from a Release (releases/current) when the data folder is somewhere
 * else. Both follow the HOME rewrite with the rest of it. The export passes the rows it read with the pages.
 */
export function repoPathsFromRows(rows: WorkspaceRow[], oldHome: string): string[] {
  const data = `${trimSlash(oldHome)}/.switchboard`;
  const inData = (p: string) => p === data || p.startsWith(`${data}/`);
  const paths = rows.map((r) => ({ path: trimSlash(r.path), meta: r.meta })).filter((r) => r.path.startsWith("/"));
  return [...new Set(paths.filter((r) => !inData(r.path) && !(r.meta && r.path.endsWith("/releases/current"))).map((r) => r.path))];
}

/** Pages of the database that go out of `EXPORT_WAL_SHARE` × the live pages of WAL growth during an export (the disk check). */
const EXPORT_WAL_SHARE = 0.3;

/**
 * The database's pages, read by `sqlite3 -readonly` (`child`) from `sqlite_dbpage` in one read transaction: its output
 * is four header lines (page_size, page_count, counts.tasks, the workspaces as JSON), then one hex line per page. The
 * tar entry's size is page_size × page_count of that transaction, and each page goes into `write` as it is read, so the
 * database is never copied to disk or held whole. The counts and the workspace rows are read in the same transaction as
 * the pages. bun:sqlite has no `sqlite_dbpage`, and `serialize()` would hold the whole database in memory.
 */
async function packDatabase(child: ChildProcess, write: (b: Uint8Array) => Promise<void>): Promise<{ tasks: number; workspaces: WorkspaceRow[]; sha256: string }> {
  const script = [
    `.timeout ${SNAPSHOT_BUSY_TIMEOUT_MS}`,
    "BEGIN;",
    "PRAGMA page_size;",
    "PRAGMA page_count;",
    "SELECT count(*) FROM tasks;",
    "SELECT json_group_array(json_object('path', path, 'meta', kind = 'meta')) FROM workspaces;",
    "SELECT hex(data) FROM sqlite_dbpage;",
    "COMMIT;",
  ].join("\n");
  let stderr = "";
  child.stderr?.on("data", (b: Buffer) => (stderr += b.toString()));
  child.stdin?.on("error", () => undefined); // sqlite3 may stop reading early: its exit code and stderr say why
  child.stdin?.end(`${script}\n`);
  const exited = new Promise<number | null>((ok, bad) => {
    child.once("error", bad);
    child.once("close", ok);
  });
  exited.catch(() => undefined); // awaited below; this only keeps an early failure from being reported as unhandled
  const hash = new Bun.CryptoHasher("sha256");
  const head: string[] = [];
  let size = 0;
  let pageSize = 0;
  let tasks = 0;
  let workspaces: WorkspaceRow[] = [];
  let written = 0;
  const line = async (text: Buffer) => {
    if (head.length < 4) {
      head.push(text.toString("utf8")); // the workspaces row is JSON in UTF-8
      if (head.length < 4) return;
      pageSize = Number(head[0]);
      size = pageSize * Number(head[1]);
      tasks = Number(head[2]);
      workspaces = (JSON.parse(head[3]!) as Array<{ path: string; meta: number | boolean }>).map((r) => ({ path: r.path, meta: Boolean(r.meta) }));
      if (!Number.isSafeInteger(size) || !Number.isSafeInteger(tasks)) throw new Error(`sqlite3 printed no usable header: ${head.join(" | ")}`);
      await write(tarHeader(DB_ENTRY, size));
      return;
    }
    const page = Buffer.from(text.toString("latin1"), "hex");
    if (page.length !== pageSize) throw new Error(`a page of the database came out as ${page.length} bytes, not ${pageSize}`);
    hash.update(page);
    written += page.length;
    await write(page);
  };
  let pending: Buffer = Buffer.alloc(0);
  for await (const chunk of child.stdout!) {
    const buf: Buffer = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    let at = 0;
    for (let nl = buf.indexOf(0x0a, at); nl !== -1; nl = buf.indexOf(0x0a, at)) {
      await line(buf.subarray(at, nl));
      at = nl + 1;
    }
    pending = buf.subarray(at);
  }
  if (pending.length) await line(pending);
  const code = await exited;
  if (code !== 0) throw new Error(`sqlite3 failed (${code}): ${stderr.trim()}`);
  if (head.length < 4 || written !== size) throw new Error(`the database's pages came to ${written} bytes, its header says ${size}`);
  await write(new Uint8Array(tarPad(size)));
  return { tasks, workspaces, sha256: hash.digest("hex") };
}

/** How a workspace's folder is carried: a repository (its top), any other folder as files, or not at all and why. */
function folderKind(path: string, dataHome: string): { git: boolean } | { why: string } {
  const st = statSync(path, { throwIfNoEntry: false });
  if (!st) return { why: "the folder does not exist on this machine" };
  if (!st.isDirectory()) return { why: "the path is not a folder" };
  const inside = relative(realpathSync(path), realpathSync(dataHome));
  if (!inside.startsWith("..") && !isAbsolute(inside)) return { why: "the folder holds this machine's data folder" };
  const r = spawnSync("git", ["-C", path, "rev-parse", "--show-toplevel"], { env: { PATH: process.env.PATH ?? "", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, encoding: "utf8" });
  if (r.status === 0) {
    const top = r.stdout.trim();
    return realpathSync(top) === realpathSync(path) ? { git: true } : { why: `the folder is inside the repository ${top}, not the top of one` };
  }
  if (/not a git repository/i.test(r.stderr)) return { git: false };
  return { why: `git could not read the folder: ${r.stderr.trim()}` };
}

/** One entry of `writeTarZst`: bytes held in memory, or a file read from `path` as it is written. */
export type TarEntry = { name: string; bytes: Uint8Array } | { name: string; path: string };

/**
 * tar → zstd into `out` (never overwritten, 0600), entry by entry: a file is read in chunks straight into the stream,
 * cut at the size it had when it was opened, so no file is held whole. A file that is gone when its turn comes, or whose
 * last element is a link (a file is opened without following one), is left out (it was removed or replaced after the
 * entries were chosen): the names of those are returned. A partial `out` is removed on failure.
 */
export async function writeTarZst(out: string, entries: Iterable<TarEntry>): Promise<string[]> {
  const skipped: string[] = [];
  const fd = openSync(out, "wx", 0o600);
  const z = createZstdCompress();
  const sink = createWriteStream("", { fd, autoClose: false });
  let failed = false;
  try {
    const done = pipeline(z, sink);
    done.catch(() => undefined); // awaited below; this only keeps an early failure from being reported as unhandled
    const write = async (b: Uint8Array) => {
      if (!z.write(b)) await Promise.race([once(z, "drain"), done]);
    };
    for (const e of entries) {
      if ("bytes" in e) {
        await write(tarHeader(e.name, e.bytes.length));
        await write(e.bytes);
        await write(new Uint8Array(tarPad(e.bytes.length)));
        continue;
      }
      let f: number;
      try {
        f = openSync(e.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ELOOP") {
          skipped.push(e.name);
          continue;
        }
        throw err;
      }
      try {
        const size = fstatSync(f).size;
        await write(tarHeader(e.name, size));
        for (let at = 0; at < size; ) {
          const chunk = Buffer.allocUnsafe(Math.min(CHUNK, size - at));
          const n = readSync(f, chunk, 0, chunk.length, at);
          if (n === 0) throw new Error(`${e.path} shrank while it was being packed`);
          await write(chunk.subarray(0, n));
          at += n;
        }
        await write(new Uint8Array(tarPad(size)));
      } finally {
        closeSync(f);
      }
    }
    await write(new Uint8Array(1024)); // the two empty blocks that end a tar
    z.end();
    await done;
    return skipped;
  } catch (e) {
    failed = true;
    z.destroy();
    rmSync(out, { force: true });
    throw e;
  } finally {
    try {
      await releaseFd(fd, sink, failed);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EBADF") throw e;
    }
  }
}

/**
 * Close `fd` exactly once. With a file `sink` on it, the stream owns the descriptor: a failed pipeline has destroyed it
 * and its close runs on a worker thread a moment later, so this waits for that close (or destroys the stream itself)
 * and never calls `closeSync`. A second close of the number could take a file something else has opened since. Without
 * a sink (the descriptor went to a child process), it is closed here. An error of the stream's close (a filesystem
 * reporting a delayed write error: EIO, ENOSPC, EDQUOT) is thrown unless `failed`: then the pipeline's own error is the
 * one in flight and the close error is dropped.
 */
async function releaseFd(fd: number, sink: Writable | undefined, failed: boolean): Promise<void> {
  if (!sink) {
    closeSync(fd);
    return;
  }
  if (sink.closed) return;
  const closed = new Promise<void>((ok) => sink.once("close", () => ok()));
  let closeError: Error | undefined;
  sink.on("error", (e) => {
    closeError ??= e;
  });
  if (!sink.destroyed) sink.destroy();
  await closed;
  if (closeError && !failed) throw closeError;
}

/** How long the snapshot waits for a writer's lock (the Db default, which this read-only connection does not get from Db). */
const SNAPSHOT_BUSY_TIMEOUT_MS = 5000;

const CHUNK = 1 << 20;

/** The size of the last successful export, kept beside the database (not in a folder the caller clears): the next export's room check reads it. */
const EXPORT_LAST = "export-last-bytes";
export function lastExportBytes(home: string): number | null {
  try {
    const text = readFileSync(join(home, EXPORT_LAST), "utf8").trim();
    return /^\d+$/.test(text) ? Number(text) : null;
  } catch {
    return null;
  }
}

/** Remove `export-<pid>` stages under `home` whose process is gone; returns what was removed. */
export function sweepExportStages(home: string): string[] {
  if (!existsSync(home)) return [];
  const removed: string[] = [];
  for (const name of readdirSync(home)) {
    const pid = /^export-(\d+)$/.exec(name)?.[1];
    if (!pid) continue;
    try {
      process.kill(Number(pid), 0);
      continue; // alive (another export running at the same time)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ESRCH") continue; // EPERM: alive, another user's
    }
    rmSync(join(home, name), { recursive: true, force: true });
    removed.push(join(home, name));
  }
  return removed;
}

/**
 * Regular files (package name → source path) and empty folders under `source`, named under `entry`. Links are
 * followed: a linked folder (or a link inside one) is carried as its contents, so every file is in the manifest.
 * `skip` (the package being written) is left out, and so is an entry removed between listing its folder and reading it.
 */
function walk(source: string, entry: string, skip: { dev: number; ino: number }): { files: Array<[string, string]>; emptyDirs: string[] } {
  const out: { files: Array<[string, string]>; emptyDirs: string[] } = { files: [], emptyDirs: [] };
  const visit = (path: string, name: string) => {
    const st = statSync(path, { throwIfNoEntry: false });
    if (!st) {
      if (lstatSync(path, { throwIfNoEntry: false })) throw new Error(`${path} is a link to nothing`); // not a removal: fail as before
      return; // removed after its folder was listed
    }
    if (st.isFile()) {
      if (st.dev !== skip.dev || st.ino !== skip.ino) out.files.push([name, path]);
    } else if (st.isDirectory()) {
      const before = out.files.length + out.emptyDirs.length;
      let children: string[];
      try {
        children = readdirSync(path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return; // removed after it was found
        throw e;
      }
      for (const c of children) visit(join(path, c), `${name}/${c}`);
      if (out.files.length + out.emptyDirs.length === before) out.emptyDirs.push(name); // empty, or holding only `skip`
    } else throw new Error(`${path} is not a regular file or folder`);
  };
  visit(source, entry);
  return out;
}

/**
 * The ustar header for a regular file (0644; import restores modes from the manifest). A name over 100 bytes or
 * outside ASCII goes in a PAX extended header before it, as UTF-8 exactly as given — Bun.Archive (and /usr/bin/tar,
 * not used: macOS writes names with voiced kana as NFD) read it back as is. A size past the 11 octal digits does too.
 */
function tarHeader(name: string, size: number): Uint8Array {
  const pax = paxOf(name, size);
  if (pax === null) return ustar(name, size, "0");
  return Buffer.concat([ustar("PaxHeader", pax.length, "x"), pax, new Uint8Array(tarPad(pax.length)), ustar("PaxFallback", size > 0o77777777777 ? 0 : size, "0")]);
}

/** The pax record an entry needs before its own header (a name too long or not plain ASCII, a size too big), or null. */
function paxOf(name: string, size: number): Buffer | null {
  const big = size > 0o77777777777;
  if (Buffer.byteLength(name) <= 100 && /^[\x20-\x7e]*$/.test(name) && !big) return null;
  return Buffer.from(paxRecord("path", name) + (big ? paxRecord("size", String(size)) : ""));
}

/** What an entry's headers weigh in the tar `writeTarZst` writes: one block, or with a pax record before it three or more. */
export function tarHeaderBytes(name: string, size: number): number {
  const pax = paxOf(name, size);
  return pax === null ? 512 : 1024 + pax.length + tarPad(pax.length);
}

function ustar(name: string, size: number, type: "0" | "x"): Uint8Array {
  const h = Buffer.alloc(512);
  const put = (at: number, s: string) => h.write(s, at, "ascii");
  put(0, name);
  put(100, "0000644\0");
  put(108, "0000000\0");
  put(116, "0000000\0");
  put(124, `${size.toString(8).padStart(11, "0")}\0`);
  put(136, `${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`);
  put(148, "        "); // the checksum counts its own field as spaces
  put(156, type);
  put(257, "ustar\0");
  put(263, "00");
  let sum = 0;
  for (const b of h) sum += b;
  put(148, `${sum.toString(8).padStart(6, "0")}\0 `);
  return h;
}

/** "<length> <key>=<value>\n", where the length counts its own digits. */
function paxRecord(key: string, value: string): string {
  const body = ` ${key}=${value}\n`;
  const n = Buffer.byteLength(body);
  let len = n + String(n).length;
  if (String(len).length !== String(n).length) len = n + String(len).length;
  return `${len}${body}`;
}

/** Zero bytes after `size` to the next 512-byte block. */
export function tarPad(size: number): number {
  return (512 - (size % 512)) % 512;
}

/**
 * Unpack a package made by exportHistory into this machine's HOME. Everything is checked before anything is placed:
 * every sha256 and count in the manifest, and that this HOME has no history of its own (a migration goes into an
 * empty HOME; nothing is merged or overwritten). On any mismatch the staging folder is removed and nothing is written.
 */
export async function importHistory(cfg: CoreConfig, file: string, opts: { identity?: string; /** Called with the verified, still staged database (only when the package has one) before anything is placed; a throw leaves nothing written. */ check?: (stagedDbPath: string, manifest: Manifest) => void; /** Called after the history is placed, before the stage is removed: the repositories in it are still there to place. */ place?: (stage: string, manifest: Manifest) => Promise<void> } = {}): Promise<Manifest> {
  const dirs = packageDirs(cfg);
  if (existsSync(cfg.dbPath) && countTasks(cfg.dbPath) > 0) throw new Error(`${cfg.dbPath} already has tasks; import goes into an empty HOME`);
  for (const { source } of Object.values(dirs)) {
    if (existsSync(source) && readdirSync(source).length > 0) throw new Error(`${source} is not empty; import goes into an empty HOME`);
  }

  // The package is read as a stream (file → age → zstd → tar → the stage, one file at a time): a package of the
  // repositories is many times the memory of a small host, so no step holds it, or a decompressed copy, whole.
  const encrypted = startsWithAge(file);
  if (encrypted && !opts.identity) throw new Error(`${file} is encrypted; pass --identity <age key file>`);
  const stage = join(cfg.home, `import-${Date.now()}`);
  mkdirSync(stage);
  try {
    const source = createReadStream(file);
    let input: Readable = source;
    let child: ChildProcess | null = null;
    let ageErr = "";
    let ageDone: Promise<number | null> | null = null;
    if (encrypted) {
      const c = (child = spawn(ageBinary(), ["-d", "-i", opts.identity!], { stdio: ["pipe", "pipe", "pipe"] }));
      c.stderr?.on("data", (b: Buffer) => (ageErr += b.toString()));
      ageDone = new Promise<number | null>((ok) => c.on("close", ok));
      c.stdin?.on("error", () => undefined); // age quitting early (a wrong key) shows as its exit code below
      source.on("error", (e) => c.stdout?.destroy(e));
      source.pipe(c.stdin!);
      input = c.stdout!;
    }
    const zstd = createZstdDecompress();
    if (!encrypted) source.on("error", (e) => zstd.destroy(e));
    input.pipe(zstd);
    try {
      await readTarStream(
        zstd,
        async (name, _size, body) => {
          const at = resolve(stage, name);
          if (name === "" || name.includes("\0") || isAbsolute(name) || !at.startsWith(stage + sep) || name.split("/").includes("..")) throw new Error(`entry ${JSON.stringify(name.slice(0, 200))} is outside the package`);
          mkdirSync(dirname(at), { recursive: true });
          const fd = openSync(at, "wx", 0o600);
          try {
            for await (const part of body) writeSync(fd, part);
          } finally {
            closeSync(fd);
          }
        },
        { expandedBytes: Number.POSITIVE_INFINITY, entries: Number.POSITIVE_INFINITY, fileBytes: Number.POSITIVE_INFINITY },
      );
      // age's own failure (a wrong key) leaves an empty stream: say that, not what the empty stream is missing
      const code = ageDone ? await ageDone : 0;
      if (code !== 0) throw new Error(`age failed (${code}): ${ageErr.trim()}`);
    } catch (e) {
      if (child && ageDone) {
        const code = await Promise.race([ageDone, new Promise<null>((ok) => setTimeout(() => ok(null), 2000))]);
        if (code !== null && code !== 0) throw new Error(`age failed (${code}): ${ageErr.trim()}`);
      }
      if ((e as Error).message.startsWith("age failed")) throw e;
      throw new Error(`manifest mismatch: ${file} could not be unpacked (${(e as Error).message})`);
    } finally {
      zstd.destroy();
      source.destroy();
      child?.kill();
    }
    const manifest = verify(stage, dirs);
    // What the archive cannot carry, from the (verified) manifest: permission bits of listed files, and empty folders
    // — only inside the staging folder.
    for (const [f, mode] of Object.entries(manifest.modes)) {
      if (Object.hasOwn(manifest.files, f)) chmodSync(join(stage, f), mode & 0o777);
    }
    for (const d of manifest.emptyDirs) {
      const at = resolve(stage, d);
      if (!at.startsWith(stage + sep)) throw new Error(`manifest mismatch: empty folder ${d} is outside the package`);
      mkdirSync(at, { recursive: true });
    }

    if (existsSync(join(stage, DB_ENTRY))) opts.check?.(join(stage, DB_ENTRY), manifest);

    if (existsSync(join(stage, DB_ENTRY))) {
      // Same as sb-rescue's restore: a stale -wal / -shm next to the new file would be replayed onto it.
      for (const f of [cfg.dbPath, `${cfg.dbPath}-wal`, `${cfg.dbPath}-shm`]) rmSync(f, { force: true });
      move(join(stage, DB_ENTRY), cfg.dbPath);
    }
    for (const { entry, source } of Object.values(dirs)) {
      if (!existsSync(join(stage, entry))) continue;
      // the folder is empty (checked above) and may be a mount point, which can be neither removed nor renamed onto: fill it.
      // A link to nothing passed that check as missing; remove it so the folder can be made in its place.
      if (!existsSync(source) && lstatSync(source, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(source);
      mkdirSync(source, { recursive: true });
      for (const name of readdirSync(join(stage, entry))) move(join(stage, entry, name), join(source, name));
    }
    await opts.place?.(stage, manifest);
    return manifest;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

/** The manifest, after checking that it describes exactly the files in `stage` and the counts in them. */
function verify(stage: string, dirs: ReturnType<typeof packageDirs>): Manifest {
  const mismatch = (what: string) => new Error(`manifest mismatch: ${what}`);
  if (!existsSync(join(stage, "manifest.json"))) throw mismatch("no manifest.json");
  let m: Manifest;
  try {
    m = JSON.parse(readFileSync(join(stage, "manifest.json"), "utf8")) as Manifest;
  } catch {
    throw mismatch("manifest.json is not JSON");
  }
  if (m.version !== 2) throw mismatch(`version ${String(m.version)}`);
  if (typeof m.modes !== "object" || m.modes === null || !Array.isArray(m.emptyDirs)) throw mismatch("no modes / emptyDirs");
  if (!Array.isArray(m.repos) || !Array.isArray(m.notCarried)) throw mismatch("no repos / notCarried");
  if (m.counts.repos !== m.repos.length) throw mismatch(`repos ${m.repos.length} ≠ ${String(m.counts.repos)}`);
  m.repos.forEach((r, i) => {
    if (r.entry !== `repos/${i}` || (r.kind !== "git" && r.kind !== "files")) throw mismatch(`repository ${i} is not one an export writes`);
  });
  let present: string[];
  try {
    present = listFiles(stage).map((f) => relative(stage, f)).filter((f) => f !== "manifest.json");
  } catch (e) {
    throw mismatch((e as Error).message.replace(`${stage}/`, ""));
  }
  for (const f of present) if (!Object.hasOwn(m.files, f)) throw mismatch(`${f} is not in the manifest`);
  for (const [f, sum] of Object.entries(m.files)) {
    if (!existsSync(join(stage, f))) throw mismatch(`${f} is missing`);
    if (sha256File(join(stage, f)) !== sum) throw mismatch(`${f} sha256 differs`);
  }
  const tasks = existsSync(join(stage, DB_ENTRY)) ? countTasks(join(stage, DB_ENTRY)) : null;
  if (tasks !== m.counts.tasks) throw mismatch(`tasks ${String(tasks)} ≠ ${String(m.counts.tasks)}`);
  for (const [key, { entry }] of Object.entries(dirs) as Array<[keyof Manifest["counts"], { entry: string }]>) {
    // The archive holds files only, so a folder that was empty (count 0) or absent (null) both arrive as nothing.
    const n = existsSync(join(stage, entry)) ? listFiles(join(stage, entry)).length : 0;
    if (n !== (m.counts[key] ?? 0)) throw mismatch(`${key} ${n} ≠ ${String(m.counts[key])}`);
  }
  return m;
}

/** rename, or copy + remove when the target is on another filesystem. */
export function move(from: string, to: string) {
  mkdirSync(dirname(to), { recursive: true });
  try {
    renameSync(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    rmSync(from, { recursive: true, force: true });
  }
}

const AGE_MAGIC = "age-encryption.org/";

export function ageBinary(): string {
  const bin = Bun.which("age");
  if (!bin) throw new Error("age is not installed (brew install age / apt install age)");
  return bin;
}

/** The sqlite3 CLI, which reads the pages of the database for the export. There is no fallback: a copy made by VACUUM INTO is what the export must not write. */
export function sqliteBinary(): string {
  const bin = Bun.which("sqlite3");
  if (!bin) throw new Error("sqlite3 is not installed (apt install sqlite3 / dnf install sqlite / brew install sqlite)");
  return bin;
}

/** Whether the file at `file` starts with age's header (an encrypted package). */
function startsWithAge(file: string): boolean {
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(AGE_MAGIC.length);
    readSync(fd, head, 0, head.length, 0);
    return head.toString() === AGE_MAGIC;
  } finally {
    closeSync(fd);
  }
}

function countTasks(dbFile: string): number {
  const db = new Database(dbFile, { readonly: true });
  try {
    return (db.query("SELECT count(*) AS n FROM tasks").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

/** Regular files under `dir`, recursively. Anything else (a symlink in an unpacked package) is refused: it could not be verified. */
function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isDirectory()) out.push(...listFiles(p));
    else if (st.isFile()) out.push(p);
    else throw new Error(`${p} is not a regular file or folder`);
  }
  return out;
}

/** The file's sha256, read one chunk at a time (a file of the package may be bigger than the memory to spare). */
function sha256File(p: string): string {
  const hash = new Bun.CryptoHasher("sha256");
  const fd = openSync(p, "r");
  try {
    const chunk = Buffer.allocUnsafe(CHUNK);
    for (let n = readSync(fd, chunk, 0, CHUNK, null); n > 0; n = readSync(fd, chunk, 0, CHUNK, null)) hash.update(chunk.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}
