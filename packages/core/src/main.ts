import { createClaudeAdapter } from "@switchboard/adapter-claude";
import { createCodexAdapter } from "@switchboard/adapter-codex";
import { createAdkAdapter } from "@switchboard/adapter-adk";
import { createAguiAdapter } from "@switchboard/adapter-agui";
import { loadConfig } from "./config.ts";
import { seedNewHome, startServer } from "./server.ts";
import { refuseRunningDaemonDb } from "./server/helpers.ts";
import { runGh } from "./backlog-gh.ts";
import { spawnCollectPending } from "./jobs.ts";
import type { Suggester } from "./routing.ts";
import { moveIn } from "./move-in.ts";
import { workMachineCli } from "./work-machine-iam.ts";
import { relocate } from "./relocate.ts";
import { shutdownOnce } from "./selfdev.ts";
import { exportHistory, importHistory } from "./transfer.ts";
import { Db, needsMigration, snapshotBeforeMigrate } from "./db.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { commitEventsArchive, prepareEventsArchive, readUploaded } from "./events-archive.ts";
import { settings } from "./server/settings.ts";

const cfg = loadConfig();
// the name is for this one start: the Tasks, jobs and daemons started from here must not inherit it
delete process.env.SWITCHBOARD_PROMOTION_SNAPSHOT;
// The wait stays on the connection, so it covers opening (the auto_vacuum pragma, migrate) and commit's IMMEDIATE
// transaction alike. Commit runs after the upload: failing on a lock there leaves the next run to write the archive
// again, so it waits too. Waiting takes no lock of its own, so the daemon's writes are not held up by it.
const ARCHIVE_BUSY_TIMEOUT_MS = 60_000;

// `main.ts export <out> [--encrypt <age recipient>] [--without-repos]` / `main.ts import <file> [--identity <age key file>]` move the
// history to another machine and exit; with no arguments this is the daemon.
const [cmd, ...args] = process.argv.slice(2);

