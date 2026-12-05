/**
 * The instruction of an exhaust round (`ops-kit job request review --as exhaust`): after a finding was raised again as `Not fixed:` a second
 * time, one session lists the rest of the cases that break at that one place, so the next fix is written once for all of them. One place,
 * printed by `ops-kit review-exhaust prompt <path:line> <file>`, so the cross-runner-review skill does not carry a copy. It looks at the
 * one place only: it does not ask for the whole pull request to be read again.
 */
const PLACE = /^[^\s`:]+:\d+(?:-\d+)?$/;

/** Whether `place` has the shape of a finding's place, `path:line` or `path:line-line`. */
export const isPlace = (place: string): boolean => PLACE.test(place);

/** `earlier` is the line of the earlier round's finding at the place (the caller copies it as the round wrote it). */
export function exhaustPrompt(place: string, earlier: string): string {
  return [
    `You are reviewing one place of a pull request in this repository, with no prior context: \`${place}\`. An earlier round raised a finding there and, after the implementer's fixes, raised it again as \`Not fixed:\` twice. The earlier finding, as the round wrote it:`,
    "",
    earlier.trimEnd(),
    "",
    "Your task is to list, now, every case that still breaks at that place, so that the next fix covers all of them at once. Look at this place only: the code at and around it as it is now, its callers and the values it reads. Do not read the rest of the pull request again and do not raise points about other places; a point outside this place is not yours to raise.",
    "",
    "List every input or state for which the code at this place gives a wrong result or breaks a condition the review's material (`_review/pbi.md`, `_review/design-rules.md`) says must hold. Consider each kind: empty, missing and unknown values; the boundaries of a range; repeated and concurrent calls; another spelling of the same input; an order of events other than the usual one; a failure of what the code calls. For each case you find, write a test under `_review/tests/` that fails on the code as it is now, run it to see it fail, and name it on the finding's line with `Test: _review/tests/<file>`. A case you cannot show with a failing test is written as a nit or a question, not as a blocker or should-fix.",
    "",
    "Output, in Markdown, and nothing before the first line of the section:",
    "",
    "### Findings",
    "One line per case, or the single line `- none` when nothing at this place breaks:",
    "- [blocker|should-fix|nit|question] `path/from/repo/root.ts:LINE` — one sentence. Scenario: what input/state leads to what wrong result. Evidence: a test that shows the break, or the written rule relied on (`path:line` or section) — on blocker and should-fix lines only. Test: _review/tests/<file> — the test that fails.",
    "",
    "Do not write `Disputes:` or `Not fixed:` on these lines: each case is a finding of its own. Anything else you want on record goes after the section, under a `### Notes` heading.",
    "",
  ].join("\n");
}
