import { Database } from "bun:sqlite";
import { createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { CoreConfig } from "./config.ts";
import { claudeProjectDirName } from "@switchboard/adapter-claude";
import { relocate, type RelocateReport } from "./relocate.ts";
import { restoreRepo, type NotCarried } from "./move-repos.ts";
import { importHistory, type Manifest, move, workspaceRepoPaths } from "./transfer.ts";

/**
 * Moving in: import an export package, then rewrite its old absolute paths, with nothing typed in. The old HOME is
 * the package's, each workspace's old folder is in its database, and the new places are this machine's HOME and
 * `<HOME>/repos/<folder name>`. A folder name two workspaces share stops everything before anything is placed.
 */
export interface MovePair {
  from: string;
  to: string;
}

/** A path as one shell word, for a line to paste. */
const shellQuote = (p: string) => `'${p.replaceAll("'", `'\\''`)}'`;
const trimSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

/**
 * The prefix rewrites, in the order to run them: one per workspace whose folder is not already
 * `<newHome>/repos/<name>`, the deeper folders first (relocate maps by prefix, so a folder inside another one has to
 * go before the one around it), then `oldHome → newHome` for everything else (omitted when equal).
 */
export function planMoveIn(dbPath: string, oldHome: string, newHome: string, worktrees: string[]): MovePair[] {
  const reposDir = `${trimSlash(newHome)}/repos`;
  const repos = workspaceRepoPaths(dbPath, oldHome);
  // A carried worktree outside every workspace's folder gets a place of its own; one inside follows its workspace.
  const loose = [...new Set(worktrees.map(trimSlash))].filter((w) => !repos.some((r) => w === r || w.startsWith(`${r}/`)));
  const folders = [...repos, ...loose];
  // Two folders clash when they get the same place, or the same Claude session folder name there (my.app and my-app).
  const byName = new Map<string, string[]>();
  for (const p of folders) {
    const key = claudeProjectDirName(`${reposDir}/${basename(p)}`);
    byName.set(key, [...(byName.get(key) ?? []), p]);
  }
  for (const same of byName.values()) {
    if (same.length > 1) throw new Error(`workspaces would share one folder under ${reposDir} (${same.join(", ")}); nothing was changed`);
  }
  const pairs = folders
    .map((from) => ({ from, to: `${reposDir}/${basename(from)}` }))
    .filter((p) => p.from !== p.to)
    .sort((a, b) => b.from.length - a.from.length);
  if (trimSlash(oldHome) !== trimSlash(newHome)) pairs.push({ from: trimSlash(oldHome), to: trimSlash(newHome) });
  return pairs;
}

/** Where `path` ends up when the rewrites run in order, as `relocate` maps it. */
function mapped(pairs: MovePair[], path: string): string {
  let v = path;
  for (const { from, to } of pairs) if (v === from || v.startsWith(`${from}/`)) v = to + v.slice(from.length);
  return v;
}

/** The folders a package's repositories are placed at, by manifest entry: the main work tree first, then the linked ones. */
function destinations(pairs: MovePair[], m: Manifest): string[][] {
  return m.repos.map((r) => (r.kind === "git" ? r.pack.worktrees.map((w) => mapped(pairs, w.from)) : [mapped(pairs, r.from)]));
}

/** Every destination is missing or an empty folder (one inside another destination of the package is made with it). */
function checkDestinations(dests: string[][]): void {
  const all = dests.flat();
  for (const d of all) {
    if (all.some((o) => o !== d && d.startsWith(`${o}/`))) continue;
    const st = lstatSync(d, { throwIfNoEntry: false });
    if (!st) continue;
    if (!st.isDirectory()) throw new Error(`${d} exists and is not a folder; nothing was changed`);
    if (readdirSync(d).length > 0) throw new Error(`${d} exists and is not empty; nothing was changed`);
  }
}

export interface MoveInResult {
  manifest: Manifest;
  relocated: Array<MovePair & { report: RelocateReport }>;
  /** The main folder of each repository (or plain folder) placed on this machine. */
  repos: string[];
  /** What was left out: the export's own list, a repository that could not be rebuilt, and the folders Tasks point at that this machine does not have. */
  notCarried: NotCarried[];
}

/**
 * `file` is an export package, or `-` for one on standard input (kept in a temporary file under the data folder
 * while it is read). The new HOME is this machine's (`homedir()`, not the data folder under it); `newHome` and `stdin` are for tests.
 */
export async function moveIn(cfg: CoreConfig, file: string, opts: { newHome?: string; stdin?: ReadableStream<Uint8Array> } = {}): Promise<MoveInResult> {
  const newHome = opts.newHome ?? homedir();
  let temp: string | null = null;
  let plan: MovePair[] | null = null;
  try {
    if (file === "-") {
      temp = mkdtempSync(join(cfg.home, "move-in-"));
      // straight to the file, a chunk at a time: the package is not held in memory
      await pipeline(Readable.fromWeb((opts.stdin ?? Bun.stdin.stream()) as import("node:stream/web").ReadableStream<Uint8Array>), createWriteStream(join(temp, "package"), { mode: 0o600 }));
    }
    // Planned against the staged database, before anything is placed: a name clash, or a destination that is not
    // empty, leaves the HOME as it was.
    const relocated: MoveInResult["relocated"] = [];
    const placed: string[] = [];
    const left: NotCarried[] = [];
    const manifest = await importHistory(cfg, temp ? join(temp, "package") : file, {
      check: (dbPath, m) => {
        plan = planMoveIn(dbPath, m.home, newHome, m.repos.flatMap((r) => (r.kind === "git" ? r.pack.worktrees.map((w) => w.from) : [])));
        checkDestinations(destinations(plan, m));
      },
      place: async (stage, m) => {
        // A package with no database has no workspaces: only the HOME moves.
        const pairs = plan ?? (m.home === newHome ? [] : [{ from: trimSlash(m.home), to: trimSlash(newHome) }]);
        for (const [i, pair] of pairs.entries()) {
          try {
            relocated.push({ ...pair, report: await relocate(cfg, pair.from, pair.to) });
          } catch (e) {
            // The HOME now has Tasks, so move-in cannot run again: name every rewrite still to run, in order.
            const rest = pairs.slice(i).map((p) => `  main.ts relocate --from ${shellQuote(p.from)} --to ${shellQuote(p.to)}`).join("\n");
            throw new Error(`the package was imported, but rewriting ${pair.from} → ${pair.to} failed: ${(e as Error).message}\nrun these in order once the cause is fixed:\n${rest}\nthe repositories in the package were not placed`);
          }
        }
        for (const r of m.repos) {
          const at = join(stage, r.entry);
          try {
            if (r.kind === "git") {
              left.push(...restoreRepo(r.pack, join(at, "repo.bundle"), join(at, "files"), (p) => mapped(pairs, p)));
              placed.push(mapped(pairs, r.pack.worktrees[0]?.from ?? r.pack.from));
            } else {
              const dest = mapped(pairs, r.from);
              mkdirSync(dest, { recursive: true });
              for (const name of existsSync(join(at, "files")) ? readdirSync(join(at, "files")) : []) move(join(at, "files", name), join(dest, name));
              placed.push(dest);
            }
          } catch (e) {
            left.push({ path: r.kind === "git" ? r.pack.from : r.from, why: `it could not be placed on this machine: ${(e as Error).message}; the folder may be partly made` });
          }
        }
      },
    });
    left.unshift(...manifest.notCarried);
    left.push(...missingTaskFolders(cfg.dbPath));
    return { manifest, relocated, repos: placed, notCarried: left };
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
}

/** The folders Tasks point at (after the rewrite) that this machine does not have, with how many Tasks each. */
function missingTaskFolders(dbPath: string): NotCarried[] {
  if (!existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.query("SELECT cwd, count(*) AS n FROM tasks GROUP BY cwd ORDER BY cwd").all() as Array<{ cwd: string; n: number }>;
    return rows.filter((r) => r.cwd.startsWith("/") && !existsSync(r.cwd)).map((r) => ({ path: r.cwd, why: `${r.n} Task${r.n === 1 ? "" : "s"} work${r.n === 1 ? "s" : ""} here and the folder is not on this machine` }));
  } finally {
    db.close();
  }
}