/** What a move left out, one line each (a long list is cut: the Tasks of folders that are gone can be many). */
function printNotCarried(list: Array<{ path: string; why: string }>) {
  if (list.length === 0) return;
  console.log("not carried:");
  for (const n of list.slice(0, 30)) console.log(`  ${n.path}: ${n.why}`);
  if (list.length > 30) console.log(`  … and ${list.length - 30} more`);
}
if (cmd === "export" || cmd === "import") {
  const flag = (name: string) => (args.includes(name) ? (args[args.indexOf(name) + 1] ?? "") : undefined);
  const file = args.find((a, i) => !a.startsWith("--") && !["--encrypt", "--identity"].includes(args[i - 1] ?? ""));
  // A flag without its value must stop, not quietly write an unencrypted package.
  const missing = ["--encrypt", "--identity"].some((f) => flag(f) === "" || flag(f)?.startsWith("--"));
  if (!file || missing) {
    console.error("usage: bun packages/core/src/main.ts export <out.tar.zst> [--encrypt <age recipient>] [--without-repos]\n       bun packages/core/src/main.ts import <file> [--identity <age key file>]");
    process.exit(2);
  }
  const started = Date.now();
  try {
    const m = cmd === "export" ? await exportHistory(cfg, file, { encryptTo: flag("--encrypt"), withoutRepos: args.includes("--without-repos") }) : await importHistory(cfg, file, { identity: flag("--identity") });
    console.log(`${cmd}ed ${file} (${(Bun.file(file).size / 1e6).toFixed(1)} MB, ${((Date.now() - started) / 1000).toFixed(1)} s; from ${m.host}, HOME ${m.home})`);
    for (const [k, v] of Object.entries(m.counts)) if (k !== "repos") console.log(`  ${k.padEnd(15)} ${v ?? "— (not found, skipped)"}`);
    console.log(`  ${"repositories".padEnd(15)} ${m.counts.repos}`);
    if (cmd === "import" && m.repos.length > 0) {
      console.log("not placed (move-in places them):");
      for (const r of m.repos) console.log(`  ${r.kind === "git" ? r.pack.worktrees[0]?.from ?? r.pack.from : r.from}`);
    }
    printNotCarried(m.notCarried);
    process.exit(0);
  } catch (e) {
    console.error(`${cmd} failed: ${(e as Error).message}`);
    process.exit(1);
  }
}
// `main.ts events-archive prepare <dir> --encrypt <age recipient>` / `events-archive commit <dir>`: write the bodies
// of old finished tasks' events to encrypted files, and, after `archive.sh` uploaded them, replace the rows with skeletons.
if (cmd === "events-archive") {
  const [step, dir, ...rest] = args;
  const recipient = rest.includes("--encrypt") ? rest[rest.indexOf("--encrypt") + 1] : undefined;
  if ((step !== "prepare" && step !== "commit") || !dir || dir.startsWith("--") || (step === "prepare" && (!recipient || recipient.startsWith("--")))) {
    console.error("usage: bun packages/core/src/main.ts events-archive prepare <dir> --encrypt <age recipient>\n       bun packages/core/src/main.ts events-archive commit <dir>");
    process.exit(2);
  }
  // A database that still needs a migration is not opened: opening would move its schema without the snapshot before it,
  // which only the daemon's start takes, so the day's archive is skipped and the next run after that start does it.
  if (needsMigration(cfg.dbPath)) {
    if (step === "prepare") {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "manifest.json"), "[]", { mode: 0o600 });
    }
    console.log("events-archive: skipped — the database still needs a migration, which the daemon's start takes a snapshot before");
    process.exit(0);
  }
  // Opening and commit write, and the daemon can hold the write lock for longer than its own 5 s wait (a backlog sync
  // of about 20 s, 2026-11-13): the daily archive waits up to a minute instead of failing (see ARCHIVE_BUSY_TIMEOUT_MS).
  const db = new Db(cfg.dbPath, { busyTimeoutMs: ARCHIVE_BUSY_TIMEOUT_MS });
  try {
    if (step === "prepare") {
      const days = settings({ db }).eventsArchiveDays; // a row that cannot be read falls back to the default
      const entries = await prepareEventsArchive(db.sqlite, dir, { days, encryptTo: recipient });
      console.log(`prepared ${entries.length} tasks (${entries.reduce((n, e) => n + e.count, 0)} events, older than ${days} days) in ${dir}`);
    } else {
      const moved = commitEventsArchive(db.sqlite, dir, readUploaded(dir));
      console.log(`archived ${moved.length} tasks`);
    }
    process.exit(0);
  } catch (e) {
    console.error(`events-archive ${step} failed: ${(e as Error).message}`);
    process.exit(1);
  } finally {
    db.close();
  }
}
// `main.ts relocate --from <old> --to <new>`: rewrite the history's absolute paths once, with the daemon stopped.
if (cmd === "relocate") {
  const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const from = flag("--from");
  const to = flag("--to");
  if (!from || !to || from.startsWith("--") || to.startsWith("--")) {
    console.error("usage: bun packages/core/src/main.ts relocate --from <old absolute path> --to <new absolute path>");
    process.exit(2);
  }
  try {
    const r = await relocate(cfg, from, to);
    console.log(`relocated ${from} → ${to}`);
    for (const [k, v] of Object.entries(r.rows)) console.log(`  ${k.padEnd(21)} ${v}`);
    console.log(`  ${"claude folders".padEnd(21)} ${r.folders}`);
    process.exit(0);
  } catch (e) {
    console.error(`relocate failed: ${(e as Error).message}`);
    process.exit(1);
  }
}
// `main.ts move-in <file | ->`: import an export package and rewrite its old paths in one go, with the daemon stopped.
// The paths come from the package (its HOME, the workspaces' folders) and this machine's HOME; nothing is typed in.
if (cmd === "move-in") {
  const file = args.length === 1 && (args[0] === "-" || !args[0]?.startsWith("--")) ? args[0] : undefined;
  if (!file) {
    console.error("usage: bun packages/core/src/main.ts move-in <file | ->  (- reads the package from standard input)");
    process.exit(2);
  }
  try {
    const r = await moveIn(cfg, file);
    console.log(`imported ${file} (from ${r.manifest.host}, HOME ${r.manifest.home})`);
    for (const p of r.repos) console.log(`placed ${p}`);
    if (r.relocated.length === 0) console.log("paths: already the same, nothing to rewrite");
    for (const { from, to, report } of r.relocated) {
      console.log(`relocated ${from} → ${to}`);
      for (const [k, v] of Object.entries(report.rows)) console.log(`  ${k.padEnd(21)} ${v}`);
      console.log(`  ${"claude folders".padEnd(21)} ${report.folders}`);
    }
    printNotCarried(r.notCarried);
    console.log(file === "-" ? "done" : `done: ${file} can be deleted now`);
    process.exit(0);
  } catch (e) {
    console.error(`move-in failed: ${(e as Error).message}`);
    process.exit(1);
  }
}

// `main.ts work-machine add <machine> --repos <…> [--profile <p>]`: a Task's one run of the add (docs/design/work-machine.md).
// It talks to the daemon it was started by (BACKLOG_URL / BACKLOG_TOKEN_FILE), not to the database.
if (cmd === "work-machine") {
  process.exit(await workMachineCli(args));
}

