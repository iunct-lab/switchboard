#!/usr/bin/env bun
/**
 * Runs the usage-log scan over a COPY of the database and the runners' real record files, and shows that the rows the
 * app wrote stay as they are and that no row read from the records belongs to a session the app wrote a row for, except
 * those of a turn a daemon's stop cut (the next start books them itself; `daemon_runs` of the copy says which).
 *
 *   sqlite3 ~/.switchboard/switchboard.db ".backup <dir>/switchboard.db"
 *   bun scripts/usage-log-check.ts --db <dir>/switchboard.db [--since auto|<epoch ms>]
 *
 * In the copy only: the rows the daemon's own scans already booked (those with a response id) are set aside and the read
 * positions forgotten, so that this run books everything from the records again and shows all of it; the cutoff is
 * replaced by `--since` (`auto`, the default: the daemon's cutoff, or the oldest row the app wrote with a session where
 * there is none). The rows set aside are compared with the ones booked again, and are checked for counting twice too: one whose
 * session got a row of the app's afterwards would be left out by the second reading and go unseen.
 * The record folders, the price table and the job folders are those of the daemon's configuration; only the copy is written.
 * Exit 0 = the checks pass, 1 = one fails (a row of the app's changed, or a session has both a row of the app's and one
 * read from the records that no cut turn explains), 2 = it could not run.
 */
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createClaudeAdapter } from "../packages/adapters/claude/src/index.ts";
import { createCodexAdapter } from "../packages/adapters/codex/src/index.ts";
import { loadConfig } from "../packages/core/src/config.ts";
import { Db } from "../packages/core/src/db.ts";
import { modelReaderOf } from "../packages/core/src/model-id.ts";
import { loadPricing } from "../packages/core/src/pricing.ts";
import { scanUsageLogs, type UsageLogScanDeps } from "../packages/core/src/server/usage-log.ts";
import { originKey } from "../packages/core/src/usage-log-origin.ts";
import { ABORTED_AT_START, IN_FLIGHT } from "../packages/core/src/task-status.ts";
import { type LoggedResponse, type LoginKind, type PricingTable, type RunnerAdapter, type RunnerId, UNNAMED_TASK_ID, type UsageLogReader } from "../packages/protocol/src/index.ts";

export interface CheckOptions {
  db: Db;
  since: number;
  /** The daemon's home (the job folders are under it) and the runners' record folders. */
  cfg: Pick<UsageLogScanDeps["cfg"], "home" | "runnerLogDirs">;
  readers: ReadonlyArray<Pick<RunnerAdapter, "id" | "readModel" | "usageLog">>;
  pricing: PricingTable;
  /** The scan itself (a test gives one that misbehaves). */
  scan?: typeof scanUsageLogs;
  /** The home folder written as `~` in the list of origins. */
  userHome?: string;
}

export interface Totals {
  rows: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  billed: number;
}

export interface CheckReport {
  since: number;
  passes: number;
  scan: { read: number; bytes: number; booked: number; deferred: number; skipped: Record<string, number> };
  before: Map<string, Totals>;
  after: Map<string, Totals>;
  /** The checksum of the rows the app wrote, before and after the scan. */
  checksum: { before: string; after: string; rows: number };
  /** The rows this run booked, by runner, entrypoint and naming. */
  added: Map<string, Totals>;
  /** The rows the daemon had booked, against what this run booked: the same in every column, different (by column), not booked again; and the rows only this run booked. */
  earlier: { rows: number; same: number; different: Record<string, number>; missing: number; fresh: number };
  /** All rows read from the records, by runner, model and source. */
  models: Map<string, Totals>;
  /** All rows read from the records, by the origin an issue would be filed for. */
  origins: Map<string, Totals>;
  /** A person's terminal subagents in a session with a row of the app's: booked by design. */
  interactiveSubagents: Totals;
  /** Rows of turns a daemon's stop cut, in a session with a row of the app's: booked by design. */
  cutTurns: Totals;
  /** Sessions that have both a row of the app's and a row read from the records: the suspects of counting twice. */
  doubles: Array<{ runner: string; session: string; rows: number }>;
  /** Rows added that are not rows read from the records. */
  foreignAdded: number;
  ok: boolean;
}

