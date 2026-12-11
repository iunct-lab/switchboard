import type { JobResult } from "@switchboard/protocol";

/**
 * What a confirm's output says (`as: confirm`): one line per acceptance line of the PBI, in its `### Lines` section,
 * `- <n>: <verdict> — <where>` with the verdict `confirmed`, `met`, `unmet` or `cannot`. The record keeps the lines it can
 * read and counts the others in `unreadable`, so an output off the format does not read as a confirmed PBI. Null when the
 * output has no `### Lines` section. A section with no line in it is unreadable (there is nothing it confirms). A number written
 * more than once says two things of one line: none of its lines is kept, each is counted unreadable.
 */
const MAX_LINES = 100;
const MAX_WHERE_CHARS = 500;
const LINE = /^\s*-\s*([1-9]\d*):\s*(confirmed|met|unmet|cannot)\s+—\s*(\S.*)$/;

export function confirmResult(text: string): NonNullable<JobResult["confirm"]> | null {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => /^###\s+Lines\s*$/.test(l.trim()));
  if (at < 0) return null;
  const out: NonNullable<JobResult["confirm"]>["lines"] = [];
  let unreadable = 0;
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i]!.replace(/\r$/, "");
    if (/^#{1,3}\s/.test(l)) break;
    if (l.trim() === "") continue;
    const m = LINE.exec(l);
    if (!m) { unreadable++; continue; }
    if (out.length >= MAX_LINES) { unreadable++; continue; }
    out.push({ n: Number(m[1]), verdict: m[2] as (typeof out)[number]["verdict"], where: m[3]!.trim().slice(0, MAX_WHERE_CHARS) });
  }
  const twice = new Set(out.filter((l, i) => out.findIndex((o) => o.n === l.n) !== i).map((l) => l.n));
  const kept = out.filter((l) => !twice.has(l.n));
  unreadable += out.length - kept.length;
  if (kept.length === 0 && unreadable === 0) unreadable = 1;
  return { lines: kept, ...(unreadable > 0 ? { unreadable } : {}) };
}
