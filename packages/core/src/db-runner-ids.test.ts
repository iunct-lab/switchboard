import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RunnerId } from "@switchboard/protocol";
import { Db, needsMigration } from "./db.ts";

/* A runner id of an earlier release that is neither built-in nor `custom:<name>` (here `legacy`): its records move to
 * `custom:legacy` once, when the database is opened. The step names no id: it moves whatever old id it finds. */

const TABLES = ["tasks", "schedules", "ledger", "quota", "quota_by_account", "quota_windows", "cli_updates", "jobs"];

/** The saved settings: the old id in every place that holds a runner id, and in places that hold a model id or a person's text. */
const SETTINGS = {
  shadowRunner: "legacy",
  autoStart: { runner: "claude", fallback: ["codex", "legacy"], completeTaskModel: "legacy", byKind: { complete: { shadow: "legacy", model: "legacy" }, check: { shadow: "off" }, fix: { shadow: "custom:other" } } },
  defaultModel: { legacy: "m1", claude: "m2" },
  autoResume: { legacy: true },
  hiddenModels: { legacy: ["x"], claude: ["legacy"] },
  prices: { legacy: { input: 1 } },
  titles: { runner: "legacy", model: "legacy" },
  routing: { llm: { runner: "legacy" } },
  quotaAndResume: { resumePrompt: "legacy" },
  judgeAndChoice: { judgeFallbackRunner: "legacy", judgeFallbackModel: "legacy" },
  newDefaults: { taskRunner: "legacy" },
  defaultPermissionMode: { legacy: "plan" }, subagentEffort: { legacy: "low" }, subagentModel: { legacy: "m" }, defaultEffort: { legacy: "low" }, reviewModel: { legacy: "m" }, reviewEffort: { legacy: "low" }, bedrock: { legacy: { region: "us-east-1" } }, models: { legacy: [] },
  note: "legacy!",
};
/** What the saved settings become: the runner ids renamed (0069), then every runner / model / effort moved into `choices` (0077). */
const SETTINGS_AFTER = {
  shadowRunner: "custom:legacy",
  autoStart: { fallback: ["codex", "custom:legacy"], byKind: { complete: { shadow: "custom:legacy" }, check: { shadow: "off" }, fix: { shadow: "custom:other" } } },
  autoResume: { "custom:legacy": true },
  hiddenModels: { claude: ["legacy"], "custom:legacy": ["x"] },
  prices: { legacy: { input: 1 } },
  titles: {},
  routing: { llm: {} },
  quotaAndResume: { resumePrompt: "legacy" },
  judgeAndChoice: {},
  newDefaults: {},
  defaultPermissionMode: { "custom:legacy": "plan" }, bedrock: { "custom:legacy": { region: "us-east-1" } }, models: { "custom:legacy": [] },
  note: "legacy!",
  choices: {
    autoStart: { runner: "claude", model: "", effort: "" },
    completeTask: { model: "legacy", effort: "" },
    "kind:complete": { runner: "claude", model: "", effort: "" }, // 0079: the 実装 row the Task model goes to, from the common row (claude)
    "default:claude": { runner: "claude", model: "m2", effort: "" },
    "default:custom:legacy": { runner: "custom:legacy", model: "m1", effort: "low" },
    "review:custom:legacy": { runner: "custom:legacy", model: "m", effort: "low" },
    "subagent:custom:legacy": { runner: "custom:legacy", model: "m", effort: "low" },
    titles: { runner: "custom:legacy", model: "legacy", effort: "" },
    routing: { runner: "custom:legacy", model: "", effort: "" },
    judgeFallback: { runner: "custom:legacy", model: "legacy", effort: "" },
    manual: { runner: "custom:legacy", model: "", effort: "" },
  },
};

