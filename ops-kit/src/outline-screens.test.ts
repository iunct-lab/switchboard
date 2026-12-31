// test-reads: none
import { expect, test } from "bun:test";
import { OutlineDetails } from "./outline-details.ts";
import { framesOf, headKey, partsOf, pickFrames, screenSvg } from "./outline-screens.ts";

const screensOf = (screens: unknown[]) => OutlineDetails.parse({ screens }).screens;
const head = (line: number, text: string, when?: string) => ({ line, text, ...(when ? { when } : {}) });
const part = (name: string, line: number, end: number, ...uses: [file: string, name: string, line: number][]) => ({ name, line, end, uses: uses.map(([file, name, line]) => ({ file, name, line })) });

/** `App` places `Home` and `Settings`; `Home` places `List` between two of its wordings, and `List` places `Row`. `Side` is of the same file as `Home`. */
const SCREENS = screensOf([
  { file: "ui/App.tsx", heads: [head(2, "題")], parts: [part("App", 1, 10, ["ui/Home.tsx", "Home", 3], ["ui/Home.tsx", "Settings", 4])] },
  {
    file: "ui/Home.tsx",
    heads: [head(2, "上の見出し"), head(8, "下の見出し"), head(12, "設定の見出し"), head(22, "別の部品の文言")],
    actions: [{ line: 3, text: "開く" }],
    parts: [part("Home", 1, 9, ["ui/List.tsx", "List", 5]), part("Settings", 11, 19, ["ui/List.tsx", "Row", 13]), part("Side", 21, 29)],
  },
  { file: "ui/List.tsx", heads: [head(2, "一覧の見出し", "rows.length > 0"), head(12, "行の見出し")], parts: [part("List", 1, 9, ["ui/List.tsx", "Row", 3]), part("Row", 11, 19)] },
]);
const key = (file: string, line: number, text: string) => headKey({ file, line, text });
const names = (xs: { part: { name: string }; whole: boolean }[]) => xs.map((f) => `${f.part.name}${f.whole ? "" : "（名前だけ）"}`);
const texts = (svg: string) => [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]!);

test("the frames are the parts nothing places, with their children as names, and what those place, with all that is inside", () => {
  const frames = framesOf(partsOf(SCREENS));
  expect(names(frames)).toEqual(["App（名前だけ）", "Home", "Settings", "Side（名前だけ）"]);
  const home = frames[1]!;
  expect(home.keys.has(key("ui/List.tsx", 12, "行の見出し"))).toBe(true);
  expect(frames[0]!.keys.has(key("ui/Home.tsx", 2, "上の見出し"))).toBe(false);
});

test("the frames are picked by the marks they add, the smaller one of two that add the same, and the rest that holds one is named", () => {
  const frames = framesOf(partsOf(SCREENS));
  // both Home and Settings hold Row; Settings is the smaller
  const one = pickFrames(frames, [key("ui/List.tsx", 12, "行の見出し")]);
  expect(names(one.picked)).toEqual(["Settings"]);
  expect(one.others).toEqual(["Home"]);
  const two = pickFrames(frames, [key("ui/List.tsx", 12, "行の見出し"), key("ui/Home.tsx", 2, "上の見出し"), key("ui/App.tsx", 2, "題")]);
  expect(names(two.picked)).toEqual(["Home", "App（名前だけ）"]);
  expect(two.others).toEqual(["Settings"]);
});

test("a child is drawn inside its parent where it is placed; one with no mark is a line of its name, and a run of them is one line", () => {
  const frames = framesOf(partsOf(SCREENS));
  const svg = screenSvg(frames[1]!, new Map([[key("ui/Home.tsx", 2, "上の見出し"), [1]], [key("ui/List.tsx", 2, "一覧の見出し"), [2, 3]]]));
  // List is a box between the two wordings of Home; Row, with no mark, is its name
  expect(texts(svg)).toEqual(["Home　Home.tsx", "1", "上の見出し", "開く", "List", "2,3", "一覧の見出し", "条件: rows.length &gt; 0", "▸ Row", "下の見出し"]);
  const boxes = [...svg.matchAll(/<rect class="part[^"]*" x="(\d+)" y="(\d+)" width="(\d+)" height="(\d+)"/g)].map((m) => m.slice(1).map(Number) as [number, number, number, number]);
  const y = (text: string) => Number(new RegExp(`<text[^>]* y="(\\d+)"[^>]*>${text}<`).exec(svg)![1]);
  expect(boxes.length).toBe(2);
  const [outer, inner] = boxes as [(typeof boxes)[number], (typeof boxes)[number]];
  expect(inner[0]).toBeGreaterThan(outer[0]);
  expect(inner[0] + inner[2]).toBeLessThan(outer[0] + outer[2]);
  expect(inner[1]).toBeGreaterThan(y("開く"));
  expect(inner[1] + inner[3]).toBeLessThan(y("下の見出し"));

  const folded = screenSvg(framesOf(partsOf(screensOf([{ file: "a.tsx", heads: [head(9, "後")], parts: [part("A", 1, 9, ["a.tsx", "B", 2], ["a.tsx", "C", 3]), part("B", 11, 12), part("C", 13, 14)] }])))[0]!, new Map());
  expect(texts(folded)).toEqual(["A　a.tsx", "▸ B・C", "後"]);
});

test("parts placed in a ring are each drawn once, and a ring nothing places still has a frame", () => {
  const ring = screensOf([{ file: "r.tsx", heads: [head(2, "甲"), head(12, "乙")], parts: [part("A", 1, 9, ["r.tsx", "B", 3]), part("B", 11, 19, ["r.tsx", "A", 13], ["r.tsx", "B", 14])] }]);
  const frames = framesOf(partsOf(ring));
  expect(names(frames)).toEqual(["A（名前だけ）", "B"]);
  const svg = screenSvg(frames[1]!, new Map([[key("r.tsx", 2, "甲"), [1]], [key("r.tsx", 12, "乙"), [2]]]));
  expect(texts(svg)).toEqual(["B　r.tsx", "2", "乙", "A", "1", "甲", "▸ B", "▸ B"]);
});

test("with no parts in the details, each file is one flat frame; a long wording is cut to the width, and every value is escaped", () => {
  const flat = screensOf([{ file: "ui/list.tsx", heads: [head(1, "<待ち>"), head(2, "あ".repeat(100))], actions: [{ line: 3, text: "B".repeat(100) }] }, { file: "ui/other.tsx", heads: [] }]);
  const frames = framesOf(partsOf(flat));
  expect(names(frames)).toEqual(["list.tsx（名前だけ）", "other.tsx（名前だけ）"]);
  const [name, escaped, long, button] = texts(screenSvg(frames[0]!, new Map()));
  expect([name, escaped]).toEqual(["list.tsx", "&lt;待ち&gt;"]);
  // a full-width letter and a capital count as two of the units a small letter counts as one
  for (const cut of [long!, button!]) {
    expect(cut.endsWith("…")).toBe(true);
    expect(cut.length).toBeLessThan(30);
  }
});
