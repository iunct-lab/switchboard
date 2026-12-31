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
    title: "t", at: "", name: "v2", sha: "a", since: "v1", version: { all: 7, files: [], leftOut: [] }, placement: { outputs, base: [], unknown: [] }, changes, added: new Set(), timers: [], screens: [], writes: [],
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
    title: "t", at: "", name: "v2", sha: "a", version: { all: 3, files: [], leftOut: [] }, changes: [], added: new Set(), timers: [], screens, writes: [],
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

/** The cards of a page of the given outputs, each output of one place and its files, with the details of the figures. */
function cards(outputs: { where: string; files: string[] }[], details: object, settings: [number, string][] = []): string[] {
  const d = OutlineDetails.parse(details);
  const html = renderOutline({
    title: "t", at: "", name: "v2", sha: "a", version: { all: 1, files: [], leftOut: [] }, changes: [], added: new Set(), timers: d.timers, screens: [], writes: d.writes, starts: d.starts,
    placement: { outputs: outputs.map((o, i) => ({ name: `出力${i}`, what: "", auto: "auto" as const, where: [o.where], files: o.files })), base: [], unknown: [] },
    summary: { features: [], unsorted: [], info: [], loose: [], settings: new Map(settings.map(([i, key]) => [i, [{ id: "", key, file: "c.ts", line: 1, doc: "" }]])), otherSettings: [] },
  });
  return html.split('<section class="card output"').slice(1).map((s) => s.slice(0, s.indexOf("</section>")));
}
const texts = (card: string): string[] => [...card.matchAll(/<text[^>]*>([^<]*)</g)].map((x) => x[1]!);

test("an output outside the screen has a figure of its files that write: what starts them, the line, where they write and the settings, in this order", () => {
  // the cards come by the place they are received in: the screen first
  const [screen, made, unread] = cards(
    [{ where: "リポジトリ", files: ["a.ts", "quiet.ts"] }, { where: "通知", files: ["quiet.ts"] }, { where: "画面", files: ["a.ts"] }],
    {
      writes: [{ file: "a.ts", line: 7, to: "GitHub の <Issue>" }, { file: "a.ts", line: 3, to: "git の push" }, { file: "a.ts", line: 9, to: "git の push" }],
      starts: [{ file: "a.ts", by: [{ kind: "doc", file: "docs/how.md", line: 2 }, { kind: "schedule", file: "a.timer", line: 4, via: "run.ts" }] }],
    },
    [[0, "a.limit"]],
  );
  const order = ["起動元", "定期 a.timer:4（経由 run.ts）", "文書の手順 docs/how.md:2", "入口", "a.ts:3", "書く先", "git の push（3 行目）", "GitHub の &lt;Issue&gt;（7 行目）", "関わる設定", "a.limit"];
  expect(texts(made!).filter((t) => t !== "↓")).toEqual(order);
  expect(made).not.toContain("quiet.ts:");
  expect(made).not.toContain('class="bad"');
  expect(unread).toContain("書く行を読み取れなかった");
  expect(unread).not.toContain("<svg");
  expect(screen).not.toContain('class="scr flow"');
  expect(screen).not.toContain("書く行を読み取れなかった");
});

test("the figures past six are folded, and a long value is broken into lines that keep all of it", () => {
  const files = Array.from({ length: 8 }, (_, i) => `f${i}.ts`);
  const to = `マシンのファイル: ${"join(dir, name)".repeat(8)}`;
  const [card] = cards([{ where: "マシンのファイル", files }], { writes: files.map((file) => ({ file, line: 1, to })) });
  const [shown, folded] = card!.split("ほか 2 件の入口</summary>") as [string, string];
  expect(shown.match(/<svg/g)!.length).toBe(6);
  expect(folded.match(/<svg/g)!.length).toBe(2);
  const all = texts(shown);
  const from = all.indexOf("書く先") + 1;
  const lines = all.slice(from, all.indexOf("↓", from));
  expect(lines.length).toBeGreaterThan(1);
  expect(lines.join("")).toBe(`${to}（1 行目）`);
  // the narrowest a letter is counted is 0.6 of the size, inside a box of 306 pixels
  for (const l of lines) expect(l.length * 12 * 0.6).toBeLessThanOrEqual(306);
});
