// test-reads: none
import { expect, test } from "bun:test";
import { OutlineDetails } from "./outline-details.ts";
import { flowRows, flowSvg } from "./outline-flow.ts";

const setting = { id: "S1", key: "a.limit", file: "c.ts", line: 1, doc: "" };
const writes = (...files: string[]) => files.map((file) => ({ file, line: 1, to: "通知" }));
/** What a figure shows in red: the texts of its red boxes. */
const red = (svg: string): string[] => [...svg.matchAll(/<text class="bad"[^>]*>([^<]*)</g)].map((x) => x[1]!);
const figures = (files: string[], details: object, settings = [setting]) =>
  Object.fromEntries(flowRows({ files }, OutlineDetails.parse(details), settings).map((r) => [r.file, flowSvg(r)]));

test("a file nothing is found to start is red: an empty `by`, or no entry of its own", () => {
  const svg = figures(["empty.ts", "unnamed.ts", "timed.ts"], { writes: writes("empty.ts", "unnamed.ts", "timed.ts"), timers: [{ file: "timed.ts", line: 5, name: "t" }], starts: [{ file: "empty.ts", by: [] }] });
  expect(red(svg["empty.ts"]!)).toEqual(["起動元が見つからない"]);
  expect(red(svg["unnamed.ts"]!)).toEqual(["起動元が見つからない"]);
  // a timer of the file itself starts it
  expect(red(svg["timed.ts"]!)).toEqual([]);
  expect(svg["timed.ts"]).toContain(">定期 timed.ts:5<");
});

test("with no setting, what starts by itself (a timer, CI or code) is red, and what a person runs is not", () => {
  const by = (file: string, kind: string) => ({ file, by: [{ kind, file: "from", line: 1 }] });
  const files = ["schedule.ts", "ci.ts", "code.ts", "doc.ts"];
  const details = { writes: writes(...files), starts: files.map((f) => by(f, f.slice(0, -3))) };
  const none = figures(files, details, []);
  for (const f of ["schedule.ts", "ci.ts", "code.ts"]) expect(red(none[f]!)).toEqual(["設定なし"]);
  expect(none["doc.ts"]).toContain(">設定なし<");
  expect(red(none["doc.ts"]!)).toEqual([]);
  for (const svg of Object.values(figures(files, details))) expect(red(svg)).toEqual([]);
  // the files with a red mark come first
  expect(flowRows({ files: ["doc.ts", "ci.ts"] }, OutlineDetails.parse(details), []).map((r) => r.file)).toEqual(["ci.ts", "doc.ts"]);
});

test("details that name no starts draw no first stage and nothing in red, also for a file with a timer", () => {
  const details = { writes: writes("a.ts", "b.ts"), timers: [{ file: "a.ts", line: 1, name: "t" }] };
  expect(OutlineDetails.parse(details).starts).toBeUndefined();
  for (const svg of Object.values(figures(["a.ts", "b.ts"], details, []))) {
    expect(svg).not.toContain("起動元");
    expect(svg).toContain(">入口<");
    expect(svg).toContain(">設定なし<");
    expect(svg).not.toContain('class="bad"');
  }
});

test("a box names three starts and three places written to, and the number of the rest", () => {
  const svg = figures(["a.ts"], {
    writes: [1, 2, 3, 4, 5].map((n) => ({ file: "a.ts", line: n, to: `先${n}` })),
    starts: [{ file: "a.ts", by: [1, 2, 3, 4].map((line) => ({ kind: "doc", file: "d.md", line })) }],
  })["a.ts"]!;
  expect(svg).toContain(">ほか 1 件<");
  expect(svg).toContain(">ほか 2 件<");
  expect(svg).not.toContain("d.md:4");
  expect(svg).not.toContain("先4");
});
