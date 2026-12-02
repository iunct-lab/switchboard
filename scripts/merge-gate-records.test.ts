// test-reads: none
import { describe, expect, test } from "bun:test";
import type { MergeRecordJob } from "../ops-kit/src/merge-records";
import { attackedOf, ciAtTips, ciOf, isSha, openFindingsOf, rechecksOf, reviewedOf, type OpenFinding } from "./merge-gate-records";
import { arbiterResult, reviewResult } from "../packages/core/src/jobs";
import { stepsHash } from "./local-ci";

const HEAD = "a".repeat(40);
const OLD = "b".repeat(40);
const BASE = "c".repeat(40);
let seq = 0;
// each job starts after the one before it ended, as jobs asked one after another do
const job = (over: Partial<MergeRecordJob> = {}): MergeRecordJob => ({ id: ++seq, kind: "review", taskId: "t", pr: 1, runner: "claude", status: "pass", exitCode: 0, startedAt: seq * 10, endedAt: seq * 10 + 5, repo: "o/r", head: HEAD, base: null, as: null, kinds: [], result: { review: { findings: [], firstLine: "[claude] review" } }, ...over });
const finding = (severity: string) => ({ review: { findings: [{ severity, path: "", line: 0 }], firstLine: "x" } });
const ci = (outcome: "pass" | "fail", over: Partial<MergeRecordJob> = {}, hash?: string) => job({ kind: "local-ci", runner: null, head: HEAD, base: BASE, status: outcome, result: { ci: { outcome, ...(hash ? { stepsHash: hash } : {}) } }, ...over });
/** The PR's head is HEAD; a job at OLD counts only when the PR's commits are in it (here: only when `inOld`). */
const covers = (inOld = false) => async (h: string) => h === HEAD || (inOld && h === OLD);

describe("the main review", () => {
  test("a review job that passed and left its findings, as nothing or as the fallback for a usage limit, at the head", async () => {
    expect(await reviewedOf([job()], covers())).toBe(true);
    expect(await reviewedOf([job({ as: "fallback" })], covers())).toBe(true);
    // a finding of weight does not make it no review: whether it is still open is `openFindingsOf`'s
    expect(await reviewedOf([job({ result: finding("blocker") })], covers())).toBe(true);
  });

  test("another kind of review, a job that did not pass, one with no findings section, or one of another head is no main review", async () => {
    for (const j of [job({ as: "attack" }), job({ as: "recheck", kinds: ["size"] }), job({ as: "audit" }), job({ status: "fail" }), job({ status: "aborted" }), job({ status: "running" }), job({ result: null }), job({ result: { ci: { outcome: "pass" } } }), job({ head: null }), job({ head: OLD }), job({ kind: "local-ci" }), job({ kind: "recheck", kinds: ["migration"] })]) {
      expect([JSON.stringify(j), await reviewedOf([j], covers())]).toEqual([JSON.stringify(j), false]);
    }
    expect(await reviewedOf([], covers())).toBe(false);
  });

  test("a job of an older head counts when the PR's commits are in it (the head is asked of `covers` only when it differs)", async () => {
    expect(await reviewedOf([job({ head: OLD })], covers(true))).toBe(true);
    const asked: string[] = [];
    await reviewedOf([job()], async (h) => (asked.push(h), true));
    expect(asked).toEqual([HEAD]);
  });
});

describe("the attacking review", () => {
  test("only a review run as attack", async () => {
    expect(await attackedOf([job({ as: "attack" })], covers())).toBe(true);
    for (const j of [job(), job({ as: "fallback" }), job({ as: "attack", status: "fail" }), job({ as: "attack", result: null }), job({ as: "attack", head: OLD })]) expect(await attackedOf([j], covers())).toBe(false);
  });
});

