// test-reads: ops-kit/outline/prompts/
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractUnit, type Fact, quoteAt, reconcile, titleIsReal, type UnitRun, unitKey, factsPromptVersion } from "./outline-facts.ts";
import { PROMPT_DIR } from "./outline.ts";

/** A file of 50 lines: the same git tag line at 2 and at 42, the file write at 3. */
const ENTRY = Array.from({ length: 50 }, (_, i) => {
  const n = i + 1;
  if (n === 2 || n === 42) return `await runGit(["tag", "-a", "v1.0.0"]);`;
  if (n === 3) return "await Bun.write(report, html);";
  return `// line ${n}`;
}).join("\n") + "\n";
const TAG = `await runGit(["tag", "-a", "v1.0.0"]);`;
const WRITE = "await Bun.write(report, html);";

const write = (sink: string, line: number, quote: string, target = sink) => ({ sink, target, line, quote, via: null, when: "always", what: "持ち主の手元に残る" });
const writesAnswer = (writes: object[]) => JSON.stringify({ file: "entry.ts", role: "テスト用の入口", writes, none: null });

/** A runner that answers the prompts in order, and keeps every prompt it was asked. */
function scripted(answers: string[]): { run: UnitRun; prompts: string[] } {
  const prompts: string[] = [];
  const run: UnitRun = async (prompt) => {
    prompts.push(prompt);
    const next = answers.shift();
    if (next === undefined) throw new Error("the fake runner was asked more than it was given answers for");
    return next;
  };
  return { run, prompts };
}

function folder(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "outline-facts.test."));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  return dir;
}