function seed(path: string) {
  const raw = new Database(path);
  const task = raw.query("INSERT INTO tasks (id, title, runner, cwd, scope, status, routing, status_at, created_at, updated_at) VALUES (?, ?, ?, '/w', '[]', 'finished', ?, 1, 1, 1)");
  task.run("t-legacy", "legacy", "legacy", JSON.stringify({ suggested: "legacy", ruleId: "r", reason: "legacy", overridden: false, llm: { runner: "legacy", reason: "x" } }));
  task.run("t-claude", "claude task", "claude", JSON.stringify({ suggested: "claude", ruleId: "r", reason: "legacy", overridden: false, llm: { runner: "codex", reason: "legacy" } }));
  task.run("t-routed", "routed", "claude", JSON.stringify({ suggested: "legacy", ruleId: "r", reason: "r", overridden: true, llm: null }));
  task.run("t-plain", "no routing", "codex", null);
  const sched = raw.query("INSERT INTO schedules (id, title, cron, workspace_id, runner, prompt, created_at) VALUES (?, ?, '@daily', 'w', ?, 'legacy', 1)");
  sched.run("s-legacy", "s", "legacy");
  sched.run("s-claude", "s", "claude");
  const ledger = raw.query("INSERT INTO ledger (task_id, runner, model, input_tokens, output_tokens, cache_read, cache_write, cost_usd, source, ts) VALUES (?, ?, 'legacy', 1, 1, 0, 0, 0.5, 'legacy', 1)");
  ledger.run("t-legacy", "legacy");
  ledger.run("t-claude", "claude");
  for (const r of ["legacy", "claude"]) {
    raw.query("INSERT INTO quota (runner, window, utilization, resets_at, ts) VALUES (?, 'five_hour', 0.1, 2, 1)").run(r);
    raw.query("INSERT INTO quota_by_account (runner, account, window, utilization, resets_at, ts) VALUES (?, 'a', 'five_hour', 0.1, 2, 1)").run(r);
    raw.query("INSERT INTO quota_windows (runner, window, resets_at, peak, first_ts, last_ts) VALUES (?, 'five_hour', 2, 0.5, 1, 1)").run(r);
    raw.query("INSERT INTO cli_updates (runner, at, to_version, outcome, reason, by) VALUES (?, 1, '1', 'ok', 'legacy', 'legacy')").run(r);
    raw.query("INSERT INTO jobs (kind, task_id, pr, runner, cwd, status, started_at) VALUES ('review', 't', 1, ?, '/w', 'done', 1)").run(r);
  }
  raw.query("INSERT INTO jobs (kind, task_id, pr, runner, cwd, status, started_at) VALUES ('local-ci', 't', 1, NULL, '/w', 'done', 1)").run();
  const log = raw.query("INSERT INTO routing_log (task_id, cwd, suggested, rule_id, reason, chosen, ts) VALUES (?, '/w', ?, 'r', 'legacy', ?, 1)");
  log.run("t-legacy", "legacy", "legacy");
  log.run("t-routed", "legacy", "claude");
  log.run("t-claude", "claude", "legacy");
  log.run("t-plain", "claude", "codex");
  const ev = raw.query("INSERT INTO events (task_id, seq, ts, json) VALUES (?, ?, 1, ?)");
  ev.run("t-legacy", 1, JSON.stringify({ t: "session.start", runner: "legacy", runnerSessionId: "legacy" }));
  ev.run("t-claude", 1, JSON.stringify({ t: "session.start", runner: "claude", runnerSessionId: "legacy" }));
  ev.run("t-legacy", 2, JSON.stringify({ t: "message.delta", role: "assistant", text: "runner legacy" }));
  const set = raw.query("INSERT INTO settings (key, json) VALUES (?, ?)");
  set.run("quota.byAccountMoved", "true"); // a database that has long moved its quota rows
  set.run("runner.account.legacy", JSON.stringify("acct-legacy"));
  set.run("runner.account.claude", JSON.stringify("acct-claude"));
  set.run("settings", JSON.stringify(SETTINGS));
  // rows that hold no runner id: whatever reads `legacy` in them is a person's text or an id of something else
  set.run("presets", JSON.stringify([{ name: "legacy", prompt: "legacy" }]));
  set.run("schedules.provisioned", JSON.stringify(["legacy"]));
  // an ADK server the person named legacy is data, not a runner id: it stays as saved
  set.run("customRunners", JSON.stringify([{ port: "adk", name: "legacy", label: "legacy", url: "http://127.0.0.1:1", app: "legacy" }]));
  raw.exec("PRAGMA user_version = 9"); // the database of the release before this step
  raw.close();
}

/** Every row of every table, as text. */
function dump(path: string): Record<string, string[]> {
  const raw = new Database(path, { readonly: true });
  const out: Record<string, string[]> = {};
  for (const { name } of raw.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>) {
    out[name] = (raw.query(`SELECT * FROM "${name}"`).all() as object[]).map((r) => JSON.stringify(r)).sort();
  }
  raw.close();
  return out;
}

const count = (path: string, sql: string, ...args: string[]) => {
  const raw = new Database(path, { readonly: true });
  try { return (raw.query(sql).get(...args) as { n: number }).n; } finally { raw.close(); }
};

const setting2 = (path: string) => {
  const raw = new Database(path, { readonly: true });
  try { return JSON.parse((raw.query("SELECT json FROM settings WHERE key = 'settings'").get() as { json: string }).json); } finally { raw.close(); }
};

