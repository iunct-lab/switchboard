import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

type Obj = Record<string, unknown>;
type Choice = { runner?: string; model: string; effort: string };

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/**
 * Where each job kept its runner / model / effort, and what it held when the row had no value for a field (the defaults of the
 * schema when this was written; kept here so a later change of the shipped values does not change what this migration did).
 */
const SINGLES: Array<{ id: string; path: string[]; names: { runner: string; model: string; effort: string }; shipped: { runner: string; model: string; effort: string } }> = [
  { id: "manual", path: ["newDefaults"], names: { runner: "taskRunner", model: "taskModel", effort: "taskEffort" }, shipped: { runner: "claude", model: "", effort: "" } },
  { id: "autoStart", path: ["autoStart"], names: { runner: "runner", model: "model", effort: "effort" }, shipped: { runner: "claude", model: "", effort: "" } },
  { id: "judge", path: ["judge"], names: { runner: "runner", model: "model", effort: "effort" }, shipped: { runner: "codex", model: "gpt-6-luna", effort: "" } },
  { id: "judgeFallback", path: ["judgeAndChoice"], names: { runner: "judgeFallbackRunner", model: "judgeFallbackModel", effort: "judgeFallbackEffort" }, shipped: { runner: "claude", model: "claude-haiku-4-5", effort: "" } },
  { id: "routing", path: ["routing", "llm"], names: { runner: "runner", model: "model", effort: "effort" }, shipped: { runner: "claude", model: "", effort: "" } },
  { id: "titles", path: ["titles"], names: { runner: "runner", model: "model", effort: "effort" }, shipped: { runner: "codex", model: "gpt-6-luna", effort: "" } },
  { id: "overview", path: ["overview"], names: { runner: "runner", model: "model", effort: "effort" }, shipped: { runner: "claude", model: "claude-sonnet-5-5", effort: "" } },
];

/** A runner's rows: the id's head, the map of models and the map of efforts it kept them in. */
const PER_RUNNER = [
  { head: "default", model: "defaultModel", effort: "defaultEffort" },
  { head: "review", model: "reviewModel", effort: "reviewEffort" },
  { head: "subagent", model: "subagentModel", effort: "subagentEffort" },
] as const;

const KINDS = ["fix", "request", "to-pbi", "to-tasks", "complete", "check", "close", "direct", "new-repo", "upstream-sync", "adopt-repo", "baseline", "bundle"];

function move(saved: Obj): boolean {
  const choices: Record<string, Choice> = {};
  let moved = false;
  for (const { id, path, names, shipped } of SINGLES) {
    let group: unknown = saved;
    for (const key of path) group = isObj(group) ? group[key] : undefined;
    if (!isObj(group)) continue;
    const had = [names.runner, names.model, names.effort].some((k) => k in group);
    if (had) {
      choices[id] = { runner: str(group[names.runner]) ?? shipped.runner, model: str(group[names.model]) ?? shipped.model, effort: str(group[names.effort]) ?? shipped.effort };
      moved = true;
    }
    if (had) for (const k of Object.values(names)) delete group[k];
  }
  if (isObj(saved.autoStart)) {
    const auto = saved.autoStart;
    const taskModel = str(auto.completeTaskModel);
    if (taskModel) choices.completeTask = { model: taskModel, effort: "" };
    if ("completeTaskModel" in auto) {
      moved = true;
      delete auto.completeTaskModel;
    }
    const byKind = auto.byKind;
    if (isObj(byKind)) {
      for (const kind of KINDS) {
        const row = byKind[kind];
        if (!isObj(row)) continue;
        if (!["runner", "model", "effort"].some((k) => k in row)) continue;
        // a kind without a runner of its own follows the common one: its model and effort were not used
        const runner = str(row.runner);
        if (runner) choices[`kind:${kind}`] = { runner, model: str(row.model) ?? "", effort: str(row.effort) ?? "" };
        for (const k of ["runner", "model", "effort"]) delete row[k];
        if (Object.keys(row).length === 0) delete byKind[kind];
        moved = true;
      }
    }
  }
  for (const { head, model, effort } of PER_RUNNER) {
    const models = isObj(saved[model]) ? saved[model] : {};
    const efforts = isObj(saved[effort]) ? saved[effort] : {};
    for (const runner of new Set([...Object.keys(models), ...Object.keys(efforts)])) {
      const m = str(models[runner]) ?? "";
      const e = str(efforts[runner]) ?? "";
      if (m !== "" || e !== "") choices[`${head}:${runner}`] = { runner, model: m, effort: e };
    }
    if (model in saved || effort in saved) {
      moved = true;
      delete saved[model];
      delete saved[effort];
    }
  }
  // a row already in `choices` is the newer one: it wins over what an old field says
  if (moved) saved.choices = { ...choices, ...(isObj(saved.choices) ? saved.choices : {}) };
  return moved;
}

function run(db: Database) {
  const row = db.query("SELECT json FROM settings WHERE key = 'settings'").get() as { json: string } | null;
  if (!row) return;
  try {
    const saved = JSON.parse(row.json) as unknown;
    if (isObj(saved) && move(saved)) db.query("UPDATE settings SET json = ? WHERE key = 'settings'").run(JSON.stringify(saved));
  } catch {
    // a malformed row is reported and replaced by the defaults when it is read (server/settings.ts settings())
  }
}

export const migration: Migration = { number: 77, name: "settings-runner-choices", run };