interface Row {
  id: number;
  task_id: string;
  runner: RunnerId;
  model: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_write: number;
  cost_usd: number;
  billed_usd: number;
  source: string;
  session: string | null;
  response_id: string | null;
  cache_write_1h: number;
  billing: string;
  ts: number;
}

const zero = (): Totals => ({ rows: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, billed: 0 });

function add(t: Totals, r: Row) {
  t.rows++;
  t.input += r.input_tokens;
  t.output += r.output_tokens;
  t.cacheRead += r.cache_read;
  t.cacheWrite += r.cache_write;
  t.cost += r.cost_usd;
  t.billed += r.billed_usd;
}

function addTo(m: Map<string, Totals>, key: string, r: Row) {
  let t = m.get(key);
  if (!t) m.set(key, (t = zero()));
  add(t, r);
}

/** The count and a hash of every column of the rows the app wrote (no response id). */
function checksum(db: Db): { rows: number; hash: string } {
  const h = createHash("sha256");
  let rows = 0;
  for (const r of db.sqlite.query("SELECT * FROM ledger WHERE response_id IS NULL ORDER BY id").iterate()) {
    h.update(JSON.stringify(r) + "\n");
    rows++;
  }
  return { rows, hash: h.digest("hex").slice(0, 16) };
}

function bySource(db: Db): Map<string, Totals> {
  const out = new Map<string, Totals>();
  for (const r of db.sqlite.query("SELECT * FROM ledger").iterate() as IterableIterator<Row>) addTo(out, r.source, r);
  return out;
}

/**
 * Whether this response's turn was cut by a daemon's stop: a stop after it that names the row's Task among those it cut,
 * with no row of the app's that ended a turn of the session from the response to that stop (the turn never reported; a
 * subagent's own end writes a row in a turn still going, which is a row with no running total and no `session.end` after it but the next start's abort, and in a session
 * the terminal import reads such a row and end are the terminal's).
 */
function inCutTurn(db: Db, r: Row): boolean {
  return (
    db.sqlite
      .query(
        `SELECT 1 FROM daemon_runs d, json_each(d.interrupted_task_ids) i
         WHERE i.value = ?1 AND d.ended_at > ?2
           AND NOT EXISTS (SELECT 1 FROM ledger l WHERE l.runner = ?3 AND l.session = ?4 AND l.response_id IS NULL AND l.ts >= ?2 AND l.ts <= d.ended_at
             AND (l.reported_total IS NOT NULL OR NOT EXISTS (SELECT 1 FROM history_imports h WHERE h.session_id = ?4) AND EXISTS (SELECT 1 FROM events e WHERE e.task_id = ?1 AND e.ts >= l.ts AND e.ts <= d.ended_at AND substr(e.json, 1, 19) = '{"t":"session.end",'
                    AND COALESCE(json_extract(e.json, '$.summary'), '') NOT LIKE ?5 || '%')))
         LIMIT 1`,
      )
      .get(r.task_id, r.ts, r.runner, r.session, ABORTED_AT_START) !== null
  );
}

