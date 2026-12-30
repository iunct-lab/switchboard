// test-reads: scripts/merge-gate.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ASK_KINDS, askQuestion, grantLines, bodySection, RECHECK_WAY, gatePaths, configScopeOf, designRulesTouched, judge, scopeMaterial, viewpointsMaterial, sharedMoved, main as mainOf, mergePr, commentOnlyChange, fileSecurityKinds, plainDiffHeader, PROTECTED, RECHECK_KINDS, SECURITY_KINDS, readGitlabPr, readPr as readPrOf, readChange, appJobs, appRecords, writeGateResult, type JobsOf, type RecordsOf, type PrFacts, type RecheckKind } from "./merge-gate";
import { VIEWPOINTS } from "./review-viewpoints";
import { Db } from "../packages/core/src/db";
import { mergeRecordsOf } from "../packages/core/src/merge-records";
import { changeRepoOf, grantHeadKey, parseMergeGrants } from "../packages/core/src/merge-grants";
import { noteMergeGrant } from "../packages/core/src/server/task-hooks";
import recorded from "./merge-gate.recorded.json";
import { ciOf, openFindingsOf } from "./merge-gate-records";
import { arbiterResult, reviewResult } from "../packages/core/src/jobs";
import type { MergeRecordJob } from "../ops-kit/src/merge-records";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The default repository (no --repo) is GH_REPO, else the origin (scripts/repo.ts): fixed here, so a leak of it shows.
const REPO = "example/development";
const savedRepo = process.env.GH_REPO;
beforeAll(() => { process.env.GH_REPO = REPO; });
type ReadPrArgs = Parameters<typeof readPrOf>;
/** `gh pr view` counts a PR's files (`changedFiles`): an answer that names its files and not their number gets it here. */
const counted = <R extends (args: string[], env?: Record<string, string>) => Promise<string>>(run: R) => (async (args: string[], env?: Record<string, string>) => {
  const out = await run(args, env);
  if (args[0] !== "pr" || args[1] !== "view" || !out.startsWith("{")) return out;
  const pr = JSON.parse(out);
  return pr.files && !("changedFiles" in pr) ? JSON.stringify({ ...pr, changedFiles: pr.files.length }) : out;
}) as R;
const readPrWith = (...[n, run, ...rest]: ReadPrArgs) => readPrOf(n, run && counted(run), ...rest);
const main = (...[args, run, ...rest]: Parameters<typeof mainOf>) => mainOf(args, run && counted(run), ...rest);
/** `readPr` with no job of the app unless a test gives them (the app's records are read, never a comment). */
const readPr = (n: number, run?: ReadPrArgs[1], repo?: ReadPrArgs[2], git?: ReadPrArgs[3], held?: ReadPrArgs[4], jobsOf: JobsOf = async () => []) => readPrWith(n, run, repo, git, held, recordsOfJobs(jobsOf));

/** The app's records of a test that gives jobs only: no grant of the head and no direct Task. */
const recordsOfJobs = (jobsOf: JobsOf): RecordsOf => async (repo, prs) => ({ jobs: await jobsOf(repo, prs), granted: false, direct: false });

// What the app records of a job (GET /api/merge-records): the verdict reads these and no comment.
let jobSeq = 0;
const job = (over: Partial<MergeRecordJob> = {}): MergeRecordJob => ({ id: ++jobSeq, kind: "review", taskId: "task_1", pr: 1, runner: "claude", status: "pass", exitCode: 0, startedAt: 1, endedAt: 2, repo: REPO, head: null, base: null, as: null, kinds: [], result: null, ...over });
const reviewOutput = (findings: string[] = []) => ({ review: { findings: findings.map((severity) => ({ severity, path: "a.ts", line: 1 })), firstLine: "[claude] review" } });
/** A review job that passed, of `head`; `as` and `kinds` as the request named them. */
const reviewJob = (head: string, over: Partial<MergeRecordJob> = {}) => job({ head, result: reviewOutput(), ...over });
/** An arbiter job that passed at `head`, whose recorded rulings are as `rulings` says (none by default: nothing on the reviewer's side, no viewpoint missing). */
const arbiterJob = (head: string, rulings: { reviewerSide?: string[]; missing?: string[]; unreadable?: string[] } = {}, over: Partial<MergeRecordJob> = {}) =>
  job({ head, as: "arbiter", result: { review: { findings: [], firstLine: "[claude] arbiter", rulings: { reviewerSide: [], missing: [], unreadable: [], ...rulings } } }, ...over });
/** A local CI job's record: the outcome, the head and the base its run left (`stepsHash` when the steps were the settings Switchboard keeps). */
const ciJob = (outcome: "pass" | "fail", head: string, base: string, stepsHash?: string, over: Partial<MergeRecordJob> = {}) => job({ kind: "local-ci", runner: null, head, base, status: outcome, result: { ci: { outcome, ...(stepsHash ? { stepsHash } : {}) } }, ...over });
/**
 * The app as `main` reaches it: its records answer with `jobs` (the calls are kept in `asked`), the token file is a stub.
 * `granted`: whether the app holds the person's grant of the head asked about; `direct`: the PRs of the Tasks it started as direct;
 * `task: false`: the gate is run from the person's terminal (no Task's variable), else it runs in `task_1`.
 */
const appWith = (jobs: MergeRecordJob[] | (() => MergeRecordJob[]), o: { granted?: boolean; direct?: number[]; task?: boolean } = {}) => {
  const asked: string[] = [];
  const tokenFile = join(mkdtempSync(join(tmpdir(), "merge-gate-app.")), "token");
  writeFileSync(tokenFile, "k\n");
  const fetch = (async (url: string) => {
    asked.push(String(url));
    // the daemon's backlog API (the stored reads the app's job makes at the same address) does not store these PRs: GitHub is read
    if (new URL(String(url)).pathname.startsWith("/api/backlog")) return Response.json({ error: "not stored" }, { status: 404 });
    const q = new URL(String(url)).searchParams;
    const asking = q.has("taskId") && q.has("head");
    return Response.json({ jobs: typeof jobs === "function" ? jobs() : jobs, granted: asking ? o.granted ?? false : null, direct: q.has("taskId") && (o.direct ?? []).includes(Number(q.get("pr"))) });
  }) as unknown as typeof globalThis.fetch;
  return { asked, env: { MERGE_RECORDS_URL: "http://app.test", MERGE_RECORDS_TOKEN_FILE: tokenFile, ...(o.task === false ? {} : { OPS_KIT_TASK_ID: "task_1" }) } as Record<string, string | undefined>, fetch };
};
afterAll(() => { if (savedRepo === undefined) delete process.env.GH_REPO; else process.env.GH_REPO = savedRepo; });

const base = (over: Partial<PrFacts> = {}): PrFacts => ({
  files: [{ path: "packages/core/src/tasks/manager.ts", additions: 20, deletions: 5 }],
  checks: [{ name: "test", conclusion: "SUCCESS" }],
  mergeState: "CLEAN",
  // the app ran a main review and an attacking review that passed (the attacking one is read only for a PR that needs one (attackPaths); the tests of that rule leave it out with `noAttack`)
  reviewed: true,
  attacked: true,
  ...over,
});
const off = { allowLarge: false };
/** The security groups the owner moved from asking to a recheck (docs/design/merge-gate.md). */
const MOVED: string[] = ["security:docs", "security:tests", "security:gate-support"];
const HEAD = "a".repeat(40);
/** The facts with the person's grant of the head in the app's record (--allow-large lifts nothing without it); `_kinds` says what the test means the person allowed (the record has no kinds). */
const yes = (_kinds: string, over: Partial<PrFacts> = {}) => base({ ...over, head: HEAD, granted: true });

