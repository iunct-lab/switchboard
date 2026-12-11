// test-reads: none
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CiFile } from "../packages/core/src/jobs.ts";
import { ciConfirmed, type PassRecord } from "../ops-kit/src/pbi-confirm.ts";
import { testRun, writeJobResult, type StepResult, type TestSelection } from "./local-ci.ts";

// The record a local CI pass leaves (`writeJobResult`), read by core's `CiFile` as the app reads it, and then the kit's
// check of an acceptance line against it. Nothing is built by hand: the record is what the run's own function wrote.

const SHA = "b".repeat(40);
const BASE = "c".repeat(40);
const LINE = "x（検証: `ops-kit/src/a.test.ts`、`ops-kit/src/b.test.ts`）";

/** The record of a run that passed: the steps it reached and the test files it selected (`null` = every test). */
function passFile(files: string[] | null): string {
  const dir = mkdtempSync(join(tmpdir(), "pbi-confirm-record-"));
  try {
    // the test step as the run narrows it: `bun test` of the selection's files, or `bun test` itself for every test
    const bun: StepResult = { name: "bun test", run: files ? testRun(files) : "bun test", code: 0, seconds: 1, tail: "" };
    const selection: TestSelection = { files, total: 2, reason: "test" };
    writeJobResult(dir, { ok: true, sha: SHA, base: BASE, results: [bun], selection });
    return readFileSync(join(dir, "result.json"), "utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The records the app gives the check for one job's result file: the file read by core's CiFile, a pass with its tests. */
function recordOf(job: number, text: string): PassRecord[] {
  const f = CiFile.parse(JSON.parse(text));
  if (f.ci.outcome !== "pass" || f.ci.tests === undefined) return [];
  return [{ job, tests: f.ci.tests }];
}

test("a pass record that ran every named file confirms the line", () => {
  expect(ciConfirmed(LINE, recordOf(7, passFile(["ops-kit/src/a.test.ts", "ops-kit/src/b.test.ts"])))).toEqual({ confirmed: true, jobs: [7] });
});

test("a pass record that ran only one of the named files leaves the line unconfirmed", () => {
  const r = ciConfirmed(LINE, recordOf(7, passFile(["ops-kit/src/a.test.ts"])));
  expect(r.confirmed).toBe(false);
  expect(r.confirmed === false && r.why).toBe("回っていない: ops-kit/src/b.test.ts");
});

test("a pass record of every test (null) names no file and confirms no line", () => {
  expect(ciConfirmed(LINE, recordOf(7, passFile(null)))).toEqual({ confirmed: false, why: "合格の記録は全テストの回だけで、回ったファイルの名前が無い" });
});

test("a failed run leaves no tests in its record, so no record counts", () => {
  const dir = mkdtempSync(join(tmpdir(), "pbi-confirm-record-"));
  try {
    writeJobResult(dir, { ok: false, sha: SHA, base: BASE, results: [{ name: "bun test", run: "bun test", code: 1, seconds: 1, tail: "" }] });
    const text = readFileSync(join(dir, "result.json"), "utf8");
    expect(recordOf(7, text)).toEqual([]);
    expect(ciConfirmed(LINE, recordOf(7, text))).toEqual({ confirmed: false, why: "合格したローカル CI の記録が無い" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
