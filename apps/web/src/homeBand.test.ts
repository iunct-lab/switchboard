import { expect, test } from "bun:test";
import type { Ask, LedgerSummary } from "@switchboard/protocol";
import { homeBand } from "./homeBand.ts";

const now = 1_800_000_000_000;
const hour = 3600_000;
const window = (over: Partial<LedgerSummary["quota"][number]>) => ({ runner: "claude", account: "a", window: "five_hour", utilization: 0.1, resetsAt: (now + hour) / 1000, ts: now - hour, ...over }) as LedgerSummary["quota"][number];
const ledger = (...quota: LedgerSummary["quota"]) => ({ todayUsd: 12.5, quota }) as LedgerSummary;

test("the band says today's cost, the fullest window and how many schedules are stuck", () => {
  const full = window({ runner: "codex", window: "seven_day", utilization: 0.7 });
  expect(homeBand(ledger(window({ utilization: 0.4 }), full, window({ utilization: 0.2 })), [], null, now)).toEqual({ todayUsd: 12.5, quota: full, stuck: 0, stalled: false, alert: false });
});

test("a window not reported for a day, or reset since it was reported, is not the fullest", () => {
  const live = window({ utilization: 0.2 });
  const old = window({ utilization: 0.99, ts: now - 25 * hour });
  const reset = window({ utilization: 0.98, resetsAt: (now - 1000) / 1000 });
  expect(homeBand(ledger(old, reset, live), [], null, now).quota).toBe(live);
  expect(homeBand(ledger(old, reset), [], null, now).quota).toBeNull();
  // a reset time the runner did not say is not a reset
  const unknown = window({ utilization: 0.3, resetsAt: 0 });
  expect(homeBand(ledger(live, unknown), [], null, now).quota).toBe(unknown);
});

test("a stuck schedule or a stalled queue makes the band stand out; an unread ledger says no cost", () => {
  expect(homeBand(null, [], null, now)).toEqual({ todayUsd: null, quota: null, stuck: 0, stalled: false, alert: false });
  expect(homeBand(null, [{}, {}], null, now)).toMatchObject({ stuck: 2, alert: true });
  expect(homeBand(null, [], { id: "stall" } as Ask, now)).toMatchObject({ stuck: 0, stalled: true, alert: true });
});
