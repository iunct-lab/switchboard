import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FlowView } from "@switchboard/protocol";
import { githubHost, outageOf, responseOf } from "../../../ops-kit/src/gh.ts";
import { GithubBudgetCache, type GhRunner } from "./backlog-gh.ts";
import { Db } from "./db.ts";
import { BacklogSync } from "./backlog-sync.ts";
import { fetchMergedPrs, FlowCache } from "./flow.ts";
import { FOREGROUND_RESERVE_SHARE, GithubGate } from "./github-gate.ts";
import { grantHeadOf } from "./server/task-hooks.ts";
import { skillCommandTitle } from "./suggest-title.ts";
import { prFactsFromGh } from "./remote-heads.ts";

// The daemon's `gh` is one runner behind one wait: while a limit or an outage stands, no caller reaches GitHub.

let dir: string;
let db: Db;
let now: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard-gate-"));
  db = new Db(join(dir, "switchboard.db"));
  now = 1_800_000_000_000;
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const LIMITED = { status: 429, headers: { "retry-after": "3600" } };

function world() {
  const calls: string[][] = [];
  const gh: GhRunner = async (args) => (calls.push(args), { code: 0, stdout: "{}", stderr: "" });
  const gate = new GithubGate(db, () => now);
  return { calls, gate, wrapped: gate.wrap(gh) };
}

test("no call reaches GitHub while the gate waits", async () => {
  const { calls, gate, wrapped } = world();
  expect(gate.failed(LIMITED)).toMatchObject({ kind: "primary", until: now + 3_600_000 });
  expect(gate.waiting()).toMatchObject({ until: now + 3_600_000 });

  // the PR's facts for an answer, the head of a grant, the flow's merged PRs, a skill command's title and the budget's read
  await expect(prFactsFromGh(wrapped, dir, "acme/app", 7, now, [])).rejects.toThrow();
  await grantHeadOf({ db, opts: { gh: wrapped, remoteHead: async () => null } } as never, { cwd: dir }, "acme/app", 7);
  await expect(fetchMergedPrs(wrapped, dir, "acme/app", "2026-12-01", undefined, now)).rejects.toThrow();
  expect(await skillCommandTitle("/task-to-pr #12", dir, wrapped)).toBeNull();
  expect(await new GithubBudgetCache(wrapped).get(dir)).toBeNull();

  expect(calls).toEqual([]);
  // the refusal says why and until when, and nothing of the request
  const refused = await wrapped(["pr", "view", "7"], dir);
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain(new Date(now + 3_600_000).toISOString());
  expect(gate.refusalOf(refused)).toBe("primary");
  expect(calls).toEqual([]);
});

test("after the wait the calls go and a success clears it; a refusal is no outage", async () => {
  const { calls, gate, wrapped } = world();
  gate.failed(LIMITED);
  const refused = await wrapped(["pr", "list"], dir);
  // a refused call carries no class of its own: the outage read does not take it for GitHub not answering
  expect(outageOf(responseOf(refused.stdout, refused.stderr), now)).toBeNull();
  now += 3_600_001;
  expect(gate.waiting()).toBeNull();
  await wrapped(["pr", "list"], dir);
  expect(calls).toEqual([["pr", "list"]]);
});

test("a limit the runner is answered with puts every caller off and a later success clears it; a 5xx is that call's", async () => {
  let answer = { code: 1, stdout: "", stderr: "HTTP 503: Service Unavailable" };
  const gate = new GithubGate(db, () => now);
  const calls: string[][] = [];
  const wrapped = gate.wrap(async (args) => (calls.push(args), answer));
  await wrapped(["api", "rate_limit"], dir);
  expect(gate.waiting()).toBeNull();
  answer = { code: 1, stdout: "", stderr: "gh: API rate limit exceeded (HTTP 429)" };
  await wrapped(["api", "rate_limit"], dir);
  expect(gate.waiting()).toMatchObject({ reason: "primary", until: now + 60_000 });
  await wrapped(["api", "rate_limit"], dir);
  expect(calls).toHaveLength(2);
  now += 60_001;
  answer = { code: 0, stdout: "{}", stderr: "" };
  await wrapped(["api", "rate_limit"], dir);
  expect(gate.waiting()).toBeNull();
  expect(calls).toHaveLength(3);
});

test("the wait a repository stored survives a restart and holds the gate; another host's does not", async () => {
  const { calls, gate, wrapped } = world();
  const source = { service: "github", host: githubHost(), repository: "acme/app" } as const;
  db.upsertWorkspace({ id: "ws_gate", name: "app", path: dir, kind: "repo" });
  db.setWorkspaceBacklogSource("ws_gate", { ...source, project: { owner: "acme", number: 1 } });
  db.setBacklogRetryAt(source, now + 5000);
  expect(gate.waiting()).toMatchObject({ until: now + 5000, reason: null });
  expect(gate.waiting("gitlab.example")).toBeNull();
  await wrapped(["pr", "list"], dir);
  expect(calls).toEqual([]);
});

