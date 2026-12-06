// test-reads: none
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeGh, GhError, type FakeCall } from "./gh.ts";
import { findingLines, modelLine, postReview, rightSideLines } from "./review-post.ts";

const dir = mkdtempSync(join(tmpdir(), "ops-kit.review-post."));
afterAll(() => rmSync(dir, { recursive: true }));

const PATCH = "@@ -1,3 +10,4 @@ fn\n ctx\n+added\n-removed\n+added2\n tail\n\\ No newline at end of file\n@@ -50,2 +60,2 @@\n-old\n+new\n same";

describe("rightSideLines", () => {
  test("added and context lines of the new file, over several hunks; removed lines and the no-newline marker take no number", () => {
    expect([...rightSideLines(PATCH)]).toEqual([10, 11, 12, 13, 60, 61]);
    expect(rightSideLines(undefined).size).toBe(0);
  });
});

describe("findingLines", () => {
  test("only the weighted `path:line` bullets", () => {
    const text = "### Findings\n- [nit] `a.ts:3` x\n- [blocker] `b/c.ts:40` y\n- no mark\n- [other] `a.ts:1` z\n";
    expect(findingLines(text).map((f) => [f.path, f.line])).toEqual([["a.ts", 3], ["b/c.ts", 40]]);
  });
});

describe("modelLine", () => {
  test("the job's model, a default, and a job the record lacks", () => {
    const jobs = JSON.stringify([{ id: 4, model: "m", effort: "high" }, { id: 5, model: null, effort: null }]);
    expect(modelLine(jobs, "job#4")).toBe("model: m / effort high");
    expect(modelLine(jobs, "5")).toBe("model: CLI の既定 / effort 既定");
    expect(modelLine(jobs, "9")).toBe("model: 不明（job#9 が仕事の記録に無い）");
  });
  test("a job list that is not JSON (or a failed one, given as an empty text) reads as a job the record lacks", () => {
    expect(modelLine(JSON.stringify([{ id: 4, model: "m", effort: "high" }]), "4")).toBe("model: m / effort high");
    expect(modelLine("not json", "4")).toBe("model: 不明（job#4 が仕事の記録に無い）");
    expect(modelLine("", "4")).toBe("model: 不明（job#4 が仕事の記録に無い）");
  });
});

function output(inside: number, outside: number, intent = true) {
  const lines = ["### Findings"];
  for (let i = 0; i < inside; i++) lines.push(`- [should-fix] \`in.ts:${10 + i}\` inside ${i}`);
  for (let i = 0; i < outside; i++) lines.push(`- [nit] \`out.ts:${500 + i}\` outside ${i}`);
  if (intent) lines.push("", "### Intent and design", "ok");
  const file = join(dir, `out-${inside}-${outside}-${intent}.md`);
  writeFileSync(file, lines.join("\n") + "\n");
  return file;
}
const inPatch = "@@ -1,2 +10,5 @@\n" + Array.from({ length: 5 }, (_, i) => `+l${i}`).join("\n");
const base = { pr: "7", who: "claude", mark: "review" as const, note: "", model: "model: m / effort high" };
const reads = (more: Array<(c: FakeCall) => unknown> = []) => [() => ({ head: { sha: "abc" } }), () => [{ filename: "in.ts", patch: inPatch }], ...more];
const writes = (gh: { calls: FakeCall[] }) => gh.calls.filter((c) => (c.kind === "api" && c.opts.method === "POST") || c.kind === "run");
const summaryOf = (c: FakeCall) => readFileSync((c as Extract<FakeCall, { kind: "run" }>).args[4]!, "utf8");

