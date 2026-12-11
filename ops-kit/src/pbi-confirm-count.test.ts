import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countConfirm, countLines, runPbiConfirmCount, type CountJob } from "./pbi-confirm-count.ts";
import { runPbiConfirm } from "./pbi-confirm.ts";

// The count of the confirmation's records for the PBIs closed since a time: the pure count, and `count` against a fake app.
// The period starts 2026-12-01 (JST), 2026-11-30T15:00:00Z.

const SINCE = "2026-12-01T00:00:00+09:00";
const SINCE_MS = Date.parse(SINCE);

type Issue = Parameters<typeof countConfirm>[1][number];
const issue = (number: number, o: { type?: string; state?: "OPEN" | "CLOSED"; closedAt?: string | null; parent?: number | null; createdAt?: string } = {}): Issue => ({
  number,
  title: `item ${number}`,
  url: "",
  state: o.state ?? "CLOSED",
  stateReason: null,
  body: "",
  labels: [o.type ?? "type:pbi"],
  parent: o.parent ?? null,
  subIssues: [],
  createdAt: o.createdAt ?? "2026-11-01T00:00:00Z",
  updatedAt: "",
  closedAt: o.closedAt === undefined ? "2026-12-02T01:00:00Z" : o.closedAt,
  fields: null,
});

/** A confirm job of a PBI with its record's lines. */
const confirm = (pr: number, startedAt: string, lines: Array<{ n: number; verdict: string; where: string }>): CountJob => ({
  kind: "review",
  as: "confirm",
  pr,
  startedAt: Date.parse(startedAt),
  result: { confirm: { lines } },
});

/**
 * The fixture: PBI 10 closed in the period with a confirm record (one unmet line), its Task 15 made before it closed;
 * PBI 11 closed before the period; PBI 12 closed with no record; PBI 13 closed with a cannot line and a Task 14 made
 * after it closed; PBI 16 closed with a `## 確認の結果` comment made after it closed.
 */
const FIXTURE = {
  issues: [
    issue(10),
    issue(11, { closedAt: "2026-11-20T00:00:00Z" }),
    issue(12, { closedAt: "2026-12-03T01:00:00Z" }),
    issue(13, { closedAt: "2026-12-04T01:00:00Z" }),
    issue(14, { type: "type:task", parent: 13, state: "OPEN", closedAt: null, createdAt: "2026-12-05T00:00:00Z" }),
    issue(15, { type: "type:task", parent: 10, state: "CLOSED", createdAt: "2026-12-01T00:00:00Z" }),
    issue(16, { closedAt: "2026-12-02T01:00:00Z" }),
  ],
  comments: [{ issue: 16, body: "## 確認の結果\n- 4: unmet", createdAt: "2026-12-06T00:00:00Z" }],
  jobs: [
    confirm(10, "2026-12-02T00:50:00Z", [
      { n: 1, verdict: "confirmed", where: "job#7" },
      { n: 2, verdict: "met", where: "ran the screen check in the record" },
      { n: 3, verdict: "unmet", where: "the output differs" },
      { n: 4, verdict: "cannot", where: "画面" },
    ]),
    confirm(13, "2026-12-04T00:50:00Z", [{ n: 1, verdict: "cannot", where: "E2E" }]),
    { kind: "gate", as: null, pr: 12, startedAt: Date.parse("2026-12-03T00:50:00Z"), result: null },
  ] as CountJob[],
};

test("countConfirm counts the PBIs closed in the period, the records, the lines the confirm filled, the unmet PBIs, the cannot lines, and the PBIs checked yet unmet later", () => {
  expect(countConfirm(FIXTURE.jobs, FIXTURE.issues, FIXTURE.comments, SINCE_MS)).toEqual({
    closed: 4,
    recorded: 2,
    filled: 2,
    unmet: [10],
    cannot: 2,
    // 10's Task 15 was made before 10 closed: not late. 13's Task 14 and 16's comment were made after they closed.
    late: [13, 16],
  });
});

