import type { Database } from "bun:sqlite";
import type { Migration } from "../migration.ts";

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);

/**
 * The two usage limits (`autoStart.fallbackAt` and `quotaAndResume.backlogQuotaLimit`) become `autoStart.usageLimit`: the
 * larger of the two, so nothing stops at a lower usage than before. One not saved counts as what it shipped with (0.9 and
 * 0.8, written here so a later change of the default does not change what this migration did). Neither saved: nothing is
 * written, and the default applies.
 */
function move(saved: Obj): boolean {
  const auto = isObj(saved.autoStart) ? saved.autoStart : undefined;
  const quota = isObj(saved.quotaAndResume) ? saved.quotaAndResume : undefined;
  const fallbackAt = !!auto && "fallbackAt" in auto;
  const backlog = !!quota && "backlogQuotaLimit" in quota;
  if (!fallbackAt && !backlog) return false;
  const usageLimit = Math.max(num(auto?.fallbackAt) ?? 0.9, num(quota?.backlogQuotaLimit) ?? 0.8);
  if (auto) delete auto.fallbackAt;
  if (quota) delete quota.backlogQuotaLimit;
  saved.autoStart = { ...auto, usageLimit };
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

export const migration: Migration = { number: 88, name: "one-usage-limit", run };
