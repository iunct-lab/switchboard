/**
 * The arbiter's single ruling on a review that did not settle by itself: a supervising sub-agent reads the material of the
 * earlier rounds (not the PR again) and, for each finding the implementer's answer was disputed on or the implementer closed without a fix
 * and for each finding of the exhaust round, says whose side the written rules take (or whether it is in scope). The instruction (`arbiterPrompt`) and the reader of its output (`checkRulings`) are here, in one file, so the shape
 * of a line is written once. Printed by `ops-kit review-arbiter prompt`; checked by `ops-kit review-arbiter check <file>`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const RULINGS_HEADING = "### Rulings";
export const VIEWPOINTS_HEADING = "### Viewpoints";
const NOTES_HEADING = "### Notes";

const FINDINGS_HEADING = "### Findings";

/**
 * The names of the round outputs in `dir` (the `_review` folder): its `*.md` files whose first non-empty line is `### Findings`,
 * in name order. A prompt or a ruling is not one: its first line is something else.
 */
export function roundOutputs(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .filter((name) => readFileSync(join(dir, name), "utf8").split("\n").find((l) => l.trim() !== "")?.trim() === FINDINGS_HEADING)
    .sort();
}

const material = (outputs: string[]) =>
  "Material, in `_review/`: `handled.md` (earlier findings with the implementer's replies), the output of each round, which are these files: " +
  (outputs.length ? outputs.map((n) => `\`${n}\``).join(", ") : "`none`") +
  ", `viewpoints.md` (the viewpoints the review was to look at), `tests/` (the tests the change added), `exhaust.md` (the output of the exhaust round, when there is one), `pbi.md` (the PBI: acceptance criteria, out of scope, decision log), `design-rules.md` (the repository's design rules) and the `docs/design` files that concern the places the findings point at." +
  (outputs.length
    ? " An output with text before `### Findings` is not in that list, so before you answer a viewpoint `missing`, also read the other `_review/*.md` files that hold a `### Findings` section."
    : " No round output was found, so before you answer a viewpoint `missing`, read the `_review/*.md` files yourself.");

/** `outputs`: the names of the round outputs in `_review/` (`roundOutputs`). */
export function arbiterPrompt(outputs: string[]): string {
  return [
    "You are the arbiter of a review. Rule once. Do not hold a debate, and do not review the pull request again: do not read the whole diff and do not look for new findings.",
    "",
    material(outputs),
    "",
    "Read only that material; if a point needs the code, read the lines a finding names and no more.",
    "",
    "1. Viewpoints: for each viewpoint in `viewpoints.md`, say whether the earlier rounds looked at it (`covered`) or not (`missing`). A viewpoint is `covered` only when a round's output names it under `### Viewpoints covered`, or a finding or a test shows it was read.",
    "2. Rulings: rule on these findings, and no others:",
    "   - a finding marked `Disputes:` (the reviewer raised it again against the implementer's answer);",
    "   - a blocker or should-fix the implementer closed without pushing a commit (`handled.md`: the reply says not needed, or says it becomes an Issue);",
    "   - a finding of the exhaust round (`_review/exhaust.md`, when there is one).",
    "   A finding marked `Not fixed:` that the implementer fixes is not ruled on and gets no line: it is an ordinary finding. One the implementer closed without pushing a commit is the second kind above, and is ruled on.",
    "   Decide each by a rule that is written down, never by which side argued better: the README's Design rules, the PBI's acceptance criteria, out of scope and decision log, or a `docs/design` file at the place of the finding (not a paragraph that only restates what the code does). Name the rule as `path:line` or the name of its section. If no written rule supports the reviewer, rule for the implementer and write `none`.",
    "   The side of the first two kinds is `implementer` or `reviewer`. The side of a finding of the exhaust round is `in` (inside an acceptance criterion or a condition to keep: name that criterion or condition as the rule) or `out` (outside both: write `none`).",
    "",
    "Output, and nothing before the first line of the first section:",
    RULINGS_HEADING,
    "One line per finding (write `- none` when no finding was to be ruled on):",
    "- [implementer|reviewer|in|out] `path:line` — rule: <path:line or the name of the section|none>",
    "",
    VIEWPOINTS_HEADING,
    "One line per viewpoint (write `- none` when `viewpoints.md` is empty):",
    "- <viewpoint> — covered|missing",
    "",
    `Anything else you want on record (what you read, what was not there, what you ran) goes after the two sections, under a \`${NOTES_HEADING}\` heading — never inside them.`,
    "",
    "This ruling is for the record the app keeps of the job; a comment copied to the pull request is for display only.",
  ].join("\n");
}

/**
 * The place is the finding's, as a review writes it: `path:line` or `path:line-line`. A short note in parentheses may
 * follow it (it tells two findings at one place apart): one pair, with at most one more pair inside, so a row that names
 * a second place stays unreadable.
 */
