import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HeavyHistoryEntry } from "../../../ops-kit/src/heavy.ts";
import { estimateDone, runKind, runVerdict, similarKind, typicalBySimilar, typicalByKind, typicalFor, verdict } from "./ops-resources.ts";

const MIN = 60_000;
const T0 = Date.parse("2026-11-03T10:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
// a finished run of `name` that took `min` minutes
const done = (name: string, min: number, exitCode: number | null = 0): HeavyHistoryEntry => ({ name, taskId: null, queuedAt: iso(T0), startedAt: iso(T0), endedAt: iso(T0 + min * MIN), exitCode });

test("same kind ignores numbers", () => {
  expect(runKind("local-ci 3314")).toBe(runKind("local-ci 3320"));
  expect(runKind("local-ci owner/repo#3314")).toBe("local-ci owner/repo##");
  expect(runKind("review codex")).not.toBe(runKind("review claude"));
  const t = typicalByKind([done("local-ci 3314", 10), done("local-ci 3320", 20), done("local-ci 3321", 30)]);
  expect(t.get(runKind("local-ci 9999"))).toEqual({ typicalMs: 20 * MIN, samples: 3 });
});

test("verdict: none under 3 runs, normal up to twice the median, long past it; failed runs are not counted", () => {
  // two successes and a failure that would make three: still none
  const two = typicalByKind([done("ci 1", 10), done("ci 2", 10), done("ci 3", 1, 1), done("ci 4", 1, null)]).get(runKind("ci 1"));
  expect(two).toEqual({ typicalMs: null, samples: 2 });
  expect(verdict(100 * MIN, two)).toBe("none");
  expect(verdict(100 * MIN, undefined)).toBe("none");
  // the median of 10, 12, 30 is 12 (the failed 1-minute runs would pull it to 10 or below)
  const three = typicalByKind([done("ci 1", 10), done("ci 2", 12), done("ci 3", 30), done("ci 4", 1, 1), done("ci 5", 1, 1)]).get(runKind("ci 1"));
  expect(three).toEqual({ typicalMs: 12 * MIN, samples: 3 });
  expect(verdict(24 * MIN, three)).toBe("normal"); // twice is still normal
  expect(verdict(24 * MIN + 1, three)).toBe("long");
  // an even count takes the mean of the two middle ones
  expect(typicalByKind([done("x", 10), done("x", 20), done("x", 30), done("x", 40)]).get("x")).toEqual({ typicalMs: 25 * MIN, samples: 4 });
});

test("eta: the last end when the waiting runs take the earliest free slot in their order; runs with no record are counted and left out", () => {
  const typical = typicalByKind([..."abc"].flatMap(() => [done("ci 1", 10), done("review codex", 20)]));
  const now = T0 + 4 * MIN;
  const running = [{ name: "ci 7", startedAt: iso(T0) }]; // 4 of its 10 minutes gone: 6 left
  const waiting = [
    { name: "review codex", queuedAt: iso(T0 + 1 * MIN) },
    { name: "ci 8", queuedAt: iso(T0 + 2 * MIN) },
  ];
  // one slot: 6 + 20 + 10
  expect(estimateDone(running, waiting, 1, typical, now)).toEqual({ etaMs: 36 * MIN, unknown: 0, similar: 0 });
  // two slots: the review starts at once (20), the ci after the running one (6 + 10)
  expect(estimateDone(running, waiting, 2, typical, now)).toEqual({ etaMs: 20 * MIN, unknown: 0, similar: 0 });
  // the waiting order is queuedAt's, not the list's
  expect(estimateDone([], [waiting[1]!, waiting[0]!], 2, typical, now)).toEqual({ etaMs: 20 * MIN, unknown: 0, similar: 0 });
  // a running one past its median has 0 left; one with no record, running or waiting, is counted and left out
  const late = [{ name: "ci 7", startedAt: iso(T0 - 60 * MIN) }, { name: "e2e chrome", startedAt: iso(T0) }];
  expect(estimateDone(late, [...waiting, { name: "new thing", queuedAt: iso(T0) }], 2, typical, now)).toEqual({ etaMs: 20 * MIN, unknown: 2, similar: 0 });
  // nothing running or waiting: no eta
  expect(estimateDone([], [], 1, typical, now)).toEqual({ etaMs: null, unknown: 0, similar: 0 });
  // a wait that takes no slot (memoryOnly) changes nothing, and alone it leaves no eta
  const beside = { name: "review codex", queuedAt: iso(T0), memoryOnly: true };
  expect(estimateDone(running, [beside, ...waiting], 1, typical, now)).toEqual({ etaMs: 36 * MIN, unknown: 0, similar: 0 });
  expect(estimateDone(late, [...waiting, { name: "new thing", queuedAt: iso(T0), memoryOnly: true }], 2, typical, now)).toEqual({ etaMs: 20 * MIN, unknown: 1, similar: 0 });
  expect(estimateDone([], [beside], 1, typical, now)).toEqual({ etaMs: null, unknown: 0, similar: 0 });
});

test("tag-ci: a tag-ci kind with 3 successes gets its median and a verdict", () => {
  const name = "tag-ci o/r";
  const typical = typicalByKind([done(name, 18), done(name, 20), done(name, 21), done(name, 1, null)]);
  expect(typical.get(runKind(name))).toEqual({ typicalMs: 20 * MIN, samples: 3 });
  expect(verdict(41 * MIN, typical.get(runKind(name)))).toBe("long");
  expect(verdict(39 * MIN, typical.get(runKind(name)))).toBe("normal");
});

test("similar: a run with no own kind's samples takes the median of its similar runs, not a verdict", () => {
  const kinds = typicalByKind([done("bun test ./a.test.ts", 1), done("bun test ./b.test.ts", 2)]);
  // the similar runs: successes of other `bun test` files (each file is its own kind, with fewer than 3 runs)
  const history = [done("bun test ./b.test.ts", 1), done("bun test ./c.test.ts", 3), done("bun test ./d.test.ts", 5), done("bun test ./e.test.ts", 2)];
  const similarKinds = typicalBySimilar(history);
  expect(similarKind("bun test ./x.test.ts")).toBe("bun test");
  // the median of 1, 2, 3, 5 minutes is 2.5
  expect(similarKinds.get("bun test")).toEqual({ typicalMs: 2.5 * MIN, samples: 4 });
  const got = typicalFor(kinds, similarKinds, "bun test ./x.test.ts");
  expect(got).toEqual({ typicalMs: 2.5 * MIN, samples: 4, similar: true });
  // its own kind has no median, so the verdict stays none however long it has run
  expect(verdict(100 * MIN, kinds.get(runKind("bun test ./x.test.ts")))).toBe("none");
  // an own kind with a median is not replaced by the similar runs
  const own = typicalByKind([done("bun test ./x.test.ts", 1), done("bun test ./x.test.ts", 1), done("bun test ./x.test.ts", 1)]);
  expect(typicalFor(own, similarKinds, "bun test ./x.test.ts")).toEqual({ typicalMs: 1 * MIN, samples: 3, similar: false });
});

test("estimateDone similar: the estimate includes similar runs; similar and unknown are counted", () => {
  const typical = typicalByKind([..."abc"].flatMap(() => [done("ci 1", 10)]));
  const similarKinds = typicalBySimilar([done("bun test ./a.test.ts", 4), done("bun test ./b.test.ts", 6), done("bun test ./c.test.ts", 8)]);
  const now = T0 + 2 * MIN;
  const running = [{ name: "bun test ./x.test.ts", startedAt: iso(T0) }]; // the similar median (6 min): 4 left
  const waiting = [{ name: "ci 9", queuedAt: iso(T0 + MIN) }, { name: "new thing", queuedAt: iso(T0 + MIN) }];
  // one slot: 4 (similar) + 10 (ci) and the new thing has neither: unknown
  expect(estimateDone(running, waiting, 1, typical, now, similarKinds)).toEqual({ etaMs: 14 * MIN, unknown: 1, similar: 1 });
  // without the similar map the same run is unknown and the eta is the ci's alone
  expect(estimateDone(running, waiting, 1, typical, now)).toEqual({ etaMs: 10 * MIN, unknown: 2, similar: 0 });
  // a waiting similar run counts too
  expect(estimateDone([], [{ name: "bun test ./y.test.ts", queuedAt: iso(T0) }], 1, typical, now, similarKinds)).toEqual({ etaMs: 6 * MIN, unknown: 0, similar: 1 });
});

test("runVerdict: a run is judged by the finished runs of its own kind in the history of its home, at the time given", () => {
  const home = mkdtempSync(join(tmpdir(), "switchboard-run-verdict-"));
  try {
    const state = join(home, ".local", "state", "ops-kit", "heavy");
    mkdirSync(state, { recursive: true });
    // three finished local-ci runs of 10 minutes: their median is 10, and past 20 minutes a run is long
    const entry = (name: string, min: number) => JSON.stringify({ name, taskId: null, queuedAt: iso(T0), startedAt: iso(T0), endedAt: iso(T0 + min * MIN), exitCode: 0 });
    writeFileSync(join(state, "history.jsonl"), `${[entry("local-ci 1", 10), entry("local-ci 2", 10), entry("local-ci 3", 10)].join("\n")}\n`);
    const run = { name: "local-ci 9", startedAt: iso(T0) };
    expect(runVerdict(home, run, T0 + 20 * MIN)).toBe("normal");
    expect(runVerdict(home, run, T0 + 20 * MIN + 1)).toBe("long");
    // a kind with no finished runs of its own is none, however long it has run
    expect(runVerdict(home, { name: "review codex", startedAt: iso(T0) }, T0 + 100 * MIN)).toBe("none");
    // no history at all is none
    expect(runVerdict(join(home, "none"), run, T0 + 100 * MIN)).toBe("none");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
