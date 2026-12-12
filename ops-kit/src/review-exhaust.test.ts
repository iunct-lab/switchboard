import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import { exhaustPrompt, isPlace } from "./review-exhaust.ts";

const EARLIER = "- [should-fix] `src/a.ts:42` — the cap is not applied. Scenario: an empty list. Not fixed: src/a.ts:40";

describe("review-exhaust prompt", () => {
  test("names the one place and carries the earlier finding's line as it was written", () => {
    const p = exhaustPrompt(["src/a.ts:42"], `${EARLIER}\n`);
    expect(p).toContain("`src/a.ts:42`");
    expect(p).toContain(EARLIER);
    for (const part of ["### Findings", "- none", "Test: _review/tests/", "- [blocker|should-fix|nit|question]"]) expect(p).toContain(part);
  });

  test("names every place of the same point in the first line, and reads their functions, callers and values", () => {
    const p = exhaustPrompt(["src/a.ts:42", "src/b.ts:7", "src/c.ts:1-3"], EARLIER);
    expect(p.split("\n")[0]).toContain("`src/a.ts:42`, `src/b.ts:7`, `src/c.ts:1-3`");
    expect(p.split("\n")[0]).toContain("They are places of one point");
    expect(p).toContain("these places and the functions they are in, their callers and the values they read");
  });

  test("asks for an Approach section after Findings: the one change that removes the cases, or `- none`", () => {
    const p = exhaustPrompt(["src/a.ts:42"], EARLIER);
    expect(p.indexOf("\n### Approach\n")).toBeGreaterThan(p.indexOf("\n### Findings\n"));
    expect(p).toContain("If one change of the way the code reads, keeps or orders its values");
    expect(p).toContain("Anything else you want on record goes after the section, under a `### Notes` heading.");
  });

  test("the Approach names the cases it removes by place only: a copied finding line there would be read as a second, unreadable finding", () => {
    const p = exhaustPrompt(["src/a.ts:42"], EARLIER);
    const approach = p.slice(p.indexOf("\n### Approach\n"), p.indexOf("Anything else you want on record"));
    expect(approach).toContain("the `path:line` of each case it removes");
    expect(approach).toContain("do not copy a case's line or its weight");
    expect(approach).not.toContain("the case lines it removes");
  });

  test("looks at those places only: no instruction to read the pull request again, and no Disputes / Not fixed on the lines it asks for", () => {
    const p = exhaustPrompt(["src/a.ts:42"], EARLIER);
    for (const word of ["fix.range-diff", "whole", "diff.patch", "pr.md"]) expect(p).not.toContain(word);
    expect(p).toContain("Do not read the rest of the pull request again");
    expect(p).toContain("Do not write `Disputes:` or `Not fixed:`");
  });

  test("a place has the shape path:line or path:line-line", () => {
    expect(["a.ts:1", "src/a.ts:42-50"].map(isPlace)).toEqual([true, true]);
    expect(["a.ts", "a.ts:x", "a.ts:", ":3", "a b.ts:1", ""].map(isPlace)).toEqual([false, false, false, false, false, false]);
  });
});

describe("review-exhaust prompt (command)", () => {
  const run = async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv, undefined, (s) => out.push(s), (s) => err.push(s));
    return { code, out: out.join(""), err: err.join("") };
  };

  test("prints the prompt with every place and the file's line; a bad place, no place, a missing file are exit 2", async () => {
    const W = mkdtempSync(join(tmpdir(), "exhaust-prompt-"));
    try {
      const file = join(W, "earlier.md");
      writeFileSync(file, EARLIER);
      const ok = await run(["review-exhaust", "prompt", "a.ts:1", "b.ts:2", file]);
      expect(ok.code).toBe(0);
      expect(ok.out).toContain(EARLIER);
      expect(ok.out).toContain("`a.ts:1`, `b.ts:2`");
      expect(ok.out).toContain("### Approach");
      expect((await run(["review-exhaust", "prompt", "src/a.ts:42", file])).code).toBe(0);
      expect((await run(["review-exhaust", "prompt", "a.ts:1", "src/a.ts", file])).code).toBe(2);
      expect((await run(["review-exhaust", "prompt", "a.ts:1", "b.ts:x", file])).code).toBe(2);
      expect((await run(["review-exhaust", "prompt", "a.ts:1", "b.ts:2", join(W, "none.md")])).code).toBe(2);
      expect((await run(["review-exhaust", "prompt", file])).code).toBe(2);
      expect((await run(["review-exhaust", "prompt"])).code).toBe(2);
      expect((await run(["review-exhaust", "check", "a.ts:1", file])).code).toBe(2);
    } finally {
      rmSync(W, { recursive: true, force: true });
    }
  });
});
