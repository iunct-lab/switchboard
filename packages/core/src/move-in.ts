import { Database } from "bun:sqlite";
import { createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { CoreConfig } from "./config.ts";
import { claudeProjectDirName } from "@switchboard/adapter-claude";
import { relocate, type RelocateReport } from "./relocate.ts";
import { importHistory, type Manifest } from "./transfer.ts";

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
export function planMoveIn(dbPath: string, oldHome: string, newHome: string): MovePair[] {
  const db = new Database(dbPath, { readonly: true });
  let rows: Array<{ path: string; meta: boolean }>;
  try {
    // the meta workspace is told apart from a repository by its kind
    rows = (db.query("SELECT path, kind = 'meta' AS meta FROM workspaces").all() as Array<{ path: string; meta: number }>)
      .map((r) => ({ path: trimSlash(r.path), meta: r.meta === 1 }))
      .filter((r) => r.path.startsWith("/"));
  } finally {
    db.close();
  }
  const reposDir = `${trimSlash(newHome)}/repos`;
  // A workspace inside the old data folder is not a repository: it follows the HOME rewrite with the rest of it. So
  // does the meta workspace of an install from a Release (releases/current) when the data folder is somewhere else;
  // a repository whose path happens to end the same way still moves to repos.
  const data = `${trimSlash(oldHome)}/.switchboard`;
  const inData = (p: string) => p === data || p.startsWith(`${data}/`);
  const repos = [...new Set(rows.filter((r) => !inData(r.path) && !(r.meta && r.path.endsWith("/releases/current"))).map((r) => r.path))];
  // Two folders clash when they get the same place, or the same Claude session folder name there (my.app and my-app).
  const byName = new Map<string, string[]>();
  for (const p of repos) {
    const key = claudeProjectDirName(`${reposDir}/${basename(p)}`);
    byName.set(key, [...(byName.get(key) ?? []), p]);
  }
  for (const same of byName.values()) {
    if (same.length > 1) throw new Error(`workspaces would share one folder under ${reposDir} (${same.join(", ")}); nothing was changed`);
  }
  const pairs = repos
    .map((from) => ({ from, to: `${reposDir}/${basename(from)}` }))
    .filter((p) => p.from !== p.to)
    .sort((a, b) => b.from.length - a.from.length);
  if (trimSlash(oldHome) !== trimSlash(newHome)) pairs.push({ from: trimSlash(oldHome), to: trimSlash(newHome) });
  return pairs;
}

export interface MoveInResult {
  manifest: Manifest;
  relocated: Array<MovePair & { report: RelocateReport }>;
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
    // Planned against the staged database, before anything is placed: a name clash leaves the HOME as it was.
    const manifest = await importHistory(cfg, temp ? join(temp, "package") : file, {
      check: (dbPath, m) => {
        plan = planMoveIn(dbPath, m.home, newHome);
      },
    });
    // A package with no database has no workspaces: only the HOME moves.
    const pairs = plan ?? (manifest.home === newHome ? [] : [{ from: trimSlash(manifest.home), to: trimSlash(newHome) }]);
    const relocated: MoveInResult["relocated"] = [];
    for (const [i, pair] of pairs.entries()) {
      try {
        relocated.push({ ...pair, report: await relocate(cfg, pair.from, pair.to) });
      } catch (e) {
        // The HOME now has Tasks, so move-in cannot run again: name every rewrite still to run, in order.
        const rest = pairs.slice(i).map((p) => `  main.ts relocate --from ${shellQuote(p.from)} --to ${shellQuote(p.to)}`).join("\n");
        throw new Error(`the package was imported, but rewriting ${pair.from} → ${pair.to} failed: ${(e as Error).message}\nrun these in order once the cause is fixed:\n${rest}`);
      }
    }
    return { manifest, relocated };
  } finally {
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
}
