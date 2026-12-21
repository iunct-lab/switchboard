// test-reads: ops-kit/outline/prompts/group.md
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assembleScope, resultKey } from "./outline-assemble.ts";
import type { Fact, UnitResult, UnitRun } from "./outline-facts.ts";
import type { Scope } from "./outline.ts";

const GROUP_HEADING = "「アウトプット」にまとめて名前を付ける";

/** A unit result the assembly reads (the record is not used there). */
function result(file: string, ask: UnitResult["ask"], facts: Fact[], role = "テスト用の部品"): UnitResult {
  return {
    file,
    ask,
    covers: [],
    role,
    none: facts.length ? null : "テスト用に無し",
    facts,
    record: { passes: 1, prior: 0, disputed: [], rejectedQuotes: [], verifiedNo: [], runner: "claude", at: "2026-01-01T00:00:00.000Z", mode: "new" },
  };
}

const write = (sink: "file" | "git" | "service" | "app" | "cloud" | "notify", target: string, line: number, when = "常に") =>
  ({ kind: "write", sink, target, line, quote: `quote of line ${line}`, via: null, when, what: `${target} に残る` }) as Fact;

/** The rows the group prompt lists (the JSON array after its table heading). */
function rowsIn(prompt: string): { id: string; place: string }[] {
  const m = prompt.match(/\n\[\n[\s\S]*?\n\]/);
  if (!m) throw new Error("no rows in the prompt");
  return JSON.parse(m[0]);
}

/** A scripted runner for the group prompt: each call gets the next answer function, and every prompt is kept. */
function groupRunner(answers: ((rows: { id: string; place: string }[]) => unknown)[]): { run: UnitRun; prompts: string[] } {
  const prompts: string[] = [];
  const run: UnitRun = async (prompt) => {
    prompts.push(prompt);
    const next = answers.shift();
    if (!next) throw new Error("the group runner was asked more than it was given answers for");
    return JSON.stringify(next(rowsIn(prompt)));
  };
  return { run, prompts };
}

/** The correct grouping: one output per sink, named by the sink. */
const bySink = (rows: { id: string }[]) => {
  const names = new Map<string, string[]>();
  for (const r of rows) {
    const sink = r.id.split("#")[1]!;
    names.set(sink, [...(names.get(sink) ?? []), r.id]);
  }
  return { outputs: [...names].map(([sink, ids]) => ({ name: `${sink} の出力`, what: `${sink} に残るもの`, rows: ids })) };
};

const writesScope: Scope = {
  id: "cli",
  title: "Command",
  kind: "outside",
  files: ["cli.ts", "report.ts"],
  entries: [
    { kind: "script", name: "report", where: "cli.ts" },
    { kind: "script", name: "export", where: "report.ts" },
  ],
  units: [
    { file: "cli.ts", ask: "writes", covers: ["report"] },
    { file: "report.ts", ask: "writes", covers: ["export"] },
  ],
};
const writesResults = new Map<string, UnitResult>([
  [resultKey("cli.ts", "writes"), result("cli.ts", "writes", [write("file", "報告の HTML", 2), write("git", "タグ", 3)])],
  [resultKey("report.ts", "writes"), result("report.ts", "writes", [write("file", "報告の HTML", 9)])],
]);

function stateDir(): string {
  return mkdtempSync(join(tmpdir(), "outline-assemble.state."));
}

