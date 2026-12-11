import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ciConfirmed, confirmTargets, runPbiConfirm, verifyField, type PassRecord } from "./pbi-confirm.ts";

// The kit's own checks: the lines of a PBI's criteria, the 検証 field, and `lines` against a fake app. The check that
// joins the local CI's written record to this reading is in scripts/pbi-confirm.test.ts.

const SHA = "a".repeat(40);
const pass = (job: number, tests: string[] | null): PassRecord => ({ job, tests });

test("confirmTargets numbers every checkbox line of the criteria section and leaves out the ones answered or marked after the merge", () => {
  const body = [
    "## 背景",
    "- [ ] not a criterion (another section)",
    "## 到達点 / 受け入れ条件",
    "- [ ] one（検証: `a.test.ts`）",
    "```",
    "- [ ] inside a fence（検証: `x.test.ts`）",
    "```",
    "- [x] two（利用者確認: 画面を見て答える）",
    "- [ ] three（検証: `b.test.ts`。（マージの後: 画面） は後で）",
    "- [ ] four（検証: ``c（マージの後: 観測）.test.ts``）",
    "## 手順",
    "- [ ] after the section",
  ].join("\n");
  expect(confirmTargets(body)).toEqual([
    { n: 1, text: "one（検証: `a.test.ts`）" },
    { n: 4, text: "four（検証: ``c（マージの後: 観測）.test.ts``）" },
  ]);
});

test("a mark or an answer marker inside a code span is not read as the mark", () => {
  const body = "## 到達点 / 受け入れ条件\n- [ ] x（検証: `（利用者確認: 文字列）`）";
  expect(confirmTargets(body).map((t) => t.n)).toEqual([1]);
});

test("verifyField: the code spans before the first 」 outside a code span, and the words outside them", () => {
  expect(verifyField("x（検証: `a.test.ts` と `b（c）.test.ts`）").spans).toEqual(["a.test.ts", "b（c）.test.ts"]);
  expect(verifyField("x（検証: 画面で見る `a.test.ts`）").prose).toContain("画面");
  expect(verifyField("no field here")).toEqual({ spans: [], prose: "" });
});

test("ciConfirmed: confirmed only when every named file ran in a passing record, and not when one did not", () => {
  const line = "x（検証: `a.test.ts`、`b.test.ts`）";
  expect(ciConfirmed(line, [pass(7, ["a.test.ts", "b.test.ts"])])).toEqual({ confirmed: true, jobs: [7] });
  // the files may run in two records: each one must have run somewhere
  expect(ciConfirmed(line, [pass(7, ["a.test.ts"]), pass(8, ["b.test.ts"])])).toEqual({ confirmed: true, jobs: [7, 8] });
  const one = ciConfirmed(line, [pass(7, ["a.test.ts"])]);
  expect(one.confirmed).toBe(false);
  expect(one.confirmed === false && one.why).toContain("b.test.ts");
});

test("ciConfirmed: a record of every test (null) names no file, so it confirms no line: a named document would read as a test that ran", () => {
  expect(ciConfirmed("x（検証: `a.test.ts`）", [pass(7, null)])).toEqual({ confirmed: false, why: "合格の記録は全テストの回だけで、回ったファイルの名前が無い" });
  expect(ciConfirmed("x（検証: `README.md` の表に行がある）", [pass(7, null)]).confirmed).toBe(false);
  // a record that lists the file still confirms it next to a record of every test
  expect(ciConfirmed("x（検証: `a.test.ts`）", [pass(7, null), pass(8, ["a.test.ts"])])).toEqual({ confirmed: true, jobs: [8] });
  expect(ciConfirmed("x（検証: `README.md`）", [pass(7, null), pass(8, ["a.test.ts"])]).confirmed).toBe(false);
});

test("ciConfirmed: a test file is told by the record's list, not by how it is named", () => {
  expect(ciConfirmed("x（検証: `spec/a_spec.py`）", [pass(7, ["spec/a_spec.py"])])).toEqual({ confirmed: true, jobs: [7] });
});

