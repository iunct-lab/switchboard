import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

const VERSION = 10;

/** Tables whose `runner` column is the runner id. */
const RUNNER_TABLES = ["tasks", "schedules", "ledger", "quota", "quota_by_account", "quota_windows", "cli_updates", "jobs"];

/**
 * A runner id of an earlier release that is no id now: not one of the built-in ones, and not `custom:<name>`, but a name
 * a connection added in Settings can carry. SQL for a column or an expression, and the same test for a value read from JSON.
 */
const oldSql = (col: string) => `${col} IS NOT NULL AND ${col} NOT IN ('claude', 'codex') AND ${col} GLOB '[a-z0-9]*' AND ${col} NOT GLOB '*[^a-z0-9-]*' AND length(${col}) <= 32`;
const isOld = (v: unknown): v is string => typeof v === "string" && v !== "claude" && v !== "codex" && /^[a-z0-9][a-z0-9-]{0,31}$/.test(v);

/** In the `settings` row, the fields whose value is a runner id (wherever they sit: `routing.llm.runner`, `autoStart.byKind.<kind>.shadow`, …). */
const RUNNER_VALUED = new Set(["runner", "shadow", "shadowRunner", "judgeFallbackRunner", "taskRunner"]);
/** The fields whose value is a list of runner ids. */
const RUNNER_LISTS = new Set(["fallback"]);
/** The top-level tables of the `settings` row keyed by runner id. `prices` is keyed by model and is not one. */
const RUNNER_KEYED = new Set(["defaultPermissionMode", "subagentEffort", "subagentModel", "defaultModel", "defaultEffort", "autoResume", "reviewModel", "reviewEffort", "bedrock", "models", "hiddenModels"]);

/**
 * The `settings` row with every old id moved in the places that hold a runner id and nowhere else: a model id, a prompt,
 * a price's model or a hidden model is a person's value and stays whatever it reads. The second is whether anything changed.
 */
function moved(value: unknown, top = true): [unknown, boolean] {
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((v) => { const [r, c] = moved(v, false); changed ||= c; return r; });
    return [out, changed];
  }
  if (!value || typeof value !== "object") return [value, false];
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    // `shadow: "off"` is the kind's "no parallel run", not a runner
    if (RUNNER_VALUED.has(k) && isOld(v) && !(k === "shadow" && v === "off")) { out[k] = `custom:${v}`; changed = true; }
    else if (RUNNER_LISTS.has(k) && Array.isArray(v) && v.some(isOld)) { out[k] = v.map((x) => (isOld(x) ? `custom:${x}` : x)); changed = true; }
    else if (top && RUNNER_KEYED.has(k) && v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).some(isOld)) {
      // an entry already under the new id wins over the old one
      const table: Record<string, unknown> = {};
      for (const [id, entry] of Object.entries(v)) if (!isOld(id)) table[id] = entry;
      for (const [id, entry] of Object.entries(v)) if (isOld(id) && !(`custom:${id}` in table)) table[`custom:${id}`] = entry;
      out[k] = table;
      changed = true;
    } else { const [r, c] = moved(v, false); out[k] = r; changed ||= c; }
  }
  return [out, changed];
}

function run(db: Database) {
  // The runner ids are `claude`, `codex` and `custom:<name>`: no agent server has an id of its own any more, each is a
  // connection added in Settings. A record that names an id of an earlier release that is neither moves to the
  // connection of the same name, `custom:<id>`, once, and only in the places that hold a runner id. Once, by the file's
  // version: the daemon then takes its snapshot before this runs (`needsMigration` reads the version), and a value saved
  // later is never rewritten. One transaction
  if ((db.query("PRAGMA user_version").get() as { user_version: number }).user_version >= VERSION) return;
  db.transaction(() => {
    const tables = new Set((db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name));
    for (const t of RUNNER_TABLES) {
      if (!tables.has(t)) continue;
      // Until this version a saved connection of such a name was never started (main.ts left it out), so nothing recorded
      // under the new id is a runner's own record: where a key of the quota tables is taken, the old runner's row is the one kept
      db.exec(`UPDATE OR REPLACE ${t} SET runner = 'custom:' || runner WHERE ${oldSql("runner")}`);
    }
    for (const col of ["suggested", "chosen"]) db.exec(`UPDATE routing_log SET ${col} = 'custom:' || ${col} WHERE ${oldSql(col)}`);
    // the routing record kept on a Task (the rule table's pick and the LLM's), and the event a session starts with
    for (const [table, column, path, where] of [["tasks", "routing", "$.suggested", "1"], ["tasks", "routing", "$.llm.runner", "1"], ["events", "json", "$.runner", `substr(json, 1, 20) = '{"t":"session.start"'`]] as const) {
      const at = `json_extract(${column}, '${path}')`;
      db.exec(`UPDATE ${table} SET ${column} = json_set(${column}, '${path}', 'custom:' || ${at}) WHERE ${where} AND json_valid(${column}) AND json_type(${column}, '${path}') = 'text' AND ${oldSql(at)}`);
    }
    // the account last named for the runner: copied under the new id. The old row stays where it is (a setting is data an
    // older release reads too); nothing reads it any more
    const id = "substr(key, length('runner.account.') + 1)";
    db.exec(`INSERT OR IGNORE INTO settings (key, json) SELECT 'runner.account.custom:' || ${id}, json FROM settings WHERE key LIKE 'runner.account.%' AND ${oldSql(id)}`);
    const row = db.query("SELECT json FROM settings WHERE key = 'settings'").get() as { json: string } | null;
    let parsed: unknown = null;
    try { parsed = row ? JSON.parse(row.json) : null; } catch { /* not JSON: left as it is */ }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const [next, changed] = moved(parsed);
      if (changed) db.query("UPDATE settings SET json = ? WHERE key = 'settings'").run(JSON.stringify(next));
    }
    db.exec(`PRAGMA user_version = ${VERSION}`);
  })();
}

export const migration: Migration = { number: 69, name: "runner-ids-custom", version: VERSION, run };
