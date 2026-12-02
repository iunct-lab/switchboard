// test-reads: none
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BacklogRepositoryKey } from "@switchboard/protocol";
import { BacklogError, type GhRunner } from "./backlog-gh.ts";
import { issuesEtag } from "./backlog-fetch.ts";
import { BacklogSync, importGithubSnapshot, POLL_MIN_MS } from "./backlog-sync.ts";
import { Db } from "./db.ts";
import { githubHost } from "../../../ops-kit/src/gh.ts";

// The parts of an import that need no GraphQL list: the one REST call that tells whether the Issues changed, and a read of only the numbers named.

let dir: string;
let repoDir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard-detect-"));
  db = new Db(join(dir, "switchboard.db"));
  repoDir = join(dir, "app");
  mkdirSync(repoDir);
  git(repoDir, "init", "-q");
  git(repoDir, "remote", "add", "origin", "https://github.com/acme/app.git");
  db.upsertWorkspace({ id: "ws_app", name: "app", path: repoDir, kind: "repo" });
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
const git = (cwd: string, ...args: string[]) => Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "ignore", stderr: "ignore" });

const KEY: BacklogRepositoryKey = { service: "github", host: githubHost(), repository: "acme/app" };
const ws = () => ({ id: "ws_app", path: repoDir });

test("issuesEtag: 304 は変わらず、200 は新しい ETag", async () => {
  const seen: string[][] = [];
  const gh: GhRunner = async (args) => {
    seen.push(args);
    const sent = args.find((a) => a.startsWith("If-None-Match:"));
    if (sent === "If-None-Match: W/\"v1\"") return { code: 1, stdout: "HTTP/2.0 304 Not Modified\r\nEtag: W/\"v1\"\r\n\r\n", stderr: "gh: HTTP 304\n" };
    if (args.includes("limited")) return { code: 1, stdout: "", stderr: "" };
    return { code: 0, stdout: "HTTP/2.0 200 OK\r\nEtag: W/\"v2\"\r\nContent-Type: application/json\r\n\r\n[]", stderr: "" };
  };
  expect(await issuesEtag(gh, "/x", "acme/app", null)).toEqual({ status: 200, etag: "W/\"v2\"" });
  expect(seen[0]!.some((a) => a.startsWith("If-None-Match"))).toBe(false);
  expect(seen[0]!.at(-1)).toBe("repos/acme/app/issues?state=all&sort=updated&direction=desc&per_page=1");
  expect(await issuesEtag(gh, "/x", "acme/app", "W/\"v1\"")).toEqual({ status: 304, etag: "W/\"v1\"" });
  expect(await issuesEtag(gh, "/x", "acme/app", "W/\"v0\"")).toEqual({ status: 200, etag: "W/\"v2\"" });

  const limit: GhRunner = async () => ({ code: 1, stdout: "HTTP/2.0 403 Forbidden\r\nRetry-After: 60\r\n\r\n{\"message\":\"rate limit\"}", stderr: "gh: rate limit (HTTP 403)\n" });
  const error = await issuesEtag(limit, "/x", "acme/app", null).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(BacklogError);
  expect((error as BacklogError).response).toMatchObject({ status: 403, headers: { "retry-after": "60" } });
});

const label = (name: string) => ({ totalCount: 1, nodes: [{ name }] });
const issue = (n: number, labels: string, over: Record<string, unknown> = {}) => ({
  id: `I_${n}`, number: n, title: `T${n}`, url: `https://github.com/acme/app/issues/${n}`, state: "OPEN", body: "", createdAt: "2026-10-01T00:00:00Z", updatedAt: `2026-10-0${n % 9 || 1}T00:00:00Z`,
  milestone: null, parent: null, labels: label(labels), subIssues: { totalCount: 0, nodes: [] },
  comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, projectItems: { totalCount: 0, nodes: [] }, ...over,
});
const pr = (n: number, over: Record<string, unknown> = {}) => ({
  id: `PR_${n}`, number: n, state: "OPEN", isDraft: false, updatedAt: "2026-10-05T00:00:00Z", headRefName: `sb/${n}-x`, headRefOid: `sha${n}`, body: "",
  comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }, labels: { totalCount: 0, nodes: [] }, files: { totalCount: 0, nodes: [] }, ...over,
});
const none = { pageInfo: { hasNextPage: false, endCursor: null } };

