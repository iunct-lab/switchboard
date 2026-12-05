import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JobKind, StopRecord } from "@switchboard/protocol";
import { Db } from "./db.ts";
import { markUsual, SLOW_FACTOR, usualOf, usualWaits } from "./wait-usual.ts";
import { WAIT_KEPT_ACTION, waitAnswerAction } from "./waits.ts";

const NOW = Date.parse("2026-12-05T12:00:00Z");
const DAY = 86_400_000;
const MIN = 60_000;

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "sb-wait-usual-"));
  db = new Db(join(dir, "t.db"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A job of `kind` that ran `ms` and ended `endedAgo` before NOW. */
const job = (kind: JobKind, ms: number, endedAgo = 1000, status: "pass" | "fail" | "aborted" = "pass") => {
  const endedAt = NOW - endedAgo;
  const j = db.insertJob({ kind, taskId: "tk", pr: 1, runner: null, cwd: "/w", startedAt: endedAt - ms, repo: "o/r", head: null, as: null, kinds: [] });
  db.finishJob(j.id, { status, exitCode: 0, summary: "", endedAt });
  return j;
};
/** A job of `kind` that started `ago` before NOW and has not ended. */
const running = (kind: JobKind, ago = 1000) => db.insertJob({ kind, taskId: "tk", pr: 1, runner: null, cwd: "/w", startedAt: NOW - ago, repo: "o/r", head: null, as: null, kinds: [] });
/** `n` jobs that ran 1..n minutes, the newest first by their end. */
const jobs = (kind: JobKind, n: number, endedAgo = (i: number) => (i + 1) * 1000) => Array.from({ length: n }, (_, i) => job(kind, (i + 1) * MIN, endedAgo(i)));

const stopRec = (over: Partial<StopRecord>): StopRecord => ({ id: "tk/s1", work: { workspaceId: null, issue: null, taskId: "tk" }, op: "promote", target: "", reason: "depends", evidence: "", safety: "unknown", conditions: [], answer: null, actions: [], state: "waiting", at: NOW, ...over });

describe("usualOf", () => {
  test("fewer than 20 records say nothing; from 20, the median and the nearest-rank 90th percentile", () => {
    expect(usualOf(Array.from({ length: 19 }, (_, i) => i + 1))).toBeNull();
    expect(usualOf(Array.from({ length: 20 }, (_, i) => i + 1))).toEqual({ medianMs: 10.5, p90Ms: 18, n: 20 });
    expect(usualOf([...Array.from({ length: 20 }, () => 5), 100])).toEqual({ medianMs: 5, p90Ms: 5, n: 21 });
  });
});

describe("usualWaits", () => {
  test("a kind with 19 ended jobs is not returned, with 20 it is", () => {
    jobs("review", 19);
    jobs("local-ci", 20);
    const u = usualWaits(db, NOW);
    expect(u.has("review")).toBe(false);
    expect(u.get("local-ci")).toEqual({ medianMs: 10.5 * MIN, p90Ms: 18 * MIN, n: 20 });
  });

  test("only the newest 50 count, and only those that ended within 30 days; aborted and running ones do not", () => {
    // 50 new ones of 1 minute, 10 older ones of 99 minutes: the old ones are cut by the 50
    for (let i = 0; i < 50; i++) job("review", MIN, 1000 + i);
    for (let i = 0; i < 10; i++) job("review", 99 * MIN, 5 * DAY + i);
    // 25 ones of 7 minutes that ended 31 days ago, and an aborted and a running job
    for (let i = 0; i < 25; i++) job("gate", 7 * MIN, 31 * DAY + i);
    job("gate", 7 * MIN, 1000, "aborted");
    db.insertJob({ kind: "gate", taskId: "tk", pr: 1, runner: null, cwd: "/w", startedAt: NOW - 1000, repo: "o/r", head: null, as: null, kinds: [] });
    const u = usualWaits(db, NOW);
    expect(u.get("review")).toEqual({ medianMs: MIN, p90Ms: MIN, n: 50 });
    expect(u.has("gate")).toBe(false);
  });

  test("a promotion's wait is from the stop's first record with the condition unmet to the record that met it", () => {
    const key = "promoted#" + "a".repeat(40);
    for (let i = 0; i < 20; i++) {
      const at = NOW - (i + 1) * 3600_000;
      db.appendEvent("tk", { t: "stop.record", stop: stopRec({ id: `tk/p${i}`, conditions: [{ key, value: "open", met: false }], at }) });
      db.appendEvent("tk", { t: "stop.record", stop: stopRec({ id: `tk/p${i}`, conditions: [{ key, value: "open", met: true }], state: "resolved", at: at + (i + 1) * MIN }) });
    }
    // one that never met does not count
    db.appendEvent("tk", { t: "stop.record", stop: stopRec({ id: "tk/open", conditions: [{ key, value: "open", met: false }], at: NOW - 100 }) });
    expect(usualWaits(db, NOW).get("promotion")).toEqual({ medianMs: 10.5 * MIN, p90Ms: 18 * MIN, n: 20 });
  });
});

describe("markUsual", () => {
  const stats = () => new Map([["review", { medianMs: 10 * MIN, p90Ms: 30 * MIN, n: 40 }], ["promotion", { medianMs: 5 * MIN, p90Ms: 8 * MIN, n: 22 }]]);

  test("a job's wait is slow 3 times the 90th percentile after the job's own start; a kind without records, an ended job and a PR are not compared", () => {
    const j = running("review");
    const lo = running("tag-ci");
    const done = job("review", 0, 1000);
    const conditions = [{ key: `job#${j.id}`, met: false }, { key: `job#${lo.id}`, met: false }, { key: `job#${done.id}`, met: false }, { key: "pr#9", met: false }, { key: "job#99999", met: false }, { key: "issue#1", met: true }];
    expect(markUsual(db, stats, conditions, [])).toEqual([{ key: `job#${j.id}`, medianMs: 10 * MIN, since: j.startedAt, slowAt: j.startedAt + SLOW_FACTOR * 30 * MIN, n: 40, word: "見直し" }]);
  });

  test("a promotion's wait counts from the newest stop's first record naming it; the person's 待ち続ける after it is carried", () => {
    const key = "promoted#" + "b".repeat(40);
    const kept = { attempt: 1, at: NOW - 1000, what: waitAnswerAction(WAIT_KEPT_ACTION, `tk/p2:${key}`), ok: true };
    const records = [
      stopRec({ id: "tk/p1", conditions: [{ key, value: "open", met: false }], at: NOW - 9 * DAY }),
      stopRec({ id: "tk/p2", conditions: [{ key, value: "open", met: false }], at: NOW - 3 * 3600_000 }),
      stopRec({ id: "tk/p2", conditions: [{ key, value: "open", met: false }], actions: [kept], at: NOW - 1000 }),
    ];
    const [e] = markUsual(db, stats, [{ key, met: false }], records);
    expect(e).toEqual({ key, medianMs: 5 * MIN, since: NOW - 3 * 3600_000, slowAt: NOW - 3 * 3600_000 + SLOW_FACTOR * 8 * MIN, n: 22, word: "昇格", keptAt: NOW - 1000 });
  });

  test("a promotion's wait whose newest stop was resolved counts from the other stop still open; an answer from before a stop came back is not carried", () => {
    const key = "promoted#" + "c".repeat(40);
    const c = [{ key, value: "open", met: false }];
    const kept = (sid: string, at: number) => ({ attempt: 1, at, what: waitAnswerAction(WAIT_KEPT_ACTION, `${sid}:${key}`), ok: true });
    const records = [
      stopRec({ id: "tk/y", conditions: c, at: NOW - 9 * 3600_000 }),
      stopRec({ id: "tk/x", conditions: c, at: NOW - 5 * 3600_000 }),
      stopRec({ id: "tk/y", conditions: c, actions: [kept("tk/y", NOW - 4 * 3600_000)], at: NOW - 4 * 3600_000 }),
      stopRec({ id: "tk/y", conditions: c, state: "resolved", at: NOW - 3 * 3600_000 }),
    ];
    const [e] = markUsual(db, stats, [{ key, met: false }], records);
    expect(e).toEqual({ key, medianMs: 5 * MIN, since: NOW - 5 * 3600_000, slowAt: NOW - 5 * 3600_000 + SLOW_FACTOR * 8 * MIN, n: 22, word: "昇格" });
  });

  test("nothing is read for a stop with no job or promotion condition", () => {
    const never = () => {
      throw new Error("read");
    };
    expect(markUsual(db, never, [{ key: "pr#9", met: false }, { key: "after", met: false }], [])).toEqual([]);
  });
});
