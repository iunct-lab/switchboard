import { describe, expect, test } from "bun:test";
import { FINDINGS_SHAPE, REVIEW_RULES, REVIEWER_NOTE, reviewPrompt, withFindingsShape } from "./review-note.ts";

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

describe("REVIEW_RULES scope", () => {
  test("a problem the change did not make goes to Read outside the diff, and an unreachable input is a nit", () => {
    const lines = REVIEW_RULES.split("\n");
    const outside = lines.find((l) => l.startsWith("A problem in behaviour this change did not alter"))!;
    expect(outside).toContain("is not a finding");
    expect(outside).toContain("`### Read outside the diff`");
    expect(outside).toContain("with no weight mark");
    expect(outside).toContain("makes that place worse than the base, it is a should-fix");
    expect(outside).toContain("an acceptance criterion or a 守る条件 this change claims and leaves unmet");
    expect(outside).toContain("an entry point or sibling path it leaves open");
    const unreachable = lines.find((l) => l.startsWith("A blocker or should-fix whose Scenario needs an input that no caller"))!;
    expect(unreachable).toContain("cannot be sent from outside");
    expect(unreachable).toContain("is written as a nit");
  });

  test("what a reviewer could not confirm by running goes under Intent and design, not into a finding; a job without rules sends it to its notes", () => {
    for (const note of Object.values(REVIEWER_NOTE)) expect(note).toContain("say so under `### Intent and design`, not as a finding");
    for (const runner of ["codex", "claude"] as const) {
      const p = reviewPrompt("x", runner, false, false);
      expect(p).toContain("say so in your notes");
      expect(p).not.toContain("say so in a finding");
    }
  });
});

describe("REVIEW_RULES follow-up viewpoints", () => {
  test("a follow-up round finishes the viewpoints against the whole diff at this head and lists each under Viewpoints covered", () => {
    const lines = REVIEW_RULES.split("\n");
    const followUp = lines.find((l) => l.startsWith("Follow-up rounds."))!;
    expect(followUp).toContain("The viewpoints in `_review/viewpoints.md` are the exception");
    expect(followUp).toContain("against the whole diff (`_review/diff.patch`, made again at this head)");
    expect(followUp).toContain("list it under `### Viewpoints covered`, even when an earlier round covered it at another head");
  });
});

describe("withFindingsShape", () => {
  test("instructions with no line shape get it at the end; instructions that have it are left as they are", () => {
    const added = withFindingsShape("Look at the diff.\n\n");
    expect(added).toBe(`Look at the diff.\n\n${FINDINGS_SHAPE}`);
    for (const part of ["### Findings", "- [blocker|should-fix|nit|question] `path:line` — ", "- none"]) expect(added).toContain(part);
    expect(withFindingsShape(added)).toBe(added);
  });
});