/** A fake GitHub: what the lists hold, and what a read by number answers. Every call is written to `calls`. */
function fakeGh(world: { issues: unknown[]; pulls: unknown[]; byNumber?: (n: number) => unknown }) {
  const calls: string[] = [];
  const gh: GhRunner = async (args) => {
    if (args[0] === "repo") { calls.push("repo view"); return { code: 0, stdout: "acme/app true\n", stderr: "" }; }
    if (args[0] === "variable") return { code: 0, stdout: "https://github.com/orgs/acme/projects/1\n", stderr: "" };
    const query = args.find((a) => a.startsWith("query="))!.slice(6);
    if (query.includes("ProjectV2FieldCommon{ name dataType }")) return { code: 0, stdout: JSON.stringify({ data: { repositoryOwner: { projectV2: { id: "PVT_1", fields: { nodes: [{ name: "Status", dataType: "SINGLE_SELECT", options: [{ name: "Ready" }] }] } } } } }), stderr: "" };
    if (query.includes("issueOrPullRequest")) {
      const numbers = [...query.matchAll(/w(\d+): /g)].map((m) => Number(m[1]));
      calls.push(`recheck ${numbers.join(",")}`);
      return { code: 0, stdout: JSON.stringify({ data: { repository: Object.fromEntries(numbers.map((n) => [`w${n}`, world.byNumber!(n)])) } }), stderr: "" };
    }
    if (/w\d+: issue\(number:/.test(query)) { calls.push("items"); return { code: 0, stdout: JSON.stringify({ data: { repository: {} } }), stderr: "" }; }
    const kind = query.includes("pullRequests(") ? "pulls" : query.includes("states:[OPEN,CLOSED]") ? "changed" : "open";
    calls.push(kind);
    const nodes = kind === "pulls" ? world.pulls : kind === "changed" ? world.issues : world.issues.map((i) => ({ number: (i as { number: number }).number, milestone: null, projectItems: { totalCount: 0, nodes: [] } }));
    return { code: 0, stdout: JSON.stringify({ data: { repository: { issues: { ...none, nodes }, pullRequests: { ...none, nodes } } } }), stderr: "" };
  };
  return { gh, calls };
}

const PBI_WAITING = issue(12, "type:pbi", { comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "C_1", body: "<!-- pbi-complete:release waits=60 -->", createdAt: "2026-10-02T00:00:00Z" }] } });
const MERGED = (n: number) => ({ __typename: "PullRequest", ...pr(n, { state: "MERGED", mergedAt: "2026-10-08T00:00:00Z" }) });

/** A full import first, so the workspace has the source a read of only the numbers starts from. */
async function seed(issues: unknown[], pulls: unknown[], byNumber?: (n: number) => unknown) {
  const world = fakeGh({ issues, pulls, byNumber });
  await importGithubSnapshot(world.gh, db, ws(), Date.parse("2026-11-01T00:00:00Z"));
  return db.getWorkspaceBacklogSource("ws_app")!;
}

test("番号の読みが要らなければ gh を呼ばない", async () => {
  const source = await seed([issue(12, "type:pbi")], []);
  const before = db.getBacklogRepository(KEY)!;
  const { gh, calls } = fakeGh({ issues: [], pulls: [] });
  const imported = await importGithubSnapshot(gh, db, ws(), Date.parse("2026-12-01T00:00:00Z"), undefined, false, true, [], { source });
  expect(calls).toEqual([]);
  expect(imported.changed).toBe(false);
  const after = db.getBacklogRepository(KEY)!;
  expect(after.lastSuccessfulSync).toBe(Date.parse("2026-12-01T00:00:00Z"));
  expect(after.lastSuccessfulSync).toBeGreaterThan(before.lastSuccessfulSync!);
  expect(after.cursor).toBe(before.cursor);
  expect(db.getWorkspaceBacklogSource("ws_app")).toEqual(source);
});

