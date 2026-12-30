// test-reads: none
import { expect, test } from "bun:test";
import { placementOf, sortOut } from "./outline-place.ts";

const FILES = ["a.ts", "b.ts", "c.ts", "d.ts"];
const output = (name: string, files: (number | string)[]) => ({ name, what: "x", auto: "auto", where: ["画面"], files });

test("placementOf: a range is read, a file named twice stays in its first place, a number of no file is passed over, and an output with no file is dropped", () => {
  const p = placementOf(FILES, { outputs: [output("A", ["1-2"]), output("B", [2, 99])], base: [{ what: "土台", files: ["3"] }], unknown: [4] });
  expect(p.outputs.map((o) => [o.name, o.files])).toEqual([["A", ["a.ts", "b.ts"]]]);
  expect(p.base).toEqual([{ what: "土台", files: ["c.ts"] }]);
  expect(p.unknown).toEqual(["d.ts"]);
});

test("placementOf: a file with no place, and two outputs of one name, are errors that name them", () => {
  expect(() => placementOf(FILES, { outputs: [output("A", ["1-3"])] })).toThrow("d.ts");
  expect(() => placementOf(FILES, { outputs: [output("A", ["1-3"]), output("A", [4])] })).toThrow("同じ名前のアウトプットがある: A");
});

test("sortOut: the first rule that matches counts a file; what no rule names stays", () => {
  const v = sortOut(["a.ts", "a.test.ts", "docs/a.md", "docs/a.test.ts"], [{ name: "tests", pattern: "\\.test\\." }, { name: "documents", pattern: "^docs/" }]);
  expect(v).toEqual({ all: 4, files: ["a.ts"], leftOut: [{ name: "tests", count: 2 }, { name: "documents", count: 1 }] });
});
