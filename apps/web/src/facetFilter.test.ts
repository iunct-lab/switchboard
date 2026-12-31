import { expect, test } from "bun:test";
import { applyFacets, facetChips, loadFacets, saveFacets, toggleFacet, type Facet } from "./facetFilter.ts";

type Row = { color: string; size: number; gone: boolean };
const facets: Facet<Row, { big: number }>[] = [
  { key: "color", label: "色", options: [{ value: "red", label: "赤" }, { value: "blue", label: "青" }], match: (r, v) => r.color === v },
  { key: "size", label: "大きさ", options: [{ value: "big", label: "大" }], match: (r, _, c) => r.size >= c.big },
  { key: "gone", label: "消えたもの", options: [{ value: "gone", label: "消えた" }], match: (r) => r.gone, whenEmpty: (r) => !r.gone },
];
const rows: Row[] = [
  { color: "red", size: 1, gone: false },
  { color: "blue", size: 9, gone: false },
  { color: "green", size: 9, gone: false },
  { color: "red", size: 9, gone: true },
];
const apply = (filter: Record<string, string[]>) => applyFacets(rows, filter, { big: 5 }, facets).map((r) => rows.indexOf(r));

test("values of one facet are either, facets are both, and a facet with none picked holds by whenEmpty", () => {
  expect(apply({})).toEqual([0, 1, 2]);
  expect(apply({ color: ["red", "blue"] })).toEqual([0, 1]);
  expect(apply({ color: ["red", "blue"], size: ["big"] })).toEqual([1]);
  expect(apply({ color: ["red"], gone: ["gone"] })).toEqual([3]);
});

test("a value is picked and unpicked, shown as a chip in the table's order, and a facet with none is absent", () => {
  const two = toggleFacet(toggleFacet({}, "size", "big"), "color", "red");
  expect(facetChips(two, facets)).toEqual([{ facet: "color", value: "red", label: "赤" }, { facet: "size", value: "big", label: "大" }]);
  expect(toggleFacet(two, "size", "big")).toEqual({ color: ["red"] });
});

test("the filter is kept under the given key and read back; what is not in the table is dropped, and none keeps nothing", () => {
  const kept = new Map<string, string>();
  const store = { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) };
  saveFacets(store, "a", { color: ["red"] });
  expect(loadFacets(store, "a", facets)).toEqual({ color: ["red"] });
  expect(loadFacets(store, "b", facets)).toEqual({});
  kept.set("a", JSON.stringify({ color: ["pink", "blue"], nothing: ["x"] }));
  expect(loadFacets(store, "a", facets)).toEqual({ color: ["blue"] });
  kept.set("a", "{broken");
  expect(loadFacets(store, "a", facets)).toEqual({});
  saveFacets(store, "a", {});
  expect(kept.has("a")).toBe(false);
  expect(loadFacets(undefined, "a", facets)).toEqual({});
});