test("番号だけの取込みは待ちの相手だけを読む", async () => {
  const source = await seed([PBI_WAITING], [pr(50)], (n) => MERGED(n));
  expect(db.listBacklogRecords(KEY).find((r) => r.externalId === "PR_50")?.fetchState).toBe("fetched");
  const { gh, calls } = fakeGh({ issues: [], pulls: [], byNumber: (n) => MERGED(n) });
  await importGithubSnapshot(gh, db, ws(), Date.parse("2026-12-01T00:00:00Z"), undefined, false, true, [], { source });
  expect(calls).toEqual(["recheck 60"]);
  expect(db.listBacklogRecords(KEY).filter((r) => r.objectKind === "pull-request").map((r) => [r.externalId, r.fetchState])).toEqual([["PR_50", "fetched"], ["PR_60", "fetched"]]);
});

test("origin が違えば番号だけにしない", async () => {
  const source = await seed([issue(12, "type:pbi")], []);
  git(repoDir, "remote", "set-url", "origin", "https://github.com/acme/other.git");
  const { gh, calls } = fakeGh({ issues: [], pulls: [] });
  await importGithubSnapshot(gh, db, ws(), Date.parse("2026-12-01T00:00:00Z"), undefined, false, true, [], { source }).catch(() => undefined);
  expect(calls).toContain("repo view");
});

// The poll's two steps: the one REST call that tells whether the repository changed, then (200) the light read or (304) the numbers only.

const T0 = Date.parse("2026-12-01T00:00:00Z");
const syncs: BacklogSync[] = [];
afterEach(() => {
  for (const s of syncs.splice(0)) s.stop();
});

/** GitHub's side of the one REST call: `etag` is what the repository's Issues are at (bumped when the world changes), `restFails` answers it 500. Every GraphQL call goes to `fake`. */
function github(fake: ReturnType<typeof fakeGh>, delayMs = 0) {
  const state = { etag: "W/\"v1\"", restFails: false, onGraphql: undefined as ((args: string[]) => { code: number; stdout: string; stderr: string } | undefined) | undefined, asked: [] as Array<string | null>, rest: 0 };
  const gh: GhRunner = async (args, cwd) => {
    if (args[0] !== "api" || args.some((a) => a.startsWith("query="))) return state.onGraphql?.(args) ?? fake.gh(args, cwd);
    const sent = args.find((a) => a.startsWith("If-None-Match: "))?.slice(15) ?? null;
    state.rest++;
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    state.asked.push(sent);
    if (state.restFails) return { code: 1, stdout: "HTTP/2.0 500 Server Error\r\n\r\n", stderr: "gh: HTTP 500\n" };
    if (sent === state.etag) return { code: 1, stdout: `HTTP/2.0 304 Not Modified\r\nEtag: ${state.etag}\r\n\r\n`, stderr: "gh: HTTP 304\n" };
    return { code: 0, stdout: `HTTP/2.0 200 OK\r\nEtag: ${state.etag}\r\n\r\n[]`, stderr: "" };
  };
  return { gh, state };
}

/** A daemon's sync that has imported twice (the second took the ETag), so the next poll can ask with it. */
async function polled(world: { issues: unknown[]; pulls: unknown[]; byNumber?: (n: number) => unknown }, delayMs = 0) {
  const fake = fakeGh(world);
  const remote = github(fake, delayMs);
  let now = T0;
  const sync = new BacklogSync(db, remote.gh, () => now);
  syncs.push(sync);
  sync.startPolling();
  const space = () => db.getWorkspace("ws_app")!;
  await sync.sync(space());
  now += POLL_MIN_MS;
  await sync.sync(space(), undefined, { poll: true });
  now += POLL_MIN_MS;
  fake.calls.length = 0;
  remote.state.asked.length = 0;
  return { sync, fake, remote, space, tick: () => (now += POLL_MIN_MS), now: () => now };
}
const idle = (): { issues: unknown[]; pulls: unknown[]; byNumber?: (n: number) => unknown } => ({ issues: [issue(12, "type:pbi")], pulls: [], byNumber: (n) => MERGED(n) });
const records = (d: Db) => Object.fromEntries(d.listBacklogRecords(KEY).map((r) => [`${r.objectKind}:${r.externalId}`, { state: r.fetchState, remote: r.remote }]));

