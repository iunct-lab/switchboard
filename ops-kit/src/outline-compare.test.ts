import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkGold, compareStates, runOutlineCompare } from "./outline-compare.ts";
import type { Fact, UnitResult } from "./outline-facts.ts";

function unit(file: string, ask: UnitResult["ask"], facts: Fact[]): UnitResult {
  return {
    file,
    ask,
    covers: [],
    role: "テスト",
    none: null,
    facts,
    record: { passes: 1, prior: 0, disputed: [], rejectedQuotes: [], verifiedNo: [], runner: "claude", at: "2026-01-01T00:00:00.000Z", mode: "new" },
  };
}
const write = (sink: "file" | "git" | "service" | "notify", line: number): Fact => ({ kind: "write", sink, target: sink, line, quote: "quote text here", via: null, when: "常に", what: "x" });
const setting = (key: string, line: number): Fact => ({ kind: "setting", key, label: key, what: "x", line, quote: "quote text here" });
const section = (title: string, line: number): Fact => ({ kind: "section", titled: true, title, line, quote: "quote text here", shownWhen: "always", what: "x", data: null, actions: null, unsure: null });
const notice = (title: string, line: number): Fact => ({ kind: "notice", title, line, quote: "quote text here", shownWhen: null, what: "", data: null, actions: null, unsure: null });

describe("outline compare: the facts", () => {
  test("agreement is both over either, per kind; a notice is not counted", () => {
    // Hand count. A: a.ts writes file and git; b.ts writes notify; setting a.ts#LIMIT; section a.tsx#section:受信箱 and a notice.
    // B: a.ts writes file and service; setting a.ts#LIMIT; section a.tsx#section:受信箱 and a notice.
    // writes: A {a.ts#file, a.ts#git, b.ts#notify} B {a.ts#file, a.ts#service}: both 1, either 4 -> 25%.
    // settings: both 1, either 1 -> 100%. sections: both 1, either 1 -> 100%. The notices are not keys.
    const a = [unit("a.ts", "writes", [write("file", 2), write("git", 3)]), unit("b.ts", "writes", [write("notify", 4)]), unit("a.ts", "settings", [setting("LIMIT", 1)]), unit("a.tsx", "sections", [section("受信箱", 2), notice("空です", 4)])];
    const b = [unit("a.ts", "writes", [write("file", 2), write("service", 3)]), unit("a.ts", "settings", [setting("LIMIT", 1)]), unit("a.tsx", "sections", [section("受信箱", 2), notice("別の文", 5)])];
    const rows = Object.fromEntries(compareStates(a, b).map((r) => [r.kind, r]));
    expect(rows["write"]).toMatchObject({ a: 3, b: 2, both: 1, either: 4, pct: 25 });
    expect(rows["setting"]).toMatchObject({ a: 1, b: 1, both: 1, either: 1, pct: 100 });
    expect(rows["section"]).toMatchObject({ a: 1, b: 1, both: 1, either: 1, pct: 100 });
  });

  test("a kind that neither run has agrees (100%)", () => {
    const rows = compareStates([], []);
    expect(rows.map((r) => r.pct)).toEqual([100, 100, 100]);
  });

  test("the gold list: a req sink missing from its file is a miss; a file with neither req nor opt that has a write is a wrong report", () => {
    const results = [unit("a.ts", "writes", [write("file", 2), write("git", 3)]), unit("b.ts", "writes", [write("notify", 4)])];
    const gold = {
      "a.ts": { req: [["file", 2], ["git", 3]] as [string, number][], opt: [] as [string, number][] },
      "b.ts": { req: [] as [string, number][], opt: [] as [string, number][] },
    };
    expect(checkGold(gold, results)).toEqual({ req: 2, hit: 2, missed: [], wrong: ["b.ts (notify)"] });
    const otherRun = [unit("a.ts", "writes", [write("file", 2), write("service", 3)])];
    expect(checkGold(gold, otherRun)).toEqual({ req: 2, hit: 1, missed: ["a.ts:3 git"], wrong: [] });
  });

  test("the gold list: each req section line needs a section of its file within 3 lines", () => {
    const gold = { "a.tsx": { req: [] as [string, number][], opt: [] as [string, number][], sections: { req: [10, 30], opt: [] } } };
    expect(checkGold(gold, [unit("a.tsx", "sections", [section("受信箱", 12), section("完了", 31)])])).toEqual({ req: 2, hit: 2, missed: [], wrong: [] });
    expect(checkGold(gold, [unit("a.tsx", "sections", [section("受信箱", 12), notice("空です", 30)])])).toEqual({ req: 2, hit: 1, missed: ["a.tsx:30 section"], wrong: [] });
  });
});

