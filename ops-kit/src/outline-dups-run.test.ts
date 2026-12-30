// test-reads: ops-kit/outline/prompts/
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KitRun } from "./deps-check-io.ts";
import { fileDups } from "./outline-dups-file.ts";
import { judgeDups } from "./outline-dups-run.ts";
import type { Head, Summary } from "./outline-summary.ts";
import type { Ask } from "./outline.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const head = (n: number): Head => ({ id: `H${n}`, file: `ui/part${n}.tsx`, line: n, text: `文言${n}`, by: [{ name: `make${n}`, file: "core/make.ts", line: n }], own: [] });
const HEADS = Array.from({ length: 20 }, (_, i) => head(i + 1));
const SETTINGS = [1, 2].map((n) => ({ id: `S${n}`, key: `wait.limit${n}`, file: "settings.ts", line: n, doc: "How long." }));
const SUMMARY: Summary = { features: [], unsorted: [], info: [{ name: "待ち", what: "何が待つか。", output: 0, auto: "auto", heads: HEADS.slice(0, 19) }], loose: [HEADS[19]!], settings: new Map([[0, [SETTINGS[0]!]]]), otherSettings: [SETTINGS[1]!] };

const DIFFERENT = { verdict: "different-processing", sources: [], differences: [{ kind: "logic", text: "片方だけが閉じたものを数える", intended: null }], example: null, evidence: ["core/make.ts:1"] };
const APART = { verdict: "independent-overlap", combine: "separate", uses: [], howCombined: "別々に効く", surprise: null, evidence: ["settings.ts:1"] };

async function judge(groups: unknown, answer: (prompt: string) => string) {
  const stateDir = mkdtempSync(join(tmpdir(), "outline-dups-run."));
  made.push(stateDir);
  const calls: { prompt: string; code: boolean }[] = [];
  const ask: Ask = async (prompt, opts) => {
    calls.push({ prompt, code: opts?.code ?? false });
    return opts?.code ? answer(prompt) : JSON.stringify(Array.isArray(groups) ? { groups } : { outputGroups: [], settingGroups: [], ...(groups as object) });
  };
  const r = await judgeDups({ summary: SUMMARY, ask, stateDir, ref: "v1.2.0", sha: "abc1234", at: "2026-01-02T00:00:00Z", log: () => {} });
  return { ...r, calls, stateDir, latest: JSON.parse(readFileSync(join(stateDir, "dups", "latest.json"), "utf8")) };
}
const pair = (n: number) => ({ topic: `組${n}`, ids: [`H${n * 2 - 1}`, `H${n * 2}`] });

test("of nine groups the first eight are judged, each by one call that may read the code; file-dups files them by names made from the source", async () => {
  const r = await judge({ outputGroups: Array.from({ length: 9 }, (_, i) => pair(i + 1)) }, () => JSON.stringify(DIFFERENT));
  expect(r).toMatchObject({ judged: 8, failed: 0 });
  expect(r.calls.map((c) => c.code)).toEqual([false, ...Array(8).fill(true)]);
  expect(r.calls[1]!.prompt).toContain("core/make.ts:1 make1");
  const filed: string[] = [];
  const kit: KitRun = async (argv) => {
    if (argv[0] === "request") filed.push(readFileSync(argv[2]!, "utf8"));
    return { code: 0, out: argv[0] === "request" ? ">> 要望を作成: #7" : JSON.stringify({ items: [] }) };
  };
  expect(await fileDups({ stateDir: r.stateDir, kit, now: new Date(2026, 0, 2), out: () => {}, err: () => {} })).toBe(0);
  expect(filed[0]).toContain("- 出る所: ui/part1.tsx「文言1」・ui/part2.tsx「文言2」");
});

test("settings are judged by their own instructions; a group of one member is passed over", async () => {
  const r = await judge({ outputGroups: [{ topic: "1 つだけ", ids: ["H1", "H1"] }], settingGroups: [{ topic: "待つ長さ", ids: ["S1", "S2"] }] }, () => JSON.stringify(APART));
  expect(r.latest.results).toMatchObject([{ kind: "setting", members: ["wait.limit1 (settings.ts)", "wait.limit2 (settings.ts)"] }]);
  expect(r.calls.length).toBe(2);
});

test("broken: a judgement that does not read is named and the others are kept; a grouping with an id that is not in the list is asked once more, then named", async () => {
  const one = await judge({ outputGroups: [pair(1), pair(2)] }, (p) => (p.includes("組1") ? "no" : JSON.stringify(DIFFERENT)));
  expect(one).toMatchObject({ judged: 1, failed: 1 });
  expect(one.latest.failed[0].key).toBe("ui/part1.tsx「文言1」・ui/part2.tsx「文言2」");
  const unknown = await judge({ outputGroups: [{ topic: "x", ids: ["H1", "H99"] }] }, () => "");
  expect(unknown.calls.length).toBe(2);
  expect(unknown.latest).toMatchObject({ results: [], failed: [{ key: "group" }] });
  expect(unknown.latest.failed[0].reason).toContain("H99");
  // an answer that names its lists differently says nothing about duplicates: it is a failure, not "none"
  const shape = await judge([pair(1)], () => "");
  expect(shape).toMatchObject({ judged: 0, failed: 1 });
});