export const RULING_ROW = /^- \[(implementer|reviewer|in|out)\] `([^`\t]+?:\d+(?:-\d+)?)`(?: \((?:[^()]|\([^()]*\))*\))? — rule: (.+)$/;
const ruleIsNone = (rule: string) => rule.trim().replace(/^`(.*)`$/, "$1").toLowerCase() === "none";
/** A ruling row that stands for the reviewer: `reviewer`, or `in` (inside an acceptance criterion or a condition to keep), with a rule that is not `none`. */
export function standsForReviewer(row: string): boolean {
  const m = RULING_ROW.exec(row);
  return !!m && (m[1] === "reviewer" || m[1] === "in") && !ruleIsNone(m[3]!);
}
/** The place of a ruling row's finding as `path:line` (a range `path:a-b` is `path:a`), for a row that closes the finding: the implementer's side, out of scope, or a `reviewer` / `in` row with no rule. */
export function closedPlace(row: string): string | null {
  const m = RULING_ROW.exec(row);
  if (!m || standsForReviewer(row)) return null;
  return m[2]!.replace(/-\d+$/, "");
}

const VIEWPOINT = /^- (.+?) — (covered|missing)$/;
// A line of the notes that is still read as a row, whatever its marker (a bullet, a number, a table bar, none). The list
// is the limit of what the notes are searched for; a ruling worded in any other way inside the notes is not read:
// - it opens with a bracket, or with a side (`implementer`, `reviewer`), or has a side in brackets (`in` and `out` only as the whole of a bracket) or in a table cell;
// - it has `rule:`;
// - it has a verdict (`covered`, `missing`) after a dash (`—`, `–`, or a `-` with a space before it inside the line), after a colon, or in a table cell.
// A side or a verdict may be in emphasis (`**`, `__`, backticks).
const MARKER = String.raw`^\s*(?:[-*+]|\d+[.)]|\|)?\s*`;
/** What may stand between a marker, a bar or a separator and the word: spaces and emphasis marks, in any order (`**security:** missing`). */
const EMPHASIS = String.raw`[\s\`*_]*`;
/** The word with no letter on either side (`\b` would not end a word at the `_` of an emphasis). */
const word = (w: string) => `(?<![a-z])(?:${w})(?![a-z])`;
const SIDE = word("implementer|reviewer");
const VERDICT = word("covered|missing");
/** One alternative per shape of the list above; the test has a line for each that no other alternative matches. */
export const NOTE_ROW_SHAPES = {
  "opens with a bracket": String.raw`${MARKER}\[`,
  "opens with a side": `${MARKER}${EMPHASIS}${SIDE}`,
  "a side in brackets": String.raw`\[[^\]]*${SIDE}[^\]]*\]`,
  // `in` and `out` are common words: they are read as a side only when they are the whole of a bracket
  "in or out in brackets": String.raw`\[${EMPHASIS}(?:in|out)${EMPHASIS}\]`,
  "a side or a verdict after a table bar": String.raw`\|${EMPHASIS}(?:${SIDE}|${VERDICT})`,
  "a side or a verdict before a table bar": String.raw`(?:${SIDE}|${VERDICT})${EMPHASIS}\|`,
  "rule:": "(?<![a-z])rule:",
  "a verdict after a dash or a colon": String.raw`(?:[—–:]|\S\s+-)${EMPHASIS}${VERDICT}`,
};
const NOTE_ROW = new RegExp(Object.values(NOTE_ROW_SHAPES).join("|"), "i");

/**
 * The rows of a section. Every line is a row, so one off the format is unreadable — until, after at least one row that
 * reads (or `- none`), a line comes that is neither empty nor a list item. From that line on the text is the arbiter's
 * own notes (a sentence, then bullets or a table, with no heading of their own): there only a line that says a side or a
 * verdict (`NOTE_ROW`) is still read, as a row of this section. So a note after the rows does not make them unreadable,
 * while a ruling or a viewpoint written off the format, before the rows or after a note, still is.
 */
function rowsOf(lines: string[], row: RegExp): string[] {
  let read = false;
  const note = lines.findIndex((l) => {
    if (l === "- none" || row.test(l)) read = true;
    return read && l.trim() !== "" && !l.startsWith("- ");
  });
  return note < 0 ? lines : [...lines.slice(0, note), ...lines.slice(note).filter((l) => NOTE_ROW.test(l))];
}

/** Splits the text into the lines of one section (to the next `### ` heading); a heading inside a fence is not one. */
export function section(lines: string[], heading: string): string[] | null {
  let fence = "";
  let start = -1;
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l);
    if (m && !fence) fence = m[1]!;
    else if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length && m[2]!.trim() === "") fence = "";
    if (start < 0) {
      if (!fence && l === heading) start = i;
      continue;
    }
    if (!fence && l.startsWith("### ")) break;
    out.push(l);
  }
  return start < 0 ? null : out;
}

/**
 * reviewerSide: rulings that stand for the reviewer (`standsForReviewer`; a `none` rule, in any case or in backticks, reads as the implementer's side);
 * closed: the places of the findings the arbiter closed (`closedPlace`);
 * missing: viewpoints no round looked at; unreadable: a missing section or a row (`rowsOf`) that does not parse.
 */
export function checkRulings(text: string): { closed: string[]; reviewerSide: string[]; missing: string[]; unreadable: string[] } {
  const lines = text.split("\n").map((l) => l.trimEnd());
  const closed: string[] = [];
  const reviewerSide: string[] = [];
  const missing: string[] = [];
  const unreadable: string[] = [];
  const rulings = section(lines, RULINGS_HEADING);
  const viewpoints = section(lines, VIEWPOINTS_HEADING);
  if (!rulings) unreadable.push(`no \`${RULINGS_HEADING}\` section`);
  if (!viewpoints) unreadable.push(`no \`${VIEWPOINTS_HEADING}\` section`);
  for (const l of rowsOf(rulings ?? [], RULING_ROW)) {
    if (l.trim() === "" || l === "- none") continue;
    if (!RULING_ROW.test(l)) unreadable.push(l);
    else if (standsForReviewer(l)) reviewerSide.push(l);
    else closed.push(closedPlace(l)!);
  }
  for (const l of rowsOf(viewpoints ?? [], VIEWPOINT)) {
    if (l.trim() === "" || l === "- none") continue;
    const m = VIEWPOINT.exec(l);
    if (!m) unreadable.push(l);
    else if (m[2] === "missing") missing.push(l);
  }
  return { closed, reviewerSide, missing, unreadable };
}