export function checkUsageLog(o: CheckOptions): CheckReport {
  const { db } = o;
  const before = bySource(db);
  const sumBefore = checksum(db);
  const booked = () => db.sqlite.query("SELECT * FROM ledger WHERE response_id IS NOT NULL ORDER BY id").all() as Row[];
  const earlier = booked();

  // What the records say of each response (the ledger keeps neither its folder nor how it was started).
  const seen = new Map<string, LoggedResponse>();
  const adapterMap = new Map(
    o.readers.map((a) => {
      const reader = a.usageLog!;
      // one listing for all passes: a file that grows meanwhile does not keep the run going
      let listed: ReturnType<UsageLogReader["files"]> | undefined;
      const usageLog: UsageLogReader = {
        files: (dir) => (listed ??= reader.files(dir)),
        read: (path, from, state) => {
          const got = reader.read(path, from, state);
          for (const r of got.responses) seen.set(`${r.runner} ${r.responseId}`, r);
          return got;
        },
      };
      return [a.id, { usageLog }] as const;
    }),
  );
  // the copy says which Tasks had a turn when it was taken; their records are left for later, as the daemon leaves them
  const inFlight = [...IN_FLIGHT];
  const live = new Set(
    (db.sqlite.query(`SELECT id FROM tasks WHERE status IN (${inFlight.map(() => "?").join(",")}) OR background IS NOT NULL`).all(...inFlight) as Array<{ id: string }>).map((t) => t.id),
  );
  // the login a runner's rows were last billed under stands in for the daemon's detection
  const login = new Map(
    (db.sqlite.query("SELECT runner, billing FROM ledger WHERE id IN (SELECT MAX(id) FROM ledger WHERE billing != 'bedrock' GROUP BY runner)").all() as Array<{ runner: RunnerId; billing: LoginKind }>).map((r) => [r.runner, r.billing]),
  );
  db.startUsageLogScan(o.since);
  db.sqlite.run("DELETE FROM usage_log_files");
  db.sqlite.run("DELETE FROM ledger WHERE response_id IS NOT NULL");
  const maxId = (db.sqlite.query("SELECT COALESCE(MAX(id), 0) AS id FROM ledger").get() as { id: number }).id;
  const deps = {
    db,
    cfg: o.cfg,
    adapterMap,
    tasks: { isLive: (id: string) => live.has(id) },
    pricingTable: () => o.pricing,
    readModel: modelReaderOf([...o.readers]),
    loginKindOf: (runner: RunnerId) => login.get(runner),
  } as unknown as UsageLogScanDeps;

  const scan = o.scan ?? scanUsageLogs;
  const total = { read: 0, bytes: 0, booked: 0, deferred: 0, skipped: {} as Record<string, number> };
  let passes = 0;
  for (;;) {
    const s = scan(deps);
    passes++;
    total.read += s.read;
    total.bytes += s.bytes;
    total.booked += s.booked;
    total.deferred = s.deferred;
    for (const [k, v] of Object.entries(s.skipped)) total.skipped[k] = (total.skipped[k] ?? 0) + v;
    if (s.bytes === 0) break; // nothing moved: what is left waits for its owner, or is a line still being written
  }

  const sumAfter = checksum(db);
  const rebooked = booked();
  const keyOf = (r: Row) => `${r.runner} ${r.response_id}`;
  const byKey = new Map(rebooked.map((r) => [keyOf(r), r]));
  const compared = { rows: earlier.length, same: 0, different: {} as Record<string, number>, missing: 0, fresh: 0 };
  const missing: Row[] = [];
  for (const r of earlier) {
    const n = byKey.get(keyOf(r));
    if (!n) {
      missing.push(r);
      continue;
    }
    const columns = (Object.keys(r) as Array<keyof Row>).filter((c) => c !== "id" && r[c] !== n[c]);
    if (columns.length === 0) compared.same++;
    for (const c of columns) compared.different[c] = (compared.different[c] ?? 0) + 1;
  }
  compared.missing = missing.length;
  const had = new Set(earlier.map(keyOf));
  compared.fresh = rebooked.filter((r) => !had.has(keyOf(r))).length;

  const added = new Map<string, Totals>();
  const models = new Map<string, Totals>();
  const origins = new Map<string, Totals>();
  const interactiveSubagents = zero();
  const cutTurns = zero();
  const doubles = new Map<string, { runner: string; session: string; rows: number }>();
  const foreignAdded = (db.sqlite.query("SELECT COUNT(*) AS n FROM ledger WHERE id > ? AND response_id IS NULL").get(maxId) as { n: number }).n;
  // a row read from the records is one with a response id: an unpriced one's source is `unpriced`, not `log`
  // the rows booked now, and the daemon's ones this run did not book again: both are checked and listed
  for (const r of [...rebooked, ...missing]) {
    const meta = seen.get(keyOf(r));
    const named = r.task_id === UNNAMED_TASK_ID ? "名指せない" : "名指せる";
    const entrypoint = meta ? meta.entrypoint || "(空)" : "(記録に無い)";
    if (byKey.has(keyOf(r))) addTo(added, `${r.runner} | ${entrypoint} | ${named}`, r);
    addTo(models, `${r.runner} | ${r.model ?? "(なし)"} | ${r.source}`, r);
    addTo(origins, meta ? originKey({ ...meta, named: r.task_id !== UNNAMED_TASK_ID }, o.userHome) : `${r.runner}|${entrypoint}|${named}|(記録に無い)`, r);
    if (r.session === null || !db.sessionHasLiveRow(r.runner, r.session)) continue;
    if (meta?.interactive && meta.subagent) add(interactiveSubagents, r);
    else if (inCutTurn(db, r)) add(cutTurns, r);
    else {
      const key = `${r.runner} ${r.session}`;
      const d = doubles.get(key) ?? { runner: r.runner, session: r.session, rows: 0 };
      d.rows++;
      doubles.set(key, d);
    }
  }

  return {
    since: o.since,
    passes,
    scan: total,
    before,
    after: bySource(db),
    checksum: { before: sumBefore.hash, after: sumAfter.hash, rows: sumBefore.rows },
    added,
    earlier: compared,
    models,
    origins,
    interactiveSubagents,
    cutTurns,
    doubles: [...doubles.values()],
    foreignAdded,
    ok: sumBefore.hash === sumAfter.hash && sumBefore.rows === sumAfter.rows && doubles.size === 0 && foreignAdded === 0,
  };
}