describe("outline facts", () => {
  test("quote: a fact whose quote is on its line is kept, a quote on another line is moved to it, and a quote that is nowhere is dropped", async () => {
    expect(quoteAt(ENTRY, 2, TAG)).toBe(2);
    expect(quoteAt(ENTRY, 9, WRITE)).toBe(3);
    expect(quoteAt(ENTRY, 1, "this quote is nowhere in the file")).toBeNull();
    expect(quoteAt(ENTRY, 2, "short")).toBeNull();
    // A quote over five lines, named at a wrong line, is found where it starts.
    const long = ["// a", "const report = {", "  title: \"the report\",", "  rows: listRows(),", "  footer: \"end of report\",", "};", "// b"].join("\n");
    expect(quoteAt(long, 40, ["const report = {", "  title: \"the report\",", "  rows: listRows(),", "  footer: \"end of report\",", "};"].join("\n"))).toBe(2);

    const dir = folder({ "entry.ts": ENTRY });
    const state = mkdtempSync(join(tmpdir(), "outline-facts.state."));
    // A pass that drops a quote is asked once more (the second answer is the same here, and its quote is still dropped).
    const bad = writesAnswer([write("git", 2, TAG), write("file", 9, WRITE), write("service", 3, "this quote is nowhere in the file")]);
    const { run, prompts } = scripted([bad, bad]);
    const r = await extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 1, run, stateDir: state });
    expect(prompts).toHaveLength(2);
    expect(r.facts.map((f) => [f.kind, f.kind === "write" ? f.sink : "", f.line])).toEqual([
      ["write", "git", 2],
      ["write", "file", 3],
    ]);
    expect(r.record.rejectedQuotes).toEqual(["3 service service"]);
    expect(r.record.mode).toBe("new");
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  });

  test("reconcile: a write that one pass gives alone is checked once, and kept when the check says yes; a write both passes give is not checked; a no is kept as verifiedNo", async () => {
    const dir = folder({ "entry.ts": ENTRY });
    const state = mkdtempSync(join(tmpdir(), "outline-facts.state."));
    const verify = (writes: boolean) => JSON.stringify({ writes, line: writes ? 3 : null, quote: writes ? WRITE : null, reason: "テスト" });
    const pass1 = writesAnswer([write("git", 2, TAG), write("file", 3, WRITE)]);
    // The second pass gives the git write at 42 (the same sink, 40 lines away) and no file write.
    const pass2 = writesAnswer([write("git", 42, TAG)]);

    const yes = scripted([pass1, pass2, verify(true)]);
    const kept = await extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 2, run: yes.run, stateDir: state, fresh: true });
    expect(yes.prompts).toHaveLength(3);
    expect(yes.prompts[2]).toContain("次の種類の書き込み");
    expect(kept.facts.map((f) => (f.kind === "write" ? f.sink : ""))).toEqual(["git", "file"]);
    expect(kept.record.disputed).toEqual(["entry.ts#file"]);
    expect(kept.record.verifiedNo).toEqual([]);

    const no = scripted([pass1, pass2, verify(false)]);
    const dropped = await extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 2, run: no.run, stateDir: state, fresh: true });
    expect(dropped.facts.map((f) => (f.kind === "write" ? f.sink : ""))).toEqual(["git"]);
    expect(dropped.record.verifiedNo).toEqual(["entry.ts#file"]);

    // Both passes give the same sink: the check is not asked.
    const agree = scripted([pass1, writesAnswer([write("git", 42, TAG), write("file", 3, WRITE)])]);
    await extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 2, run: agree.run, stateDir: state, fresh: true });
    expect(agree.prompts).toHaveLength(2);
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  });

  test("reconcile: the sections of two passes are matched by title or by a line within 3, and a section only one pass gives is disputed", () => {
    const sec = (title: string, line: number): Fact => ({ kind: "section", titled: true, title, line, quote: "x".repeat(10), shownWhen: "always", what: "y", data: [], actions: [], unsure: null });
    const titles = (fs: Fact[]) => fs.map((f) => (f.kind === "section" ? f.title : ""));
    // The same title (spaces aside), 40 lines apart: matched by the title alone.
    const byTitle = reconcile("comp.tsx", [[sec("需要の一覧", 10), sec("完了の一覧", 30)], [sec("需要 の 一覧", 50)]]);
    expect(titles(byTitle.agreed)).toEqual(["需要の一覧"]);
    expect(byTitle.disputed.map((d) => d.key)).toEqual(["comp.tsx#section:完了の一覧"]);
    // Other titles, 2 lines apart: matched by the line alone.
    const byLine = reconcile("comp.tsx", [[sec("需要の一覧", 10)], [sec("いま要るもの", 12)]]);
    expect(titles(byLine.agreed)).toEqual(["需要の一覧"]);
    expect(byLine.disputed).toEqual([]);
  });

  test("a notice only one pass gives is checked as a notice, and a quote dropped by the first attempt stays in the record when the retry is clean", async () => {
    const PART = ["export function Part() {", "  return <div>", "    <h2>需要の一覧</h2>", "    <p>まだ何もありません。最初の Task を始めてください。</p>", "  </div>;", "}"].join("\n") + "\n";
    const dir = folder({ "part.tsx": PART });
    const state = mkdtempSync(join(tmpdir(), "outline-facts.state."));
    const item = (kind: string, title: string, line: number, quote: string) => ({ kind, titled: kind === "section", title, line, quote, shownWhen: "always", what: "y", data: [], actions: [], unsure: null });
    const answer = (items: object[]) => JSON.stringify({ file: "part.tsx", role: "テスト", items, none: null });
    const section = item("section", "需要の一覧", 3, "<h2>需要の一覧</h2>");
    const notice = item("notice", "まだ何もありません", 4, "まだ何もありません。最初の Task を始めてください。");
    const madeUp = item("section", "作り話", 5, "this quote is nowhere in the file");
    const verify = JSON.stringify({ shown: true, line: 4, quote: "まだ何もありません。最初の Task を始めてください。", reason: "テスト" });
    const { run, prompts } = scripted([answer([section, notice, madeUp]), answer([section, notice]), answer([section]), verify]);
    const r = await extractUnit({ unit: { file: "part.tsx", ask: "sections" }, cwd: dir, runner: "claude", passes: 2, run, stateDir: state, fresh: true });
    expect(prompts).toHaveLength(4);
    expect(prompts[3]).toContain("種類は notice");
    expect(r.facts.map((f) => f.kind)).toEqual(["section", "notice"]);
    expect(r.record.rejectedQuotes).toEqual(["5 作り話"]);
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  });

  test("reuse: a unit whose file did not change is not asked again; a changed, damaged, or fresh unit is asked", async () => {
    const files = { "entry.ts": ENTRY, "other.ts": "// other\nawait Bun.write(out, text);\n" };
    const dir = folder(files);
    const state = mkdtempSync(join(tmpdir(), "outline-facts.state."));
    const answerFor = (prompt: string) =>
      prompt.includes("入口のファイル: entry.ts\n")
        ? writesAnswer([write("git", 2, TAG)])
        : JSON.stringify({ file: "other.ts", role: "テスト", writes: [write("file", 2, "await Bun.write(out, text);")], none: null });
    const counting = (): { run: UnitRun; asked: string[] } => {
      const asked: string[] = [];
      return {
        asked,
        run: async (prompt: string) => {
          asked.push(prompt.includes("入口のファイル: entry.ts\n") ? "entry.ts" : "other.ts");
          return answerFor(prompt);
        },
      };
    };
    const units = [
      { file: "entry.ts", ask: "writes" as const },
      { file: "other.ts", ask: "writes" as const },
    ];
    const go = (c: { run: UnitRun }, fresh = false) => Promise.all(units.map((unit) => extractUnit({ unit, cwd: dir, runner: "claude", passes: 1, run: c.run, stateDir: state, fresh })));

    const first = counting();
    await go(first);
    expect(first.asked.sort()).toEqual(["entry.ts", "other.ts"]);

    const same = counting();
    const reused = await go(same);
    expect(same.asked).toEqual([]);
    expect(reused.map((r) => r.record.mode)).toEqual(["reused", "reused"]);

    writeFileSync(join(dir, "other.ts"), "// other, changed\nawait Bun.write(out, text);\n");
    const changed = counting();
    await go(changed);
    expect(changed.asked).toEqual(["other.ts"]);
    // The answer kept under the old text of other.ts is removed when the new one is kept.
    expect(keptFor(state, "other.ts")).toHaveLength(1);

    writeFileSync(join(state, "units", keptFor(state, "entry.ts")[0]!), "not json");
    const again = counting();
    await go(again);
    expect(again.asked).toEqual(["entry.ts"]);

    const forced = counting();
    await go(forced, true);
    expect(forced.asked.sort()).toEqual(["entry.ts", "other.ts"]);
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  });

  test("reuse: one file asked for two kinds keeps both answers", async () => {
    const dir = folder({ "entry.ts": ENTRY });
    const state = mkdtempSync(join(tmpdir(), "outline-facts.state."));
    const asked: string[] = [];
    const run: UnitRun = async (prompt) => {
      const writes = prompt.includes("書き込み");
      asked.push(writes ? "writes" : "settings");
      return writes ? writesAnswer([write("git", 2, TAG)]) : JSON.stringify({ file: "entry.ts", role: "テスト", items: [], none: "値が無い" });
    };
    const go = () =>
      Promise.all((["writes", "settings"] as const).map((ask) => extractUnit({ unit: { file: "entry.ts", ask }, cwd: dir, runner: "claude", passes: 1, run, stateDir: state })));
    await go();
    expect(asked.sort()).toEqual(["settings", "writes"]);
    asked.length = 0;
    expect((await go()).map((r) => r.record.mode)).toEqual(["reused", "reused"]);
    expect(asked).toEqual([]);
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  });

  test("reuse: the key is the instructions' version, the ask and the hash of the file's text", () => {
    const version = factsPromptVersion("writes");
    expect(unitKey(version, "writes", "a")).not.toBe(unitKey(version, "writes", "b"));
    expect(unitKey(version, "writes", "a")).not.toBe(unitKey(version, "sections", "a"));
    expect(unitKey(version, "writes", "a")).toBe(unitKey(version, "writes", "a"));
  });
});