test("定期の取込みは 304 なら GraphQL を呼ばない", async () => {
  const t = await polled(idle());
  const before = records(db);
  const last = db.getBacklogRepository(KEY)!.lastSuccessfulSync!;
  await t.sync.sync(t.space(), undefined, { poll: true });
  expect(t.remote.state.asked).toEqual(["W/\"v1\""]);
  expect(t.fake.calls).toEqual([]);
  expect(records(db)).toEqual(before);
  expect(db.getBacklogRepository(KEY)!.lastSuccessfulSync).toBe(t.now());
  expect(db.getBacklogRepository(KEY)!.lastSuccessfulSync).toBeGreaterThan(last);
  // nothing changed: the next wait is twice the one before (60 s, 120 s, now 240 s)
  expect(t.sync.nextPoll("ws_app")! - t.now()).toBe(4 * POLL_MIN_MS);
});

test("304 でも番号の読みが要れば、その読みだけ", async () => {
  const t = await polled({ issues: [PBI_WAITING], pulls: [], byNumber: (n) => MERGED(n) });
  await t.sync.sync(t.space(), undefined, { poll: true });
  expect(t.remote.state.asked).toEqual(["W/\"v1\""]);
  expect(t.fake.calls).toEqual(["recheck 60"]);
});

test("304 でも everyImport の listener は呼ばれ、imported は呼ばれない", async () => {
  const t = await polled(idle());
  const every: string[] = [];
  const changed: string[] = [];
  t.sync.onImported((id) => changed.push(id), {});
  t.sync.onImported((id) => every.push(id), { every: true });
  await t.sync.sync(t.space(), undefined, { poll: true });
  expect(t.fake.calls).toEqual([]);
  expect(every).toEqual(["ws_app"]);
  expect(changed).toEqual([]);
});

/** One scenario: both stores begin at the same world, which then changes by `mutate`; what a poll that saw 200 stored, against what a light read with no question stored. */
const mutations: Array<[string, (w: { issues: unknown[]; pulls: unknown[] }) => void]> = [
  ["Issue の更新", (w) => void (w.issues = [issue(12, "type:pbi", { title: "Renamed", updatedAt: "2026-11-20T00:00:00Z" })])],
  ["PR の push", (w) => void (w.pulls = [pr(50, { headRefOid: "sha-new", updatedAt: "2026-11-20T00:00:00Z" })])],
  ["PR のコメント", (w) => void (w.pulls = [pr(50, { comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ id: "C_9", body: "hi", createdAt: "2026-11-20T00:00:00Z" }] } })])],
  ["ラベルの付け外し", (w) => void (w.issues = [issue(12, "type:task", { updatedAt: "2026-11-20T00:00:00Z" })])],
];
for (const [name, mutate] of mutations) {
  test(`200 なら今の軽い読みと同じ保存値: ${name}`, async () => {
    const world = { ...idle(), pulls: [pr(50)] as unknown[] };
    const t = await polled(world);
    mutate(world);
    t.remote.state.etag = "W/\"v2\"";
    await t.sync.sync(t.space(), undefined, { poll: true });
    expect(t.remote.state.asked).toEqual(["W/\"v1\""]);
    // the same world read by light imports with no question asked
    const plain = new Db(join(dir, "plain.db"));
    try {
      plain.upsertWorkspace({ id: "ws_app", name: "app", path: repoDir, kind: "repo" });
      const control = { ...idle(), pulls: [pr(50)] as unknown[] };
      const fake = fakeGh(control);
      await importGithubSnapshot(fake.gh, plain, ws(), T0);
      await importGithubSnapshot(fake.gh, plain, ws(), T0 + POLL_MIN_MS, undefined, false, false);
      mutate(control);
      await importGithubSnapshot(fake.gh, plain, ws(), T0 + 3 * POLL_MIN_MS, undefined, false, false);
      expect(records(db)).toEqual(records(plain));
      expect(records(db)["issue:I_12"] ?? records(db)["pull-request:PR_50"]).toBeDefined();
    } finally {
      plain.close();
    }
  });
}

test("同じリポジトリの 2 つの workspace の検知は 1 回", async () => {
  const t = await polled(idle(), 20);
  const other = join(dir, "app2");
  mkdirSync(other);
  git(other, "init", "-q");
  git(other, "remote", "add", "origin", "https://github.com/acme/app.git");
  db.upsertWorkspace({ id: "ws_app2", name: "app2", path: other, kind: "repo" });
  await t.sync.sync(db.getWorkspace("ws_app2")!);
  await t.sync.sync(db.getWorkspace("ws_app2")!, undefined, { poll: true });
  t.remote.state.asked.length = 0;
  t.fake.calls.length = 0;
  await Promise.all([t.sync.sync(t.space(), undefined, { poll: true }), t.sync.sync(db.getWorkspace("ws_app2")!, undefined, { poll: true })]);
  expect(t.remote.state.asked).toEqual(["W/\"v1\""]);
  expect(t.fake.calls).toEqual([]);
});

