// test-reads: none
import { expect, test } from "bun:test";
import { OutlineDetails } from "./outline-details.ts";
import { renderOutline } from "./outline-render.ts";
import type { Change } from "./outline-summary.ts";

test("a feature names the five outputs most of its changes touched, and the number of the rest", () => {
  const change = (n: number, outputs: number[]): Change => ({ hash: `${n}`, subject: `feat: ${n}`, mayAdd: true, outputs, leftOut: false });
  const changes = [change(1, [0, 1, 2, 3, 4, 5, 6]), change(2, [6]), change(3, [6, 5])];
  const outputs = Array.from({ length: 7 }, (_, i) => ({ name: `出力${i}`, what: "", auto: "auto" as const, where: ["画面"], files: [`${i}.ts`] }));
  const html = renderOutline({
    title: "t", at: "", name: "v2", sha: "a", since: "v1", version: { all: 7, files: [], leftOut: [] }, placement: { outputs, base: [], unknown: [] }, changes, added: new Set(), timers: [], screens: [],
    summary: { features: [{ name: "F", what: "", changes }], unsorted: [], info: [], loose: [], settings: new Map(), otherSettings: [] },
  });
  const line = /関わるアウトプット: (.*?)<\/div>/.exec(html)![1]!.replace(/<[^>]+>/g, "");
  expect(line).toBe("出力6、出力5、出力0、出力1、出力2、ほか 2");
});

test("a card's figures emphasize its wordings with the numbers of the table's rows; with none, the parts of its files; with neither, no figure", () => {
  const screens = OutlineDetails.parse({
    screens: [
      { file: "ui/App.tsx", heads: [], parts: [{ name: "App", line: 1, end: 9, uses: [{ file: "ui/Home.tsx", name: "Home", line: 2 }] }] },
      {
        file: "ui/Home.tsx",
        heads: [{ line: 2, text: "上の見出し" }, { line: 8, text: "下の見出し" }],
        parts: [{ name: "Home", line: 1, end: 9, uses: [{ file: "ui/List.tsx", name: "List", line: 4 }, { file: "ui/Chart.tsx", name: "Chart", line: 6 }] }],
      },
      { file: "ui/List.tsx", heads: [{ line: 2, text: "一覧の見出し" }], parts: [{ name: "List", line: 1, end: 9 }] },
      { file: "ui/Chart.tsx", heads: [{ line: 2, text: "グラフの見出し" }], parts: [{ name: "Chart", line: 1, end: 9 }] },
    ],
  }).screens;
  const head = (file: string, line: number, text: string) => ({ id: "", file, line, text, by: [], own: [] });
  const info = (name: string, ...heads: ReturnType<typeof head>[]) => ({ name, what: "", output: 0, auto: "auto" as const, heads });
  const output = (name: string, file: string) => ({ name, what: "", auto: "auto" as const, where: ["画面"], files: [file] });
  const html = renderOutline({
    title: "t", at: "", name: "v2", sha: "a", version: { all: 3, files: [], leftOut: [] }, changes: [], added: new Set(), timers: [], screens,
    placement: { outputs: [output("一覧", "core/list.ts"), output("グラフ", "ui/Chart.tsx"), output("通知", "core/notify.ts")], base: [], unknown: [] },
    summary: {
      features: [], unsorted: [], loose: [], settings: new Map(), otherSettings: [],
      info: [info("待ち", head("ui/Home.tsx", 2, "上の見出し"), head("ui/List.tsx", 2, "一覧の見出し")), info("件数", head("ui/Home.tsx", 8, "下の見出し"), head("ui/List.tsx", 2, "一覧の見出し"))],
    },
  });
  const [list, chart, notify] = html.split('<section class="card output"').slice(1).map((s) => s.slice(0, s.indexOf("</section>"))) as [string, string, string];
  const numbers = (s: string, pattern: RegExp) => [...new Set([...s.matchAll(pattern)].flatMap((x) => x[1]!.split(",")))].sort();
  expect(numbers(list, /<span class="no">([^<]*)</g)).toEqual(["1", "2"]);
  expect(numbers(list, /<text class="no"[^>]*>([^<]*)</g)).toEqual(["1", "2"]);
  expect(list).toContain(">▸ Chart<");
  expect(list).not.toContain("グラフの見出し");

  // no wording is tied to it: its own part is emphasized as a box, inside the screen that places it, the smaller frame of the two
  expect(chart).toContain('<rect class="part on"');
  expect(chart).toContain(">グラフの見出し<");
  expect(chart).not.toContain('class="no"');
  expect(notify).not.toContain("<svg");
});
