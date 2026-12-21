/**
 * bun scripts/check-models.ts — the model lists offered in the UI (the settings screen's, else CLAUDE_MODELS / CODEX_MODELS) against the tables the
 * installed CLIs carry. The tables are local data, never a vendor API and never an API key (
 * Switchboard holds no key): claude — the model table embedded in the installed executable; codex — `codex debug models
 * --bundled`, the table shipped in the binary (without `--bundled` it refreshes over the network, so the flag is always
 * given). Nothing is read over the network. How far behind the installed CLIs are is the daemon's to say (it takes
 * the vendors' releases, docs/design/cli-update.md), not this script's.
 *
 * Prints one line per runner and finding:
 *   <runner> stale: <ids>   — listed in the UI but not in the CLI's table (an old or mistyped id)
 *   <runner> unseen: <ids>  — in the CLI's table but neither listed nor hidden (the settings' 載せない, else
 *                             SHIPPED_HIDDEN_MODELS): a model nobody has looked at yet
 *   <runner> 価格表未整備: <ids> — listed in the UI but priced by no row of the settings screen's prices or pricing.json (the
 *                                  user's ~/.switchboard/pricing.json first), layered as the daemon layers them
 *   unpriced (ledger): ...       — the claude / codex model names the ledger could not price, split into new (in the CLI's
 *                                  table: the price table lags behind) and unknown (not in it: a wrong name?). Report only:
 *                                  past ledger rows cannot be fixed, so they do not change the exit code
 * Exit 0 = no drift / 1 = drift / 2 = cannot tell (a CLI is missing, or its table read as empty = its format changed).
 *
 * Drift is fixed on the settings screen, not in code, so the script files no request for it: the daily schedule
 * reports the output (docs/design/check-models.md). Exit 2 is the one case that needs a code change (this script's
 * reading of a CLI); the schedule's agent looks into it.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { PricingTable } from "@switchboard/protocol";
import { Settings, type SettingsPrice } from "../packages/protocol/src/index.ts";
import { CLAUDE_MODELS } from "../packages/adapters/claude/src/index.ts";
import { CODEX_MODELS } from "../packages/adapters/codex/src/index.ts";
import { claudeCatalog, codexCatalog, hostReaders, SHIPPED_HIDDEN_MODELS, type Readers } from "../packages/core/src/model-catalog.ts";
import { loadPricing, resolveModel } from "../packages/core/src/pricing.ts";
import { readBuiltinModel } from "../packages/core/src/model-id.ts";

export type Runner = "claude" | "codex";

export function compareModels(a: { listed: string[]; catalog: string[]; reviewed: string[] }): { stale: string[]; unseen: string[] } {
  return {
    stale: a.listed.filter((id) => !a.catalog.includes(id)),
    unseen: a.catalog.filter((id) => !a.reviewed.includes(id)),
  };
}

/** The listed ids no row of the price table resolves to. */
export function unpricedListed(listed: string[], table: PricingTable, runner: Runner): string[] {
  return listed.filter((id) => !resolveModel(table, readBuiltinModel, id, runner));
}

/** The ledger's unpriced claude / codex model names. [] when there is no database or ledger yet. */
export function unpricedLedgerNames(dbPath: string): { runner: Runner; model: string }[] {
  if (!existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true });
  try {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ledger'").get()) return [];
    return db
      .query("SELECT DISTINCT runner, model FROM ledger WHERE source = 'unpriced' AND runner IN ('claude', 'codex') AND model IS NOT NULL ORDER BY runner, model")
      .all() as { runner: Runner; model: string }[];
  } finally {
    db.close();
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

/**
 * switchboard.db's settings row, read-only and parsed the way the daemon parses it. null when there is no database,
 * table or row, and for a broken row (the daemon's getSetting falls back to its defaults then).
 */
function savedSettings(dbPath: string): Settings | null {
  if (!existsSync(dbPath)) return null;
  const db = new Database(dbPath, { readonly: true });
  try {
    const hasTable = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").get();
    const row = hasTable ? (db.query("SELECT json FROM settings WHERE key = 'settings'").get() as { json: string } | null) : null;
    const parsed = row ? Settings.safeParse(parseJson(row.json)) : null;
    return parsed?.success ? parsed.data : null;
  } finally {
    db.close();
  }
}

/**
 * The model ids each runner offers: the list saved on the settings screen, else the bundled CLAUDE_MODELS /
 * CODEX_MODELS — also when there is no database, table or row.
 */
export function listedModels(dbPath: string): Record<Runner, string[]> {
  const saved: Partial<Record<string, { value: string }[]>> = savedSettings(dbPath)?.models ?? {};
  return { claude: (saved.claude ?? CLAUDE_MODELS).map((m) => m.value), codex: (saved.codex ?? CODEX_MODELS).map((m) => m.value) };
}

/**
 * The ids each runner leaves out of its list on purpose: the settings' 載せない list, else the bundled list's
 * (SHIPPED_HIDDEN_MODELS) — also when there is no database, table or row.
 */
export function hiddenModels(dbPath: string): Record<Runner, string[]> {
  const saved: Partial<Record<string, string[]>> = savedSettings(dbPath)?.hiddenModels ?? {};
  return { claude: saved.claude ?? SHIPPED_HIDDEN_MODELS.claude, codex: saved.codex ?? SHIPPED_HIDDEN_MODELS.codex };
}

/** The price rows saved on the settings screen's モデルの価格; {} when there is none. */
export function settingsPrices(dbPath: string): Record<string, SettingsPrice> {
  return savedSettings(dbPath)?.prices ?? {};
}

/**
 * new = the CLI's table has the name (the price table lags behind); unknown = it does not (a wrong name?). The name is
 * cut the way resolveModel cuts it first: a context-window tag ([1m]), then a date suffix (claude-haiku-4-5-20251001).
 * A runner whose table could not be read is left out (that run already says it cannot tell).
 */
export function classifyUnpriced(names: { runner: Runner; model: string }[], catalogs: Partial<Record<Runner, string[]>>): { new: string[]; unknown: string[] } {
  const out = { new: [] as string[], unknown: [] as string[] };
  for (const n of names) {
    const catalog = catalogs[n.runner];
    if (catalog) (catalog.includes(n.model.replace(/\[[^\]]*\]$/, "").replace(/-\d{8}$/, "")) ? out.new : out.unknown).push(`${n.runner} ${n.model}`);
  }
  return out;
}

