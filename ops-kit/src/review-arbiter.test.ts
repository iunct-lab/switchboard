import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import { arbiterPrompt, checkRulings, NOTE_ROW_SHAPES, RULINGS_HEADING, roundOutputs, VIEWPOINTS_HEADING } from "./review-arbiter.ts";

const ok = `${RULINGS_HEADING}\n- [implementer] \`a.ts:1\` — rule: README Design rules\n\n${VIEWPOINTS_HEADING}\n- error paths — covered\n`;

describe("review-arbiter prompt", () => {
  test("one round: material only, viewpoints, rule-based ruling, implementer when no rule, the two sections, the sides, and Not fixed: is not ruled on", () => {
    const p = arbiterPrompt(["claude.md", "attack.md"]);
    for (const f of ["handled.md", "viewpoints.md", "tests/", "pbi.md", "design-rules.md", "docs/design", "_review/exhaust.md"]) expect(p).toContain(f);
    expect(p).toContain("do not read the whole diff");
    expect(p).toContain("rule for the implementer and write `none`");
    expect(p).toContain("(not a paragraph that only restates what the code does)");
    expect(p).toContain("covered");
    expect(p).toContain("- [implementer|reviewer|in|out] `path:line` — rule: ");
    expect(p).toContain("A finding marked `Not fixed:` that the implementer fixes is not ruled on and gets no line");
    // a Not fixed: finding the implementer closed without a commit is still ruled on (it is the second kind)
    expect(p).toContain("One the implementer closed without pushing a commit is the second kind above, and is ruled on.");
    expect(p).toContain("`exhaust.md` (the output of the exhaust round");
    expect(p).toContain("`Disputes:`");
    expect(p).toContain(RULINGS_HEADING);
    expect(p).toContain(VIEWPOINTS_HEADING);
    expect(p).toContain("for display only");
    // there is no second round
    for (const gone of ["fix.range-diff", "[fixed", "second and last round"]) expect({ gone, found: p.includes(gone) }).toEqual({ gone, found: false });
  });
});

