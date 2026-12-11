// test-reads: none
import { describe, expect, test } from "bun:test";
import { confirmResult } from "./job-confirm.ts";

// A confirm's output: one `- <n>: <verdict> — <where>` line per acceptance line, in its `### Lines` section.

describe("confirmResult", () => {
  test("reads each verdict and where it is: confirmed, met, unmet, and cannot with the reason it names", () => {
    const text = [
      "[claude] confirm",
      "",
      "### Lines",
      "- 1: confirmed — `packages/core/src/x.test.ts` の実行結果（bun test の 3 pass）",
      "- 2: met — 補った: `ops-kit/src/y.ts:12` で確かめた",
      "- 3: unmet — `docs/design/z.md` に該当の文が無い",
      "- 4: cannot — [画面] 画面の見た目は、この回では撮れない（headless ブラウザが無い）",
      "",
      "### Notes",
      "- nothing else",
    ].join("\n");
    expect(confirmResult(text)).toEqual({
      lines: [
        { n: 1, verdict: "confirmed", where: "`packages/core/src/x.test.ts` の実行結果（bun test の 3 pass）" },
        { n: 2, verdict: "met", where: "補った: `ops-kit/src/y.ts:12` で確かめた" },
        { n: 3, verdict: "unmet", where: "`docs/design/z.md` に該当の文が無い" },
        { n: 4, verdict: "cannot", where: "[画面] 画面の見た目は、この回では撮れない（headless ブラウザが無い）" },
      ],
    });
  });

  test("a line off the shape is counted as unreadable, not taken for a verdict: an unknown word, no number, no em dash, number 0", () => {
    const text = ["### Lines", "- 1: maybe — x", "- 2: met", "- 0: met — x", "- 3: met — ok"].join("\n");
    expect(confirmResult(text)).toEqual({ lines: [{ n: 3, verdict: "met", where: "ok" }], unreadable: 3 });
  });

  test("an output with no Lines section is no confirm (null), so a review's Findings output is not read as one", () => {
    expect(confirmResult("### Findings\n- none\n")).toBeNull();
    expect(confirmResult("no section at all")).toBeNull();
  });

  test("a Lines section with no line in it is unreadable: it confirms nothing", () => {
    expect(confirmResult("### Lines\n\n### Notes\n- x")).toEqual({ lines: [], unreadable: 1 });
  });

  test("the section ends at the next heading; a line after it is not a confirmed line", () => {
    expect(confirmResult("### Lines\n- 1: met — a\n### Notes\n- 2: met — b")).toEqual({ lines: [{ n: 1, verdict: "met", where: "a" }] });
  });
  test("a number written twice says two things of one line: neither is kept, both are unreadable; CRLF line ends are read", () => {
    expect(confirmResult("### Lines\n- 1: confirmed — a\n- 1: unmet — b\n- 2: met — c")).toEqual({ lines: [{ n: 2, verdict: "met", where: "c" }], unreadable: 2 });
    expect(confirmResult("### Lines\r\n- 1: met — a\r\n- 2: cannot — b\r\n")).toEqual({ lines: [{ n: 1, verdict: "met", where: "a" }, { n: 2, verdict: "cannot", where: "b" }] });
  });
});
