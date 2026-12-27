// test-reads: scripts/merge-gate.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, readPr, type PrFacts, type RecordsOf } from "./merge-gate";
import { storedPullOf, storedReads } from "./merge-gate-stored";

// The gate reads a PR, its stack and the Issues it closes from the app's stored records, and GitHub only when the stored
// value may not be the PR's now. The app is a fake answering the routes the kit's client asks; the remote is a bare repository
// whose `refs/pull/<n>/head` is what `git ls-remote` reads; `run` stands for gh.
const REPO = "example/development";
const STACK = [10, 11, 12, 13];
const BASE = "b".repeat(40);
const GRAPHQL = (a: string[]) => (a[0] === "pr" && (a[1] === "view" || a[1] === "list")) || a[0] === "repo" || (a[0] === "api" && a[1] === "graphql") || (a[0] === "stack" && a[1] === "merge");

let dir: string;
let work: string;
let bare: string;
const heads: Record<number, string> = {};
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { encoding: "utf8" }).trim();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "merge-gate-stored."));
  bare = join(dir, "bare.git");
  work = join(dir, "work");
  execFileSync("git", ["init", "-q", "--bare", bare]);
  execFileSync("git", ["init", "-q", work]);
  for (const n of STACK) {
    git(work, "commit", "-q", "--allow-empty", "-m", `pr ${n}`);
    heads[n] = git(work, "rev-parse", "HEAD");
    git(work, "push", "-q", bare, `HEAD:refs/pull/${n}/head`);
  }
  // `main` reads the remote at the repository's own address: the clone's config sends that to the bare repository
  git(work, "config", `url.${bare}.insteadOf`, `https://github.com/${REPO}.git`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const branch = (n: number) => `sb/5-s${n}`;
const baseOf = (n: number) => (n === STACK[0] ? "main" : branch(n - 1));
/** A stored PR as the app answers `?pull=1`; `over` changes the pull's own fields. */
const storedPull = (n: number, over: Record<string, unknown> = {}) => ({
  pull: { number: n, state: "OPEN", isDraft: false, labels: [], closes: [5], mergeCommit: null, updatedAt: "2026-12-01T00:00:00Z", files: ["scripts/a.ts"], closedAt: null, mergedAt: null, head: heads[n], headRefName: branch(n), baseRefName: baseOf(n), baseRefOid: BASE, mergeStateStatus: "CLEAN", headCommittedAt: null, fileChanges: [{ path: "scripts/a.ts", additions: 3, deletions: 1, changeType: "MODIFIED" }], backlogTask: false, ...over },
  fetchedAt: 1_780_000_000_000,
  stack: { below: n === STACK[0] ? null : n - 1, above: n === STACK.at(-1) ? [] : [n + 1] },
});
const labels = (...l: string[]) => l;
const ISSUES: Record<number, Record<string, unknown>> = {
  4: { number: 4, body: "PBI", labels: labels("type:pbi"), parent: null, subIssues: [5, 6] },
  5: { number: 5, body: "`scripts/a.ts`", labels: labels("type:task"), parent: 4, subIssues: [] },
  6: { number: 6, body: "`scripts/b.ts`", labels: labels("type:task"), parent: 4, subIssues: [] },
};
const detail = (i: Record<string, unknown>) => ({ issue: { title: "t", state: "OPEN", milestone: null, url: "u", ...i }, comments: [], fields: null, fetchedAt: 1, localId: null, pending: 0, sync: { state: "synced", reason: null, lastSuccessfulSync: 1 } });

/** The app: `pulls` and `issues` it stores (a missing one is a 404); `down` = not reached. */
function app(o: { pulls?: (n: number) => unknown; issues?: Record<number, unknown>; down?: boolean; oldDaemon?: boolean } = {}) {
  const asked: string[] = [];
  const fetch = (async (url: string) => {
    if (o.down) throw new Error("connect ECONNREFUSED");
    const u = new URL(String(url));
    asked.push(`${u.pathname}${u.search}`);
    if (u.pathname.endsWith("/syncs")) return Response.json({ syncs: [{ workspaceId: "ws1", backlog: "github", repository: REPO, syncedAt: 1, syncing: false, sync: { state: "synced", reason: null, pendingCount: 0 } }] });
    const n = Number(u.pathname.split("/").at(-1));
    // a daemon that does not know `?pull=1` answers the Issue
    if (u.searchParams.get("pull") === "1" && !o.oldDaemon) {
      const p = (o.pulls ?? ((x: number) => (STACK.includes(x) ? storedPull(x) : undefined)))(n);
      return p ? Response.json(p) : Response.json({ error: "not stored" }, { status: 404 });
    }
    const i = (o.issues ?? ISSUES)[n];
    return i ? Response.json(detail(i as Record<string, unknown>)) : Response.json({ error: "not stored" }, { status: 404 });
  }) as unknown as typeof globalThis.fetch;
  return { asked, fetch, env: { BACKLOG_URL: "http://app.test/api/backlog" } as Record<string, string | undefined> };
}

/** gh as GitHub answers for the PRs: the same files and heads as the stored ones unless `over` says; `limit` = GraphQL is out of budget. */
function gh(o: { limit?: boolean; view?: (n: number) => Record<string, unknown>; ci?: boolean; live?: (n: number) => Record<string, unknown> } = {}) {
  const calls: string[][] = [];
  const run = async (a: string[]) => {
    calls.push(a);
    if (o.limit && GRAPHQL(a)) throw new Error("gh failed: GraphQL: API rate limit already exceeded");
    if (a[0] === "pr" && a[1] === "view") {
      const n = Number(a[2]);
      return JSON.stringify({ body: "Closes #5", files: [{ path: "scripts/a.ts", additions: 3, deletions: 1, changeType: "MODIFIED" }], changedFiles: 1, baseRefName: baseOf(n), baseRefOid: BASE, headRefName: branch(n), headRefOid: heads[n], mergeStateStatus: "CLEAN", ...o.view?.(n) });
    }
    if (a[0] === "pr" && a[1] === "list") return a.includes("--base") ? JSON.stringify(STACK.filter((m) => baseOf(m) === a[a.indexOf("--base") + 1]).map((m) => ({ number: m, headRefName: branch(m) }))) : "[]";
    if (a[1] === "rate_limit") return "1790000000\n";
    // the read just before the merge (`liveHeads`): every PR in one answer
    if (a[1] === "graphql" && a.some((x) => x.includes("defaultBranchRef"))) {
      const repository: Record<string, unknown> = { defaultBranchRef: { name: "main" } };
      for (const m of a.find((x) => x.startsWith("query="))!.matchAll(/p(\d+): pullRequest/g)) repository[`p${m[1]}`] = { headRefOid: heads[Number(m[1])], baseRefName: baseOf(Number(m[1])), mergeStateStatus: "CLEAN", ...o.live?.(Number(m[1])) };
      return JSON.stringify({ data: { repository } });
    }
    if (a[0] === "api" && /\/stacks\/\d+$/.test(a[1]!)) throw new Error("gh api failed: gh: Not Found (HTTP 404)");
    if (a[0] === "api" && a[1]!.includes("/stacks?")) return JSON.stringify([{ number: 100, base: { ref: "main" }, pull_requests: STACK.map((m) => ({ number: m, state: "open", draft: false, merged_at: null, head: { sha: heads[m], ref: branch(m) } })) }]);
    if (a[0] === "stack") return "";
    if (a[1] === "graphql") return JSON.stringify({ data: { repository: { issue: { number: 5, body: "`scripts/a.ts`", labels: { nodes: [{ name: "type:task" }] }, parent: { subIssues: { nodes: [{ number: 6, body: "`scripts/b.ts`", labels: { nodes: [{ name: "type:task" }] } }] } } } } } });
    if (a[1]?.includes("/actions/runs")) return JSON.stringify({ workflow_runs: o.ci ? [{ id: 1, name: "CI", status: "completed", conclusion: "success", created_at: "2026-12-01T00:00:00Z" }] : [] });
    if (a[1]?.endsWith("/contents")) return JSON.stringify([{ name: "scripts", type: "dir" }]);
    if (a[1] === `repos/${REPO}` && a.includes(".default_branch")) return "main\n";
    return JSON.stringify({});
  };
  return { calls, run, graphql: () => calls.filter(GRAPHQL) };
}

const recorded: number[][] = [];
const records: RecordsOf = async (_repo, prs) => (recorded.push(prs), { jobs: [], granted: false, direct: false });
const read = (n: number, a: ReturnType<typeof app>, g: ReturnType<typeof gh>): Promise<PrFacts> => {
  const at = { root: work, url: bare };
  return readPr(n, g.run, REPO, at, undefined, records, storedReads(a.env, REPO, at, a.fetch));
};

describe("a PR read from the stored records", () => {
  test("each PR of a stack of four is read with no GraphQL, the Tasks it closes and their siblings from the stored Issues, and the facts say where they came from", async () => {
    for (const n of STACK) {
      const a = app();
      const g = gh();
      recorded.length = 0;
      const f = await read(n, a, g);
      expect(g.graphql()).toEqual([]);
      expect(f).toMatchObject({ head: heads[n], base: baseOf(n), branch: branch(n), mergeState: "CLEAN", files: [{ path: "scripts/a.ts", additions: 3, deletions: 1 }], read: { source: "stored", fetchedAt: 1_780_000_000_000 } });
      expect(f.task).toEqual({ numbers: [5], named: ["scripts/a.ts"], siblings: [{ number: 6, paths: ["scripts/b.ts"] }] });
      // the stack was walked up through the stored PRs to the top, where the app's records of the stack are asked
      expect(recorded).toEqual([n === 13 ? [13] : [n, 13]]);
    }
  });

  test("the app's job, which has only the daemon's address and key (no BACKLOG_URL), reads the stored records at the daemon's backlog API", async () => {
    const a = app();
    const g = gh();
    const tokenFile = join(dir, "token");
    writeFileSync(tokenFile, "daemon-key\n");
    a.env = { MERGE_RECORDS_URL: "http://app.test/", MERGE_RECORDS_TOKEN_FILE: tokenFile };
    const f = await read(10, a, g);
    expect(g.graphql()).toEqual([]);
    expect(f.read).toMatchObject({ source: "stored" });
    expect(a.asked).toContain("/api/backlog/10?workspaceId=ws1&pull=1");
  });

  test("a PR the app stores with a head the remote no longer has there is read from GitHub, and it is the GitHub head that is judged", async () => {
    const g = gh({ view: () => ({ headRefOid: heads[11] }) });
    const f = await read(10, app({ pulls: (n) => storedPull(n, { head: "a".repeat(40) }) }), g);
    expect(g.calls.some((c) => c[0] === "pr" && c[1] === "view")).toBe(true);
    expect(f.head).toBe(heads[11]);
    expect(f.read).toMatchObject({ source: "github" });
  });

  test.each([
    ["is not stored", (n: number) => (n === 10 ? undefined : storedPull(n))],
    ["has its file list cut at 100 (fileChanges null)", (n: number) => storedPull(n, { fileChanges: null })],
    ["has its merge state still UNKNOWN", (n: number) => storedPull(n, { mergeStateStatus: "UNKNOWN" })],
    ["has no merge state kept yet (null)", (n: number) => storedPull(n, { mergeStateStatus: null })],
    ["has no head kept yet (null)", (n: number) => storedPull(n, { head: null })],
    ["is no longer open", (n: number) => storedPull(n, { state: "MERGED" })],
    ["has no Backlog-Task: mark kept yet (null)", (n: number) => storedPull(n, { backlogTask: null })],
  ])("a PR that %s is read from GitHub", async (_name, pulls) => {
    const g = gh();
    const f = await read(10, app({ pulls }), g);
    expect(g.calls.filter((c) => c[0] === "pr" && c[1] === "view")).toHaveLength(1);
    expect(f.read).toMatchObject({ source: "github" });
    expect(f.head).toBe(heads[10]);
  });

  test("a stored PR whose body has a Backlog-Task: line has no Task, as GitHub's body gives", async () => {
    const g = gh();
    const f = await read(10, app({ pulls: (n) => storedPull(n, { backlogTask: true }) }), g);
    expect(f.read).toMatchObject({ source: "stored" });
    expect(f.task).toBeUndefined();
    expect(g.graphql()).toEqual([]);
  });

  test("a daemon that does not know ?pull=1 (it answers the Issue) is not taken for the PR", async () => {
    expect(storedPullOf(10, { source: "stored", ...detail(ISSUES[5]!) })).toBeNull();
    const g = gh();
    expect((await read(10, app({ oldDaemon: true }), g)).read).toMatchObject({ source: "github" });
  });

  test("a PR above that the app does not store sends the stack walk to GitHub; an Issue it does not store sends the Task read to GitHub", async () => {
    const g = gh();
    const f = await read(10, app({ pulls: (n) => (n === 12 ? undefined : storedPull(n)) }), g);
    expect(g.calls.filter((c) => c[0] === "pr" && c[1] === "list").length).toBeGreaterThan(0);
    expect(f.read).toMatchObject({ source: "stored" });
    const g2 = gh();
    const f2 = await read(10, app({ issues: { 5: ISSUES[5]! } }), g2);
    expect(g2.calls.filter((c) => c[1] === "graphql")).toHaveLength(1);
    expect(f2.task?.numbers).toEqual([5]);
  });

  test("with no app given at all (no BACKLOG_URL, no MERGE_RECORDS_URL) a stored PR and a stored Issue read as not stored, whatever way the kit would ask GitHub", async () => {
    const reads = storedReads({ PATH: process.env.PATH }, REPO, { root: work, url: bare });
    expect(await reads.pull(10)).toBeNull();
    expect(await reads.issue(5)).toBeNull();
  });

  test("the app not reached is not judged (the read throws), and GitHub is not asked in its place", async () => {
    const g = gh();
    await expect(read(10, app({ down: true }), g)).rejects.toThrow(/保存値を読めない/);
    expect(g.graphql()).toEqual([]);
  });
});

describe("the gate command on the stored records", () => {
  test("a stack's verdict comes out with GraphQL out of budget, and each PR says where it was read from and when", async () => {
    const a = app();
    const tokenFile = join(dir, "key");
    writeFileSync(tokenFile, "k\n");
    const fetch = (async (url: string) => (String(url).includes("/api/merge-records") ? Response.json({ jobs: [], granted: null, direct: false }) : a.fetch(url))) as unknown as typeof globalThis.fetch;
    const env = { ...a.env, MERGE_RECORDS_URL: "http://app.test", MERGE_RECORDS_TOKEN_FILE: tokenFile };
    const g = gh({ limit: true });
    const out: string[] = [];
    const code = await main(["11", "--repo", REPO], g.run, (l) => out.push(l), () => {}, () => REPO, undefined, work, { env, fetch });
    // no review or CI is recorded in this fake app: the verdict is stop, but it is made
    expect(code).toBe(1);
    expect(JSON.parse(out.join("\n"))).toMatchObject({ verdict: "stop", read: "保存値（最終取得 2026-05-28T20:26:40.000Z）" });
    expect(g.graphql()).toEqual([]);
  });
});

describe("the merge reads GitHub once, just before it", () => {
  // each PR of the stack has a main review of its head in the app's records and a passing CI run: the verdict is merge
  const reviews = () => STACK.map((n) => ({ id: n, kind: "review", taskId: "task_1", pr: n, runner: "claude", status: "pass", exitCode: 0, startedAt: 1, endedAt: 2, repo: REPO, head: heads[n], base: null, as: null, kinds: [], result: { review: { findings: [], firstLine: "[claude] review" } } }));
  const run = async (args: string[], g: ReturnType<typeof gh>) => {
    const a = app();
    const tokenFile = join(dir, "key");
    writeFileSync(tokenFile, "k\n");
    const fetch = (async (url: string) => (String(url).includes("/api/merge-records") ? Response.json({ jobs: reviews(), granted: null, direct: false }) : a.fetch(url))) as unknown as typeof globalThis.fetch;
    const env = { ...a.env, MERGE_RECORDS_URL: "http://app.test", MERGE_RECORDS_TOKEN_FILE: tokenFile };
    const out: string[] = [];
    const errs: string[] = [];
    const code = await main([...args, "--repo", REPO], g.run, (l) => out.push(l), (e) => errs.push(e), () => REPO, undefined, work, { env, fetch });
    return { code, out: out.join("\n"), errs, merges: g.calls.filter((c) => (c[0] === "pr" && c[1] === "merge") || c[0] === "stack") };
  };

  test("a four-PR stack is judged and merged with four GraphQL calls or fewer", async () => {
    const g = gh({ ci: true });
    const r = await run(["13", "--merge-stack"], g);
    expect(r.errs).toEqual([]);
    expect(JSON.parse(r.out)).toMatchObject({ verdict: "merge" });
    expect(r.code).toBe(0);
    expect(r.merges).toEqual([["stack", "merge", "13", "--rebase", "-y"]]);
    expect(g.graphql().length).toBeLessThanOrEqual(4);
    // the one read of the PRs just before the merge, and the merge itself
    expect(g.graphql().map((c) => `${c[0]} ${c[1]}`)).toEqual(["api graphql", "stack merge"]);
  });

  test("a head GitHub has now that is not the judged one stops the merge, in --merge and in --merge-stack", async () => {
    const moved = (n: number) => (n === 12 || n === 10 ? { headRefOid: "f".repeat(40) } : {});
    const stack = await run(["13", "--merge-stack"], gh({ ci: true, live: moved }));
    expect([stack.code, stack.merges]).toEqual([1, []]);
    expect(stack.errs).toEqual([expect.stringContaining("#10 の head が変わった")]);
    const single = await run(["10", "--merge"], gh({ ci: true, live: moved }));
    expect([single.code, single.merges]).toEqual([1, []]);
    expect(single.errs).toEqual([expect.stringContaining("#10 の head が変わった")]);
    // a base that is not the judged one, too
    expect((await run(["10", "--merge"], gh({ ci: true, live: () => ({ baseRefName: "other" }) }))).merges).toEqual([]);
  });

  test("a merge state that is not the judged one is judged again at the state: BLOCKED stops, and nothing is merged", async () => {
    const r = await run(["13", "--merge-stack"], gh({ ci: true, live: (n) => (n === 11 ? { mergeStateStatus: "BLOCKED" } : {}) }));
    expect([r.code, r.merges]).toEqual([1, []]);
    expect(r.out).toContain("mergeStateStatus が CLEAN でない: BLOCKED");
  });

  test("a merge state GitHub is still working out (UNKNOWN) just before the merge is not a change: the judged verdict stands and it merges", async () => {
    const r = await run(["13", "--merge-stack"], gh({ ci: true, live: (n) => (n === 11 ? { mergeStateStatus: "UNKNOWN" } : {}) }));
    expect([r.code, r.merges]).toEqual([0, [["stack", "merge", "13", "--rebase", "-y"]]]);
  });

  test("a 403 that is not about the limit (a token without the scope) is not reported as the limit", async () => {
    const g = gh({ ci: true });
    const fail = g.run;
    const denied = { ...g, run: async (a: string[]) => { if (a[0] === "api" && a[1] === "graphql" && a.some((x) => x.includes("defaultBranchRef"))) throw new Error("gh api failed: Resource not accessible by integration (HTTP 403)"); return fail(a); } };
    const r = await run(["10", "--merge"], denied);
    expect(r.merges).toEqual([]);
    expect(r.errs.join("\n")).not.toContain("上限の待ち");
  });

  test("GitHub's limit on that read is exit 2 with the time GitHub gives and the verdict that was made; `pr merge` and `stack merge` are not called", async () => {
    for (const [args, ] of [[["13", "--merge-stack"]], [["10", "--merge"]]] as const) {
      const g = gh({ ci: true });
      const fail = g.run;
      const limited = { ...g, run: async (a: string[]) => { if (a[0] === "api" && a[1] === "graphql" && a.some((x) => x.includes("defaultBranchRef"))) { g.calls.push(a); throw new Error("gh api failed: GraphQL: API rate limit already exceeded (HTTP 403)"); } return fail(a); } };
      const r = await run([...args], limited);
      expect([r.code, r.merges]).toEqual([2, []]);
      expect(r.errs).toEqual([`判定は merge。GitHub の上限の待ち（${new Date(1790000000_000).toISOString()} まで）のためマージしていない`]);
    }
  });
});
