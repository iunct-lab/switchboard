import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { choiceFor, Settings, type ChoiceId, type RunnerChoice } from "@switchboard/protocol";
import { Db } from "./db.ts";

/**
 * A settings row as it was saved before every job's runner / model / effort moved into `choices`, with every old field set to a value
 * that is not the default, so a field that is not moved reads as its default and fails. The kinds are all 13: every third one (index 2, 5, ...) follows the common
 * row (no runner of their own: their model and effort were never used), the others have their own, claude or codex by turns.
 */
// the kinds there were when the migration was written (a kind added later never had a row in the old shape)
const OLD_KINDS = ["fix", "request", "to-pbi", "to-tasks", "complete", "check", "close", "direct", "new-repo", "upstream-sync", "adopt-repo", "baseline", "bundle"];
const KINDS = Object.fromEntries(
  OLD_KINDS.map((kind, i) => [kind, i % 3 === 2 ? { model: `ignored-${kind}`, effort: "ignored", permissionMode: "plan", budgetUsd: 1 + i } : { runner: i % 2 ? "codex" : "claude", model: `m-${kind}`, effort: i % 2 ? "low" : "high", ...(i === 0 ? { permissionMode: "plan", budgetUsd: 4, shadow: "codex" } : {}) }]),
);
const OLD = {
  shadowRunner: "claude",
  developSelf: false,
  newDefaults: { taskRunner: "codex", taskModel: "gpt-6-x", taskEffort: "high", scheduleCron: "0 5 * * *" },
  autoStart: { runner: "codex", model: "gpt-6-m", effort: "low", completeTaskModel: "claude-sonnet-5-5", fallback: ["claude"], fallbackAt: 0.7, byKind: KINDS },
  judge: { enabled: false, runner: "claude", model: "j-model", effort: "high", recapChars: 5000, laterChars: 3000, laterEachChars: 500, pbiChars: 700, requestChars: 700, skillChars: 10_000 },
  judgeAndChoice: { judgeFallbackRunner: "codex", judgeFallbackModel: "jf-model", judgeFallbackEffort: "low", judgeTimeoutMs: 30_000, workspaceChoiceTimeoutMs: 45_000 },
  routing: { llm: { enabled: true, runner: "codex", model: "r-model", effort: "medium", timeoutMs: 9000 } },
  titles: { auto: false, runner: "claude", model: "t-model", effort: "low" },
  overview: { runner: "codex", model: "o-model", effort: "high", everyToolCalls: 10, inputChars: 5000, timeoutMs: 60_000 },
  defaultModel: { claude: "d-c", codex: "d-x" },
  defaultEffort: { claude: "high", codex: "low" },
  reviewModel: { claude: "rv-c", codex: "rv-x" },
  reviewEffort: { codex: "medium" },
  subagentModel: { claude: "sa-c" },
  subagentEffort: { claude: "low" },
  bedrock: { claude: { region: "us-east-1" } },
  autoResume: { claude: true },
  defaultPermissionMode: { claude: "plan" },
  reviewRunner: "same",
  recheckRunner: "other",
};

/** What each job read before (the runner / model / effort of the old fields, as the screen's rows and the daemon read them), written out by hand. */
const BEFORE: Record<string, RunnerChoice> = {
  manual: { runner: "codex", model: "gpt-6-x", effort: "high" },
  autoStart: { runner: "codex", model: "gpt-6-m", effort: "low" },
  judge: { runner: "claude", model: "j-model", effort: "high" },
  judgeFallback: { runner: "codex", model: "jf-model", effort: "low" },
  routing: { runner: "codex", model: "r-model", effort: "medium" },
  titles: { runner: "claude", model: "t-model", effort: "low" },
  overview: { runner: "codex", model: "o-model", effort: "high" },
  completeTask: { model: "claude-sonnet-5-5", effort: "" },
  "default:claude": { runner: "claude", model: "d-c", effort: "high" },
  "default:codex": { runner: "codex", model: "d-x", effort: "low" },
  "review:claude": { runner: "claude", model: "rv-c", effort: "" },
  "review:codex": { runner: "codex", model: "rv-x", effort: "medium" },
  "subagent:claude": { runner: "claude", model: "sa-c", effort: "low" },
  "subagent:codex": { runner: "codex", model: "", effort: "" },
  ...Object.fromEntries(
    Object.entries(KINDS).map(([kind, row]) => [`kind:${kind}`, "runner" in row ? { runner: row.runner, model: row.model, effort: row.effort } : { model: "", effort: "" }]),
  ),
};

const readRow = (path: string) => {
  const raw = new Database(path, { readonly: true });
  try {
    return JSON.parse((raw.query("SELECT json FROM settings WHERE key = 'settings'").get() as { json: string }).json) as Record<string, any>;
  } finally {
    raw.close();
  }
};