describe("the record of a verdict names every recheck kind the change asks for", () => {
  const files = [{ path: "packages/core/src/auth.test.ts", additions: 1, deletions: 0, status: "modified" as const }];
  test("judge's `required` holds the kinds whose recheck is already recorded too; `recheck` only those still without one", () => {
    const j = judge(base({ files, rechecks: ["security:tests"] }), off);
    expect(j.required).toEqual(["security:tests"]);
    expect(j.recheck).toEqual([]);
    expect(judge(base({ files }), off).required).toEqual(["security:tests"]);
    // nothing asked: no `required` at all
    expect(judge(base(), off).required).toBeUndefined();
  });

  test("writeGateResult writes `required` (the union over the stack's verdicts) next to `recheck`", () => {
    const dir = mkdtempSync(join(tmpdir(), "switchboard-gate-result-"));
    try {
      const marked = judge(base({ files, rechecks: ["security:tests"] }), off);
      const plain = judge(base(), off);
      writeGateResult({ J: dir }, { head: HEAD, verdict: "merge", judged: [{ pr: 3, j: marked }, { pr: null, j: plain }], allowLarge: false, merged: true });
      expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8"))).toMatchObject({ required: ["security:tests"], recheck: [], merged: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("writeGateResult keeps each PR of a stack as its own entry (head, kinds, merged, reviewSkipped); a single PR has none", () => {
    const dir = mkdtempSync(join(tmpdir(), "switchboard-gate-result-"));
    try {
      const low = judge(base({ files, rechecks: ["security:tests"] }), off);
      const top = judge(base(), off);
      const L = "1".repeat(40), T = "2".repeat(40);
      writeGateResult({ J: dir }, { head: T, verdict: "merge", judged: [{ pr: 3, j: low, head: L }, { pr: null, j: top, head: T }], topPr: 4, allowLarge: false, merged: true });
      expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8")).stack).toEqual([
        { pr: 3, head: L, ask: [], recheck: [], required: ["security:tests"], merged: true, reviewSkipped: false },
        { pr: 4, head: T, ask: [], recheck: [], required: [], merged: true, reviewSkipped: false },
      ]);
      // each PR's own reviewSkipped: a direct PR below a reviewed top PR says so in its entry
      writeGateResult({ J: dir }, { head: T, verdict: "merge", judged: [{ pr: 3, j: { ...low, reviewSkipped: true }, head: L }, { pr: null, j: top, head: T }], topPr: 4, allowLarge: false, merged: true });
      const r = JSON.parse(readFileSync(join(dir, "result.json"), "utf8"));
      expect([r.reviewSkipped, r.stack.map((e: { pr: number; reviewSkipped: boolean }) => [e.pr, e.reviewSkipped])]).toEqual([false, [[3, true], [4, false]]]);
      writeGateResult({ J: dir }, { head: T, verdict: "merge", judged: [{ pr: null, j: top, head: T }], topPr: 4, allowLarge: false, merged: true });
      expect(JSON.parse(readFileSync(join(dir, "result.json"), "utf8"))).not.toHaveProperty("stack");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("merge-gate judge", () => {
  test("a small reviewed PR with green CI merges", () => {
    expect(judge(base(), off)).toEqual({ verdict: "merge", impact: "small", reasons: [], ask: [], recheck: [] });
  });

  test("301 counted lines is large and merges: size asks nothing and waits for no ruling", () => {
    const j = judge(base({ files: [{ path: "apps/web/src/App.tsx", additions: 300, deletions: 1 }] }), off);
    expect(j).toEqual({ verdict: "merge", impact: "large", reasons: [], ask: [], recheck: [] });
  });

  test("a large PR still needs the main review: a direct PR does not skip it, and one with no recorded review stops on that", () => {
    const files = [{ path: "apps/web/src/App.tsx", additions: 400, deletions: 0 }];
    expect(judge(base({ files, direct: true }), off).reviewSkipped).toBeUndefined();
    expect(judge(base({ files, direct: true, reviewed: undefined }), off).reasons).toEqual(["この head（か、この PR のコミットが同じ差分で入った head）で合格した主レビューの仕事の記録が無い（アプリで回したレビュー。コメントでは満たされない）"]);
    expect(judge(base({ direct: true }), off).reviewSkipped).toBe(true);
  });

  test("300 counted lines is still small", () => {
    expect(judge(base({ files: [{ path: "apps/web/src/App.tsx", additions: 300, deletions: 0 }] }), off).impact).toBe("small");
  });

  test("tests, e2e scripts and docs do not count", () => {
    const files = [
      { path: "packages/core/src/tasks.test.ts", additions: 1000, deletions: 0 },
      { path: "scripts/backlog-e2e.ts", additions: 400, deletions: 0 },
      { path: "docs/guide/backlog.md", additions: 400, deletions: 0 },
      { path: "README.md", additions: 400, deletions: 0 },
    ];
    expect(judge(base({ files }), off)).toMatchObject({ verdict: "merge", impact: "small" });
  });

  test("skill markdown counts and is an instruction file: large, merges (the instruction files ask nothing)", () => {
    for (const path of [".claude/skills/pbi-complete/SKILL.md", "ops-kit/skills/pbi-complete/SKILL.md", "ops-kit/skill-samples/doc-to-slides/SKILL.md"]) {
      expect(judge(base({ files: [{ path, additions: 1, deletions: 0 }] }), off)).toEqual({ verdict: "merge", impact: "large", reasons: [], ask: [], recheck: [] });
      expect(judge(base({ files: [{ path, additions: 301, deletions: 0 }] }), off)).toEqual({ verdict: "merge", impact: "large", reasons: [], ask: [], recheck: [] });
    }
  });

  test.each([
    [".github/workflows/ci.yml", "[聞く] セキュリティ（security:github）"],
    ["packages/core/src/auth.ts", "[聞く] セキュリティ（security:words）"],
    ["packages/core/src/approval.ts", "[聞く] セキュリティ（security:words）"],
  ])("one line in %s is large and asked: %s", (path, why) => {
    const j = judge(base({ files: [{ path, additions: 1, deletions: 0 }] }), off);
    expect(j.impact).toBe("large");
    expect(j.reasons).toEqual([`${why}: ${path}`]);
  });

  // the paths whose change was stopped by a recheck or an ask once: the main review is asked for (a direct PR does not skip it), the verdict asks nothing
  test.each([
    "packages/core/src/db.ts",
    "packages/core/src/db/migrations/0001-task-columns.ts",
    "packages/core/src/schema-baseline.json",
    "packages/core/src/selfdev.ts",
    "packages/core/config/pricing.json",
    "scripts/setup/lint_backlog.sh",
    ".claude/skills/x/SKILL.md",
    "ops-kit/skills/x/SKILL.md",
    "package.json",
    "bun.lock",
  ])("one line in %s is large and stops nothing by itself; the main review is still asked for", (path) => {
    const files = [{ path, additions: 1, deletions: 0 }];
    const j = judge(base({ files, attacked: true }), off);
    expect(j).toMatchObject({ impact: "large", ask: [], recheck: [] });
    expect(j.reasons).toEqual([]);
    expect(judge(base({ files, attacked: true, direct: true }), off).reviewSkipped).toBeUndefined();
    expect(judge(base({ files, attacked: true, reviewed: undefined }), off).reasons).toEqual([expect.stringContaining("主レビューの仕事の記録が無い")]);
  });

  test("rescue code is a recheck kind the supervisor reads: the arbiter's pass lifts it, no command record is asked", () => {
    const files = [{ path: "rescue/src/server.ts", additions: 1, deletions: 0 }];
    const j = judge(base({ files, attacked: true }), off);
    expect(j).toMatchObject({ verdict: "stop", recheck: ["rescue"], required: ["rescue"] });
    expect(j.reasons).toEqual(["[再チェック rescue] rescue: rescue/src/server.ts → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"]);
    expect(judge(base({ files, attacked: true, rechecks: ["rescue"] }), off)).toMatchObject({ verdict: "merge", recheck: [], reasons: [] });
  });

  test("every PROTECTED pattern is covered above", () => {
    expect(PROTECTED.length).toBe(7);
  });

  test("a nested package.json is not protected", () => {
    expect(judge(base({ files: [{ path: "apps/web/package.json", additions: 1, deletions: 0 }] }), off).impact).toBe("small");
  });

  test("a failing or pending check stops", () => {
    const j = judge(base({ checks: [{ name: "test", conclusion: "FAILURE" }, { name: "lint", conclusion: "" }] }), off);
    expect(j.verdict).toBe("stop");
    expect(j.reasons).toEqual(["CI のチェック test が FAILURE", "CI のチェック lint が 未完了"]);
  });

  test("skipped checks pass, no checks at all stops", () => {
    expect(judge(base({ checks: [{ name: "a", conclusion: "SUCCESS" }, { name: "b", conclusion: "SKIPPED" }] }), off).verdict).toBe("merge");
    expect(judge(base({ checks: [] }), off).reasons).toEqual(["CI のチェックが 1 つも無い"]);
  });

  test("no recorded main review stops, with the reason naming the record", () => {
    const j = judge(base({ reviewed: undefined }), off);
    expect(j.verdict).toBe("stop");
    expect(j.reasons).toEqual(["この head（か、この PR のコミットが同じ差分で入った head）で合格した主レビューの仕事の記録が無い（アプリで回したレビュー。コメントでは満たされない）"]);
  });

  test("a merge state other than CLEAN stops", () => {
    expect(judge(base({ mergeState: "BLOCKED" }), off).reasons).toEqual(["mergeStateStatus が CLEAN でない: BLOCKED"]);
  });

  test("--allow-large lifts the security and responsibility stops too", () => {
    const files = [
      { path: "src/auth/session.ts", additions: 1, deletions: 0 },
      { path: "ops.config.json", additions: 1, deletions: 0 },
    ];
    expect(judge(base({ files }), off).reasons).toEqual(["[聞く] セキュリティ（security:words）: src/auth/session.ts", "[再チェック responsibility] 責務: ops.config.json → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"]);
    expect(judge(yes("security:words,responsibility,design-rules", { files, designRulesTouched: true }), { allowLarge: true })).toEqual({ verdict: "merge", impact: "large", reasons: [], ask: ["security:words"], askPaths: { "security:words": ["src/auth/session.ts"] }, recheck: ["responsibility", "design-rules"], required: ["responsibility", "design-rules"], attack: ["src/auth/session.ts"] });
  });

  test("--allow-large lifts every large reason, not the others", () => {
    const files = [{ path: "rescue/src/server.ts", additions: 400, deletions: 0 }];
    expect(judge(yes("rescue,size", { files }), { allowLarge: true })).toEqual({ verdict: "merge", impact: "large", reasons: [], ask: [], recheck: ["rescue"], required: ["rescue"], attack: ["rescue/src/server.ts"] });
    const j = judge(yes("rescue,size", { files, reviewed: undefined, attacked: undefined }), { allowLarge: true });
    expect(j.verdict).toBe("stop");
    expect(j.impact).toBe("large");
    // no recorded main review and no recorded attacking review: --allow-large lifts neither
    expect(j.reasons).toHaveLength(2);
    expect(j.reasons.every((r) => r.includes("仕事の記録が無い"))).toBe(true);
  });

  test("allow-large needs the person's grant of the head in the app's record", () => {
    const files = [{ path: "src/auth/session.ts", additions: 1, deletions: 0 }, { path: "ops.config.json", additions: 1, deletions: 0 }];
    const large = ["[聞く] セキュリティ（security:words）: src/auth/session.ts", "[再チェック responsibility] 責務: ops.config.json → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"];
    const missing = expect.stringContaining("利用者の許可の記録が無い: security:words,responsibility（Task の会話で利用者が「PR #<n> をマージしてよい」と認めると");
    const allow = { allowLarge: true };
    // no grant: the reasons of a judgement without the flag, and the missing record
    const none = judge(base({ files, head: HEAD }), allow);
    expect(none).toMatchObject({ verdict: "stop", impact: "large" });
    expect(none.reasons).toEqual([...large, missing]);
    // the record lifts every kind left (the kinds are not in it)
    expect(judge(yes("", { files }), allow)).toMatchObject({ verdict: "merge", reasons: [] });
    // a change names itself in the sentence the person says
    expect(judge(base({ files, head: HEAD, subject: "変更 L7" }), allow).reasons.at(-1)).toContain("「変更 L7 をマージしてよい」");
    // the grant does nothing without the flag
    expect(judge(yes("", { files }), off).verdict).toBe("stop");
    // a recheck kind already marked is not asked of the yes
    expect(judge(yes("security:words", { files, rechecks: ["responsibility"] }), allow)).toMatchObject({ verdict: "merge", reasons: [] });
    // nothing large: the flag does nothing and asks for no mark
    expect(judge(base(), allow)).toMatchObject({ verdict: "merge", impact: "small", reasons: [] });
    expect(judge(base({ files: [files[1]!], rechecks: ["responsibility"] }), allow)).toMatchObject({ verdict: "merge", impact: "large", reasons: [] });
  });
});

describe("attack review", () => {
  const noAttack = (files: PrFacts["files"], over: Partial<PrFacts> = {}) => base({ files, attacked: undefined, ...over });
  const touch = (path: string, over: Partial<PrFacts["files"][number]> = {}) => ({ path, additions: 1, deletions: 0, status: "modified" as const, ...over });
  const attackReasons = (j: ReturnType<typeof judge>) => j.reasons.filter((r) => r.includes("攻める側のレビュー"));

  test("attack is required for each security group and the added paths", () => {
    for (const path of ["src/auth.ts", "bun.lock", ".github/workflows/ci.yml", "scripts/merge-gate.ts", "aws/host/sb-host-update.sh", "packages/core/src/promotion.ts", "packages/core/src/server/promotion.ts", "scripts/promote.ts", "rescue/src/server.ts", "packages/core/src/uplink-in.ts", ".claude/settings.json", "ops-kit/bin/gh"]) {
      const j = judge(noAttack([touch(path)]), { allowLarge: true });
      expect([path, attackReasons(j)]).toEqual([path, [`この head（か、この PR のコミットが同じ差分で入った head）で合格した攻める側のレビューの仕事の記録が無い: ${path}`]]);
      expect([path, j.attack]).toEqual([path, [path]]);
      expect(j.verdict).toBe("stop");
    }
  });

  test("a PR that needs none has no attack field and no reason", () => {
    const j = judge(noAttack([touch("packages/core/src/tasks/manager.ts")]), off);
    expect(j).toEqual({ verdict: "merge", impact: "small", reasons: [], ask: [], recheck: [] });
  });

  test("a recorded attacking review lifts only the attack reason", () => {
    const files = [touch("scripts/merge-gate.ts")];
    const j = judge(noAttack(files, { attacked: true }), off);
    expect(attackReasons(j)).toEqual([]);
    expect(j.reasons).toEqual(["[聞く] セキュリティ（security:gates）: scripts/merge-gate.ts"]);
    expect(j.attack).toEqual(["scripts/merge-gate.ts"]);
  });

  test("a yes of the user does not lift the attack reason", () => {
    const f = noAttack([touch("rescue/src/x.ts")], { head: HEAD, granted: true });
    expect(judge(f, { allowLarge: true })).toMatchObject({ verdict: "stop", reasons: [expect.stringContaining("攻める側のレビュー")] });
  });

  test("security:tests alone needs no attack review", () => {
    expect(judge(noAttack([touch("src/auth.test.ts")]), off).attack).toBeUndefined();
    expect(attackReasons(judge(noAttack([touch("src/auth.test.ts"), touch("aws/host/fixtures/x.sh")]), off))).toEqual([]);
    expect(attackReasons(judge(noAttack([touch("docs/design/secret-guard.md")]), off))).toEqual([]);
  });

  test("a renamed file is judged by its old path too", () => {
    const j = judge(noAttack([touch("aws/fixtures/auth.ts", { status: "renamed", previous: "aws/auth.ts" })]), off);
    expect(j.attack).toEqual(["aws/fixtures/auth.ts"]);
    const added = judge(noAttack([touch("docs/promote-notes.md", { status: "renamed", previous: "scripts/promote.ts" })]), off);
    expect(added.attack).toEqual(["docs/promote-notes.md"]);
    expect(attackReasons(added)[0]).toEndWith("docs/promote-notes.md（改名前: scripts/promote.ts）");
    expect(fileSecurityKinds(touch("aws/fixtures/auth.ts", { status: "renamed", previous: "aws/auth.ts" }))).toContain("security:words");
  });

  test("a recorded attacking review is not a main review, and a recorded main review is not an attacking one", () => {
    const f = base({ files: [touch("scripts/promote.ts")], reviewed: undefined });
    expect(judge(f, off).reasons).toEqual(["この head（か、この PR のコミットが同じ差分で入った head）で合格した主レビューの仕事の記録が無い（アプリで回したレビュー。コメントでは満たされない）"]);
    expect(attackReasons(judge(noAttack([touch("scripts/promote.ts")]), off))).toHaveLength(1);
  });
});

describe("open findings of the newest review round", () => {
  const open = (path = "a.ts", line = 4) => [{ severity: "should-fix" as const, path, line }];
  const reasonsOf = (j: ReturnType<typeof judge>) => j.reasons.filter((r) => r.includes("blocker・should-fix"));

  test("a main review round that left a should-fix stops the PR, with its place", () => {
    const j = judge(base({ reviewOpen: open() }), off);
    expect(j.verdict).toBe("stop");
    expect(reasonsOf(j)).toEqual([expect.stringContaining("主レビューの最後の回")]);
    expect(reasonsOf(j)[0]).toContain("1 件残っている: a.ts:4");
  });

  test("a blocker of the attacking review's newest round stops the PR; a finding with no place says so", () => {
    const j = judge(base({ attackOpen: [{ severity: "blocker", path: "", line: 0 }] }), off);
    expect(j.verdict).toBe("stop");
    expect(reasonsOf(j)).toEqual([expect.stringContaining("攻める側のレビューの最後の回")]);
    expect(reasonsOf(j)[0]).toContain("（場所なし）");
  });

  test("a round's 形が読めない line is replaced by a new round of its own side, not lifted by the arbiter", () => {
    const attack = judge(base({ attackOpen: [{ severity: "blocker", path: "", line: 0, unreadable: 1 }] }), off);
    expect(attack.verdict).toBe("stop");
    expect(reasonsOf(attack)[0]).toContain("攻める側の回");
    expect(reasonsOf(attack)[0]).not.toContain("監督者の合格");
    const main = judge(base({ reviewOpen: [{ severity: "blocker", path: "", line: 0, unreadable: 1 }] }), off);
    expect(main.verdict).toBe("stop");
    expect(reasonsOf(main)[0]).toContain("見直し");
    expect(reasonsOf(main)[0]).not.toContain("監督者の合格");
  });

  test("a located should-fix keeps the arbiter's tail; a round with a 形が読めない line and a located one says both", () => {
    const located = judge(base({ reviewOpen: open() }), off);
    expect(reasonsOf(located)[0]).toContain("割れた指摘は監督者の合格で外れる");
    expect(reasonsOf(located)[0]).not.toContain("形が読めない");
    const both = judge(base({ reviewOpen: [...open(), { severity: "blocker" as const, path: "", line: 0, unreadable: 2 }] }), off);
    expect(reasonsOf(both)[0]).toContain("割れた指摘は監督者の合格で外れる");
    expect(reasonsOf(both)[0]).toContain("形が読めない 2 件");
    expect(reasonsOf(both)[0]).toContain("見直し");
  });

  test("neither --allow-large nor the person's grant of the head lifts it", () => {
    const j = judge(base({ head: HEAD, granted: true, reviewOpen: open(), attackOpen: open("b.ts", 2) }), { allowLarge: true });
    expect(j.verdict).toBe("stop");
    expect(reasonsOf(j)).toHaveLength(2);
  });

  // jobs as the app records them, one after another (each starts after the one before it ended), their results made by the app's own readers
  const NEXT = "e".repeat(40);
  const at = (text: string, id: number, over: Partial<MergeRecordJob> = {}) => ({ id, kind: "review", taskId: "t", pr: 1, runner: "claude", status: "pass", exitCode: 0, startedAt: id * 10, endedAt: id * 10 + 5, repo: "o/r", head: HEAD, base: null, as: null, kinds: [], result: { review: reviewResult(text) }, ...over }) as MergeRecordJob;
  const arbiter = (id: number, rows = "- none") => ({ ...at("", id, { as: "arbiter" }), result: { review: arbiterResult(`### Rulings\n${rows}\n\n### Viewpoints\n- none\n`) } }) as MergeRecordJob;
  const facts = async (jobs: MergeRecordJob[], head = HEAD, over: Partial<PrFacts> = {}) => {
    const reviewOpen = await openFindingsOf(jobs, (h) => h === head, "main");
    return base({ reviewed: true, ...over, ...(reviewOpen.length ? { reviewOpen } : {}) });
  };

  test("from the review output: the round's own should-fix stops the judgement, a later clean round at the head lets it merge", async () => {
    const dirty = at("[claude] review\n\n### Findings\n- [should-fix] `a.ts:4` — split.\n", 1);
    const clean = at("[claude] review\n\n### Findings\n- none\n", 2);
    expect(judge(await facts([dirty]), off).verdict).toBe("stop");
    expect(judge(await facts([dirty, clean]), off).verdict).toBe("merge");
  });

  test("a finding the arbiter closed is lifted by its record after the round, and stops without one", async () => {
    const split = at("[claude] review\n\n### Findings\n- [should-fix] `a.ts:4` — still.\n", 1);
    const closes = "- [implementer] `a.ts:4` — rule: README Design rules";
    expect(judge(await facts([split]), off).verdict).toBe("stop");
    expect(judge(await facts([split, arbiter(2, closes)]), off).verdict).toBe("merge");
    // an arbiter asked before the round ended did not read it
    expect(judge(await facts([{ ...split, endedAt: 50 }, arbiter(2, closes)]), off).verdict).toBe("stop");
  });

  test("a finding the arbiter did not close, or ruled for the reviewer, stays open after its record", async () => {
    const plain = at("[claude] review\n\n### Findings\n- [should-fix] `a.ts:4` — still.\n", 1);
    expect(judge(await facts([plain, arbiter(2)]), off).verdict).toBe("stop");
    expect(judge(await facts([plain, arbiter(2, "- [reviewer] `a.ts:4` — rule: README Design rules")]), off).verdict).toBe("stop");
  });

  test("a clean round at a head that is not the PR's does not lift the blocker of the round at the head", async () => {
    const dirty = at("[claude] review\n\n### Findings\n- [blocker] `a.ts:4` — broken.\n", 1);
    const stale = at("[claude] review\n\n### Findings\n- none\n", 2, { head: NEXT });
    expect(judge(await facts([dirty, stale]), off).verdict).toBe("stop");
  });

  test("a direct PR: a commit after the round that left a finding, with no round since, still stops", async () => {
    const dirty = at("[claude] review\n\n### Findings\n- [blocker] `a.ts:4` — broken.\n", 1);
    const direct = { reviewed: undefined, direct: true as const };
    expect(judge(await facts([dirty], NEXT, direct), off).verdict).toBe("stop");
    expect(judge(await facts([], NEXT, direct), off).verdict).toBe("merge");
  });
});

/** GitHub's answer to the merge's last read (`liveHeads`, one GraphQL read): each PR of `prs` with its head, base and merge state; undefined for any other call. */
const liveAnswer = (a: string[], prs: Record<number, { head: string; base: string; state?: string }>): string | undefined => {
  const q = a[0] === "api" && a[1] === "graphql" ? a.find((x) => x.startsWith("query=")) : undefined;
  if (!q?.includes("defaultBranchRef")) return undefined;
  const repository: Record<string, unknown> = { defaultBranchRef: { name: "main" } };
  for (const m of q.matchAll(/p(\d+): pullRequest/g)) {
    const x = prs[Number(m[1])];
    repository[`p${m[1]}`] = x ? { headRefOid: x.head, baseRefName: x.base, mergeStateStatus: x.state ?? "CLEAN" } : null;
  }
  return JSON.stringify({ data: { repository } });
};

describe("direct PR (branch sb/direct-)", () => {
  const noReview = { reviewed: undefined };
  test("a direct PR with no large reason merges without a main review and says so", () => {
    expect(judge(base({ direct: true, ...noReview }), off)).toEqual({ verdict: "merge", impact: "small", reasons: [], ask: [], recheck: [], reviewSkipped: true });
  });

  test("a direct PR still needs CI and CLEAN", () => {
    const j = judge(base({ direct: true, ...noReview, checks: [], mergeState: "BEHIND" }), off);
    expect(j.verdict).toBe("stop");
    expect(j.reasons).toHaveLength(2);
    expect(j.reasons.join("\n")).not.toContain("主レビュー");
  });

  test("a direct PR touching a gate file is large and asks", () => {
    const j = judge(base({ direct: true, ...noReview, files: [{ path: "scripts/merge-gate.ts", additions: 1, deletions: 0 }] }), off);
    expect(j.verdict).toBe("stop");
    expect(j.reviewSkipped).toBeUndefined();
    expect(j.reasons.some((r) => r.includes("security:gates"))).toBe(true);
    expect(j.reasons.some((r) => r.includes("主レビュー"))).toBe(true);
  });

  test("a PR that is not direct stops without a main review", () => {
    const j = judge(base(noReview), off);
    expect(j.verdict).toBe("stop");
    expect(j.reviewSkipped).toBeUndefined();
    expect(j.reasons.some((r) => r.includes("主レビュー"))).toBe(true);
  });

  // GitHub's Stacks REST API for mergePr: no stack numbered 7, and a stack of PR 7 alone at `head`
  const stackApi = (a: string[], head: string): string | undefined => {
    if (a[0] !== "api" || !a[1]!.includes("/stacks")) return undefined;
    if (!a[1]!.includes("?")) throw new Error("gh: Not Found (HTTP 404)");
    return JSON.stringify([{ number: 100, base: { ref: "main" }, pull_requests: [{ number: 7, state: "open", draft: false, merged_at: null, head: { sha: head } }] }]);
  };

  test("mergePr marks no merge with a variable: a merge gets no environment, a stack merge only GH_REPO, and no other call gets one", async () => {
    const HEAD40 = "c".repeat(40);
    const facts = base({ head: HEAD40, base: "main" });
    for (const mode of ["merge", "merge-stack"] as const) {
      const calls: Array<[string[], Record<string, string> | undefined]> = [];
      await mergePr(7, REPO, mode, facts, async (a, env) => { calls.push([a, env]); return stackApi(a, HEAD40) ?? liveAnswer(a, { 7: { head: HEAD40, base: "main" } }) ?? ""; }, () => REPO);
      const merging = calls.filter(([a]) => (a[0] === "pr" && a[1] === "merge") || a[0] === "stack");
      expect(merging.map(([, env]) => env)).toEqual([mode === "merge" ? undefined : { GH_REPO: REPO }]);
      expect(calls.some(([, env]) => env !== undefined && "OPS_MERGE_GATE_PR" in env)).toBe(false);
      expect(calls.filter(([a]) => !merging.some(([m]) => m === a)).every(([, env]) => env === undefined)).toBe(true);
    }
  });

  test("mergePr puts [merge-direct] <head> on the PR before it merges, in every mode", async () => {
    const HEAD40 = "c".repeat(40);
    const facts = base({ head: HEAD40, base: "main", direct: true });
    for (const mode of ["merge", "merge-stack", "merge-sync"] as const) {
      const calls: string[][] = [];
      await mergePr(7, REPO, mode, facts, async (a) => { calls.push(a); return stackApi(a, HEAD40) ?? liveAnswer(a, { 7: { head: HEAD40, base: "main" } }) ?? ""; }, () => REPO, true);
      const at = calls.findIndex((a) => a[0] === "pr" && a[1] === "comment");
      const merge = calls.findIndex((a) => (a[0] === "pr" && a[1] === "merge") || a[0] === "stack");
      expect(at).toBeGreaterThanOrEqual(0);
      expect(calls[at]).toEqual(["pr", "comment", "7", "-R", REPO, "--body", `[merge-direct] ${HEAD40}`]);
      expect(at).toBeLessThan(merge);
    }
    const none: string[][] = [];
    await mergePr(7, REPO, "merge", facts, async (a) => { none.push(a); return liveAnswer(a, { 7: { head: HEAD40, base: "main" } }) ?? ""; });
    expect(none.some((a) => a[1] === "comment")).toBe(false);
  });
});

describe("security", () => {
  test.each([
    ["src/auth.ts", "words"],
    ["internal/auth/x.go", "words"],
    ["app/Approval.py", "words"],
    ["server/permissions.ts", "words"],
    ["config/secrets.yaml", "words"],
    ["pkg/credential_store.rs", "words"],
    ["api/tokens/refresh.ts", "words"],
    ["src/crypto-utils.ts", "words"],
    ["runner/sandbox/profile.sb", "words"],
    [".github/workflows/release.yml", "github"],
    [".github/CODEOWNERS", "github"],
    [".env", "words"],
    ["apps/api/.env.production", "words"],
    [".gitleaks.toml", "words"],
    // the gate and the stand-in for CI decide merges themselves
    ["scripts/merge-gate.ts", "gates"],
    ["scripts/local-ci.ts", "gates"],
  ])("one line in %s stops as セキュリティ（security:%s）", (path, group) => {
    const kind = `security:${group}`;
    const moved = MOVED.includes(kind);
    const j = judge(base({ files: [{ path, additions: 1, deletions: 0 }] }), off);
    expect(j).toMatchObject({ verdict: "stop", impact: "large", ask: moved ? [] : [kind], recheck: moved ? [kind] : [] });
    expect(j.reasons).toEqual([`${moved ? `[再チェック ${kind}]` : "[聞く]"} セキュリティ（${kind}）: ${path}${moved ? RECHECK_WAY : ""}`]);
  });

  // a lock file is in a security group (the attacking review reads it) but stops nothing by itself: the person is not asked and no ruling is waited for
  test.each(["bun.lock", "apps/web/package-lock.json", "pnpm-lock.yaml", "yarn.lock", "py/uv.lock", "poetry.lock", "requirements.txt", "svc/requirements-dev.txt", "go.sum", "crates/x/Cargo.lock"])("one line in %s is large and merges with the attacking review in place; without it the attacking review stops", (path) => {
    const files = [{ path, additions: 1, deletions: 0 }];
    expect(judge(base({ files }), off)).toEqual({ verdict: "merge", impact: "large", reasons: [], ask: [], recheck: [], attack: [path] });
    expect(judge(base({ files, attacked: undefined }), off).reasons).toEqual([expect.stringContaining("攻める側のレビューの仕事の記録が無い")]);
  });

  test("a security reason for aws/host/** points at the review of main's protection; other security reasons do not change", () => {
    const host = judge(base({ files: [{ path: "aws/host/sb-env.sh", additions: 1, deletions: 0 }] }), off);
    expect(host).toMatchObject({ verdict: "stop", impact: "large", ask: ["security:host"] });
    expect(host.reasons).toEqual([expect.stringMatching(/^\[聞く\] セキュリティ（security:host）: aws\/host\/sb-env\.sh（aws\/host は.*root が main から.*main の保護の見直しの契機.*docs\/design\/cloud-hosting\.md §6\.5）$/)]);
    const ci = judge(base({ files: [{ path: ".github/workflows/ci.yml", additions: 1, deletions: 0 }] }), off);
    expect(ci.reasons).toEqual(["[聞く] セキュリティ（security:github）: .github/workflows/ci.yml"]);
  });

  test.each(["src/tokenizer.ts", "apps/web/package.json", "src/authorize.ts", "docs/guide/sandboxing.md"])("%s alone does not stop", (path) => {
    expect(judge(base({ files: [{ path, additions: 1, deletions: 0 }] }), off)).toEqual({ verdict: "merge", impact: "small", reasons: [], ask: [], recheck: [] });
  });

  test("the paths of a group go in one reason, in the PR's order; the groups in SECURITY_KINDS' order", () => {
    const files = ["src/a.ts", "go.sum", "src/token.ts", "src/secret.ts"].map((path) => ({ path, additions: 1, deletions: 0 }));
    expect(judge(base({ files }), off)).toMatchObject({
      reasons: ["[聞く] セキュリティ（security:words）: src/token.ts, src/secret.ts"],
      ask: ["security:words"],
      recheck: [],
    });
  });
});

describe("security sub-kinds", () => {
  const one = (path: string) => judge(base({ files: [{ path, additions: 1, deletions: 0, status: "modified" }] }), off);
  const groups = (j: ReturnType<typeof judge>) => [...j.ask, ...j.recheck];

  test.each([
    ["docs/design/secret-guard.md", "security:docs"],
  ] as const)("%s → %s: the reason names the group, recheck has it (moved by the owner)", (path, kind) => {
    const j = one(path);
    expect(j).toMatchObject({ verdict: "stop", impact: "large", ask: [], recheck: [kind] });
    expect(j.reasons).toEqual([`[再チェック ${kind}] セキュリティ（${kind}）: ${path}${RECHECK_WAY}`]);
  });

  test.each([
    ["src/auth/x.ts", "security:words"],
    [".env.local", "security:words"],
    [".github/workflows/ci.yml", "security:github"],
    ["scripts/local-ci.ts", "security:gates"],
    ["scripts/forge-resync.ts", "security:gates"],
    ["scripts/merge-gate-limits.ts", "security:gates"],
    ["aws/host/sb-host-update.sh", "security:host"],
    ["ops-kit/invariants.md", "security:gates"],
  ] as const)("%s → %s: the reason names the group, ask has it, still asked", (path, kind) => {
    const j = one(path);
    expect(j).toMatchObject({ verdict: "stop", impact: "large", ask: [kind], recheck: [] });
    expect(j.reasons).toHaveLength(1);
    expect(j.reasons[0]).toStartWith(`[聞く] セキュリティ（${kind}）: ${path}`);
  });

  test("the invariants list renamed away is asked by its old path; the kit's other documents ask nothing", () => {
    const moved = judge(base({ files: [{ path: "ops-kit/limits.md", previous: "ops-kit/invariants.md", additions: 0, deletions: 0, status: "renamed" }] }), off);
    expect(moved).toMatchObject({ verdict: "stop", ask: ["security:gates"], recheck: [] });
    for (const path of ["ops-kit/README.md", "ops-kit/skills/x/SKILL.md"]) expect(one(path)).toMatchObject({ verdict: "merge", ask: [], recheck: [] });
  });

  test("security:tests: a word or a host path met only by tests, fixtures or comment-only host files is rechecked; anything else is asked as before", () => {
    const of = (...files: { path: string; commentOnly?: boolean }[]) => judge(base({ files: files.map((x) => ({ additions: 1, deletions: 0, status: "modified" as const, ...x })) }), off);
    const tests = of({ path: "packages/core/src/approval.test.ts" }, { path: "packages/core/src/auth.test.ts" });
    expect(tests).toMatchObject({ verdict: "stop", impact: "large", ask: [], recheck: ["security:tests"] });
    expect(tests.reasons).toEqual(["[再チェック security:tests] セキュリティ（security:tests）: packages/core/src/approval.test.ts, packages/core/src/auth.test.ts → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"]);
    // the mark of the head lifts it
    expect(judge(base({ files: [{ path: "packages/core/src/auth.test.ts", additions: 1, deletions: 0, status: "modified" }], rechecks: ["security:tests"] }), off)).toMatchObject({ verdict: "merge", reasons: [] });
    // one path that is not a test keeps its own ask; the tests stay a recheck
    const mixed = of({ path: "packages/core/src/approval.test.ts" }, { path: "packages/core/src/approval.ts" });
    expect(mixed).toMatchObject({ ask: ["security:words"], recheck: ["security:tests"] });
    expect(mixed.reasons).toContain("[聞く] セキュリティ（security:words）: packages/core/src/approval.ts");
    expect(of({ path: "aws/host/host.test.ts" })).toMatchObject({ ask: [], recheck: ["security:tests"] });
    expect(of({ path: "packages/adapters/claude/fixtures/permission-denied.jsonl" })).toMatchObject({ ask: [], recheck: ["security:tests"] });
    expect(of({ path: "scripts/auth-e2e.ts" })).toMatchObject({ ask: [], recheck: ["security:tests"] });
    // a host file: only with a diff read as comments only, and only where # is a comment
    expect(of({ path: "aws/host/offload.sh", commentOnly: true })).toMatchObject({ ask: [], recheck: ["security:tests"] });
    expect(of({ path: "aws/host/offload.sh" })).toMatchObject({ ask: ["security:host"], recheck: [] });
    expect(of({ path: "aws/host/cloudwatch-agent.json", commentOnly: true })).toMatchObject({ ask: ["security:host"], recheck: [] });
    // comment-only is the host's alone: a word path that is not a test is asked whatever its diff
    expect(of({ path: "packages/core/src/auth.ts", commentOnly: true })).toMatchObject({ ask: ["security:words"], recheck: [] });
    // CI settings, the gates and secrets files keep their groups even as tests or fixtures
    expect(of({ path: ".github/scripts/auth.test.ts" })).toMatchObject({ ask: ["security:words", "security:github"], recheck: [] });
    expect(of({ path: "packages/core/fixtures/.env.sample" })).toMatchObject({ ask: ["security:words"], recheck: [] });
    // a test with no word and no host path is no security reason at all
    expect(of({ path: "packages/core/src/tasks.test.ts" })).toMatchObject({ verdict: "merge", impact: "small" });
  });

  // A host script like aws/host/bootstrap.sh: a sudoers file written by a here-document, and a command continued by `\`.
  const SCRIPT = [
    "#!/usr/bin/env bash",
    "# installs the host",
    "set -euo pipefail",
    "",
    "curl -fsSL \"$URL\" \\",
    "  --output /tmp/x \\",
    "  --checksum \"$SUM\"",
    "cat > /etc/sudoers.d/switchboard <<SUDO",
    "$HOST_USER ALL=(root) NOPASSWD: /usr/bin/systemctl restart switchboard",
    "SUDO",
    "chmod 440 /etc/sudoers.d/switchboard",
    "",
  ];
  /** The script with `add` put in before line `at` (0-based), as the two whole files. */
  const put = (at: number, ...add: string[]) => [SCRIPT.join("\n"), [...SCRIPT.slice(0, at), ...add, ...SCRIPT.slice(at)].join("\n")] as const;
  const sh = (base: string, head: string) => commentOnlyChange("aws/host/bootstrap.sh", base, head);

  test("commentOnlyChange: a comment or a blank line where it does nothing, added, removed or reworded, is comment-only", () => {
    expect(sh(...put(3, "# why the checksum is read", "   ", "\t# indented"))).toBe(true);
    expect(sh(...put(11, "# after the here-document"))).toBe(true);
    const [base, head] = put(3, "# gone");
    expect(sh(head, base)).toBe(true); // removed
    expect(sh(SCRIPT.join("\n"), SCRIPT.join("\n").replace("# installs the host", "# sets the host up"))).toBe(true);
    // a comment with a quote or a here-document mark in it opens nothing
    expect(sh(...put(3, "# don't read <<EOF here \\"))).toBe(true);
    // systemd units and YAML
    expect(commentOnlyChange("aws/host/x.service", "[Unit]\nDescription=x\n", "[Unit]\n# why\nDescription=x\n")).toBe(true);
    expect(commentOnlyChange("aws/host/litestream.yml", "dbs:\n  - path: /a\n    replicas:\n      - url: s3://b\n", "dbs:\n  - path: /a\n    # where\n    replicas:\n      - url: s3://b\n")).toBe(true);
  });

  test("commentOnlyChange: a # line inside a here-document is content (#includedir in a sudoers file the script writes)", () => {
    expect(sh(...put(8, "#includedir /home/host/x"))).toBe(false);
    expect(sh(...put(9, "#includedir /home/host/x"))).toBe(false);
    expect(sh(...put(7, "#includedir /home/host/x"))).toBe(true); // the same line above the here-document is a comment
    expect(sh(...put(9, ""))).toBe(false); // a blank line there is in the file written
    // the tab-stripping and the quoted forms, and one that never ends
    for (const open of ["cat <<-EOF", "cat <<'EOF'", "cat << \"EOF\" > /etc/x", "cat <<\\EOF"]) {
      const body = [open, "a", "EOF", "true"];
      expect(sh(["#!/bin/sh", ...body].join("\n"), ["#!/bin/sh", open, "#include x", "a", "EOF", "true"].join("\n"))).toBe(false);
      expect(sh(["#!/bin/sh", ...body].join("\n"), ["#!/bin/sh", ...body, "# after"].join("\n"))).toBe(true);
    }
    expect(sh("#!/bin/sh\ncat <<EOF\na\n", "#!/bin/sh\n# c\ncat <<EOF\na\n")).toBe(false);
  });

  test("commentOnlyChange: in a here-document with an unquoted word, a line ending in a backslash joins the next one, so the end word after it is not the end", () => {
    const file = (open: string, joined: string, hash: string) => ["#!/bin/sh", open, joined, "EOF", hash, "EOF", "true", ""].join("\n");
    // the shell reads `a EOF`, then the # line, then the end: the # line is in the file written
    expect(sh(file("cat <<EOF", "a \\", "#includedir x"), file("cat <<EOF", "a \\", "#includedir y"))).toBe(false);
    expect(sh(file("cat <<-EOF", "a \\", "#includedir x"), file("cat <<-EOF", "a \\", "#includedir y"))).toBe(false);
    // a quoted word takes the backslash as it is, and two backslashes are one backslash, not a continuation: the first EOF ends it
    for (const [open, joined] of [["cat <<'EOF'", "a \\"], ["cat <<\\EOF", "a \\"], ["cat <<EOF", "a \\\\"]] as const) expect(sh(file(open, joined, "# x"), file(open, joined, "# y"))).toBe(true);
  });

  test("commentOnlyChange: a # line or a blank line between lines joined by a trailing backslash cuts the command", () => {
    expect(sh(...put(5, "# note"))).toBe(false);
    expect(sh(...put(6, "# note"))).toBe(false);
    expect(sh(...put(6, ""))).toBe(false);
    expect(sh(...put(4, "# before the command"))).toBe(true);
    expect(sh(...put(7, "# after its last line"))).toBe(true);
    expect(commentOnlyChange("aws/host/x.service", "[Service]\nExecStart=/bin/a \\\n  b\n", "[Service]\nExecStart=/bin/a \\\n# c\n  b\n")).toBe(false);
  });

  test("commentOnlyChange: inside a quoted string or a YAML block scalar, on the first line, or in a file the scanner cannot follow, nothing is a comment", () => {
    const quoted = (...mid: string[]) => ["#!/bin/sh", "python3 -c \"", ...mid, "print(1)", "\"", "jq '", ...mid, ".a'", ""].join("\n");
    expect(sh(quoted(), quoted("# in the string"))).toBe(false);
    expect(sh("#!/bin/sh\nx=\"$(echo \"a\"\n)\"\n", "#!/bin/sh\nx=\"$(echo \"a\"\n# c\n)\"\n")).toBe(false);
    // the interpreter line: a comment put above it, or the line itself reworded
    expect(sh("#!/bin/sh\ntrue\n", "# first\n#!/bin/sh\ntrue\n")).toBe(false);
    expect(sh("#!/bin/sh\ntrue\n", "#!/usr/bin/env python3\ntrue\n")).toBe(false);
    // a code line, a trailing comment, a comment turned into code
    expect(sh("#!/bin/sh\ntrue\n", "#!/bin/sh\ntrue\nrm -rf /var/x\n")).toBe(false);
    expect(sh("#!/bin/sh\ntrue # a\n", "#!/bin/sh\ntrue # b\n")).toBe(false);
    expect(sh("#!/bin/sh\n# rm -rf /var/x\n", "#!/bin/sh\nrm -rf /var/x\n")).toBe(false);
    // a no-break space is no blank to the shell: the line is a command
    expect(sh("#!/bin/sh\ntrue\n", "#!/bin/sh\n # x\ntrue\n")).toBe(false);
    // not followed with certainty: backticks, an open string at the end, a here-document inside a string, CRLF
    for (const odd of ["x=`date`", "echo \"open", "x=\"$(cat <<EOF\na\nEOF\n)\"", "true\r", "y=$((1 +\n2))", "echo a;# b"]) {
      expect(sh(`#!/bin/sh\n${odd}\ntrue\n`, `#!/bin/sh\n${odd}\n# c\ntrue\n`)).toBe(false);
    }
    // YAML: a block scalar's lines, and a scalar continued over lines
    const yml = (...mid: string[]) => ["write_files:", "  - content: |", "      Defaults x", ...mid, "      root ALL", "    path: /etc/sudoers.d/x", ""].join("\n");
    expect(commentOnlyChange("aws/host/x.yml", yml(), yml("      #includedir /home/host/x"))).toBe(false);
    expect(commentOnlyChange("aws/host/x.yml", yml(), yml("#includedir /home/host/x"))).toBe(false);
    expect(commentOnlyChange("aws/host/x.yml", yml(), yml() + "# after\n")).toBe(true);
    expect(commentOnlyChange("aws/host/x.yml", "a: one\n  two\n", "a: one\n# c\n  two\n")).toBe(false);
    // no file on a side, no difference, or a kind of file where # is no comment
    expect(sh(undefined as unknown as string, "#!/bin/sh\n")).toBe(false);
    expect(commentOnlyChange("aws/host/x.sh", "#!/bin/sh\n", undefined)).toBe(false);
    expect(sh("#!/bin/sh\n", "#!/bin/sh\n")).toBe(false);
    expect(commentOnlyChange("aws/host/x.json", "{}\n", "{}\n# c\n")).toBe(false);
  });

  test("plainDiffHeader: a mode change, a rename, a new or removed file, a symlink or no section of the file is not a plain content change", () => {
    const git = (...head: string[]) => ["diff --git a/aws/host/x.sh b/aws/host/x.sh", ...head, "@@ -1 +1 @@", "-# a", "+# b", ""].join("\n");
    const names = ["--- a/aws/host/x.sh", "+++ b/aws/host/x.sh"];
    expect(plainDiffHeader(git("index 1111111..2222222 100644", ...names), "aws/host/x.sh")).toBe(true);
    expect(plainDiffHeader(`diff --git a/a.ts b/a.ts\nindex 1..2 100644\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n${git("index 1111111..2222222 100755", ...names)}`, "aws/host/x.sh")).toBe(true);
    expect(plainDiffHeader(git("old mode 100644", "new mode 100755", "index 1111111..2222222", ...names), "aws/host/x.sh")).toBe(false);
    expect(plainDiffHeader(git("index 1111111..2222222 120000", ...names), "aws/host/x.sh")).toBe(false);
    expect(plainDiffHeader(git("new file mode 100644", "index 0000000..2222222", "--- /dev/null", names[1]!), "aws/host/x.sh")).toBe(false);
    expect(plainDiffHeader("diff --git a/aws/host/w.sh b/aws/host/x.sh\nsimilarity index 90%\nrename from aws/host/w.sh\nrename to aws/host/x.sh\nindex 1..2 100644\n--- a/aws/host/w.sh\n+++ b/aws/host/x.sh\n@@ -1 +1 @@\n-# a\n+# b\n", "aws/host/x.sh")).toBe(false);
    expect(plainDiffHeader(git("index 1111111..2222222 100644", ...names), "aws/host/y.sh")).toBe(false);
    expect(plainDiffHeader("", "aws/host/x.sh")).toBe(false);
  });

  test("a file is judged by its path before a rename too: product code moved into a test or fixture path is still asked", () => {
    const of = (x: Partial<PrFacts["files"][number]> & { path: string }) => judge(base({ files: [{ additions: 1, deletions: 0, ...x }] }), off);
    const moved = of({ path: "aws/fixtures/auth.ts", status: "renamed", previous: "aws/auth.ts" });
    expect(moved).toMatchObject({ ask: ["security:words"], recheck: [] });
    expect(moved.reasons).toEqual(["[聞く] セキュリティ（security:words）: aws/fixtures/auth.ts（改名前: aws/auth.ts）"]);
    expect(of({ path: "packages/core/src/approval.test.ts", status: "renamed", previous: "packages/core/src/approval.ts" })).toMatchObject({ ask: ["security:words"], recheck: [] });
    expect(of({ path: "aws/host/fixtures/sb-env.sh", status: "copied", previous: "aws/host/sb-env.sh" })).toMatchObject({ ask: ["security:host"], recheck: [] });
    // moved out of a guarded path to one no word meets: the old path is named
    const away = of({ path: "packages/core/src/login.test.ts", status: "renamed", previous: "packages/core/src/auth.ts" });
    expect(away.reasons).toEqual(["[聞く] セキュリティ（security:words）: packages/core/src/login.test.ts（改名前: packages/core/src/auth.ts）"]);
    expect(of({ path: "docs/design/auth.md", status: "renamed", previous: "packages/core/src/auth.ts" })).toMatchObject({ ask: ["security:words"], recheck: [] });
    // a test renamed to a test is still a test, on either path
    expect(of({ path: "packages/core/src/login.test.ts", status: "renamed", previous: "packages/core/src/auth.test.ts" })).toMatchObject({ ask: [], recheck: ["security:tests"] });
    expect(of({ path: "packages/core/src/auth.test.ts", status: "added" })).toMatchObject({ ask: [], recheck: ["security:tests"] });
    expect(fileSecurityKinds({ path: "a/fixtures/token.json", additions: 0, deletions: 1, status: "removed" })).toEqual(["security:tests"]);
  });

  test("how the file changed is not known (no status, a type change, a rename with no old path): a test, a fixture or a document is asked", () => {
    const of = (x: Partial<PrFacts["files"][number]> & { path: string }) => judge(base({ files: [{ additions: 1, deletions: 0, ...x }] }), off);
    expect(of({ path: "packages/core/src/auth.test.ts" })).toMatchObject({ ask: ["security:words"], recheck: [] });
    expect(of({ path: "packages/core/src/auth.test.ts", status: "changed" })).toMatchObject({ ask: ["security:words"], recheck: [] });
    expect(of({ path: "aws/fixtures/auth.ts", status: "renamed" })).toMatchObject({ ask: ["security:words"], recheck: [] });
    expect(of({ path: "aws/host/README.md" })).toMatchObject({ ask: ["security:host"], recheck: [] });
    // comment-only is a modified file's alone
    expect(of({ path: "aws/host/offload.sh", commentOnly: true })).toMatchObject({ ask: ["security:host"], recheck: [] });
    expect(of({ path: "aws/host/offload.sh", commentOnly: true, status: "added" })).toMatchObject({ ask: ["security:host"], recheck: [] });
    expect(of({ path: "aws/host/offload.sh", commentOnly: true, status: "renamed", previous: "aws/host/off.sh" })).toMatchObject({ ask: ["security:host"], recheck: [] });
    // a path no group meets stays no reason
    expect(of({ path: "packages/core/src/tasks.test.ts" })).toMatchObject({ verdict: "merge", impact: "small" });
  });

  test("a rescue test a path word meets is security:tests and rescue; a security file there is the security kind alone", () => {
    const j = judge(base({ files: [{ path: "rescue/src/auth.test.ts", additions: 1, deletions: 0, status: "modified" }] }), off);
    expect(j).toMatchObject({ ask: [], recheck: ["security:tests", "rescue"] });
    expect(judge(base({ files: [{ path: "rescue/src/auth.ts", additions: 1, deletions: 0, status: "modified" }] }), off)).toMatchObject({ ask: ["security:words"], recheck: [] });
  });

  test("a path in two groups is in both", () => {
    expect(one(".github/workflows/secret-scan.yml")).toMatchObject({
      verdict: "stop",
      reasons: ["[聞く] セキュリティ（security:words）: .github/workflows/secret-scan.yml", "[聞く] セキュリティ（security:github）: .github/workflows/secret-scan.yml"],
      ask: ["security:words", "security:github"],
    });
  });

  test("a document is security:docs alone, before the other groups; an instruction is not a document", () => {
    // a document under a group's paths is docs only, and the host note goes with security:host only
    expect(one("aws/host/README.md")).toMatchObject({ reasons: ["[再チェック security:docs] セキュリティ（security:docs）: aws/host/README.md → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"], ask: [], recheck: ["security:docs"] });
    expect(groups(one("docs/design/session-sandbox.md"))).toEqual(["security:docs"]);
    // skills, CLAUDE.md, AGENTS.md and the .github templates decide what a Task gets: their group, not docs
    expect(groups(one(".github/PULL_REQUEST_TEMPLATE.md"))).toEqual(["security:github"]);
    expect(groups(one(".github/workflows/README.md"))).toEqual(["security:github"]);
    // and an instruction file is asked as instructions too, whatever group its path is in
    // and an instruction file asks nothing of its own: only the group its path is in
    expect(groups(one(".claude/skills/auth/SKILL.md"))).toEqual(["security:words"]);
    for (const dir of ["skills", "skill-samples"]) expect(groups(one(`ops-kit/${dir}/secret-x/SKILL.md`))).toEqual(["security:words"]);
    expect(groups(one("aws/host/CLAUDE.md"))).toEqual(["security:host"]);
    expect(groups(one("auth/AGENTS.md"))).toEqual(["security:words"]);
  });

  test("--allow-large with the grant lifts every group left, and stops without it", () => {
    const files = [{ path: "docs/design/secret-guard.md", additions: 1, deletions: 0, status: "modified" as const }, { path: "scripts/merge-gate.ts", additions: 1, deletions: 0 }];
    const allow = { allowLarge: true };
    expect(judge(base({ files, head: HEAD }), allow).verdict).toBe("stop");
    expect(judge(yes("security:docs,security:gates", { files }), allow)).toMatchObject({ verdict: "merge", ask: ["security:gates"], recheck: ["security:docs"] });
  });
});

describe("approved security sub-kind rechecks", () => {
  const files = (...paths: string[]) => paths.map((path) => ({ path, additions: 1, deletions: 0, status: "modified" as const }));
  const marked = (paths: string[], rechecks: RecheckKind[]) => judge(base({ files: files(...paths), rechecks }), off);

  test.each([
    ["docs/design/secret-guard.md", "security:docs"],
  ] as const)("%s alone: [再チェック %s] stops, its mark of the head lifts it", (path, kind) => {
    expect(marked([path], [])).toEqual({ verdict: "stop", impact: "large", reasons: [`[再チェック ${kind}] セキュリティ（${kind}）: ${path}${RECHECK_WAY}`], ask: [], recheck: [kind], required: [kind] });
    expect(marked([path], [kind])).toEqual({ verdict: "merge", impact: "large", reasons: [], ask: [], recheck: [], required: [kind] });
    // another kind's mark does not lift it
    expect(marked([path], ["responsibility"]).verdict).toBe("stop");
  });

  test("a group not moved is still asked, and a mark of the same shape is not read", () => {
    expect(marked(["src/auth.ts"], [])).toMatchObject({ verdict: "stop", reasons: ["[聞く] セキュリティ（security:words）: src/auth.ts"], ask: ["security:words"] });
  });

  test("a PR touching a moved group and an asked one: the marks lift the moved group, the other is still asked", () => {
    expect(marked(["bun.lock", "docs/design/secret-guard.md", "scripts/merge-gate.ts"], ["security:docs"])).toEqual({
      verdict: "stop",
      impact: "large",
      reasons: ["[聞く] セキュリティ（security:gates）: scripts/merge-gate.ts"],
      ask: ["security:gates"],
      askPaths: { "security:gates": ["scripts/merge-gate.ts"] },
      recheck: [],
      required: ["security:docs"],
      attack: ["bun.lock", "scripts/merge-gate.ts"],
    });
  });
});

describe("gate-support", () => {
  // the files that support the gates without deciding a merge: read by a recheck, not asked
  const SUPPORT = ["scripts/local-ci-notes.ts", "scripts/local-ci-records.ts", "scripts/local-ci-offload.ts", "scripts/forge-resync-report.ts"];
  const files = (...paths: string[]) => paths.map((path) => ({ path, additions: 1, deletions: 0, status: "modified" as const }));
  const marked = (paths: string[], rechecks: RecheckKind[]) => judge(base({ files: files(...paths), rechecks }), off);

  test("a PR of the support files only is not asked: it needs the security:gate-support recheck", () => {
    expect(marked(SUPPORT, [])).toEqual({
      verdict: "stop",
      impact: "large",
      reasons: [`[再チェック security:gate-support] セキュリティ（security:gate-support）: ${SUPPORT.join(", ")}${RECHECK_WAY}`],
      ask: [],
      recheck: ["security:gate-support"],
      required: ["security:gate-support"],
      attack: SUPPORT,
    });
    // the support files feed the gates (the build's exit marks), so they keep the attacking review the gates have
    expect(marked(SUPPORT, ["security:gate-support"]).reasons).toEqual([]);
    expect(judge(base({ files: files(...SUPPORT), rechecks: ["security:gate-support"], attacked: undefined }), off).verdict).toBe("stop");
  });

  test("a PR of a support file and a gate file is still asked as security:gates, and the support recheck's mark does not lift it", () => {
    const j = marked(["scripts/local-ci-notes.ts", "scripts/local-ci.ts"], ["security:gate-support"]);
    expect(j).toMatchObject({ verdict: "stop", ask: ["security:gates"], recheck: [], required: ["security:gate-support"] });
    expect(j.reasons).toEqual(["[聞く] セキュリティ（security:gates）: scripts/local-ci.ts"]);
  });

  test("the security:gate-support mark of the head merges a PR of the support files, and another kind's mark does not", () => {
    expect(marked(SUPPORT, ["security:gate-support"])).toEqual({ verdict: "merge", impact: "large", reasons: [], ask: [], recheck: [], required: ["security:gate-support"], attack: SUPPORT });
    expect(marked(SUPPORT, ["security:docs"]).verdict).toBe("stop");
  });

  test("a gate file renamed to a support file is still asked as security:gates: moving judging lines out is asked", () => {
    const moved = [{ path: "scripts/local-ci-notes.ts", previous: "scripts/local-ci.ts", additions: 0, deletions: 0, status: "renamed" as const }];
    const j = judge(base({ files: moved, rechecks: ["security:gate-support"] }), off);
    expect(j).toMatchObject({ verdict: "stop", ask: ["security:gates"] });
    expect(j.reasons).toEqual(["[聞く] セキュリティ（security:gates）: scripts/local-ci-notes.ts（改名前: scripts/local-ci.ts）"]);
  });
});

describe("instructions", () => {
  const file = (path: string, over: Partial<PrFacts["files"][number]> = {}) => ({ path, additions: 1, deletions: 0, ...over });

  test.each(["CLAUDE.md", "packages/core/CLAUDE.md", "AGENTS.md", ".claude/skills/a/SKILL.md", "ops-kit/skills/a/SKILL.md", "ops-kit/skill-samples/a/SKILL.md"])(
    "instructions: one line in %s asks nothing: large, merges with the review in place",
    (path) => {
      expect(judge(base({ files: [file(path)] }), off)).toEqual({ verdict: "merge", impact: "large", reasons: [], ask: [], recheck: [] });
      // the main review is still asked for: a direct PR does not skip it
      expect(judge(base({ files: [file(path)], direct: true }), off).reviewSkipped).toBeUndefined();
      expect(judge(base({ files: [file(path)], reviewed: undefined }), off).reasons).toEqual([expect.stringContaining("主レビューの仕事の記録が無い")]);
    },
  );

  test("instructions mixed with other files are not split: no [分ける] stop, whatever the other files are", () => {
    for (const other of ["scripts/x.ts", "docs/design/x.md", "README.md", "ops-kit/src/x.test.ts"]) {
      expect(judge(base({ files: [file(".claude/skills/x/SKILL.md"), file(other)] }), off)).toMatchObject({ verdict: "merge", reasons: [], ask: [] });
    }
    // a rename out of an instruction path, a rename into one and a copy out of one are no reason either
    for (const f of [
      file("docs/x.md", { status: "renamed", previous: "CLAUDE.md" }),
      file("CLAUDE.md", { status: "renamed", previous: "src/notes.ts" }),
      file("docs/rules-copy.md", { additions: 3, status: "copied", previous: "CLAUDE.md" }),
    ]) expect(judge(base({ files: [f, file("scripts/y.ts")] }), off)).toMatchObject({ verdict: "merge", reasons: [], ask: [] });
  });

  test("rescue/CLAUDE.md asks nothing of the person: the rescue recheck is the supervisor's, the instruction file is read by the reviews", () => {
    expect(judge(base({ files: [file("rescue/CLAUDE.md")], attacked: true }), off)).toMatchObject({ verdict: "stop", ask: [], recheck: ["rescue"] });
    expect(judge(base({ files: [file("rescue/CLAUDE.md"), file("rescue/src/x.ts")], attacked: true, rechecks: ["rescue"] }), off)).toMatchObject({ verdict: "merge", reasons: [] });
    // the attacking review of rescue/** is asked for as before
    expect(judge(base({ files: [file("rescue/CLAUDE.md"), file("rescue/src/x.ts")], attacked: undefined, rechecks: ["rescue"] }), off).reasons).toEqual([expect.stringContaining("攻める側のレビューの仕事の記録が無い")]);
  });
});

describe("responsibility", () => {
  test("one line in ops.config.json stops as 責務", () => {
    const j = judge(base({ files: [{ path: "ops.config.json", additions: 1, deletions: 0 }] }), off);
    expect(j).toMatchObject({ verdict: "stop", impact: "large" });
    expect(j.reasons).toEqual(["[再チェック responsibility] 責務: ops.config.json → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"]);
  });

  test("ops.config.json alone (where the CI steps live) is a responsibility recheck, not security:github", () => {
    const j = judge(base({ files: [{ path: "ops.config.json", additions: 3, deletions: 1 }] }), off);
    expect(j.ask).toEqual([]);
    expect(j.ask).not.toContain("security:github");
    expect(j.recheck).toEqual(["responsibility"]);
    expect(j.reasons).toEqual(["[再チェック responsibility] 責務: ops.config.json → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"]);
  });

  test("docs/design alone is not a responsibility file (the scope is the main review's)", () => {
    const design = { path: "docs/design/x.md", additions: 1, deletions: 0 };
    expect(judge(base({ files: [design] }), off)).toEqual({ verdict: "merge", impact: "small", reasons: [], ask: [], recheck: [] });
    const j = judge(base({ files: [design, { path: "ops.config.json", additions: 1, deletions: 0 }] }), off);
    expect(j.recheck).toEqual(["responsibility"]);
    expect(j.reasons).toEqual(["[再チェック responsibility] 責務: ops.config.json → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"]);
  });

  test("docs outside docs/design do not stop", () => {
    expect(judge(base({ files: [{ path: "docs/guide/setup.md", additions: 1, deletions: 0 }] }), off).verdict).toBe("merge");
  });

  test("README.md's Design rules: in the reason when touched, nothing when not", () => {
    const files = [{ path: "README.md", additions: 1, deletions: 0 }];
    expect(judge(base({ files, designRulesTouched: true }), off).reasons).toEqual(["[再チェック design-rules] 責務: README.md の ## Design rules → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"]);
    expect(judge(base({ files }), off)).toEqual({ verdict: "merge", impact: "small", reasons: [], ask: [], recheck: [] });
  });

  // lines: 1 # T / 2 intro / 3 (blank) / 4 ## Design rules / 5 - rule one / 6 - rule two / 7 (blank) / 8 ## License / 9 Apache
  const readme = "# T\nintro\n\n## Design rules\n- rule one\n- rule two\n\n## License\nApache\n";

  test("designRulesTouched: a line outside the section does not count", () => {
    expect(designRulesTouched(readme, "@@ -1,3 +1,3 @@\n # T\n-intro\n+intro, changed\n \n")).toBe(false);
    expect(designRulesTouched(readme, "@@ -8,2 +8,3 @@\n ## License\n Apache\n+more\n")).toBe(false);
    // added just before the heading: still outside
    expect(designRulesTouched(readme, "@@ -2,2 +2,3 @@\n intro\n \n+new\n")).toBe(false);
  });

  test("designRulesTouched: a changed, deleted or added line inside counts", () => {
    expect(designRulesTouched(readme, "@@ -4,3 +4,3 @@\n ## Design rules\n-- rule one\n+- rule 1\n - rule two\n")).toBe(true);
    expect(designRulesTouched(readme, "@@ -5,2 +5,1 @@\n - rule one\n-- rule two\n")).toBe(true);
    // appended at the end of the section, right before ## License
    expect(designRulesTouched(readme, "@@ -6,3 +6,4 @@\n - rule two\n \n+- rule three\n ## License\n")).toBe(true);
    // a hunk with no context: -6,0 adds after old line 6
    expect(designRulesTouched(readme, "@@ -6,0 +7 @@\n+- rule three\n")).toBe(true);
    // the heading itself
    expect(designRulesTouched(readme, "@@ -4 +4 @@\n-## Design rules\n+## Rules\n")).toBe(true);
  });

  test("designRulesTouched: a README without the heading is not looked at", () => {
    expect(designRulesTouched("# T\nall about it\n", "@@ -2 +2 @@\n-all about it\n+changed\n")).toBe(false);
  });

  test("designRulesTouched: the section runs to the end when no heading follows", () => {
    expect(designRulesTouched("# T\n## Design rules\n- a\n", "@@ -3 +3,2 @@\n - a\n+- b\n")).toBe(true);
  });
});

describe("recheck", () => {
  const one = (path: string, additions = 1) => [{ path, additions, deletions: 0 }];
  const marked = (files: PrFacts["files"], rechecks: RecheckKind[], over: Partial<PrFacts> = {}) => judge(base({ files, rechecks, ...over }), off);
  // a document in a security group: security:docs alone, decided only when how the file changed is known (status)
  const doc = [{ path: "docs/design/secret-guard.md", additions: 1, deletions: 0, status: "modified" as const }];

  test.each([
    ["security only", one("src/auth.ts"), ["[聞く] セキュリティ（security:words）: src/auth.ts"], ["security:words"], []],
    ["Design rules only", one("README.md"), ["[再チェック design-rules] 責務: README.md の ## Design rules → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"], [], ["design-rules"]],
    ["responsibility only", one("ops.config.json"), ["[再チェック responsibility] 責務: ops.config.json → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"], [], ["responsibility"]],
  ] as const)("%s: the reason's head, ask and recheck", (_, files, reasons, ask, recheck) => {
    const j = judge(base({ files: [...files], designRulesTouched: files[0]!.path === "README.md" || undefined }), off);
    expect(j).toEqual({ verdict: "stop", impact: "large", reasons: [...reasons], ask: [...ask], recheck: [...recheck], ...(recheck.length ? { required: [...recheck] } : {}), ...(files[0]!.path === "src/auth.ts" ? { attack: [files[0]!.path], askPaths: { "security:words": ["src/auth.ts"] } } : {}) });
  });

  test("an asked security group stays asked: a mark does not lift it, --allow-large does", () => {
    const files = [...one("src/auth.ts"), ...doc];
    const ask = ["security:words"];
    expect(judge(base({ files }), off)).toMatchObject({ ask, recheck: ["security:docs"] });
    expect(judge(base({ files, rechecks: ["responsibility", "security:docs"] }), off)).toMatchObject({ verdict: "stop", reasons: ["[聞く] セキュリティ（security:words）: src/auth.ts"], ask, recheck: [] });
    expect(judge(yes("security:words,security:docs", { files }), { allowLarge: true })).toMatchObject({ verdict: "merge", reasons: [], ask });
    // the grant of another head does not lift it: the record says which head it is of (the reader asks the app with the PR's)
    expect(judge(base({ files, head: HEAD }), { allowLarge: true })).toMatchObject({ verdict: "stop" });
  });

  test("rescue code asks nothing of the person: the supervisor's ruling lifts it, and the main and the attacking review are needed too", () => {
    const files = one("rescue/src/x.ts");
    expect(judge(base({ files, rechecks: ["rescue"] }), off)).toEqual({ verdict: "merge", impact: "large", reasons: [], ask: [], recheck: [], required: ["rescue"], attack: ["rescue/src/x.ts"] });
    expect(judge(base({ files, rechecks: ["rescue"], attacked: undefined }), off).reasons).toEqual([expect.stringContaining("攻める側のレビューの仕事の記録が無い")]);
    // an instruction file inside rescue is no ask; a security one there says セキュリティ
    expect(marked(one("rescue/CLAUDE.md"), ["rescue"])).toMatchObject({ verdict: "merge", reasons: [], recheck: [] });
    expect(marked(one("rescue/src/auth.ts"), []).reasons).toEqual(["[聞く] セキュリティ（security:words）: rescue/src/auth.ts"]);
  });

  test("design-rules is a recheck kind: its mark lifts it, another kind's or none does not", () => {
    const files = one("README.md");
    const over = { designRulesTouched: true };
    expect(judge(base({ files, ...over }), off)).toMatchObject({ verdict: "stop", impact: "large", ask: [], recheck: ["design-rules"], reasons: ["[再チェック design-rules] 責務: README.md の ## Design rules → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"] });
    expect(marked(files, ["design-rules"], over)).toEqual({ verdict: "merge", impact: "large", reasons: [], ask: [], recheck: [], required: ["design-rules"] });
    expect(marked(files, ["responsibility"], over).reasons).toEqual(["[再チェック design-rules] 責務: README.md の ## Design rules → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"]);
  });

  test("the kinds come once each, in the order of RECHECK_KINDS", () => {
    const files = [
      { path: "docs/design/secret-guard.md", additions: 1, deletions: 0, status: "modified" as const },
      { path: "ops.config.json", additions: 1, deletions: 0 },
      { path: "packages/core/src/db.ts", additions: 1, deletions: 0 },
      { path: "apps/web/src/App.tsx", additions: 301, deletions: 0 },
    ];
    expect(judge(base({ files }), off).recheck).toEqual(["security:docs", "responsibility"]);
  });

  test("a recheck-only PR with a mark per kind merges; impact stays large", () => {
    expect(marked(one("ops.config.json"), ["responsibility"])).toEqual({ verdict: "merge", impact: "large", reasons: [], ask: [], recheck: [], required: ["responsibility"] });
    const files = [...one("apps/web/src/App.tsx", 301), ...one("ops.config.json"), ...doc];
    expect(marked(files, ["security:docs", "responsibility"])).toMatchObject({ verdict: "merge", reasons: [], ask: [], recheck: [] });
  });

  test("a kind without its mark still stops, and only that kind is left", () => {
    const files = [...one("apps/web/src/App.tsx", 301), ...one("ops.config.json"), ...doc];
    expect(marked(files, ["responsibility"])).toEqual({
      verdict: "stop",
      impact: "large",
      reasons: [`[再チェック security:docs] セキュリティ（security:docs）: docs/design/secret-guard.md${RECHECK_WAY}`],
      ask: [],
      recheck: ["security:docs"],
      required: ["security:docs", "responsibility"],
    });
  });

  test("a mark does not lift an ask reason", () => {
    const files = [...one("src/auth.ts"), ...one("ops.config.json")];
    expect(marked(files, ["security:docs", "responsibility"])).toMatchObject({ verdict: "stop", reasons: ["[聞く] セキュリティ（security:words）: src/auth.ts"], recheck: [] });
  });

  test.each([
    ["a failing CI", { checks: [{ name: "test", conclusion: "FAILURE" }] }, "CI のチェック test が FAILURE"],
    ["no recorded main review", { reviewed: undefined }, "この head（か、この PR のコミットが同じ差分で入った head）で合格した主レビューの仕事の記録が無い（アプリで回したレビュー。コメントでは満たされない）"],
    ["not CLEAN", { mergeState: "BLOCKED" }, "mergeStateStatus が CLEAN でない: BLOCKED"],
  ] as const)("a mark does not lift %s", (_, over, reason) => {
    expect(marked(one("ops.config.json"), ["responsibility"], over as Partial<PrFacts>)).toMatchObject({ verdict: "stop", reasons: [reason] });
  });
});

describe("task scope", () => {
  const file = (path: string) => ({ path, additions: 1, deletions: 0 });
  const task = (named: string[], siblings: { number: number; paths: string[] }[] = []) => ({ numbers: [2346], named, siblings });

  test("outside the task: does not stop, lists every outside path in the PR's order in notes; a directory covers what is under it", () => {
    const files = ["z.ts", "ops-kit/src/x.ts", "scripts/a.ts", "b.ts", "scripts/c.test.ts"].map(file);
    const j = judge(base({ files, task: task(["ops-kit/", "scripts/a.ts"]) }), off);
    expect(j.verdict).toBe("merge");
    expect(j.impact).toBe("small");
    expect(j.reasons).toEqual([]);
    expect(j.notes).toEqual(["Task #2346 の名指しの外: z.ts, b.ts, scripts/c.test.ts"]);
  });

  test("outside the task: nothing outside adds no note; two Tasks are both named", () => {
    expect(judge(base({ files: [file("a.ts")], task: task(["a.ts"]) }), off)).toEqual({ verdict: "merge", impact: "small", reasons: [], ask: [], recheck: [] });
    expect(judge(base({ files: [file("b.ts")], task: { numbers: [1, 2], named: ["a.ts"], siblings: [] } }), off).notes)
      .toEqual(["Task #1, #2 の名指しの外: b.ts"]);
  });

  test("named by a sibling: the Tasks that name it follow the path, the smaller number first", () => {
    const j = judge(base({
      files: ["packages/core/src/policies.ts", "b.ts"].map(file),
      task: task(["a.ts"], [{ number: 2352, paths: ["packages/"] }, { number: 2351, paths: ["packages/core/src/policies.ts"] }, { number: 2353, paths: ["c.ts"] }]),
    }), off);
    expect(j.notes).toEqual(["Task #2346 の名指しの外: packages/core/src/policies.ts（Task #2351、Task #2352 が名指し）, b.ts"]);
  });

  test("scopeMaterial: a PR with a file outside lists its path and the Task that names it; nothing outside, no Task, or no path read is empty", () => {
    const f = base({
      files: ["a.ts", "packages/core/src/policies.ts", "a.test.ts"].map(file),
      task: task(["a.ts"], [{ number: 2351, paths: ["packages/core/src/policies.ts"] }]),
    });
    const m = scopeMaterial(f);
    expect(m).toContain("# Task の名指しの外のファイル");
    expect(m).toContain("Task #2346");
    expect(m).toContain("- packages/core/src/policies.ts（Task #2351 が名指し）");
    expect(m).toContain("付いてくるファイル（名指しは要らない）: a.test.ts");
    expect(m).not.toContain("- a.ts");
    expect(scopeMaterial(base({ files: [file("a.ts"), file("a.test.ts")], task: task(["a.ts"]) }))).toBe("");
    expect(scopeMaterial(base({ files: [file("b.ts")] }))).toBe("");
    expect(scopeMaterial(base({ files: [file("b.ts")], task: task([]) }))).toBe("");
  });

  test("a file outside the Task's names that is security-relevant by its path still asks: the scope check lifts nothing else", () => {
    const f = base({ files: [file("scripts/merge-gate.ts")], task: task(["a.ts"]) });
    const j = judge(f, off);
    expect(j.verdict).toBe("stop");
    expect(j.ask.length).toBeGreaterThan(0);
    expect(j.reasons.some((r) => r.startsWith("[聞く]"))).toBe(true);
    expect(j.notes).toEqual(["Task #2346 の名指しの外: scripts/merge-gate.ts"]);
  });

  test("allow-large with a yes lifts the large reason, and the file outside is only a note", () => {
    const files = [file("rescue/x.ts")];
    const lifted = judge(yes("rescue", { files, task: task(["a.ts"]) }), { allowLarge: true });
    expect(lifted).toMatchObject({ verdict: "merge", impact: "large", reasons: [], notes: ["Task #2346 の名指しの外: rescue/x.ts"] });
  });

  test("no task: a PR without one judges as before; a Task with no path does not stop and says so in notes", () => {
    expect(judge(base(), off)).toEqual({ verdict: "merge", impact: "small", reasons: [], ask: [], recheck: [] });
    expect(judge(base({ task: task([]) }), off)).toEqual({ verdict: "merge", impact: "small", reasons: [], ask: [], recheck: [], notes: ["Task #2346 の本文からパスが読めない（範囲の検査をしていない）"] });
  });
});

describe("viewpoints", () => {
  const file = (path: string, additions = 1) => ({ path, additions, deletions: 0, status: "modified" as const });

  test("viewpoints: the kinds of the PR's [再チェック] reasons, each under its heading; none is empty; a kind already rechecked is still a viewpoint", () => {
    // a change over the line limit is no viewpoint: size stops nothing, so no reader is told to read for it
    expect(viewpointsMaterial(base({ files: [file("scripts/a.ts", 400)] }))).toBe("");
    // nothing large: no viewpoint
    expect(viewpointsMaterial(base({ files: [file("scripts/a.ts")] }))).toBe("");
    // a document that meets a security word, and the responsibility file: two sections, nothing else
    const two = viewpointsMaterial(base({ files: [file("docs/design/session-sandbox.md"), file("ops.config.json")] }));
    expect(two.match(/^## 観点: .*/gm)?.sort()).toEqual(["## 観点: responsibility", "## 観点: security:docs"]);
    expect(two).toContain(VIEWPOINTS.responsibility);
    expect(two).toContain(VIEWPOINTS["security:docs"]);
    // the main review reads it whether or not the recheck has passed already
    expect(viewpointsMaterial(base({ files: [file("docs/design/session-sandbox.md")], rechecks: ["security:docs"] }))).toBe(`## 観点: security:docs\n\n${VIEWPOINTS["security:docs"]}\n`);
  });

  test("viewpoints: a kind that stops nothing has no viewpoint (migration)", () => {
    expect(viewpointsMaterial(base({ files: [file("packages/core/src/db/migrations/0099_x.ts")] }))).toBe("");
  });
});

describe("task scope: companion files", () => {
  const file = (path: string, more: Partial<PrFacts["files"][number]> = {}) => ({ path, additions: 1, deletions: 0, ...more });
  const task = (named: string[]) => ({ numbers: [2346], named, siblings: [] });
  const named = task(["packages/core/src/x.ts"]);
  const STOP = "Task #2346 の名指しの外: ";
  const scope = (j: ReturnType<typeof judge>) => (j.notes ?? []).filter((x) => x.includes("の名指しの外:"));

  test("the test next to a named file and a design document pass without being named, and the notes list them", () => {
    const j = judge(base({ files: ["packages/core/src/x.ts", "packages/core/src/x.test.ts", "docs/design/y.md"].map((p) => file(p)), task: named }), off);
    expect(j).toMatchObject({ verdict: "merge", reasons: [], notes: ["付いてくるファイル: packages/core/src/x.test.ts, docs/design/y.md"] });
    expect(judge(base({ files: [file("apps/web/src/V.test.tsx")], task: task(["apps/web/src/V.tsx"]) }), off).reasons).toEqual([]);
  });

  test("code elsewhere, a test of a file not named, scripts, workflows and rescue are listed as outside, next to the companions' note", () => {
    const outside = ["packages/core/src/z.ts", "packages/core/src/z.test.ts", "scripts/w.ts", ".github/workflows/ci.yml", "rescue/x.ts", "docs/other.md", "scripts/perf-budget.json", "ops.config.json"];
    const j = judge(base({ files: ["packages/core/src/x.test.ts", ...outside].map((p) => file(p)), task: named }), off);
    expect(j.notes).toEqual([STOP + outside.join(", "), "付いてくるファイル: packages/core/src/x.test.ts"]);
  });

  test("ops.config.json passes only when it lists the PR's own files for the public copy and changes nothing else", () => {
    const run = (configScope: PrFacts["configScope"], files = [file("docs/design/y.md", { status: "added" }), file("ops.config.json", { status: "modified" })]) => scope(judge(base({ files, task: named, configScope }), off));
    expect(run({ added: ["docs/design/y.md"], removed: [], other: false })).toEqual([]);
    // another line of the file (the merge gate's own setting), a path the PR does not add, a path it does not remove
    expect(run({ added: ["docs/design/y.md"], removed: [], other: true })).toEqual([STOP + "ops.config.json"]);
    expect(run({ added: ["private/"], removed: [], other: false })).toEqual([STOP + "ops.config.json"]);
    expect(run({ added: [], removed: ["private/"], other: false })).toEqual([STOP + "ops.config.json"]);
    // the change was not read: it stops
    expect(run(undefined)).toEqual([STOP + "ops.config.json"]);
    // a file the PR only modifies is not one it adds
    expect(run({ added: ["docs/design/y.md"], removed: [], other: false }, [file("docs/design/y.md", { status: "modified" }), file("ops.config.json")])).toEqual([STOP + "ops.config.json"]);
    // a rename: the new path comes in, the old one goes out; a removed file's line goes out
    const moved = [file("docs/design/new.md", { status: "renamed", previous: "docs/design/old.md" }), file("docs/design/gone.md", { status: "removed" }), file("ops.config.json", { status: "modified" })];
    expect(run({ added: ["docs/design/new.md"], removed: ["docs/design/old.md", "docs/design/gone.md"], other: false }, moved)).toEqual([]);
  });

  test("configScopeOf reads the two lists' paths and tells any other change apart", () => {
    const cfg = (over: object = {}, sync: object = {}) => JSON.stringify({ mergeGate: "scripts/merge-gate.ts", publicSync: { target: "o/public", include: ["a.md"], exclude: ["private/"], ...sync }, ...over });
    expect(configScopeOf(cfg(), cfg({}, { include: ["a.md", "docs/design/y.md"] }))).toEqual({ added: ["docs/design/y.md"], removed: [], other: false });
    expect(configScopeOf(cfg(), cfg({}, { include: [], exclude: ["private/", "b.md"] }))).toEqual({ added: ["b.md"], removed: ["a.md"], other: false });
    expect(configScopeOf(cfg(), cfg({}, { exclude: [] }))).toEqual({ added: [], removed: ["private/"], other: false });
    expect(configScopeOf(cfg(), cfg({ mergeGate: "x.ts" })).other).toBe(true);
    expect(configScopeOf(cfg(), cfg({}, { target: "o/other" })).other).toBe(true);
    expect(configScopeOf(cfg(), cfg({ sharedFiles: ["a.ts"] })).other).toBe(true);
    // a version that is not there or does not parse cannot be told: other
    expect(configScopeOf("", cfg()).other).toBe(true);
    expect(configScopeOf(cfg(), "{").other).toBe(true);
  });

  test("a companion's large reason stays: ops.config.json still asks for its recheck", () => {
    const files = [file("packages/core/src/x.ts"), file("docs/design/y.md", { status: "added" }), file("ops.config.json", { status: "modified" })];
    const j = judge(base({ files, task: named, configScope: { added: ["docs/design/y.md"], removed: [], other: false } }), off);
    expect(j).toMatchObject({ verdict: "stop", impact: "large", recheck: ["responsibility"], notes: ["付いてくるファイル: docs/design/y.md, ops.config.json"] });
    expect(j.reasons).toEqual(["[再チェック responsibility] 責務: ops.config.json → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"]);
  });
});

describe("shared files: a pass counts only while the base has not moved on a shared file the PR touches", () => {
  /** main0 ← pr (touches server.ts and own.ts). After the pass on main0, main moves: `other` on another file, `server` on server.ts, `merged` = the PR's own commit landed (a rebase merge). */
  let dir = "";
  let url = "";
  let clone = "";
  const S: Record<string, string> = {};
  const SHARED = ["src/server.ts"];
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "merge-gate-shared."));
    url = join(dir, "gh.git");
    clone = join(dir, "clone");
    const a = join(dir, "author");
    execFileSync("git", ["init", "-q", "--bare", url]);
    execFileSync("git", ["init", "-q", "-b", "main", a]);
    execFileSync("git", ["init", "-q", clone]);
    for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) git(a, "config", k!, v!);
    mkdirSync(join(a, "src"));
    const commit = (file: string, text: string) => {
      writeFileSync(join(a, file), text);
      git(a, "add", file);
      git(a, "commit", "-q", "-m", `${file}: ${text}`);
      return git(a, "rev-parse", "HEAD");
    };
    const at = (sha: string) => git(a, "checkout", "-q", "--detach", sha);
    S.main0 = commit("src/server.ts", "a\nb\nc\nd\ne\n");
    S.pr = commit("src/server.ts", "a\nb\nc\nd\ne mine\n");
    S.quiet = (at(S.main0), commit("src/own.ts", "x\n"));
    S.other = (at(S.main0), commit("src/other.ts", "o\n"));
    S.server = commit("src/server.ts", "a theirs\nb\nc\nd\ne\n");
    at(S.other);
    git(a, "cherry-pick", S.pr);
    S.merged = git(a, "rev-parse", "HEAD");
    for (const [name, sha] of Object.entries(S)) git(a, "push", "-q", url, `${sha}:refs/heads/${name}`);
  });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  const verdict = async (head: string, baseTip: string, shared = SHARED) => {
    const local = await ciOf([ciJob("pass", head, S.main0!)], 1, async () => true, (passHead, passBase) => sharedMoved({ root: clone, url }, shared, passHead, passBase, baseTip));
    return { local, j: judge(base({ checks: local.pass ? [{ name: "local-ci", conclusion: "SUCCESS" }] : [], ...(local.note ? { localCiNote: local.note } : {}), ...(local.pass ? { localCi: true } : {}) }), off) };
  };

  test("the base moved on a shared file the PR touches: the pass does not count and the reason names the file", async () => {
    const { local, j } = await verdict(S.pr!, S.server!);
    expect(local.pass).toBe(false);
    expect(local.note).toContain("合流ファイルが base で進んだ: src/server.ts");
    expect(j.verdict).toBe("stop");
    expect(j.reasons.some((r) => r.includes("合流ファイル"))).toBe(true);
  });

  test("the base moved on other files only, the PR touches no shared file, or there is no list: the pass counts as before", async () => {
    expect((await verdict(S.pr!, S.other!)).j.verdict).toBe("merge");
    expect((await verdict(S.quiet!, S.server!)).j.verdict).toBe("merge");
    expect((await verdict(S.pr!, S.server!, [])).j.verdict).toBe("merge");
    expect((await verdict(S.pr!, S.main0!)).j.verdict).toBe("merge");
  });

  test("the PR's own commit landing on the base (the rebase after a merge below it) is not the base moving", async () => {
    expect(await sharedMoved({ root: clone, url }, SHARED, S.pr!, S.main0!, S.merged!)).toEqual([]);
  });
});

describe("merge-gate readPr", () => {
  const view = {
    files: [{ path: "a.ts", additions: 1, deletions: 2, changeType: "MODIFIED" }],
    commits: [
      { authoredDate: "2026-09-24T09:00:00Z", committedDate: "2026-09-24T13:00:00Z" },
      { authoredDate: "2026-09-24T10:00:00Z", committedDate: "2026-09-24T13:00:00Z" },
    ],
    headRefName: "work-a",
    headRefOid: "abc123",
    mergeStateStatus: "CLEAN",
    comments: [{ body: "[codex] review", createdAt: "2026-09-24T11:00:00Z", author: { login: "x" }, authorAssociation: "MEMBER" }],
  };
  const threads = (nodes: { isResolved: boolean }[], totalCount = nodes.length) =>
    ({ data: { repository: { pullRequest: { reviewThreads: { totalCount, nodes } } } } });
  const runs = {
    total_count: 3,
    workflow_runs: [
      { id: 2, name: "CI", status: "completed", conclusion: "success", created_at: "2026-09-24T12:00:00Z" }, // a later run of the same workflow
      { id: 1, name: "CI", status: "completed", conclusion: "failure", created_at: "2026-09-24T11:00:00Z" },
      { id: 3, name: "labels", status: "in_progress", conclusion: null, created_at: "2026-09-24T11:30:00Z" },
    ],
  };
  const calls: string[][] = [];
  const fake = (t: unknown) => async (args: string[]) => {
    calls.push(args);
    return JSON.stringify(args[0] === "pr" ? view : args[1]?.includes("/actions/runs") ? runs : t);
  };

  test("maps gh output to PrFacts; no comment is read", async () => {
    const f = await readPr(1, fake({}));
    expect(f).toEqual({
      files: [{ path: "a.ts", additions: 1, deletions: 2 }],
      checks: [{ name: "CI", conclusion: "SUCCESS" }, { name: "labels", conclusion: "" }],
      mergeState: "CLEAN",
      subject: "PR #1",
      head: "abc123",
      base: undefined,
      branch: "work-a",
    });
  });

  test("comments alone satisfy none of CI, the main review, the attack review and a recheck; the app's jobs of the head do", async () => {
    const HEAD = "0123456789abcdef0123456789abcdef01234567";
    const BASE = "fedcba9876543210fedcba9876543210fedcba98";
    // a PR that needs all four: the responsibility file (a ruling), an attacking review's path, no Actions run at all
    const v = { ...view, files: [{ path: "scripts/promote.ts", additions: 1, deletions: 0, changeType: "MODIFIED" }, { path: "ops.config.json", additions: 1, deletions: 0, changeType: "MODIFIED" }], headRefOid: HEAD, baseRefOid: BASE };
    const owner = (body: string) => ({ body, createdAt: "2026-09-24T11:30:00Z", author: { login: "x" }, authorAssociation: "OWNER" });
    const comments = [owner("[claude] review\n\n### Findings\n- none"), owner("[claude] attack\n\n### Findings\n- none"), owner(`[recheck] responsibility pass ${HEAD}`), owner(`[local-ci] pass ${HEAD} base=${BASE}\n\n結果`)];
    // ops.config.json is read for its file sizes limits: the same on both sides, so it raises none
    const run = (withComments: unknown[]) => async (args: string[]) => args.some((a) => a.includes("/contents/ops.config.json")) ? JSON.stringify({ fileSize: { sourceLimit: 1000, testLimit: 2000 } }) : JSON.stringify(args[0] === "pr" ? { ...v, comments: withComments } : args[1]?.includes("/actions/runs") ? { workflow_runs: [] } : {});
    const judged = async (jobs: MergeRecordJob[]) => judge(await readPr(1, run(comments), REPO, { root: process.cwd(), url: "unused" }, undefined, async () => jobs), off);
    const none = await judged([]);
    expect(none.verdict).toBe("stop");
    expect(none.reasons).toEqual([
      expect.stringContaining("[再チェック responsibility]"),
      "CI のチェックが 1 つも無い",
      expect.stringContaining("主レビューの仕事の記録が無い"),
      expect.stringContaining("攻める側のレビューの仕事の記録が無い"),
    ]);
    // the same PR with the app's jobs of the head (and only the jobs: the comments are gone)
    const jobs = [reviewJob(HEAD), reviewJob(HEAD, { as: "attack" }), arbiterJob(HEAD), ciJob("pass", HEAD, BASE)];
    const withJobs = judge(await readPr(1, run([]), REPO, { root: process.cwd(), url: "unused" }, undefined, async () => jobs), off);
    expect(withJobs).toMatchObject({ verdict: "merge", reasons: [], recheck: [] });
    // each of the four alone missing stops it again
    for (const [i, reason] of [[0, "主レビュー"], [1, "攻める側のレビュー"], [2, "再チェック responsibility"], [3, "CI のチェックが 1 つも無い"]] as const) {
      const j = judge(await readPr(1, run([]), REPO, { root: process.cwd(), url: "unused" }, undefined, async () => jobs.filter((_, k) => k !== i)), off);
      expect([reason, j.verdict, j.reasons.filter((r) => r.includes(reason)).length]).toEqual([reason, "stop", 1]);
    }
  });

  test("readPr reads the open findings of the last main and attacking rounds from the jobs", async () => {
    const HEAD = "0123456789abcdef0123456789abcdef01234567";
    const v = { ...view, files: [{ path: "scripts/promote.ts", additions: 1, deletions: 0, changeType: "MODIFIED" }], headRefOid: HEAD };
    const run = async (args: string[]) => JSON.stringify(args[0] === "pr" ? { ...v, comments: [] } : args[1]?.includes("/actions/runs") ? { workflow_runs: [] } : {});
    const dirty = { review: { findings: [{ severity: "should-fix", path: "a.ts", line: 4 }], firstLine: "[claude] review" } };
    const read = (jobs: MergeRecordJob[]) => readPr(1, run, REPO, { root: process.cwd(), url: "unused" }, undefined, async () => jobs);
    const f = await read([reviewJob(HEAD, { result: dirty }), reviewJob(HEAD, { as: "attack", result: dirty })]);
    expect([f.reviewOpen, f.attackOpen]).toEqual([[{ severity: "should-fix", path: "a.ts", line: 4 }], [{ severity: "should-fix", path: "a.ts", line: 4 }]]);
    expect(await read([reviewJob(HEAD)])).not.toHaveProperty("reviewOpen");
  });

  /** A PR with an ask reason (a security path) and every other condition met: the app's jobs of the head, a green CI run. */
  const askedPr = (head: string, over: Record<string, unknown> = {}) => {
    const v = { ...view, files: [{ path: "src/auth/session.ts", additions: 1, deletions: 0, changeType: "MODIFIED" }], headRefOid: head, baseRefOid: "f".repeat(40), ...over };
    const green = { workflow_runs: [{ id: 1, name: "CI", status: "completed", conclusion: "success", created_at: "2026-09-24T12:00:00Z" }] };
    const run = async (args: string[]) => JSON.stringify(args[0] === "pr" ? v : args[1]?.includes("/actions/runs") ? green : {});
    const jobs = [reviewJob(head), reviewJob(head, { as: "attack" })];
    return { run, jobs };
  };

  test("a [merge-answer] yes of the head without the app's grant does not lift the ask", async () => {
    const HEAD = "0123456789abcdef0123456789abcdef01234567";
    const owner = (body: string) => ({ body, createdAt: "2026-09-24T11:30:00Z", author: { login: "x" }, authorAssociation: "OWNER" });
    // every form of the old yes, by the owner, at the head
    const { run, jobs } = askedPr(HEAD, { comments: [owner(`[merge-ask] security:words ${HEAD}`), owner(`[merge-answer] yes security:words ${HEAD}`), owner(`[merge-answer] yes security:words,responsibility,size ${HEAD}\n\nyes`)] });
    const asked: unknown[][] = [];
    const read = (granted: boolean) => readPrWith(1, run, REPO, { root: process.cwd(), url: "unused" }, undefined, async (...q) => (asked.push(q), { jobs, granted, direct: false }));
    const without = judge(await read(false), { allowLarge: true });
    expect(without.verdict).toBe("stop");
    expect(without.reasons).toEqual([expect.stringContaining("[聞く] セキュリティ（security:words）"), "利用者の許可の記録が無い: security:words（Task の会話で利用者が「PR #1 をマージしてよい」と認めると、その head に記録される。新しいコミットの後は聞き直す）"]);
    // the app's record of the head lifts it, with no comment at all; the head the app is asked about is the PR's
    expect(judge(await read(true), { allowLarge: true })).toMatchObject({ verdict: "merge", reasons: [] });
    expect(asked.at(-1)).toEqual([REPO.toLowerCase(), [1], HEAD]);
    // and the grant lifts nothing without the person's flag
    expect(judge(await read(true), off).verdict).toBe("stop");
  });

  test("a branch named sb/direct- that the app did not start as a direct Task keeps the main review", async () => {
    const HEAD = "0123456789abcdef0123456789abcdef01234567";
    const v = { ...view, headRefName: "sb/direct-x", headRefOid: HEAD, baseRefOid: "f".repeat(40), comments: [] };
    const green = { workflow_runs: [{ id: 1, name: "CI", status: "completed", conclusion: "success", created_at: "2026-09-24T12:00:00Z" }] };
    const run = async (args: string[]) => JSON.stringify(args[0] === "pr" ? v : args[1]?.includes("/actions/runs") ? green : {});
    const read = (direct: boolean) => readPrWith(1, run, REPO, { root: process.cwd(), url: "unused" }, undefined, async () => ({ jobs: [], granted: false, direct }));
    const named = judge(await read(false), off);
    expect(named.verdict).toBe("stop");
    expect(named.reasons.filter((r) => r.includes("主レビュー"))).toHaveLength(1);
    expect(named.reviewSkipped).toBeUndefined();
    // the app's record of a direct Task that opened the PR is what skips it
    expect(judge(await read(true), off)).toMatchObject({ verdict: "merge", reviewSkipped: true });
  });

  test("outside a Task --allow-large is the person's own consent; inside one it needs the record", async () => {
    const HEAD = "0123456789abcdef0123456789abcdef01234567";
    const { run, jobs } = askedPr(HEAD);
    const go = async (o: Parameters<typeof appWith>[1], extra: Record<string, string | undefined> = {}, flag = "--allow-large") => {
      const app = appWith(jobs, o);
      const out: string[] = [];
      const errs: string[] = [];
      const code = await main(["1", "--repo", REPO, flag], run, (l) => out.push(l), (e) => errs.push(e), () => REPO, undefined, undefined, { env: { ...app.env, ...extra }, fetch: app.fetch });
      expect(errs).toEqual([]);
      return { code, verdict: JSON.parse(out.join("\n")).verdict, asked: app.asked.filter((u) => !new URL(u).pathname.startsWith("/api/backlog")).map((u) => new URL(u).searchParams.get("taskId")) };
    };
    // the person's terminal: no Task's variable; the app is not asked about a Task (and its answer, whatever it is, does not count against)
    expect(await go({ task: false, granted: false })).toEqual({ code: 0, verdict: "merge", asked: [null] });
    // in a Task, by either variable the app gives: the app's record decides
    expect(await go({ granted: false })).toEqual({ code: 1, verdict: "stop", asked: ["task_1"] });
    expect(await go({ granted: true })).toEqual({ code: 0, verdict: "merge", asked: ["task_1"] });
    // the Task's other variable is read the same way where the records are asked for (`main` in a Task does not judge: it asks the app to)
    const viaVariable = async (granted: boolean) => {
      const app = appWith(jobs, { task: false, granted });
      const facts = await readPrWith(1, run, REPO, { root: process.cwd(), url: "unused" }, undefined, appRecords({ ...app.env, SWITCHBOARD_TASK_ID: "task_2" }, app.fetch));
      return { verdict: judge(facts, { allowLarge: true }).verdict, asked: app.asked.map((u) => new URL(u).searchParams.get("taskId")) };
    };
    expect(await viaVariable(false)).toEqual({ verdict: "stop", asked: ["task_2"] });
    expect(await viaVariable(true)).toEqual({ verdict: "merge", asked: ["task_2"] });
    // the person's flag is the consent: without it the ask stays outside a Task too
    expect((await judge(await readPrWith(1, run, REPO, { root: process.cwd(), url: "unused" }, undefined, appRecords({ ...appWith(jobs, { task: false }).env }, appWith(jobs).fetch)), off)).verdict).toBe("stop");
  });

  test("appJobs asks for the jobs only: no Task is sent, so no wait for a reply being read", async () => {
    const app = appWith([reviewJob("a".repeat(40))]);
    expect(app.env.OPS_KIT_TASK_ID).toBe("task_1");
    expect(await appJobs(app.env, app.fetch)("example/development", [1])).toHaveLength(1);
    expect(app.asked.map((u) => [...new URL(u).searchParams.keys()])).toEqual([["repo", "pr"]]);
  });

  test("the app out of reach is no judgement with --allow-large too", async () => {
    const { run } = askedPr("0123456789abcdef0123456789abcdef01234567");
    const refuse = (async () => { throw new Error("connect refused"); }) as unknown as typeof fetch;
    for (const task of [true, false]) {
      const errs: string[] = [];
      const code = await main(["1", "--repo", REPO, "--allow-large"], run, () => {}, (e) => errs.push(e), () => REPO, undefined, undefined, { env: appWith([], { task }).env, fetch: refuse });
      expect([task, code, errs.join("\n").includes("判定できなかった")]).toEqual([task, 2, true]);
    }
  });

  test("the judgement is the same with every comment of the PR removed", async () => {
    // inputs recorded from real PRs (scripts/merge-gate.recorded.json): gh's answers and the app's records, comments among them
    const cases = recorded.cases;
    expect(cases.length).toBeGreaterThanOrEqual(5);
    // the recorded set holds what the comments could have decided: a yes of the head, a mark of a recheck, of a CI pass and of a review
    const marks = cases.flatMap((c) => c.view.comments.map((m) => m.body.split(" ")[0]));
    for (const mark of ["[merge-answer]", "[merge-ask]", "[recheck]", "[local-ci]", "[claude]", "[codex]"]) expect(marks).toContain(mark);
    const outcomes = new Set<string>();
    let smalls = 0;
    for (const c of cases) {
      const run = (comments: unknown[]) => async (args: string[]) => {
        if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ ...c.view, ...(comments.length || args.join(" ").includes("comments") ? { comments } : {}) });
        if (args[0] === "pr" && args[1] === "list") return JSON.stringify("stackAbove" in c && args.includes("work-" + c.pr) ? [{ number: 99, headRefName: "work-99" }] : []);
        if (args[0] === "api" && args[1] === "--paginate") return c.filesApi.join("\n");
        if (args[0] === "api" && args[1]!.includes("/actions/runs")) return JSON.stringify({ workflow_runs: c.runs });
        throw new Error(`not recorded: ${args.join(" ")}`);
      };
      const records = (direct: boolean) => async (_repo: string, prs: number[]) => ({ jobs: c.records.jobs.filter((j) => prs.includes(j.pr)) as unknown as MergeRecordJob[], granted: c.records.granted, direct });
      const judged = async (comments: unknown[], allowLarge: boolean, direct = c.records.direct) => judge(await readPrWith(c.pr, run(comments), "example/development", { root: process.cwd(), url: "unused" }, undefined, records(direct)), { allowLarge });
      for (const allowLarge of [false, true]) {
        const withComments = await judged(c.view.comments, allowLarge);
        const without = await judged([], allowLarge);
        expect([c.name, allowLarge, without]).toEqual([c.name, allowLarge, withComments]);
        outcomes.add(`${withComments.verdict}/${withComments.impact}`);
      }
      // the yes comments of the head say nothing without the app's grant
      if (c.view.comments.some((m) => m.body.startsWith("[merge-answer] yes"))) expect((await judged(c.view.comments, true)).reasons.join("\n")).toContain("利用者の許可の記録が無い");
      // the main review is skipped by the app's record of a direct Task (only when nothing large is left), never by what the branch is called
      const small = (await judged([], false)).impact === "small";
      if (small) smalls++;
      expect([c.name, (await judged([], false, true)).reviewSkipped === true]).toEqual([c.name, small]);
      expect([c.name, (await judged([], false, false)).reviewSkipped === true]).toEqual([c.name, false]);
    }
    expect(outcomes.size).toBeGreaterThanOrEqual(2);
    // the direct check above is not vacuous: a case with nothing large is there
    expect(smalls).toBeGreaterThan(0);
  });

  test("the app out of reach is no judgement", async () => {
    const keyed = appWith([]).env;
    const noKey = { MERGE_RECORDS_URL: "http://app.test" }; // an address with no key file
    const run = async (args: string[]) => JSON.stringify(args[0] === "pr" ? view : args[1]?.includes("/actions/runs") ? runs : {});
    const errs: string[] = [];
    const refuse = (async () => { throw new Error("connect refused"); }) as unknown as typeof fetch;
    const error = (async () => new Response("down", { status: 500 })) as unknown as typeof fetch;
    const nothing = (async () => Response.json({ ok: true })) as unknown as typeof fetch;
    for (const [env, f] of [[keyed, refuse], [keyed, error], [keyed, nothing], [noKey, undefined]] as const) {
      errs.length = 0;
      const code = await main(["1", "--repo", REPO, "--merge"], run, () => {}, (e) => errs.push(e), () => REPO, undefined, undefined, { env: { ...env, SWITCHBOARD_HOME: "/nonexistent" }, fetch: f });
      expect([code, errs.join("\n").includes("判定できなかった")]).toEqual([2, true]);
    }
  });

  test("the PR's comments are not asked of GitHub at all", async () => {
    calls.length = 0;
    await readPr(1, fake({}));
    expect(calls.find((a) => a[0] === "pr")!.join(" ")).not.toContain("comments");
  });

  test("CI comes from the head commit's Actions runs, not statusCheckRollup (a fine-grained token has no Checks)", async () => {
    calls.length = 0;
    await readPr(1, fake({}));
    expect(calls[0]!.join(" ")).not.toContain("statusCheckRollup");
    expect(calls[0]!.join(" ")).toContain("headRefOid");
    expect(calls.find((a) => a[0] === "api" && a[1]!.includes("/actions/runs"))![1]).toBe(`repos/${REPO}/actions/runs?head_sha=abc123&per_page=100`);
  });

  /**
   * A PR of host files as GitHub answers: the REST list (`rows`), the PR's whole diff (a section per file of `modes`:
   * the header lines after `diff --git`) and each file whole at the merge base `mb1`, the base's tip `base1` and the head.
   */
  const hostPr = (rows: { filename: string; status: string; previous_filename?: string }[], texts: Record<string, Partial<Record<"mb1" | "base1" | "abc123", string>>>, modes: Record<string, string[]> = {}, mergeBase = "base1") => {
    const asked: string[][] = [];
    const run = async (args: string[]) => {
      asked.push(args);
      if (args.some((x) => x.includes("/pulls/1/files"))) return rows.map((x) => JSON.stringify(x)).join("\n");
      if (args.includes("Accept: application/vnd.github.diff")) {
        return rows.map((x) => [`diff --git a/${x.filename} b/${x.filename}`, ...(modes[x.filename] ?? ["index 1111111..2222222 100644"]), `--- a/${x.filename}`, `+++ b/${x.filename}`, "@@ -1 +1 @@", "-x", "+y", ""].join("\n")).join("");
      }
      if (args.some((x) => x.includes("/compare/"))) return `${mergeBase}\n`;
      const at = args.find((x) => x.includes("/contents/"));
      if (at) {
        const m = /\/contents\/(.+)\?ref=(.+)$/.exec(at)!;
        const text = texts[m[1]!]?.[m[2] as "mb1"];
        if (text === undefined) throw new Error("404");
        return text;
      }
      return JSON.stringify(args[0] === "pr" ? { ...view, baseRefOid: "base1", files: rows.map((x) => ({ path: x.filename, additions: 1, deletions: 1 })) } : args[1]?.includes("/actions/runs") ? runs : {});
    };
    return { asked, facts: readPr(1, run) };
  };
  const security = (f: PrFacts) => judge(f, off).reasons.filter((r) => r.includes("セキュリティ"));
  const BOOT = ["#!/bin/sh", "set -eu", "cat > /etc/sudoers.d/x <<SUDO", "host ALL=(root) NOPASSWD: /usr/bin/true", "SUDO", "curl \"$U\" \\", "  --checksum \"$S\"", ""];
  const boot = (at: number, ...add: string[]) => [...BOOT.slice(0, at), ...add, ...BOOT.slice(at)].join("\n");

  test("host files: each is read whole at the merge base and the head; a true comment edit is rechecked, a code line, an added file or a file not read is asked", async () => {
    const host = ["aws/host/a.sh", "aws/host/b.sh", "aws/host/c.sh", "aws/host/d.sh"];
    const x = hostPr(
      [{ filename: host[0]!, status: "modified" }, { filename: host[1]!, status: "modified" }, { filename: host[2]!, status: "modified" }, { filename: host[3]!, status: "added" }],
      {
        [host[0]!]: { base1: BOOT.join("\n"), abc123: boot(2, "# why the file is written") },
        [host[1]!]: { base1: BOOT.join("\n"), abc123: boot(2, "# words", "rm -rf /var/x") },
        [host[2]!]: { base1: BOOT.join("\n") }, // the head's file is not read
        [host[3]!]: { abc123: "# new\n" },
      },
    );
    const f = await x.facts;
    expect(f.files.map((y) => [y.status, y.commentOnly])).toEqual([["modified", true], ["modified", undefined], ["modified", undefined], ["added", undefined]]);
    expect(security(f)).toEqual([
      "[再チェック security:tests] セキュリティ（security:tests）: aws/host/a.sh → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）",
      expect.stringMatching(/^\[聞く\] セキュリティ（security:host）: aws\/host\/b\.sh, aws\/host\/c\.sh, aws\/host\/d\.sh/),
    ]);
    // a PR with no host file reads no diff and no file
    calls.length = 0;
    await readPr(1, fake({}));
    expect(calls.some((a) => a.some((s) => s.includes("vnd.github.diff") || s.includes("/contents/")))).toBe(false);
  });

  test("limit files: read at the merge base and the head, not at the base's tip", async () => {
    const budget = (n: number) => JSON.stringify({ local: { journeys: { launch: { layoutCount: n } } }, exceptions: [] });
    const x = hostPr([{ filename: "scripts/perf-budget.json", status: "modified" }], { "scripts/perf-budget.json": { mb1: budget(7), base1: budget(10), abc123: budget(10) } }, {}, "mb1");
    expect((await x.facts).limitsRaised).toEqual(["scripts/perf-budget.json local.journeys.launch.layoutCount: 7 → 10"]);
  });

  test("limit files: an ops.config.json moved to another path is asked as limits", async () => {
    const x = hostPr([{ filename: "conf/moved.json", status: "renamed", previous_filename: "ops.config.json" }], { "ops.config.json": { mb1: JSON.stringify({ fileSize: { sourceLimit: 1000, testLimit: 2000 } }) } }, {}, "mb1");
    const f = await x.facts;
    expect(f.limitsRaised).toEqual(["ops.config.json fileSize.sourceLimit: 1000 → (なし)", "ops.config.json fileSize.testLimit: 2000 → (なし)"]);
    expect(judge(f, off).ask).toContain("limits");
  });

  test("host files: a # line in the sudoers here-document, a # or blank line between continued lines, and a mode change are asked", async () => {
    const asked = [expect.stringMatching(/^\[聞く\] セキュリティ（security:host）: aws\/host\/bootstrap\.sh/)];
    const pr = (head: string, modes?: string[]) => hostPr([{ filename: "aws/host/bootstrap.sh", status: "modified" }], { "aws/host/bootstrap.sh": { base1: BOOT.join("\n"), abc123: head } }, modes ? { "aws/host/bootstrap.sh": modes } : {});
    expect(security(await pr(boot(4, "#includedir /home/host/x")).facts)).toEqual(asked);
    expect(security(await pr(boot(6, "# note")).facts)).toEqual(asked);
    expect(security(await pr(boot(6, "")).facts)).toEqual(asked);
    const comment = boot(5, "# where the download comes from");
    expect(security(await pr(comment, ["old mode 100644", "new mode 100755", "index 1111111..2222222"]).facts)).toEqual(asked);
    // the same comment edit with no mode change is the recheck
    expect(security(await pr(comment).facts)).toEqual(["[再チェック security:tests] セキュリティ（security:tests）: aws/host/bootstrap.sh → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"]);
  });

  test("host files: the base moved on the file since the fork, or the PR's diff is not read: asked", async () => {
    const path = "aws/host/bootstrap.sh";
    const head = boot(5, "# where the download comes from");
    const asked = [expect.stringMatching(/^\[聞く\] セキュリティ（security:host）: aws\/host\/bootstrap\.sh/)];
    // the base's tip opened a here-document above the PR's line: the merged file is not the head's
    const moved = hostPr([{ filename: path, status: "modified" }], { [path]: { mb1: BOOT.join("\n"), base1: "cat <<X\n" + BOOT.join("\n"), abc123: head } }, {}, "mb1");
    expect(security(await moved.facts)).toEqual(asked);
    const same = hostPr([{ filename: path, status: "modified" }], { [path]: { mb1: BOOT.join("\n"), base1: BOOT.join("\n"), abc123: head } }, {}, "mb1");
    expect(security(await same.facts)).toEqual(["[再チェック security:tests] セキュリティ（security:tests）: aws/host/bootstrap.sh → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）"]);
    // no section of the file in the diff (GitHub cut it, or the path is quoted)
    const cut = hostPr([{ filename: path, status: "modified" }], { [path]: { base1: BOOT.join("\n"), abc123: head } }, { [path]: ["index 1111111..2222222 100644", "--- a/other"] });
    expect(security(await cut.facts)).toEqual(asked);
  });

  test("a rename is read with its old path (GitHub's REST list): product code moved into a fixture path, or out of a guarded path, is asked; an unknown status takes a test for no test", async () => {
    const pr = (rows: { filename: string; status: string; previous_filename?: string }[]) => hostPr(rows, {}).facts;
    const f = await pr([{ filename: "aws/fixtures/auth.ts", status: "renamed", previous_filename: "aws/auth.ts" }, { filename: "src/login.ts", status: "renamed", previous_filename: "src/auth.ts" }, { filename: "src/token.test.ts", status: "modified" }]);
    expect(f.files.map((x) => [x.status, x.previous])).toEqual([["renamed", "aws/auth.ts"], ["renamed", "src/auth.ts"], ["modified", undefined]]);
    expect(security(f)).toEqual([
      "[再チェック security:tests] セキュリティ（security:tests）: src/token.test.ts → 監督者の裁定が要る（`ops-kit job request review <PR> --as arbiter`）",
      "[聞く] セキュリティ（security:words）: aws/fixtures/auth.ts（改名前: aws/auth.ts）, src/login.ts（改名前: src/auth.ts）",
    ]);
    // a rename with no old path, a status GitHub does not document, and a file the list does not have
    const odd = await pr([{ filename: "a/fixtures/auth.ts", status: "renamed" }, { filename: "b/auth.test.ts", status: "unknown" }]);
    expect(odd.files.map((x) => x.status)).toEqual([undefined, undefined]);
    expect(security(odd)).toEqual(["[聞く] セキュリティ（security:words）: a/fixtures/auth.ts, b/auth.test.ts"]);
    const view2 = await readPr(1, async (args) => (args[0] === "pr" ? JSON.stringify({ ...view, files: [{ path: "b/auth.test.ts", additions: 1, deletions: 0 }] }) : args.some((s) => s.includes("/pulls/1/files")) ? "" : args[1]?.includes("/actions/runs") ? JSON.stringify(runs) : JSON.stringify({})));
    expect(security(view2)).toEqual(["[聞く] セキュリティ（security:words）: b/auth.test.ts"]);
  });

  /**
   * A PR with more files than `gh pr view` lists: its `files` stops at 100, `changedFiles` counts all of them and GitHub's
   * REST list has `rest` after the 100 `gh pr view` has.
   */
  const cut = (rest: { filename: string; status: string; additions?: number; deletions?: number; previous_filename?: string }[], changedFiles: number | null = 100 + rest.length) => {
    const listed = Array.from({ length: 100 }, (_, i) => `src/f${i}.ts`);
    const rows = [...listed.map((filename) => ({ filename, status: "modified", additions: 9, deletions: 9 })), ...rest];
    const asked: string[][] = [];
    const run = async (args: string[]) => {
      asked.push(args);
      if (args[0] === "pr") return JSON.stringify({ ...view, baseRefOid: "base1", changedFiles, files: listed.map((path) => ({ path, additions: 1, deletions: 0, changeType: "MODIFIED" })) });
      // the call for the README's patch picks its one row (`-q`)
      if (args.some((x) => x.includes("/pulls/1/files"))) return rows.filter((x) => !args.some((q) => q.includes("select(.filename")) || x.filename === "README.md").map((x) => JSON.stringify(x)).join("\n");
      if (args.some((x) => x.includes("/compare/"))) return "mb1\n";
      if (args.some((x) => x.includes("/contents/README.md"))) return "# T\n\n## Design rules\n- a\n";
      return JSON.stringify(args[1]?.includes("/actions/runs") ? runs : {});
    };
    return { asked, run };
  };

  test("files past the 100 `gh pr view` lists are judged, from GitHub's REST list", async () => {
    const f = await readPr(1, cut([{ filename: "ops-kit/invariants.md", status: "modified", additions: 3, deletions: 2 }]).run);
    expect(f.files).toHaveLength(101);
    // a file `gh pr view` lists keeps its line counts; one only the REST list has takes that list's
    expect(f.files[0]).toEqual({ path: "src/f0.ts", additions: 1, deletions: 0, status: "modified" });
    expect(f.files[100]).toEqual({ path: "ops-kit/invariants.md", additions: 3, deletions: 2, status: "modified" });
    const j = judge(f, off);
    expect([j.verdict, j.ask]).toEqual(["stop", ["security:gates"]]);
  });

  test("a rename past the 100 is judged by its old path, and a row with no old path stays in the list", async () => {
    const f = await readPr(1, cut([{ filename: "src/list.ts", status: "renamed", previous_filename: "ops-kit/invariants.md" }, { filename: "src/moved.ts", status: "renamed" }]).run);
    expect(f.files.slice(100).map((x) => [x.path, x.status, x.previous])).toEqual([["src/list.ts", "renamed", "ops-kit/invariants.md"], ["src/moved.ts", undefined, undefined]]);
    expect(judge(f, off).ask).toEqual(["security:gates"]);
  });

  test("a README past the 100 is read for its Design rules, unless the PR adds it", async () => {
    const readme = (status: string) => readPr(1, cut([{ filename: "README.md", status }]).run);
    expect((await readme("modified")).designRulesTouched).toBe(true); // the row has no patch: counts as touched
    expect((await readme("added")).designRulesTouched).toBeUndefined();
  });

  test("a list that is not as long as the PR's changed files, or a PR without their number, is no judgement and merges nothing", async () => {
    // the longer list: the PR's diff changed between the two reads, so neither says what the other left out
    for (const [x, why] of [[cut([], 101), "100 / 101"], [cut([{ filename: "src/new.ts", status: "added" }], 100), "101 / 100"], [cut([], null), "100 / null"]] as const) {
      await expect(readPr(1, x.run)).rejects.toThrow(`変更したファイルの一覧が件数と合わない（${why}）`);
      const app = appWith([]);
      const errs: string[] = [];
      const code = await main(["1", "--repo", REPO, "--merge"], x.run, () => {}, (e) => errs.push(e), () => REPO, undefined, undefined, { env: app.env, fetch: app.fetch });
      expect(code).toBe(2);
      expect(errs.join("\n")).toContain("判定できなかった: 変更したファイルの一覧が件数と合わない");
      expect(x.asked.some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false);
    }
  });

  test("another repository (--repo): the PR and its runs are read there", async () => {
    calls.length = 0;
    await readPr(7, fake({}), "acme/lib");
    expect(calls[0]!.slice(0, 5)).toEqual(["pr", "view", "7", "-R", "acme/lib"]);
    expect(calls.find((a) => a[0] === "api" && a[1]!.includes("/actions/runs"))![1]).toBe("repos/acme/lib/actions/runs?head_sha=abc123&per_page=100");
    expect(calls.flat().join(" ")).not.toContain("switchboard");
  });

  describe("the Tasks a PR closes", () => {
    const labels = (...names: string[]) => ({ nodes: names.map((name) => ({ name })) });
    const issues: Record<number, unknown> = {
      5: {
        number: 5, body: "`scripts/a.ts:3`、`ops-kit/` と new/x.ts", labels: labels("type:task"),
        parent: { subIssues: { nodes: [
          { number: 5, body: "`scripts/a.ts`", labels: labels("type:task") },
          { number: 6, body: "`scripts/b.ts`", labels: labels("type:task") },
          { number: 7, body: "`scripts/c.ts`", labels: labels("type:pbi") },
        ] } },
      },
      9: { number: 9, body: "`scripts/a.ts`", labels: labels("type:pbi"), parent: null },
    };
    const gate = (pr: { body: string; headRefName: string }, seen: string[][] = []) => async (args: string[]) => {
      seen.push(args);
      if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ ...view, ...pr, files: [{ path: "new/x.ts", additions: 1, deletions: 0 }] });
      if (args[0] === "pr") return "[]";
      if (args[1]?.includes("/actions/runs")) return JSON.stringify(runs);
      if (args[1]?.endsWith("/contents")) return JSON.stringify([{ name: "scripts", type: "dir" }, { name: "ops-kit", type: "dir" }]);
      const n = args.find((a) => a.startsWith("n="));
      if (args[1] === "graphql" && args.some((a) => a.includes("issue(number"))) return JSON.stringify({ data: { repository: { issue: issues[Number(n!.slice(2))] } } });
      return JSON.stringify({});
    };

    test("a Task's PR that touches ops.config.json: each file's change and the file's two versions are read, and listing its own new document passes", async () => {
      const cfg = (include: string[]) => JSON.stringify({ publicSync: { target: "o/p", include } });
      const seen: string[][] = [];
      const withConfig = (headInclude: string[]) => async (args: string[]) => {
        seen.push(args);
        if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ ...view, body: "Closes #5", headRefName: "x", baseRefOid: "base1", files: [{ path: "scripts/a.ts", additions: 1, deletions: 0 }, { path: "docs/design/y.md", additions: 1, deletions: 0 }, { path: "ops.config.json", additions: 1, deletions: 0 }] });
        if (args.some((x) => x.includes("/pulls/1/files"))) return ['{"filename":"scripts/a.ts","status":"modified"}', '{"filename":"docs/design/y.md","status":"added"}', '{"filename":"ops.config.json","status":"modified"}'].join("\n");
        if (args[1]?.includes("/compare/")) return "mb1\n";
        if (args.some((x) => x.includes("contents/ops.config.json?ref=mb1"))) return cfg([]);
        if (args.some((x) => x.includes("contents/ops.config.json?ref=abc123"))) return cfg(headInclude);
        return gate({ body: "", headRefName: "" })(args);
      };
      const f = await readPr(1, withConfig(["docs/design/y.md"]));
      expect(f.configScope).toEqual({ added: ["docs/design/y.md"], removed: [], other: false });
      expect(f.files.map((x) => x.status)).toEqual(["modified", "added", "modified"]);
      expect(judge(f, off).notes).toEqual(["付いてくるファイル: docs/design/y.md, ops.config.json"]);
      // a directory listed for the public copy is not a file the PR adds
      const wide = await readPr(1, withConfig(["docs/"]));
      expect(judge(wide, off).notes).toEqual(["Task #5 の名指しの外: ops.config.json", "付いてくるファイル: docs/design/y.md"]);
    });

    test("Closes #N and the branch sb/<n>- name the same Task once; the PR's new top directory starts a path", async () => {
      const seen: string[][] = [];
      const f = await readPr(1, gate({ body: "Closes #5。", headRefName: "sb/5-a" }, seen));
      expect(f.task).toEqual({ numbers: [5], named: ["scripts/a.ts", "new/x.ts", "ops-kit/"], siblings: [{ number: 6, paths: ["scripts/b.ts"] }] });
      expect(seen.filter((a) => a.some((x) => x.includes("issue(number")))).toHaveLength(1);
      expect(seen[0]!.join(" ")).toContain("body,");
    });

    test("the branch alone links a Task", async () => {
      expect((await readPr(1, gate({ body: "", headRefName: "sb/5-a" }))).task?.numbers).toEqual([5]);
    });

    test("an Issue that is not type:task, or a `Backlog-Task:` line, gives no task", async () => {
      expect(await readPr(1, gate({ body: "Closes #9", headRefName: "work-a" }))).not.toHaveProperty("task");
      const seen: string[][] = [];
      expect(await readPr(1, gate({ body: "Backlog-Task: 5\n", headRefName: "sb/5-a" }, seen))).not.toHaveProperty("task");
      expect(seen.some((a) => a.some((x) => x.includes("issue(number")))).toBe(false);
    });

    test("a file no Task names is a note, not a reason, and nothing is recorded in the app; --scope and --viewpoints print the material and judge nothing", async () => {
      const posts: string[] = [];
      // the app answers its records (the PR's main review); any other call to it would be a record written
      const records = appWith([reviewJob("abc123", { pr: 12 })]);
      // a read of the stored backlog is answered "not stored" (the gate then reads GitHub); anything else but the records is a write
      const fetchApp = async (url: string, init?: RequestInit) => (String(url).includes("/api/merge-records") ? records.fetch(url, init) : (init?.method ?? "GET") === "GET" ? Response.json({ error: "none" }, { status: 404 }) : (posts.push(url), Response.json({ recorded: true })));
      const env = { BACKLOG_URL: "http://127.0.0.1:1/api/backlog", BACKLOG_TOKEN_FILE: records.env.MERGE_RECORDS_TOKEN_FILE, OPS_KIT_TASK_ID: "t1" };
      const run = async (path: string, extra: string[] = [], additions = 1) => {
        const g = gate({ body: "Closes #5", headRefName: "sb/5-a" });
        const out: string[] = [];
        const code = await main(["12", "--repo", REPO, ...extra], async (a) => {
          // --merge with --viewpoints never merges
          if (a[0] === "pr" && a[1] === "merge") throw new Error("merged");
          return a[0] === "pr" && a[1] === "view" ? JSON.stringify({ ...JSON.parse(await g(a)), files: [{ path, additions, deletions: 0 }] }) : g(a);
        }, (l) => out.push(l), () => {}, () => REPO, undefined, process.cwd(), { env, fetch: fetchApp as unknown as typeof fetch });
        return { code, out: out.join("\n") };
      };
      const outside = await run("zzz/other.ts");
      expect(outside.out).toContain("Task #5 の名指しの外: zzz/other.ts");
      expect(outside.out).not.toContain("名指しの無いファイル");
      const named = await run("scripts/a.ts");
      expect(named.out).not.toContain("名指しの外");
      const material = await run("zzz/other.ts", ["--scope"]);
      expect(material.code).toBe(0);
      expect(material.out).toContain("- zzz/other.ts");
      expect(material.out).not.toContain("verdict");
      expect((await run("scripts/a.ts", ["--scope"])).out).toBe("");
      // --viewpoints prints the viewpoints of the kinds the PR asks for, judges nothing and merges nothing
      expect(await run("ops.config.json", ["--viewpoints", "--merge"])).toEqual({ code: 0, out: `## 観点: responsibility\n\n${VIEWPOINTS.responsibility}\n` });
      // a change over the line limit is no viewpoint any more
      expect(await run("scripts/a.ts", ["--viewpoints", "--merge"], 400)).toEqual({ code: 0, out: "" });
      expect(await run("scripts/a.ts", ["--viewpoints"])).toEqual({ code: 0, out: "" });
      expect(posts).toEqual([]);
    });

    test("an Issue that cannot be read throws (not judged)", async () => {
      const run = gate({ body: "Closes #5", headRefName: "work-a" });
      await expect(readPr(1, async (a) => {
        if (a.some((x) => x.includes("issue(number"))) throw new Error("gh api graphql failed");
        return run(a);
      })).rejects.toThrow("gh api graphql failed");
    });
  });

  describe("local CI in place of an Actions CI that never started or never ran", () => {
    const BASE = "3333333333333333333333333333333333333333";
    /**
     * A real repository: `url` is "GitHub" (a bare one), `clone` the worktree merge-gate runs in (empty: it fetches
     * what it judges by). `S`: named commits. main0 ← b1 ← b2 ← b3 is the stack (`#1`, `#2`, `#3`: one commit each, its own file);
     * main1 is main after another commit and `#1`'s rebase merge, b2r `#2` rebased onto it by GitHub (another sha, the same
     * diff); b2fix `#2` with a fix commit on it, b2changed `#2`'s commit made again with another diff, b2merge `#2` with a merge
     * commit that changes a file; s1 a single PR on main0.
     */
    let dir = "";
    let url = "";
    let clone = "";
    const S: Record<string, string> = {};
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
    beforeAll(() => {
      dir = mkdtempSync(join(tmpdir(), "merge-gate-cherry."));
      url = join(dir, "gh.git");
      clone = join(dir, "clone");
      const a = join(dir, "author");
      execFileSync("git", ["init", "-q", "--bare", url]);
      execFileSync("git", ["init", "-q", "-b", "main", a]);
      execFileSync("git", ["init", "-q", clone]);
      git(a, "config", "user.name", "t");
      git(a, "config", "user.email", "t@example.com");
      git(a, "config", "commit.gpgsign", "false");
      const commit = (file: string, text: string) => {
        writeFileSync(join(a, file), text);
        git(a, "add", file);
        git(a, "commit", "-q", "-m", `${file}: ${text}`);
        return git(a, "rev-parse", "HEAD");
      };
      const at = (sha: string) => git(a, "checkout", "-q", "--detach", sha);
      S.main0 = commit("README", "base\n");
      S.b1 = commit("one", "1\n");
      S.b2 = commit("two", "2\n");
      S.b3 = commit("three", "3\n");
      S.b2fix = (at(S.b2), commit("two", "2 fixed\n"));
      S.b2changed = (at(S.b1), commit("two", "2 other\n"));
      // `#2` with `#3`'s commit merged in, and a change made in the merge commit (as a conflict resolved there)
      at(S.b2);
      git(a, "merge", "-q", "--no-ff", "--no-commit", S.b3);
      writeFileSync(join(a, "two"), "2 resolved\n");
      git(a, "add", "two");
      git(a, "commit", "-q", "-m", "merge");
      S.b2merge = git(a, "rev-parse", "HEAD");
      at(S.main0);
      commit("other", "x\n");
      git(a, "cherry-pick", S.b1);
      S.main1 = git(a, "rev-parse", "HEAD");
      git(a, "cherry-pick", S.b2);
      S.b2r = git(a, "rev-parse", "HEAD");
      S.s1 = (at(S.main0), commit("single", "s\n"));
      for (const [name, sha] of Object.entries(S)) git(a, "push", "-q", url, `${sha}:refs/heads/${name}`);
    });
    afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

    /** A local CI job's record (its PR is set by `facts`: the one it is read for, or the stack's top). */
    const pass = (head: string, base = BASE, stepsHash?: string) => ciJob("pass", head, base, stepsHash);
    const fail = (head: string, base = BASE) => ciJob("fail", head, base);
    /**
     * PR `n` (head branch `b<n>`, head `head` and base tip `baseTip`, by default the stack's) and its stack: `above` = the
     * open PRs per base branch (`b1: [2]` → `#2` is on `#1`), the top's jobs `top`. `comment` / `comments`: PR n's jobs, oldest
     * first. `runs: false` = no Actions run at all; `conclusion`: the one run's (default failure).
     * `root` / `from`: where merge-gate fetches to and from (default the clone and "GitHub").
     */
    const facts = (opts: { n?: number; comment?: MergeRecordJob; comments?: MergeRecordJob[]; steps: number; runs?: boolean; conclusion?: string; status?: string; mergeState?: string; above?: Record<string, number[]>; top?: MergeRecordJob[]; head?: string; baseTip?: string; root?: string; from?: string }) => {
      const n = opts.n ?? 1;
      const own = opts.comments ?? (opts.comment ? [opts.comment] : []);
      // the top of the stack: up by the one PR above while there is exactly one
      let top = n;
      for (let more = opts.above?.[`b${top}`]; more?.length === 1; more = opts.above?.[`b${top}`]) top = more[0]!;
      const jobs = [...own.map((j) => ({ ...j, pr: n })), ...(opts.top ?? []).map((j) => ({ ...j, pr: top }))];
      const jobsAsked: Array<[string, number[]]> = [];
      const jobsOf: JobsOf = async (repo, prs) => (jobsAsked.push([repo, prs]), jobs.filter((j) => prs.includes(j.pr)));
      const v = {
        ...view,
        headRefName: `b${n}`,
        headRefOid: opts.head ?? S[`b${n}`],
        baseRefName: "main",
        baseRefOid: opts.baseTip ?? (n === 1 ? S.main0 : S[`b${n - 1}`]),
        mergeStateStatus: opts.mergeState ?? "CLEAN",
      };
      const r = { workflow_runs: opts.runs === false ? [] : [{ id: 7, name: "CI", status: opts.status ?? "completed", conclusion: opts.status ? null : opts.conclusion ?? "failure", created_at: "2026-09-24T12:00:00Z" }] };
      const actions = { jobs: [{ name: "test", steps: Array.from({ length: opts.steps }, () => ({ name: "x" })) }] };
      const asked: string[] = [];
      const run = async (args: string[]) => {
        asked.push(args.join(" "));
        if (args[0] === "pr" && args[1] === "list") {
          const ref = args[args.indexOf("--base") + 1]!;
          return JSON.stringify((opts.above?.[ref] ?? []).map((number) => ({ number, headRefName: `b${number}` })));
        }
        if (args[0] === "pr") return JSON.stringify(v);
        if (args[1]?.endsWith("/actions/runs/7/jobs")) return JSON.stringify(actions);
        if (args[1]?.includes("/actions/runs")) return JSON.stringify(r);
        return JSON.stringify({});
      };
      return { asked, jobsAsked, run, jobs, read: (repo?: string, held?: Parameters<typeof readPr>[4]) => readPr(n, run, repo, { root: opts.root ?? clone, url: opts.from ?? url }, held, jobsOf) };
    };
    // the main review is the app's record too, given here, so the reasons are the CI's
    const reasons = (f: PrFacts) => judge({ ...f, reviewed: true }, { allowLarge: false }).reasons;
    const SUCCESS = [{ name: "CI（Actions が始まらず、ローカルで pass）", conclusion: "SUCCESS" }];
    const STACK = { b1: [2], b2: [3] };

    test("never started (no steps) + its own pass → SUCCESS; the base's tip is not read from GitHub", async () => {
      const x = facts({ comment: pass(S.b1!), steps: 0 });
      const f = await x.read();
      expect(f.checks).toEqual(SUCCESS);
      expect(f.localCi).toBe(true);
      expect(x.asked.some((a) => a.includes("/git/ref/"))).toBe(false);
      // GitHub calls it UNSTABLE for the failed run; that alone does not stop the merge then
      expect(reasons({ ...f, mergeState: "UNSTABLE" })).toEqual([]);
      expect(reasons({ ...f, mergeState: "UNSTABLE", localCi: undefined })).toEqual(["mergeStateStatus が CLEAN でない: UNSTABLE"]);
    });

    test("an incremental pass of the head after a fix commit counts as any pass of that head", async () => {
      // `#2` is the top here: its newest record is the pass of the fix commit
      const f = await facts({ n: 2, head: S.b2fix, comments: [pass(S.b2!), pass(S.b2fix!)], steps: 0 }).read();
      expect(f.checks).toEqual(SUCCESS);
      expect(f.localCi).toBe(true);
      expect(reasons(f)).toEqual([]);
    });

    test("before the incremental pass is recorded, the newest record is the earlier pass and the fix commit is not counted", async () => {
      const f = await facts({ n: 2, head: S.b2fix, comment: pass(S.b2!), steps: 0 }).read();
      expect(f.checks).toEqual([{ name: "CI", conclusion: "FAILURE" }]);
      expect(reasons(f)).toContain(`この PR のコミットが #2 の pass（${S.b2!.slice(0, 7)}）に同じ差分で入っていない（一番上で回し直す）`);
    });

    test("a pass whose steps came from the settings Switchboard keeps for the workspace (nothing in the repository, no Actions run) merges like any pass when those steps are the ones the person confirmed; with other steps, or none confirmed, it is no CI check", async () => {
      const record = pass(S.b1!, BASE, "0123456789ab");
      const held = { workspace: "lib", version: "aaaaaaaaaaaa", ciHash: "0123456789ab", pending: null };
      const f = await facts({ comment: record, steps: 0, runs: false }).read(undefined, held);
      expect(f.checks).toEqual([{ name: "local-ci（Actions の run が無く、ローカルで pass）", conclusion: "SUCCESS" }]);
      expect(reasons(f)).toEqual([]);
      expect(f.held).toEqual(held);
      // the same record against other confirmed steps, or with nothing confirmed for the clone: the pass does not count
      for (const other of [{ ...held, ciHash: "ffffffffffff" }, undefined]) {
        const g = await facts({ comment: record, steps: 0, runs: false }).read(undefined, other);
        expect(g.checks).toEqual([]);
        expect(reasons(g)).toEqual(["CI のチェックが 1 つも無い", expect.stringContaining("利用者の確かめた設定の手順")]);
      }
    });

    test("no Actions run at all + the pass → one local-ci SUCCESS check; without it, no check", async () => {
      const f = await facts({ comment: pass(S.b1!), steps: 0, runs: false }).read();
      expect(f.checks).toEqual([{ name: "local-ci（Actions の run が無く、ローカルで pass）", conclusion: "SUCCESS" }]);
      expect(f.localCi).toBe(true);
      expect(reasons(f)).toEqual([]);
      expect(reasons(await facts({ steps: 0, runs: false }).read())).toEqual(["CI のチェックが 1 つも無い"]);
    });

    test("every run skipped (the job's repository variable is not on) counts as no run: it passes only with a local pass", async () => {
      expect(reasons(await facts({ steps: 0, conclusion: "skipped" }).read())).toEqual(["CI のチェックが 1 つも無い"]);
      const f = await facts({ comment: pass(S.b1!), steps: 0, conclusion: "skipped" }).read();
      expect(f.checks).toEqual([{ name: "local-ci（Actions の run が無く、ローカルで pass）", conclusion: "SUCCESS" }]);
      expect(reasons(f)).toEqual([]);
    });

    test("--repo: another repository's pass → SUCCESS, read from that repository", async () => {
      const x = facts({ steps: 0, above: { b1: [2] }, top: [pass(S.b2!)] });
      const f = await x.read("o/r");
      expect(f.checks).toEqual(SUCCESS);
      expect(x.asked.length).toBeGreaterThan(0);
      for (const a of x.asked) expect(a.includes("o/r") || a.includes("o=o")).toBe(true);
      expect(x.asked.some((a) => a.includes(REPO))).toBe(false);
    });

    test("a CI whose steps ran and failed stays FAILURE even with the pass", async () => {
      const f = await facts({ comment: pass(S.b1!), steps: 5 }).read();
      expect(f.checks).toEqual([{ name: "CI", conclusion: "FAILURE" }]);
      expect(f.localCi).toBeUndefined();
    });

    test("a run still queued + the pass → SUCCESS; without the pass it is 未完了; in_progress stays 未完了 even with the pass", async () => {
      const queued = await facts({ comment: pass(S.b1!), steps: 0, status: "queued" }).read();
      expect(queued.checks).toEqual(SUCCESS);
      expect(reasons(queued)).toEqual([]);
      expect(reasons(await facts({ steps: 0, status: "queued" }).read())).toContain("CI のチェック CI が 未完了");
      expect(reasons(await facts({ comment: pass(S.b1!), steps: 0, status: "in_progress" }).read())).toContain("CI のチェック CI が 未完了");
    });

    test("a run that left no result (from a terminal, or its head or base moved before it posted), or no run at all: FAILURE with no note; Actions' jobs are not read", async () => {
      for (const comment of [ciJob("pass", S.b1!, BASE, undefined, { result: null }), job({ kind: "local-ci", runner: null, head: S.b1!, base: BASE, result: { ci: { outcome: "unknown" } } }), undefined]) {
        const x = facts({ comment, steps: 0 });
        const f = await x.read();
        expect(f.checks).toEqual([{ name: "CI", conclusion: "FAILURE" }]);
        expect(f.localCiNote).toBeUndefined();
        expect(x.asked.some((a) => a.includes("/jobs"))).toBe(false);
      }
    });

    test("a comment alone is no CI: a [local-ci] pass comment of the head, by the owner, counts for nothing", async () => {
      const x = facts({ steps: 0 });
      const f = await readPr(1, async (args) => (args[0] === "pr" && args[1] === "view" ? JSON.stringify({ ...JSON.parse(await x.run(args)), comments: [{ body: `[local-ci] pass ${S.b1} base=${BASE}\n\n結果`, createdAt: "2026-09-24T11:30:00Z", authorAssociation: "OWNER" }] }) : x.run(args)), undefined, { root: clone, url }, undefined, async () => []);
      expect(f.checks).toEqual([{ name: "CI", conclusion: "FAILURE" }]);
      expect(f.localCi).toBeUndefined();
    });

    test("the newest result of the top counts: a fail after a pass is no pass; a pass after a fail is", async () => {
      const failed = await facts({ comments: [pass(S.b1!), fail(S.b1!)], steps: 0 }).read();
      expect(reasons(failed)).toContain("一番上の PR #1 の local-ci の最新が fail");
      // the newest is by the job's id, not by where it is in the list
      const reversed = facts({ comments: [pass(S.b1!), fail(S.b1!)], steps: 0 });
      reversed.jobs.reverse();
      expect(reasons(await reversed.read())).toContain("一番上の PR #1 の local-ci の最新が fail");
      expect((await facts({ comments: [fail(S.b1!), pass(S.b1!)], steps: 0 }).read()).checks).toEqual(SUCCESS);
    });

    test("BLOCKED with the local pass: the base branch's protection stops it, and the reason says local-ci cannot meet it", async () => {
      const f = await facts({ comment: pass(S.b1!), steps: 0, mergeState: "BLOCKED" }).read();
      expect(reasons(f)).toEqual(["mergeStateStatus が BLOCKED: base の枝の保護（必須のチェックか承認）がマージを止めている。local-ci の結果はアプリの仕事の記録で、GitHub の必須チェックにはならない（docs/merge-gate.md の「Branch protection and local results」）"]);
      // without a local pass BLOCKED is said as before
      expect(reasons({ ...f, localCi: undefined, checks: [{ name: "CI", conclusion: "SUCCESS" }] })).toEqual(["mergeStateStatus が CLEAN でない: BLOCKED"]);
    });

    test("unknown: mergeStateStatus UNKNOWN is no judgement (readPr throws → exit 2)", async () => {
      await expect(facts({ comment: pass(S.b1!), steps: 0, mergeState: "UNKNOWN" }).read()).rejects.toThrow("UNKNOWN");
    });

    test("stack: a first-line-only pass on the top counts for the bottom and the middle; the top's newest fail does not", async () => {
      // `#1` ← `#2` ← `#3`; only `#3` has a result, by the owner (an outsider's newer pass on `#3` does not count)
      const x = facts({ steps: 0, above: STACK, top: [pass(S.b3!)] });
      const f = await x.read();
      expect(f.checks).toEqual(SUCCESS);
      expect(f.localCiNote).toBeUndefined();
      expect(reasons(f)).toEqual([]);
      // one read of the app's records for this PR and the top, with the repository in lower case
      expect(x.jobsAsked).toEqual([[REPO, [1, 3]]]);
      expect(reasons(await facts({ n: 2, steps: 0, above: { b2: [3] }, top: [pass(S.b3!)] }).read())).toEqual([]);
      expect(reasons(await facts({ steps: 0, above: STACK, top: [pass(S.b3!), fail(S.b3!)] }).read())).toContain("一番上の PR #3 の local-ci の最新が fail");
    });

    test("stack: GitHub's rebase after the bottom merges still counts", async () => {
      // `#1` merged into main by rebase (after another commit); `#2` is on main now: another sha, its commit's diff the same
      const f = await facts({ n: 2, head: S.b2r, baseTip: S.main1, steps: 0, above: { b2: [3] }, top: [pass(S.b3!)] }).read();
      expect(f.checks).toEqual(SUCCESS);
      expect(reasons(f)).toEqual([]);
    });

    test("stack: a fix commit or a conflict resolution that changes the diff does not", async () => {
      for (const head of [S.b2fix, S.b2changed, S.b2merge]) {
        const f = await facts({ n: 2, head, steps: 0, above: { b2: [3] }, top: [pass(S.b3!)] }).read();
        expect(reasons(f)).toEqual(["CI のチェック CI が FAILURE", `この PR のコミットが #3 の pass（${S.b3!.slice(0, 7)}）に同じ差分で入っていない（一番上で回し直す）`]);
      }
    });

    test("single PR and the top: their own pass, base moved is no rerun", async () => {
      // a single PR on main0, judged after main moved to main1
      expect((await facts({ head: S.s1, baseTip: S.main1, comment: pass(S.s1!), steps: 0 }).read()).checks).toEqual(SUCCESS);
      expect((await facts({ n: 3, comment: pass(S.b3!), steps: 0 }).read()).checks).toEqual(SUCCESS);
      // two PRs on it (a fork): the walk ends at this one, and its own pass is what counts
      expect((await facts({ comment: pass(S.b1!), steps: 0, above: { b1: [2, 3] }, top: [pass(S.b2!)] }).read()).checks).toEqual(SUCCESS);
      // a merge commit in the PR counts when the pass's head has it (its own pass)
      expect((await facts({ n: 2, head: S.b2merge, comment: pass(S.b2merge!), steps: 0 }).read()).checks).toEqual(SUCCESS);
      // its own pass of an older head (a commit added since) is not
      expect(reasons(await facts({ n: 2, head: S.b2fix, comment: pass(S.b2!), steps: 0 }).read())).toContain(`この PR のコミットが #2 の pass（${S.b2!.slice(0, 7)}）に同じ差分で入っていない（一番上で回し直す）`);
    });

    test("a job at an older head counts only when the PR's commits are in it with the same diff", async () => {
      const jobsAt = (h: string): MergeRecordJob[] => [
        reviewJob(h), reviewJob(h, { as: "attack" }), arbiterJob(h), pass(h),
      ];
      const READING = [...RECHECK_KINDS];
      const read = async (head: string, baseTip: string, jobs: MergeRecordJob[]) => {
        const f = await facts({ n: 2, head, baseTip, comments: jobs, steps: 0 }).read();
        return { reviewed: f.reviewed, attacked: f.attacked, rechecks: f.rechecks === undefined ? undefined : [...f.rechecks].sort(), ci: f.localCi === true };
      };
      // the same head: all of them count
      expect(await read(S.b2!, S.b1!, jobsAt(S.b2!))).toEqual({ reviewed: true, attacked: true, rechecks: [...READING].sort(), ci: true });
      // a fix commit since (the diff of the PR is not the job's): none of them
      expect(await read(S.b2fix!, S.b1!, jobsAt(S.b2!))).toEqual({ reviewed: undefined, attacked: undefined, rechecks: undefined, ci: false });
      // GitHub's rebase after the PR below merged keeps each commit's diff: what the jobs read still counts
      expect(await read(S.b2r!, S.main1!, jobsAt(S.b2!))).toEqual({ reviewed: true, attacked: true, rechecks: [...READING].sort(), ci: true });
      // a conflict resolution in a merge commit is a change of the diff too
      expect(await read(S.b2merge!, S.b1!, jobsAt(S.b2!))).toMatchObject({ reviewed: undefined, attacked: undefined });
    });

    test("a record naming a commit that cannot be fetched (never pushed) covers nothing, and a record of the PR's own head beside it still counts", async () => {
      const gone = "d".repeat(40);
      const f = await facts({ comments: [reviewJob(gone), reviewJob(gone, { as: "attack" }), reviewJob(S.b1!), pass(gone), pass(S.b1!)], steps: 0 }).read();
      expect(f.reviewed).toBe(true);
      expect(f.attacked).toBeUndefined();
      // the newest CI record is the one of the current head
      expect(f.localCi).toBe(true);
      // with only the record of the unreadable commit: no CI, no review, and the reason names it; nothing throws
      const only = await facts({ comments: [reviewJob(gone), pass(gone)], steps: 0 }).read();
      expect([only.reviewed, only.localCi, only.localCiNote]).toEqual([undefined, undefined, expect.stringContaining("同じ差分で入っていない")]);
    });

    test("not judged: no git worktree or a fetch that fails for another reason than a commit the remote lacks throws, main exits 2", async () => {
      const plain = join(dir, "plain");
      mkdirSync(plain, { recursive: true });
      // the pass is of an older head than the PR's now: whether the PR's commits are in it is asked of git
      const older = { n: 2, head: S.b2fix, comment: pass(S.b2!), steps: 0 };
      await expect(facts({ ...older, root: plain }).read()).rejects.toThrow("git の作業ツリーでない");
      // an empty worktree: the commits are not there yet (git does not ask the remote for commits it already has)
      const empty = join(dir, "empty");
      execFileSync("git", ["init", "-q", empty]);
      // a fetch that fails for any reason but the remote lacking the commit (here: no such remote; the network and a login fail alike) is no judgement
      await expect(facts({ ...older, root: empty, from: join(dir, "none.git") }).read()).rejects.toThrow("を fetch できない");
      const errs: string[] = [];
      const app = appWith([{ ...pass(S.b2!), pr: 2 }]);
      const code = await main(["2", "--repo", "o/r"], facts(older).run, () => {}, (e) => errs.push(e), () => undefined, undefined, plain, { env: app.env, fetch: app.fetch });
      expect(code).toBe(2);
      expect(errs.join("\n")).toContain("git の作業ツリーでない");
    });
  });

  test("recheck: only the arbiter's job record goes in rechecks; a command's recheck job and a review run as recheck lift nothing", async () => {
    const HEAD = "0123456789abcdef0123456789abcdef01234567";
    const read = (jobs: MergeRecordJob[], comments: unknown[] = []) => {
      const v = { ...view, headRefOid: HEAD, comments };
      return readPr(1, async (args) => JSON.stringify(args[0] === "pr" ? v : args[1]?.includes("/actions/runs") ? runs : {}), undefined, undefined, undefined, async () => jobs);
    };
    const command = (kind: string, head = HEAD, over: Partial<MergeRecordJob> = {}) => job({ kind: "recheck", head, kinds: [kind], ...over });
    const asRecheck = (kinds: string[], head = HEAD, over: Partial<MergeRecordJob> = {}) => reviewJob(head, { as: "recheck", kinds, ...over });
    const f = await read([
      command("migration"), // the gate reads no command's job: the CI runs these checks
      command("rescue"),
      command("security:lockfile"),
      command("responsibility"),
      asRecheck(["responsibility", "security:docs"]), // a review run as recheck lifts nothing
      reviewJob(HEAD), // a main review is no recheck
    ]);
    expect(f.rechecks).toBeUndefined();
    // the arbiter's job lifts every kind
    const arbitrated = [...(await read([command("migration"), arbiterJob(HEAD)])).rechecks!].sort();
    expect(arbitrated).toEqual([...RECHECK_KINDS].sort());
    // a ruling for the reviewer lifts them too (that finding stays open for a main review to read the fix)
    expect([...(await read([arbiterJob(HEAD, { reviewerSide: ["a.ts:1 x"] })])).rechecks!].sort()).toEqual([...RECHECK_KINDS].sort());
    // a pass with a missing viewpoint, a line it could not read or no rulings lifts nothing
    for (const j of [arbiterJob(HEAD, { missing: ["responsibility"] }), arbiterJob(HEAD, { unreadable: ["?"] }), arbiterJob(HEAD, {}, { result: reviewOutput() })]) {
      expect([JSON.stringify(j.result), (await read([j])).rechecks]).toEqual([JSON.stringify(j.result), undefined]);
    }
    // an arbiter's comment on the PR is for people to read: the gate reads the job's record only
    expect((await read([], [{ body: "[claude] arbiter\n### Rulings\n- none\n### Viewpoints\n- size: covered", createdAt: "2026-09-24T11:30:00Z", authorAssociation: "OWNER" }])).rechecks).toBeUndefined();
    expect((await read([])).rechecks).toBeUndefined();
    // a comment of the mark is nothing
    expect((await read([], [{ body: `[recheck] migration pass ${HEAD}`, createdAt: "2026-09-24T11:30:00Z", authorAssociation: "OWNER" }])).rechecks).toBeUndefined();
  });

  test("a job of another PR in the same answer is not this PR's review, recheck or attack", async () => {
    const f = await readPr(1, async (args) => JSON.stringify(args[0] === "pr" ? view : args[1]?.includes("/actions/runs") ? runs : {}), undefined, undefined, undefined, async () => [reviewJob("abc123", { pr: 2 }), reviewJob("abc123", { pr: 2, as: "attack" })]);
    expect(f.reviewed).toBeUndefined();
    expect(f.attacked).toBeUndefined();
  });

  describe("README.md's Design rules", () => {
    const readme = "# T\n\n## Design rules\n- a\n\n## License\n";
    const read = (file: object | null, changeType = "MODIFIED", base = readme) => {
      const asked: string[][] = [];
      const v = { ...view, baseRefOid: "base1", files: [{ path: "README.md", additions: 1, deletions: 0, changeType }] };
      return {
        asked,
        facts: readPr(1, async (args) => {
          asked.push(args);
          if (args[0] === "pr" && args[1] === "list") return "[]";
          if (args[0] === "pr") return JSON.stringify(v);
          if (args.some((a) => a.includes("/pulls/1/files"))) return file ? JSON.stringify(file) + "\n" : "";
          if (args.some((a) => a.includes("/compare/"))) return "merge1\n";
          if (args.some((a) => a.includes("/contents/README.md"))) return base;
          if (args[1]?.includes("/actions/runs")) return JSON.stringify(runs);
          return JSON.stringify({});
        }),
      };
    };

    test("the patch is read against the README at the merge base", async () => {
      const x = read({ filename: "README.md", patch: "@@ -4 +4 @@\n-- a\n+- b\n" });
      expect((await x.facts).designRulesTouched).toBe(true);
      expect(x.asked.find((a) => a.some((s) => s.includes("/compare/")))).toContain(`repos/${REPO}/compare/base1...abc123`);
      expect(x.asked.find((a) => a.some((s) => s.includes("/contents/")))).toContain(`repos/${REPO}/contents/README.md?ref=merge1`);
    });

    test("outside the section: no field", async () => {
      expect((await read({ filename: "README.md", patch: "@@ -1 +1 @@\n-# T\n+# U\n" }).facts).designRulesTouched).toBeUndefined();
    });

    test("no patch (too large for GitHub) counts as touched when the README has the heading", async () => {
      expect((await read({ filename: "README.md" }).facts).designRulesTouched).toBe(true);
      const x = read({ filename: "README.md" }, "MODIFIED", "# T\nno rules here\n");
      expect((await x.facts).designRulesTouched).toBeUndefined();
      expect(x.asked.some((a) => a.some((s) => s.includes("select(.filename")))).toBe(false);
    });

    test("a new README, or none in the PR, reads nothing more", async () => {
      const x = read(null, "ADDED");
      expect((await x.facts).designRulesTouched).toBeUndefined();
      expect(x.asked.some((a) => a.some((s) => s.includes("select(.filename") || s.includes("/contents/")))).toBe(false);
      calls.length = 0;
      await readPr(1, fake({}));
      expect(calls.some((a) => a.some((s) => s.includes("select(.filename") || s.includes("/contents/")))).toBe(false);
    });
  });


  test("the review threads of a PR are never read: their number does not change the verdict or the calls", async () => {
    const asked = async (unresolved: number) => {
      calls.length = 0;
      const f = await readPr(1, fake(threads(Array.from({ length: unresolved }, () => ({ isResolved: false })))));
      return { f, reasons: judge(f, { allowLarge: false }).reasons, verdict: judge(f, { allowLarge: false }).verdict, calls: calls.map((a) => a.join(" ")) };
    };
    const three = await asked(3);
    const none = await asked(0);
    expect(three.f).not.toHaveProperty("unresolvedThreads");
    expect({ verdict: three.verdict, reasons: three.reasons }).toEqual({ verdict: none.verdict, reasons: none.reasons });
    expect(three.reasons.join("\n")).not.toContain("スレッド");
    expect(three.calls.join("\n")).not.toMatch(/graphql|reviewThreads/);
  });
});