test("ciConfirmed: no name, no record, or a word of the screen / E2E / runner / observation outside the code spans is unconfirmed", () => {
  expect(ciConfirmed("x（検証: 画面を見る）", [pass(7, null)]).confirmed).toBe(false);
  expect(ciConfirmed("x（検証: `a.test.ts`）", []).confirmed).toBe(false);
  const screen = ciConfirmed("x（検証: `a.test.ts` の画面）", [pass(7, ["a.test.ts"])]);
  expect(screen.confirmed).toBe(false);
  expect(screen.confirmed === false && screen.why).toContain("画面");
  // the same word inside a span is a name, not a claim about the screen
  expect(ciConfirmed("x（検証: `画面.test.ts`）", [pass(7, ["画面.test.ts"])]).confirmed).toBe(true);
});

/** The app's answers for `lines`: a PBI 3 with two checks and one answered, its Task 5 closed by a merged PR 42. */
const BODY = ["## 到達点 / 受け入れ条件", "- [ ] one（検証: `ops-kit/src/a.test.ts`）", "- [ ] two（検証: `ops-kit/src/b.test.ts`）", "- [ ] answered（利用者確認: 見て答える）"].join("\n");
const issue = (number: number, title: string, body: string, parent: number | null, state: "OPEN" | "CLOSED" = "OPEN") => ({ number, title, url: "", state, stateReason: null, body, labels: [], parent, subIssues: [], createdAt: "", updatedAt: "", closedAt: null, fields: null });
const records = (repository: string, workspaceId: string, mergeCommit: string | null = SHA) => ({
  workspaceId,
  service: "github",
  repository,
  project: { owner: "o", number: 1 },
  fetchedAt: 1,
  top: [],
  unread: [],
  comments: [],
  pulls: [{ number: 42, state: "MERGED", isDraft: false, labels: [], closes: [5], mergeCommit, updatedAt: "", files: null }],
  issues: [issue(3, "PBI", BODY, null), issue(5, "Task", "", 3, "CLOSED")],
});
const SYNCS = [
  { workspaceId: "ws1", repository: "acme/app", syncedAt: 1, syncing: false, sync: { state: "synced", reason: null, pendingCount: 0 } },
  { workspaceId: "ws2", repository: "other/lib", syncedAt: 1, syncing: false, sync: { state: "synced", reason: null, pendingCount: 0 } },
];

/** A fake app: the route's answer as JSON, `down` for a connection that fails. Records what was asked. */
function fakeApp(opts: { tests: string[] | null | undefined; repoOfWs?: Record<string, ReturnType<typeof records>>; down?: boolean }) {
  const asked: string[] = [];
  const f = async (url: string, _init?: RequestInit) => {
    const u = new URL(url);
    const p = u.pathname + u.search;
    asked.push(p);
    if (opts.down) throw new Error("connect ECONNREFUSED");
    if (p === "/api/backlog/syncs") return Response.json({ syncs: SYNCS, items: [] });
    const rec = /^\/api\/backlog\/records\?workspaceId=(.+)$/.exec(p);
    if (rec) return Response.json((opts.repoOfWs ?? { ws1: records("acme/app", "ws1") })[decodeURIComponent(rec[1]!)]);
    if (p.startsWith("/api/merge-records?")) return Response.json({ jobs: [{ id: 7, kind: "local-ci", taskId: "t5", pr: 42, runner: null, status: "done", exitCode: 0, startedAt: 1, endedAt: 2, repo: "acme/app", head: SHA, base: SHA, as: null, kinds: [], result: { ci: { outcome: "pass" } } }], granted: null, direct: false });
    if (p === "/api/jobs/7") return Response.json({ job: { id: 7, result: opts.tests === undefined ? { ci: { outcome: "pass" } } : { ci: { outcome: "pass", tests: opts.tests } } }, out: null });
    return Response.json({ error: "no route" }, { status: 404 });
  };
  return { f, asked };
}

