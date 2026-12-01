// test-reads: packages/core/fixtures/ scripts/parallel-guard.ts
import { expect, jest, test } from "bun:test";
import { editStoredIssue } from "./backlog-edit.ts";
import { fakeGithub, importsToo, makeSync, S, useSendDb } from "./api-test-harness.ts";
import { Db } from "./db.ts";
import type { GhRunner } from "./backlog-gh.ts";
import { GithubCallLog, githubCallsKeepMs, githubCallsSummary, recordingGh, withTrigger } from "./github-calls.ts";
import { noCall } from "../../../ops-kit/src/gh.ts";
import { withCost } from "./backlog-send.ts";

let dir: string;
let db: Db;
let t = 1_000_000;
useSendDb({ get dir() { return dir; }, set dir(v) { dir = v; }, get db() { return db; }, set db(v) { db = v; }, get t() { return t; }, set t(v) { t = v; } });

const DAY = 24 * 3600 * 1000;
const rowsOf = () => db.sqlite.query("SELECT * FROM github_calls ORDER BY at, rowid").all() as Array<Record<string, unknown>>;

/** The fake GitHub's GraphQL answers carry what GitHub adds: the cost in the body (only when the query asked for `rateLimit`), the budget left in the headers. */
const withBudget = (gh: GhRunner): GhRunner => async (args, cwd) => {
  const r = await gh(args, cwd);
  const query = args.find((a) => a.startsWith("query="));
  if (r.code !== 0 || !query) return r;
  // an answer may already carry headers (the send's); the budget goes among them
  const [head, body] = r.stdout.startsWith("HTTP") ? (r.stdout.split(/\r?\n\r?\n/, 2) as [string, string]) : ["HTTP/2.0 200 OK", r.stdout];
  if (!body.startsWith("{")) return r;
  const answer = JSON.parse(body) as { data: Record<string, unknown> };
  if (/^query=\s*mutation/.test(query) && query.includes("rateLimit")) throw new Error("a mutation asked for rateLimit, which it has not");
  if (/rateLimit\{ cost \}\s*\}$/.test(query)) answer.data.rateLimit = { cost: 3 };
  else if (query.includes("rateLimit")) throw new Error("rateLimit is not at the end of the block");
  return { ...r, stdout: `${head}\nx-ratelimit-remaining: 4321\nx-ratelimit-resource: graphql\nx-ratelimit-reset: 1700000000\n\n${JSON.stringify(answer)}` };
};

test("an import by a poll and a send are saved as rows of github_calls, named by what asked, and no row holds an argument, a query or a body", async () => {
  jest.useFakeTimers();
  try {
    const g = fakeGithub();
    const ws = db.upsertWorkspace({ name: "app", path: dir, kind: "repo" });
    db.setWorkspaceBacklogSource(ws.id, S);
    const log = new GithubCallLog((rows, keepMs) => db.insertGithubCalls(rows, keepMs));
    let now = Date.now(); // inside the keep period, or the write drops the rows at once
    // BacklogSync measures through the sink; everything else would go through `recordingGh`
    const sync = makeSync(db, withBudget(importsToo(g)), () => now, log.sink);
    const settled = async () => {
      for (let i = 0; i < 1000 && sync.read(ws).syncing; i++) await Promise.resolve();
    };
    sync.startPolling();
    await sync.sync(ws); // the first read: no trigger named it
    // the poll's timer fires: its import is named `poll`
    const wait = sync.nextPoll(ws.id)! - now;
    now += wait;
    jest.advanceTimersByTime(wait);
    await settled();
    // a send: the edit goes to GitHub, and its calls are named `send`
    const title = "送る題 SECRET-TITLE";
    editStoredIssue(db, S, 12, { title });
    await sync.send(ws);
    log.flush();

    const rows = rowsOf();
    const polled = rows.filter((r) => r.trigger === "poll");
    expect(polled.length).toBeGreaterThan(0);
    expect(polled.find((r) => r.cost !== null && r.repo !== null)).toMatchObject({ op: "api graphql", kind: "call", repo: "acme/app", ok: 1, failure: null, cost: 3, remaining: 4321, resource: "graphql", reset_at: 1_700_000_000_000, task_id: null });
    const sent = rows.filter((r) => r.trigger === "send" && r.op === "api rest");
    expect(sent.length).toBeGreaterThan(0);
    expect(sent[0]).toMatchObject({ repo: "acme/app", ok: 1, cost: null });
    // a read the send makes asks for the points too
    expect(rows.filter((r) => r.trigger === "send" && r.op === "api graphql" && r.cost === 3).length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.trigger === "other").length).toBeGreaterThan(0);
    // nothing of the request is kept: no query, no `-f` value, no body
    const text = JSON.stringify(rows);
    for (const leak of ["query", "SECRET-TITLE", "-f", "--input", "PATCH", "repos/acme"]) expect(text).not.toContain(leak);
    sync.stop();
  } finally {
    jest.useRealTimers();
  }
});