describe("outline compare: the command", () => {
  test("two state folders print the table and the gold check, exit 0; a folder with no units or a bad gold file exits 2", () => {
    const root = mkdtempSync(join(tmpdir(), "outline.compare."));
    try {
      const stateA = join(root, "a");
      const stateB = join(root, "b");
      mkdirSync(join(stateA, "units"), { recursive: true });
      mkdirSync(join(stateB, "units"), { recursive: true });
      writeFileSync(join(stateA, "units", "x.json"), JSON.stringify(unit("a.ts", "writes", [write("file", 2)])));
      writeFileSync(join(stateB, "units", "x.json"), JSON.stringify(unit("a.ts", "writes", [write("file", 2), write("git", 3)])));
      const gold = join(root, "gold.json");
      writeFileSync(gold, JSON.stringify({ "a.ts": { req: [["file", 2]], opt: [] } }));
      const out: string[] = [];
      const err: string[] = [];
      const io = { out: (s: string) => out.push(s), err: (s: string) => err.push(s) };
      expect(runOutlineCompare([stateA, stateB, "--gold", gold], io)).toBe(0);
      expect(out.join("\n")).toContain("write\ta=1\tb=2\tboth=1\teither=2\tagree=50.0%");
      expect(out.join("\n")).toContain("gold a: req 1/1 hit; 漏れ 0; 誤り 0");

      expect(runOutlineCompare([stateA, join(root, "none")], io)).toBe(2);
      writeFileSync(gold, "{ not json");
      expect(runOutlineCompare([stateA, stateB, "--gold", gold], io)).toBe(2);
      expect(runOutlineCompare([stateA], io)).toBe(2);
      expect(err.length).toBe(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("outline compare: the sections", () => {
  test("sections pair per file by title (spaces aside) or by a line within 3, one to one; an untitled section is not counted", () => {
    const untitled = { ...section("説明", 30), titled: false } as Fact;
    const a = [unit("a.tsx", "sections", [section("受信 箱", 2), section("完了", 20), untitled])];
    const b = [unit("a.tsx", "sections", [section("受信箱", 4)]), unit("b.tsx", "sections", [section("完了", 20)])];
    const rows = Object.fromEntries(compareStates(a, b).map((r) => [r.kind, r]));
    // a: 2 titled sections; b: 2; "受信 箱" and "受信箱" pair (same title). The other two are in different files, so they do not pair.
    expect(rows["section"]).toMatchObject({ a: 2, b: 2, both: 1, either: 3 });
  });

  test("the section pairing is the largest one, the same whichever run is first", () => {
    // Other titles: a at 10 and 13, b at 11 and 7. Taking the first match, 10 takes 11 and 13 has nothing; 10–7 and 13–11 pair both.
    const a = [unit("a.tsx", "sections", [section("一", 10), section("二", 13)])];
    const b = [unit("a.tsx", "sections", [section("四", 11), section("三", 7)])];
    const ab = Object.fromEntries(compareStates(a, b).map((r) => [r.kind, r]));
    const ba = Object.fromEntries(compareStates(b, a).map((r) => [r.kind, r]));
    expect(ab["section"]!.both).toBe(2);
    expect(ba["section"]!.both).toBe(2);
  });
});