async function lines(args: string[], app: ReturnType<typeof fakeApp>, extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pbi-confirm-test-"));
  try {
    const token = join(dir, "token");
    writeFileSync(token, "k\n");
    const env = { BACKLOG_URL: "http://app/api/backlog", BACKLOG_TOKEN_FILE: token, BACKLOG_WORKSPACE: "ws1", ...extra };
    const out: string[] = [];
    const err: string[] = [];
    const code = await runPbiConfirm(args, env, { out: (s) => out.push(s), err: (s) => err.push(s) }, { fetch: app.f, cwd: dir });
    return { code, out, err };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("lines: the named files ran in the merged PR's passing record, so the targets are confirmed; the answered line is not a target", async () => {
  const r = await lines(["lines", "3"], fakeApp({ tests: ["ops-kit/src/a.test.ts", "ops-kit/src/b.test.ts"] }));
  expect(r.out).toEqual(["1 confirmed job#7", "2 confirmed job#7"]);
  expect(r.code).toBe(0);
});

test("lines: a file the record does not list leaves its line unconfirmed (exit 3), and --json says the same per line", async () => {
  const app = fakeApp({ tests: ["ops-kit/src/a.test.ts"] });
  const r = await lines(["lines", "3"], app);
  expect(r.out).toEqual(["1 confirmed job#7", "2 unconfirmed 回っていない: ops-kit/src/b.test.ts"]);
  expect(r.code).toBe(3);
  const j = await lines(["lines", "3", "--json"], fakeApp({ tests: ["ops-kit/src/a.test.ts"] }));
  expect(JSON.parse(j.out[0]!)).toEqual([
    { n: 1, text: "one（検証: `ops-kit/src/a.test.ts`）", confirmed: true, jobs: [7] },
    { n: 2, text: "two（検証: `ops-kit/src/b.test.ts`）", confirmed: false, why: "回っていない: ops-kit/src/b.test.ts" },
  ]);
});

test("lines: a record with no tests field has no record, and a record of every test confirms no line", async () => {
  const none = await lines(["lines", "3"], fakeApp({ tests: undefined }));
  expect(none.out).toEqual(["1 unconfirmed 合格したローカル CI の記録が無い", "2 unconfirmed 合格したローカル CI の記録が無い"]);
  expect(none.code).toBe(3);
  const every = await lines(["lines", "3"], fakeApp({ tests: null }));
  expect(every.out).toEqual(["1 unconfirmed 合格の記録は全テストの回だけで、回ったファイルの名前が無い", "2 unconfirmed 合格の記録は全テストの回だけで、回ったファイルの名前が無い"]);
  expect(every.code).toBe(3);
});

test("lines: another repository and workspace give the same reading", async () => {
  const other = { ws2: records("other/lib", "ws2") };
  const app = fakeApp({ tests: ["ops-kit/src/a.test.ts", "ops-kit/src/b.test.ts"], repoOfWs: other });
  const r = await lines(["lines", "3", "--workspace", "ws2"], app);
  expect(app.asked.some((p) => p.startsWith("/api/merge-records?") && decodeURIComponent(p).includes("repo=other/lib"))).toBe(true);
  expect(r.out).toEqual(["1 confirmed job#7", "2 confirmed job#7"]);
  expect(r.code).toBe(0);
});

test("lines: no PBI, an app that cannot be reached, and a bad usage give 2, 2 and 1", async () => {
  expect((await lines(["lines", "99"], fakeApp({ tests: [] }))).code).toBe(2);
  expect((await lines(["lines", "3"], fakeApp({ tests: [], down: true }))).code).toBe(2);
  expect((await lines(["lines"], fakeApp({ tests: [] }))).code).toBe(1);
  expect((await lines(["lines", "3", "extra"], fakeApp({ tests: [] }))).code).toBe(1);
});