test("background reads hold below the reserve", async () => {
  expect(FOREGROUND_RESERVE_SHARE).toBe(0.2);
  const calls: string[][] = [];
  let remaining = 2000;
  const resetAt = Math.floor(now / 1000) + 30 * 60;
  // every `--include` answer carries GitHub's GraphQL headers, the way gh prints them
  const gh: GhRunner = async (args) => {
    calls.push(args);
    const head = args.includes("--include") ? `HTTP/2.0 200 OK\r\nx-ratelimit-resource: graphql\r\nx-ratelimit-limit: 5000\r\nx-ratelimit-remaining: ${remaining}\r\nx-ratelimit-reset: ${resetAt}\r\n\r\n` : "";
    return { code: 0, stdout: `${head}{}`, stderr: "" };
  };
  const gate = new GithubGate(db, () => now);
  const wrapped = gate.wrap(gh);
  const key = { service: "github", host: githubHost(), repository: "acme/app" } as const;
  const ws = { id: "ws_bg", path: dir };
  db.upsertWorkspace({ id: ws.id, name: "app", path: dir, kind: "repo" });
  db.setWorkspaceBacklogSource(ws.id, { ...key, project: { owner: "acme", number: 1 } });
  const sync = new BacklogSync(db, wrapped, () => now, undefined, true, undefined, gate);
  sync.startPolling();
  const view = { fetchedAt: now, errors: [] } as unknown as FlowView;
  const flow = new FlowCache(async () => (await wrapped(["api", "graphql", "--include", "-f", "query=flow"], dir), { ...view, fetchedAt: now }), () => "", 60_000, () => now, () => gate.heldBudget() !== null);
  const budget = new GithubBudgetCache(wrapped, undefined, () => now, undefined, () => gate.waiting(), () => gate.heldBudget());
  /** The gh calls `fn` made. */
  const made = async (fn: () => unknown) => {
    const before = calls.length;
    await Promise.resolve(fn()).catch(() => undefined);
    return calls.length - before;
  };
  try {
    // plenty left: nothing is held, and the background import asks
    expect(gate.backgroundHold()).toBeNull();
    expect(await made(() => flow.get(true))).toBe(1);
    expect(await made(() => sync.sync(ws, undefined, { background: true }))).toBeGreaterThan(0);

    // 500 of 5000 left, 30 minutes to the reset: the foreground's share is kept
    remaining = 500;
    await wrapped(["api", "graphql", "--include", "-f", "query=x"], dir);
    expect(gate.backgroundHold()).toBe(resetAt * 1000);
    now += 10 * 60_000;
    expect(await made(() => sync.sync(ws, undefined, { background: true }))).toBe(0);
    expect(sync.importError(ws)).toContain(new Date(resetAt * 1000).toISOString());
    // the hold is not told as a limit GitHub answered with
    expect(sync.importError(ws)).not.toContain("利用制限");
    expect(sync.nextPoll(ws.id)).toBe(resetAt * 1000);
    expect(await made(async () => expect(await budget.get(dir)).toEqual({ remaining: 500, limit: 5000, resetsAt: resetAt }))).toBe(0);
    expect(await made(async () => expect((await flow.get(false)).fetchedAt).toBe(now - 10 * 60_000))).toBe(0);

    // what a person or a Task asks for is not held: a send, a full import (?refresh=1), the flow's refresh
    db.applyBacklogEdit(key, { records: [], operations: [{ issue: "I_12", targetKind: "issue", target: "I_12", kind: "set", field: "title", payload: "t", base: "PBI 12" }] });
    expect(await made(() => sync.send(ws))).toBeGreaterThan(0);
    expect(await made(() => sync.sync(ws, undefined, { full: true }))).toBeGreaterThan(0);
    expect(await made(() => flow.get(true))).toBe(1);

    // the window's end ends the hold
    now = resetAt * 1000 + 1;
    expect(gate.backgroundHold()).toBeNull();
    expect(await made(() => sync.sync(ws, undefined, { background: true }))).toBeGreaterThan(0);
  } finally {
    sync.stop();
  }
});

test("a notice folded into the timer's read is not held back by the foreground's share", async () => {
  const calls: string[][] = [];
  const resetAt = Math.floor(now / 1000) + 30 * 60;
  const gh: GhRunner = async (args) => {
    calls.push(args);
    const head = args.includes("--include") ? `HTTP/2.0 200 OK\r\nx-ratelimit-resource: graphql\r\nx-ratelimit-limit: 5000\r\nx-ratelimit-remaining: 500\r\nx-ratelimit-reset: ${resetAt}\r\n\r\n` : "";
    return { code: 0, stdout: `${head}{}`, stderr: "" };
  };
  const gate = new GithubGate(db, () => now);
  const wrapped = gate.wrap(gh);
  const ws = { id: "ws_n", path: dir };
  db.upsertWorkspace({ id: ws.id, name: "app", path: dir, kind: "repo" });
  db.setWorkspaceBacklogSource(ws.id, { service: "github", host: githubHost(), repository: "acme/app", project: { owner: "acme", number: 1 } });
  const sync = new BacklogSync(db, wrapped, () => now, undefined, true, undefined, gate);
  sync.startPolling();
  try {
    await wrapped(["api", "graphql", "--include", "-f", "query=x"], dir);
    expect(gate.backgroundHold()).toBe(resetAt * 1000);
    // the first notice starts an import; a second one inside the hint window is folded into the timer's read
    expect(sync.hint(ws)).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    now += 1_000;
    expect(sync.hint(ws)).toBe(false);
    await new Promise((r) => setTimeout(r, 20));
    // planned for the notice's window, not the GraphQL window's end
    expect(sync.nextPoll(ws.id)!).toBeLessThan(resetAt * 1000);
    // and the timer's read carrying it asks GitHub
    now += 5 * 60_000;
    const before = calls.length;
    await sync.sync(ws, undefined, { poll: true, background: true }).catch(() => undefined);
    expect(calls.length - before).toBeGreaterThan(0);
  } finally {
    sync.stop();
  }
});
