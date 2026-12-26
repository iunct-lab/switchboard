import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BacklogItem } from "@switchboard/protocol";
import { DerivedRows } from "./components/BacklogDerived.tsx";
import { derivedRows } from "./backlogView.ts";

const item = (number: number, total: number, done: number, answerLeft = false): BacklogItem =>
  ({ number, type: "request", stage: "derived", pbis: { total, done, answerLeft } }) as BacklogItem;
const numbers = (items: BacklogItem[]) => items.map((i) => i.number);
const html = (items: BacklogItem[]) => renderToStaticMarkup(createElement(DerivedRows, { items, row: (i: BacklogItem) => createElement("div", { key: i.number, "data-n": i.number }) }));
const rowNumbers = (h: string) => [...h.matchAll(/data-n="(\d+)"/g)].map((m) => Number(m[1]));

describe("requests with PBIs", () => {
  test("an answer left comes first, then all PBIs closed; each group keeps the order given; no derived PBI here is not all closed", () => {
    const { look, rest } = derivedRows([item(1, 2, 2), item(2, 3, 1), item(3, 1, 0, true), item(4, 0, 0), item(5, 1, 1), item(6, 2, 2, true)]);
    expect(numbers(look)).toEqual([3, 6, 1, 5]);
    expect(numbers(rest)).toEqual([2, 4]);
  });

  test("of 49 rows the two to look at are outside <details>, the other 47 inside under their count", () => {
    const items = Array.from({ length: 47 }, (_, n) => item(100 + n, 2, 1));
    items.splice(10, 0, item(1, 1, 1));
    items.splice(30, 0, item(2, 4, 0, true));
    const h = html(items);
    const at = h.indexOf("<details");
    expect(rowNumbers(h.slice(0, at))).toEqual([2, 1]);
    expect(rowNumbers(h.slice(at))).toEqual(Array.from({ length: 47 }, (_, n) => 100 + n));
    expect(h.slice(at)).toContain("PBI が進行中 47 件</summary>");
    expect(h).not.toContain("<details open");
  });

  test("nothing to fold, no <details>; nothing to look at, the folded count still shows", () => {
    expect(html([item(1, 1, 1)])).not.toContain("<details");
    expect(html([item(2, 2, 1)])).toContain("PBI が進行中 1 件</summary>");
  });
});