describe("openFindingsOf", () => {
  const round = (findings: { severity: string; path?: string; line?: number; repeat?: boolean }[], over: Partial<MergeRecordJob> = {}) =>
    job({ result: { review: { findings: findings.map((f) => ({ path: "a.ts", line: 3, ...f })), firstLine: "x" } }, ...over });
  const pass = (over: Partial<MergeRecordJob> = {}) => job({ as: "arbiter", result: { review: { findings: [], firstLine: "a", rulings: { reviewerSide: [], missing: [], unreadable: [] } } }, ...over });
  const should = { severity: "should-fix" };
  const open = (p = "a.ts", l = 3, repeat = false): OpenFinding => ({ severity: "should-fix", path: p, line: l, repeat });

  test("reads the last round: blockers and should-fixes, not nits or questions", async () => {
    const old = round([should], { head: OLD });
    const newest = round([{ severity: "blocker", path: "b.ts", line: 9 }, should, { severity: "nit" }, { severity: "question" }]);
    expect(await openFindingsOf([old, newest], covers(true), "main")).toEqual([{ severity: "blocker", path: "b.ts", line: 9, repeat: false }, open()]);
    // the order of the list does not matter, the times do
    expect(await openFindingsOf([newest, old], covers(true), "main")).toHaveLength(2);
  });

  test("a later round at the same head with no findings leaves none; a new head no round has read keeps the last round's findings", async () => {
    expect(await openFindingsOf([round([should]), round([])], covers(), "main")).toEqual([]);
    // a newer head's round is the one read; an older round's finding is gone
    expect(await openFindingsOf([round([should], { head: OLD }), round([])], covers(true), "main")).toEqual([]);
    // the last round was at a head the PR's head is not (a commit since, on a direct PR that needs no new round): its finding stays
    expect(await openFindingsOf([round([should], { head: OLD })], covers(false), "main")).toEqual([open()]);
    expect(await openFindingsOf([], covers(), "main")).toEqual([]);
  });

  test("after is by time, not by the order of the request: a round or an arbiter that started before the round ended lifts nothing", async () => {
    const dirty = round([{ ...should, repeat: true }], { startedAt: 100, endedAt: 500 });
    // a clean round that ran at the same time: both stand
    expect(await openFindingsOf([dirty, round([], { startedAt: 200, endedAt: 300 })], covers(), "main")).toEqual([open("a.ts", 3, true)]);
    expect(await openFindingsOf([dirty, round([{ ...should, path: "b.ts" }], { startedAt: 200, endedAt: 600 })], covers(), "main")).toHaveLength(2);
    // an arbiter that started before the round ended could not read its repeat
    expect(await openFindingsOf([dirty, pass({ startedAt: 110, endedAt: 200 })], covers(), "main")).toEqual([open("a.ts", 3, true)]);
    expect(await openFindingsOf([dirty, pass({ startedAt: 500, endedAt: 600 })], covers(), "main")).toEqual([]);
    // a round still running (no end) is passed by nothing; one that started after the end replaces it
    expect(await openFindingsOf([round([should], { endedAt: null }), round([])], covers(), "main")).toEqual([open()]);
    expect(await openFindingsOf([dirty, round([], { startedAt: 500, endedAt: 600 })], covers(), "main")).toEqual([]);
  });

  test("a later round at a head that does not cover the PR's head does not replace a round at it; one at the same head as the round does", async () => {
    const dirty = round([should]);
    // a clean round from a checkout at another commit (main and attack alike)
    expect(await openFindingsOf([dirty, round([], { head: OLD })], covers(false), "main")).toEqual([open()]);
    const atk = round([should], { as: "attack" });
    expect(await openFindingsOf([atk, round([], { head: OLD, as: "attack" })], covers(false), "attack")).toEqual([open()]);
    // the non-covering round's own findings are added
    expect(await openFindingsOf([dirty, round([{ severity: "blocker", path: "b.ts", line: 1 }], { head: OLD })], covers(false), "main")).toHaveLength(2);
    // a direct PR: a round at OLD cleared by a later round at OLD stays cleared after a new commit
    expect(await openFindingsOf([round([should], { head: OLD }), round([], { head: OLD })], covers(false), "main")).toEqual([]);
  });

  test("a round whose record counts blocking lines it could not keep leaves them open, and a later readable round replaces it", async () => {
    const clean = round([]);
    const off = job({ result: { review: { findings: [], unreadable: 2, firstLine: "x" } } });
    expect(await openFindingsOf([clean, off], covers(), "main")).toEqual([{ severity: "blocker", path: "", line: 0, repeat: false, unreadable: 2 }]);
    expect(await openFindingsOf([off, round([])], covers(), "main")).toEqual([]);
  });

  test("a round that did not pass, left no findings section or is of another side is not read", async () => {
    const jobs = [round([should], { status: "fail" }), round([should], { result: null }), round([should], { as: "attack" }), round([should], { as: "audit" })];
    expect(await openFindingsOf(jobs, covers(), "main")).toEqual([]);
    expect(await openFindingsOf([round([should], { as: "fallback" })], covers(), "main")).toEqual([open()]);
  });

  test("the attacking side is read the same way and apart from the main review", async () => {
    const jobs = [round([should], { as: "attack" }), round([{ severity: "blocker", path: "m.ts", line: 1 }])];
    expect(await openFindingsOf(jobs, covers(), "attack")).toEqual([open()]);
    expect(await openFindingsOf(jobs, covers(), "main")).toEqual([{ severity: "blocker", path: "m.ts", line: 1, repeat: false }]);
    expect(await openFindingsOf([...jobs, round([], { as: "attack" })], covers(), "attack")).toEqual([]);
    expect(await openFindingsOf([...jobs, round([], { as: "attack" })], covers(), "main")).toHaveLength(1);
  });

  test("a repeat is lifted by an arbiter's pass after the round, not by one before it", async () => {
    const early = pass();
    const r = round([{ ...should, repeat: true }]);
    const late = pass();
    expect(await openFindingsOf([early, r], covers(), "main")).toEqual([open("a.ts", 3, true)]);
    expect(await openFindingsOf([early, r, late], covers(), "main")).toEqual([]);
    expect(await openFindingsOf([early, r, late], covers(), "attack")).toEqual([]);
    // an arbiter that held a ruling for the reviewer, did not pass or is of a head the PR is not in lifts nothing
    const bad = [pass({ result: { review: { findings: [], firstLine: "a", rulings: { reviewerSide: ["x"], missing: [], unreadable: [] } } } }), pass({ status: "fail" }), pass({ head: OLD })];
    expect(await openFindingsOf([r, ...bad], covers(), "main")).toEqual([open("a.ts", 3, true)]);
    expect(await openFindingsOf([r, pass({ head: OLD })], covers(true), "main")).toEqual([]);
  });

  test("a finding that is not a repeat is not lifted by an arbiter's pass, and a repeat beside it goes alone", async () => {
    const r = round([should, { severity: "blocker", path: "c.ts", line: 2, repeat: true }]);
    expect(await openFindingsOf([r, pass()], covers(), "main")).toEqual([open()]);
  });

  test("a later main review at the head replaces the round the arbiter's pass followed", async () => {
    const jobs = [round([{ ...should, repeat: true }]), pass(), round([should])];
    expect(await openFindingsOf(jobs, covers(), "main")).toEqual([open()]);
  });

  // the record the app keeps for an output, made by the app's own readers
  const fromOutput = (text: string, over: Partial<MergeRecordJob> = {}) => job({ result: { review: reviewResult(text) }, ...over });
  const arbiterOut = (text: string, over: Partial<MergeRecordJob> = {}) => job({ as: "arbiter", result: { review: arbiterResult(text) }, ...over });
  const NONE = "### Rulings\n- none\n\n### Viewpoints\n- none\n";

  test("from the review output: a should-fix is open until a round at the head has none", async () => {
    const out = "[claude] review\n\n### Findings\n- [should-fix] `a.ts:4` — split.\n- [nit] `a.ts:9` — name.\n";
    const r = fromOutput(out);
    expect(await openFindingsOf([r], covers(), "main")).toEqual([{ severity: "should-fix", path: "a.ts", line: 4, repeat: false }]);
    // no comment, resolved thread or arbiter's pass changes it
    expect(await openFindingsOf([r, arbiterOut(NONE)], covers(), "main")).toHaveLength(1);
    expect(await openFindingsOf([r, fromOutput("[claude] review\n\n### Findings\n- none\n")], covers(), "main")).toEqual([]);
  });

  test("from the review output: a round off the format does not replace the earlier finding, and a mention of Repeat of: is no mark", async () => {
    const dirty = fromOutput("[claude] review\n\n### Findings\n- [should-fix] `a.ts:4` — split.\n");
    for (const later of ["[claude] review\n\n### Findings\n- **[blocker]** `a.ts:4` — still.\n", "[claude] review\n\n### Findings\n\n### Verdict\nok\n", "[claude] review\n\n### Findings\n## x\n- [blocker] `a.ts:4` — y\n"]) {
      expect([later, (await openFindingsOf([dirty, fromOutput(later)], covers(), "main")).length > 0]).toEqual([later, true]);
    }
    const mention = fromOutput("[claude] review\n\n### Findings\n- [should-fix] `a.ts:4` — the reader treats any Repeat of: text as the mark.\n");
    expect(await openFindingsOf([mention, arbiterOut(NONE)], covers(), "main")).toHaveLength(1);
  });

  test("from the review output: a line marked Repeat of: is lifted by the arbiter's pass after it, one without the mark is not", async () => {
    const marked = fromOutput("[claude] review\n\n### Findings\n- [should-fix] `a.ts:4` — split. Repeat of: a.ts:4\n");
    const plain = fromOutput("[claude] review\n\n### Findings\n- [should-fix] `a.ts:4` — split.\n");
    expect(await openFindingsOf([marked], covers(), "main")).toHaveLength(1);
    expect(await openFindingsOf([marked, arbiterOut(NONE)], covers(), "main")).toEqual([]);
    expect(await openFindingsOf([plain, arbiterOut(NONE)], covers(), "main")).toHaveLength(1);
    // an arbiter whose output could not be read is no pass
    expect(await openFindingsOf([marked, arbiterOut("looks fine")], covers(), "main")).toHaveLength(1);
  });
});

