import { createHmac, timingSafeEqual } from "node:crypto";
import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Artifact, Task } from "@switchboard/protocol";
import { z } from "zod";
import { mimeFor, safeName } from "./attachments.ts";
import { Db, newId } from "./db.ts";
import { zipFiles } from "./zip.ts";

/** One file at most this big; a folder at most this much in total and this many files. Over → 413, nothing is kept. */
export const MAX_ARTIFACT_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_ARTIFACT_DIR_BYTES = 50 * 1024 * 1024;
export const MAX_ARTIFACT_DIR_FILES = 1000;
/** A throwaway app read through the screen on this many separate days becomes a request, once. Not a setting. */
export const APP_REQUEST_DAYS = 3;
/** A removed artifact stays this long so "undo" works; the boot sweep deletes it after. */
export const ARTIFACT_UNDO_MS = 24 * 60 * 60 * 1000;

/** Local calendar date: a use at 08:00 JST belongs to that day, not to yesterday UTC (the day `markAppUse` counts by). */
export function localDate(now: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** How long a view key opens a report. The page asks for a new one each time it opens one. */
export const VIEW_KEY_MS = 60 * 60 * 1000;
/** Lives in this process only: a key does not survive a restart (the page asks again), and nothing on disk can mint one. */
const VIEW_SECRET = crypto.getRandomValues(new Uint8Array(32));

const sign = (body: string) => createHmac("sha256", VIEW_SECRET).update(body).digest("base64url");

/**
 * The key in `/artifacts/<key>/…`: `<artifactId>.<expiresMs>.<HMAC-SHA256 of the first two>`. It is the only
 * authorization that route has (it is outside `/api`, whose token never goes in a URL), so it names one artifact
 * and expires; it is not a login.
 */
export function viewKey(artifactId: string, expiresMs: number): string {
  const body = `${artifactId}.${expiresMs}`;
  return `${body}.${sign(body)}`;
}

/** The artifact id a key opens, or why not: 403 forged / malformed, 410 expired. */
export function checkViewKey(key: string, now = Date.now()): { ok: true; id: string } | { ok: false; status: 403 | 410 } {
  const m = /^([A-Za-z0-9_-]+)\.(\d{1,16})\.([A-Za-z0-9_-]{43})$/.exec(key);
  if (!m) return { ok: false, status: 403 };
  const want = Buffer.from(sign(`${m[1]}.${m[2]}`));
  const got = Buffer.from(m[3]!);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { ok: false, status: 403 };
  return Number(m[2]) < now ? { ok: false, status: 410 } : { ok: true, id: m[1]! };
}

/** A refusal with the HTTP status it maps to (400 bad input, 403 outside the task, 404 unknown id, 410 source gone, 413 too big). */
export class ArtifactError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

type Source = { kind: "url"; url: string } | { kind: "file" | "dir"; path: string };

/**
 * Reports a person registered on the Task screen. A file or folder is copied to
 * `<dir>/<taskId>/<artifactId>/` when registered, so it still opens after the original is deleted or the
 * working copy / temp directory is cleaned up; a URL is only remembered. Only what is inside the task's scope, its
 * working directory or a temp directory can be registered: this is a read of the person's files on their request,
 * not a way to reach `~/.ssh` or the daemon's token. Nothing watches the original; "refresh" copies it again.
 */
export class ArtifactStore {
  constructor(
    private db: Db,
    readonly dir: string,
    private opts: { /** A task's own temp directory (outside `os.tmpdir()`), asked for the task itself and for each task it was forked from; undefined when its area is not the daemon's alone (then nothing under it is registrable through it). */ privateTmp: (taskId: string) => string | undefined; /** Paths never registrable, whatever the scope says (the daemon's token and database). */ deny: string[]; tmpRoots: string[] },
  ) {
    mkdirSync(dir, { recursive: true });
    this.recover();
  }

  /** The folder an artifact's copy lives in; the id is a path segment, so one that is not a plain name is refused. */
  folderOf(a: Pick<Artifact, "id" | "taskId">): string {
    for (const seg of [a.taskId, a.id]) if (!seg || seg === "." || seg === ".." || basename(seg) !== seg) throw new ArtifactError(`"${seg}" is not a directory name`, 400);
    return join(this.dir, a.taskId, a.id);
  }

  get(id: string): Artifact | null {
    return this.db.getArtifact(id);
  }

  list(taskId: string): Artifact[] {
    return this.db.listArtifacts(taskId);
  }

  /** Register `source` (an absolute path, a path relative to the task's cwd, or an http(s) URL). The same source again replaces the copy. */
  add(task: Pick<Task, "id" | "cwd" | "scope" | "forkOf">, input: { source: string; title?: string }): Artifact {
    const raw = input.source.trim();
    if (!raw) throw new ArtifactError("source is empty", 400);
    const src = this.resolveSource(task, raw);
    const key = src.kind === "url" ? src.url : src.path;
    const same = this.db.listArtifacts(task.id).find((a) => a.source === key);
    const now = Date.now();
    if (src.kind === "url") {
      if (same) return same;
      const a: Artifact = { id: newId("art"), taskId: task.id, title: input.title?.trim() || urlTitle(src.url), kind: "url", source: src.url, entry: null, mime: "text/uri-list", size: 0, removedAt: null, createdAt: now, updatedAt: now, appDays: 0, appRequestTaskId: null, pinnedAt: null };
      this.db.insertArtifact(a);
      return a;
    }
    return this.store(task, src.path, input.title);
  }

  /**
   * What a folder without a page lists: every file of its copy, by name, with the type it is served as. The same walk as
   * the copy's (a symlink is skipped, never followed), read each time the folder is opened; nothing of it is stored.
   */
  listing(a: Artifact): Array<{ rel: string; size: number; mime: string }> | null {
    const root = this.folderOf(a);
    if (!existsSync(root)) return null; // the copy is gone: not found, as a file of it would be
    return walkFiles(root).map((f) => ({ rel: f.rel, size: f.size, mime: servedMime(f.from) }));
  }

  /**
   * The daemon's own copy of one file it knows the path of (the insights report) — outside the task's scope,
   * so without the scope check; the deny list, the store itself and the size limits apply as always.
   */
  addCopy(task: Pick<Task, "id" | "cwd" | "scope">, path: string, title: string): Artifact {
    let real: string;
    try {
      real = realpathSync(path);
    } catch {
      throw new ArtifactError(`${path} does not exist`, 404);
    }
    if (this.opts.deny.flatMap(realOrNone).some((d) => inside(d, real) || inside(real, d))) throw new ArtifactError(`${path} cannot be registered`, 403);
    if (inside(realOrNone(this.dir)[0] ?? this.dir, real)) throw new ArtifactError("the artifacts store itself cannot be registered", 403);
    if (!statSync(real).isFile()) throw new ArtifactError(`${path} is not a file`, 400);
    return this.store(task, real, title);
  }

  /** Copy `path` into the store as the task's artifact; the same path again replaces that artifact's copy and keeps its id. */
  private store(task: Pick<Task, "id">, path: string, title?: string): Artifact {
    const same = this.db.listArtifacts(task.id).find((a) => a.source === path);
    const now = Date.now();
    const id = same?.id ?? newId("art");
    const copied = this.copyInto({ id, taskId: task.id }, path);
    const a: Artifact = {
      id,
      taskId: task.id,
      title: title?.trim() || same?.title || basename(path),
      kind: copied.kind,
      source: path,
      entry: copied.entry,
      mime: dirMime(copied.entry),
      size: copied.size,
      removedAt: null,
      createdAt: same?.createdAt ?? now,
      updatedAt: now,
      appDays: same?.appDays ?? 0,
      appRequestTaskId: same?.appRequestTaskId ?? null,
      pinnedAt: same?.pinnedAt ?? null,
    };
    if (same) this.db.updateArtifact(a);
    else this.db.insertArtifact(a);
    return a;
  }

  /**
   * The file `rel` (a URL path below the artifact's folder, still percent-encoded) names, or null if there is none or
   * it is not inside the folder: `..`, an absolute path, a NUL and a symlink (the copy has none, but this does not rely on it) all give null.
   */
  fileOf(a: Artifact, rel: string): string | null {
    if (a.kind === "url") return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rel);
    } catch {
      return null;
    }
    if (decoded.includes("\0") || decoded.includes("\\") || decoded.split("/").includes("..")) return null;
    const root = this.folderOf(a);
    const file = resolve(root, decoded || a.entry || "");
    try {
      const real = realpathSync(file);
      if (!inside(realpathSync(root), real) || !statSync(real).isFile()) return null;
      return real;
    } catch {
      return null;
    }
  }

  /**
   * The copy of a folder artifact as a zip (every file of the copy, symlinks left out, names relative to the copy's
   * root), or null when it is not a folder or its copy is gone. Built in memory: a copy is capped at
   * {@link MAX_ARTIFACT_DIR_BYTES} and {@link MAX_ARTIFACT_DIR_FILES}.
   */
  zipOf(a: Artifact): Uint8Array<ArrayBuffer> | null {
    if (a.kind !== "dir") return null;
    const root = this.folderOf(a);
    if (!existsSync(root)) return null;
    return zipFiles(
      walkFiles(root).map((f) => ({ name: f.rel.split(sep).join("/"), data: readFileSync(f.from), mtime: statSync(f.from).mtime })),
    );
  }

  /**
   * The page read the API through the screen on the local day `day`. A new day counts once; a removed artifact
   * is not counted. `due` = this call reached the {@link APP_REQUEST_DAYS}th day (or a later one, when starting the
   * request failed before) and no request was started yet: only the call that adds a day can be due, so two reads on
   * the same day never start two requests. A pinned report never comes due (the person keeps it as a page on purpose).
   */
  markAppUse(id: string, day: string): { appDays: number; appRequestTaskId: string | null; due: boolean } {
    const r = this.db.markArtifactAppUse(id, day);
    if (!r) {
      const a = this.mustGet(id);
      return { appDays: a.appDays, appRequestTaskId: a.appRequestTaskId, due: false };
    }
    return { appDays: r.appDays, appRequestTaskId: r.appRequestTaskId, due: r.counted && r.appDays >= APP_REQUEST_DAYS && r.appRequestTaskId === null && !r.pinned };
  }

  /**
   * Pin an HTML report to Insights' band. A pinned one keeps the time of its first pin and is returned as it is. Only an
   * HTML page (a file, or a folder with its page) can be pinned: anything else is 400; a removed or unknown one is 404.
   */
  pin(id: string): Artifact {
    const a = this.live(id);
    const html = (a.kind === "file" || a.kind === "dir") && (a.mime === "text/html" || a.mime === "application/xhtml+xml");
    if (!html) throw new ArtifactError("only an HTML report can be pinned", 400);
    if (a.pinnedAt !== null) return a;
    const pinnedAt = Date.now();
    this.db.setArtifactPinned(a.id, pinnedAt);
    return { ...a, pinnedAt };
  }

  /** Take the pin off; a report that is not pinned is returned as it is. */
  unpin(id: string): Artifact {
    const a = this.live(id);
    if (a.pinnedAt === null) return a;
    this.db.setArtifactPinned(a.id, null);
    return { ...a, pinnedAt: null };
  }

  /** The request Task started for the app; it is started once per artifact. */
  setAppRequest(id: string, taskId: string): void {
    this.db.setArtifactAppRequest(id, taskId);
  }

  /** Hide it; the copy stays for the undo window. */
  remove(id: string): Artifact {
    const a = this.mustGet(id);
    if (a.removedAt !== null) return a; // a repeated remove does not extend the undo window
    const next = { ...a, removedAt: Date.now() };
    this.db.updateArtifact(next);
    return next;
  }

  restore(id: string): Artifact {
    const a = this.mustGet(id);
    const next = { ...a, removedAt: null };
    this.db.updateArtifact(next);
    return next;
  }

  /** Copy the original again. A gone original (410) or one that moved out of scope (403) leaves the old copy untouched. */
  refresh(id: string, task: Pick<Task, "id" | "cwd" | "scope" | "forkOf">): Artifact {
    const a = this.mustGet(id);
    if (a.kind === "url") throw new ArtifactError("a URL has no copy to refresh", 400);
    const src = this.resolveSource(task, a.source, true);
    if (src.kind === "url") throw new ArtifactError("a URL has no copy to refresh", 400);
    const copied = this.copyInto(a, src.path);
    const next: Artifact = { ...a, kind: copied.kind, entry: copied.entry, mime: dirMime(copied.entry), size: copied.size, updatedAt: Date.now() };
    this.db.updateArtifact(next);
    return next;
  }

  /**
   * Boot: finish what a stopped daemon left half done in a task's folder. A copy set aside (`<id>.old`) before its
   * replacement was installed comes back; one whose replacement is in place goes, and so do unfinished temp copies.
   */
  private recover(): void {
    for (const t of readdirSync(this.dir, { withFileTypes: true })) {
      if (!t.isDirectory()) continue;
      const taskDir = join(this.dir, t.name);
      for (const e of readdirSync(taskDir)) {
        const p = join(taskDir, e);
        if (e.startsWith(".tmp-")) rmSync(p, { recursive: true, force: true });
        else if (e.endsWith(".old")) {
          if (existsSync(join(taskDir, e.slice(0, -".old".length)))) rmSync(p, { recursive: true, force: true });
          else renameSync(p, join(taskDir, e.slice(0, -".old".length)));
        }
      }
    }
  }

  /** Delete copies whose undo window ran out (boot). Returns how many went. */
  sweep(now = Date.now()): number {
    let n = 0;
    for (const a of this.db.listArtifactsRemovedBefore(now - ARTIFACT_UNDO_MS)) {
      let folder: string;
      try {
        folder = this.folderOf(a);
      } catch {
        continue; // a row whose ids are not folder names has no folder here: it is passed over, and the start goes on
      }
      rmSync(folder, { recursive: true, force: true });
      this.db.deleteArtifact(a.id);
      n++;
    }
    return n;
  }

  private mustGet(id: string): Artifact {
    const a = this.db.getArtifact(id);
    if (!a) throw new ArtifactError(`artifact ${id} not found`, 404);
    return a;
  }

  /** The artifact, if it is in the list (not removed); otherwise the same 404 `remove` gives. */
  private live(id: string): Artifact {
    const a = this.mustGet(id);
    if (a.removedAt !== null) throw new ArtifactError(`artifact ${id} is removed`, 404);
    return a;
  }

  /** Where `raw` points, and that it is a place a task may register from. `strictGone`: a missing original is 410, not 400. */
  private resolveSource(task: Pick<Task, "id" | "cwd" | "scope" | "forkOf">, raw: string, strictGone = false): Source {
    if (/^https?:\/\//i.test(raw)) {
      let u: URL;
      try {
        u = new URL(raw);
      } catch {
        throw new ArtifactError(`not a URL: ${raw}`, 400);
      }
      return { kind: "url", url: u.toString() };
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) throw new ArtifactError("only http(s) URLs and local paths can be registered", 400);
    const abs = isAbsolute(raw) ? resolve(raw) : resolve(task.cwd, raw);
    let real: string;
    try {
      real = realpathSync(abs);
    } catch {
      throw new ArtifactError(`${abs} does not exist`, strictGone ? 410 : 400);
    }
    // a fork is handed files from the task it came from, which sit in that task's temp directory (and its parents')
    const lineage: string[] = [task.id];
    for (let id = task.forkOf; id && !lineage.includes(id); id = this.db.getTask(id)?.forkOf ?? null) lineage.push(id);
    const allowed = [task.cwd, ...task.scope, ...this.opts.tmpRoots, ...lineage.map((id) => this.opts.privateTmp(id))].filter((p): p is string => !!p).flatMap(realOrNone);
    if (!allowed.some((root) => inside(root, real))) throw new ArtifactError(`${abs} is outside this task's scope, working directory and temp directories`, 403);
    if (this.opts.deny.flatMap(realOrNone).some((d) => inside(d, real) || inside(real, d))) throw new ArtifactError(`${abs} cannot be registered`, 403);
    if (inside(realOrNone(this.dir)[0] ?? this.dir, real)) throw new ArtifactError("the artifacts store itself cannot be registered", 403);
    const st = statSync(real);
    if (st.isFile()) return { kind: "file", path: abs };
    if (st.isDirectory()) return { kind: "dir", path: abs };
    throw new ArtifactError(`${abs} is neither a file nor a folder`, 400);
  }

  /**
   * Copy the file / folder at `path` to the artifact's folder: into a sibling temp folder first and renamed over, so a
   * refusal (too big, no entry page) or a crash leaves the previous copy, or nothing, and never half of one.
   */
  private copyInto(a: Pick<Artifact, "id" | "taskId">, path: string): { kind: "file" | "dir"; entry: string | null; size: number } {
    const real = realpathSync(path);
    const st = statSync(real);
    const final = this.folderOf(a);
    const tmp = join(this.dir, a.taskId, `.tmp-${newId("t")}`);
    const prepared = st.isFile() ? this.planFile(real, st.size, basename(path)) : this.planDir(real);
    try {
      mkdirSync(tmp, { recursive: true });
      let size = 0;
      for (const f of prepared.files) {
        const to = join(tmp, f.rel);
        mkdirSync(dirname(to), { recursive: true });
        copyFileSync(f.from, to);
        size += f.size;
      }
      const old = `${final}.old`;
      rmSync(old, { recursive: true, force: true }); // a leftover from an earlier failure
      if (existsSync(final)) renameSync(final, old);
      try {
        renameSync(tmp, final);
      } catch (e) {
        if (existsSync(old) && !existsSync(final)) renameSync(old, final); // the previous copy stays what it was
        throw e;
      }
      try {
        rmSync(old, { recursive: true, force: true });
      } catch {
        /* the replacement is in place; boot removes a leftover set-aside copy */
      }
      return { kind: st.isFile() ? "file" : "dir", entry: prepared.entry, size };
    } catch (e) {
      rmSync(tmp, { recursive: true, force: true });
      if (e instanceof ArtifactError) throw e;
      throw new ArtifactError(`copy failed: ${(e as Error).message}`, 500);
    }
  }

  private planFile(from: string, size: number, rawName: string): { files: Array<{ from: string; rel: string; size: number }>; entry: string } {
    if (size > MAX_ARTIFACT_FILE_BYTES) throw new ArtifactError(`${rawName} is ${size} bytes; max ${MAX_ARTIFACT_FILE_BYTES} per file`, 413);
    const name = safeName(rawName);
    return { files: [{ from, rel: name, size }], entry: name };
  }

  private planDir(root: string): { files: Array<{ from: string; rel: string; size: number }>; entry: string | null } {
    const files: Array<{ from: string; rel: string; size: number }> = [];
    let total = 0;
    for (const f of walkFiles(root)) {
      if (f.size > MAX_ARTIFACT_FILE_BYTES) throw new ArtifactError(`${f.rel} is ${f.size} bytes; max ${MAX_ARTIFACT_FILE_BYTES} per file`, 413);
      total += f.size;
      if (files.length + 1 > MAX_ARTIFACT_DIR_FILES) throw new ArtifactError(`the folder has more than ${MAX_ARTIFACT_DIR_FILES} files`, 413);
      if (total > MAX_ARTIFACT_DIR_BYTES) throw new ArtifactError(`the folder is over ${MAX_ARTIFACT_DIR_BYTES} bytes`, 413);
      files.push(f);
    }
    // No page that is clearly the one (an index.html, or the only .html at the top): the folder opens as a listing of its files.
    const top = files.map((f) => f.rel).filter((r) => !r.includes(sep));
    const htmls = top.filter((r) => /\.html?$/i.test(extname(r)));
    return { files, entry: top.includes("index.html") ? "index.html" : htmls.length === 1 ? htmls[0]! : null };
  }
}

