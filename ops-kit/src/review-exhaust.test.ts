import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import { exhaustPrompt, isPlace } from "./review-exhaust.ts";

const EARLIER = "- [should-fix] `src/a.ts:42` — the cap is not applied. Scenario: an empty list. Not fixed: src/a.ts:40";

describe("review-exhaust prompt", () => {
  test("names the one place and carries the earlier finding's line as it was written", () => {
    const p = exhaustPrompt("src/a.ts:42", `${EARLIER}\n`);
    expect(p).toContain("`src/a.ts:42`");
    expect(p).toContain(EARLIER);
    for (const part of ["### Findings", "- none", "Test: _review/tests/", "- [blocker|should-fix|nit|question]"]) expect(p).toContain(part);
  });

  test("looks at that place only: no instruction to read the pull request again, and no Disputes / Not fixed on the lines it asks for", () => {
    const p = exhaustPrompt("src/a.ts:42", EARLIER);
    for (const word of ["fix.range-diff", "whole", "diff.patch", "pr.md"]) expect(p).not.toContain(word);
    expect(p).toContain("Look at this place only");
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

  test("prints the prompt with the file's line; a bad place, a missing file and extra arguments are exit 2", async () => {
    const W = mkdtempSync(join(tmpdir(), "exhaust-prompt-"));
    try {
      const file = join(W, "earlier.md");
      writeFileSync(file, EARLIER);
      const ok = await run(["review-exhaust", "prompt", "src/a.ts:42", file]);
      expect(ok.code).toBe(0);
      expect(ok.out).toContain(EARLIER);
      expect(ok.out).toContain("`src/a.ts:42`");
      expect((await run(["review-exhaust", "prompt", "src/a.ts", file])).code).toBe(2);
      expect((await run(["review-exhaust", "prompt", "src/a.ts:42", join(W, "none.md")])).code).toBe(2);
      expect((await run(["review-exhaust", "prompt", "src/a.ts:42"])).code).toBe(2);
      expect((await run(["review-exhaust", "prompt", "src/a.ts:42", file, "x"])).code).toBe(2);
      expect((await run(["review-exhaust", "check", "src/a.ts:42", file])).code).toBe(2);
    } finally {
      rmSync(W, { recursive: true, force: true });
    }
  });
});