const HOME = process.env.SWITCHBOARD_HOME || join(homedir(), ".switchboard");

export interface Sources {
  read: Readers;
  /** pricing.json's table; the settings screen's price rows are laid over it from dbPath. */
  pricing: PricingTable;
  /** switchboard.db, whose settings row (model list, prices) and ledger are read. */
  dbPath: string;
}

export function hostSources(): Sources {
  const pricing = loadPricing([join(HOME, "pricing.json"), join(import.meta.dir, "..", "packages", "core", "config", "pricing.json")]).table;
  return { read: hostReaders(), pricing, dbPath: join(HOME, "switchboard.db") };
}

/** One kind of drift for one runner. */
const KINDS = ["stale", "unseen", "価格表未整備"] as const;
export interface Finding {
  runner: Runner;
  kind: (typeof KINDS)[number];
  ids: string[];
}

export interface Report {
  lines: string[];
  code: 0 | 1 | 2;
  findings: Finding[];
}

export async function checkModels(src: Sources = hostSources()): Promise<Report> {
  const { read } = src;
  const lines: string[] = [];
  const findings: Finding[] = [];
  const catalogs: Partial<Record<Runner, string[]>> = {};
  let code: 0 | 1 | 2 = 0;
  const listed = listedModels(src.dbPath);
  const hidden = hiddenModels(src.dbPath);
  // the settings screen's rows over the file's, as the daemon layers them
  const pricing: PricingTable = { ...src.pricing, models: { ...src.pricing.models, ...settingsPrices(src.dbPath) } };
  const ids = (parse: (s: string) => { value: string }[]) => (s: string) => parse(s).map((m) => m.value);
  const runners: [Runner, string[], (s: string) => string[], () => Promise<string | null>][] = [
    ["claude", listed.claude, ids(claudeCatalog), read.claude],
    ["codex", listed.codex, ids(codexCatalog), read.codex],
  ];
  for (const [runner, listed, parse, source] of runners) {
    const unpriced = unpricedListed(listed, pricing, runner);
    if (unpriced.length) {
      lines.push(`${runner} 価格表未整備: ${unpriced.join(", ")}`);
      findings.push({ runner, kind: "価格表未整備", ids: unpriced });
      if (code === 0) code = 1;
    }
    let catalog: string[];
    try {
      const text = await source();
      if (text === null) {
        lines.push(`${runner}: 判定できなかった（CLI が PATH に無い）`);
        code = 2;
        continue;
      }
      catalog = parse(text);
    } catch (e) {
      lines.push(`${runner}: 判定できなかった（${(e as Error).message}）`);
      code = 2;
      continue;
    }
    if (catalog.length === 0) {
      lines.push(`${runner}: 判定できなかった（モデル表が 0 件。CLI の形式が変わった）`);
      code = 2;
      continue;
    }
    catalogs[runner] = catalog;
    const { stale, unseen } = compareModels({ listed, catalog, reviewed: [...listed, ...hidden[runner]] });
    if (stale.length) {
      lines.push(`${runner} stale: ${stale.join(", ")}`);
      findings.push({ runner, kind: "stale", ids: stale });
    }
    if (unseen.length) {
      lines.push(`${runner} unseen: ${unseen.join(", ")}`);
      findings.push({ runner, kind: "unseen", ids: unseen });
    }
    if (!stale.length && !unseen.length) lines.push(`${runner}: ズレなし（${catalog.length} 件）`);
    else if (code === 0) code = 1;
  }
  // A row stays 'unpriced' after its model is priced (nothing re-prices the ledger): only names still unpriced count.
  const stillUnpriced = unpricedLedgerNames(src.dbPath).filter((n) => !resolveModel(pricing, readBuiltinModel, n.model, n.runner));
  const ledger = classifyUnpriced(stillUnpriced, catalogs);
  if (ledger.new.length) lines.push(`unpriced (ledger) new（価格表未整備）: ${ledger.new.join(", ")}`);
  if (ledger.unknown.length) lines.push(`unpriced (ledger) unknown（名前の誤り?）: ${ledger.unknown.join(", ")}`);
  if (!ledger.new.length && !ledger.unknown.length) lines.push("unpriced (ledger): なし");
  return { lines, code, findings };
}

if (import.meta.main) {
  const report = await checkModels();
  for (const l of report.lines) console.log(l);
  process.exit(report.code);
}