describe("merge command merges only on verdict merge", () => {
  const SHA = "0123456789abcdef0123456789abcdef01234567";
  const view = (over: Record<string, unknown> = {}) => ({
    files: [{ path: "a.ts", additions: 1, deletions: 2, changeType: "MODIFIED" }],
    commits: [{ authoredDate: "2026-09-24T10:00:00Z" }],
    baseRefName: "main",
    headRefOid: SHA,
    mergeStateStatus: "CLEAN",
    comments: [],
    ...over,
  });
  /** The app's records: a passed main review of each PR's head (`attack`: and an attacking review of PR 7's). */
  const reviewed = (heads: Record<number, string>, attack = false) => appWith([...Object.entries(heads).map(([pr, head]) => reviewJob(head, { pr: Number(pr), repo: REPO })), ...(attack ? [reviewJob(SHA, { pr: 7, repo: REPO, as: "attack" })] : [])]);
  const runs = { workflow_runs: [{ id: 1, name: "CI", status: "completed", conclusion: "success", created_at: "2026-09-24T12:00:00Z" }] };
  // GitHub's Stacks REST API as gh stack reads it: no stack numbered like a PR (404), and the stack of a PR
  const notFound = () => { throw new Error("gh api repos/x/stacks/7 failed: gh: Not Found (HTTP 404)"); };
  const remote = (prs: Array<{ number: number; head: string; ref?: string; state?: string; draft?: boolean; merged?: boolean }>, base = "main") =>
    JSON.stringify([{ number: 100, base: { ref: base }, pull_requests: prs.map((p) => ({ number: p.number, state: p.state ?? "open", draft: p.draft ?? false, merged_at: p.merged ? "2026-11-21T00:00:00Z" : null, head: { sha: p.head, ref: p.ref ?? `feat/${p.number}` } })) }]);
  const gate = async (args: string[], v: Record<string, unknown> | Error = view(), o: { local?: string; headNow?: string; stateNow?: string; app?: ReturnType<typeof appWith> } = {}) => {
    const calls: string[][] = [];
    const errs: string[] = [];
    let reads = 0;
    const code = await main(args, async (a) => {
      calls.push(a);
      if (a[0] === "api" && /\/stacks\/\d+$/.test(a[1]!)) return notFound();
      // the first read is the judgement's; a later one (just before the merge) sees headNow
      if (a[0] === "api" && a[1]!.includes("/stacks?")) return remote([{ number: 7, head: reads++ === 0 ? SHA : o.headNow ?? SHA }]);
      const live = liveAnswer(a, { 7: { head: o.headNow ?? SHA, base: "main", state: o.stateNow } });
      if (live) return live;
      if (a[0] === "pr" && a[1] === "view") {
        if (v instanceof Error) throw v;
        return JSON.stringify(v);
      }
      if (a[0] === "repo" || a.includes(".default_branch")) return "main\n";
      if (a[0] === "pr" && a[1] === "list") return "[]";
      if (a[0] === "pr" || a[0] === "stack") return "";
      return JSON.stringify(a[1]?.includes("/actions/runs") ? (runs) : {});
    }, () => {}, (e) => errs.push(e), () => o.local ?? REPO, undefined, undefined, o.app ?? reviewed({ 7: SHA }));
    return { code, merges: calls.filter((a) => (a[0] === "pr" && a[1] === "merge") || a[0] === "stack"), errs };
  };

  test("--merge on verdict merge calls gh pr merge once, with the repository", async () => {
    const r = await gate(["7", "--merge", "--repo", "acme/lib"]);
    expect(r.code).toBe(0);
    expect(r.merges).toEqual([["pr", "merge", "7", "-R", "acme/lib", "--rebase", "--delete-branch", "--match-head-commit", SHA]]);
  });

  test("--merge: a merge state that is not the judged one is judged again at the state GitHub has now and stops; a limit on that read is exit 2 with the time and no merge", async () => {
    // CLEAN → BLOCKED: the verdict is made again and stops
    expect(await gate(["7", "--merge"], view(), { stateNow: "BLOCKED" })).toMatchObject({ code: 1, merges: [] });
    // the limit: `pr merge` is not called, and the message says what was judged and when GitHub takes reads again
    const errs: string[] = [];
    const code = await main(["7", "--merge"], async (a) => {
      if (a[0] === "api" && a[1] === "graphql" && a.some((x) => x.includes("defaultBranchRef"))) throw new Error("gh api failed: GraphQL: API rate limit already exceeded (HTTP 403)");
      if (a[0] === "api" && a[1] === "rate_limit") return "1790000000\n";
      if (a[0] === "pr" && a[1] === "view") return JSON.stringify(view());
      if (a[0] === "pr" && a[1] === "merge") throw new Error("pr merge must not be called");
      return JSON.stringify(a[1]?.includes("/actions/runs") ? runs : {});
    }, () => {}, (e) => errs.push(e), () => REPO, undefined, undefined, reviewed({ 7: SHA }));
    expect(code).toBe(2);
    expect(errs).toEqual([`判定は merge。GitHub の上限の待ち（${new Date(1790000000_000).toISOString()} まで）のためマージしていない`]);
  });

  test("--merge of a direct branch without a main review marks the head, then merges", async () => {
    const calls: string[][] = [];
    const code = await main(["7", "--merge"], async (a) => {
      calls.push(a);
      const live = liveAnswer(a, { 7: { head: SHA, base: "main" } });
      if (live) return live;
      if (a[0] === "pr" && a[1] === "view") return JSON.stringify(view({ headRefName: "sb/direct-x", comments: [] }));
      if (a[0] === "pr" && a[1] === "list") return "[]";
      if (a[0] === "pr") return "";
      return JSON.stringify(a[1]?.includes("/actions/runs") ? runs : {});
    }, () => {}, () => {}, () => REPO, undefined, undefined, appWith([], { direct: [7] }));
    expect(code).toBe(0);
    expect(calls.filter((a) => a[0] === "pr" && (a[1] === "comment" || a[1] === "merge")).map((a) => a[1])).toEqual(["comment", "merge"]);
    expect(calls.find((a) => a[1] === "comment")![6]).toBe(`[merge-direct] ${SHA}`);
  });

  test("--merge-sync merges only the sync PR of the local main, with a Merge commit at the judged head", async () => {
    const ok = await gate(["7", "--merge-sync"], view({ headRefName: "sb/sync-main-abcdef0" }));
    expect(ok.code).toBe(0);
    expect(ok.merges).toEqual([["pr", "merge", "7", "-R", REPO, "--merge", "--delete-branch", "--match-head-commit", SHA]]);
    // any other branch is an ordinary PR: it goes in with --merge, not as a Merge commit; a verdict that is a stop merges nothing either way
    for (const branch of ["feat/x", "sb/sync-main-abcdef", "sb/sync-main-abcdef01", undefined]) {
      const r = await gate(["7", "--merge-sync"], view(branch ? { headRefName: branch } : {}));
      expect([branch, r.code, r.merges, r.errs]).toEqual([branch, 1, [], [expect.stringContaining("同期の PR ではない")]]);
    }
  });

  test("--merge-stack calls gh stack merge for the bottom PR of the working tree's repository at the judged head", async () => {
    const r = await gate(["7", "--merge-stack"]);
    expect(r.code).toBe(0);
    expect(r.merges).toEqual([["stack", "merge", "7", "--rebase", "-y"]]);
    // gh stack takes no -R: a --repo other than the working tree's origin would merge another repository's PR of that number
    expect(await gate(["7", "--merge-stack", "--repo", "acme/lib"])).toMatchObject({ code: 1, merges: [] });
    // a push after the judgement
    expect(await gate(["7", "--merge-stack"], view(), { headNow: "e".repeat(40) })).toMatchObject({ code: 1, merges: [] });
  });

  describe("merge-stack of a stack of three", () => {
    const HEADS: Record<number, string> = { 5: "5".repeat(40), 6: "6".repeat(40), 7: "7".repeat(40) };
    const BRANCH: Record<number, string> = { 5: "feat/a", 6: "feat/b", 7: "feat/c" };
    // `movedAt`: the stack read (0 = the judgement's) from which `moved` has its new head; `ownLags`: the stack keeps the old head, the PR has the new one
    type O = { gate?: number[]; dirty?: number; moved?: number; movedAt?: number; ownLags?: boolean; unreadable?: number; numbered?: boolean; stackBase?: string; draft?: number; merged?: number; inserted?: boolean; direct?: number; stacks?: number; rebased?: number; lastReadFails?: boolean; headReadFails?: boolean; repoReadFails?: boolean; retargeted?: number; stateNow?: Record<number, string> };
    const stack = async (args: string[], o: O = {}) => {
      const calls: string[][] = [];
      const out: string[] = [];
      let reads = 0;
      // a direct PR's branch is sb/direct-<n>, and the PR above it is based on that branch
      const branchOf = (p: number) => o.direct === p ? `sb/direct-${p}` : BRANCH[p]!;
      const baseOf = (p: number) => p === 5 || (o.merged === 5 && p === 6) ? "main" : branchOf(p - 1);
      const code = await main(args, async (a) => {
        calls.push(a);
        if (a[0] === "api" && /\/stacks\/\d+$/.test(a[1]!)) return o.numbered ? "{}" : notFound();
        if (a[0] === "api" && a[1]!.includes("/stacks?")) {
          if (o.stacks === 0) return "[]";
          const read = reads++;
          if (o.lastReadFails && read > 0) throw new Error("timeout");
          const later = read >= (o.movedAt ?? 1);
          // `moved` / `inserted` happen after the judgement's read, before the merge
          const prs = [5, 6, 7].map((p) => ({ number: p, head: later && o.moved === p && !o.ownLags ? "e".repeat(40) : HEADS[p]!, ref: BRANCH[p], draft: o.draft === p, merged: o.merged === p }));
          if (later && o.inserted) prs.splice(1, 0, { number: 9, head: "9".repeat(40), ref: "feat/x", draft: false, merged: false });
          return remote(prs, o.stackBase);
        }
        // the read just before the merge, all the PRs in one: the head the PR has, its base, its merge state
        if (a[0] === "api" && a[1] === "graphql" && a.some((x) => x.includes("defaultBranchRef"))) {
          if (o.repoReadFails || (o.headReadFails && reads > 0)) throw new Error("timeout");
          return liveAnswer(a, Object.fromEntries([5, 6, 7].map((pr) => [pr, { head: reads >= (o.movedAt ?? 1) && o.moved === pr ? "e".repeat(40) : HEADS[pr]!, base: reads > 0 && o.retargeted === pr ? "feat/other" : baseOf(pr), state: o.stateNow?.[pr] }])))!;
        }
        if (a[0] === "pr" && a[1] === "view") {
          const pr = Number(a[2]);
          if (o.rebased === pr) return JSON.stringify(view({ baseRefName: "feat/other", headRefName: branchOf(pr), headRefOid: HEADS[pr] }));
          if (o.unreadable === pr) throw new Error("network");
          // `gate`: the PRs that change the gate (their permission is asked)
          return JSON.stringify(view({ baseRefName: baseOf(pr), headRefName: branchOf(pr), headRefOid: HEADS[pr], ...(o.dirty === pr ? { mergeStateStatus: "DIRTY" } : {}), ...(o.gate?.includes(pr) ? { files: [{ path: "scripts/merge-gate.ts", additions: 1, deletions: 0, changeType: "MODIFIED" }] } : {}) }));
        }
        // the judgement reads the default branch by the REST api (not gh's GraphQL `repo view`); mergePr reads it again by `repo view`
        if (a.includes(".default_branch")) return "main\n";
        if (a[0] === "repo") return "main\n";
        if (a[0] === "pr" && a[1] === "list") return "[]";
        if (a[0] === "pr" || a[0] === "stack") return "";
        return JSON.stringify(a[1]?.includes("/actions/runs") ? runs : {});
      }, (s) => out.push(s), (e) => out.push("ERR " + e), () => REPO, undefined, undefined, appWith(Object.entries(HEADS).map(([pr, head]) => reviewJob(head, { pr: Number(pr), repo: REPO })), { direct: o.direct ? [o.direct] : [] }));
      const json = out.filter((l) => !l.startsWith("ERR ")).join("\n");
      return { code, calls, merges: calls.filter((a) => (a[0] === "pr" && a[1] === "merge") || a[0] === "stack"), json: json ? JSON.parse(json) : undefined };
    };
    const verdicts = (r: { json?: { stack: Array<{ pr: number; verdict: string }> } }) => r.json!.stack.map((x) => [x.pr, x.verdict]);

    test("naming the top judges all three at their heads and calls gh stack merge once, on the top", async () => {
      const r = await stack(["7", "--merge-stack"]);
      expect(r.code).toBe(0);
      expect(r.merges).toEqual([["stack", "merge", "7", "--rebase", "-y"]]);
      expect(r.json.verdict).toBe("merge");
      expect(verdicts(r)).toEqual([[5, "merge"], [6, "merge"], [7, "merge"]]);
    });

    test("one PR in the middle that stops: no merge, exit 1, all three are in the output", async () => {
      const r = await stack(["7", "--merge-stack"], { dirty: 6 });
      expect(r.code).toBe(1);
      expect(r.merges).toEqual([]);
      expect(r.json.verdict).toBe("stop");
      expect(verdicts(r)).toEqual([[5, "merge"], [6, "stop"], [7, "merge"]]);
    });

    test("a set gh stack would read otherwise is not judged (exit 2), no merge", async () => {
      // a lower PR that cannot be read; the number is also a stack's; no stack; a stack on another base; a draft below;
      // a PR whose own base is not the branch below it in the stack's order
      for (const o of [{ unreadable: 5 }, { numbered: true }, { stacks: 0 }, { stackBase: "release/x" }, { draft: 5 }, { rebased: 6 }, { rebased: 5 }] as O[]) {
        expect(await stack(["7", "--merge-stack"], o)).toMatchObject({ code: 2, merges: [] });
      }
    });

    test("a merged PR below is left out, as gh stack does", async () => {
      const r = await stack(["7", "--merge-stack"], { merged: 5 });
      expect(r.code).toBe(0);
      expect(verdicts(r)).toEqual([[6, "merge"], [7, "merge"]]);
    });

    test("the stack changed after the judgement (a head moved, a PR put in below): no merge", async () => {
      expect(await stack(["7", "--merge-stack"], { moved: 5 })).toMatchObject({ code: 1, merges: [] });
      expect(await stack(["7", "--merge-stack"], { moved: 7 })).toMatchObject({ code: 1, merges: [] });
      expect(await stack(["7", "--merge-stack"], { inserted: true })).toMatchObject({ code: 1, merges: [] });
      // the stack's copy of the head lags: the PR's own head is read too
      expect(await stack(["7", "--merge-stack"], { moved: 5, ownLags: true })).toMatchObject({ code: 1, merges: [] });
      // a change while the marks are posted: the read after the marks catches it
      expect(await stack(["7", "--merge-stack"], { direct: 5, moved: 6, movedAt: 2 })).toMatchObject({ code: 1, merges: [] });
      // a PR retargeted after the judgement, its head and the stack unchanged
      expect(await stack(["7", "--merge-stack"], { retargeted: 6 })).toMatchObject({ code: 1, merges: [] });
    });

    test("the stack cannot be read again just before the merge: not judged (exit 2), no merge", async () => {
      expect(await stack(["7", "--merge-stack"], { lastReadFails: true })).toMatchObject({ code: 2, merges: [] });
      expect(await stack(["7", "--merge-stack"], { headReadFails: true })).toMatchObject({ code: 2, merges: [] });
      expect(await stack(["7", "--merge-stack"], { repoReadFails: true })).toMatchObject({ code: 2, merges: [] });
    });

    test("gh stack merge gets GH_REPO pinned to the judged repository and no mark of the PR", async () => {
      const envs: Array<Record<string, string> | undefined> = [];
      await main(["7", "--merge-stack"], async (a, env) => {
        if (a[0] === "stack") envs.push(env);
        if (a[0] === "api" && /\/stacks\/\d+$/.test(a[1]!)) return notFound();
        if (a[0] === "api" && a[1]!.includes("/stacks?")) return remote([{ number: 7, head: SHA, ref: "feat/c" }]);
        const live = liveAnswer(a, { 7: { head: SHA, base: "main" } });
        if (live) return live;
        if (a[0] === "pr" && a[1] === "view") return JSON.stringify(view());
        if (a[0] === "repo" || a.includes(".default_branch")) return "main\n";
        if (a[0] === "pr" && a[1] === "list") return "[]";
        if (a[0] === "pr" || a[0] === "stack") return "";
        return JSON.stringify(a[1]?.includes("/actions/runs") ? runs : {});
      }, () => {}, () => {}, () => REPO, undefined, undefined, reviewed({ 7: SHA }));
      expect(envs).toEqual([{ GH_REPO: REPO }]);
    });

    test("a lower PR that skipped the main review gets its own [merge-direct] mark before the merge", async () => {
      const r = await stack(["7", "--merge-stack"], { direct: 5 });
      expect(r.code).toBe(0);
      const at = r.calls.findIndex((a) => a[1] === "comment");
      expect(r.calls[at]).toEqual(["pr", "comment", "5", "-R", REPO, "--body", `[merge-direct] ${HEADS[5]}`]);
      expect(r.calls.filter((a) => a[1] === "comment")).toHaveLength(1);
      expect(at).toBeLessThan(r.calls.findIndex((a) => a[0] === "stack"));
    });

    test("naming the bottom is the same one PR as before; naming the middle merges the two", async () => {
      const bottom = await stack(["5", "--merge-stack"]);
      expect(bottom.merges).toEqual([["stack", "merge", "5", "--rebase", "-y"]]);
      expect(bottom.json.verdict).toBe("merge");
      expect(bottom.json.stack).toBeUndefined();
      const middle = await stack(["6", "--merge-stack"]);
      expect(middle.merges).toEqual([["stack", "merge", "6", "--rebase", "-y"]]);
      expect(middle.json.stack.map((x: { pr: number }) => x.pr)).toEqual([5, 6]);
    });

    test("grant: a stack whose two PRs ask names both in the output, one fixed sentence to a line, bottom first, and the app reads both; none asks, no grant", async () => {
      const r = await stack(["7", "--merge-stack"], { gate: [5, 6] });
      expect(r.code).toBe(1);
      expect(r.json.grant).toBe("PR #5 をマージしてよい\nPR #6 をマージしてよい");
      expect(parseMergeGrants(r.json.grant)).toEqual([
        { kind: "answer", target: 5, repo: null },
        { kind: "answer", target: 6, repo: null },
      ]);
      expect((await stack(["7", "--merge-stack"])).json).not.toHaveProperty("grant");
    });

    test("without a merge flag the run judges the named PR alone, as before, and reads no stack", async () => {
      const r = await stack(["7"], { dirty: 5 });
      expect(r.code).toBe(0);
      expect(r.json.verdict).toBe("merge");
      expect(r.json.stack).toBeUndefined();
      expect(r.calls.some((a) => a[0] === "api" && a[1]!.includes("/stacks"))).toBe(false);
    });
  });

  test("stop (exit 1) and not judged (exit 2) do not merge; both flags at once are a usage error", async () => {
    expect(await gate(["7", "--merge"], view({ mergeStateStatus: "DIRTY" }))).toMatchObject({ code: 1, merges: [] });
    expect(await gate(["7", "--merge"], new Error("network"))).toMatchObject({ code: 2, merges: [] });
    expect(await gate(["7", "--merge"], view({ mergeStateStatus: "UNKNOWN" }))).toMatchObject({ code: 2, merges: [] });
    expect(await gate(["7", "--merge", "--merge-stack"])).toMatchObject({ code: 2, merges: [] });
  });

  test("--allow-large merges only with the app's grant of the head", async () => {
    const large = { files: [{ path: "src/auth/session.ts", additions: 1, deletions: 0, changeType: "MODIFIED" }] };
    // the app's records have the main review and the attacking review; the asked kind (security:words) has no record, so the person's grant is what it takes
    const records = (o: Parameters<typeof appWith>[1], attack = true) => appWith([reviewJob(SHA, { pr: 7, repo: REPO }), ...(attack ? [reviewJob(SHA, { pr: 7, repo: REPO, as: "attack" })] : [])], o);
    const go = (o: Parameters<typeof appWith>[1], args = ["7", "--merge", "--allow-large"], attack = true) => gate(args, view(large), { app: records(o, attack) });
    expect(await go({ granted: false })).toMatchObject({ code: 1, merges: [] });
    expect((await go({ granted: true })).merges).toHaveLength(1);
    // the attacking review is the app's job too, and the grant does not lift it
    expect(await go({ granted: true }, undefined, false)).toMatchObject({ code: 1, merges: [] });
    // the grant does nothing without the flag, and the judgement alone with it asks nothing more
    expect(await go({ granted: true }, ["7", "--merge"])).toMatchObject({ code: 1, merges: [] });
    expect(await go({ granted: true }, ["7", "--allow-large"])).toMatchObject({ code: 0, merges: [] });
  });

  test("a stop that asks carries the question in the output, from the PR's own title and body; a merge or a stop that asks nothing carries none", async () => {
    const body = "## 概要 / Summary\n\nマージ判定の読み方を変えた。\n\n## ゲートの変更\n\n- 指示のファイルでは止まらなくなる（緩くなる）\n\n## テスト\n\n- 秘密のメモ\n";
    const ask = { files: [{ path: "scripts/merge-gate.ts", additions: 1, deletions: 0, changeType: "MODIFIED" }] };
    const run = (v: Record<string, unknown>) => async (a: string[]) => {
      if (a[0] === "pr" && a[1] === "view") return JSON.stringify(a.includes("title,body,headRefOid") ? { title: "feat: gate reads less", body, headRefOid: (v as { headRefOid?: string }).headRefOid } : v);
      return JSON.stringify(a[1]?.includes("/actions/runs") ? runs : {});
    };
    const out = async (v: Record<string, unknown>, args = ["7"]) => {
      const lines: string[] = [];
      const code = await main(args, run(v), (l) => lines.push(l), () => {}, () => REPO, undefined, undefined, reviewed({ 7: SHA }, true));
      return { code, json: JSON.parse(lines.join("\n")) };
    };
    const asked = await out(view(ask));
    expect(asked.code).toBe(1);
    expect(asked.json.question).toBe([
      "PR #7 をマージしてよいか。マージ判定が、ゲート・ホスト・GitHub の権限などに触る変更として聞いている。",
      "Task の題が読めなかったので PR #7 の題: feat: gate reads less",
      "実装したこと: マージ判定の読み方を変えた。",
      "触れるもの:",
      "- マージ判定・許可・昇格の判定そのものを変える（security:gates）: scripts/merge-gate.ts",
      "何が変わるか（PR 本文の `## ゲートの変更`）:\n- 指示のファイルでは止まらなくなる（緩くなる）",
      "許可するなら、次の 1 文をそのまま返信する: PR #7 をマージしてよい",
    ].join("\n"));
    expect(asked.json.question).not.toContain("秘密のメモ");
    // a granted run that merges, and a PR that asks nothing, print no question
    expect((await out(view())).json).not.toHaveProperty("question");
    // a stop that asks nothing of the person (a failing CI only) prints no question either
    expect((await out(view({ mergeStateStatus: "DIRTY" }))).json).not.toHaveProperty("question");
  });

  test("the question is printed only while a person's permission is still asked: not after the recorded grant lifted it, and the prose is of the judged head", async () => {
    const body = "## 概要\n\n読み方を変えた。\n\n## ゲートの変更\n\n- 緩くなる\n";
    const ask = { files: [{ path: "scripts/merge-gate.ts", additions: 1, deletions: 0, changeType: "MODIFIED" }] };
    const records = (o: Parameters<typeof appWith>[1]) => appWith([reviewJob(SHA, { pr: 7, repo: REPO }), reviewJob(SHA, { pr: 7, repo: REPO, as: "attack" })], o);
    const out = async (v: Record<string, unknown>, o: { granted?: boolean; ci?: boolean; proseHead?: string }, args = ["7", "--allow-large"]) => {
      const lines: string[] = [];
      const run = async (a: string[]) => {
        if (a[0] === "pr" && a[1] === "view") return JSON.stringify(a.includes("title,body,headRefOid") ? { title: "feat: gate reads less", body, headRefOid: o.proseHead ?? SHA } : v);
        return JSON.stringify(a[1]?.includes("/actions/runs") ? (o.ci === false ? { workflow_runs: [] } : runs) : {});
      };
      const code = await main(args, run, (l) => lines.push(l), () => {}, () => REPO, undefined, undefined, records({ granted: o.granted }));
      return { code, json: JSON.parse(lines.join("\n")) };
    };
    // asked and not granted: the question is there
    expect((await out(view(ask), { granted: false })).json.question).toContain("PR #7 をマージしてよい");
    // granted, --allow-large lifts the ask, only the CI is missing: it is not a question for the person
    const waiting = await out(view(ask), { granted: true, ci: false });
    expect(waiting).toMatchObject({ code: 1, json: { verdict: "stop" } });
    expect(waiting.json.ask).toEqual(["security:gates"]);
    expect(waiting.json).not.toHaveProperty("question");
    // the prose read for another head is not paired with these facts: the question says it was not read
    const other = (await out(view(ask), { granted: false, proseHead: "f".repeat(40) })).json.question as string;
    expect(other).toContain("判定した head の PR 本文が読めなかった");
    expect(other).not.toContain("読み方を変えた");
    expect(other).not.toContain("feat: gate reads less");
  });

  test("grant: a stop that asks names its PR in one fixed sentence, which the app reads; a stop that asks nothing has no grant", async () => {
    const body = "## 概要\n\n読み方を変えた。\n\n## ゲートの変更\n\n- 緩くなる\n";
    const ask = { files: [{ path: "scripts/merge-gate.ts", additions: 1, deletions: 0, changeType: "MODIFIED" }] };
    const records = appWith([reviewJob(SHA, { pr: 7, repo: REPO }), reviewJob(SHA, { pr: 7, repo: REPO, as: "attack" })]);
    const out = async (v: Record<string, unknown>) => {
      const lines: string[] = [];
      const run = async (a: string[]) => {
        if (a[0] === "pr" && a[1] === "view") return JSON.stringify(a.includes("title,body,headRefOid") ? { title: "feat: gate reads less", body, headRefOid: SHA } : v);
        return JSON.stringify(a[1]?.includes("/actions/runs") ? runs : {});
      };
      const code = await main(["7", "--allow-large"], run, (l) => lines.push(l), () => {}, () => REPO, undefined, undefined, records);
      return { code, json: JSON.parse(lines.join("\n")) };
    };
    const asked = await out(view(ask));
    expect(asked.code).toBe(1);
    expect(asked.json.grant).toBe("PR #7 をマージしてよい");
    expect(parseMergeGrants(asked.json.grant)).toEqual([{ kind: "answer", target: 7, repo: null }]);
    expect((await out(view())).json).not.toHaveProperty("grant");
  });

  test("a failed merge is exit 1 with gh's first line", async () => {
    const errs: string[] = [];
    const code = await main(["7", "--merge"], async (a) => {
      if (a[0] === "pr" && a[1] === "merge") throw new Error("gh pr merge failed: not mergeable\nmore");
      const live = liveAnswer(a, { 7: { head: SHA, base: "main" } });
      if (live) return live;
      if (a[0] === "pr") return JSON.stringify(view());
      return JSON.stringify(a[1]?.includes("/actions/runs") ? runs : {});
    }, () => {}, (e) => errs.push(e), undefined, undefined, undefined, reviewed({ 7: SHA }));
    expect(code).toBe(1);
    expect(errs).toEqual(["マージできなかった: gh pr merge failed: not mergeable"]);
  });
});