test("countConfirm: a PBI closed before the period is not counted, and a PBI that is not a PBI (no type:pbi) is not either", () => {
  const onlyOld = countConfirm([], [issue(11, { closedAt: "2026-11-20T00:00:00Z" }), issue(20, { type: "type:task" })], [], SINCE_MS);
  expect(onlyOld).toEqual({ closed: 0, recorded: 0, filled: 0, unmet: [], cannot: 0, late: [] });
});

test("countConfirm: an unmet line closed before the Task that fixes it is the unmet count, not the late one (the Task was made before the close)", () => {
  // Task 15 of PBI 10 was made before it closed: the unmet is counted as unmet, and 10 is not late
  const c = countConfirm(FIXTURE.jobs, [issue(10), issue(15, { type: "type:task", parent: 10, createdAt: "2026-12-01T00:00:00Z" })], [], SINCE_MS);
  expect(c.unmet).toEqual([10]);
  expect(c.late).toEqual([]);
});

test("countConfirm: a PBI whose first confirm was unmet and whose re-run before the close was met is counted as unmet, and a line checked in both runs is filled once", () => {
  const fix = issue(15, { type: "type:task", parent: 10, createdAt: "2026-12-01T12:30:00Z" });
  const jobs = [confirm(10, "2026-12-01T12:00:00Z", [{ n: 1, verdict: "unmet", where: "x" }, { n: 2, verdict: "cannot", where: "y" }]), confirm(10, "2026-12-02T00:30:00Z", [{ n: 1, verdict: "met", where: "x" }, { n: 2, verdict: "confirmed", where: "the comment" }])];
  // the comment apply wrote while the PBI was still open is not a late finding
  const comments = [{ issue: 10, body: "## 確認の結果\n- 1: …", createdAt: "2026-12-01T12:10:00Z" }];
  expect(countConfirm(jobs, [issue(10), fix], comments, SINCE_MS)).toEqual({ closed: 1, recorded: 1, filled: 1, unmet: [10], cannot: 0, late: [] });
});

test("countConfirm: a child made after the close that is not a Task is not a late finding", () => {
  const child = issue(17, { type: "type:request", parent: 10, state: "OPEN", closedAt: null, createdAt: "2026-12-05T00:00:00Z" });
  expect(countConfirm([], [issue(10), child], [], SINCE_MS).late).toEqual([]);
});

test("countLines: five lines, the PBI numbers without a # where the count lists them", () => {
  expect(countLines(countConfirm(FIXTURE.jobs, FIXTURE.issues, FIXTURE.comments, SINCE_MS))).toEqual([
    "閉じた PBI 4（confirm の記録あり 2）",
    "補った行（met・unmet） 2",
    "unmet のあった PBI 1（番号 10）",
    "cannot の行 2",
    "閉じた後に未達が見つかった PBI 2（番号 13, 16）",
  ]);
});

/** A fake app for `count`: the records of each workspace and the period's history of each repository, as the app answers them. */
function fakeApp(records: Record<string, { repository: string; issues: Issue[]; comments: unknown[] }>, history: Record<string, CountJob[]>) {
  const asked: string[] = [];
  const f = async (url: string, _init?: RequestInit) => {
    const u = new URL(url);
    const p = u.pathname + u.search;
    asked.push(p);
    if (p === "/api/backlog/syncs") return Response.json({ syncs: Object.entries(records).map(([workspaceId, r]) => ({ workspaceId, repository: r.repository, syncedAt: 1, syncing: false, sync: { state: "synced", reason: null, pendingCount: 0 } })), items: [] });
    const rec = /^\/api\/backlog\/records\?workspaceId=(.+)$/.exec(p);
    if (rec) {
      const r = records[decodeURIComponent(rec[1]!)];
      return r ? Response.json({ workspaceId: rec[1], service: "github", repository: r.repository, project: { owner: "o", number: 1 }, fetchedAt: 1, top: [], unread: [], pulls: [], comments: r.comments, issues: r.issues }) : Response.json({ error: "no" }, { status: 404 });
    }
    if (u.pathname === "/api/merge-records/history") {
      const repo = u.searchParams.get("repo") ?? "";
      const jobs = history[repo];
      if (!jobs) return Response.json({ error: "not registered" }, { status: 404 });
      return Response.json({ jobs, grants: [], pulls: [], comments: [], titles: [], since: null });
    }
    return Response.json({ error: "no route" }, { status: 404 });
  };
  return { f, asked };
}