describe("rechecks", () => {
  const KINDS = ["security:docs", "security:tests", "security:lockfile", "security:gate-support", "size", "responsibility", "migration", "rescue", "design-rules"];
  const READING = KINDS.filter((k) => !["migration", "rescue", "security:lockfile"].includes(k));
  const rulings = (over: { reviewerSide?: string[]; missing?: string[]; unreadable?: string[] } = {}) => ({ review: { findings: [], firstLine: "[claude] arbiter", rulings: { reviewerSide: [], missing: [], unreadable: [], ...over } } });
  const arbiter = (over: Partial<MergeRecordJob> = {}) => job({ as: "arbiter", result: rulings(), ...over });
  const asRecheck = (kinds: string[], over: Partial<MergeRecordJob> = {}) => job({ as: "recheck", kinds, ...over });
  const command = (kind: string, over: Partial<MergeRecordJob> = {}) => job({ kind: "recheck", runner: null, kinds: [kind], result: null, ...over });
  const of = async (jobs: MergeRecordJob[], inOld = false) => (await rechecksOf(jobs, HEAD, covers(inOld), KINDS)).sort();

  test("an arbiter job lifts the reading kinds only with no reviewer-side ruling and no missing viewpoint", async () => {
    expect(await of([arbiter()])).toEqual([...READING].sort());
    // a reviewer-side ruling, a missing viewpoint, a line it could not read, or no rulings recorded at all
    for (const r of [rulings({ reviewerSide: ["a.ts:1 the check is missing"] }), rulings({ missing: ["size"] }), rulings({ unreadable: ["???"] }), { review: { findings: [], firstLine: "x" } }, { review: { findings: [], firstLine: "x", rulings: { reviewerSide: [] } } }, { review: { findings: [], firstLine: "x", rulings: null } }, null]) {
      expect([JSON.stringify(r), await of([arbiter({ result: r })])]).toEqual([JSON.stringify(r), []]);
    }
    // another head, or a job that did not pass
    expect(await of([arbiter({ head: OLD })])).toEqual([]);
    expect(await of([arbiter({ head: OLD })], true)).toEqual([...READING].sort());
    expect(await of([arbiter({ status: "fail" }), arbiter({ status: "aborted" }), arbiter({ status: "running" })])).toEqual([]);
  });

  test("a review run as recheck, a main review or an attack review lifts no kind", async () => {
    expect(await of([asRecheck(["size", "responsibility", "rescue", "migration"]), job(), job({ as: "attack" }), job({ as: "fallback" })])).toEqual([]);
  });

  test("a kind a command decides: a recheck job that passed at exactly the head, whatever `covers` says of an older one", async () => {
    expect(await of([command("migration"), command("security:lockfile")])).toEqual(["migration", "security:lockfile"]);
    expect(await of([command("migration", { head: OLD })], true)).toEqual([]);
    expect(await of([command("migration", { status: "fail" }), command("security:lockfile", { status: "aborted" })])).toEqual([]);
    // an arbiter is not the pass of a command kind, and a review run as recheck for it is neither
    expect(await of([arbiter(), asRecheck(["migration", "security:lockfile"])])).toEqual([...READING].sort());
  });

  test("rescue needs both its command and the arbiter's pass", async () => {
    expect(await of([command("rescue")])).toEqual([]);
    expect(await of([arbiter()])).not.toContain("rescue");
    expect(await of([command("rescue"), arbiter()])).toEqual([...READING, "rescue"].sort());
    expect(await of([command("rescue"), arbiter({ result: rulings({ missing: ["size"] }) })])).toEqual([]);
    expect(await of([command("rescue", { head: OLD }), arbiter({ head: OLD })], true)).toEqual([...READING].sort());
  });
});

