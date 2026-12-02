// test-reads: ops-kit/src/cli.ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import type { GhClient } from "./gh.ts";
import { addedLines, handledFindings, oldPathHits, oldPathsItem, oldPathsReport, oldPathWords, unlistedHits, type InlineComment } from "./review-material.ts";
import { REVIEW_RULES, REVIEWER_NOTE, reviewPrompt } from "./review-note.ts";

const INLINE: InlineComment[] = [
  { id: 1, path: "src/a.ts", line: 49, body: "[claude] - [nit] `src/a.ts:49` — the comment is stale.\nScenario: none." },
  { id: 2, in_reply_to_id: 1, path: "src/a.ts", line: 49, body: "対処不要: コメントは次の Task が書き直す。Task #7 の手順 3" },
  { id: 3, path: "src/b.ts", line: null, original_line: 7, body: "[claude] - [should-fix] `src/b.ts:7` — the retry asks again after a failure." },
  { id: 4, in_reply_to_id: 3, path: "src/b.ts", line: null, body: "修正: 失敗を履歴に残す — abc1234" },
  { id: 5, path: "src/c.ts", line: 3, body: "[claude] - [should-fix] `src/c.ts:3` — not answered yet." },
];
const SUMMARY = "## レビュー対応\n| 見送った nit | 根拠 |\n|---|---|\n| [claude] `src/d.ts:9` 名前 | 既存の名前に合わせた |";

