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
    const kept = await extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 2, run: yes.run, stateDir: state });
    expect(yes.prompts).toHaveLength(3);
    expect(yes.prompts[2]).toContain("次の種類の書き込み");
    expect(kept.facts.map((f) => (f.kind === "write" ? f.sink : ""))).toEqual(["git", "file"]);
    expect(kept.record.disputed).toEqual(["entry.ts#file"]);
    expect(kept.record.verifiedNo).toEqual([]);

    const no = scripted([pass1, pass2, verify(false)]);
    const dropped = await extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 2, run: no.run, stateDir: state });
    expect(dropped.facts.map((f) => (f.kind === "write" ? f.sink : ""))).toEqual(["git"]);
    expect(dropped.record.verifiedNo).toEqual(["entry.ts#file"]);

    // Both passes give the same sink: the check is not asked.
    const agree = scripted([pass1, writesAnswer([write("git", 42, TAG), write("file", 3, WRITE)])]);
    await extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 2, run: agree.run, stateDir: state });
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
    const r = await extractUnit({ unit: { file: "part.tsx", ask: "sections" }, cwd: dir, runner: "claude", passes: 2, run, stateDir: state });
    expect(prompts).toHaveLength(4);
    expect(prompts[3]).toContain("種類は notice");
    expect(r.facts.map((f) => f.kind)).toEqual(["section", "notice"]);
    expect(r.record.rejectedQuotes).toEqual(["5 作り話"]);
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  });

  test("the prompt of a writes or sections unit and its check carry every line of the file with its number, as it is; a settings unit's do not", async () => {
    const quote = `log.replace("{SOURCE}", "$& $1 $$ {FILE} {CLAIM} {KIND}");`;
    const lines = ["// $` $' {SINK} {TITLE} {KEY}", quote, "", "export {};"];
    const source = lines.map((l, i) => `${i + 1}\t${l}`).join("\n");
    const answers = {
      writes: [writesAnswer([write("file", 2, quote)]), writesAnswer([]), JSON.stringify({ writes: true, line: 2, quote })],
      sections: [
        JSON.stringify({ items: [{ kind: "section", title: "{SOURCE}", line: 2, quote, what: "節" }] }),
        JSON.stringify({ items: [] }),
        JSON.stringify({ shown: true, line: 2, quote }),
      ],
      settings: [
        JSON.stringify({ items: [{ key: "{SOURCE}", label: "値", what: "値", line: 2, quote }] }),
        JSON.stringify({ items: [] }),
        JSON.stringify({ holds: true, line: 2, quote }),
      ],
    };
    const dir = folder({ "entry.ts": `${lines.join("\n")}\n` });
    const state = mkdtempSync(join(tmpdir(), "outline-facts.state."));
    try {
      for (const ask of ["writes", "sections", "settings"] as const) {
        const { run, prompts } = scripted([...answers[ask]]);
        const r = await extractUnit({ unit: { file: "entry.ts", ask }, cwd: dir, runner: "claude", passes: 2, run, stateDir: state });
        expect(prompts).toHaveLength(3);
        // With the source in the prompt, the runner wrote its expressions (`${runner}`) as the keys of the settings.
        for (const p of prompts) expect(p.endsWith(`\n\n${source}\n`)).toBe(ask !== "settings");
        // The claim of the check keeps the placeholder-like words it quotes.
        expect(prompts[2]).toContain(JSON.stringify(quote));
        // The line numbers are not part of the file: the answer's quote is checked against the file's own text.
        expect(r.facts.map((f) => f.line)).toEqual([2]);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(state, { recursive: true, force: true });
    }
  });

  test("every build asks every unit again: an unchanged file is asked again, and each answer is written to the state folder", async () => {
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
    const go = (c: { run: UnitRun }) => Promise.all(units.map((unit) => extractUnit({ unit, cwd: dir, runner: "claude", passes: 1, run: c.run, stateDir: state })));

    const first = counting();
    await go(first);
    expect(first.asked.sort()).toEqual(["entry.ts", "other.ts"]);

    const same = counting();
    await go(same);
    expect(same.asked.sort()).toEqual(["entry.ts", "other.ts"]);
    expect(keptFor(state, "entry.ts")).toHaveLength(1);
    expect(keptFor(state, "other.ts")).toHaveLength(1);

    writeFileSync(join(dir, "other.ts"), "// other, changed\nawait Bun.write(out, text);\n");
    const changed = counting();
    await go(changed);
    expect(changed.asked.sort()).toEqual(["entry.ts", "other.ts"]);
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  });

  test("every build asks: one file asked for two kinds is asked for both kinds again", async () => {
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
    await go();
    expect(asked.sort()).toEqual(["settings", "writes"]);
    rmSync(dir, { recursive: true, force: true });
    rmSync(state, { recursive: true, force: true });
  });

  test("the key is the instructions' version, the ask and the hash of the file's text", () => {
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
  test("no earlier answer is given: a changed file is asked without the facts of the answer its previous text had", async () => {
    const dir = folder({ "entry.ts": ENTRY });
    const state = mkdtempSync(join(tmpdir(), "outline-facts.state."));
    try {
      const first = scripted([writesAnswer([write("git", 2, TAG)])]);
      await extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 1, run: first.run, stateDir: state });
      // One line is added above: the file has a new text, and the answer kept for the old text is not given to the runner.
      writeFileSync(join(dir, "entry.ts"), `// added\n${ENTRY}`);
      const second = scripted([writesAnswer([write("git", 3, TAG)])]);
      const r = await extractUnit({ unit: { file: "entry.ts", ask: "writes" }, cwd: dir, runner: "claude", passes: 1, run: second.run, stateDir: state });
      expect(second.prompts[0]).not.toContain("前の版");
      // The words of the earlier answer (the file has the quoted line itself, which the prompt now carries).
      expect(second.prompts[0]).not.toContain("持ち主の手元に残る");
      expect(r.facts.map((f) => (f.kind === "write" ? f.sink : ""))).toEqual(["git"]);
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
      // Each build reads the texts it has now: the same answer is checked against no texts here.
      const kept = await extractUnit({ unit: { file: "view.tsx", ask: "sections", texts: [] }, cwd: dir, runner: "claude", passes: 1, run: scripted([SECTIONS_ANSWER]).run, stateDir: state });
      expect(kept.facts.map((f) => (f.kind === "section" ? f.titled : null))).toEqual([false, false, false]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(state, { recursive: true, force: true });
    }
  });

  test("the version of the instructions is per kind: a change to the sections instructions changes the sections key only", async () => {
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
      expect(asked.sort()).toEqual(["sections", "writes"]);
      expect(again.map((r) => r.file)).toEqual(["entry.ts", "view.tsx"]);
      expect(factsPromptVersion("writes", prompts)).toBe(factsPromptVersion("writes"));
      expect(factsPromptVersion("sections", prompts)).not.toBe(factsPromptVersion("sections"));
    } finally {
      for (const d of [dir, prompts, state]) rmSync(d, { recursive: true, force: true });
    }
  });
});
