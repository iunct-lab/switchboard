/**
 * A small copy of the database for the screens: every table whole, except `events`, which keeps only the Tasks that
 * were updated in the last N days (`--events-days`, 7 by default; `all` keeps every event).
 *
 *   bun scripts/db-copy.ts <src> <dest> [--events-days <n|all>]
 *
 * The screens' fake daemon (`screens-audit.ts`, the `verify-live-ui` boot.ts) runs on this copy. The source is read only:
 * it is attached and read inside one transaction (one moment of it, WAL included). The copy is made by `CREATE` and
 * `INSERT … SELECT` through `bun:sqlite`, not by the `sqlite3` CLI, so there is no SQL dump to replay.
 */
import { Database } from "bun:sqlite";
import { existsSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";

const DAY_MS = 86_400_000;
const MIB = 1024 * 1024;

/** `n` (a whole number of days, 1 or more) or `all`; anything else throws. */
export function parseEventsDays(value: string): number | "all" {
  if (value === "all") return "all";
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error(`--events-days needs a whole number of days of 1 or more, or all: ${value}`);
  return n;
}

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const isVirtual = (sql: string) => /^CREATE VIRTUAL TABLE/i.test(sql);

interface SchemaRow { type: string; name: string; sql: string | null }

/**
 * Writes the copy of `src` to `dest` (which must not exist; a missing `src` writes nothing). `eventsDays` keeps the events
 * of the Tasks whose `updated_at` (ms) is within that many days before `now`; `"all"` keeps every event.
 */
export function copyDbForScreens(src: string, dest: string, opts: { eventsDays: number | "all"; now?: number }): void {
  if (resolve(src) === resolve(dest)) throw new Error(`the copy would be the database itself: ${dest}`);
  if (existsSync(dest)) throw new Error(`the copy's place is taken: ${dest}`);
  if (!existsSync(src)) return;
  const cutoff = opts.eventsDays === "all" ? null : (opts.now ?? Date.now()) - opts.eventsDays * DAY_MS;
  const db = new Database(dest, { create: true });
  try {
    // wait out a checkpoint of the live database instead of failing at once
    db.run("PRAGMA busy_timeout = 5000");
    db.run("ATTACH DATABASE ? AS live", [src]);
    // the source's auto_vacuum mode, set before the first table: the daemon VACUUMs a file not in INCREMENTAL mode when
    // it opens it, which would rewrite the whole copy into the WAL
    const { auto_vacuum } = db.query<{ auto_vacuum: number }, []>("PRAGMA live.auto_vacuum").get()!;
    db.run(`PRAGMA main.auto_vacuum = ${Number(auto_vacuum)}`);
    db.run("BEGIN");
    const objects = db.query<SchemaRow, []>("SELECT type, name, sql FROM live.sqlite_schema WHERE sql IS NOT NULL").all();
    const virtuals = objects.filter((o) => o.type === "table" && isVirtual(o.sql!));
    // a virtual table creates its own shadow tables (`<vtab>_data` …) when it is created, so they are not copied
    const shadow = (name: string) => virtuals.some((v) => name.startsWith(`${v.name}_`));
    const tables = objects.filter((o) => o.type === "table" && !isVirtual(o.sql!) && !o.name.startsWith("sqlite_") && !shadow(o.name));
    for (const t of tables) db.run(t.sql!);
    for (const v of virtuals) db.run(v.sql!);
    for (const t of [...tables, ...virtuals]) {
      const filter = t.name === "events" && cutoff !== null;
      db.query(`INSERT INTO main.${quote(t.name)} SELECT * FROM live.${quote(t.name)}${filter ? " WHERE task_id IN (SELECT id FROM live.tasks WHERE updated_at > ?)" : ""}`).run(...(filter ? [cutoff] : []));
    }
    // the AUTOINCREMENT counters as they are (inserting the rows only raises them to the largest id kept)
    if (objects.some((o) => o.name === "sqlite_sequence")) {
      db.run("DELETE FROM main.sqlite_sequence");
      db.run("INSERT INTO main.sqlite_sequence (name, seq) SELECT name, seq FROM live.sqlite_sequence");
    }
    // after the rows, so the rows are not written through the indexes and triggers
    for (const o of objects) if (o.type === "index" || o.type === "trigger" || o.type === "view") db.run(o.sql!);
    const { user_version } = db.query<{ user_version: number }, []>("PRAGMA live.user_version").get()!;
    db.run(`PRAGMA main.user_version = ${Number(user_version)}`);
    db.run("COMMIT");
    db.run("DETACH DATABASE live");
  } catch (e) {
    db.close();
    for (const f of [dest, `${dest}-journal`, `${dest}-wal`, `${dest}-shm`]) rmSync(f, { force: true });
    throw e;
  }
  db.close();
}

if (import.meta.main) {
  const [src, dest, ...rest] = process.argv.slice(2);
  if (!src || !dest) {
    console.error("usage: bun scripts/db-copy.ts <src> <dest> [--events-days <n|all>]");
    process.exit(2);
  }
  let eventsDays: number | "all" = 7;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] !== "--events-days" || rest[i + 1] === undefined) throw new Error(`unknown argument: ${rest[i]}`);
    eventsDays = parseEventsDays(rest[++i]!);
  }
  copyDbForScreens(src, dest, { eventsDays });
  if (!existsSync(dest)) {
    console.log(`${src} は無いので何も写さなかった`);
  } else {
    const a = statSync(src).size;
    const b = statSync(dest).size;
    console.log(`${src} ${Math.round(a / MIB)} MB → ${dest} ${Math.round(b / MIB)} MB (${(b / a).toFixed(2)})`);
  }
}
