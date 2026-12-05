import { describe, expect, test } from "bun:test";
import { REVIEW_RULES, REVIEWER_NOTE } from "./review-note.ts";

describe("REVIEW_RULES marks", () => {
  test("a dispute and a fix that is not there are two marks, each with its own sentence; the old single mark is gone", () => {
    const lines = REVIEW_RULES.split("\n");
    const disputes = lines.find((l) => l.includes("raise it once more, ending its line with ` Disputes: <path:line of the earlier finding>`"))!;
    expect(disputes).toContain("the arbiter rules on it by the written rules");
    const earlier = lines.find((l) => l.startsWith("Earlier findings."))!;
    expect(earlier).toContain("ending its line with ` Not fixed: <path:line of the earlier finding>`, when it is not");
    expect(earlier).toContain("A `Not fixed:` finding is not ruled on by the arbiter");
    expect(earlier).toContain("if the implementer closes it without a commit instead, the arbiter rules on it");
    // the same decision as a finding whose reply said fixed is a Not fixed: too
    expect(lines.find((l) => l.startsWith("When a blocker or should-fix is about the same decision"))).toContain("end its line with ` Not fixed: <path:line of the earlier finding>`");
    expect(REVIEW_RULES).not.toContain("Repeat of:");
    for (const runner of ["codex", "claude"] as const) expect(REVIEWER_NOTE[runner]).toContain("` Disputes: <path:line");
  });
});