describe("postReview", () => {
  test("5 findings in the diff and 3 outside: one review, one summary comment", async () => {
    const gh = fakeGh(reads([() => ({}), () => ""]));
    const r = await postReview(gh, { ...base, file: output(5, 3) });
    expect(r).toEqual({ inline: 5, outside: 3, refused: false });
    const w = writes(gh);
    expect(w.length).toBe(2);
    const review = w[0] as Extract<FakeCall, { kind: "api" }>;
    expect(review.path).toBe("repos/{owner}/{repo}/pulls/7/reviews");
    const body = review.opts.body as { commit_id: string; event: string; comments: Array<{ path: string; line: number; side: string; body: string }> };
    expect(body.commit_id).toBe("abc");
    expect(body.event).toBe("COMMENT");
    expect(body.comments.length).toBe(5);
    expect(body.comments[0]).toEqual({ path: "in.ts", line: 10, side: "RIGHT", body: "[claude] - [should-fix] `in.ts:10` inside 0" });
    expect((w[1] as Extract<FakeCall, { kind: "run" }>).args.slice(0, 3)).toEqual(["pr", "comment", "7"]);
  });

  test("the summary's lines: mark and note, the model, the outside findings, then the Intent and design section as written", async () => {
    let summary = "";
    const gh = fakeGh(reads([() => ({}), (c) => { summary = summaryOf(c); return ""; }]));
    await postReview(gh, { ...base, mark: "attack", note: "（代替）", file: output(5, 3) });
    expect(summary.split("\n").slice(0, 3)).toEqual(["[claude] attack（代替）", "", "model: m / effort high"]);
    expect(summary).toContain("### 差分外の行の指摘\n\n- [nit] `out.ts:500` outside 0\n- [nit] `out.ts:501` outside 1\n- [nit] `out.ts:502` outside 2\n");
    expect(summary.endsWith("### Intent and design\nok\n")).toBe(true);
    expect(summary.indexOf("### 差分外")).toBeLessThan(summary.indexOf("### Intent"));
  });

  test("a refused review (422) sends nothing again: the summary alone holds all 8 findings", async () => {
    let summary = "";
    const gh = fakeGh(reads([() => { throw new GhError("gh api が失敗しました (exit 1): Unprocessable Entity (HTTP 422)"); }, (c) => { summary = summaryOf(c); return ""; }]));
    const r = await postReview(gh, { ...base, file: output(5, 3) });
    expect(r).toEqual({ inline: 0, outside: 8, refused: true });
    expect(gh.calls.filter((c) => c.kind === "run").length).toBe(1);
    expect((summary.match(/^- \[/gm) ?? []).length).toBe(8);
  });

  test("a summary that fails after the review went out says the review was sent, so a retry does not send it twice", async () => {
    const gh = fakeGh(reads([() => ({}), () => { throw new GhError("gh pr comment が失敗しました (exit 1): HTTP 502"); }]));
    await expect(postReview(gh, { ...base, file: output(2, 0) })).rejects.toThrow(/レビュー（指摘 2 件）は送った.*HTTP 502/s);
  });
  test("another failure is not read as a refusal", async () => {
    const gh = fakeGh(reads([() => { throw new GhError("gh api が失敗しました (exit 1): HTTP 500"); }]));
    await expect(postReview(gh, { ...base, file: output(5, 3) })).rejects.toThrow("500");
    expect(gh.calls.filter((c) => c.kind === "run").length).toBe(0);
  });

  test("no finding in the diff: no review, only the summary; an output without Intent and design still gets one", async () => {
    const gh = fakeGh(reads([() => ""]));
    const r = await postReview(gh, { ...base, file: output(0, 2, false) });
    expect(r).toEqual({ inline: 0, outside: 2, refused: false });
    expect(writes(gh).map((c) => c.kind)).toEqual(["run"]);
  });

  test("an output without Intent and design (an attack review) still carries its Read outside the diff lines into the summary", async () => {
    const file = join(dir, "attack-outside.md");
    const line = "- `a.ts:3` — the route has no caller check (the same on the base).";
    writeFileSync(file, ["### Findings", "- none", "", "### Entries read", "- `a.ts:3` route", "", "### Verdict", "no missing checks found: x", "", "### Read outside the diff", line, ""].join("\n"));
    let summary = "";
    const gh = fakeGh([() => ({ head: { sha: "abc" } }), (c: FakeCall) => { summary = readFileSync((c as Extract<FakeCall, { kind: "run" }>).args[4]!, "utf8"); return ""; }]);
    await postReview(gh, { ...base, file, mark: "attack" });
    expect(summary).toContain(`### Read outside the diff\n${line}`);
  });

  test("no finding at all: the files are not read, one summary", async () => {
    const gh = fakeGh([() => ({ head: { sha: "abc" } }), () => ""]);
    await postReview(gh, { ...base, file: output(0, 0) });
    expect(gh.calls.map((c) => (c.kind === "api" ? c.path : c.kind))).toEqual(["repos/{owner}/{repo}/pulls/7", "run"]);
  });

  test("the files are read page by page: exactly 100 on a page asks for the next", async () => {
    const full = Array.from({ length: 100 }, (_, i) => ({ filename: `f${i}.ts`, patch: "" }));
    const gh = fakeGh([() => ({ head: { sha: "abc" } }), () => full, () => [{ filename: "in.ts", patch: inPatch }], () => ({}), () => ""]);
    const r = await postReview(gh, { ...base, file: output(5, 0) });
    expect(r.inline).toBe(5);
    expect(gh.calls.flatMap((c) => (c.kind === "api" ? [c.path] : [])).filter((p) => p.includes("/files"))).toEqual([
      "repos/{owner}/{repo}/pulls/7/files?per_page=100&page=1",
      "repos/{owner}/{repo}/pulls/7/files?per_page=100&page=2",
    ]);
  });
});
