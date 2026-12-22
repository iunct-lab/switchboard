// test-reads: ops-kit/src/fixtures/outline/dups/
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type DupResult, parseVerdict, raisedPairs } from "./outline-dups.ts";

const dir = join(import.meta.dir, "fixtures/outline/dups");
const fixture = JSON.parse(readFileSync(join(dir, "verdicts.json"), "utf8")) as { output: Record<string, unknown>[]; setting: Record<string, unknown>[] };

const read = (): DupResult[] =>
  (["output", "setting"] as const).flatMap((kind) =>
    fixture[kind].map((v, i) => {
      const r = parseVerdict(kind, `Here is the answer.\n${JSON.stringify(v)}\n`);
      if (!r.ok) throw new Error(`${kind} ${i}: ${r.reason}`);
      return { kind, topic: `${kind} ${i}`, members: [], verdict: r.verdict } as DupResult;
    }),
  );

test("verdict: each kind of judgement reads with its kind and its path:line evidence", () => {
  const results = read();
  expect(results.map((r) => `${r.kind} ${r.verdict.verdict}`)).toEqual([
    "output shared",
    "output same-source-different-view",
    "output record-copy",
    "output different-processing",
    "output not-same",
    "output unknown",
    "setting layered",
    "setting different-targets",
    "setting independent-overlap",
    "setting unused",
    "setting unknown",
  ]);
  expect(results[3]!.verdict.evidence).toEqual(["src/list.ts:12", "scripts/report.ts:8"]);
  expect(results[8]!.verdict.evidence).toEqual(["src/run.ts:5", "src/queue.ts:9"]);
});

test("verdict: broken JSON, or evidence that is absent, empty or not path:line, is a failure", () => {
  expect(parseVerdict("output", readFileSync(join(dir, "broken.txt"), "utf8")).ok).toBe(false);
  expect(parseVerdict("output", "no answer").ok).toBe(false);
  const good = fixture.output[3]!;
  const { evidence: _, ...without } = good;
  for (const bad of [without, { ...good, evidence: [] }, { ...good, evidence: ["src/list.ts"] }]) {
    expect(parseVerdict("output", JSON.stringify(bad))).toMatchObject({ ok: false, reason: expect.stringContaining("evidence") });
  }
  // A judgement of one kind does not read as the other.
  expect(parseVerdict("setting", JSON.stringify(good)).ok).toBe(false);
});

test("raised: different logic nobody says is meant, settings acting apart, and a setting nothing reads", () => {
  expect(raisedPairs(read()).map((r) => r.topic)).toEqual(["output 3", "setting 2", "setting 3"]);
});

test("raised: a setting nothing reads is raised when its answer names no reading function (null)", () => {
  const unused = fixture.setting.find((v) => v.verdict === "unused")!;
  const uses = (unused.uses as { key: string }[]).map((u) => ({ ...u, usedBy: null }));
  const r = parseVerdict("setting", JSON.stringify({ ...unused, uses }));
  if (!r.ok) throw new Error(r.reason);
  expect(r.verdict.uses.map((u) => u.usedBy)).toEqual(uses.map(() => ""));
  expect(raisedPairs([{ kind: "setting", topic: "t", members: [], verdict: r.verdict }])).toHaveLength(1);
});
