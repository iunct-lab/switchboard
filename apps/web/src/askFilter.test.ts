import { describe, expect, test } from "bun:test";
import type { Ask } from "@switchboard/protocol";
import { applyAskFilter, ASK_FACETS, ASK_FILTER_KEY } from "./askFilter.ts";
import { loadFacets } from "./facetFilter.ts";
import { panels } from "./i18n/panels.ts";
import { task } from "./i18n/task.ts";

const HOUR = 3_600_000;
const NOW = 1_000 * 24 * HOUR;

const ask = (over: Partial<Ask>): Ask => ({
  id: "a", kind: "decision", needs: "person", state: "open", at: NOW, changedAt: NOW, workspace: null, pbi: null, issue: null, task: null, reason: null, question: null, choices: [], questions: [], grants: [], grantHeads: [], grant: null, recommendation: null, next: null,
  source: { label: "記録", url: null, taskId: null }, route: "none", conditions: [], answers: [], place: null, blockers: [], resume: null, subject: null, policy: { scopes: [], note: null, defaults: null, applied: null, previous: null }, unblocks: [], waiting: [], priority: null, deferred: null, tier: "now", ...over,
} as Ask);

const KINDS = ["decision", "check", "confirmation", "stop", "wait", "notice"] as const;
const TIERS = ["now", "hands", "none"] as const;
const AGES = [2 * HOUR, 3 * 24 * HOUR, 30 * 24 * HOUR];
const blocked = [{ number: 1, title: "待つ PBI", url: "" }];
// 100 questions, a row each: the kind, the tier, the age and whether a PBI waits turn at different periods
const many = Array.from({ length: 100 }, (_, i) => {
  const kind = KINDS[i % 6]!;
  return ask({
    id: `q${i}`, kind, tier: TIERS[i % 3]!, at: NOW - AGES[Math.floor(i / 3) % 3]!,
    pbi: { number: 1000 + i, title: `題 ${i}`, url: "" }, question: `問いの文 ${i}`,
    ...(kind === "wait" ? { wait: { kind: "depends" as const, key: `pr#${i}` } } : {}),
    ...(i % 4 === 0 ? { unblocks: blocked } : i % 7 === 0 ? { waiting: blocked } : {}),
  });
});
const index = (asks: Ask[]) => asks.map((a) => Number(a.id.slice(1)));
const where = (holds: (i: number) => boolean) => index(many).filter(holds);
const apply = (filter: Record<string, string[]>, q = "", asks = many) => index(applyAskFilter(asks, filter, q, NOW));
const ageOf = (i: number) => Math.floor(i / 3) % 3;

describe("100 questions", () => {
  test("nothing picked and nothing searched leaves all of them", () => {
    expect(apply({})).toEqual(index(many));
  });

  test("tier, kind, a waiting PBI and the age each narrow", () => {
    expect(apply({ tier: ["hands"] })).toEqual(where((i) => i % 3 === 1));
    KINDS.forEach((kind, k) => {
      expect(apply({ kind: [kind === "wait" ? "overwait" : kind] }), kind).toEqual(where((i) => i % 6 === k));
    });
    expect(apply({ impact: ["waiting"] })).toEqual(where((i) => i % 4 === 0 || i % 7 === 0));
    expect(apply({ age: ["day"] })).toEqual(where((i) => ageOf(i) === 0));
    expect(apply({ age: ["week"] })).toEqual(where((i) => ageOf(i) <= 1));
    expect(apply({ age: ["older"] })).toEqual(where((i) => ageOf(i) === 2));
  });

  test("values of one facet are either, facets are both", () => {
    expect(apply({ tier: ["now", "none"] })).toEqual(where((i) => i % 3 !== 1));
    expect(apply({ tier: ["hands"], impact: ["waiting"], age: ["day", "older"] })).toEqual(where((i) => i % 3 === 1 && (i % 4 === 0 || i % 7 === 0) && ageOf(i) !== 1));
  });

  test("the search reads the title, the words asked and the number, and holds with the facets", () => {
    expect(apply({}, "題 42")).toEqual([42]);
    expect(apply({}, "  問いの文 99 ")).toEqual([99]);
    expect(apply({}, "#1057")).toEqual([57]);
    expect(apply({ tier: ["hands"] }, "#1057")).toEqual([]);
    expect(apply({}, "どこにもない")).toEqual([]);
  });
});

test("a row is left or out as a whole: each facet holds by one of its questions, its tier is the frontmost open one", () => {
  const pbi = { number: 7, title: "PBI", url: "" };
  const row = [ask({ id: "q1", pbi, tier: "hands", kind: "confirmation" }), ask({ id: "q2", pbi, tier: "now", kind: "decision" })];
  expect(apply({ kind: ["confirmation"] }, "", row)).toEqual([1, 2]);
  expect(apply({ tier: ["now"], kind: ["confirmation"] }, "", row)).toEqual([1, 2]);
  expect(apply({ tier: ["hands"] }, "", row)).toEqual([]);
});