describe("in a Task the gate is the app's job", () => {
  const ghNever = async (a: string[]): Promise<string> => { throw new Error(`gh must not be called in a Task: ${a.join(" ")}`); };
  /** The app's jobs API as `requestGate` reaches it: the request body is kept; the job runs for `polls` reads, then ends as `end`. */
  const jobsApp = (end: { status: string; exitCode: number | null; out?: string; summary?: string }, o: { polls?: number; post?: number; down?: boolean } = {}) => {
    const posts: unknown[] = [];
    const gets: string[] = [];
    const heads: Array<string | null> = [];
    let reads = 0;
    const fetch = (async (url: string, init?: RequestInit) => {
      if (o.down) throw new Error("connect ECONNREFUSED");
      const u = new URL(String(url));
      heads.push(new Headers(init?.headers).get("authorization"));
      if (init?.method === "POST") {
        posts.push(JSON.parse(String(init.body)));
        return o.post ? new Response("invalid discriminator", { status: o.post }) : Response.json({ id: 41 }, { status: 202 });
      }
      gets.push(u.pathname);
      const running = reads++ < (o.polls ?? 1);
      return Response.json({ job: { id: 41, status: running ? "running" : end.status, exitCode: running ? null : end.exitCode, summary: end.summary ?? null }, out: running ? "" : end.out ?? "" });
    }) as unknown as typeof globalThis.fetch;
    const tokenFile = join(mkdtempSync(join(tmpdir(), "merge-gate-jobs.")), "token");
    writeFileSync(tokenFile, "k\n");
    const env = { SWITCHBOARD_TASK_ID: "task_1", OPS_KIT_TASK_ID: "task_1", BACKLOG_URL: "http://app.test/api/backlog", BACKLOG_TOKEN_FILE: tokenFile, SWITCHBOARD_GATE_POLL_MS: "1", SWITCHBOARD_GATE_WAIT_MS: "300" } as Record<string, string | undefined>;
    return { posts, gets, heads, env, fetch };
  };
  const go = async (args: string[], app: ReturnType<typeof jobsApp>, env: Record<string, string | undefined> = {}) => {
    const out: string[] = [];
    const errs: string[] = [];
    const code = await main(args, ghNever, (l) => out.push(l), (e) => errs.push(e), () => { throw new Error("no clone here"); }, undefined, "/work/task", { env: { ...app.env, ...env }, fetch: app.fetch });
    return { code, out, errs };
  };

  test("in a Task the gate asks the app and prints its judgement; the app out of reach is exit 2", async () => {
    // the verdict is the app's: gh is never called here, the request is the PR's number and the flags, and the job's output is printed as it is
    const verdict = JSON.stringify({ verdict: "merge", impact: "small", reasons: [], ask: [], recheck: [] }, null, 2);
    const merged = jobsApp({ status: "pass", exitCode: 0, out: `${verdict}\n` });
    expect(await go(["7", "--merge", "--allow-large"], merged)).toEqual({ code: 0, out: [verdict], errs: [] });
    expect(merged.posts).toEqual([{ kind: "gate", taskId: "task_1", cwd: "/work/task", pr: 7, allowLarge: true, merge: "merge" }]);
    // it was read until the job ended, with the app's key
    expect(merged.gets).toEqual(["/api/jobs/41", "/api/jobs/41"]);
    expect(new Set(merged.heads)).toEqual(new Set(["Bearer k"]));
    // a stop is the job's exit 1 and its output; the shapes of the other forms
    const stop = jobsApp({ status: "fail", exitCode: 1, out: '{"verdict":"stop"}', summary: "fail（終了コード 1）" });
    expect(await go(["--change", "3"], stop)).toMatchObject({ code: 1, out: ['{"verdict":"stop"}'] });
    expect(stop.posts).toEqual([{ kind: "gate", taskId: "task_1", cwd: "/work/task", pr: 3, change: true }]);
    const other = jobsApp({ status: "pass", exitCode: 0 });
    await go(["9", "--repo", "acme/app", "--merge-stack"], other);
    await go(["9", "--scope"], other);
    await go(["9", "--viewpoints"], other);
    expect(other.posts).toEqual([{ kind: "gate", taskId: "task_1", cwd: "/work/task", pr: 9, repo: "acme/app", merge: "merge-stack" }, { kind: "gate", taskId: "task_1", cwd: "/work/task", pr: 9, scope: true }, { kind: "gate", taskId: "task_1", cwd: "/work/task", pr: 9, viewpoints: true }]);
    // not judged (exit 2), nothing printed as a verdict: the app not reached, a daemon that does not know the kind, a job that does not end in the wait or ends without its exit code
    expect(await go(["7"], jobsApp({ status: "pass", exitCode: 0 }, { down: true }))).toMatchObject({ code: 2, out: [], errs: [expect.stringContaining("判定できなかった")] });
    expect(await go(["7"], jobsApp({ status: "pass", exitCode: 0 }, { post: 400 }))).toMatchObject({ code: 2, errs: [expect.stringContaining("アプリが 400 を返した")] });
    expect(await go(["7"], jobsApp({ status: "pass", exitCode: 0 }, { polls: 100_000 }), { SWITCHBOARD_GATE_WAIT_MS: "30" })).toMatchObject({ code: 2, errs: [expect.stringContaining("終わらなかった")] });
    expect(await go(["7"], jobsApp({ status: "aborted", exitCode: null }))).toMatchObject({ code: 2, errs: [expect.stringContaining("終わりを残さずに止まった")] });
    // the Task's own address is needed; a form the gate does not take is not sent (--viewpoints with a merge mode too: a daemon that does not know the flag would drop it and merge)
    expect(await go(["7"], jobsApp({ status: "pass", exitCode: 0 }), { BACKLOG_URL: undefined })).toMatchObject({ code: 2 });
    const bad = jobsApp({ status: "pass", exitCode: 0 });
    for (const args of [[], ["x"], ["7", "8"], ["7", "--merge", "--merge-stack"], ["--change", "3", "4"], ["7", "--repo", "-x/y"], ["7", "--viewpoints", "--merge"], ["7", "--viewpoints", "--merge-stack"]]) expect([args, (await go(args, bad)).code]).toEqual([args, 2]);
    expect(bad.posts).toEqual([]);
  });
});

