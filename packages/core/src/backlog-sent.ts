import type { Db } from "./db.ts";
import { ANSWER_HEADING, WITHDRAWAL_HEADING } from "./backlog-comments.ts";

const DAY_MS = 24 * 3600 * 1000;
const SENT_KEEP_DAYS = 7;

/** How long a sent backlog operation is kept whole: 7 days, or `SWITCHBOARD_BACKLOG_SENT_KEEP_DAYS` when it is a positive number. */
export const backlogSentKeepMs = (env: Record<string, string | undefined> = process.env): number => {
  const days = Number(env.SWITCHBOARD_BACKLOG_SENT_KEEP_DAYS);
  return (Number.isFinite(days) && days > 0 ? days : SENT_KEEP_DAYS) * DAY_MS;
};

/**
 * Shrinks the sent operations once now and then every day (Db.shrinkSentBacklogOperations). A failed run is one log line and
 * is tried again at the next time; it stops nothing. Returns the stop.
 */
export const startSentShrink = (db: Pick<Db, "shrinkSentBacklogOperations">, env: Record<string, string | undefined> = process.env): (() => void) => {
  const run = () => {
    try {
      const { deleted, shrunk } = db.shrinkSentBacklogOperations(Date.now() - backlogSentKeepMs(env), [ANSWER_HEADING, WITHDRAWAL_HEADING]);
      if (deleted + shrunk >= 1) console.log(`[backlog] shrank ${shrunk} sent operations, deleted ${deleted}`);
    } catch (e) {
      console.error(`[backlog] shrinking sent operations failed: ${String((e as Error)?.message ?? e)}`);
    }
  };
  run();
  const timer = setInterval(run, DAY_MS);
  timer.unref();
  return () => clearInterval(timer);
};
