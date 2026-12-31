import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { postMergeProblems } from "./lint.ts";
import { markLines, runPbiConfirmApply, type LineVerdict } from "./pbi-confirm-apply.ts";
import { confirmTargets } from "./pbi-confirm.ts";

// `apply` against a fake app: the PBI 3 with one closed child Task 5 whose merged PR 42 ran local CI 7 (passing), and the
// confirm job the test gives (`result.confirm`). Every write the app receives is recorded in `calls`.

const SHA = "a".repeat(40);
const CRITERIA = [
  "## ユーザーストーリー",
  "- [ ] not a criterion",
  "## 到達点 / 受け入れ条件",
  "- [ ] one（検証: `ops-kit/src/a.test.ts`）",
  "- [ ] two（検証: 画面で見る）",
  "- [ ] three（検証: 観測の値）",
  "- [ ] four（利用者確認: 見て答える）",
  "- [ ] five（検証: 画面）（マージの後: 画面）",
  "- [ ] six（検証: `x` の E2E）",
  "- [x] seven（検証: `y.test.ts`）",
  "## スコープ外",
  "- [ ] outside",
].join("\n");

const V = (n: number, verdict: LineVerdict["verdict"], where: string, job = "job#21"): LineVerdict => ({ n, verdict, where, job });

test("markLines checks the confirmed and met lines with their record, marks a screen or E2E line the check cannot run, and leaves the rest", () => {
  const next = markLines(CRITERIA, [
    V(1, "confirmed", "合格したローカル CI の記録", "job#7"),
    V(2, "met", "画面を撮って見た", "job#21"),
    V(3, "cannot", "[観測] 数日後に見る"),
    V(6, "cannot", "[E2E] 外のビルドでしか回せない"),
    V(7, "unmet", "違った"),
  ]);
  expect(next.split("\n")).toEqual([
    "## ユーザーストーリー",
    "- [ ] not a criterion",
    "## 到達点 / 受け入れ条件",
    "- [x] one（検証: `ops-kit/src/a.test.ts`） — 確認: job#7（合格したローカル CI の記録）",
    "- [x] two（検証: 画面で見る） — 確認: job#21（画面を撮って見た）",
    "- [ ] three（検証: 観測の値）",
    "- [ ] four（利用者確認: 見て答える）",
    "- [ ] five（検証: 画面）（マージの後: 画面）",
    "- [ ] six（検証: `x` の E2E）（マージの後: E2E）",
    "- [ ] seven（検証: `y.test.ts`）",
    "## スコープ外",
    "- [ ] outside",
  ]);
  // the marks written are the ones the post-merge check reads (lint: no problem)
  expect(postMergeProblems(next)).toEqual([]);
  // a line already checked is not written again, and a line with no verdict is kept as it is
  expect(markLines(next, [V(1, "confirmed", "again", "job#8")])).toBe(next);
});

test("markLines: a line checked with the implementer's own note at its end gets the confirmation's record; one that has it already is not written twice", () => {
  const body = ["## 到達点 / 受け入れ条件", "- [x] one（検証: 画面で見る） — PR 12 の結果コメント", "- [x] two（検証: 画面で見る） — 確認: job#9（撮って見た）"].join("\n");
  const next = markLines(body, [V(1, "met", "画面を撮って見た"), V(2, "confirmed", "prs/42.md")]).split("\n");
  expect(next[1]).toBe("- [x] one（検証: 画面で見る） — PR 12 の結果コメント — 確認: job#21（画面を撮って見た）");
  expect(next[2]).toBe("- [x] two（検証: 画面で見る） — 確認: job#9（撮って見た）");
});

test("markLines: an unmet takes an earlier confirmation's record off the line, and a later met writes its own, not the overturned one", () => {
  const body = ["## 到達点 / 受け入れ条件", "- [x] one（検証: 画面で見る） — 確認: job#21（見た）"].join("\n");
  const unmet = markLines(body, [V(1, "unmet", "違った", "job#25")]);
  expect(unmet.split("\n")[1]).toBe("- [ ] one（検証: 画面で見る）");
  expect(markLines(unmet, [V(1, "met", "直って見えた", "job#30")]).split("\n")[1]).toBe("- [x] one（検証: 画面で見る） — 確認: job#30（直って見えた）");
  // an unchecked line that still carries an old record gets the new one in its place
  const stale = ["## 到達点 / 受け入れ条件", "- [ ] one（検証: 画面で見る） — 確認: job#21（見た）"].join("\n");
  expect(markLines(stale, [V(1, "met", "見えた", "job#30")]).split("\n")[1]).toBe("- [x] one（検証: 画面で見る） — 確認: job#30（見えた）");
});

