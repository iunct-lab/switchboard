// test-reads: none
import { expect, test } from "bun:test";
import { renderOutline } from "./outline-render.ts";
import type { Change } from "./outline-summary.ts";

test("a feature names the five outputs most of its changes touched, and the number of the rest", () => {
  const change = (n: number, outputs: number[]): Change => ({ hash: `${n}`, subject: `feat: ${n}`, mayAdd: true, outputs, leftOut: false });
  const changes = [change(1, [0, 1, 2, 3, 4, 5, 6]), change(2, [6]), change(3, [6, 5])];
  const outputs = Array.from({ length: 7 }, (_, i) => ({ name: `出力${i}`, what: "", auto: "auto" as const, where: ["画面"], files: [`${i}.ts`] }));
  const html = renderOutline({
    title: "t", at: "", name: "v2", sha: "a", since: "v1", version: { all: 7, files: [], leftOut: [] }, placement: { outputs, base: [], unknown: [] }, changes, added: new Set(), timers: [],
    summary: { features: [{ name: "F", what: "", changes }], unsorted: [], info: [], loose: [], settings: new Map(), otherSettings: [] },
  });
  const line = /関わるアウトプット: (.*?)<\/div>/.exec(html)![1]!.replace(/<[^>]+>/g, "");
  expect(line).toBe("出力6、出力5、出力0、出力1、出力2、ほか 2");
});
