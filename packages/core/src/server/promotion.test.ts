import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { latestOfSource } from "./promotion.ts";
import type { ServerContext } from "./context.ts";

const MIN = 60_000;
const T0 = new Date("2026-01-01T00:00:00Z").getTime();
beforeEach(() => setSystemTime(T0));
afterEach(() => setSystemTime());

const harness = (answer: { tag: string; sha: string; newer: boolean } | null, keepMs?: number) => {
  let asked = 0;
  const sc = {
    sourceLatest: null,
    askRescue: async () => { asked++; return answer ? Response.json(answer) : new Response("no", { status: 502 }); },
    opts: { sourceLatestKeepMs: keepMs },
  } as unknown as Pick<ServerContext, "sourceLatest" | "askRescue" | "opts">;
  return { sc, asked: () => asked };
};
const askedAfter = async (h: ReturnType<typeof harness>, ms: number) => {
  setSystemTime(T0);
  await latestOfSource(h.sc, "src");
  const before = h.asked();
  setSystemTime(T0 + ms);
  await latestOfSource(h.sc, "src");
  return h.asked() - before;
};

test("latestOfSource keeps an answer with a value for 10 minutes", async () => {
  const v = { tag: "v1", sha: "a", newer: true };
  expect(await askedAfter(harness(v), 10 * MIN - 1)).toBe(0);
  expect(await askedAfter(harness(v), 10 * MIN)).toBe(1);
});

test("latestOfSource keeps an answer with none for 5 minutes", async () => {
  expect(await askedAfter(harness(null), 5 * MIN - 1)).toBe(0);
  expect(await askedAfter(harness(null), 5 * MIN)).toBe(1);
});

test("latestOfSource's keep option overrides both times", async () => {
  const v = { tag: "v1", sha: "a", newer: true };
  expect(await askedAfter(harness(v, 1000), 999)).toBe(0);
  expect(await askedAfter(harness(v, 1000), 1000)).toBe(1);
  expect(await askedAfter(harness(null, 1000), 1000)).toBe(1);
});