test("markLines writes the criteria line itself, not an equal line inside a fence before it", () => {
  const body = ["## 到達点 / 受け入れ条件", "```", "- [ ] one（検証: 画面で見る）", "```", "- [ ] one（検証: 画面で見る）"].join("\n");
  const next = markLines(body, [V(1, "met", "見た")]).split("\n");
  expect(next[2]).toBe("- [ ] one（検証: 画面で見る）");
  expect(next[4]).toBe("- [x] one（検証: 画面で見る） — 確認: job#21（見た）");
});

test("markLines keeps the line endings of a body written with CRLF", () => {
  const crlf = CRITERIA.replace(/\n/g, "\r\n");
  const next = markLines(crlf, [V(1, "met", "ran", "job#21")]);
  expect(next.split("\r\n")[3]).toBe("- [x] one（検証: `ops-kit/src/a.test.ts`） — 確認: job#21（ran）");
  expect(next.split("\n").length).toBe(crlf.split("\n").length);
  expect(confirmTargets(next).map((t) => t.n)).toEqual([1, 2, 3, 6, 7]);
});

/** The fake app's state: the PBI body (read and written), the write calls, the confirm jobs it keeps. */
interface State {
  body: string;
  calls: Array<{ method: string; path: string; body?: Record<string, unknown> }>;
  jobs: Array<Record<string, unknown>>;
  ciTests: string[] | null;
}

const SYNCS = [{ workspaceId: "ws1", repository: "acme/app", syncedAt: 1, syncing: false, sync: { state: "synced", reason: null, pendingCount: 0 } }];

const issue = (number: number, body: string, parent: number | null, state = "CLOSED") => ({ number, title: `#${number}`, url: "", state, stateReason: null, body, labels: [], parent, subIssues: [], createdAt: "", updatedAt: "", closedAt: null, fields: null });

function fakeApp(s: State) {
  return async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const p = u.pathname + u.search;
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    if (method !== "GET") s.calls.push({ method, path: u.pathname, body });
    if (p === "/api/backlog/syncs") return Response.json({ syncs: SYNCS, items: [] });
    if (p === "/api/backlog/records?workspaceId=ws1")
      return Response.json({
        workspaceId: "ws1",
        service: "github",
        repository: "acme/app",
        project: { owner: "o", number: 1 },
        fetchedAt: 1,
        top: [],
        unread: [],
        issues: [issue(3, s.body, null, "OPEN"), issue(5, "## 親 PBI\n#3", 3)],
        comments: [],
        pulls: [{ number: 42, state: "MERGED", isDraft: false, labels: [], closes: [5], mergeCommit: SHA, updatedAt: "", files: null }],
      });
    if (p === "/api/backlog/3?workspaceId=ws1") return Response.json({ issue: { number: 3, body: s.body, labels: ["type:pbi"] }, bodyRevision: "rev1", fields: { Status: "In progress" } });
    if (method === "PATCH" && u.pathname === "/api/backlog/3") {
      if (typeof body?.body === "string") s.body = body.body;
      return Response.json({}, { status: 202 });
    }
    if (method === "POST" && u.pathname === "/api/backlog/3/comment") return Response.json({}, { status: 202 });
    if (method === "POST" && u.pathname === "/api/backlog") return Response.json({ localId: "l1", number: 90 }, { status: 202 });
    if (p.startsWith("/api/merge-records?"))
      return Response.json({
        jobs: [{ id: 7, kind: "local-ci", taskId: "t5", pr: 42, runner: null, status: "pass", exitCode: 0, startedAt: 1, endedAt: 2, repo: "acme/app", head: SHA, base: SHA, as: null, kinds: [], result: { ci: { outcome: "pass" } } }],
        granted: null,
        direct: false,
      });
    if (p === "/api/jobs/7") return Response.json({ job: { id: 7, result: { ci: { outcome: "pass", tests: s.ciTests } } }, out: null });
    if (p === "/api/jobs") return Response.json(s.jobs);
    const job = /^\/api\/jobs\/(\d+)$/.exec(u.pathname)?.[1];
    if (job) {
      const j = s.jobs.find((x) => x.id === Number(job));
      return j ? Response.json({ job: j, out: null }) : Response.json({ error: "no such job" }, { status: 404 });
    }
    return Response.json({ error: `no route ${p}` }, { status: 404 });
  };
}