test("in a group drawn as a card per question, a question is not kept by another of its PBI", () => {
  const pbi = { number: 7, title: "PBI", url: "" };
  const done = [ask({ id: "q1", pbi, kind: "decision", state: "answered" }), ask({ id: "q2", pbi, kind: "stop", state: "resolved" })];
  expect(index(applyAskFilter(done, { kind: ["stop"] }, "", NOW, undefined, false))).toEqual([2]);
});

test("a wait past its limit that is answered on a card of its own is a line of its own, not part of its PBI's row", () => {
  const pbi = { number: 7, title: "PBI", url: "" };
  const wait = ask({ id: "q1", pbi, tier: "hands", kind: "wait", answers: ["choice"], choices: ["止める", "待ち続ける"], wait: { kind: "depends", key: "pr#1" } });
  const other = ask({ id: "q2", pbi, tier: "now" });
  expect(apply({ tier: ["hands"] }, "", [wait, other])).toEqual([1]);
});

describe("never hidden", () => {
  const conditions: Array<[Record<string, string[]>, string]> = [
    ...ASK_FACETS.flatMap((f) => f.options.map((o): [Record<string, string[]>, string] => [{ [f.key]: [o.value] }, ""])),
    [Object.fromEntries(ASK_FACETS.map((f) => [f.key, [f.options.at(-1)!.value]])), "どこにもない"],
    [{}, "どこにもない"],
  ];
  const grants: Partial<Ask>[] = [
    { grant: "PR #1 をマージしてよい" },
    { grants: [null, "送ってよい"] },
    { reason: "permission: ランナーが断った" },
    { choices: ["A: 進める — 許可: PR #1 をマージしてよい"] },
    { questions: [{ header: null, question: "続けるか", options: [{ label: "はい", description: "影響: 進む — 許可: 送ってよい" }], multiSelect: false }] },
  ];
  const held = [ask({ id: "q200", kind: "approval", tier: "now" }), ...grants.map((g, i) => ask({ id: `q${201 + i}`, pbi: { number: 2000 + i, title: "許可", url: "" }, kind: "stop", ...g }))];

  test("a tool approval and every question with a permission to give stay under any condition and any search", () => {
    for (const [filter, q] of conditions) {
      const left = apply(filter, q, [...many, ...held]);
      for (const a of held) expect(left, `${a.id} under ${JSON.stringify(filter)} ${q}`).toContain(Number(a.id.slice(1)));
    }
  });

  test("a held one is still asking; one answered or resolved asks for nothing and is narrowed as any other", () => {
    const of = (state: Ask["state"]) => [ask({ id: "q1", kind: "approval", state }), ask({ id: "q2", kind: "stop", state, grant: "送ってよい" })];
    expect(apply({}, "どこにもない", of("held"))).toEqual([1, 2]);
    expect(apply({}, "どこにもない", of("answered"))).toEqual([]);
    expect(apply({}, "どこにもない", of("resolved"))).toEqual([]);
  });

  test("the row of a permission question stays whole", () => {
    const pbi = { number: 7, title: "PBI", url: "" };
    expect(apply({ tier: ["hands"] }, "", [ask({ id: "q1", pbi }), ask({ id: "q2", pbi, grant: "送ってよい" })])).toEqual([1, 2]);
  });

  test("what the caller keeps (answered here) stays", () => {
    expect(index(applyAskFilter(many, { tier: ["hands"] }, "", NOW, (a) => a.id === "q0"))).toEqual([0, ...where((i) => i % 3 === 1)]);
  });
});

test("the kept filter is its own key, and what can not be read is no condition", () => {
  const store = (v: string) => ({ getItem: (k: string) => (k === ASK_FILTER_KEY ? v : null) });
  expect(ASK_FILTER_KEY).toBe("switchboard.asks.filter");
  expect(loadFacets(store(JSON.stringify({ tier: ["hands"], kind: ["approval"] })), ASK_FILTER_KEY, ASK_FACETS)).toEqual({ tier: ["hands"] });
  expect(loadFacets(store("{"), ASK_FILTER_KEY, ASK_FACETS)).toEqual({});
});

test("ASK_FACETS: no two choices share a word, and none holds another (ja and en)", () => {
  const words = [panels.tierNow, panels.tierHands, panels.tierNone, task.kindDecision, task.kindCheck, task.kindConfirmation, task.kindStop, panels.kindOverWait, task.kindNotice, panels.impactWaiting, panels.ageDay, panels.ageWeek, panels.ageOlder];
  expect(ASK_FACETS.flatMap((f) => f.options.map((o) => o.label))).toEqual(words.map((w) => w.ja));
  for (const lang of ["ja", "en"] as const) {
    const said = words.map((w) => w[lang]);
    expect(new Set(said).size).toBe(said.length);
    for (const a of said) for (const b of said) if (a !== b) expect(a.includes(b), `${a} holds ${b}`).toBe(false);
  }
});
