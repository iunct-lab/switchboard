import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Settings, type RunnerId } from "@switchboard/protocol";
import { Db } from "./db.ts";
import { readBuiltinModel } from "./model-id.ts";
import { completeTaskModelFor } from "./server/start.ts";

type Choices = Record<string, { runner?: string; model: string; effort: string }>;

/** A settings row saved with the given choices, opened again (the migration runs when the database is opened). */
function migrated(choices: Choices) {
  const dir = mkdtempSync(join(tmpdir(), "switchboard-test-complete-task-own-row-"));
  const path = join(dir, "switchboard.db");
  const first = new Db(path);
  first.setSetting("settings", { choices });
  first.close();
  new Db(path).close();
  const raw = new Database(path, { readonly: true });
  const row = JSON.parse((raw.query("SELECT json FROM settings WHERE key = 'settings'").get() as { json: string }).json) as { choices: Choices };
  raw.close();
  return { path, before: Settings.parse({ choices }), stored: Settings.parse({ choices: row.choices }), choices: row.choices, done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The 実装 Task's model use (completeTaskModelFor) of a settings value: the alias the prompt names, or undefined when none is used. */
const aliasUsed = (s: Settings) => {
  const runner = (s.choices["kind:complete"]?.runner ?? s.choices.autoStart?.runner ?? "claude") as RunnerId;
  const use = completeTaskModelFor(
    { settings: () => s, decidedRunner: () => "claude", autoRunner: () => ({ runner }), readModel: (r: RunnerId, id: string) => readBuiltinModel(r, id) } as unknown as Parameters<typeof completeTaskModelFor>[0],
  );
  return use && "alias" in use ? use.alias : undefined;
};

const SONNET = { model: "claude-sonnet-5-5", effort: "" };
const common = (runner: string) => ({ runner, model: "claude-haiku-4-5", effort: "low" });

describe("migration: the Task model of the 実装 becomes the 実装 row's own value", () => {
  test("(a) the 実装 row on claude keeps its own model and the Task model: nothing changes", () => {
    const own = { runner: "claude", model: "claude-opus-5-5", effort: "high" };
    const m = migrated({ autoStart: common("codex"), "kind:complete": own, completeTask: SONNET });
    try {
      expect(m.choices).toEqual({ autoStart: common("codex"), "kind:complete": own, completeTask: SONNET });
      expect(aliasUsed(m.stored)).toBe(aliasUsed(m.before));
      expect(aliasUsed(m.stored)).toBe("sonnet");
    } finally {
      m.done();
    }
  });

  test("(b) no 実装 row and the common row on claude: the 実装 row is made from the common row's model and effort, the Task model stays", () => {
    const m = migrated({ autoStart: common("claude"), completeTask: SONNET });
    try {
      expect(m.choices["kind:complete"]).toEqual({ runner: "claude", model: "claude-haiku-4-5", effort: "low" });
      expect(m.choices.completeTask).toEqual(SONNET);
      expect(aliasUsed(m.stored)).toBe(aliasUsed(m.before));
      expect(aliasUsed(m.stored)).toBe("sonnet");
    } finally {
      m.done();
    }
  });

  test("(b) with no common row at all, the shipped common row (claude, no model) makes the 実装 row", () => {
    const m = migrated({ completeTask: SONNET });
    try {
      expect(m.choices["kind:complete"]).toEqual({ runner: "claude", model: "", effort: "" });
      expect(aliasUsed(m.stored)).toBe(aliasUsed(m.before));
    } finally {
      m.done();
    }
  });

  test("(c) the 実装 row on codex: the Task model is dropped, the 実装 row is left as it is", () => {
    const own = { runner: "codex", model: "gpt-6-luna", effort: "" };
    const m = migrated({ autoStart: common("claude"), "kind:complete": own, completeTask: SONNET });
    try {
      expect(m.choices).toEqual({ autoStart: common("claude"), "kind:complete": own });
      expect(aliasUsed(m.before)).toBeUndefined();
      expect(aliasUsed(m.stored)).toBeUndefined();
    } finally {
      m.done();
    }
  });

  test("(c) no 実装 row and the common row on codex: the Task model is dropped", () => {
    const m = migrated({ autoStart: common("codex"), completeTask: SONNET });
    try {
      expect(m.choices).toEqual({ autoStart: common("codex") });
      expect(aliasUsed(m.stored)).toBeUndefined();
    } finally {
      m.done();
    }
  });

  test("an empty Task model is removed, and the 実装 row is not touched", () => {
    const m = migrated({ autoStart: common("claude"), completeTask: { model: "", effort: "" } });
    try {
      expect(m.choices).toEqual({ autoStart: common("claude") });
    } finally {
      m.done();
    }
  });

  test("a second open changes nothing", () => {
    const m = migrated({ autoStart: common("codex"), completeTask: SONNET });
    try {
      new Db(m.path).close();
      const raw = new Database(m.path, { readonly: true });
      const again = (raw.query("SELECT json FROM settings WHERE key = 'settings'").get() as { json: string }).json;
      raw.close();
      expect(JSON.parse(again).choices).toEqual({ autoStart: common("codex") });
    } finally {
      m.done();
    }
  });
});