// The first open of the database on a start moves its schema: when that changes it, a snapshot is taken first (the
// rescue page's "restore the database" offers it), and a failure to take it stops the start. A promotion candidate takes
// none: its database is a throwaway copy with nothing to restore, and a second full copy of it in its home (sb-rescue's
// `candidate-<pid>`, which sb-rescue checks has room for one copy) would need room nobody reserved. The start right after a
// promotion's switch takes the promotion's own snapshot as that copy (`promotionSnapshot`), when the file is there.
// A daemon started inside a running daemon's Task or job stops before the snapshot and the first open migrate its database.
refuseRunningDaemonDb(cfg.dbPath, process.env);
// Before anything opens (and so creates) the database: only a HOME with no database yet starts with developSelf off.
seedNewHome(cfg.dbPath);
const migrationSnapshot = cfg.candidate ? null : await snapshotBeforeMigrate(cfg.dbPath, cfg.home, undefined, undefined, cfg.promotionSnapshot);
if (migrationSnapshot && migrationSnapshot === cfg.promotionSnapshot) console.log(`schema migration: the promotion's snapshot ${migrationSnapshot} is the copy from before it`);
else if (migrationSnapshot) console.log(`schema migration: snapshot ${migrationSnapshot} taken first`);

// Adapters are plugins: any subset may be missing. Missing binaries / unreachable servers are reported, not fatal.
// The ADK / AG-UI servers added in Settings (docs/design/custom-adapter.md) are read once here and run as
// `custom:<name>`; a change to them takes effect on the next start.
const customRunners = (() => {
  const db = new Db(cfg.dbPath);
  try {
    return db.getCustomRunners();
  } finally {
    db.close();
  }
})();
const adapters = [
  createClaudeAdapter(),
  createCodexAdapter(),
  ...customRunners.map((r) =>
    r.port === "agui"
      ? createAguiAdapter({ id: `custom:${r.name}`, label: r.label, baseUrl: r.url, tokenEnv: r.tokenEnv, sendWorkspaceMcp: r.sendWorkspaceMcp })
      : createAdkAdapter({ id: `custom:${r.name}`, label: r.label, baseUrl: r.url, app: r.app, tokenEnv: r.tokenEnv, artifactSkipPrefix: r.artifactSkipPrefix }),
  ),
];

/**
 * LLM routing suggestions. Off unless the settings say otherwise; `SWITCHBOARD_SUGGESTER=fake` swaps in a
 * stub that spends no quota, for trying the UI. The real, adapter-backed suggester is wired in below it.
 */
const fakeSuggester: Suggester = {
  // eslint-disable-next-line @typescript-eslint/require-await
  async suggest(ctx) {
    const runner = (["codex", "claude"] as const).find((r) => ctx.available.has(r));
    if (!runner) throw new Error("no runner is installed");
    return { runner, reason: "開発用スタブの提案（SWITCHBOARD_SUGGESTER=fake）", ruleId: "llm", model: null, available: true, alternatives: [], llm: null };
  },
};

const core = await startServer(cfg, adapters, { gh: runGh, backlogAutoImport: true, cliUpdate: cfg.homeIsTemp ? undefined : {}, collectPending: (env, log, done) => spawnCollectPending(cfg.repoRoot, env, log, done), llmSuggester: process.env.SWITCHBOARD_SUGGESTER === "fake" ? () => fakeSuggester : undefined });
// Off loopback (SWITCHBOARD_HOST=0.0.0.0, the cloud host) the runner list is only for authorized callers: ask as one.
const health = (await fetch(`http://127.0.0.1:${core.server.port}/api/health`, { headers: { authorization: `Bearer ${core.token}` } }).then((r) => r.json())) as {
  runners: Array<{ id: string; available: boolean; version?: string; note?: string }>;
};
console.log(`switchboard core  http://${cfg.host}:${core.server.port}`);
console.log(`data              ${cfg.home}`);
if (cfg.homeIsTemp) console.warn(`WARNING           the data directory is under a temp folder; tasks and the ledger recorded there disappear with it and a start without the same SWITCHBOARD_HOME will not show them`);
console.log(`meta workspace    ${cfg.repoRoot}`);
for (const r of health.runners) {
  console.log(`runner ${r.id.padEnd(7)} ${r.available ? `ok ${r.version ?? ""}` : `unavailable — ${r.note ?? ""}`}`);
}

const shutdown = shutdownOnce(() => core.stop(), (c) => process.exit(c));
process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));
// sb-rescue's switch of `releases/current` sends SIGHUP to the supervised daemon; a closed `bun run dev` terminal must not reload.
if (process.env.SWITCHBOARD_SUPERVISED === "1") process.on("SIGHUP", () => void core.reloadRelease());
process.on("uncaughtException", (e) => void shutdown(1, e));
process.on("unhandledRejection", (e) => void shutdown(1, e));
