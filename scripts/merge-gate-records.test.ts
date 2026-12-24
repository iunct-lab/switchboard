// test-reads: none
import { describe, expect, test } from "bun:test";
import type { MergeRecordJob } from "../ops-kit/src/merge-records";
import { attackedOf, ciAtTips, ciOf, historicalRechecksOf, isSha, openFindingsOf, rechecksOf, reviewedOf, type OpenFinding } from "./merge-gate-records";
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
  const round = (findings: { severity: string; path?: string; line?: number }[], over: Partial<MergeRecordJob> = {}) =>
    job({ result: { review: { findings: findings.map((f) => ({ path: "a.ts", line: 3, ...f })), firstLine: "x" } }, ...over });
  // the arbiter's record as the app keeps it for an output with these ruling rows (made by the app's own reader)
  const rows = (...r: string[]) => `### Rulings\n${r.length ? r.join("\n") : "- none"}\n\n### Viewpoints\n- none\n`;
  const ruled = (text: string, over: Partial<MergeRecordJob> = {}) => job({ as: "arbiter", result: { review: arbiterResult(text) }, ...over });
  const row = (side: string, p: string, rule = "README Design rules") => `- [${side}] \`${p}\` — rule: ${rule}`;
  const closes = (places: string[], over: Partial<MergeRecordJob> = {}) => ruled(rows(...places.map((p) => row("implementer", p))), over);
  const should = { severity: "should-fix" };
  const open = (p = "a.ts", l = 3): OpenFinding => ({ severity: "should-fix", path: p, line: l });

  test("reads the last round: blockers and should-fixes, not nits or questions", async () => {
    const old = round([should], { head: OLD });
    const newest = round([{ severity: "blocker", path: "b.ts", line: 9 }, should, { severity: "nit" }, { severity: "question" }]);
    expect(await openFindingsOf([old, newest], covers(true), "main")).toEqual([{ severity: "blocker", path: "b.ts", line: 9 }, open()]);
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
    const dirty = round([should], { startedAt: 100, endedAt: 500 });
    // a clean round that ran at the same time: both stand
    expect(await openFindingsOf([dirty, round([], { startedAt: 200, endedAt: 300 })], covers(), "main")).toEqual([open()]);
    expect(await openFindingsOf([dirty, round([{ ...should, path: "b.ts" }], { startedAt: 200, endedAt: 600 })], covers(), "main")).toHaveLength(2);
    // an arbiter that started before the round ended could not read the round
    expect(await openFindingsOf([dirty, closes(["a.ts:3"], { startedAt: 110, endedAt: 200 })], covers(), "main")).toEqual([open()]);
    expect(await openFindingsOf([dirty, closes(["a.ts:3"], { startedAt: 500, endedAt: 600 })], covers(), "main")).toEqual([]);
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
    expect(await openFindingsOf([clean, off], covers(), "main")).toEqual([{ severity: "blocker", path: "", line: 0, unreadable: 2 }]);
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
    expect(await openFindingsOf(jobs, covers(), "main")).toEqual([{ severity: "blocker", path: "m.ts", line: 1 }]);
    expect(await openFindingsOf([...jobs, round([], { as: "attack" })], covers(), "attack")).toEqual([]);
    expect(await openFindingsOf([...jobs, round([], { as: "attack" })], covers(), "main")).toHaveLength(1);
  });

  const fromOutput = (text: string, over: Partial<MergeRecordJob> = {}) => job({ result: { review: reviewResult(text) }, ...over });
  const ruledOut = (rs: string[], over: Partial<MergeRecordJob> = {}) => ruled(rows(...rs), over);
  const two = "[claude] review\n\n### Findings\n- [should-fix] `a.ts:4` — split.\n- [should-fix] `b.ts:7` — name.\n";
  const FINDINGS_NONE = "[claude] review\n\n### Findings\n- none\n";

  test("a round and the arbiter's later record: both findings the implementer's side, one for the reviewer, one the arbiter did not name", async () => {
    const r = fromOutput(two);
    // (a) both on the implementer's side: none open
    expect(await openFindingsOf([r, ruledOut([row("implementer", "a.ts:4"), row("implementer", "b.ts:7")])], covers(), "main")).toEqual([]);
    // (b) one for the reviewer: that one stays
    expect(await openFindingsOf([r, ruledOut([row("implementer", "a.ts:4"), row("reviewer", "b.ts:7")])], covers(), "main")).toEqual([open("b.ts", 7)]);
    // (c) one the record does not name: it stays
    expect(await openFindingsOf([r, ruledOut([row("implementer", "a.ts:4")])], covers(), "main")).toEqual([open("b.ts", 7)]);
    // the side is the same for the attacking review
    expect(await openFindingsOf([fromOutput(two, { as: "attack" }), ruledOut([row("implementer", "a.ts:4"), row("implementer", "b.ts:7")])], covers(), "attack")).toEqual([]);
  });

  test("a ruling for the reviewer is closed by a later main review at the head that leaves no finding, and stays while none has read the fix", async () => {
    const r = fromOutput(two);
    const rulingFor = ruledOut([row("reviewer", "a.ts:4"), row("reviewer", "b.ts:7")]);
    expect(await openFindingsOf([r, rulingFor], covers(), "main")).toEqual([open("a.ts", 4), open("b.ts", 7)]);
    expect(await openFindingsOf([r, rulingFor, fromOutput(FINDINGS_NONE, { head: OLD })], covers(true), "main")).toEqual([]);
    // a review of a head the PR's commits are not in has not read the fix
    expect(await openFindingsOf([r, rulingFor, fromOutput(FINDINGS_NONE, { head: OLD })], covers(false), "main")).toEqual([open("a.ts", 4), open("b.ts", 7)]);
    // a `reviewer` row with the rule `none` reads as the implementer's side, `in` with a rule stands for the reviewer
    expect(await openFindingsOf([r, ruledOut([row("reviewer", "a.ts:4", "none"), row("in", "b.ts:7", "AC 1")])], covers(), "main")).toEqual([open("b.ts", 7)]);
  });

  test("a finding outside the criteria is closed (out), one inside stays (in)", async () => {
    const r = fromOutput(two);
    expect(await openFindingsOf([r, ruledOut([row("out", "a.ts:4", "none"), row("in", "b.ts:7", "criterion 6")])], covers(), "main")).toEqual([open("b.ts", 7)]);
  });

  test("an arbiter's record that started before the round ended, an implementer's reply alone and a finding with no place close nothing", async () => {
    const early = ruledOut([row("implementer", "a.ts:4"), row("implementer", "b.ts:7")], { startedAt: 1, endedAt: 2 });
    const r = fromOutput(two, { startedAt: 100, endedAt: 500 });
    expect(await openFindingsOf([early, r], covers(), "main")).toEqual([open("a.ts", 4), open("b.ts", 7)]);
    // no job record at all: an answer in a comment is no record
    expect(await openFindingsOf([r], covers(), "main")).toHaveLength(2);
    // a finding with no place cannot be named by a ruling row
    const noPlace = fromOutput("[claude] review\n\n### Findings\n- [blocker] no place given\n");
    expect(await openFindingsOf([noPlace, ruledOut([row("implementer", "a.ts:0")])], covers(), "main")).toEqual([{ severity: "blocker", path: "", line: 0 }]);
    // a record at a head the PR is not in, or one that did not pass
    expect(await openFindingsOf([r, ruledOut([row("implementer", "a.ts:4")], { head: OLD })], covers(false), "main")).toHaveLength(2);
    expect(await openFindingsOf([r, ruledOut([row("implementer", "a.ts:4")], { status: "fail" })], covers(), "main")).toHaveLength(2);
  });

  test("an arbiter's record with a line it could not read closes nothing, and neither does one with no closed list", async () => {
    const r = fromOutput(two);
    const text = rows(row("implementer", "a.ts:4"), row("implementer", "b.ts:7"));
    expect(await openFindingsOf([r, ruled(text)], covers(), "main")).toEqual([]);
    expect(await openFindingsOf([r, ruled(text.replace("- [implementer] `b.ts:7`", "- implementer b.ts"))], covers(), "main")).toHaveLength(2);
    expect(await openFindingsOf([r, job({ as: "arbiter", result: { review: { findings: [], firstLine: "x", rulings: { reviewerSide: [], missing: [], unreadable: [] } } } })], covers(), "main")).toHaveLength(2);
  });

  test("a place the arbiter also ruled for the reviewer, or one with more findings than closing rows, keeps its findings", async () => {
    const same = "[claude] review\n\n### Findings\n- [should-fix] `a.ts:4` — the check is missing.\n- [should-fix] `a.ts:4` — the name is off.\n";
    // one row each way at the same place: both findings stay
    expect(await openFindingsOf([fromOutput(same), ruledOut([row("reviewer", "a.ts:4"), row("implementer", "a.ts:4", "none")])], covers(), "main")).toHaveLength(2);
    // one closing row for two findings at the place: the unruled one cannot be told apart, so both stay
    expect(await openFindingsOf([fromOutput(same), ruledOut([row("implementer", "a.ts:4", "none")])], covers(), "main")).toHaveLength(2);
    // a closing row for each: both leave
    expect(await openFindingsOf([fromOutput(same), ruledOut([row("implementer", "a.ts:4", "none"), row("out", "a.ts:4", "none")])], covers(), "main")).toEqual([]);
    // the main round's finding at a place the arbiter held for the reviewer stays, though an attacking finding there was ruled for the implementer
    const main = fromOutput("[claude] review\n\n### Findings\n- [blocker] `a.ts:4` — the check is missing.\n");
    const attack = fromOutput("[claude] attack\n\n### Findings\n- [should-fix] `a.ts:4` — something else.\n", { as: "attack" });
    expect(await openFindingsOf([main, attack, ruledOut([row("reviewer", "a.ts:4"), row("implementer", "a.ts:4", "none")])], covers(), "main")).toEqual([{ severity: "blocker", path: "a.ts", line: 4 }]);
    // one closing row for a main and an attacking finding at the same place: neither side's finding leaves
    const one = [main, attack, ruledOut([row("implementer", "a.ts:4", "none")])];
    expect(await openFindingsOf(one, covers(), "main")).toHaveLength(1);
    expect(await openFindingsOf(one, covers(), "attack")).toHaveLength(1);
    // a closing row for each: both sides' findings leave
    const both = [main, attack, ruledOut([row("implementer", "a.ts:4", "none"), row("out", "a.ts:4", "none")])];
    expect([...await openFindingsOf(both, covers(), "main"), ...await openFindingsOf(both, covers(), "attack")]).toEqual([]);
  });

  test("a finding that comes after an arbiter's record does not reopen what it closed, and a later record closes the new one alone", async () => {
    const main = fromOutput("[claude] review\n\n### Findings\n- [blocker] `a.ts:4` — the check is missing.\n");
    const first = ruledOut([row("implementer", "a.ts:4", "none")]);
    const attack = fromOutput("[claude] attack\n\n### Findings\n- [should-fix] `a.ts:4` — something else.\n", { as: "attack" });
    expect(await openFindingsOf([main, first], covers(), "main")).toEqual([]);
    expect(await openFindingsOf([main, first, attack], covers(), "main")).toEqual([]);
    // the first record could not read the attacking finding: it stays until a record after its round closes it
    expect(await openFindingsOf([main, first, attack], covers(), "attack")).toHaveLength(1);
    const second = ruledOut([row("implementer", "a.ts:4", "none")]);
    expect(await openFindingsOf([main, first, attack, second], covers(), "attack")).toEqual([]);
    // a second record that holds the place for the reviewer keeps the new finding and does not reopen the closed one
    const held = ruledOut([row("reviewer", "a.ts:4")]);
    expect(await openFindingsOf([main, first, attack, held], covers(), "attack")).toHaveLength(1);
    expect(await openFindingsOf([main, first, attack, held], covers(), "main")).toEqual([]);
  });

  test("a record's rows count against the findings that stood when it started, so a later clean round does not let them close an unruled one", async () => {
    const main = fromOutput("[claude] review\n\n### Findings\n- [blocker] `a.ts:4` — the check is missing.\n");
    const attack = fromOutput("[claude] attack\n\n### Findings\n- [should-fix] `a.ts:4` — something else.\n", { as: "attack" });
    const one = ruledOut([row("implementer", "a.ts:4", "none")]);
    const cleanAttack = fromOutput("[claude] attack\n\n### Findings\n- none\n", { as: "attack" });
    // one row for the two findings that stood: neither closes, and the clean attacking round later does not change that
    expect(await openFindingsOf([main, attack, one], covers(), "main")).toHaveLength(1);
    expect(await openFindingsOf([main, attack, one, cleanAttack], covers(), "main")).toHaveLength(1);
  });

  test("a blocking line off the shape after `- none` and its prose stays an unread finding through the record", async () => {
    const r = fromOutput("[claude] review\n\n### Findings\n- none\n\nThe earlier should-fix (`a.ts:654`) is closed.\n**[blocker]** `a.ts:1`\nshould-fix: `a.ts:1`\n");
    expect(await openFindingsOf([r], covers(), "main")).toEqual([{ severity: "blocker", path: "", line: 0, unreadable: 2 }]);
  });

  test("a later main review replaces the round the arbiter's record followed", async () => {
    expect(await openFindingsOf([fromOutput(two), closes(["a.ts:4"]), fromOutput(two)], covers(), "main")).toHaveLength(2);
  });

  test("an exhaust round stands as the main side's but replaces no round, and a later main review replaces it", async () => {
    const two = round([{ ...should, line: 3 }, { ...should, line: 4 }]);
    // the exhaust round with no findings does not clear the main review's two should-fixes
    expect(await openFindingsOf([two, round([], { as: "exhaust" })], covers(), "main")).toEqual([open("a.ts", 3), open("a.ts", 4)]);
    // its own should-fix stands next to them, and a second exhaust round does not clear it either
    // the record the app writes at the job's end for an exhaust round (the real reader of its output)
    const own = fromOutput("[claude] review\n\n### Findings\n- [should-fix] `c.ts:8` — the remaining case.\n", { as: "exhaust" });
    expect(await openFindingsOf([two, own], covers(), "main")).toHaveLength(3);
    expect(await openFindingsOf([two, own, round([], { as: "exhaust" })], covers(), "main")).toHaveLength(3);
    // a later main review at the head that leaves none replaces the exhaust round too
    expect(await openFindingsOf([two, own, round([])], covers(), "main")).toEqual([]);
    // it is not the attacking side's, and it counts for no main review mark
    expect(await openFindingsOf([two, own], covers(), "attack")).toEqual([]);
    expect(await reviewedOf([own], covers())).toBe(false);
  });

  test("an out ruling on one exhaust case drops neither an in case nor the main review's finding at the same place", async () => {
    const main = fromOutput("[claude] review\n\n### Findings\n- [should-fix] `a.ts:42` — still wrong. Not fixed: `a.ts:42`\n");
    const exhaust = fromOutput("[claude] review\n\n### Findings\n- [should-fix] `a.ts:42` — case one.\n- [should-fix] `a.ts:42` — case two.\n", { as: "exhaust" });
    expect(await openFindingsOf([main, exhaust, ruledOut([row("in", "a.ts:42", "criterion 1"), row("out", "a.ts:42", "none")])], covers(), "main")).toHaveLength(3);
    // with no in row, one out row is still fewer than the three findings standing there
    expect(await openFindingsOf([main, exhaust, ruledOut([row("out", "a.ts:42", "none")])], covers(), "main")).toHaveLength(3);
  });

  test("a round off the format does not replace the earlier finding", async () => {
    const dirty = fromOutput("[claude] review\n\n### Findings\n- [should-fix] `a.ts:4` — split.\n");
    for (const later of ["[claude] review\n\n### Findings\n- **[blocker]** `a.ts:4` — still.\n", "[claude] review\n\n### Findings\n\n### Verdict\nok\n", "[claude] review\n\n### Findings\n## x\n- [blocker] `a.ts:4` — y\n"]) {
      expect([later, (await openFindingsOf([dirty, fromOutput(later)], covers(), "main")).length > 0]).toEqual([later, true]);
    }
    // an arbiter's output that could not be read closes nothing
    expect(await openFindingsOf([dirty, ruled("looks fine")], covers(), "main")).toHaveLength(1);
  });
});