describe("handledFindings", () => {
  test("every answered thread with its replies and every triage summary; an unanswered thread is not listed", () => {
    const text = handledFindings(INLINE, ["[claude] review\n\n### Intent and design\n…", SUMMARY], "review");
    expect(text).toContain("- `src/a.ts:49` [claude] - [nit] `src/a.ts:49` — the comment is stale. Scenario: none.\n  - reply: 対処不要: コメントは次の Task が書き直す。Task #7 の手順 3");
    expect(text).toContain("- `src/b.ts:7` [claude] - [should-fix]");
    expect(text).toContain("  - reply: 修正: 失敗を履歴に残す — abc1234");
    expect(text).not.toContain("src/c.ts");
    expect(text).toContain("| [claude] `src/d.ts:9` 名前 | 既存の名前に合わせた |");
    // the review's own summary is not a handling
    expect(text).not.toContain("Intent and design");
    // a summary's heading does not become a top heading of the material
    expect(text.split("\n").filter((l) => l.startsWith("## "))).toEqual(["## Threads", "## Triage summaries"]);
  });

  test("a reply sent by reply-threads is a comment of the thread with in_reply_to_id of the finding: it is read as one sent by REST, and several replies all show", () => {
    const rest = handledFindings(INLINE, [], "review");
    const late: InlineComment[] = [...INLINE.slice(0, 2), { id: 20, in_reply_to_id: 1, path: "src/a.ts", line: 49, body: "対処不要: 二つ目の返信" }];
    const text = handledFindings(late, [], "review");
    expect(text).toContain("  - reply: 対処不要: コメントは次の Task が書き直す。Task #7 の手順 3\n  - reply: 対処不要: 二つ目の返信");
    expect(rest).toContain("- `src/b.ts:7`");
  });

  test("every reply is quoted the same way; the rule makes the implementer's answer a judgement, with one Repeat of: to object", () => {
    const blocker: InlineComment = { id: 5, path: "src/c.ts", line: 3, body: "[codex] - [blocker] `src/c.ts:3` — the grant is taken without the head." };
    const thread = (reply: string) => handledFindings([blocker, { id: 6, in_reply_to_id: 5, path: "src/c.ts", line: 3, body: reply }], [], "review");
    for (const reply of ["修正: abc1234 では未修正", "修正: 直した — abc1234", "修正:", "回答: 3 件", "Issue 化: #12（この PR の外）", "対処不要：根拠は docs/a.md", "了解"]) {
      const text = thread(reply);
      expect(text).toContain(`- \`src/c.ts:3\` [codex] - [blocker]`);
      expect({ reply, marks: text.split("\n").filter((l) => l.startsWith("  - ")).map((l) => l.slice(0, l.indexOf(":"))) }).toEqual({ reply, marks: ["  - reply"] });
      expect(text).toContain("is the implementer's judgement");
      expect(text).not.toContain("no reply here settles its finding");
    }
    const rule = REVIEW_RULES.split("\n").find((l) => l.startsWith("Earlier findings."))!;
    for (const part of [
      "is the implementer's judgement.",
      "raise it once more, ending its line with ` Repeat of: <path:line of the earlier finding>`",
      "the arbiter rules on it by the written rules",
      "is not raised again; one the arbiter ruled for the reviewer (`## Rulings for the reviewer (standing)`) stands until it is fixed",
      "Do not repeat a finding you have verified as resolved.",
    ])
      expect(rule).toContain(part);
    for (const gone of ["a reply never settles a finding by itself", "raise it again whenever the code still has the problem", "new grounds"]) expect(REVIEW_RULES).not.toContain(gone);
  });

  test("rulings: an arbiter comment's implementer-side and fixed rows come in as closed findings, a reviewer-side row as standing; other comments' rows and other sections do not", () => {
    const arbiter = ["[claude] arbiter", "", "### Rulings", "- [implementer] `src/a.ts:12` — rule: none", "- [reviewer] `src/b.ts:3` — rule: README.md:40", "- [reviewer] `src/c.ts:5` — rule: none", "- [fixed] `src/d.ts:7` — rule: README.md:41", "", "### Viewpoints", "- security — covered"].join("\n");
    const text = handledFindings([], [arbiter, "[codex] review\n\n### Rulings\n- [implementer] `src/z.ts:1` — rule: none"], "review");
    expect(text).toContain("## Rulings (closed)\n- [implementer] `src/a.ts:12` — rule: none\n- [reviewer] `src/c.ts:5` — rule: none\n- [fixed] `src/d.ts:7` — rule: README.md:41\n");
    expect(text).toContain("## Rulings for the reviewer (standing)\n- [reviewer] `src/b.ts:3` — rule: README.md:40");
    expect(text).not.toContain("src/z.ts");
    expect(text).not.toContain("security");
    expect(text).toContain("A finding under `## Rulings (closed)` is closed");
    // a follow-up round's [fixed] row closes the earlier reviewer-side row for the same place
    const later = handledFindings([], [arbiter, "[claude] arbiter\n\n### Rulings\n- [fixed] `src/b.ts:3` — rule: README.md:40\n"], "review");
    expect(later).not.toContain("\n## Rulings for the reviewer (standing)");
    expect(later).toContain("## Rulings (closed)\n- [implementer] `src/a.ts:12` — rule: none\n- [reviewer] `src/b.ts:3` — rule: README.md:40\n");
    expect(later).toContain("- [fixed] `src/b.ts:3` — rule: README.md:40");
    // a place written as a range of lines is a ruling's place too, and its [fixed] row closes it
    const range = handledFindings([], ["[claude] arbiter\n\n### Rulings\n- [reviewer] `src/e.ts:10-20` — rule: README.md:42\n"], "review");
    expect(range).toContain("## Rulings for the reviewer (standing)\n- [reviewer] `src/e.ts:10-20` — rule: README.md:42");
    const closed = handledFindings([], ["[claude] arbiter\n\n### Rulings\n- [reviewer] `src/e.ts:10-20` — rule: README.md:42\n", "[claude] arbiter\n\n### Rulings\n- [fixed] `src/e.ts:10-20` — rule: README.md:42\n"], "review");
    expect(closed).toContain("## Rulings (closed)\n- [reviewer] `src/e.ts:10-20` — rule: README.md:42\n- [fixed] `src/e.ts:10-20` — rule: README.md:42");
    expect(closed).not.toContain("\n## Rulings for the reviewer (standing)");
    // a ruling alone is material; an arbiter comment without readable rows is not
    expect(handledFindings([], ["[claude] arbiter\n\n### Rulings\n- none"], "review")).toBe("");
  });

  test("nothing handled → empty; a recheck gets it only once an earlier recheck's summary is on the PR", () => {
    expect(handledFindings([INLINE[4]!], ["[claude] review\n\n…"], "review")).toBe("");
    expect(handledFindings(INLINE, [SUMMARY], "recheck")).toBe("");
    expect(handledFindings(INLINE, [SUMMARY, "[codex] recheck size\n\n…"], "recheck")).toContain("## Threads");
    // the mark of a passed recheck (`[recheck] size pass <sha>`) is not a recheck's summary
    expect(handledFindings(INLINE, [SUMMARY, "[recheck] size pass abc"], "recheck")).toBe("");
  });
});