test("the runner the daemon's other paths use measures each call once, with the trigger of the async context, and a throwing runner is a failed call", async () => {
  const log = new GithubCallLog((rows, keepMs) => db.insertGithubCalls(rows, keepMs));
  const gh = recordingGh(async (args) => { if (args[0] === "boom") throw new Error("spawn failed"); return { code: 0, stdout: "", stderr: "" }; }, log.sink);
  await withTrigger("start", () => gh(["pr", "view", "5", "-R", "acme/app", "--secret-flag", "value"], "/x"));
  await gh(["issue", "list"], "/x");
  await gh(["boom"], "/x").catch(() => undefined);
  log.flush();
  expect(rowsOf().map((r) => [r.op, r.trigger, r.ok, r.repo])).toEqual([["pr view", "start", 1, "acme/app"], ["issue list", "other", 1, null], ["boom", "other", 0, null]]);
  expect(JSON.stringify(rowsOf())).not.toContain("secret-flag");
});

test("SWITCHBOARD_GITHUB_CALLS_KEEP_DAYS sets the period (7 days otherwise): a row older than it goes at the next write, a younger one stays", () => {
  expect(githubCallsKeepMs({})).toBe(7 * DAY);
  expect(githubCallsKeepMs({ SWITCHBOARD_GITHUB_CALLS_KEEP_DAYS: "1" })).toBe(DAY);
  for (const bad of ["0", "-3", "x", ""]) expect(githubCallsKeepMs({ SWITCHBOARD_GITHUB_CALLS_KEEP_DAYS: bad })).toBe(7 * DAY);
  const at = (ago: number) => ({ ...noCall("backlog", "shared", Date.now() - ago), trigger: "poll" });
  const save = (rows: Parameters<Db["insertGithubCalls"]>[0], keepMs: number) => db.insertGithubCalls(rows, keepMs);
  const first = new GithubCallLog(save);
  first.sink(at(2 * DAY));
  first.flush();
  expect(rowsOf()).toHaveLength(1); // 2 days is inside 7
  const day = new GithubCallLog(save, { SWITCHBOARD_GITHUB_CALLS_KEEP_DAYS: "1" });
  day.sink(at(3600 * 1000));
  day.flush();
  const left = rowsOf();
  expect(left).toHaveLength(1);
  expect(Date.now() - (left[0]!.at as number)).toBeLessThan(DAY);
});

test("a listener's own gh call, now and from a timer it sets, is not named by the import that woke it", async () => {
  const g = fakeGithub();
  const ws = db.upsertWorkspace({ name: "app", path: dir, kind: "repo" });
  db.setWorkspaceBacklogSource(ws.id, S);
  const log = new GithubCallLog((rows, keepMs) => db.insertGithubCalls(rows, keepMs));
  const now = Date.now();
  const sync = makeSync(db, importsToo(g), () => now, log.sink);
  const other = recordingGh(async () => ({ code: 0, stdout: "", stderr: "" }), log.sink);
  const done: Promise<unknown>[] = [];
  const off = sync.onImported(() => {
    off();
    done.push(other(["pr", "view", "5", "-R", "acme/app"], dir));
    done.push(new Promise((res) => setTimeout(() => res(other(["issue", "view", "6", "-R", "acme/app"], dir)), 5)));
  }, { every: true });
  await sync.sync(ws, undefined, { full: true });
  await Promise.all(done);
  log.flush();
  const rows = db.sqlite.query("SELECT op, trigger FROM github_calls WHERE op IN ('pr view', 'issue view') ORDER BY op DESC").all();
  expect(rows).toEqual([{ op: "pr view", trigger: "other" }, { op: "issue view", trigger: "other" }]);
});

test("observed is the largest remaining minus the smallest of a window, so answers that come back out of order do not make it negative", () => {
  const now = Date.now();
  const row = (at: number, remaining: number, resetAt: number) => ({ at, op: "api graphql", kind: "call" as const, host: "github.com", repo: null, trigger: "poll", taskId: null, ok: true, failure: null, cost: 10, remaining, resource: "graphql", resetAt });
  // two calls that ran together: GitHub counted 4990 before 4980, but the second answer came back first
  db.insertGithubCalls([row(now - 2000, 4980, 1), row(now - 1000, 4990, 1), row(now - 500, 4900, 2), row(now - 400, 4950, 2), row(now - 300, 4890, 2)], 3_600_000, now);
  expect(githubCallsSummary(db, 1, now).observed).toEqual([{ resetAt: 1, used: 10 }, { resetAt: 2, used: 60 }]);
});

test("a send's query asks for its cost and a mutation goes as it is, since GitHub refuses rateLimit on a mutation", () => {
  expect(withCost("query($o:String!){ repository(owner:$o){ id } }")).toBe("query($o:String!){ repository(owner:$o){ id }  rateLimit{ cost } }");
  const mutation = "mutation($id:ID!){ updateProjectV2ItemFieldValue(input:{itemId:$id}){ clientMutationId } }";
  expect(withCost(mutation)).toBe(mutation);
});
