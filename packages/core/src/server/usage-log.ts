/**
 * The usage-log scan: every few minutes the daemon reads the runners' own session records
 * and books the responses that no write of the app covered (`bookLoggedResponses`). Each file is read from its last offset;
 * the offset and the books are saved in one transaction, so a crash between them books nothing and moves nothing.
 *
 * The scan is synchronous, so one pass never overlaps the next. A pass defers (does not move the offset of) a file whose
 * responses belong to a Task, a job or a suggestion turn that is running now: that owner writes its rows when it ends,
 * and the next pass finds them (`sessionHasLiveRow`), so the file is not counted twice.
 */

import { join } from "node:path";
import type { LoggedResponse } from "@switchboard/protocol";
import { firstCwd } from "../history.ts";
import { decidesNothing } from "../machine.ts";
import { suggestionRunning } from "../suggest-llm.ts";
import { attributionContext, bookLoggedResponses, inWorkspace, within, type AttributionContext, type BookResult } from "../usage-log.ts";
import type { ServerContext } from "./context.ts";

/** How often the record files are scanned (a constant; tests give `opts.usageLogMs`). */
export const USAGE_LOG_MS = 5 * 60_000;
/** The most bytes one pass books from, over all files; the rest waits for the next pass. A file left for its running owner does not count, so it cannot hold the others back. */
const MAX_SCAN_BYTES = 64 * 1024 * 1024;

export type UsageLogScanDeps = Pick<ServerContext, "db" | "cfg" | "adapterMap" | "tasks" | "pricingTable" | "readModel" | "loginKindOf">;

export interface UsageLogScan {
  /** Files read this pass (a file with nothing new is not counted). */
  read: number;
  /** Bytes booked from this pass, over all files. */
  bytes: number;
  booked: number;
  skipped: BookResult["skipped"];
  /** Files left for the next pass: an owner is running, the byte budget is spent, or the read failed. */
  deferred: number;
}

const zeroSkipped = (): BookResult["skipped"] => ({ "before-since": 0, "live-session": 0, already: 0, history: 0 });

/** A read that failed is logged once per file and message, not on every pass. */
const reported = new Set<string>();

/** Whether a response belongs to an owner still running: its Task is live, its session is a suggestion turn's, or its folder is a running job's (or under it). */
function ownerRunning(sc: Pick<UsageLogScanDeps, "tasks">, ctx: AttributionContext, r: LoggedResponse): boolean {
  const task = ctx.tasks.find((t) => t.runner === r.runner && t.runnerSessionId === r.session);
  if (task && sc.tasks.isLive(task.id)) return true;
  if (suggestionRunning(r.runner, r.session)) return true;
  if (!r.cwd) return false;
  const cwd = ctx.real(r.cwd);
  return ctx.jobs.some(
    (j) => j.status === "running" && (within(ctx.real(join(ctx.jobsDir, String(j.id))), cwd) || (j.cwd !== "" && within(ctx.real(j.cwd), cwd))),
  );
}

/**
 * One pass over the record files of every runner that has a reader. The first pass writes the cutoff (`since`): a file last
 * written before it is not read. One that grows later is read from its start, since the reader takes the session's folder
 * from the head of the file; its responses from before the cutoff are left out by `bookLoggedResponses`.
 */
export function scanUsageLogs(sc: UsageLogScanDeps, now = Date.now(), book: typeof bookLoggedResponses = bookLoggedResponses): UsageLogScan {
  const db = sc.db;
  let since = db.usageSince();
  if (since === null) {
    since = now;
    db.startUsageLogScan(now);
  }
  const ctx = attributionContext(db, join(sc.cfg.home, "jobs"));
  const pricing = sc.pricingTable();
  const out: UsageLogScan = { read: 0, bytes: 0, booked: 0, skipped: zeroSkipped(), deferred: 0 };
  let budget = MAX_SCAN_BYTES;

  for (const [runner, adapter] of sc.adapterMap) {
    const dir = sc.cfg.runnerLogDirs[runner];
    if (!adapter.usageLog || !dir) continue;
    const listed = adapter.usageLog.files(dir);
    const present = new Set(listed.map((f) => f.path));
    db.forgetUsageLogFiles(db.listUsageLogFiles().filter((f) => f.runner === runner && !present.has(f.path)).map((f) => f.path));

    for (const f of listed) {
      const prev = db.usageLogFile(f.path);
      if (!prev && f.mtimeMs < since) continue; // written before the cutoff: nothing in it is booked
      // a file that shrank was replaced: read it from the start again
      const kept = prev !== null && f.size >= prev.size ? prev : null;
      const from = kept ? kept.offset : 0;
      if (kept && from >= f.size) continue; // nothing new since the last read
      if (budget <= 0) {
        out.deferred++;
        continue;
      }

      let read: ReturnType<typeof adapter.usageLog.read>;
      try {
        read = adapter.usageLog.read(f.path, from, kept ? kept.state : "");
      } catch (e) {
        logOnce(f.path, `usage-log: ${f.path} could not be read (${(e as Error).message}); left for the next pass`);
        out.deferred++;
        continue;
      }

      if (read.responses.some((r) => ownerRunning(sc, ctx, r))) {
        out.deferred++;
        continue;
      }

      // the terminal import's rule for a Claude file: the file's first record's cwd decides, for every record of the file
      const interactive = read.responses.some((r) => r.runner === "claude" && r.interactive && !r.subagent);
      let takenByHistory = false;
      if (runner === "claude" && interactive) {
        let head: string | undefined;
        try {
          head = firstCwd(f.path);
        } catch {
          // gone since the read above: like a file with no cwd
        }
        // a file with no cwd (yet) is not the import's, so it is booked here; if the import takes it later, it takes these rows over
        takenByHistory = inWorkspace(ctx, head ?? null);
      }

      try {
        db.sqlite.transaction(() => {
          const b = book(db, read.responses, {
            since,
            ctx,
            pricing,
            readModel: sc.readModel,
            loginKind: (r) => sc.loginKindOf(r),
            terminal: (r) => takenByHistory && r.runner === "claude" && r.interactive && !r.subagent,
          });
          db.saveUsageLogFile({ path: f.path, runner, offset: read.offset, size: f.size, state: read.state, scannedAt: now });
          out.booked += b.booked;
          for (const k of Object.keys(b.skipped) as Array<keyof BookResult["skipped"]>) out.skipped[k] += b.skipped[k];
        })();
      } catch (e) {
        logOnce(f.path, `usage-log: ${f.path} was not booked (${(e as Error).message}); left for the next pass`);
        out.deferred++;
        continue;
      }
      out.read++;
      out.bytes += read.offset - from;
      budget -= read.offset - from;
    }
  }
  return out;
}

function logOnce(path: string, message: string) {
  const key = `${path}\n${message}`;
  if (reported.has(key)) return;
  reported.add(key);
  console.error(message);
}

/** The timer of the scan. Off where the daemon decides nothing (a work machine, a candidate). */
export function startUsageLog(sc: UsageLogScanDeps, everyMs: number): NodeJS.Timeout | null {
  if (decidesNothing(sc.cfg)) return null;
  const timer = setInterval(() => {
    try {
      const s = scanUsageLogs(sc);
      console.log(
        `usage-log: ${s.read} file(s) read (${s.bytes} bytes) at ${new Date().toISOString()}, ${s.booked} response(s) booked, skipped ${JSON.stringify(s.skipped)}, ${s.deferred} deferred`,
      );
    } catch (e) {
      console.error(`usage-log: scan failed: ${(e as Error).message}`);
    }
  }, everyMs);
  timer.unref();
  return timer;
}