/**
 * The daemon's own cutoff. A copy from before the daemon's first scan has none: the oldest row the app wrote that names
 * its session stands in. (Where there is a cutoff that row is not asked: a terminal import writes rows with the records'
 * old times, from before the app's rows named their sessions.)
 */
export function autoSince(db: Db): number | null {
  return db.usageSince() ?? (db.sqlite.query("SELECT MIN(ts) AS ts FROM ledger WHERE session IS NOT NULL AND response_id IS NULL").get() as { ts: number | null }).ts;
}

function table(title: string, head: string, m: Map<string, Totals>): string {
  const cols = head.split(" | ").length;
  const line = (cells: string[]) => `| ${cells.join(" | ")} |`;
  const values = (t: Totals) => [t.rows, t.input, t.output, t.cacheRead, t.cacheWrite, t.cost.toFixed(2), t.billed.toFixed(2)].map(String);
  const sum = zero();
  const body = [...m.entries()]
    .sort((a, b) => b[1].rows - a[1].rows || a[0].localeCompare(b[0]))
    .map(([k, t]) => {
      for (const key of Object.keys(sum) as Array<keyof Totals>) sum[key] += t[key];
      const parts = cols === 1 ? [k] : k.split(/\s?\|\s?/);
      return line([...parts.map((p) => `\`${p}\``), ...values(t)]);
    });
  const header = [...head.split(" | "), "行", "入力", "出力", "キャッシュ読み", "キャッシュ書き", "cost USD", "billed USD"];
  return [`### ${title}`, "", line(header), line(header.map(() => "---")), ...body, line(["計", ...Array<string>(cols - 1).fill(""), ...values(sum)]), ""].join("\n");
}