describe("review-arbiter round outputs", () => {
  test("roundOutputs names the files whose first non-empty line is ### Findings, in name order; the prompt lists them, and says none when there are none", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-kit.arbiter.rounds."));
    try {
      writeFileSync(join(dir, "claude.md"), "### Findings\n- none\n");
      writeFileSync(join(dir, "fix-review-1.md"), "\n\n### Findings\n- none\n");
      writeFileSync(join(dir, "attack.md"), "### Findings\n- none\n");
      writeFileSync(join(dir, "prompt.md"), "You are a reviewer.\n### Findings\n");
      writeFileSync(join(dir, "arbiter.md"), "### Rulings\n- none\n");
      expect(roundOutputs(dir)).toEqual(["attack.md", "claude.md", "fix-review-1.md"]);
      const p = arbiterPrompt(roundOutputs(dir));
      expect(p).toContain("the output of each round, which are these files: `attack.md`, `claude.md`, `fix-review-1.md`");
      expect(p).not.toContain("`prompt.md`");
      expect(p).not.toContain("`arbiter.md`");
      expect(arbiterPrompt([])).toContain("which are these files: `none`");
      expect(arbiterPrompt([])).toContain("read the `_review/*.md` files yourself");
      // An output with a line before `### Findings` is not listed, so even a non-empty list sends the arbiter to the other files first.
      expect(p).toContain("An output with text before `### Findings` is not in that list");
      expect(p).toContain("A viewpoint is `covered` only when");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("review-arbiter check", () => {
  test("a note in parentheses after the place keeps the side, place and rule; two places or an unclosed note stay unreadable", () => {
    const read = (rows: string[]) => checkRulings(`${RULINGS_HEADING}\n${rows.join("\n")}\n\n${VIEWPOINTS_HEADING}\n- none\n`);
    const rows = [
      "- [in] `src/a.ts:52` (a setting gets its file only when names collide) — rule: `pbi.md` conditions",
      "- [in] `src/a.ts:52` (an output gets a suffix) — rule: `pbi.md` conditions",
      "- [in] `src/a.ts:240` (two groups get the same `members`, so only one is filed) — rule: `pbi.md` criterion 3",
      "- [in] `src/a.ts:240` (`load()` drops a declined group) — rule: `pbi.md` criterion 3",
      "- [in] `src/a.ts:218` (different groups share one key) — rule: `pbi.md` criterion 1",
      "- [in] `src/a.ts:240` (`from:` reads `app:model・app:model`) — rule: `pbi.md` criterion 3",
    ];
    expect(read(rows)).toEqual({ closed: [], reviewerSide: rows, missing: [], unreadable: [] });
    expect(read(rows.map((r) => r.replace("[in]", "[out]"))).closed).toEqual(["src/a.ts:52", "src/a.ts:52", "src/a.ts:240", "src/a.ts:240", "src/a.ts:218", "src/a.ts:240"]);
    for (const bad of ["- [out] `a.ts:1` (x) and `b.ts:2` (y) — rule: none", "- [out] `a.ts:1` (x), `b.ts:2` — rule: none", "- [out] `a.ts:1` (x — rule: none", "- [out] `a.ts:1` and `b.ts:2` — rule: none"]) expect(read([bad])).toEqual({ closed: [], reviewerSide: [], missing: [], unreadable: [bad] });
  });

  test("a reviewer row whose rule is none reads as the implementer's side; one with a rule is the reviewer's", () => {
    expect(checkRulings(`${RULINGS_HEADING}\n- [reviewer] \`a.ts:1\` — rule: none\n\n${VIEWPOINTS_HEADING}\n- none\n`)).toEqual({ closed: ["a.ts:1"], reviewerSide: [], missing: [], unreadable: [] });
    const row = "- [reviewer] `a.ts:1` — rule: README.md:40";
    expect(checkRulings(`${RULINGS_HEADING}\n${row}\n\n${VIEWPOINTS_HEADING}\n- none\n`)).toMatchObject({ reviewerSide: [row], closed: [] });
    for (const none of ["`none`", "None"]) expect(checkRulings(`${RULINGS_HEADING}\n- [reviewer] \`a.ts:1\` — rule: ${none}\n${VIEWPOINTS_HEADING}\n- none\n`).reviewerSide).toEqual([]);
  });

  test("in and out: a rule that is not none keeps an in finding for the reviewer, an out finding and an in finding with rule none are closed, and fixed is no side any more", () => {
    const rows = ["- [in] `a.ts:1` — rule: PBI acceptance criterion 2", "- [in] `b.ts:2` — rule: none", "- [out] `c.ts:3-9` — rule: none", "- [out] `d.ts:4` — rule: README.md:40", "- [implementer] `e.ts:5` — rule: README.md:41"];
    expect(checkRulings(`${RULINGS_HEADING}\n${rows.join("\n")}\n\n${VIEWPOINTS_HEADING}\n- none\n`)).toEqual({ closed: ["b.ts:2", "c.ts:3", "d.ts:4", "e.ts:5"], reviewerSide: [rows[0]!], missing: [], unreadable: [] });
    expect(checkRulings(`${RULINGS_HEADING}\n- [fixed] \`a.ts:1\` — rule: README.md:40\n\n${VIEWPOINTS_HEADING}\n- none\n`).unreadable).toHaveLength(1);
  });

  test("a missing viewpoint is reported; a section missing or a row that does not parse is unreadable", () => {
    expect(checkRulings(`${RULINGS_HEADING}\n- none\n${VIEWPOINTS_HEADING}\n- a — covered\n- b — c — missing\n`).missing).toEqual(["- b — c — missing"]);
    expect(checkRulings("### Findings\n- none\n").unreadable).toHaveLength(2);
    expect(checkRulings(`${RULINGS_HEADING}\n- [maybe] \`a.ts:1\` — rule: x\n${VIEWPOINTS_HEADING}\n- none\n`).unreadable).toHaveLength(1);
    // a section shown only inside a fence is no section
    expect(checkRulings(`\`\`\`\n${RULINGS_HEADING}\n- none\n\`\`\`\n${VIEWPOINTS_HEADING}\n- none\n`).unreadable).toHaveLength(1);
  });

  // the shape of the two outputs of 2026-11-27 and 2026-11-28 that could not be read: correct rows, then notes with no heading of their own
  const notes = ["", "Notes for the record:", "- **Scope of the rulings:** the findings marked `Disputes:`.", "- **Missing material:** `_review/viewpoints.md` was not there, so I wrote `- none`.", "  | Test file | Passed |", "  |---|---|"].join("\n");

  test("notes after the rows, with no heading, do not make the output unreadable; the rows before them count as written", () => {
    expect(checkRulings(`${RULINGS_HEADING}\n- [implementer] \`a.ts:1\` — rule: none\n\n${VIEWPOINTS_HEADING}\n- none\n${notes}\n`)).toEqual({ closed: ["a.ts:1"], reviewerSide: [], missing: [], unreadable: [] });
    const row = "- [reviewer] `a.ts:1` — rule: README.md:40";
    expect(checkRulings(`${RULINGS_HEADING}\n${row}\n${notes}\n\n${VIEWPOINTS_HEADING}\n- a — missing\n${notes}\n`)).toEqual({ closed: [], reviewerSide: [row], missing: ["- a — missing"], unreadable: [] });
  });

  test("a row written after a note is not dropped: it counts when it parses and is unreadable when it does not", () => {
    const late = "- [reviewer] `b.ts:2` — rule: README.md:41";
    const r = checkRulings(`${RULINGS_HEADING}\n- none\n${notes}\n${late}\n- [maybe] \`c.ts:3\` — rule: x\n* [reviewer] \`d.ts:4\` — rule: y\n\n${VIEWPOINTS_HEADING}\n- a — covered\n${notes}\n- b — missing\n- c - missing.\n`);
    expect(r).toEqual({ closed: [], reviewerSide: [late], missing: ["- b — missing"], unreadable: ["- [maybe] `c.ts:3` — rule: x", "* [reviewer] `d.ts:4` — rule: y", "- c - missing."] });
  });

  test("before any note, a list item off the format is still unreadable", () => {
    expect(checkRulings(`${RULINGS_HEADING}\n- [implementer] \`a.ts:1\` — rule: none\n- implementer \`b.ts:2\` — rule: none\n${VIEWPOINTS_HEADING}\n- a — covered\n- b: covered\n`).unreadable).toEqual(["- implementer `b.ts:2` — rule: none", "- b: covered"]);
  });

  test("a ruling or a viewpoint off the format is unreadable in whatever shape, before any row and after a note", () => {
    const rulings = (body: string) => `${RULINGS_HEADING}\n${body}\n\n${VIEWPOINTS_HEADING}\n- none\n`;
    const viewpoints = (body: string) => `${RULINGS_HEADING}\n- none\n\n${VIEWPOINTS_HEADING}\n${body}\n`;
    const off = [
      // no row read yet: the first line is not a note, whatever it is
      rulings("[reviewer] `a.ts:1` — rule: README.md:40"),
      rulings("1. [reviewer] `a.ts:1` — rule: README.md:40"),
      rulings("| side | place | rule |\n|---|---|---|\n| reviewer | `a.ts:1` | README.md:40 |"),
      rulings("I rule for the reviewer on `a.ts:1` (README.md:40)."),
      viewpoints("security — missing"),
      viewpoints("Results:\n- security — missing (no round read it)"),
      // after a note: a line that says a side or a verdict is still a row
      rulings("- none\nOne more:\n- [reviewer side] `a.ts:1` — rule: README.md:40"),
      rulings("- none\nOne more:\n[reviewer] `a.ts:1` — rule: README.md:40"),
      rulings("- none\nOne more:\n| reviewer | `a.ts:1` | README.md:40 |"),
      rulings("- none\nOne more:\nI kept `[**reviewer**]` for `a.ts:1`."),
      viewpoints("- a — covered\nAlso:\n1. security — missing"),
      viewpoints("- a — covered\nAlso:\n| security | missing |"),
      // a side with no brackets, `rule:`, a verdict after a colon
      rulings("- none\n* reviewer `b.ts:2` — rule: README.md:40"),
      rulings("- none\nAlso:\n- **reviewer** `b.ts:2` — rule: README.md:40"),
      rulings("- none\nAlso:\n- for `b.ts:2` the rule: README.md:40 holds"),
      viewpoints("- a — covered\nsecurity: missing"),
      viewpoints("- a — covered\nAlso:\n- security: missing"),
    ];
    for (const text of off) expect({ text, unreadable: checkRulings(text).unreadable.length > 0 }).toEqual({ text, unreadable: true });
  });

  test("each shape the notes are searched for has a line only it catches, and that line is unreadable after a note", () => {
    const only: Record<keyof typeof NOTE_ROW_SHAPES, string[]> = {
      "opens with a bracket": ["1. [x] `b.ts:2` README.md:40"],
      "opens with a side": ["- reviewer `b.ts:2` — README.md:40", "- __reviewer__ `b.ts:2` — README.md:40"],
      "a side in brackets": ["for `b.ts:2` I keep [the reviewer] side"],
      "in or out in brackets": ["for `b.ts:2` the call is [out]", "for `b.ts:2` the call is [ **in** ]"],
      "a side or a verdict after a table bar": ["security | missing", "| security | missing"],
      "a side or a verdict before a table bar": ["`b.ts:2` reviewer | README.md:40"],
      "rule:": ["for `b.ts:2` the rule: README.md:40 holds"],
      "a verdict after a dash or a colon": ["security—missing", "- security — __missing__", "- security: _missing_", "2. security - covered", "- **security:** missing", "- __security —__ missing"],
    };
    for (const [shape, lines] of Object.entries(only)) {
      for (const line of lines) {
        const hit = Object.entries(NOTE_ROW_SHAPES).filter(([, re]) => new RegExp(re, "i").test(line)).map(([name]) => name);
        expect({ line, hit }).toEqual({ line, hit: [shape] });
        for (const text of [`${RULINGS_HEADING}\n- none\nAlso:\n${line}\n\n${VIEWPOINTS_HEADING}\n- none\n`, `${RULINGS_HEADING}\n- none\n\n${VIEWPOINTS_HEADING}\n- a — covered\nAlso:\n${line}\n`]) expect({ text, unreadable: checkRulings(text).unreadable }).toEqual({ text, unreadable: [line] });
      }
    }
    // a note that says none of them is not a row
    for (const line of ["- **Missing material:** `_review/tests/` was not there.", "- the implementer replied \"fixed\" to each; a well-covered path", "  | Test file | Passed |", "- the finding is [in scope] of the PBI", "- see [out of scope] in the PBI"]) expect({ line, row: Object.values(NOTE_ROW_SHAPES).some((re) => new RegExp(re, "i").test(line)) }).toEqual({ line, row: false });
  });

  test("the prompt names a place for notes, and an output that uses it reads", () => {
    expect(arbiterPrompt([])).toContain("under a `### Notes` heading");
    expect(checkRulings(`${ok}\n### Notes\n- [x] read \`handled.md\`\nviewpoints.md — missing\n`)).toEqual({ closed: ["a.ts:1"], reviewerSide: [], missing: [], unreadable: [] });
  });

  test("a place that is a range of lines, as a review may write a finding's, reads", () => {
    const row = "- [reviewer] `a.ts:10-20` — rule: README.md:40";
    expect(checkRulings(`${RULINGS_HEADING}\n${row}\n- [implementer] \`b.ts:3-4\` — rule: none\n${VIEWPOINTS_HEADING}\n- none\n`)).toEqual({ closed: ["b.ts:3"], reviewerSide: [row], missing: [], unreadable: [] });
  });

  test("the command: exit 0 / 1 (reviewer side, missing) / 2 (no section, no file, bad args)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-kit.arbiter."));
    try {
      const run = async (text: string) => {
        const f = join(dir, "o.md");
        writeFileSync(f, text);
        const out: string[] = [];
        const code = await main(["review-arbiter", "check", f], undefined, (s) => out.push(s), () => {});
        return { code, out: out.join("") };
      };
      expect((await run(ok)).code).toBe(0);
      const rev = await run(ok.replace("[implementer]", "[reviewer]"));
      expect(rev.code).toBe(1);
      expect(rev.out).toContain("`a.ts:1`");
      expect((await run(ok.replace("covered", "missing"))).code).toBe(1);
      expect((await run(ok + notes)).code).toBe(0);
      expect((await run(ok.replace("[implementer]", "[reviewer]") + notes)).code).toBe(1);
      expect((await run("nothing\n")).code).toBe(2);
      expect(await main(["review-arbiter", "check", join(dir, "none.md")], undefined, () => {}, () => {})).toBe(2);
      expect(await main(["review-arbiter", "check"], undefined, () => {}, () => {})).toBe(2);
      // the folder is required: no argument, and a path that is not a folder, are usage errors
      expect(await main(["review-arbiter", "prompt"], undefined, () => {}, () => {})).toBe(2);
      expect(await main(["review-arbiter", "prompt", join(dir, "none.md")], undefined, () => {}, () => {})).toBe(2);
      writeFileSync(join(dir, "claude.md"), "### Findings\n- none\n");
      const p: string[] = [];
      expect(await main(["review-arbiter", "prompt", dir], undefined, (s) => p.push(s))).toBe(0);
      expect(p.join("")).toContain("Not fixed:");
      expect(p.join("")).toContain("`claude.md`");
      // the second round is gone: the flag is a usage error
      expect(await main(["review-arbiter", "prompt", "--follow-up"], undefined, () => {}, () => {})).toBe(2);
      expect(await main(["review-arbiter", "prompt", dir, "x"], undefined, () => {}, () => {})).toBe(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