describe("CI", () => {
  const top = 3;
  const ofCi = (jobs: MergeRecordJob[], inOld = false, moved: string[] = [], held?: Parameters<typeof ciOf>[4]) => ciOf(jobs, top, covers(inOld), async () => moved, held);
  const heldWith = (ciHash: string | null) => ({ workspace: "w", version: "v", ciHash, pending: null });

  test("the newest recorded run of the top, by the job's id: a fail after a pass is no pass, a pass after a fail is", async () => {
    expect(await ofCi([ci("pass", { pr: top }), ci("fail", { pr: top })])).toEqual({ pass: false, note: "一番上の PR #3 の local-ci の最新が fail" });
    expect(await ofCi([ci("fail", { pr: top }), ci("pass", { pr: top })])).toEqual({ pass: true });
    const [a, b] = [ci("pass", { pr: top }), ci("fail", { pr: top })];
    expect(await ofCi([b, a])).toEqual({ pass: false, note: "一番上の PR #3 の local-ci の最新が fail" });
  });

  test("a run with no record (no result: from a terminal, or its head or base moved before it posted) and other PRs' runs count for nothing", async () => {
    expect(await ofCi([])).toEqual({ pass: false });
    expect(await ofCi([ci("pass", { pr: top, result: null })])).toEqual({ pass: false });
    expect(await ofCi([ci("pass", { pr: top, head: null })])).toEqual({ pass: false });
    expect(await ofCi([ci("pass", { pr: 1 })])).toEqual({ pass: false });
    // a run that has not ended reads as none, however it will end
    expect(await ofCi([ci("pass", { pr: top, status: "running", result: null })])).toEqual({ pass: false });
    // a pass the app marked aborted afterwards still has its result: the result decides, not the status
    expect(await ofCi([ci("pass", { pr: top, status: "aborted" })])).toEqual({ pass: true });
  });

  test("the run's head must be the PR's or have the PR's commits as they are, and the shared files the PR touches must not have moved on the base", async () => {
    const old = ci("pass", { pr: top, head: OLD });
    expect(await ofCi([old])).toEqual({ pass: false, note: `この PR のコミットが #3 の pass（${OLD.slice(0, 7)}）に同じ差分で入っていない（一番上で回し直す）` });
    expect(await ofCi([old], true)).toEqual({ pass: true });
    expect(await ofCi([ci("pass", { pr: top })], false, ["src/server.ts"])).toEqual({ pass: false, note: `#3 の pass（${HEAD.slice(0, 7)}）の後に、この PR の触る合流ファイルが base で進んだ: src/server.ts（最新の base に合わせて一番上で回し直す）` });
  });

  test("the steps the run ran must be the ones the person confirmed", async () => {
    const steps = [{ name: "check", run: "make check" }];
    expect(await ofCi([ci("pass", { pr: top }, stepsHash(steps))], false, [], heldWith(stepsHash(steps)))).toEqual({ pass: true });
    expect((await ofCi([ci("pass", { pr: top }, stepsHash(steps))], false, [], heldWith("ffffffffffff"))).pass).toBe(false);
    expect((await ofCi([ci("pass", { pr: top })], false, [], heldWith(stepsHash(steps)))).pass).toBe(false);
    expect((await ofCi([ci("pass", { pr: top }, stepsHash(steps))])).pass).toBe(false);
  });

  test("a change or a GitLab MR: the newest run counts only for the head and the base's tip now", () => {
    const at = (jobs: MergeRecordJob[], head = HEAD, base = BASE) => ciAtTips(jobs, 7, head, base);
    expect(at([ci("pass", { pr: 7 })])).toEqual({ pass: true });
    expect(at([ci("pass", { pr: 7 })], OLD)).toEqual({ pass: false, note: `local-ci の pass（${HEAD.slice(0, 7)}）は今の head（${OLD.slice(0, 7)}）のものでない（回し直す）` });
    expect(at([ci("pass", { pr: 7 })], HEAD, OLD)).toEqual({ pass: false, note: `local-ci の pass の base（${BASE.slice(0, 7)}）が今の base の先端（${OLD.slice(0, 7)}）でない（回し直す）` });
    expect(at([ci("pass", { pr: 7 }), ci("fail", { pr: 7 })])).toEqual({ pass: false, note: "local-ci の最新が fail" });
    expect(at([ci("pass", { pr: 3 })])).toEqual({ pass: false });
  });
});