const CHANGED = (args: string[]) => args.some((a) => a.includes("states:[OPEN,CLOSED]"));

test("保存しなかった取込みでは ETag が進まない", async () => {
  const t = await polled(idle());
  const space = t.space();
  // a read that fails halfway: GitHub is at v2, the poll saw 200 and its read of the changed Issues is refused
  t.remote.state.etag = "W/\"v2\"";
  t.remote.state.onGraphql = (args) => (CHANGED(args) ? { code: 1, stdout: "", stderr: "gh: GraphQL error" } : undefined);
  await expect(t.sync.sync(space, undefined, { poll: true })).rejects.toThrow();
  t.remote.state.onGraphql = undefined;
  t.remote.state.asked.length = 0;
  t.fake.calls.length = 0;
  t.tick();
  // it asks with v1 again, gets 200 and reads
  await t.sync.sync(space, undefined, { poll: true });
  expect(t.remote.state.asked).toEqual(["W/\"v1\""]);
  expect(t.fake.calls).toContain("changed");
  // that one stored: now v2 is the ETag, and the next poll is answered 304
  t.remote.state.asked.length = 0;
  t.fake.calls.length = 0;
  t.tick();
  await t.sync.sync(space, undefined, { poll: true });
  expect(t.remote.state.asked).toEqual(["W/\"v2\""]);
  expect(t.fake.calls).toEqual([]);

  // a write of the daemon lands while the poll reads: what it read is not stored, and neither is its ETag
  t.remote.state.etag = "W/\"v3\"";
  t.remote.state.onGraphql = (args) => {
    if (CHANGED(args) && !t.remote.state.restFails) {
      // the import that reads the write back takes no ETag (its question fails), so the only v3 there is was the superseded one's
      t.remote.state.restFails = true;
      t.sync["written"](space);
    }
    return undefined;
  };
  t.tick();
  await t.sync.sync(space, undefined, { poll: true });
  t.remote.state.onGraphql = undefined;
  t.remote.state.restFails = false;
  t.remote.state.asked.length = 0;
  t.fake.calls.length = 0;
  t.tick();
  await t.sync.sync(space, undefined, { poll: true });
  expect(t.remote.state.asked).toEqual(["W/\"v2\""]);
  expect(t.fake.calls).toContain("changed");
});

test("通知・読み戻し・再読込は確かめずに読む", async () => {
  const t = await polled(idle());
  const space = t.space();
  const cases: Array<[string, () => Promise<void>]> = [
    ["通知", () => t.sync.sync(space, { echo: false })],
    ["読み戻し", () => t.sync.sync(space, undefined, { readBack: true })],
    ["再読込", () => t.sync.sync(space, undefined, { full: true })],
  ];
  for (const [name, run] of cases) {
    t.remote.state.asked.length = 0;
    t.fake.calls.length = 0;
    t.tick();
    await run();
    // GitHub would answer 304 to the stored ETag; the import asks with no condition and reads all the same
    expect([name, t.remote.state.asked]).toEqual([name, [null]]);
    expect([name, t.fake.calls.includes("changed")]).toEqual([name, true]);
  }
});

test("通知・読み戻し・再読込の ETag は一覧を読む前に取る", async () => {
  const t = await polled(idle(), 20);
  const space = t.space();
  // how many REST answers had come back when the first list read went out (the repository and the Project may go before)
  let answeredAtRead = -1;
  t.remote.state.onGraphql = (args) => {
    const list = CHANGED(args) || args.some((a) => a.includes("pullRequests("));
    if (list && answeredAtRead < 0) answeredAtRead = t.remote.state.asked.length;
    return undefined;
  };
  t.tick();
  await t.sync.sync(space, undefined, { readBack: true });
  // an answer taken after the read could name an Issue change the read did not see, and the next poll would skip it
  expect(answeredAtRead).toBe(1);
});