/** The files of a folder in name order, symlinks left out (never followed: one could point anywhere). */
function walkFiles(root: string): Array<{ from: string; rel: string; size: number }> {
  const out: Array<{ from: string; rel: string; size: number }> = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((x, y) => (x.name < y.name ? -1 : 1))) {
      const p = join(d, e.name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(p);
      else if (st.isFile()) out.push({ from: p, rel: relative(root, p), size: st.size });
    }
  };
  walk(root);
  return out;
}

/** What a report is made of: the attachment types plus the web ones (a page and what it loads). */
const WEB_TYPES: Record<string, string> = {
  html: "text/html",
  htm: "text/html",
  xhtml: "application/xhtml+xml",
  css: "text/css",
  js: "text/javascript",
  mjs: "text/javascript",
  xml: "application/xml",
  ico: "image/x-icon",
  avif: "image/avif",
  bmp: "image/bmp",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp4: "video/mp4",
  webm: "video/webm",
  tsv: "text/tab-separated-values",
  toml: "text/plain",
  ts: "text/plain",
  tsx: "text/plain",
  diff: "text/plain",
  patch: "text/plain",
};

export function artifactMime(name: string): string {
  return WEB_TYPES[extname(name).toLowerCase().slice(1)] ?? mimeFor(name);
}