/** A confirm job of PBI 3 that passed, with the lines it gives. */
const confirmJob = (id: number, lines: Array<Record<string, unknown>>, over: Record<string, unknown> = {}) => ({ id, kind: "review", as: "confirm", pr: 3, status: "pass", repo: "acme/app", result: { confirm: { lines } }, ...over });

/** Runs `apply` with the body and jobs the test gives; returns its exit code, what it printed, and the writes. */
async function apply(args: string[], o: { body?: string; jobs?: Array<Record<string, unknown>>; ciTests?: string[] | null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pbi-confirm-apply-test-"));
  try {
    const token = join(dir, "token");
    writeFileSync(token, "k\n");
    const s: State = { body: o.body ?? CRITERIA, calls: [], jobs: o.jobs ?? [], ciTests: o.ciTests === undefined ? ["ops-kit/src/a.test.ts"] : o.ciTests };
    const env = { BACKLOG_URL: "http://app/api/backlog", BACKLOG_TOKEN_FILE: token, BACKLOG_WORKSPACE: "ws1" };
    const out: string[] = [];
    const err: string[] = [];
    const code = await runPbiConfirmApply(args, env, { out: (x) => out.push(x), err: (x) => err.push(x) }, { fetch: fakeApp(s), cwd: dir });
    return { code, out, err, body: s.body, calls: s.calls };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const writes = (calls: State["calls"]) => calls.map((c) => `${c.method} ${c.path}`);

test("apply writes the machine's and the confirm job's results, and exits 3 while a screen line waits for after the merge", async () => {
  const job = confirmJob(21, [
    { n: 2, verdict: "met", where: "画面を撮って見た" },
    { n: 3, verdict: "cannot", where: "[観測] 数日後に見る" },
    { n: 6, verdict: "cannot", where: "[E2E] 外のビルドで回す" },
    { n: 7, verdict: "met", where: "y のテストを見た" },
  ]);
  const r = await apply(["3"], { jobs: [job] });
  expect(r.err).toEqual([]);
  expect(r.code).toBe(3);
  // the PATCH carries the revision it read and the lines written
  const edit = r.calls.find((c) => c.method === "PATCH");
  expect(edit?.body).toMatchObject({ expectedBodyRevision: "rev1" });
  expect(r.body.split("\n")).toContain("- [x] one（検証: `ops-kit/src/a.test.ts`） — 確認: job#7（合格したローカル CI の記録で回ったテスト）");
  expect(r.body.split("\n")).toContain("- [x] two（検証: 画面で見る） — 確認: job#21（画面を撮って見た）");
  expect(r.body.split("\n")).toContain("- [ ] three（検証: 観測の値）");
  expect(r.body.split("\n")).toContain("- [ ] six（検証: `x` の E2E）（マージの後: E2E）");
  // the lines the person answers and the marked line are not touched
  expect(r.body.split("\n")).toContain("- [ ] four（利用者確認: 見て答える）");
  expect(r.body.split("\n")).toContain("- [ ] five（検証: 画面）（マージの後: 画面）");
  expect(writes(r.calls)).toEqual(["PATCH /api/backlog/3"]);
});

test("apply checks every line and exits 0 when the machine and the confirm job confirmed all of them", async () => {
  const job = confirmJob(22, [{ n: 2, verdict: "confirmed", where: "テストの名前がある" }, { n: 3, verdict: "met", where: "値を見た" }, { n: 6, verdict: "met", where: "E2E が通った" }, { n: 7, verdict: "met", where: "y のテストを見た" }]);
  const r = await apply(["3"], { jobs: [job], body: CRITERIA.replace("- [ ] five（検証: 画面）（マージの後: 画面）", "- [ ] five（利用者確認: 見て答える）") });
  expect(r.code).toBe(0);
  expect(r.body.split("\n").filter((l) => l.startsWith("- [x]")).length).toBe(5);
});

test("apply with an unmet line writes the comment and a Task, sets In progress, leaves the line open, and exits 1", async () => {
  const job = confirmJob(23, [{ n: 2, verdict: "unmet", where: "スマホ縦で 4 行に折り返した" }, { n: 3, verdict: "met", where: "値を見た" }, { n: 6, verdict: "met", where: "E2E が通った" }, { n: 7, verdict: "met", where: "y のテストを見た" }]);
  const r = await apply(["3"], { jobs: [job] });
  expect(r.code).toBe(1);
  expect(r.body.split("\n")).toContain("- [ ] two（検証: 画面で見る）");
  expect(writes(r.calls)).toEqual(["PATCH /api/backlog/3", "POST /api/backlog/3/comment", "POST /api/backlog", "PATCH /api/backlog/3"]);
  const comment = r.calls.find((c) => c.path === "/api/backlog/3/comment")!;
  expect(String(comment.body?.text)).toContain("## 確認の結果");
  const task = r.calls.find((c) => c.method === "POST" && c.path === "/api/backlog")!;
  expect(String(task.body?.title)).toBe("Task: 受け入れ条件 2 を満たす — two（検証: 画面で見る）");
  expect(task.body?.parent).toBe(3);
  expect(String(task.body?.body)).toContain("## 完了条件 (DoD)");
  // a provisional pass value is sorted by cause before anything is fixed
  expect(String(task.body?.body)).toContain("## 手順\n1. 記録を数える行なら出た行を読み、数え方の明らかな誤りは聞かずに行を直して確かめ直す（`issue-workflow` の同じ段落。直した行が満たせばこの Task は not planned で閉じる）。合格の値が仮の値なら、先に `issue-workflow` の「確認中の行を確かめる者と、満たさなかったとき」のとおり原因を分ける。直しが残るとき以外は、親 PBI に `## 判断待ち` を出してこの Task を止める（回答が「条件を直す」「効果を認めて閉じる」なら、この Task は not planned で閉じる）\n2. ");
  expect(r.calls.at(-1)?.body?.fields).toEqual({ Status: "In progress" });
});

test("apply writes nothing and exits 2 when the confirm job is missing, not passed, another PBI's, not a confirm, or has no result for a line", async () => {
  // every case has all four lines answered, so only the one check the case names can stop it
  const full = [
    { n: 2, verdict: "met", where: "ran" },
    { n: 3, verdict: "met", where: "ran" },
    { n: 6, verdict: "met", where: "ran" },
    { n: 7, verdict: "met", where: "ran" },
  ];
  const cases: Array<{ name: string; args: string[]; jobs: Array<Record<string, unknown>> }> = [
    { name: "no confirm job at all", args: ["3"], jobs: [] },
    { name: "a job that failed", args: ["3", "--job", "24"], jobs: [confirmJob(24, full, { status: "fail" })] },
    { name: "another PBI's job", args: ["3", "--job", "25"], jobs: [confirmJob(25, full, { pr: 4 })] },
    { name: "a job that is not a confirm", args: ["3", "--job", "26"], jobs: [confirmJob(26, full, { as: "fallback" })] },
    { name: "a line with no result", args: ["3"], jobs: [confirmJob(27, full.slice(0, 1))] },
    { name: "an unreadable line", args: ["3"], jobs: [confirmJob(28, full, { result: { confirm: { lines: full, unreadable: 1 } } })] },
  ];
  for (const c of cases) {
    const r = await apply(c.args, { jobs: c.jobs });
    expect([c.name, r.code]).toEqual([c.name, 2]);
    expect([c.name, r.calls]).toEqual([c.name, []]);
    expect([c.name, r.body]).toEqual([c.name, CRITERIA]);
  }
});

test("apply needs no confirm job when the machine confirmed every line, even with --job given", async () => {
  const r = await apply(["3", "--job", "30"], { jobs: [], ciTests: ["ops-kit/src/a.test.ts", "x.test.ts"], body: CRITERIA.split("\n").filter((l) => !/two|three|six|five|seven/.test(l)).join("\n") });
  expect(r.err).toEqual([]);
  expect(r.code).toBe(0);
  expect(r.body.split("\n")).toContain("- [x] one（検証: `ops-kit/src/a.test.ts`） — 確認: job#7（合格したローカル CI の記録で回ったテスト）");
});

test("usage: a PBI number is required and an unknown flag value is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pbi-confirm-apply-usage-"));
  try {
    const err: string[] = [];
    expect(await runPbiConfirmApply(["abc"], { BACKLOG_URL: "http://app/api/backlog" }, { out: () => undefined, err: (s) => err.push(s) }, { cwd: dir })).toBe(1);
    expect(await runPbiConfirmApply(["3", "--job"], { BACKLOG_URL: "http://app/api/backlog" }, { out: () => undefined, err: (s) => err.push(s) }, { cwd: dir })).toBe(1);
    expect(err.length).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