const DIFF = ["diff --git a/src/new.ts b/src/new.ts", "--- /dev/null", "+++ b/src/new.ts", "@@ -0,0 +1,2 @@", "+const x = releaseOf(tag);", "+export {};", "diff --git a/src/old.ts b/src/old.ts", "--- a/src/old.ts", "+++ b/src/old.ts", "@@ -10 +10 @@", "-a", "+b", "@@ -20,2 +21,0 @@", "-gone", "-gone", "diff --git a/src/del.ts b/src/del.ts", "--- a/src/del.ts", "+++ /dev/null", "@@ -1 +0,0 @@", "-x"].join("\n");
const GREP = ["src/new.ts:1:const x = releaseOf(tag);", "src/old.ts:10:  b = releaseOf(tag)", "src/old.ts:40:  if (releaseOf(title)) promote();", "docs/a.md:3:`releaseOf` は tag で探す", ""].join("\n");

describe("the old-assumption list", () => {
  test("addedLines: the new side of each hunk; a hunk that only removes adds nothing; a deleted file has no lines", () => {
    const added = addedLines(DIFF);
    expect([...added.get("src/new.ts")!]).toEqual([1, 2]);
    expect([...added.get("src/old.ts")!]).toEqual([10]);
    expect(added.has("src/del.ts")).toBe(false);
  });

  test("the hits are the places outside the lines the change adds; the item names the words and has one row per place", () => {
    const hits = oldPathHits(GREP, addedLines(DIFF));
    expect(hits).toEqual([
      { path: "src/old.ts", line: 40, text: "if (releaseOf(title)) promote();" },
      { path: "docs/a.md", line: 3, text: "`releaseOf` は tag で探す" },
    ]);
    const item = oldPathsItem(["releaseOf", "to === sha"], hits);
    expect(item.split("\n")[0]).toBe("- 古い前提を持つ既存の箇所（語: `releaseOf` `to === sha`）:");
    expect(item).toContain("  - `src/old.ts:40` `if (releaseOf(title)) promote();` — <");
    expect(oldPathWords(item)).toEqual(["releaseOf", "to === sha"]);
    expect(unlistedHits(item, hits)).toEqual([]);
    expect(oldPathsItem(["nothing"], [])).toBe("- 古い前提を持つ既存の箇所（語: `nothing`）: 当たる箇所なし");
  });

  test("unlistedHits: a row answers for one place — the same line twice in a file needs two rows", () => {
    const twice: Parameters<typeof unlistedHits>[1] = [
      { path: "src/old.ts", line: 40, text: "if (releaseOf(title)) promote();" },
      { path: "src/old.ts", line: 90, text: "if (releaseOf(title)) promote();" },
    ];
    const row = (line: number) => `  - \`src/old.ts:${line}\` \`if (releaseOf(title)) promote();\` — 成り立つ`;
    const item = (...rows: string[]) => ["- 古い前提を持つ既存の箇所（語: `releaseOf`）:", ...rows].join("\n");
    expect(unlistedHits(item(row(40)), twice)).toEqual([twice[1]!]);
    expect(unlistedHits(item(row(40), row(90)), twice)).toEqual([]);
    // a row is not spent on a hit whose text is a part of it
    const part: Parameters<typeof unlistedHits>[1] = [{ path: "src/old.ts", line: 3, text: "releaseOf(title)" }, twice[0]!];
    expect(unlistedHits(item(row(40)), part)).toEqual([part[0]!]);
  });

  test("unlistedHits: a place written only outside the item is not listed", () => {
    const hits: Parameters<typeof unlistedHits>[1] = [{ path: "src/old.ts", line: 40, text: "if (releaseOf(title)) promote();" }];
    const body = [
      "## レビュアーへ",
      "- 古い前提を持つ既存の箇所（語: `releaseOf`）:",
      "  - `src/other.ts:1` `releaseOf(x)` — 成り立つ",
      "- 検証: pass",
      "",
      "## 変更点",
      "- `src/old.ts:40` `if (releaseOf(title)) promote();` を直した",
    ].join("\n");
    expect(unlistedHits(body, hits)).toEqual(hits);
    // inside the item it answers; a blank line ends the item
    expect(unlistedHits(`${body.split("\n").slice(0, 3).join("\n")}\n  - \`src/old.ts:40\` \`if (releaseOf(title)) promote();\` — 成り立つ`, hits)).toEqual([]);
    expect(unlistedHits("- 古い前提を持つ既存の箇所（語: `releaseOf`）:\n\n  - `src/old.ts:40` `if (releaseOf(title)) promote();`", hits)).toEqual(hits);
    expect(unlistedHits("## 変更点\n  - `src/old.ts:40` `if (releaseOf(title)) promote();`", hits)).toEqual(hits);
  });

  test("the report: rows matched by file and text (a moved line still counts), a place the list lacks is named, なし and a missing item are told apart", () => {
    const hits = oldPathHits(GREP, addedLines(DIFF));
    const body = ["## レビュアーへ", "- 古い前提を持つ既存の箇所（語: `releaseOf`）:", "  - `src/old.ts:38` `if (releaseOf(title)) promote();` — commit で照らすので成り立つ（テスト x）"].join("\n");
    const asked: string[][] = [];
    const r = oldPathsReport(body, (w) => (asked.push(w), hits));
    expect(asked).toEqual([["releaseOf"]]);
    expect(r.ok).toBe(false);
    expect(r.text).toContain("outside the lines the PR adds: 2");
    expect(r.text.slice(r.text.indexOf("missing from the PR's list: 1"))).toContain("- `docs/a.md:3`");
    expect(r.text.slice(r.text.indexOf("missing from the PR's list"))).not.toContain("src/old.ts");
    expect(oldPathsReport(`${body}\n  - \`docs/a.md:3\` \`\`releaseOf\` は tag で探す\` — 文を直した`, () => hits).ok).toBe(true);
    const none = oldPathsReport("- 古い前提を持つ既存の箇所: なし（新しいファイルだけ）", () => {
      throw new Error("not searched");
    });
    expect(none).toMatchObject({ ok: true, text: expect.stringContaining("says none apply: - 古い前提を持つ既存の箇所: なし（新しいファイルだけ）") });
    expect(oldPathWords("## レビュアーへ\n- 逸脱: なし")).toBeNull();
    // no item: nothing to compare, and nothing a reviewer could read as a missing item
    expect(oldPathsReport("## レビュアーへ", () => hits)).toEqual({ ok: true, text: "" });
  });
});