/** A folder's `mime`: its page's type, or `inode/directory` when it has none (and so is a listing, not a report). */
function dirMime(entry: string | null): string {
  return entry === null ? "inode/directory" : artifactMime(entry);
}

/** Types a browser shows in the frame as they are, or a page loads. */
const SHOWN_AS_IS = /^(text|image|audio|video|font)\/|^application\/(json|xml|xhtml\+xml|pdf)$/;

/**
 * What a file inside a folder artifact is served as: any other type (one nobody knows, or one a browser would save
 * rather than show, such as YAML) with no NUL in its start is text, so a script or a config reads in the frame.
 */
export function servedMime(file: string): string {
  const mime = artifactMime(file);
  if (SHOWN_AS_IS.test(mime)) return mime;
  const buf = Buffer.alloc(4096);
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const n = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n).includes(0) ? mime : "text/plain";
  } catch {
    return mime;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const sizeLabel = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/**
 * The listing's one fixed script. In a frame, a press on a Markdown row asks the screen to open that file, so it is drawn
 * as a lone Markdown report is (the frame is opaque: the screen's preview cannot reach into it). Opened on its own,
 * nothing is stopped and the link shows the text.
 */
const OPEN_SCRIPT = 'addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a[data-open]");if(!a||parent===window)return;e.preventDefault();parent.postMessage({type:"switchboard-open-file",path:a.getAttribute("href")},"*")})';

/**
 * The page a folder without an entry opens as: a row per file (a link, and its size) and the images below. One
 * self-contained HTML document whose one script is `OPEN_SCRIPT`; a name is only ever text or an encoded path. A file whose type is
 * unknown and is not text has no link: the frame cannot download it, so it is named with its size.
 */
export function listingPage(title: string, files: Array<{ rel: string; size: number; mime: string }>): string {
  const href = (rel: string) => rel.split("/").map(encodeURIComponent).join("/");
  const total = files.reduce((n, f) => n + f.size, 0);
  const rows = files.map((f) => {
    const name = escapeHtml(f.rel);
    const open = f.mime === "text/markdown" ? " data-open" : ""; // the screen that frames the listing draws it (the script below)
    return f.mime === "application/octet-stream" ? `<li><span>${name}</span> <small>${sizeLabel(f.size)}</small></li>` : `<li><a href="${escapeHtml(href(f.rel))}"${open}>${name}</a> <small>${sizeLabel(f.size)}</small></li>`;
  });
  const images = files.filter((f) => f.mime.startsWith("image/")).map((f) => `<a href="${escapeHtml(href(f.rel))}"><img loading="lazy" src="${escapeHtml(href(f.rel))}" alt="${escapeHtml(f.rel)}"></a>`);
  return [
    "<!doctype html>",
    '<html lang="ja"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    "<style>body{font:14px/1.5 system-ui,sans-serif;margin:16px;color:#222}li{margin:2px 0;word-break:break-all}small{color:#666;white-space:nowrap}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;margin-top:16px}.grid img{max-width:100%;display:block}</style>",
    "</head><body>",
    `<p>${files.length} ファイル · ${sizeLabel(total)}</p>`,
    `<ul>${rows.join("")}</ul>`,
    images.length ? `<div class="grid">${images.join("")}</div>` : "",
    `<script>${OPEN_SCRIPT}</script>`,
    "</body></html>",
  ].join("\n");
}

/** A page with no charset of its own is read as Latin-1 by a browser: reports are written in UTF-8, so say so for text types. */
export function withCharset(mime: string): string {
  return mime.startsWith("text/") || mime === "application/json" || mime === "application/xml" || mime === "application/xhtml+xml" || mime === "image/svg+xml" ? `${mime}; charset=utf-8` : mime;
}

function realOrNone(p: string): string[] {
  try {
    return [realpathSync(p)];
  } catch {
    return [];
  }
}

/** `child` is `root` or below it (compared on whole path segments). */
function inside(root: string, child: string): boolean {
  const rel = relative(root, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function urlTitle(url: string): string {
  const u = new URL(url);
  const last = u.pathname.split("/").filter(Boolean).pop();
  return last ? `${u.host}/${last}` : u.host;
}

/** What an agent's `switchboard-artifact` fence carries: the file or folder to register (absolute, or relative to the task's working directory) and an optional title. */
export const ArtifactReport = z.object({ path: z.string().min(1).max(4096), title: z.string().max(200).optional() });
export type ArtifactReport = z.infer<typeof ArtifactReport>;

/** One fence read: the report, or why its body is not one — a broken fence is told on the Task, not dropped. */
export type ArtifactFence = { ok: true; report: ArtifactReport } | { ok: false; why: string };

export function parseArtifactFence(json: string): ArtifactFence {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return { ok: false, why: "JSON として読めません" };
  }
  const r = ArtifactReport.safeParse(value);
  return r.success ? { ok: true, report: r.data } : { ok: false, why: `path と title の形ではありません（${r.error.issues.map((i) => `${i.path.join(".") || "本文"}: ${i.message}`).join("; ").slice(0, 200)}）` };
}

/** How a throwaway page reads the API through the screen: the copy in the running code's own tree (a release carries `docs/` too). */
export const SCRATCH_APPS_DOC = join(import.meta.dir, "../../../docs/design/scratch-apps.md");

/** What every runner start is told: how to hand a report over. Short: it goes before the prompt, after the stop report's paragraph. */
export function artifactPrompt(scratchDoc = SCRATCH_APPS_DOC, tmp?: string): string {
  return [
    "[Switchboard: 成果物の登録]",
    `レポートや図など利用者に見せたいファイルを作ったら、返答の中に次のフェンスを書いてください。Switchboard がその Task の成果物として写し、画面で開けるようにします（パスは絶対パスか作業ディレクトリからの相対パスで、Task の作業フォルダ・範囲・一時フォルダ${tmp ? `（${tmp}。$TMPDIR）` : ""}の中のものだけ登録できる。題は任意。フォルダも登録でき、index.html が無ければ中のファイルの一覧が開く。HTML が画像や CSS を相対パスで参照するならフォルダを登録する。同じパスをもう一度登録すると中身が新しくなる）:`,
    "```switchboard-artifact",
    '{"path":"<ファイルかフォルダ>","title":"<題>"}',
    "```",
    `Switchboard の API を読んで動く使い捨ての画面を作るなら ${scratchDoc} を読む。`,
  ].join("\n");
}

/** The heading of what a refused registration tells the Task (the echo of the person's words drops the section that starts with it). */
export const ARTIFACT_REFUSAL_HEADING = "[Switchboard: 登録できなかった成果物]";

/** What the Task is told, once, at its next turn, about registrations that were refused. "" when there are none. One line each: no blank line inside. */
export function artifactRefusalPrompt(refusals: ReadonlyArray<{ path: string; why: string }>, places: { tmp?: string; cwd: string }): string {
  if (!refusals.length) return "";
  const one = (s: string) => s.replace(/\s+/g, " ").trim();
  return [
    ARTIFACT_REFUSAL_HEADING,
    ...refusals.map((r) => `- ${one(r.path)}: ${one(r.why)}`),
    `登録できる場所: ${places.tmp ? `一時フォルダ ${places.tmp}（$TMPDIR）、` : ""}作業フォルダ ${places.cwd}、範囲の中`,
  ].join("\n");
}