describe("merge-gate reads the stored backlog only through the kit's client", () => {
  test("neither file imports the daemon's database or the stored backlog's own code: the app's records come by the kit's client (a PR's values, its Issues, a local change)", async () => {
    for (const file of ["./merge-gate.ts", "./merge-gate-stored.ts"]) {
      const src = await Bun.file(new URL(file, import.meta.url)).text();
      const imports = [...src.matchAll(/^import .* from "([^"]+)"/gm)].map((m) => m[1]!);
      expect(imports.filter((i) => /packages\/core|db|sqlite|parallel-guard/.test(i) || (/backlog/.test(i) && i !== "../ops-kit/src/backlog-client.ts"))).toEqual([]);
      expect(src).not.toMatch(/bun:sqlite|switchboard\.db|readStoredBacklog|listBacklogRecords/);
    }
  });
});

describe("GitLab MR", () => {
  const HEAD = "1".repeat(40);
  const BASE = "2".repeat(40);
  const lab = { service: "gitlab", host: "gitlab.example.com", repository: "group/app" };
  const M = "projects/group%2Fapp/merge_requests/7";
  /** A fake GitLab MR: good to merge unless `over` says otherwise. */
  /** The MR's jobs in the app (repository: the project's path); the notes are only the answers' place. */
  const OF = { pr: 7, repo: "group/app" };
  function gitlab(over: { status?: string; pipeline?: { sha: string; status: string } | null; notes?: Array<{ body: string; created_at: string; author: number }>; jobs?: MergeRecordJob[]; files?: string[]; diffs?: unknown[]; merge?: number } = {}) {
    const calls: string[][] = [];
    const notes = over.notes ?? [];
    const jobs = over.jobs ?? [reviewJob(HEAD, OF)];
    const sh = async (cmd: string[]) => {
      calls.push(cmd);
      const p = cmd.at(-1)!.replace(/[?&]per_page=100&page=\d+$/, "");
      const answer = ((): unknown => {
        if (p === M) return { iid: 7, web_url: "u", state: "opened", source_branch: "sb/1-x", target_branch: "main", sha: HEAD, diff_refs: { base_sha: BASE, head_sha: HEAD, start_sha: BASE }, detailed_merge_status: over.status ?? "mergeable", head_pipeline: over.pipeline === undefined ? { sha: HEAD, status: "success" } : over.pipeline };
        if (p === `${M}/diffs`) return over.diffs ?? (over.files ?? ["src/a.ts"]).map((f) => ({ old_path: f, new_path: f, diff: "@@ -1 +1,2 @@\n-a\n+b\n+c\n" }));
        if (p === `${M}/commits`) return [{ authored_date: "2026-10-28T01:00:00Z" }];
        if (p === `${M}/notes?sort=asc&order_by=created_at`) return [...notes.map((n, k) => ({ id: k, body: n.body, created_at: n.created_at, system: false, author: { id: n.author } })), { id: 99, body: "added 1 commit", created_at: "2026-10-28T03:00:00Z", system: true, author: null }];
        if (p.startsWith("projects/group%2Fapp/members/all/")) return { access_level: p.endsWith("/1") ? 30 : 20 };
        if (p === "projects/group%2Fapp/repository/branches/main") return { commit: { id: BASE } };
        if (p === `${M}/merge`) {
          if (over.merge) throw new Error(`glab: error (HTTP ${over.merge})`);
          return { state: "merged" };
        }
        throw new Error(`fake GitLab: ${p}`);
      })();
      return JSON.stringify(answer);
    };
    const app = appWith(jobs);
    return { sh, calls, jobs, jobsOf: (async () => jobs) as JobsOf, backlog: { env: app.env, fetch: app.fetch } };
  }
  const readLab = (over: Parameters<typeof gitlab>[0] = {}, held?: Parameters<typeof readGitlabPr>[3]) => {
    const x = gitlab(over);
    return readGitlabPr(7, x.sh, lab, held, recordsOfJobs(x.jobsOf));
  };

  test("an MR whose head pipeline passed, reviewed (a recorded main review of the head), merges", async () => {
    const f = await readLab();
    expect(f).toMatchObject({ files: [{ path: "src/a.ts", additions: 2, deletions: 1 }], reviewed: true, checks: [{ name: "GitLab pipeline", conclusion: "SUCCESS" }], mergeState: "CLEAN", head: HEAD, base: "main" });
    expect(judge(f, { allowLarge: false })).toMatchObject({ verdict: "merge", impact: "small" });
  });

  test("a Task's judgement of an MR without the person's record asks for the sentence the app reads, by the MR's number", async () => {
    const x = gitlab({ files: ["src/auth/x.ts"], jobs: [reviewJob(HEAD, OF), reviewJob(HEAD, { ...OF, as: "attack" })] });
    const f = await readGitlabPr(7, x.sh, lab, undefined, async () => ({ jobs: x.jobs, granted: false, direct: false }));
    const j = judge(f, { allowLarge: true });
    expect(j.verdict).toBe("stop");
    const last = j.reasons.at(-1)!;
    expect(last).toContain("「PR #7 をマージしてよい」");
    expect(last).not.toContain("端末で --allow-large");
    expect(last).not.toContain("<n>");
    // the person's record of the MR's head lifts it, as it does a PR's
    const g = await readGitlabPr(7, x.sh, lab, undefined, async () => ({ jobs: x.jobs, granted: true, direct: false }));
    expect(judge(g, { allowLarge: true }).reasons.join("\n")).not.toContain("利用者の許可の記録が無い");
  });

  test("an old pipeline, a failed one, an open discussion (GitLab's own status), no recorded review of the head, or a status not mergeable stop it", async () => {
    const stop = async (over: Parameters<typeof gitlab>[0], reason: string) => {
      const j = judge(await readLab(over), { allowLarge: false });
      expect({ verdict: j.verdict, reasons: j.reasons.filter((r) => r.includes(reason)).length }).toEqual({ verdict: "stop", reasons: 1 });
    };
    await stop({ pipeline: { sha: "3".repeat(40), status: "success" } }, "CI のチェックが 1 つも無い");
    await stop({ pipeline: { sha: HEAD, status: "failed" } }, "GitLab pipeline が FAILED");
    await stop({ pipeline: { sha: HEAD, status: "running" } }, "GitLab pipeline が 未完了");
    await stop({ status: "discussions_not_resolved" }, "CLEAN でない: discussions_not_resolved");
    await stop({ jobs: [] }, "主レビュー");
    // a review of another head, one that did not pass, and a note that says it was a review
    await stop({ jobs: [reviewJob("3".repeat(40), OF)] }, "主レビュー");
    await stop({ jobs: [reviewJob(HEAD, { ...OF, status: "fail" })] }, "主レビュー");
    await stop({ jobs: [], notes: [{ body: "[codex] review\n\nok", created_at: "2026-10-28T02:00:00Z", author: 1 }] }, "主レビュー");
    await stop({ status: "conflict" }, "CLEAN でない: conflict");
    await stop({ status: "not_approved" }, "CLEAN でない: not_approved");
    // README.md counts as touched on GitLab (its Design rules section is not read there)
    await stop({ files: ["README.md"] }, "[再チェック design-rules] 責務");
    await expect(readLab({ status: "checking" })).rejects.toThrow("計算中");
    // a security file renamed away is asked as on GitHub (the old path counts)
    await stop({ diffs: [{ old_path: "src/auth.ts", new_path: "src/login.ts", diff: "" }] }, "[聞く] セキュリティ（security:words）: src/auth.ts");
    // a patch GitLab left out is no size: not judged
    await expect(readLab({ diffs: [{ old_path: "big.ts", new_path: "big.ts", diff: "", too_large: true }] })).rejects.toThrow("差分を GitLab が省いた（big.ts）");
  });

  test("without a pipeline of the head, the local pass of the head and the target's tip now is the CI; one of an older base is not", async () => {
    const review = reviewJob(HEAD, OF);
    const pass = (base: string, over: Partial<MergeRecordJob> = {}) => ciJob("pass", HEAD, base, undefined, { ...OF, ...over });
    const ok = await readLab({ pipeline: null, status: "ci_must_pass", jobs: [review, pass(BASE)] });
    expect(ok).toMatchObject({ checks: [{ name: expect.stringContaining("local-ci"), conclusion: "SUCCESS" }], localCi: true, mergeState: "UNSTABLE" });
    expect(judge(ok, { allowLarge: false }).verdict).toBe("merge");
    const old = await readLab({ pipeline: null, status: "ci_must_pass", jobs: [review, pass("4".repeat(40))] });
    expect(judge(old, { allowLarge: false }).reasons).toEqual(expect.arrayContaining(["CI のチェックが 1 つも無い", "mergeStateStatus が CLEAN でない: ci_must_pass"]));
    expect(old.localCiNote).toContain("base");
    // a pass comment is no CI: only the app's record is
    const comment = await readLab({ pipeline: null, status: "ci_must_pass", jobs: [review], notes: [{ body: `[local-ci] pass ${HEAD} base=${BASE}`, created_at: "2026-10-28T02:30:00Z", author: 1 }] });
    expect(comment.checks).toEqual([]);
  });

  test("the command judges the checkout's GitLab MR and merges it at the judged head only; --merge-stack is refused", async () => {
    const dir = require("node:fs").mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "merge-gate-lab-"));
    try {
      Bun.spawnSync(["git", "init", "-q", dir]);
      Bun.spawnSync(["git", "-C", dir, "remote", "add", "origin", "https://gitlab.example.com/group/app.git"]);
      require("node:fs").writeFileSync(`${dir}/ops.config.json`, JSON.stringify({ forge: { service: "gitlab", host: "gitlab.example.com", project: "group/app" } }));
      const noGh = async (a: string[]) => {
        throw new Error(`gh is not asked: ${a.join(" ")}`);
      };
      const quiet = () => undefined;
      const g = gitlab();
      expect(await main(["7", "--merge"], noGh, quiet, quiet, () => undefined, g.sh, dir, g.backlog)).toBe(0);
      const merged = g.calls.find((c) => c.at(-1) === `${M}/merge`)!;
      expect(merged.slice(4)).toEqual(["-X", "PUT", "-f", `sha=${HEAD}`, "-f", "should_remove_source_branch=true", `${M}/merge`]);
      // the head moved after the judgement: GitLab refuses (409) and nothing is merged
      expect(await main(["7", "--merge"], noGh, quiet, quiet, () => undefined, gitlab({ merge: 409 }).sh, dir, gitlab().backlog)).toBe(1);
      expect(await main(["7", "--merge"], noGh, quiet, quiet, () => undefined, gitlab({ status: "discussions_not_resolved" }).sh, dir, gitlab().backlog)).toBe(1);
      expect(await main(["7", "--merge-stack"], noGh, quiet, quiet, () => undefined, g.sh, dir, g.backlog)).toBe(2);
      expect(await main(["7"], noGh, quiet, quiet, () => undefined, gitlab({ status: "checking" }).sh, dir, gitlab().backlog)).toBe(2);
      // --scope on an MR prints the review material only: no judgement and no merge, even with --merge
      const scoped = gitlab();
      const out: string[] = [];
      expect(await main(["7", "--scope", "--merge"], noGh, (s) => out.push(s), quiet, () => undefined, scoped.sh, dir, scoped.backlog)).toBe(0);
      expect(scoped.calls.some((c) => c.at(-1) === `${M}/merge`)).toBe(false);
      expect(out.join("\n")).not.toContain("verdict");
      // grant: an MR that stops asking names its one fixed sentence in the output, as a PR does; one that asks nothing has none
      const asking = gitlab({ files: ["src/auth/x.ts"], jobs: [reviewJob(HEAD, OF), reviewJob(HEAD, { ...OF, as: "attack" })] });
      const asked: string[] = [];
      expect(await main(["7"], noGh, (s) => asked.push(s), quiet, () => undefined, asking.sh, dir, asking.backlog)).toBe(1);
      expect(JSON.parse(asked[0]!).grant).toBe("PR #7 をマージしてよい");
      const plain: string[] = [];
      expect(await main(["7"], noGh, (s) => plain.push(s), quiet, () => undefined, gitlab().sh, dir, gitlab().backlog)).toBe(0);
      expect(JSON.parse(plain[0]!)).not.toHaveProperty("grant");
    } finally {
      require("node:fs").rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("local change", () => {
  const BACKLOG = "http://app/api/backlog";
  /** The app's address and the stub key file: the records of the jobs are read from the same app. */
  const TOKEN = join(mkdtempSync(join(tmpdir(), "merge-gate-change-token.")), "token");
  writeFileSync(TOKEN, "k\n");
  const ENV = { BACKLOG_URL: BACKLOG, BACKLOG_TOKEN_FILE: TOKEN, BACKLOG_WORKSPACE: "ws_local" };
  /** A repository with no remote: main, and a branch sb/5-x of `lines` added lines in one commit dated 2026-01-01. */
  function repo(lines = 3) {
    const dir = mkdtempSync(join(tmpdir(), "merge-gate-change-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgSign=false", ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" } }).trim();
    git("init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.ts"), "a\n");
    git("add", "-A");
    git("commit", "-q", "-m", "a");
    git("checkout", "-q", "-b", "sb/5-x");
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "b.ts"), Array.from({ length: lines }, (_, i) => `b${i}\n`).join(""));
    git("add", "-A");
    git("commit", "-q", "-m", "b");
    git("checkout", "-q", "main");
    return { dir, git, tip: (b: string) => git("rev-parse", b) };
  }
  type Repo = ReturnType<typeof repo>;
  /** The app's jobs of change `#7` (`HEAD` stands for the change's head in the repository the test made). */
  const OF = { pr: 7, repo: "local:ws_local" };
  const REVIEW = reviewJob("HEAD", OF);
  const ATTACK = reviewJob("HEAD", { ...OF, as: "attack" });
  /** What a test gives the app: its jobs, and the change's comments (the answers). */
  type Item = MergeRecordJob | { body: string; createdAt: string };
  const isJob = (x: Item): x is MergeRecordJob => "kind" in x;
  /** The app's answers: the workspace list, and change `#7` with these comments and the tips of `r` now. */
  type Stored = { number: number; labels: string[]; body: string; parent: number | null };
  /** `github`: the workspace's Issues are GitHub's (`issues`, as last imported) and the change is numbered apart from them; `pr`: the PR it stands in for. */
  /** `granted` / `direct`: what the app records of the change's head and its Task; `records`: the app's own answer to the records call, instead. */
  type World = { github?: boolean; issues?: Stored[]; pr?: number; body?: string; granted?: boolean; direct?: boolean; workspace?: string; localChanges?: boolean; records?: (q: URLSearchParams) => { granted: boolean | null; direct: boolean } };
  function app(r: Repo, items: Item[], state = "OPEN", w: World = {}) {
    const comments = items.filter((x) => !isJob(x)) as { body: string; createdAt: string }[];
    const jobs = items.filter(isJob).map((j) => (j.head === "HEAD" ? { ...j, head: r.tip("sb/5-x") } : j));
    const calls: string[] = [];
    const asked: Array<Record<string, string>> = [];
    const posts: Array<{ path: string; body: unknown }> = [];
    const service = w.github ? "github" : "switchboard";
    const fetch = async (url: string, init?: RequestInit) => {
      const path = url.replace(BACKLOG, "").replace("http://app", "");
      if (init?.method === "POST") {
        posts.push({ path, body: JSON.parse(String(init.body)) });
        return new Response("{}");
      }
      calls.push(path);
      if (path.startsWith("/api/merge-records")) {
        const q = new URL(url).searchParams;
        asked.push(Object.fromEntries(q));
        return Response.json({ jobs, ...(w.records ? w.records(q) : { granted: q.has("taskId") && q.has("head") ? w.granted ?? false : null, direct: q.has("taskId") && w.direct === true }) });
      }
      const body = path === "/syncs"
        ? { syncs: [{ workspaceId: "ws_local", backlog: service, repository: w.github ? "acme/app" : "ws_local", syncedAt: 1, syncing: false, sync: { state: "synced", reason: null, pendingCount: 0 } }], items: [] }
        : path.startsWith("/records")
          ? { workspaceId: "ws_local", service, repository: w.github ? "acme/app" : "ws_local", project: { owner: "o", number: 0 }, fetchedAt: 1, top: [{ name: "src", dir: true }, { name: "a.ts", dir: false }], unread: [], pulls: [], comments: [], issues: (w.issues ?? []).map((i) => ({ title: "t", url: "", state: "OPEN", stateReason: null, subIssues: [], createdAt: "", updatedAt: "", closedAt: null, fields: null, ...i })) }
          : { workspaceId: w.workspace ?? "ws_local", issue: { number: 7, title: "変更", state, labels: [], milestone: null, parent: null, subIssues: [], body: w.body ?? "", url: "", change: { head: "sb/5-x", base: "main", mergeCommit: null, mergedAt: null, reviewedHead: null, pr: w.pr ?? null, reportedAt: null } }, changeRefs: { head: r.tip("sb/5-x"), base: r.tip("main") }, localChanges: w.localChanges === true, comments: comments.map((c, i) => ({ id: `sb:${i}`, ...c })), fields: null, fetchedAt: 1, localId: null, pending: 0, held: [], sync: { state: "synced", reason: null, lastSuccessfulSync: 1 } };
      return new Response(JSON.stringify(body));
    };
    return { fetch, calls, posts, asked };
  }
  /** main --change 7 in `r` with gh failing the test if called. */
  async function gate(r: Repo, items: Item[], extra: string[] = [], state = "OPEN", w: World = {}) {
    const a = app(r, items, state, w);
    const out: string[] = [];
    const err: string[] = [];
    const ghCalls: string[][] = [];
    const run = async (args: string[]) => { ghCalls.push(args); throw new Error("gh called"); };
    const code = await main(["--change", "7", ...extra], run, (s) => out.push(s), (s) => err.push(s), () => undefined, async () => { throw new Error("glab called"); }, r.dir, { env: { ...ENV, OPS_KIT_TASK_ID: "task_1" }, fetch: a.fetch });
    expect(ghCalls).toEqual([]);
    return { code, j: out.length ? JSON.parse(out.join("\n")) : null, err: err.join("\n"), calls: a.calls, posts: a.posts, asked: a.asked };
  }
  const pass = (r: Repo, outcome: "pass" | "fail" = "pass") => ciJob(outcome, r.tip("sb/5-x"), r.tip("main"), undefined, OF);
  const fail = (r: Repo) => pass(r, "fail");
  const repos: Repo[] = [];
  const fresh = (lines?: number) => {
    const r = repo(lines);
    repos.push(r);
    return r;
  };
  afterAll(() => { for (const r of repos) rmSync(r.dir, { recursive: true, force: true }); });

  test("(a) reviewed and a local-ci pass of the head and base now: merge, read from the app and git only", async () => {
    const r = fresh();
    const g = await gate(r, [REVIEW, pass(r)]);
    expect(g.code).toBe(0);
    expect(g.j).toEqual({ verdict: "merge", impact: "small", reasons: [], ask: [], recheck: [] });
    // read as a change (never the Issue of the same number), and the workspace's stored Issues for the Task-scope check
    expect(g.calls).toEqual(["/syncs", "/7?workspaceId=ws_local&change=1", "/records?workspaceId=ws_local", "/api/merge-records?repo=local%3Aws_local&pr=7&taskId=task_1&head=" + r.tip("sb/5-x")]);
  });

  test("(b) a commit after the review: the review of the older head is no review of this one", async () => {
    const r = fresh();
    const reviewed = reviewJob(r.tip("sb/5-x"), OF);
    r.git("checkout", "-q", "sb/5-x");
    writeFileSync(join(r.dir, "src", "c.ts"), "c\n");
    r.git("add", "-A");
    execFileSync("git", ["-C", r.dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "c"], { env: { ...process.env, GIT_AUTHOR_DATE: "2026-01-05T00:00:00Z" } });
    r.git("checkout", "-q", "main");
    const g = await gate(r, [reviewed, pass(r)]);
    expect(g.code).toBe(1);
    expect(g.j.reasons).toEqual([expect.stringContaining("主レビューの仕事の記録が無い")]);
  });

  test("(c) a pass of an older base: no CI, with the note", async () => {
    const r = fresh();
    const old = pass(r);
    writeFileSync(join(r.dir, "z.ts"), "z\n");
    r.git("add", "-A");
    r.git("commit", "-q", "-m", "z");
    const g = await gate(r, [REVIEW, old]);
    expect(g.code).toBe(1);
    expect(g.j.reasons).toEqual(["CI のチェックが 1 つも無い", expect.stringMatching(/^local-ci の pass の base（[0-9a-f]{7}）が今の base の先端（[0-9a-f]{7}）でない/)]);
    // none at all: no note
    const none = await gate(r, [REVIEW]);
    expect(none.j.reasons).toEqual(["CI のチェックが 1 つも無い"]);
  });

  test("(c') a fail after the pass does not count the pass", async () => {
    const r = fresh();
    const g = await gate(r, [REVIEW, pass(r), fail(r)]);
    expect(g.j.reasons).toEqual(["CI のチェックが 1 つも無い", "local-ci の最新が fail"]);
  });

  test("(d) a conflict with the base's tip: DIRTY", async () => {
    const r = fresh();
    mkdirSync(join(r.dir, "src"));
    writeFileSync(join(r.dir, "src", "b.ts"), "other\n");
    r.git("add", "-A");
    r.git("commit", "-q", "-m", "conflict");
    const g = await gate(r, [REVIEW, pass(r)]);
    expect(g.code).toBe(1);
    expect(g.j.reasons).toEqual(["mergeStateStatus が CLEAN でない: DIRTY"]);
  });

  test("(e) a closed change stops", async () => {
    const r = fresh();
    const g = await gate(r, [REVIEW, pass(r)], [], "CLOSED");
    expect(g.j.reasons).toEqual(["mergeStateStatus が CLEAN でない: CLOSED"]);
  });

  test("(f) over 300 lines: large, and merges with the review and the CI in place (size asks nothing and waits for no ruling)", async () => {
    const r = fresh(301);
    const g = await gate(r, [REVIEW, pass(r)]);
    expect(g.code).toBe(0);
    expect(g.j).toMatchObject({ verdict: "merge", impact: "large", ask: [], recheck: [], reasons: [] });
    // the main review is still what it takes: without it the change stops on that alone
    const unreviewed = await gate(r, [pass(r)]);
    expect(unreviewed.code).toBe(1);
    expect(unreviewed.j.reasons).toEqual([expect.stringContaining("主レビューの仕事の記録が無い")]);
  });

  test("localChanges: a branch on origin stops the gate only when the workspace does not keep the change itself (threadsUnknown)", async () => {
    const r = fresh();
    // the branch was pushed to origin (its remote-tracking ref)
    r.git("update-ref", "refs/remotes/origin/sb/5-x", r.tip("sb/5-x"));
    // the setting on: the change is kept here and no PR is made for it, so the origin branch is no reason to stop
    const kept = await gate(r, [REVIEW, pass(r)], [], "OPEN", { github: true, localChanges: true, body: CLOSES, issues: TASK("触る場所: `src/b.ts`") });
    expect(kept.j.reasons.join("\n")).not.toContain("origin に push 済み");
    expect(kept.code).toBe(0);
    // the setting off: a PR of it may exist that nothing stored has, so it stops
    const off = await gate(r, [REVIEW, pass(r)], [], "OPEN", { github: true, localChanges: false, body: CLOSES, issues: TASK("触る場所: `src/b.ts`") });
    expect(off.code).toBe(1);
    expect(off.j.reasons).toEqual([expect.stringContaining("origin に push 済み")]);
  });

  test("readChange instructions and limits", async () => {
    const r = fresh();
    const budget = (n: number) => JSON.stringify({ local: { journeys: { launch: { layoutCount: n } } }, exceptions: [] }, null, 2) + "\n";
    mkdirSync(join(r.dir, "scripts"));
    writeFileSync(join(r.dir, "scripts", "perf-budget.json"), budget(7));
    r.git("add", "-A");
    r.git("commit", "-q", "-m", "budget");
    r.git("checkout", "-q", "sb/5-x");
    r.git("rebase", "-q", "main");
    writeFileSync(join(r.dir, "scripts", "perf-budget.json"), budget(10));
    writeFileSync(join(r.dir, "CLAUDE.md"), "a rule\n");
    r.git("add", "-A");
    r.git("commit", "-q", "-m", "raise");
    r.git("checkout", "-q", "main");
    const g = await gate(r, [REVIEW, pass(r)]);
    expect(g.code).toBe(1);
    // CLAUDE.md asks nothing; the raised limit is still asked, and the instruction file beside other files is no mix
    expect(g.j.ask).toEqual(["limits"]);
    expect(g.j.recheck).toEqual([]);
    expect(g.j.reasons).toEqual(["[聞く] 検査の上限・許可リストを上げる: scripts/perf-budget.json local.journeys.launch.layoutCount: 7 → 10"]);
    expect(g.j.question).toContain("検査の上限・許可リストを上げる");
    // grant: the change that asks names its one fixed sentence, the one the question ends with
    expect(g.j.question).toEndWith(g.j.grant as string);
    expect(parseMergeGrants(g.j.grant as string)).toHaveLength(1);
    const lifted = await gate(r, [REVIEW, pass(r)], ["--allow-large"], "OPEN", { granted: true });
    expect(lifted.code).toBe(0);
    expect(lifted.j.reasons).toEqual([]);
  });

  describe("host files and renames, from git alone", () => {
    const HOST = ["#!/bin/sh", "set -eu", "cat > /etc/sudoers.d/x <<SUDO", "host ALL=(root) NOPASSWD: /usr/bin/true", "SUDO", "curl \"$U\" \\", "  --checksum \"$S\"", ""];
    const host = (at: number, ...add: string[]) => [...HOST.slice(0, at), ...add, ...HOST.slice(at)].join("\n");
    /** main has aws/host/bootstrap.sh and aws/auth.ts; the branch then does `change` in one commit. */
    async function changed(change: (dir: string, git: Repo["git"]) => void) {
      const r = fresh();
      mkdirSync(join(r.dir, "aws", "host"), { recursive: true });
      writeFileSync(join(r.dir, "aws", "host", "bootstrap.sh"), HOST.join("\n"));
      writeFileSync(join(r.dir, "aws", "auth.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n");
      r.git("add", "-A");
      r.git("commit", "-q", "-m", "host");
      r.git("checkout", "-q", "sb/5-x");
      r.git("merge", "-q", "--no-edit", "main");
      change(r.dir, r.git);
      r.git("add", "-A");
      r.git("commit", "-q", "-m", "change");
      r.git("checkout", "-q", "main");
      const g = await gate(r, [REVIEW, pass(r)]);
      return { ask: g.j.ask as string[], recheck: g.j.recheck as string[] };
    }
    const boot = (text: string) => (dir: string) => writeFileSync(join(dir, "aws", "host", "bootstrap.sh"), text);

    test("a true comment edit of a host script is the recheck; a # line in its here-document or between continued lines is asked", async () => {
      expect(await changed(boot(host(2, "# why the file is written", "")))).toEqual({ ask: [], recheck: ["security:tests"] });
      expect(await changed(boot(host(4, "#includedir /home/host/x")))).toEqual({ ask: ["security:host"], recheck: [] });
      expect(await changed(boot(host(6, "# note")))).toEqual({ ask: ["security:host"], recheck: [] });
      expect(await changed(boot(host(6, "")))).toEqual({ ask: ["security:host"], recheck: [] });
    });

    test("a mode change with a comment edit is asked", async () => {
      expect(await changed((dir) => {
        boot(host(2, "# why the file is written"))(dir);
        chmodSync(join(dir, "aws", "host", "bootstrap.sh"), 0o755);
      })).toEqual({ ask: ["security:host"], recheck: [] });
    });

    test("an instruction file under a non-ASCII directory is read by its plain path, not git's quoted one", async () => {
      const r = fresh();
      r.git("checkout", "-q", "sb/5-x");
      mkdirSync(join(r.dir, "文書"));
      writeFileSync(join(r.dir, "文書", "CLAUDE.md"), "a rule\n");
      r.git("add", "-A");
      r.git("commit", "-q", "-m", "rules");
      r.git("checkout", "-q", "main");
      const g = await gate(r, [REVIEW, pass(r)]);
      // read by its plain path it is an instruction file: large (the main review is asked for), and asks nothing
      expect(g.j).toMatchObject({ impact: "large", ask: [], verdict: "merge" });
    });

    test("CLAUDE.md renamed out of an instruction path asks nothing and is no mix, as on GitHub", async () => {
      const r = fresh();
      writeFileSync(join(r.dir, "CLAUDE.md"), "a rule\n");
      r.git("add", "-A");
      r.git("commit", "-q", "-m", "rules");
      r.git("checkout", "-q", "sb/5-x");
      r.git("merge", "-q", "--no-edit", "main");
      mkdirSync(join(r.dir, "docs"));
      r.git("mv", "CLAUDE.md", "docs/old-rules.md");
      r.git("commit", "-q", "-m", "move");
      r.git("checkout", "-q", "main");
      const g = await gate(r, [REVIEW, pass(r)]);
      expect(g.j.ask).toEqual([]);
      expect(g.j.reasons.some((r: string) => r.startsWith("[聞く]") || r.startsWith("[分ける]"))).toBe(false);
    });

    test("product code renamed into a fixture path is asked by its old path (a rename is a file removed and a file added)", async () => {
      expect(await changed((dir, git) => {
        mkdirSync(join(dir, "aws", "fixtures"));
        git("mv", "aws/auth.ts", "aws/fixtures/auth.ts");
      })).toEqual({ ask: ["security:words"], recheck: ["security:tests"] });
      // a test alone is the recheck
      expect(await changed((dir) => writeFileSync(join(dir, "aws", "auth.test.ts"), "x\n"))).toEqual({ ask: [], recheck: ["security:tests"] });
    });
  });

  // A change of a GitHub workspace made while GitHub could not be used: every stop a PR gets, it gets — from the app's stored
  // Issues and git alone.
  const TASK = (body: string): Stored[] => [{ number: 4, labels: ["type:pbi"], body: "", parent: null }, { number: 5, labels: ["type:task"], body, parent: 4 }, { number: 6, labels: ["type:task"], body: "触る場所: `a.ts`", parent: 4 }];
  const CLOSES = "Closes #5";

  test("github workspace (a): reviewed, a local-ci pass, the Task names the files: merge", async () => {
    const r = fresh();
    const g = await gate(r, [REVIEW, pass(r)], [], "OPEN", { github: true, body: CLOSES, issues: TASK("触る場所: `src/b.ts`") });
    expect([g.code, g.j.verdict, g.j.reasons]).toEqual([0, "merge", []]);
  });

  test("github workspace (b): a file the Task does not name does not stop, as a PR's does not, and nothing is kept for the Task", async () => {
    const r = fresh();
    r.git("checkout", "-q", "sb/5-x");
    writeFileSync(join(r.dir, "a.ts"), "a\nmore\n");
    r.git("add", "-A");
    r.git("commit", "-q", "-m", "outside");
    r.git("checkout", "-q", "main");
    const g = await gate(r, [REVIEW, pass(r)], [], "OPEN", { github: true, body: CLOSES, issues: TASK("触る場所: `src/b.ts`") });
    expect(g.code).toBe(0);
    expect(g.j.reasons).toEqual([]);
    expect(g.j.notes).toEqual(["Task #5 の名指しの外: a.ts（Task #6 が名指し）"]);
    expect(g.posts).toEqual([]);
    // --change <n> --scope prints the same list as the review material, not a judgement
    const a = app(r, [REVIEW, pass(r)], "OPEN", { github: true, body: CLOSES, issues: TASK("触る場所: `src/b.ts`") });
    const out: string[] = [];
    const fail = async () => { throw new Error("gh or glab called"); };
    expect(await main(["--change", "7", "--scope"], fail, (s) => out.push(s), () => undefined, () => undefined, fail, r.dir, { env: ENV, fetch: a.fetch })).toBe(0);
    expect(out.join("\n")).toContain("a.ts（Task #6 が名指し）");
    expect(out.join("\n")).not.toContain("verdict");
  });

  test("github workspace (c): no review, no local-ci, a pass of an older head, a conflict — each stops", async () => {
    const r = fresh();
    const w = { github: true, body: CLOSES, issues: TASK("触る場所: `src/`") };
    expect((await gate(r, [pass(r)], [], "OPEN", w)).j.reasons).toEqual([expect.stringContaining("主レビューの仕事の記録が無い")]);
    expect((await gate(r, [REVIEW], [], "OPEN", w)).j.reasons).toEqual(["CI のチェックが 1 つも無い"]);
    const old = ciJob("pass", "a".repeat(40), r.tip("main"), undefined, OF);
    expect((await gate(r, [REVIEW, old], [], "OPEN", w)).j.reasons).toEqual(["CI のチェックが 1 つも無い", expect.stringContaining("今の head")]);
    expect((await gate(r, [REVIEW, fail(r)], [], "OPEN", w)).code).toBe(1);
    writeFileSync(join(r.dir, "src-conflict"), "x");
    mkdirSync(join(r.dir, "src"), { recursive: true });
    writeFileSync(join(r.dir, "src", "b.ts"), "other\n");
    r.git("add", "-A");
    r.git("commit", "-q", "-m", "main moved");
    const dirty = await gate(r, [REVIEW, pass(r)], [], "OPEN", w);
    expect(dirty.code).toBe(1);
    expect(dirty.j.reasons).toContain("mergeStateStatus が CLEAN でない: DIRTY");
  });

  test("github workspace (d): a gate file asks the person, and --allow-large without the person's yes does not lift it", async () => {
    const r = fresh();
    r.git("checkout", "-q", "sb/5-x");
    mkdirSync(join(r.dir, "scripts"));
    writeFileSync(join(r.dir, "scripts", "merge-gate.ts"), "x\n");
    r.git("add", "-A");
    r.git("commit", "-q", "-m", "gate");
    r.git("checkout", "-q", "main");
    const w = { github: true, body: CLOSES, issues: TASK("触る場所: `src/b.ts`、`scripts/merge-gate.ts`") };
    const g = await gate(r, [REVIEW, ATTACK, pass(r)], [], "OPEN", w);
    expect(g.code).toBe(1);
    expect(g.j).toMatchObject({ impact: "large", ask: ["security:gates"], reasons: [expect.stringMatching(/^\[聞く\] セキュリティ（security:gates）: scripts\/merge-gate\.ts/)] });
    const forced = await gate(r, [REVIEW, pass(r)], ["--allow-large"], "OPEN", w);
    expect(forced.code).toBe(1);
    expect(forced.j.reasons.join("\n")).toContain("利用者の許可の記録が無い: security:gates（Task の会話で利用者が「変更 L7 をマージしてよい」と認めると");
  });

  test("--change: the person's grant of the change's head lifts the ask", async () => {
    const r = fresh();
    r.git("checkout", "-q", "sb/5-x");
    mkdirSync(join(r.dir, "scripts"));
    writeFileSync(join(r.dir, "scripts", "merge-gate.ts"), "x\n");
    r.git("add", "-A");
    r.git("commit", "-q", "-m", "gate");
    r.git("checkout", "-q", "main");
    const items = [REVIEW, ATTACK, pass(r)];
    const w = { github: true, body: CLOSES, issues: TASK("触る場所: `src/b.ts`、`scripts/merge-gate.ts`") };
    // without the record the ask stays; with the app's grant of the change's head it is lifted, the flag still being the person's
    const stop = await gate(r, items, ["--allow-large"], "OPEN", { ...w, granted: false });
    expect(stop.code).toBe(1);
    expect(stop.j.reasons.at(-1)).toContain("「変更 L7 をマージしてよい」");
    const lifted = await gate(r, items, ["--allow-large"], "OPEN", { ...w, granted: true });
    expect([lifted.code, lifted.j.verdict, lifted.j.reasons]).toEqual([0, "merge", []]);
    expect((await gate(r, items, [], "OPEN", { ...w, granted: true })).code).toBe(1);
    // the app is asked for the change under the workspace's key (lower case), by the Task, at the branch's tip now
    expect(lifted.asked).toEqual([{ repo: "local:ws_local", pr: "7", taskId: "task_1", head: r.tip("sb/5-x") }]);
  });

  test("--change: the key the gate asks with is the key the person's sentence is recorded under (a workspace id in mixed case, the head the branch has)", async () => {
    const r = fresh();
    r.git("checkout", "-q", "sb/5-x");
    mkdirSync(join(r.dir, "scripts"));
    writeFileSync(join(r.dir, "scripts", "merge-gate.ts"), "x\n");
    r.git("add", "-A");
    r.git("commit", "-q", "-m", "gate");
    r.git("checkout", "-q", "main");
    const tip = r.tip("sb/5-x");
    // the writing side as the app has it: the reply's sentence of a Task of the workspace goes through `noteMergeGrant` into the database
    const dir = mkdtempSync(join(tmpdir(), "merge-gate-grant-db."));
    const db = new Db(join(dir, "switchboard.db"));
    const WS = "ws_Local";
    const task = { id: "task_1", cwd: r.dir, workspaceId: WS };
    const sc = { db: { getTask: () => task, recordMergeGrants: (...a: Parameters<Db["recordMergeGrants"]>) => db.recordMergeGrants(...a), recordMergeGrant: (...a: Parameters<Db["recordMergeGrant"]>) => db.recordMergeGrant(...a) }, originRepoOf: () => null, opts: {}, grantHeadOf: async () => { throw new Error("read the head again"); } } as unknown as Parameters<typeof noteMergeGrant>[0];
    const w = { github: true, body: CLOSES, issues: TASK("触る場所: `src/b.ts`、`scripts/merge-gate.ts`"), workspace: WS };
    // the reading side: the app's records call, answered from the same database
    const records = (q: URLSearchParams) => {
      const { granted, direct } = mergeRecordsOf(db, { repo: q.get("repo")!, prs: q.getAll("pr").map(Number), taskId: q.get("taskId") ?? undefined, head: q.get("head") ?? undefined });
      return { granted, direct };
    };
    try {
      const items = [REVIEW, ATTACK, pass(r)];
      const before = await gate(r, items, ["--allow-large"], "OPEN", { ...w, records });
      expect(before.code).toBe(1);
      await noteMergeGrant(sc, "task_1", "変更 L7 をマージしてよい", { via: "screen", heads: { [grantHeadKey(changeRepoOf(WS), 7)]: tip } });
      const after = await gate(r, items, ["--allow-large"], "OPEN", { ...w, records });
      expect([after.code, after.j.verdict]).toEqual([0, "merge"]);
      // a grant is of one head: a read at another head finds none
      expect((await gate(r, items, ["--allow-large"], "OPEN", { ...w, records: (q) => records(new URLSearchParams([...q].map(([k, v]) => [k, k === "head" ? "e".repeat(40) : v]))) })).code).toBe(1);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("attack is required for a local change too", async () => {
    const r = fresh();
    r.git("checkout", "-q", "sb/5-x");
    mkdirSync(join(r.dir, "scripts"));
    writeFileSync(join(r.dir, "scripts", "promote.ts"), "x\n");
    r.git("add", "-A");
    r.git("commit", "-q", "-m", "promote");
    r.git("checkout", "-q", "main");
    const w = { github: true, body: CLOSES, issues: TASK("触る場所: `src/b.ts`、`scripts/promote.ts`") };
    const without = await gate(r, [REVIEW, pass(r)], [], "OPEN", w);
    expect(without.code).toBe(1);
    expect(without.j.attack).toEqual(["scripts/promote.ts"]);
    expect(without.j.reasons.join("\n")).toContain("攻める側のレビューの仕事の記録が無い: scripts/promote.ts");
    const withIt = await gate(r, [REVIEW, ATTACK, pass(r)], [], "OPEN", w);
    expect(withIt.j.reasons.join("\n")).not.toContain("攻める側のレビュー");
  });

  test("github workspace (e): a change that stands in for a PR is not merged here — its review threads cannot be read", async () => {
    const r = fresh();
    const g = await gate(r, [REVIEW, pass(r)], [], "OPEN", { github: true, pr: 77, body: CLOSES, issues: TASK("触る場所: `src/b.ts`") });
    expect(g.code).toBe(1);
    expect(g.j.reasons).toEqual([expect.stringContaining("PR #77 のレビュースレッドを読めない")]);
    // and --allow-large does not lift it: it is no large reason
    expect((await gate(r, [REVIEW, pass(r)], ["--allow-large"], "OPEN", { github: true, pr: 77, body: CLOSES, issues: TASK("触る場所: `src/b.ts`") })).code).toBe(1);
  });

  test("github workspace (f): the Issue the change closes is not stored, or the app's records cannot be read: not judged, never a pass", async () => {
    const r = fresh();
    const g = await gate(r, [REVIEW, pass(r)], [], "OPEN", { github: true, body: "Closes #99", issues: TASK("x") });
    expect([g.code, g.j]).toEqual([2, null]);
    expect(g.err).toContain("#99 が保存されていない");
    const a = app(r, [REVIEW, pass(r)], "OPEN", { github: true, body: CLOSES, issues: TASK("触る場所: `src/b.ts`") });
    const down = async (url: string, init?: RequestInit) => (url.includes("/records") ? new Response("{}", { status: 500 }) : a.fetch(url, init));
    const err: string[] = [];
    expect(await main(["--change", "7"], async () => { throw new Error("gh"); }, () => {}, (s) => err.push(s), () => undefined, async () => { throw new Error("glab"); }, r.dir, { env: ENV, fetch: down })).toBe(2);
    expect(err.join("")).toContain("判定できなかった");
  });

  test("not judged (2): not a change, a branch gone, a PR number or --repo or a merge mode with it", async () => {
    const r = fresh();
    for (const extra of [["12"], ["--repo", "a/b"], ["--merge"]]) expect((await gate(r, [REVIEW], extra)).code).toBe(2);
    const noChange = async (url: string) => new Response(JSON.stringify(url.endsWith("/api/backlog/syncs") ? { syncs: [{ workspaceId: "ws_local", backlog: "switchboard", repository: "ws_local", syncedAt: 1, syncing: false, sync: { state: "synced", reason: null, pendingCount: 0 } }], items: [] } : { issue: { number: 7, title: "x", state: "OPEN", labels: [], milestone: null, parent: null, subIssues: [], body: "", url: "" }, changeRefs: null, comments: [], fields: null, fetchedAt: 1, localId: null, pending: 0, sync: { state: "synced", reason: null, lastSuccessfulSync: 1 } }));
    const err: string[] = [];
    expect(await main(["--change", "7"], async () => { throw new Error("gh"); }, () => {}, (s) => err.push(s), () => undefined, async () => { throw new Error("glab"); }, r.dir, { env: ENV, fetch: noChange })).toBe(2);
    expect(err.join("")).toContain("#7 は変更ではない");
    // a branch gone: the app answers its tip as null
    const gone = async (url: string) => {
      const body = JSON.parse(await (await app(r, [REVIEW]).fetch(url)).text());
      if (body.changeRefs) body.changeRefs.head = null;
      return new Response(JSON.stringify(body));
    };
    const goneErr: string[] = [];
    expect(await main(["--change", "7"], async () => { throw new Error("gh"); }, () => {}, (s) => goneErr.push(s), () => undefined, async () => { throw new Error("glab"); }, r.dir, { env: ENV, fetch: gone })).toBe(2);
    expect(goneErr.join("")).toContain("#7 の枝が無い（sb/5-x）");
  });
});

describe("the question to the person (askQuestion)", () => {
  const body = [
    "<!-- template note -->",
    "## 概要 / Summary",
    "",
    "マージ判定が指示のファイルで止まらないようにした。",
    "二行目も同じ段落。",
    "",
    "二つ目の段落は載らない。",
    "",
    "## ゲートの変更",
    "",
    "- `[分ける]` の止まりが無くなる（緩くなる）",
    "",
    "```",
    "## 偽の見出し",
    "```",
    "",
    "## テスト",
    "",
    "- 本文のほかの節の中身",
  ].join("\n");
  const j = (ask: Array<(typeof ASK_KINDS)[number]>, askPaths: Record<string, string[]>) => ({ ask, askPaths }) as Parameters<typeof askQuestion>[0];

  test("with every part: the Task's title, what was implemented, what is touched by kind, what changes, and the sentence that grants", () => {
    expect(askQuestion(j(["security:gates"], { "security:gates": ["scripts/merge-gate.ts", "scripts/local-ci.ts"] }), { subject: "PR #12", taskTitle: "マージ判定の止まりを減らす", prTitle: "feat: less", body })).toBe([
      "PR #12 をマージしてよいか。マージ判定が、ゲート・ホスト・GitHub の権限などに触る変更として聞いている。",
      "Task: マージ判定の止まりを減らす",
      "実装したこと: マージ判定が指示のファイルで止まらないようにした。 二行目も同じ段落。",
      "触れるもの:",
      "- マージ判定・許可・昇格の判定そのものを変える（security:gates）: scripts/merge-gate.ts, scripts/local-ci.ts",
      "何が変わるか（PR 本文の `## ゲートの変更`）:\n- `[分ける]` の止まりが無くなる（緩くなる）\n\n```\n## 偽の見出し\n```",
      "許可するなら、次の 1 文をそのまま返信する: PR #12 をマージしてよい",
    ].join("\n"));
  });

  test("the section about what changes is missing: the question says so and does not make one up; the body outside the two sections never goes in", () => {
    const q = askQuestion(j(["security:host"], { "security:host": ["aws/host/x.sh"] }), { subject: "PR #3", taskTitle: "T", body: "## 概要\n\nホストを変えた。\n\n## テスト\n\n- 本文のほかの節の中身\n" });
    expect(q).toContain("ゲートの何が変わるかが PR 本文に書かれていない（`## ゲートの変更` の節が無いか、空）");
    expect(q).not.toContain("何が変わるか（PR 本文");
    expect(q).not.toContain("本文のほかの節の中身");
    expect(q).toContain("実装したこと: ホストを変えた。");
    // a section with only a comment in it is empty
    expect(askQuestion(j(["security:host"], { "security:host": ["aws/host/x.sh"] }), { subject: "PR #3", body: "## 概要\n\nx\n\n## ゲートの変更\n\n<!-- 書く -->\n" })).toContain("書かれていない");
    // no body read at all, no title at all
    const none = askQuestion(j(["security:github"], { "security:github": [".github/workflows/ci.yml"] }), { subject: "変更 L7" });
    expect(none).toContain("Task の題: 読めなかった");
    expect(none).toContain("実装したこと: 判定した head の PR 本文が読めなかった");
    expect(none).toContain("判定した head の PR 本文が読めなかったので分からない");
    expect(none.endsWith("許可するなら、次の 1 文をそのまま返信する: 変更 L7 をマージしてよい")).toBe(true);
  });

  test("several ask kinds: one line each in the kinds' order with its own meaning and paths", () => {
    const q = askQuestion(j(["security:words", "security:github", "security:gates", "security:host", "limits"], {
      "security:words": ["src/auth.ts"], "security:github": [".github/workflows/ci.yml"], "security:gates": ["scripts/merge-gate.ts"], "security:host": ["aws/host/a.sh"], limits: ["scripts/perf-budget.json x: 7 → 10"],
    }), { subject: "PR #1", taskTitle: "T", body: "## 概要\n\nx\n" });
    expect(q.split("\n").filter((l) => l.startsWith("- "))).toEqual([
      "- 認証・秘密・権限などの名前のファイルを変える（security:words）: src/auth.ts",
      "- GitHub の設定（ワークフロー・テンプレートなど）を変える（security:github）: .github/workflows/ci.yml",
      "- マージ判定・許可・昇格の判定そのものを変える（security:gates）: scripts/merge-gate.ts",
      "- 起動のたびに root で走るホストのスクリプトを変える（security:host）: aws/host/a.sh",
      "- 検査の上限・許可リストを上げる（limits）: scripts/perf-budget.json x: 7 → 10",
    ]);
  });

  test("a long summary is cut, and the Task's title is not swapped for the PR's when it is read", () => {
    const long = `## 概要\n\n${"あ".repeat(500)}\n`;
    const q = askQuestion(j(["limits"], { limits: ["x"] }), { subject: "PR #1", taskTitle: "T", prTitle: "P", body: long });
    expect(q).toContain(`実装したこと: ${"あ".repeat(300)}…`);
    expect(q).toContain("Task: T");
    expect(q).not.toContain("P\n");
  });

  test("bodySection: the section under the heading up to the next heading; code fences and comments are no headings; none = empty", () => {
    expect(bodySection(body, "ゲートの変更")).toContain("止まりが無くなる");
    expect(bodySection(body, "ゲートの変更")).not.toContain("テスト");
    expect(bodySection("## A\nx", "ゲートの変更")).toBe("");
    expect(bodySection("## ゲートの変更 / Gate\ny\n## B\nz", "ゲートの変更")).toBe("y");
    // the whole name: a heading that only starts with it is another section, the bilingual suffix form and trailing blanks are the same one
    expect(bodySection("## ゲートの変更点の一覧\nx\n## B\nz", "ゲートの変更")).toBe("");
    expect(bodySection("## ゲートの変更点の一覧\nx\n## ゲートの変更\ny", "ゲートの変更")).toBe("y");
    expect(bodySection("## ゲートの変更  \ny", "ゲートの変更")).toBe("y");
    expect(bodySection("## 概要 / Summary\ny", "概要")).toBe("y");
  });
});

describe("ask and recheck kinds", () => {
  test("the kinds asked of the user and the kinds lifted by a ruling: the gate, the host, GitHub's permissions, the secret words and the raised limits are asked", () => {
    // security:lockfile is in neither list: the attacking review reads it, nothing is asked or waited for
    expect(ASK_KINDS).toEqual(["security:words", "security:github", "security:gates", "security:host", "limits"]);
    expect(RECHECK_KINDS).toEqual(["security:docs", "security:tests", "security:gate-support", "responsibility", "rescue", "design-rules"]);
  });
});

describe("gate-paths", () => {
  const given = ["scripts/merge-gate.ts", "scripts/local-ci.ts", "ops-kit/bin/gh", "rescue/x.ts", "ops-kit/bin/", "packages/core/src/promotion.ts", "apps/web/src/a.ts", "docs/x.md", "scripts/", "rescue/sub/", "docs/"];

  test("returns the gate's paths and the directories that hold one, not the others", () => {
    expect(gatePaths(given)).toEqual(["scripts/merge-gate.ts", "scripts/local-ci.ts", "ops-kit/bin/gh", "rescue/x.ts", "ops-kit/bin/", "packages/core/src/promotion.ts", "scripts/", "rescue/sub/"]);
  });

  test("the local merge's record and the Tasks it closes (core's change-tasks.ts) are the gate's as local-merge.ts is", () => {
    expect(gatePaths(["scripts/local-merge.ts", "packages/core/src/change-tasks.ts", "packages/core/src/change-diff.ts"])).toEqual(["scripts/local-merge.ts", "packages/core/src/change-tasks.ts"]);
  });

  test("main prints one path per line and exits 0, and refuses a PR number or another flag with the usage", async () => {
    const out: string[] = [];
    const errs: string[] = [];
    const run = async () => {
      throw new Error("gh must not be called");
    };
    const code = await main(["--gate-paths", "scripts/merge-gate.ts", "apps/web/src/a.ts"], run as never, (l) => out.push(l), (e) => errs.push(e));
    expect(code).toBe(0);
    expect(out).toEqual(["scripts/merge-gate.ts"]);
    for (const bad of [["--gate-paths", "12", "scripts/local-ci.ts"], ["12", "--gate-paths", "scripts/local-ci.ts"], ["--gate-paths", "scripts/local-ci.ts", "--merge"], ["--gate-paths"]]) {
      const e: string[] = [];
      expect(await main(bad, run as never, () => {}, (x) => e.push(x))).toBe(2);
      expect(e[0]).toContain("--gate-paths");
    }
  });
});