/** The files that keep the answers of one unit (their names start with the sha1 of the unit's file, as the kit names them). */
function keptFor(state: string, file: string): string[] {
  const prefix = createHash("sha1").update(`writes\0${file}`).digest("hex").slice(0, 16);
  return readdirSync(join(state, "units")).filter((f) => f.startsWith(`${prefix}.`));
}

/** A file of five lines for the sections: the title of the first section is in the texts, not in this file. */
const VIEW = ["export function View() {", "  return <Panel items={rows} />;", "  return <Card />;", "  return <p>{n} 件</p>;", "}", ""].join("\n");
const VIEW_TEXTS = `export const home = { inbox: "受信箱" };\n`;
const section = (title: string, line: number, quote: string) => ({ kind: "section", title, line, quote, shownWhen: "always", what: "テスト", data: [], actions: [], unsure: null, exports: [] });
const SECTIONS_ANSWER = JSON.stringify({
  file: "view.tsx",
  role: "テスト用の部品",
  items: [
    section("受信箱", 2, "  return <Panel items={rows} />;"),
    section("完了の一覧", 3, "  return <Card />;"),
    section("{n} 件", 4, "  return <p>{n} 件</p>;"),
  ],
  none: null,
});

describe("outline facts: the previous answer, the titles, and the instructions per kind", () => {
  test("prior: the previous answer's facts (kind, title or key, what; no line and no quote) are given to the runner; a quote that is not in the file is dropped; prior false gives none", async () => {
    const dir = folder({ "entry.ts": ENTRY });
    const state = mkdtempSync(join(tmpdir(), "outline-facts.state."));
    try {
      const first = scripted([writesAnswer([write("git", 2, TAG)])]);
      await extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 1, run: first.run, stateDir: state });
      // One line is added above: the file has a new key, so it is asked again, with the answer kept for the old text.
      writeFileSync(join(dir, "entry.ts"), `// added\n${ENTRY}`);
      const stale = writesAnswer([write("git", 3, TAG), write("service", 9, "this quote is nowhere in the file")]);
      const second = scripted([stale, stale]);
      const r = await extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 1, run: second.run, stateDir: state });
      expect(second.prompts[0]).toContain("# 前の版で挙がっていたもの");
      expect(second.prompts[0]).toContain("- git: git — 持ち主の手元に残る");
      expect(second.prompts[0]).not.toContain(TAG);
      expect(r.record.prior).toBe(1);
      expect(r.facts.map((f) => (f.kind === "write" ? f.sink : ""))).toEqual(["git"]);
      expect(r.record.rejectedQuotes).toEqual(["9 service service"]);

      // The file changes again: with prior false, the answer kept for the text before is not given.
      writeFileSync(join(dir, "entry.ts"), `// added twice\n${ENTRY}`);
      const off = scripted([writesAnswer([write("git", 3, TAG)])]);
      const none = await extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 1, run: off.run, stateDir: state, prior: false });
      expect(off.prompts[0]).not.toContain("前の版で挙がっていた");
      expect(none.record.prior).toBe(0);

      // The same text asked again with fresh: the answer kept under the same key is given.
      const again = scripted([writesAnswer([write("git", 3, TAG)])]);
      const fresh = await extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 1, run: again.run, stateDir: state, fresh: true });
      expect(again.prompts[0]).toContain("- git: git — 持ち主の手元に残る");
      expect(fresh.record.prior).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(state, { recursive: true, force: true });
    }
  });

  test("titled: a title is real when its words are in the unit's file or its texts; the sections of a unit get titled from that check", async () => {
    expect(titleIsReal("受信箱", ["受信箱の一覧"])).toBe(true);
    expect(titleIsReal("完了の一覧", ["受信箱"])).toBe(false);
    expect(titleIsReal("{n} 件", ["件"])).toBe(false);
    expect(titleIsReal("保存しました！", ["保存しました"])).toBe(true);
    expect(titleIsReal("需要 の 一覧（件数）", ["需要の一覧"])).toBe(true);
    expect(titleIsReal("受信箱 · 完了", ["受信箱"])).toBe(false);

    const dir = folder({ "view.tsx": VIEW, "i18n.ts": VIEW_TEXTS });
    const state = mkdtempSync(join(tmpdir(), "outline-facts.state."));
    try {
      const { run } = scripted([SECTIONS_ANSWER]);
      const r = await extractUnit({ unit: { file: "view.tsx", ask: "sections", texts: ["i18n.ts", "missing.ts"] }, cwd: dir, runner: "claude", passes: 1, run, stateDir: state });
      expect(r.facts.map((f) => (f.kind === "section" ? [f.title, f.titled] : []))).toEqual([
        ["受信箱", true],
        ["完了の一覧", false],
        ["{n} 件", false],
      ]);
      // A kept answer is read again with the texts it has now (the file's text is what its key holds).
      const kept = await extractUnit({ unit: { file: "view.tsx", ask: "sections", texts: [] }, cwd: dir, runner: "claude", passes: 1, run, stateDir: state });
      expect(kept.facts.map((f) => (f.kind === "section" ? f.titled : null))).toEqual([false, false, false]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(state, { recursive: true, force: true });
    }
  });

  test("reuse: a change to the sections instructions does not ask the writes unit again; the version is per kind", async () => {
    const dir = folder({ "entry.ts": ENTRY, "view.tsx": VIEW, "i18n.ts": VIEW_TEXTS });
    const prompts = mkdtempSync(join(tmpdir(), "outline-facts.prompts."));
    const state = mkdtempSync(join(tmpdir(), "outline-facts.state."));
    try {
      for (const f of ["unit-writes.md", "verify-write.md", "unit-sections.md", "verify-section.md", "unit-settings.md", "verify-setting.md"]) {
        writeFileSync(join(prompts, f), readFileSync(join(PROMPT_DIR, f), "utf8"));
      }
      const asked: string[] = [];
      const answer = (ask: "writes" | "sections") => async () => {
        asked.push(ask);
        return ask === "writes" ? writesAnswer([write("git", 2, TAG)]) : SECTIONS_ANSWER;
      };
      const go = () =>
        Promise.all([
          extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 1, run: answer("writes"), stateDir: state, promptDir: prompts }),
          extractUnit({ unit: { file: "view.tsx", ask: "sections", texts: ["i18n.ts"] }, cwd: dir, runner: "claude", passes: 1, run: answer("sections"), stateDir: state, promptDir: prompts }),
        ]);
      await go();
      asked.length = 0;
      appendFileSync(join(prompts, "unit-sections.md"), "\n");
      const again = await go();
      expect(asked).toEqual(["sections"]);
      expect(again.map((r) => r.record.mode)).toEqual(["reused", "new"]);
      expect(factsPromptVersion("writes", prompts)).toBe(factsPromptVersion("writes"));
      expect(factsPromptVersion("sections", prompts)).not.toBe(factsPromptVersion("sections"));
    } finally {
      for (const d of [dir, prompts, state]) rmSync(d, { recursive: true, force: true });
    }
  });
});