describe("a record's commit ids", () => {
  const BAD = ["--upload-pack=touch x", "abc123", "A".repeat(40), `${HEAD} `, ""];

  test("a head or base that is not 40 hex digits makes the record none, before git is asked anything", async () => {
    expect([HEAD, BASE, "g".repeat(40), ...BAD].map(isSha)).toEqual([true, true, false, ...BAD.map(() => false)]);
    const asked: string[] = [];
    const spy = async (h: string) => (asked.push(h), true);
    for (const bad of BAD) {
      expect(await ciOf([ci("pass", { pr: 3, head: bad })], 3, spy, async () => [])).toEqual({ pass: false });
      expect(await ciOf([ci("pass", { pr: 3, base: bad })], 3, spy, async () => [])).toEqual({ pass: false });
      expect(ciAtTips([ci("pass", { pr: 7, base: bad })], 7, HEAD, bad)).toEqual({ pass: false });
      expect(await reviewedOf([job({ head: bad })], spy)).toBe(false);
      expect(await attackedOf([job({ as: "attack", head: bad })], spy)).toBe(false);
      expect(await rechecksOf([job({ as: "arbiter", head: bad, result: { review: { findings: [], firstLine: "x", rulings: { reviewerSide: [], missing: [], unreadable: [] } } } })], HEAD, spy, ["size"])).toEqual([]);
    }
    expect(asked).toEqual([]);
  });
});