describe("the commands", () => {
  const run = async (argv: string[], gh: Partial<GhClient> = {}) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await main(argv, gh as GhClient, (s) => out.push(s), (s) => err.push(s));
    return { code, out: out.join("\n"), err: err.join("\n") };
  };

  test("review-handled reads the PR's inline comments (every page) and comments through gh", async () => {
    const calls: string[][] = [];
    const gh = {
      run: async (args: string[]) => {
        calls.push(args);
        return args[0] === "api" ? JSON.stringify([INLINE.slice(0, 2), INLINE.slice(2)]) : JSON.stringify({ comments: [{ body: SUMMARY }] });
      },
    };
    const r = await run(["review-handled", "12"], gh);
    expect(r.code).toBe(0);
    expect(r.out).toContain("  - reply: 修正: 失敗を履歴に残す — abc1234");
    expect(r.out).not.toContain("handled:");
    expect(calls).toEqual([["api", "--paginate", "--slurp", "repos/{owner}/{repo}/pulls/12/comments"], ["pr", "view", "12", "--json", "comments"]]);
    expect(await run(["review-handled", "12", "--kind", "recheck"], gh)).toMatchObject({ code: 0, out: "" });
    for (const bad of [["review-handled"], ["review-handled", "x"], ["review-handled", "12", "--kind", "audit"], ["review-handled", "12", "13"]]) expect((await run(bad, gh)).code).toBe(2);
  });

  test("old-paths list / check in a real repository: the change's own lines are left out, and check exits 1 until the list has every place", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-kit-old-paths-"));
    const was = process.cwd();
    const git = (...args: string[]) => {
      const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdout: "pipe", stderr: "pipe" });
      if (p.exitCode !== 0) throw new Error(p.stderr.toString());
    };
    try {
      git("init", "-q", "-b", "main");
      writeFileSync(join(dir, "old.ts"), "const a = 1;\nif (releaseOf(title)) promote();\n");
      git("add", ".");
      git("commit", "-q", "-m", "base");
      git("checkout", "-q", "-b", "topic");
      writeFileSync(join(dir, "new.ts"), "export const viaTag = releaseOf(tag);\n");
      git("add", ".");
      git("commit", "-q", "-m", "new path");
      process.chdir(dir);
      const list = await run(["old-paths", "list", "main", "releaseOf"]);
      expect(list).toMatchObject({ code: 0, out: "- 古い前提を持つ既存の箇所（語: `releaseOf`）:\n  - `old.ts:2` `if (releaseOf(title)) promote();` — <新しい道・新しい意味で成り立つか。どう確かめたか>" });
      // with HEAD as the base there is no diff: every place, the new one too
      expect((await run(["old-paths", "list", "HEAD", "releaseOf"])).out).toContain("`new.ts:1`");
      writeFileSync(join(dir, "pr.md"), "- 古い前提を持つ既存の箇所（語: `releaseOf`）:\n");
      expect(await run(["old-paths", "check", "main", "pr.md"])).toMatchObject({ code: 1, out: expect.stringContaining("missing from the PR's list: 1\n- `old.ts:2`") });
      // the same place written only outside the item does not count
      writeFileSync(join(dir, "pr.md"), "- 古い前提を持つ既存の箇所（語: `releaseOf`）:\n\n## 変更点\n- `old.ts:2` `if (releaseOf(title)) promote();` を直した\n");
      expect(await run(["old-paths", "check", "main", "pr.md"])).toMatchObject({ code: 1, out: expect.stringContaining("missing from the PR's list: 1\n- `old.ts:2`") });
      writeFileSync(join(dir, "pr.md"), "## 概要\nitem-less body\n");
      expect(await run(["old-paths", "check", "main", "pr.md"])).toMatchObject({ code: 0, out: "" });
      writeFileSync(join(dir, "pr.md"), `${list.out}\n`);
      expect(await run(["old-paths", "check", "main", "pr.md"])).toMatchObject({ code: 0, out: expect.stringContaining("missing from the PR's list: 0") });
      // a word nothing uses is no error (git grep exits 1); a base git does not know is
      expect(await run(["old-paths", "list", "main", "nowhereUsed"])).toMatchObject({ code: 0, out: "- 古い前提を持つ既存の箇所（語: `nowhereUsed`）: 当たる箇所なし" });
      expect((await run(["old-paths", "list", "no-such-ref", "releaseOf"])).code).toBe(2);
      for (const bad of [["old-paths"], ["old-paths", "list", "main"], ["old-paths", "check", "main"], ["old-paths", "check", "main", "a", "b"], ["old-paths", "show", "main", "x"]]) expect((await run(bad)).code).toBe(2);
    } finally {
      process.chdir(was);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what every review is told", () => {
  test("the weight of a finding is defined once and reaches both runners' reviews, with the use of the handled list and the old-assumption list", () => {
    for (const runner of ["codex", "claude"] as const) {
      const prompt = reviewPrompt("Review this.", runner);
      expect(prompt.startsWith("Review this.\n\n")).toBe(true);
      expect(prompt).toContain(REVIEWER_NOTE[runner]);
      expect(REVIEWER_NOTE[runner].endsWith(REVIEW_RULES)).toBe(true);
    }
    // a job that writes no findings (the arbiter) is told how it runs and nothing of the reviewers' rules
    for (const runner of ["codex", "claude"] as const) {
      for (const readOnly of [false, true]) {
        const prompt = reviewPrompt("Rule once.", runner, readOnly, false);
        expect(prompt.startsWith("Rule once.\n\nYou run in ")).toBe(true);
        for (const rule of ["Weight of a finding", "Follow-up rounds.", "### Read outside the diff", "in a finding"]) expect(prompt).not.toContain(rule);
        expect(prompt).toContain("say so in your notes");
      }
    }
    for (const mark of ["- blocker:", "- should-fix:", "- nit:", "- question:"]) expect(REVIEW_RULES.split("\n").filter((l) => l.startsWith(mark))).toHaveLength(1);
    expect(REVIEW_RULES).toContain("not by the mark an earlier round gave the same point");
    expect(REVIEW_RULES).toContain("`_review/handled.md`");
    expect(REVIEW_RULES).toContain("check in the code as it is now whether it is; raise it again");
    // a regression from the base is not a nit because no criterion names it
    expect(REVIEW_RULES.split("\n").find((l) => l.startsWith("- should-fix:"))).toContain("something that worked on the base no longer works with this change is a should-fix too");
    // a record that only disagrees with the code does not stop the merge: it is a nit, and the should-fix line names no claim of the description
    const weightOf = (mark: string) => REVIEW_RULES.split("\n").find((l) => l.startsWith(mark))!;
    expect(weightOf("- should-fix:")).not.toMatch(/PR description|record/i);
    expect(weightOf("- nit:")).toContain("A record (the PR description, the Task or its comments) that only disagrees with the code");
    expect(weightOf("- nit:")).toContain("When the code breaks an acceptance criterion or a 守る条件, whatever the records say, the finding is about the code");
    // what stays blocking: the criterion and the condition to keep are still named on the should-fix line
    for (const kept of ["breaks an acceptance criterion or a condition", "守る条件"]) expect(weightOf("- should-fix:")).toContain(kept);
    // no other paragraph of the rules makes an item missing from the description alone a should-fix
    expect(REVIEW_RULES).not.toContain("in its description is a should-fix");
    expect(REVIEW_RULES).not.toContain("item in its description");
    expect(REVIEW_RULES).not.toContain("a list of departures");
    expect(REVIEW_RULES).toContain("Repeat of: <path:line of the earlier finding>");
    expect(REVIEW_RULES).toContain("`_review/old-paths.md`");
    expect(REVIEW_RULES).toContain("### Read outside the diff");
    // the comparison round's result is used by every review, whichever runner and however it is started
    for (const runner of ["codex", "claude"] as const) {
      expect(REVIEWER_NOTE[runner]).toContain("`_review/compared.md`");
      expect(reviewPrompt("Review this.", runner)).toContain("raise it as a should-fix when it is not");
      // a copy the branch carries is not the review's material: it would let the change classify its own findings
      expect(reviewPrompt("Review this.", runner)).toContain("when `git ls-files _review` lists anything (a file or a link)");
      expect(reviewPrompt("Review this.", runner)).toContain("For a finding both files list, the class here decides, not `handled.md`.");
    }
  });

  test("a blocking finding carries its evidence, one without evidence is a nit, and a non-blocking one is the implementer's to take or leave", () => {
    const lines = REVIEW_RULES.split("\n");
    const weight = lines.slice(0, lines.indexOf(""));
    // the four weights stay as they are: the transcription, the merge gate and the rounds table read them
    for (const mark of ["- blocker:", "- should-fix:", "- nit:", "- question:"]) expect(weight.filter((l) => l.startsWith(mark))).toHaveLength(1);
    const blocking = weight.find((l) => l.startsWith("Blocking"));
    const nonBlocking = weight.find((l) => l.startsWith("Non-blocking"));
    expect(blocking).toContain("blocker and should-fix");
    expect(blocking).toContain("Evidence: <test file and command | rule path:line or section>");
    expect(nonBlocking).toContain("nit and question");
    expect(nonBlocking).toContain("the implementer decides whether to take it");
    const nit = weight.find((l) => l.startsWith("- nit:"));
    expect(nit).toContain("A finding whose Scenario cannot name what breaks is a nit.");
    expect(nit).toContain("A blocker or should-fix whose Evidence you cannot give is written as a nit.");
    for (const runner of ["codex", "claude"] as const) expect(reviewPrompt("Review this.", runner)).toContain(blocking!);
  });

  test("a follow-up round reads the fix and what it changed, not the whole PR again, and still raises an earlier finding that is not closed", () => {
    const lines = REVIEW_RULES.split("\n");
    const followUp = lines.filter((l) => l.startsWith("Follow-up rounds."));
    expect(followUp).toHaveLength(1);
    for (const part of [
      "`_review/fix.range-diff`",
      "the readers of the values those changes altered",
      "Do not raise new findings on what earlier rounds already read",
      "Raise an earlier finding that is not closed",
    ])
      expect(followUp[0]).toContain(part);
    // the search with words of one's own is the first round's job; a follow-up searches only for the fix's changed meanings
    const old = lines.find((l) => l.startsWith("Old assumptions."))!;
    expect(old).toContain("Searching with words of your own is the first round's job");
    expect(old).toContain("only for the readers of values the fix changed in meaning");
    // the earlier findings are still checked again in every round
    expect(lines.find((l) => l.startsWith("Earlier findings."))).toContain("check in the code as it is now whether it is; raise it again");
    for (const runner of ["codex", "claude"] as const) expect(reviewPrompt("This is a follow-up review.", runner)).toContain(followUp[0]!);
  });
});