async function count(args: string[], app: ReturnType<typeof fakeApp>, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pbi-confirm-count-test-"));
  try {
    const token = join(dir, "token");
    writeFileSync(token, "k\n");
    const e = { BACKLOG_URL: "http://app/api/backlog", BACKLOG_TOKEN_FILE: token, BACKLOG_WORKSPACE: "ws1", ...env };
    const out: string[] = [];
    const err: string[] = [];
    const code = await runPbiConfirm(["count", ...args], e, { out: (s) => out.push(s), err: (s) => err.push(s) }, { fetch: app.f, cwd: dir });
    return { code, out, err };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("count: prints the five lines of the workspace's repository, read from its own history and records", async () => {
  const app = fakeApp({ ws1: { repository: "acme/app", issues: FIXTURE.issues, comments: FIXTURE.comments } }, { "acme/app": FIXTURE.jobs });
  const r = await count(["--since", SINCE], app);
  expect(r.code).toBe(0);
  expect(r.out).toEqual(countLines(countConfirm(FIXTURE.jobs, FIXTURE.issues, FIXTURE.comments, SINCE_MS)));
  expect(app.asked).toContain(`/api/merge-records/history?repo=acme%2Fapp&since=${SINCE_MS}`);
});

test("count --workspace reads the other repository's records and history only: the answer is that repository's, not the first one's", async () => {
  const other = [issue(10, { closedAt: "2026-12-02T01:00:00Z" })];
  const app = fakeApp(
    { ws1: { repository: "acme/app", issues: FIXTURE.issues, comments: FIXTURE.comments }, ws2: { repository: "other/lib", issues: other, comments: [] } },
    { "acme/app": FIXTURE.jobs, "other/lib": [] },
  );
  const r = await count(["--since", SINCE, "--workspace", "ws2"], app);
  expect(r.code).toBe(0);
  expect(r.out[0]).toBe("閉じた PBI 1（confirm の記録あり 0）");
  expect(app.asked.some((p) => p.startsWith("/api/merge-records/history?repo=other%2Flib"))).toBe(true);
  expect(app.asked.some((p) => p.includes("repo=acme%2Fapp"))).toBe(false);
});

test("count --json prints the counts as JSON, the same numbers", async () => {
  const app = fakeApp({ ws1: { repository: "acme/app", issues: FIXTURE.issues, comments: FIXTURE.comments } }, { "acme/app": FIXTURE.jobs });
  const r = await count(["--since", SINCE, "--json"], app);
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out[0]!)).toEqual(countConfirm(FIXTURE.jobs, FIXTURE.issues, FIXTURE.comments, SINCE_MS));
});

test("count: a --since without a time, or a stray argument, is a usage error (exit 1) that asks nothing", async () => {
  const app = fakeApp({}, {});
  expect((await count(["--since", "2026-12-01"], app)).code).toBe(1);
  expect((await count([], app)).code).toBe(1);
  expect((await count(["--since", SINCE, "extra"], app)).code).toBe(1);
  expect(app.asked).toEqual([]);
});

test("count: an app that cannot answer is exit 2 (cannot tell), not a count of zero", async () => {
  const down = async () => {
    throw new Error("connect ECONNREFUSED");
  };
  const dir = mkdtempSync(join(tmpdir(), "pbi-confirm-count-test-"));
  try {
    const token = join(dir, "token");
    writeFileSync(token, "k\n");
    const err: string[] = [];
    const out: string[] = [];
    const code = await runPbiConfirmCount(["--since", SINCE], { BACKLOG_URL: "http://app/api/backlog", BACKLOG_TOKEN_FILE: token, BACKLOG_WORKSPACE: "ws1" }, { out: (s) => out.push(s), err: (s) => err.push(s) }, { fetch: down });
    expect(code).toBe(2);
    expect(out).toEqual([]);
    expect(err[0]).toContain("判定できない");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