describe("outline assemble: group", () => {
  test("group: the rows of a scope are named by one runner call, and every row is in exactly one output of one place", async () => {
    const dir = stateDir();
    try {
      const { run, prompts } = groupRunner([bySink]);
      const count = await assembleScope(writesScope, writesResults, { run, stateDir: dir });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(GROUP_HEADING);
      expect(count.groups).toEqual({ carried: false, asks: 1, fallback: false });
      // rows: cli.ts#file, cli.ts#git, report.ts#file (file rows of two files are two rows, so the file output has two members)
      expect(count.outputs.map((o) => [o.name, o.place, o.members.length])).toEqual([
        ["file の出力", "マシンのファイル", 2],
        ["git の出力", "リポジトリ", 1],
      ]);
      expect(count.covered).toEqual(["cli:report", "cli:export"]);
      expect(existsSync(join(dir, "groups", "cli.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("group: an answer that drops a row, names a row twice, or mixes places is asked again with the problems; the third failure gives one output per row", async () => {
    const dir = stateDir();
    try {
      const dropped = (rows: { id: string }[]) => ({ outputs: bySink(rows).outputs.slice(0, 1) });
      const twice = (rows: { id: string }[]) => ({ outputs: [...bySink(rows).outputs, { name: "二重", what: "", rows: [rows[0]!.id] }] });
      const mixed = (rows: { id: string }[]) => ({ outputs: [{ name: "ぜんぶ", what: "", rows: rows.map((r) => r.id) }] });
      const { run, prompts } = groupRunner([dropped, twice, mixed]);
      const count = await assembleScope(writesScope, writesResults, { run, stateDir: dir });
      expect(prompts).toHaveLength(3);
      expect(prompts[1]).toContain("missing");
      expect(prompts[2]).toContain("twice");
      expect(count.groups).toEqual({ carried: false, asks: 3, fallback: true });
      // the fallback is one output per row, named by its first target, and it is not kept
      expect(count.outputs.map((o) => o.name)).toEqual(["報告の HTML", "タグ", "報告の HTML（report.ts#file）"]);
      expect(existsSync(join(dir, "groups", "cli.json"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("group: a kept grouping that mixes places is not used again; the rows are asked", async () => {
    const dir = stateDir();
    try {
      // The kept file names the same rows, but puts the file write and the git write in one output.
      mkdirSync(join(dir, "groups"), { recursive: true });
      const rows = { "cli.ts#file": "ぜんぶ", "cli.ts#git": "ぜんぶ", "report.ts#file": "ぜんぶ" };
      writeFileSync(join(dir, "groups", "cli.json"), JSON.stringify({ rows, outputs: [{ name: "ぜんぶ", what: "" }] }));
      const { run, prompts } = groupRunner([bySink]);
      const count = await assembleScope(writesScope, writesResults, { run, stateDir: dir });
      expect(prompts).toHaveLength(1);
      expect(count.groups).toEqual({ carried: false, asks: 1, fallback: false });
      expect(count.outputs.map((o) => o.place)).toEqual(["マシンのファイル", "リポジトリ"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("group: a scope id with a path in it keeps its grouping inside the groups folder", async () => {
    const dir = stateDir();
    try {
      const { run } = groupRunner([bySink]);
      await assembleScope({ ...writesScope, id: "../../outside" }, writesResults, { run, stateDir: dir });
      expect(readdirSync(dir)).toEqual(["groups"]);
      expect(readdirSync(join(dir, "groups"))).toEqual([`${encodeURIComponent("../../outside")}.json`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("group: a mixed-place answer is refused, and a valid answer after it is kept", async () => {
    const dir = stateDir();
    try {
      const mixed = (rows: { id: string }[]) => ({ outputs: [{ name: "ぜんぶ", what: "", rows: rows.map((r) => r.id) }] });
      const { run, prompts } = groupRunner([mixed, bySink]);
      const count = await assembleScope(writesScope, writesResults, { run, stateDir: dir });
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("mixed_place");
      expect(count.groups).toEqual({ carried: false, asks: 2, fallback: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("group: the same set of rows is not asked again (the kept names are used), and a changed set gives the kept grouping to keep", async () => {
    const dir = stateDir();
    try {
      const first = groupRunner([bySink]);
      await assembleScope(writesScope, writesResults, { run: first.run, stateDir: dir });

      const again = groupRunner([]);
      const second = await assembleScope(writesScope, writesResults, { run: again.run, stateDir: dir });
      expect(again.prompts).toHaveLength(0);
      expect(second.groups).toEqual({ carried: true, asks: 0, fallback: false });
      expect(second.outputs.map((o) => o.name)).toEqual(["file の出力", "git の出力"]);

      const grown = new Map(writesResults);
      grown.set(resultKey("report.ts", "writes"), result("report.ts", "writes", [write("file", "報告の HTML", 9), write("git", "索引の更新", 10)]));
      const changed = groupRunner([bySink]);
      const third = await assembleScope(writesScope, grown, { run: changed.run, stateDir: dir });
      expect(changed.prompts).toHaveLength(1);
      expect(changed.prompts[0]).toContain("前回のまとめ");
      expect(changed.prompts[0]).toContain("file の出力");
      expect(third.groups).toEqual({ carried: false, asks: 1, fallback: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("group: the group prompt names no Issue number, and holds the placeholders it fills", () => {
    const text = readFileSync(join(import.meta.dir, "../outline/prompts/group.md"), "utf8");
    expect(text).toContain("{PREVIOUS}");
    expect(text).toContain("{ROWS}");
    expect(text).not.toMatch(/#\d+/);
  });
});

describe("outline assemble: the screen, the settings, and the notices", () => {
  test("a section is one output; a notice goes on the first section of its file, or on an output of its own; no runner is asked", async () => {
    const dir = stateDir();
    try {
      const screen: Scope = {
        id: "web",
        title: "Screen",
        kind: "screen",
        files: ["web.tsx", "empty.tsx"],
        entries: [{ kind: "screen-route", name: "/inbox", where: "web.tsx" }],
        units: [
          { file: "web.tsx", ask: "sections", covers: ["/inbox"] },
          { file: "empty.tsx", ask: "sections", covers: [] },
        ],
      };
      const results = new Map<string, UnitResult>([
        [
          resultKey("web.tsx", "sections"),
          result("web.tsx", "sections", [
            { kind: "section", titled: true, title: "受信箱", line: 2, quote: "export const title = 受信箱", shownWhen: "always", what: "届いた項目", data: ["web.tsx:list"], actions: ["開く"], unsure: null },
            { kind: "section", titled: true, title: "詳細", line: 8, quote: "export const detail = 詳細", shownWhen: "項目を選んだとき", what: "項目の中身", data: null, actions: null, unsure: "文言は未確認" },
            { kind: "notice", title: "空です", line: 4, quote: "export const empty = 空です", shownWhen: "項目が無いとき", what: "", data: null, actions: null, unsure: null },
          ]),
        ],
        [resultKey("empty.tsx", "sections"), result("empty.tsx", "sections", [{ kind: "notice", title: "通信に失敗しました", line: 3, quote: "export const fail = 通信に失敗しました", shownWhen: "失敗したとき", what: "", data: null, actions: null, unsure: null }])],
      ]);
      const { run, prompts } = groupRunner([]);
      const count = await assembleScope(screen, results, { run, stateDir: dir });
      expect(prompts).toHaveLength(0);
      expect(count.outputs.map((o) => [o.name, o.place, o.where, o.notices.length])).toEqual([
        ["受信箱", "画面", "web.tsx:2", 1],
        ["詳細", "画面", "web.tsx:8", 0],
        ["empty の案内と警告", "画面", undefined, 1],
      ]);
      expect(count.outputs[0]!.notices[0]).toMatchObject({ title: "空です", line: 4 });
      expect(count.outputs[1]!.unsure).toBe("文言は未確認");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a setting is one line per fact with its key and place; a scope with nothing to group asks no runner", async () => {
    const dir = stateDir();
    try {
      const settings: Scope = { id: "set", title: "Settings", kind: "settings", files: ["settings.ts"], entries: [], units: [{ file: "settings.ts", ask: "settings", covers: [] }] };
      const results = new Map<string, UnitResult>([
        [resultKey("settings.ts", "settings"), result("settings.ts", "settings", [{ kind: "setting", key: "LIMIT_MS", label: "時間の上限", what: "待つ上限", line: 1, quote: "export const limit = Number(process.env.LIMIT_MS" }])],
      ]);
      const { run, prompts } = groupRunner([]);
      const count = await assembleScope(settings, results, { run, stateDir: dir });
      expect(prompts).toHaveLength(0);
      expect(count.outputs).toEqual([]);
      expect(count.settings).toEqual([{ name: "時間の上限", what: "待つ上限", key: "LIMIT_MS", where: "settings.ts:1", entries: [] }]);
      expect(count.groups).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("other shape: a screen scope with writes, and an outside scope with sections, still render their kind's outputs", async () => {
    const dir = stateDir();
    try {
      const mixed: Scope = {
        id: "mixed",
        title: "Mixed",
        kind: "screen",
        files: ["a.tsx"],
        entries: [],
        units: [
          { file: "a.tsx", ask: "writes", covers: [] },
          { file: "b.ts", ask: "sections", covers: [] },
        ],
      };
      const results = new Map<string, UnitResult>([
        [resultKey("a.tsx", "writes"), result("a.tsx", "writes", [write("notify", "通知の文", 4)])],
        [resultKey("b.ts", "sections"), result("b.ts", "sections", [{ kind: "section", titled: true, title: "一覧", line: 1, quote: "export const list = 一覧の題", shownWhen: null, what: "", data: null, actions: null, unsure: null }])],
      ]);
      const { run } = groupRunner([bySink]);
      const count = await assembleScope(mixed, results, { run, stateDir: dir });
      expect(count.outputs.map((o) => [o.name, o.place])).toEqual([
        ["一覧", "画面"],
        ["notify の出力", "通知"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});


const sectionFact = (title: string, line: number, exports: string[] | null, titled = true): Fact =>
  ({ kind: "section", titled, title, line, quote: `quote of line ${line}`, shownWhen: "always", what: `${title} が出る`, data: [], actions: [], unsure: null, exports }) as Fact;
const noticeFact = (title: string, line: number, exports: string[] | null): Fact =>
  ({ kind: "notice", title, line, quote: `quote of line ${line}`, shownWhen: null, what: "", data: [], actions: [], unsure: null, exports }) as Fact;

/** A screen scope of the given units; no runner is asked (a screen has no writes to group). */
const screenScope = (units: Scope["units"]): Scope => ({ id: "home", title: "Home", kind: "screen", files: units.map((u) => u.file), entries: [], units });
const noRunner: UnitRun = async () => {
  throw new Error("a screen with no writes asks no runner");
};

describe("outline assemble: only and untitled", () => {
  test("only: a section or notice whose exports are all outside the unit's names is not shown; one with no exports, or with one of the names, is", async () => {
    const scope = screenScope([
      { file: "page.tsx", ask: "sections", covers: [] },
      { file: "card.tsx", ask: "sections", covers: [], only: ["Card"] },
    ]);
    const results = new Map<string, UnitResult>([
      [resultKey("page.tsx", "sections"), result("page.tsx", "sections", [])],
      [
        resultKey("card.tsx", "sections"),
        result("card.tsx", "sections", [
          sectionFact("表の題", 2, ["Page"]),
          sectionFact("カードの題", 5, ["Card"]),
          sectionFact("共通の題", 8, []),
          noticeFact("案内の文", 9, ["Page"]),
        ]),
      ],
    ]);
    const count = await assembleScope(scope, results, { run: noRunner, stateDir: stateDir() });
    expect(count.outputs.map((o) => o.name)).toEqual(["カードの題", "共通の題"]);
    expect(count.outputs.flatMap((o) => o.notices)).toEqual([]);
  });

  test("titled: an untitled section is not an output; it is folded on the part's first output, or on a bare output when the part has no titled section, and nothing is made when there is nothing to show", async () => {
    const scope = screenScope([
      { file: "card.tsx", ask: "sections", covers: [] },
      { file: "other.tsx", ask: "sections", covers: [] },
      { file: "empty.tsx", ask: "sections", covers: [] },
      { file: "none.tsx", ask: "sections", covers: [] },
    ]);
    const results = new Map<string, UnitResult>([
      [resultKey("card.tsx", "sections"), result("card.tsx", "sections", [sectionFact("題あり", 2, null), sectionFact("題なし", 4, null, false)])],
      [resultKey("other.tsx", "sections"), result("other.tsx", "sections", [sectionFact("題なし二", 3, null, false), noticeFact("注意", 6, null)])],
      [resultKey("empty.tsx", "sections"), result("empty.tsx", "sections", [sectionFact("題なし三", 3, null, false)])],
      [resultKey("none.tsx", "sections"), result("none.tsx", "sections", [])],
    ]);
    const count = await assembleScope(scope, results, { run: noRunner, stateDir: stateDir() });
    expect(count.outputs.map((o) => [o.name, o.bare, o.untitled.map((u) => u.title), o.notices.map((n) => n.title)])).toEqual([
      ["題あり", false, ["題なし"], []],
      ["other の案内と警告", true, ["題なし二"], ["注意"]],
      ["empty の案内と警告", true, ["題なし三"], []],
    ]);
  });
});