/** Saves `row` as the settings row of a database and opens it again: the step runs when the database is opened. */
function migrated(row: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "switchboard-test-settings-choices-"));
  const path = join(dir, "switchboard.db");
  const first = new Db(path);
  first.setSetting("settings", row);
  first.close();
  new Db(path).close();
  return { path, stored: readRow(path), done: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("migration: the runner / model / effort of every job moves into settings.choices", () => {
  test("every job reads the same runner, model and effort after as before, kind by kind and runner by runner", () => {
    const m = migrated(OLD);
    try {
      const s = Settings.parse(m.stored);
      const wrong = Object.entries(BEFORE).filter(([id, want]) => JSON.stringify(choiceFor(s, id as ChoiceId)) !== JSON.stringify(want)).map(([id]) => id);
      expect(wrong).toEqual([]);
      expect(Object.keys(BEFORE).filter((id) => id.startsWith("kind:"))).toHaveLength(OLD_KINDS.length);
    } finally {
      m.done();
    }
  });

  test("what is not a choice is left as it was: permission modes, budgets, 並走, the fallback order, timeouts, switches and the runners' own values", () => {
    const m = migrated(OLD);
    try {
      const s = Settings.parse(m.stored);
      expect(s.autoStart.byKind.fix).toEqual({ permissionMode: "plan", budgetUsd: 4, shadow: "codex" });
      expect(s.autoStart.byKind.request).toBeUndefined(); // a kind whose row held only a choice has no row left
      expect(s.autoStart.byKind["to-pbi"]).toEqual({ permissionMode: "plan", budgetUsd: 3 }); // a kind with no runner of its own: its unused model and effort are dropped
      // a usage limit saved in an old field is at least what the other one shipped with (0.8)
      expect(s.autoStart).toMatchObject({ fallback: ["claude"], usageLimit: 0.8 });
      expect(s.judge).toMatchObject({ enabled: false, recapChars: 5000, skillChars: 10_000 });
      expect(s.judgeAndChoice).toEqual({ judgeTimeoutMs: 30_000, workspaceChoiceTimeoutMs: 45_000 });
      expect(s.routing.llm).toEqual({ enabled: true, timeoutMs: 9000 });
      expect(s.titles).toEqual({ auto: false });
      expect(s.overview).toEqual({ everyToolCalls: 10, inputChars: 5000, timeoutMs: 60_000 });
      expect(s.newDefaults).toEqual({ scheduleCron: "0 5 * * *" });
      expect({ shadowRunner: s.shadowRunner, developSelf: s.developSelf, bedrock: s.bedrock, autoResume: s.autoResume, defaultPermissionMode: s.defaultPermissionMode, reviewRunner: s.reviewRunner, recheckRunner: s.recheckRunner }).toEqual({ shadowRunner: "claude", developSelf: false, bedrock: { claude: { region: "us-east-1" } }, autoResume: { claude: true }, defaultPermissionMode: { claude: "plan" }, reviewRunner: "same", recheckRunner: "other" });
    } finally {
      m.done();
    }
  });

  test("no old field is left in the stored row, and a second open changes nothing", () => {
    const m = migrated(OLD);
    try {
      const old = ["defaultModel", "defaultEffort", "reviewModel", "reviewEffort", "subagentModel", "subagentEffort"];
      expect(old.filter((k) => k in m.stored)).toEqual([]);
      expect(Object.keys(m.stored.judge).filter((k) => ["runner", "model", "effort"].includes(k))).toEqual([]);
      expect(JSON.stringify(m.stored)).not.toMatch(/judgeFallback(Runner|Model|Effort)|taskRunner|taskModel|taskEffort|completeTaskModel/);
      for (const row of Object.values(m.stored.autoStart.byKind as Record<string, object>)) expect(Object.keys(row).filter((k) => ["runner", "model", "effort"].includes(k))).toEqual([]);
      new Db(m.path).close();
      expect(readRow(m.path)).toEqual(m.stored);
    } finally {
      m.done();
    }
  });

  test("a job whose old fields were absent holds what a new instance ships with, and a row already in `choices` is not overwritten", () => {
    const m = migrated({ judge: { enabled: true, runner: "claude" }, choices: { judge: { runner: "codex", model: "kept", effort: "" } } });
    try {
      const s = Settings.parse(m.stored);
      // the row in `choices` is the newer one
      expect(choiceFor(s, "judge")).toEqual({ runner: "codex", model: "kept", effort: "" });
      expect(choiceFor(s, "titles")).toEqual(choiceFor(Settings.parse({}), "titles"));
    } finally {
      m.done();
    }
    const partial = migrated({ judge: { enabled: true, runner: "claude" } });
    try {
      // a field the old row did not have is the default of the old schema, not empty: the model of the judge was gpt-6-luna
      expect(choiceFor(Settings.parse(partial.stored), "judge")).toEqual({ runner: "claude", model: "gpt-6-luna", effort: "" });
    } finally {
      partial.done();
    }
  });

  test("a row that cannot be read is left as it is, and a database with no settings row has none after", () => {
    const dir = mkdtempSync(join(tmpdir(), "switchboard-test-settings-choices-bad-"));
    try {
      const path = join(dir, "switchboard.db");
      const first = new Db(path);
      first.close();
      new Db(path).close();
      expect(new Database(path, { readonly: true }).query("SELECT COUNT(*) AS n FROM settings WHERE key = 'settings'").get()).toEqual({ n: 0 });
      const raw = new Database(path);
      raw.query("INSERT INTO settings (key, json) VALUES ('settings', ?)").run("{ not json");
      raw.close();
      new Db(path).close();
      const after = new Database(path, { readonly: true });
      expect(after.query("SELECT json FROM settings WHERE key = 'settings'").get()).toEqual({ json: "{ not json" });
      after.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