describe("runner id legacy → custom:legacy", () => {
  test("the old id is no runner id any more, so no version holds records the id type refuses", () => {
    expect(RunnerId.safeParse("legacy").success).toBe(false);
    expect(RunnerId.safeParse("custom:legacy").success).toBe(true);
  });

  test("every legacy becomes custom:legacy, once, and nothing else changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-legacy-rename-"));
    try {
      const path = join(dir, "switchboard.db");
      new Db(path).close();
      seed(path);
      const before = dump(path);

      new Db(path).close();
      const after = dump(path);

      for (const t of TABLES) {
        expect(count(path, `SELECT COUNT(*) AS n FROM ${t} WHERE runner = 'legacy'`)).toBe(0);
        expect(count(path, `SELECT COUNT(*) AS n FROM ${t} WHERE runner = 'custom:legacy'`)).toBe(1);
        // the other rows are as they were, whole
        expect(after[t]!.filter((r) => !r.includes("custom:legacy"))).toEqual(before[t]!.filter((r) => !/"runner":"legacy"|suggested\\":\\"legacy/.test(r)));
      }
      expect(count(path, "SELECT COUNT(*) AS n FROM routing_log WHERE suggested = 'legacy' OR chosen = 'legacy'")).toBe(0);
      expect(count(path, "SELECT COUNT(*) AS n FROM routing_log WHERE suggested = 'custom:legacy'")).toBe(2);
      expect(count(path, "SELECT COUNT(*) AS n FROM routing_log WHERE chosen = 'custom:legacy'")).toBe(2);
      expect(count(path, "SELECT COUNT(*) AS n FROM tasks WHERE json_extract(routing, '$.suggested') = 'legacy' OR json_extract(routing, '$.llm.runner') = 'legacy'")).toBe(0);
      expect(count(path, "SELECT COUNT(*) AS n FROM tasks WHERE json_extract(routing, '$.suggested') = 'custom:legacy'")).toBe(2);
      expect(count(path, "SELECT COUNT(*) AS n FROM events WHERE json_extract(json, '$.runner') = 'legacy'")).toBe(0);
      expect(count(path, "SELECT COUNT(*) AS n FROM events WHERE json_extract(json, '$.runner') = 'custom:legacy'")).toBe(1);

      const raw = new Database(path, { readonly: true });
      const setting = (key: string) => JSON.parse((raw.query("SELECT json FROM settings WHERE key = ?").get(key) as { json: string } | null)?.json ?? "null");
      expect(setting("runner.account.custom:legacy")).toBe("acct-legacy");
      expect(setting("runner.account.legacy")).toBe("acct-legacy"); // a settings row is never removed: an older release reads it by name
      expect(setting("runner.account.claude")).toBe("acct-claude");
      expect(setting("settings")).toEqual(SETTINGS_AFTER);
      expect(setting("presets")).toEqual([{ name: "legacy", prompt: "legacy" }]);
      expect(setting("schedules.provisioned")).toEqual(["legacy"]);
      // the saved ADK server is not a runner id
      expect(setting("customRunners")).toEqual([{ port: "adk", name: "legacy", label: "legacy", url: "http://127.0.0.1:1", app: "legacy" }]);
      raw.close();

      // a second open changes nothing, and neither does a value saved after the step that reads like the old id
      new Db(path).close();
      expect(dump(path)).toEqual(after);
      const late = new Db(path);
      late.setSetting("settings", { ...SETTINGS_AFTER, choices: { ...SETTINGS_AFTER.choices, titles: { runner: "claude", model: "legacy", effort: "" } }, autoResume: { legacy: true } });
      late.close();
      new Db(path).close();
      expect(setting2(path)).toEqual({ ...SETTINGS_AFTER, choices: { ...SETTINGS_AFTER.choices, titles: { runner: "claude", model: "legacy", effort: "" } }, autoResume: { legacy: true } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a database of the release before asks for the snapshot before the step, and a moved one does not", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-legacy-rename-"));
    try {
      const path = join(dir, "switchboard.db");
      new Db(path).close();
      seed(path);
      expect(needsMigration(path)).toBe(true);
      new Db(path).close();
      expect(needsMigration(path)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("where a quota key is already taken under the new id, the old runner's row is the one kept", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-legacy-rename-"));
    try {
      const path = join(dir, "switchboard.db");
      new Db(path).close();
      seed(path);
      const raw = new Database(path);
      raw.query("INSERT INTO quota_windows (runner, window, resets_at, peak, first_ts, last_ts) VALUES ('custom:legacy', 'five_hour', 2, 0.1, 1, 1)").run();
      raw.close();
      new Db(path).close();
      const read = new Database(path, { readonly: true });
      expect(read.query("SELECT runner, peak FROM quota_windows WHERE runner LIKE '%legacy'").all()).toEqual([{ runner: "custom:legacy", peak: 0.5 }]);
      read.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
