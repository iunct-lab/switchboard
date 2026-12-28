import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { Settings } from "@switchboard/protocol";
import { Db } from "../db.ts";

/** A settings row as saved, after the database is opened again (the migration runs when it is opened). */
function migrated(saved: object) {
  const dir = mkdtempSync(join(tmpdir(), "switchboard-test-one-usage-limit-"));
  try {
    const path = join(dir, "switchboard.db");
    const first = new Db(path);
    first.setSetting("settings", saved);
    first.close();
    new Db(path).close();
    const raw = new Database(path, { readonly: true });
    const json = (raw.query("SELECT json FROM settings WHERE key = 'settings'").get() as { json: string }).json;
    raw.close();
    return { json, row: JSON.parse(json) as { autoStart?: Record<string, unknown>; quotaAndResume?: Record<string, unknown> } };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("migration: one usage limit from the two saved ones", () => {
  test.each([
    [0.9, 0.99, 0.99],
    [0.99, 0.9, 0.99],
    [1, 1, 1],
    [0.95, undefined, 0.95],
    [0.7, undefined, 0.8],
    [undefined, 0.99, 0.99],
    [undefined, 0.5, 0.9],
  ])("fallbackAt %p and backlogQuotaLimit %p become %p, and the old keys are gone", (fallbackAt, backlogQuotaLimit, want) => {
    const { row } = migrated({
      autoStart: { fallback: ["codex"], ...(fallbackAt === undefined ? {} : { fallbackAt }) },
      quotaAndResume: { maxLimitStops: 3, ...(backlogQuotaLimit === undefined ? {} : { backlogQuotaLimit }) },
    });
    expect(row).toEqual({ autoStart: { fallback: ["codex"], usageLimit: want }, quotaAndResume: { maxLimitStops: 3 } });
    expect(Settings.parse(row).autoStart.usageLimit).toBe(want);
  });

  test("a row that had only the backlog's limit and no autoStart group gets one", () => {
    expect(migrated({ quotaAndResume: { backlogQuotaLimit: 0.99 } }).row).toMatchObject({ autoStart: { usageLimit: 0.99 }, quotaAndResume: {} });
  });

  test("neither saved: the row is not changed", () => {
    const saved = { autoStart: { fallback: [] }, quotaAndResume: { maxLimitStops: 3 } };
    expect(migrated(saved).json).toBe(JSON.stringify(saved));
  });
});
