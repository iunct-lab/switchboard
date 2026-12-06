/**
 * `ops-kit pr post-review`: a reviewer's output goes to the PR as one review (every finding that sits on a line of the
 * diff, as an inline comment) and one summary comment (the findings outside the diff, then the rest of the output).
 * Two writes however many findings there are; a finding is never sent on its own.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GhError, type GhClient } from "./gh.ts";

export interface Finding {
  path: string;
  line: number;
  /** The whole `- [<weight>] \`<path>:<line>\` …` line, as the reviewer wrote it. */
  text: string;
}

export const NO_JOB_MODEL = "model: 不明（仕事の口の外）";

const FINDING = /^- \[(?:blocker|should-fix|nit|question)\] `([^`]+):([0-9]+)`/;

/** The `### Findings` lines of a reviewer's output: `- [blocker|should-fix|nit|question] \`<path>:<line>\` …`. */
export function findingLines(text: string): Finding[] {
  const found: Finding[] = [];
  for (const line of text.split("\n")) {
    const m = FINDING.exec(line);
    if (m) found.push({ path: m[1]!, line: Number(m[2]), text: line });
  }
  return found;
}

/** The line numbers of the new file a `files[].patch` shows (added and context lines): the lines a review comment may sit on (side RIGHT). */
export function rightSideLines(patch: string | undefined): Set<number> {
  const lines = new Set<number>();
  let next = 0;
  for (const l of (patch ?? "").split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
    if (hunk) {
      next = Number(hunk[1]);
      continue;
    }
    if (next === 0 || l.startsWith("\\") || l.startsWith("-")) continue;
    if (l.startsWith("+") || l.startsWith(" ")) lines.add(next++);
  }
  return lines;
}

/**
 * The `model: …` line of a job, from the app's job list as `ops-kit job list --json` prints it (empty when the list
 * could not be read). A job the list does not hold, or a list that is not JSON, says the record lacks it.
 */
export function modelLine(listed: string, job: string): string {
  const id = Number(job.replace(/^job#/, ""));
  let jobs: Array<{ id: number; model: string | null; effort: string | null }> = [];
  try {
    const parsed: unknown = JSON.parse(listed);
    if (Array.isArray(parsed)) jobs = parsed;
  } catch {}
  const j = jobs.find((x) => x.id === id);
  return j ? `model: ${j.model ?? "CLI の既定"} / effort ${j.effort ?? "既定"}` : `model: 不明（job#${id} が仕事の記録に無い）`;
}

export interface PostReview {
  pr: string;
  who: string;
  /** The reviewer's output. */
  file: string;
  mark: "review" | "attack";
  /** What follows the mark on the summary's first line. */
  note: string;
  /** The summary's second line. */
  model: string;
}

export interface Posted {
  inline: number;
  outside: number;
  /** The review GitHub refused (422): every finding went to the summary. */
  refused: boolean;
}

/** All pages of a PR's `files`: the path and patch of each. */
async function changedFiles(gh: GhClient, pr: string): Promise<Array<{ filename: string; patch?: string }>> {
  const all: Array<{ filename: string; patch?: string }> = [];
  for (let page = 1; ; page++) {
    const files = (await gh.api(`repos/{owner}/{repo}/pulls/${pr}/files?per_page=100&page=${page}`)) as Array<{ filename: string; patch?: string }>;
    all.push(...files);
    if (files.length < 100) return all;
  }
}

export async function postReview(gh: GhClient, o: PostReview): Promise<Posted> {
  const text = readFileSync(o.file, "utf8");
  const findings = findingLines(text);
  const head = (await gh.api(`repos/{owner}/{repo}/pulls/${o.pr}`)) as { head: { sha: string } };
  const onDiff = new Map(findings.length ? (await changedFiles(gh, o.pr)).map((f) => [f.filename, rightSideLines(f.patch)] as const) : []);
  const inside = findings.filter((f) => onDiff.get(f.path)?.has(f.line));
  let outside = findings.filter((f) => !inside.includes(f));
  let refused = false;
  if (inside.length) {
    try {
      await gh.api(`repos/{owner}/{repo}/pulls/${o.pr}/reviews`, {
        method: "POST",
        body: {
          commit_id: head.head.sha,
          event: "COMMENT",
          body: `[${o.who}] ${o.mark} の指摘 ${inside.length} 件（要約は PR のコメント）`,
          comments: inside.map((f) => ({ path: f.path, line: f.line, side: "RIGHT", body: `[${o.who}] ${f.text}` })),
        },
      });
    } catch (e) {
      // GitHub took none of it: the findings go to the summary, and are not sent again one by one
      if (!(e instanceof GhError) || !/\b422\b|Unprocessable/i.test(e.message)) throw e;
      refused = true;
      outside = findings;
    }
  }
  // from the first of the two: an attack review has no Intent and design, and its unweighted lines are under Read outside the diff
  const intent = /^### (?:Intent and design|Read outside the diff)[\s\S]*$/m.exec(text)?.[0] ?? "";
  const parts = [`[${o.who}] ${o.mark}${o.note}\n\n${o.model}\n`];
  if (outside.length) parts.push(`### 差分外の行の指摘\n\n${outside.map((f) => f.text).join("\n")}\n`);
  if (intent) parts.push(intent);
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "ops-kit.post-review."));
  try {
    writeFileSync(join(dir, "summary.md"), parts.join("\n"));
    await gh.run(["pr", "comment", o.pr, "--body-file", join(dir, "summary.md")]);
  } catch (e) {
    // the review is on the PR already: running the command again would add a second one
    if (inside.length && !refused) throw new Error(`レビュー（指摘 ${inside.length} 件）は送った。要約の投稿が失敗した: ${(e as Error).message}\nやり直すときはレビューを送り直さず、要約だけを投稿する`);
    throw e;
  } finally {
    rmSync(dir, { recursive: true });
  }
  return { inline: refused ? 0 : inside.length, outside: outside.length, refused };
}