describe("rechecks", () => {
  const KINDS = ["security:docs", "security:tests", "security:gate-support", "responsibility", "design-rules"];
  const rulings = (over: { reviewerSide?: string[]; missing?: string[]; unreadable?: string[] } = {}) => ({ review: { findings: [], firstLine: "[claude] arbiter", rulings: { reviewerSide: [], missing: [], unreadable: [], ...over } } });
  const arbiter = (over: Partial<MergeRecordJob> = {}) => job({ as: "arbiter", result: rulings(), ...over });
  const asRecheck = (kinds: string[], over: Partial<MergeRecordJob> = {}) => job({ as: "recheck", kinds, ...over });
  const command = (kind: string, over: Partial<MergeRecordJob> = {}) => job({ kind: "recheck", runner: null, kinds: [kind], result: null, ...over });
  const of = async (jobs: MergeRecordJob[], inOld = false) => (await rechecksOf(jobs, HEAD, covers(inOld), KINDS)).sort();

  test("an arbiter job lifts every kind only with no missing viewpoint and no line it could not read; a ruling for the reviewer does not stop it", async () => {
    expect(await of([arbiter()])).toEqual([...KINDS].sort());
    // a missing viewpoint, a line it could not read, or no rulings recorded at all
    for (const r of [rulings({ missing: ["responsibility"] }), rulings({ unreadable: ["???"] }), { review: { findings: [], firstLine: "x" } }, { review: { findings: [], firstLine: "x", rulings: { reviewerSide: [] } } }, { review: { findings: [], firstLine: "x", rulings: null } }, null]) {
      expect([JSON.stringify(r), await of([arbiter({ result: r })])]).toEqual([JSON.stringify(r), []]);
    }
    // a ruling for the reviewer stays open as a finding until a main review reads the fix; it needs no second ruling
    const forReviewer = job({ as: "arbiter", result: { review: arbiterResult("### Rulings\n- [reviewer] `a.ts:1` — rule: README Design rules\n\n### Viewpoints\n- responsibility — covered\n") } });
    expect(await of([forReviewer])).toEqual([...KINDS].sort());
    const missingOut = job({ as: "arbiter", result: { review: arbiterResult("### Rulings\n- [reviewer] `a.ts:1` — rule: README Design rules\n\n### Viewpoints\n- responsibility — missing\n") } });
    expect(await of([missingOut])).toEqual([]);
    // another head, or a job that did not pass
    expect(await of([arbiter({ head: OLD })])).toEqual([]);
    expect(await of([arbiter({ head: OLD })], true)).toEqual([...KINDS].sort());
    expect(await of([arbiter({ status: "fail" }), arbiter({ status: "aborted" }), arbiter({ status: "running" })])).toEqual([]);
  });

  test("a review run as recheck, a main review or an attack review lifts no kind", async () => {
    expect(await of([asRecheck(["responsibility", "security:docs"]), job(), job({ as: "attack" }), job({ as: "fallback" })])).toEqual([]);
  });

  test("the history readers: a command kind counts by its command's pass at the head, rescue by the arbiter's pass alone (as the gate lifts it now)", async () => {
    const hist = async (jobs: Parameters<typeof historicalRechecksOf>[0]) => (await historicalRechecksOf(jobs, HEAD, async () => true, ["migration", "rescue", "responsibility"])).sort();
    expect(await hist([command("migration"), command("rescue")])).toEqual(["migration"]);
    expect(await hist([arbiter()])).toEqual(["rescue", "responsibility"]);
    expect(await hist([arbiter(), command("migration")])).toEqual(["migration", "rescue", "responsibility"]);
  });

  test("a command's recheck job lifts nothing: the gate does not read one, at any head", async () => {
    expect(await of([command("migration"), command("security:lockfile"), command("rescue"), command("responsibility")])).toEqual([]);
    // beside an arbiter's pass it adds nothing and takes nothing
    expect(await of([arbiter(), command("migration"), asRecheck(["migration", "security:lockfile"])])).toEqual([...KINDS].sort());
  });
});
