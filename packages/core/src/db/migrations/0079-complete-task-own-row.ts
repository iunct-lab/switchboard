import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * The Task model of the 実装 (`choices.completeTask`) moves to the 実装 row (`choices["kind:complete"]`) as its own value: a model is kept only
 * where the 実装 runs on claude, and a row made for it takes the common row's model and effort. The runner names are written here, not read
 * from the current rule, so a later change of that rule does not change what this migration did. A model with a 実装 that runs on another
 * runner is dropped (it was never used there, and the screen shows no value that is not used), and an empty model is removed.
 */
function move(saved: Obj): boolean {
  const choices = isObj(saved.choices) ? saved.choices : undefined;
  if (!choices || !isObj(choices.completeTask)) return false;
  const task = choices.completeTask;
  if (!("model" in task) && !("effort" in task)) return false;
  if ((str(task.model) ?? "") === "") {
    delete choices.completeTask;
    return true;
  }
  const common = isObj(choices.autoStart) ? choices.autoStart : undefined;
  const own = isObj(choices["kind:complete"]) ? choices["kind:complete"] : undefined;
  // the runner the 実装 runs on now: its own row's, else the common row's, else what the common row ships with (claude)
  const runner = str(own?.runner) ?? str(common?.runner) ?? "claude";
  if (runner !== "claude") {
    delete choices.completeTask;
    return true;
  }
  if (!own) choices["kind:complete"] = { runner: "claude", model: str(common?.model) ?? "", effort: str(common?.effort) ?? "" };
  return true;
}

function run(db: Database) {
  const row = db.query("SELECT json FROM settings WHERE key = 'settings'").get() as { json: string } | null;
  if (!row) return;
  try {
    const saved = JSON.parse(row.json) as unknown;
    if (isObj(saved) && move(saved)) db.query("UPDATE settings SET json = ? WHERE key = 'settings'").run(JSON.stringify(saved));
  } catch {
    // a malformed row is reported and replaced by the defaults when it is read (server/settings.ts settings()), as in 0077
  }
}

export const migration: Migration = { number: 79, name: "complete-task-own-row", run };