export function formatReport(r: CheckReport): string {
  const s = r.scan;
  return [
    `境: ${new Date(r.since).toISOString()} (${r.since})。走査 ${r.passes} 回、読んだ延べ ${s.read} ファイル・${(s.bytes / 1024 / 1024).toFixed(1)} MiB、入れた ${s.booked} 応答、最後の回に残した ${s.deferred} ファイル、捨てた ${JSON.stringify(s.skipped)}`,
    "",
    table("回す前（source 別）", "source", r.before),
    table("回した後（source 別）", "source", r.after),
    `アプリが書いた ${r.checksum.rows} 行の全列のチェックサム: 前 \`${r.checksum.before}\` / 後 \`${r.checksum.after}\` → ${r.checksum.before === r.checksum.after ? "一致" : "不一致"}`,
    "",
    table("この回で拾った行", "runner | エントリポイント | Task", r.added),
    `デーモンが先に入れた ${r.earlier.rows} 行との突き合わせ: 全列同じ ${r.earlier.same}、違いのある列 ${JSON.stringify(r.earlier.different)}、この回で入らなかった ${r.earlier.missing}。この回だけの行 ${r.earlier.fresh}`,
    "",
    table("記録から拾った行のモデル別", "runner | model | source", r.models),
    table(`出どころ（${r.origins.size} 件）`, "runner | エントリポイント | Task | cwd の形", r.origins),
    `二重の疑い（アプリの行もあるセッションの、拾った行）: ${r.doubles.length} セッション / ${r.doubles.reduce((a, d) => a + d.rows, 0)} 行`,
    ...r.doubles.map((d) => `- ${d.runner} ${d.session}: ${d.rows} 行`),
    `設計どおりの対話のサブエージェント（アプリの行もあるセッション）: ${r.interactiveSubagents.rows} 行 / $${r.interactiveSubagents.cost.toFixed(2)}`,
    `設計どおりの切れたターンの分（アプリの行もあるセッション）: ${r.cutTurns.rows} 行 / $${r.cutTurns.cost.toFixed(2)}`,
    `記録から拾ったのでない追加の行: ${r.foreignAdded}`,
    `判定: ${r.ok ? "pass" : "fail"}`,
  ].join("\n");
}

/** The command line: returns the exit code. `env` and `scan` are the test's. */
export function main(argv: string[], { env = process.env, scan, log = console.log }: { env?: NodeJS.ProcessEnv; scan?: typeof scanUsageLogs; log?: (text: string) => void } = {}): number {
  const arg = (name: string) => {
    const i = argv.indexOf(name);
    return i < 0 ? undefined : argv[i + 1];
  };
  const path = arg("--db");
  if (!path || !existsSync(path)) {
    console.error("usage: bun scripts/usage-log-check.ts --db <copy of switchboard.db> [--since auto|<epoch ms>]");
    return 2;
  }
  const cfg = loadConfig(env);
  const real = realpathSync(resolve(path));
  if ([join(homedir(), ".switchboard", "switchboard.db"), cfg.dbPath].some((p) => existsSync(p) && realpathSync(p) === real)) {
    console.error(`${real} is the daemon's own database: pass a copy of it`);
    return 2;
  }
  const db = new Db(real);
  try {
    const given = arg("--since") ?? "auto";
    const since = given === "auto" ? autoSince(db) : Number(given);
    if (since === null || !Number.isFinite(since)) {
      console.error(`no cutoff: --since ${given} (auto needs the daemon's cutoff or a row of the app's with a session)`);
      return 2;
    }
    const pricing = loadPricing([join(cfg.home, "pricing.json"), join(cfg.repoRoot, "packages", "core", "config", "pricing.json")]).table;
    const report = checkUsageLog({ db, since, cfg, pricing, readers: [createClaudeAdapter(), createCodexAdapter()], ...(scan ? { scan } : {}) });
    log(formatReport(report));
    return report.ok ? 0 : 1;
  } finally {
    db.close();
  }
}

if (import.meta.main) process.exit(main(process.argv.slice(2)));
