// test-reads: none
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BacklogSource } from "@switchboard/protocol";
import { prFacts } from "./asks.ts";
import type { GhRunner } from "./backlog-gh.ts";
import { Db, type BacklogSnapshotEntry } from "./db.ts";
import { grantHeadOf } from "./server/task-hooks.ts";
import { readPrFacts } from "./remote-heads.ts";

const HEAD = "c".repeat(40);
const OTHER = "d".repeat(40);
const ASKED_AT = Date.parse("2026-10-07T12:00:00Z");
const BEFORE = ASKED_AT - 60_000;
const AFTER = ASKED_AT + 60_000;
const SOURCE: BacklogSource = { service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } };

describe("prFacts of what a reader found", () => {
  const gate = (head: string) => [{ head, startedAt: ASKED_AT - 1000, ask: ["size"], recheck: [] }];
  test("the head, the state and the last commit's time say what changed since the question", () => {
    expect(prFacts({ head: HEAD, state: "OPEN", headCommittedAt: BEFORE }, 12, ASKED_AT, gate(HEAD))).toEqual({ head: HEAD, mergeAsk: "size", judged: true, changes: [] });
    expect(prFacts({ head: HEAD, state: "OPEN", headCommittedAt: AFTER }, 12, ASKED_AT, []).changes).toEqual(["PR #12 に問いの後のコミットがあります"]);
    expect(prFacts({ head: HEAD, state: "OPEN", headCommittedAt: null }, 12, ASKED_AT, []).changes).toEqual([]);
    expect(prFacts({ head: HEAD, state: "MERGED", headCommittedAt: BEFORE }, 12, ASKED_AT, []).changes).toEqual(["PR #12 は MERGED です"]);
    expect(prFacts({ head: HEAD, state: "OPEN", headCommittedAt: BEFORE }, 12, ASKED_AT, gate(OTHER)).changes).toHaveLength(1);
  });
});

describe("a question's PR read from what the app stored and the remote's head", () => {
  let dir: string;
  let db: Db;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "switchboard-remote-heads-"));
    db = new Db(join(dir, "switchboard.db"));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const pr = (n: number, over: Record<string, unknown> = {}): BacklogSnapshotEntry =>
    ({ objectKind: "pull-request", externalId: `PR_${n}`, fetchState: "fetched", remote: { number: n, state: "OPEN", isDraft: false, labels: [], closes: [], mergeCommit: null, updatedAt: "2026-10-01T00:00:00Z", files: [], closedAt: null, mergedAt: null, head: HEAD, headRefName: `b${n}`, baseRefName: "main", baseRefOid: null, mergeStateStatus: null, headCommittedAt: new Date(BEFORE).toISOString(), fileChanges: null, backlogTask: false, ...over } }) as BacklogSnapshotEntry;
  const stored = (syncedAt: number, ...records: BacklogSnapshotEntry[]) => {
    const ws = db.upsertWorkspace({ name: "app", path: "/Users/dev/app", kind: "repo" });
    db.putBacklogSnapshot(SOURCE, { records, cursor: null, syncedAt });
    db.setWorkspaceBacklogSource(ws.id, SOURCE);
    return ws;
  };
  const ghView = (calls: string[][], head = HEAD, committedDate = new Date(BEFORE).toISOString()): GhRunner => async (args) => (calls.push(args), { code: 0, stdout: JSON.stringify({ state: "OPEN", headRefOid: head, commits: [{ committedDate }] }), stderr: "" });
  const read = (ws: { id: string; path: string }, n: number, remote: string | null, gh: GhRunner) =>
    readPrFacts({ db, opts: { remoteHead: async () => remote } }, ws, "acme/app", n, ASKED_AT, [], gh);

  test("ten open-PR questions are answered with no gh call", async () => {
    const ws = stored(AFTER, ...Array.from({ length: 10 }, (_, i) => pr(20 + i)));
    const calls: string[][] = [];
    for (let i = 0; i < 10; i++) expect(await read(ws, 20 + i, HEAD, ghView(calls))).toMatchObject({ head: HEAD, changes: [] });
    expect(calls).toEqual([]);
  });

  test("a store read before the question, none stored, or a head the remote does not give is read with gh, never as unchanged", async () => {
    const calls: string[][] = [];
    const old = stored(BEFORE, pr(12));
    expect(await read(old, 12, HEAD, ghView(calls))).toMatchObject({ head: HEAD, changes: [] });
    expect(calls).toHaveLength(1);
    // the PR was pushed after the store: gh sees the new head and the commit after the question
    expect((await read(old, 12, HEAD, ghView(calls, OTHER, new Date(AFTER).toISOString()))).changes).toEqual(["PR #12 に問いの後のコミットがあります"]);
    expect(await read(old, 99, HEAD, ghView(calls))).toMatchObject({ head: HEAD });
    expect(calls).toHaveLength(3);
    db.putBacklogSnapshot(SOURCE, { records: [pr(12)], cursor: null, syncedAt: AFTER });
    expect(await read(old, 12, null, ghView(calls))).toMatchObject({ head: HEAD });
    expect(calls).toHaveLength(4);
  });

  test("a remote head that is not the stored one is a commit after the question, and is the head answered for", async () => {
    const ws = stored(AFTER, pr(12));
    const calls: string[][] = [];
    const facts = await read(ws, 12, OTHER, ghView(calls));
    expect(facts).toMatchObject({ head: OTHER, changes: ["PR #12 に問いの後のコミットがあります"] });
    expect(calls).toEqual([]);
  });

  test("a stored PR that is closed says so", async () => {
    const ws = stored(AFTER, pr(12, { state: "CLOSED" }));
    expect((await read(ws, 12, HEAD, ghView([]))).changes).toEqual(["PR #12 は CLOSED です"]);
  });
});

describe("the head a grant is recorded with", () => {
  const sc = (gh: GhRunner, remoteHead: () => Promise<string | null>) => ({ db: { getWorkspace: () => null, getWorkspaceBacklogSource: () => null }, opts: { gh, remoteHead } }) as unknown as Parameters<typeof grantHeadOf>[0];
  const task = { workspaceId: null, cwd: "/nonexistent" };
  test("the remote's head is the grant's head and gh is not called; one the remote does not give is read with gh", async () => {
    const calls: string[][] = [];
    const gh: GhRunner = async (args) => (calls.push(args), { code: 0, stdout: JSON.stringify({ headRefOid: OTHER }), stderr: "" });
    expect(await grantHeadOf(sc(gh, async () => HEAD), task, "o/a", 12)).toBe(HEAD);
    expect(calls).toEqual([]);
    expect(await grantHeadOf(sc(gh, async () => null), task, "o/a", 12)).toBe(OTHER);
    expect(await grantHeadOf(sc(gh, async () => { throw new Error("no git"); }), task, "o/a", 12)).toBe(OTHER);
    expect(calls).toHaveLength(2);
  });
});
