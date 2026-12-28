import { z } from "zod";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BacklogAction, type AgentEvent, type Ask, type BacklogItem, type HolderOwner, type RunnerAdapter, type RunnerSession, type Task, type Workspace } from "@switchboard/protocol";
import { asksFromBacklog, unanswered } from "./asks.ts";
import { item } from "./api-test-harness.ts";
import { noteQueue, QUEUE_KEY, readQueue, saveQueue } from "./backlog-queue.ts";
import { Db, type BacklogSnapshotEntry } from "./db.ts";
import { holderLines, holdingOf, nextStall, queueStallAsk, staleGrant, stallHolders, stallOwnerRows } from "./queue-stall.ts";
import { queueOnce } from "./server/queue.ts";
import { reduceStops } from "./stops.ts";
import { TaskManager } from "./tasks/manager.ts";

let home: string;
let db: Db;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "switchboard-test-queue-stall-"));
  db = new Db(join(home, "db.sqlite"));
});
afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

const hit = (ref: string, pbi: number | null) => ({ ref, path: "packages/core/src/a.ts", pbi });
const overlapped = (number: number, workspaceId: string, hits: NonNullable<BacklogItem["overlap"]>["hits"]) =>
  item({ number, workspaceId, stage: "ready", tasks: { total: 1, done: 0, doneAt: null }, overlap: { hits, unknown: null, uncounted: [] } });
const ready = (number: number, workspaceId: string) => item({ number, workspaceId, stage: "ready", tasks: { total: 1, done: 0, doneAt: null } });

describe("the stall's record", () => {
  test("a firing that starts nothing keeps the first since", () => {
    // two workspaces, each with its own holders: a PR holding two PBIs, a Task, and a place waited for
    const read = [
      { workspaceId: "ws_a", items: [overlapped(1, "ws_a", [hit("PR #9", 40)]), overlapped(2, "ws_a", [hit("PR #9", 40), { ...hit("Task #77", null), turn: 30 }])] },
      { workspaceId: "ws_b", items: [overlapped(1, "ws_b", [hit("Task #5", 3)])] },
    ];
    const holders = stallHolders(read);
    expect(holders).toEqual([
      { workspaceId: "ws_a", ref: "PR #9", pbi: 40, held: [1, 2], working: null },
      { workspaceId: "ws_a", ref: "#30 の順番", pbi: 30, held: [2], working: null },
      { workspaceId: "ws_b", ref: "Task #5", pbi: 3, held: [1], working: null },
    ]);

    saveQueue(db, { enabled: true, items: [{ workspaceId: "ws_a", number: 1 }, { workspaceId: "ws_b", number: 1 }] });
    noteQueue(db, ["進められる項目が無い"], 1_000, nextStall(readQueue(db).stall, { stalled: true, holders: holders.slice(0, 1) }, 1_000));
    noteQueue(db, ["進められる項目が無い"], 61_000, nextStall(readQueue(db).stall, { stalled: true, holders }, 61_000));
    // the first firing's time stays; the holders are the latest firing's, both workspaces'
    expect(readQueue(db).stall).toEqual({ since: 1_000, holders });
    expect(new Set(readQueue(db).stall!.holders.map((h) => h.workspaceId))).toEqual(new Set(["ws_a", "ws_b"]));
    // a firing that is not stalled ends it; the next stall starts afresh
    expect(nextStall(readQueue(db).stall, { stalled: false, holders }, 90_000)).toBeNull();
    expect(nextStall(null, { stalled: true, holders: [] }, 90_000)).toEqual({ since: 90_000, holders: [] });
  });

  test("a PBI waiting for an open PR or Issue counts with the overlap's holders, each PBI once", () => {
    const wait = (number: number, kind: "pr" | "issue", open: boolean | null = true) => ({ number, kind, open, state: "pending" as const, reason: "overlap" as const, pbi: { number: 40, title: null } });
    const items = [
      { ...overlapped(1, "ws_a", [hit("PR #9", 40)]), waits: [wait(9, "pr")] },
      { ...ready(2, "ws_a"), waits: [wait(9, "pr"), wait(12, "issue"), wait(13, "pr", false)] },
    ];
    expect(stallHolders([{ workspaceId: "ws_a", items }])).toEqual([
      { workspaceId: "ws_a", ref: "PR #9", pbi: 40, held: [1, 2], working: null },
      { workspaceId: "ws_a", ref: "Issue #12", pbi: 40, held: [2], working: null },
    ]);
  });

  test("a stored stall of the earlier shape (holders with `working`) is read, the queue kept", () => {
    const items = [{ workspaceId: "ws_a", number: 1 }, { workspaceId: "ws_a", number: 2 }];
    saveQueue(db, { enabled: true, items });
    const holder = { workspaceId: "ws_a", ref: "PR #9", pbi: 40, held: [1] };
    db.setSetting(QUEUE_KEY, { ...readQueue(db), stall: { since: 1_000, holders: [{ ...holder, working: true }, { ...holder, ref: "#30 の順番", working: null }] } });
    expect(readQueue(db).items).toMatchObject(items);
    expect(readQueue(db).stall).toEqual({ since: 1_000, holders: [{ ...holder, working: null }, { ...holder, ref: "#30 の順番", working: null }] });
  });

  test("a stored stall keeps what the release before it requires of a holder, so going back keeps the queue", () => {
    // that release's holder: a row that does not parse reads there as the empty queue
    const Before = z.object({ stall: z.object({ holders: z.array(z.object({ workspaceId: z.string(), ref: z.string(), pbi: z.number().nullable(), held: z.array(z.number()), working: z.boolean().nullable() })).min(1) }) });
    const stored = () => Before.safeParse(db.getSetting<unknown>(QUEUE_KEY, null)).success;
    const items = [{ workspaceId: "ws_a", number: 1 }];
    saveQueue(db, { enabled: true, items });
    noteQueue(db, ["進められる項目が無い"], 0, nextStall(null, { stalled: true, holders: stallHolders([{ workspaceId: "ws_a", items: [overlapped(1, "ws_a", [hit("PR #9", 40)])] }]) }, 0));
    expect(stored()).toBe(true);
    // a save by this release over that release's row, and over a row written without the key
    for (const extra of [{ working: true }, {}]) {
      db.setSetting(QUEUE_KEY, { ...readQueue(db), stall: { since: 0, holders: [{ workspaceId: "ws_a", ref: "PR #9", pbi: 40, held: [1], ...extra }] } });
      saveQueue(db, { concurrency: 2 });
      expect(stored()).toBe(true);
      expect(readQueue(db).items).toMatchObject(items);
    }
  });

  test("the holders are the ten holding the most", () => {
    const items = Array.from({ length: 12 }, (_, k) => overlapped(k + 1, "ws_a", Array.from({ length: k + 1 }, (_, j) => hit(`PR #${100 + j}`, null))));
    const holders = stallHolders([{ workspaceId: "ws_a", items }]);
    expect(holders).toHaveLength(10);
    expect(holders.map((h) => h.held.length)).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
  });
});

const HOUR = 3_600_000;
const QUEUE_ACTIONS = BacklogAction.options.filter((a) => a !== "check");
const workspace = (name: string): Workspace => {
  const path = join(home, name);
  mkdirSync(path, { recursive: true });
  return db.upsertWorkspace({ name, path, kind: name === "meta" ? "meta" : "repo" });
};
/** queueOnce with the backlog `items` gives per workspace, `running` 実装 Tasks, `usage` per action, and a start that always starts. */
/** A PBI's 実装 Task at work, as the queue's count of running stage Tasks reads it from the DB. */
const runningStage = (id: string, workspaceId: string, issue: number, over: Partial<Task> = {}): Task => ({ id, workspaceId, title: `#${issue} 実装`, runner: "claude", cwd: home, scope: [home], status: "running", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: { issue, action: "complete", auto: true }, statusAt: Date.now(), createdAt: Date.now(), updatedAt: Date.now(), ...over });
const fire = async (world: { items: Map<string, BacklogItem[]>; running: number; runningIn?: number; usage: (a: BacklogAction) => string; meta: Workspace; started: number[] }) => {
  const sc = {
    prunedQueue: () => readQueue(db),
    scheduler: { note: () => undefined, notes: () => undefined },
    db,
    metaWorkspace: () => world.meta,
    queueRunning: () => world.running,
    queueRunningIn: () => world.runningIn ?? 0,
    QUEUE_ACTIONS,
    decidedRunner: () => "claude",
    usageHeld: world.usage,
    backlogReads: () => true,
    withActive: (b: { items: BacklogItem[] }) => b,
    itemsToAdvance: async (ws: Workspace) => world.items.get(ws.id) ?? [],
    leftLines: () => [],
    settings: () => ({ quotaAndResume: { flowLimit: 1 } }),
    queueKey: (w: string, n: number) => `${w}:${n}`,
    startStage: async (input: { item: BacklogItem }) => {
      world.started.push(input.item.number);
      // a started PBI has its Task running from then on
      world.running++;
      return { task: { id: `tsk_${input.item.number}` } as Task };
    },
    storedBacklogReleased: async (ws: Workspace) => ({ items: world.items.get(ws.id) ?? [] }),
  };
  await queueOnce(sc as unknown as Parameters<typeof queueOnce>[0], "task-end");
  return readQueue(db).stall;
};

describe("what a PBI holds (holdingOf)", () => {
  const holder = (ref: string, pbi: number | null, held: number[], workspaceId = "ws_a") => ({ workspaceId, ref, pbi, held, working: null });
  const queueOf = (holders: ReturnType<typeof holder>[], numbers: number[], enabled = true) => ({ ...saveQueue(db, { enabled, items: numbers.map((number) => ({ workspaceId: "ws_a", number })) }), holders, holdersAt: 1_000 });

  test("three PRs of one PBI holding eight, some twice, count eight, as the stall card's row does; another PBI's and another workspace's are not counted", () => {
    const holders = [holder("PR #11", 40, [1, 2, 3, 4]), holder("PR #12", 40, [3, 4, 5, 6]), holder("PR #13", 40, [6, 7, 8]), holder("PR #14", 41, [9]), holder("PR #11", 40, [10], "ws_b")];
    const queue = queueOf(holders, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const held = holdingOf(queue, "ws_a", 40)!;
    expect(held).toEqual({ pbis: [1, 2, 3, 4, 5, 6, 7, 8], refs: ["PR #11", "PR #12", "PR #13"] });
    const rows = stallOwnerRows(holders.slice(0, 3), [], { ownerOf: () => ({ taskId: "t", title: "t", state: "needs", since: 0 }), pbiOf: () => null, refUrl: () => null, workspaceName: () => null });
    expect(rows.map((r) => r.held)).toEqual([held.pbis.length]);
  });

  test("nothing held is null; a PBI that left the queue since the count is not counted", () => {
    expect(holdingOf(queueOf([holder("PR #11", 40, [1])], [1]), "ws_a", 41)).toBeNull();
    expect(holdingOf(queueOf([], [1]), "ws_a", 40)).toBeNull();
    expect(holdingOf(queueOf([holder("PR #11", 40, [1, 2]), holder("PR #12", 40, [2])], [1]), "ws_a", 40)).toEqual({ pbis: [1], refs: ["PR #11"] });
    expect(holdingOf(queueOf([holder("PR #11", 40, [1])], [1], false), "ws_a", 40)).toBeNull();
  });
});

describe("queueOnce keeps the stall", () => {
  test("the queue's record names each holder once at the firing's end, with its owner's state", async () => {
    const meta = workspace("meta");
    const a = workspace("a");
    const source = { service: "github", host: "github.com", repository: "acme/app", project: { owner: "acme", number: 1 } } as const;
    const pbi: BacklogSnapshotEntry = { objectKind: "issue", externalId: "I_40", fetchState: "fetched", remote: { number: 40, title: "題", url: "", state: "OPEN", stateReason: null, body: "", labels: ["type:pbi"], milestone: null, parent: null, subIssues: [], createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-02T00:00:00Z", closedAt: null } };
    db.putBacklogSnapshot(source, { records: [pbi], cursor: null, syncedAt: 5000 });
    db.setWorkspaceBacklogSource(a.id, source);
    db.insertTask(runningStage("tsk_40", a.id, 40, { status: "done", outcome: "needs_action" }));
    saveQueue(db, { enabled: true, items: [1, 2].map((number) => ({ workspaceId: a.id, number })) });
    const items = new Map([[a.id, [overlapped(1, a.id, [hit("Task #40", 40)]), overlapped(2, a.id, [hit("Task #40", 40)])]]]);

    await fire({ items, running: 0, usage: () => "", meta, started: [] });

    expect(readQueue(db).lastNote!.split("\n").filter((l) => l.includes("件を止めている"))).toEqual(["a: Task #40 が 2 件を止めている（#40 の Task: 要対応）"]);
  });

  test("the holders are recorded at every firing that reads the backlog, stalled or not; an empty queue clears them, turning it off or on too", async () => {
    const meta = workspace("meta");
    const a = workspace("a");
    saveQueue(db, { enabled: true, concurrency: 3, items: [1, 3].map((number) => ({ workspaceId: a.id, number })) });
    const items = new Map([[a.id, [overlapped(1, a.id, [hit("PR #9", 40)]), ready(3, a.id)]]]);
    const world = { items, running: 0, usage: () => "", meta, started: [] as number[] };

    // the other PBI starts, so there is no stall, and what holds the first is kept all the same
    expect(await fire(world)).toBeNull();
    expect(world.started).toEqual([3]);
    expect(holdingOf(readQueue(db), a.id, 40)).toEqual({ pbis: [1], refs: ["PR #9"] });
    const at = readQueue(db).holdersAt;
    expect(at).toBeGreaterThan(0);

    // full places: the backlog is not read, so the count and its time stay as they were
    world.running = 3;
    await fire(world);
    expect(readQueue(db).holdersAt).toBe(at);
    expect(holdingOf(readQueue(db), a.id, 40)?.pbis).toEqual([1]);

    // turned off, nothing is shown; turned on again, the old count does not come back
    saveQueue(db, { enabled: false });
    expect(holdingOf(readQueue(db), a.id, 40)).toBeNull();
    saveQueue(db, { enabled: true });
    expect(holdingOf(readQueue(db), a.id, 40)).toBeNull();

    // a firing of an emptied queue keeps no holder
    world.running = 0;
    await fire(world);
    expect(readQueue(db).holders).toHaveLength(1);
    saveQueue(db, { items: [] });
    await fire(world);
    expect(readQueue(db).holders).toEqual([]);
  });

  test("a start, a running Task or disabling clears the stall", async () => {
    const meta = workspace("meta");
    const a = workspace("a");
    const b = workspace("b");
    saveQueue(db, { enabled: true, concurrency: 2, items: [{ workspaceId: a.id, number: 1 }, { workspaceId: b.id, number: 2 }, { workspaceId: a.id, number: 3 }] });
    const items = new Map([[a.id, [overlapped(1, a.id, [hit("PR #9", 40)])]], [b.id, [overlapped(2, b.id, [hit("Task #5", 3)])]]]);
    const world = { items, running: 0, usage: () => "", meta, started: [] as number[] };

    // nothing to start, nothing running: stalled, held by both workspaces' holders; a second firing keeps its since
    const first = await fire(world);
    expect(first?.holders.map((h) => `${h.workspaceId} ${h.ref}`).sort()).toEqual([`${a.id} PR #9`, `${b.id} Task #5`].sort());
    expect((await fire(world))?.since).toBe(first!.since);

    // one starts: the stall ends
    items.set(a.id, [...items.get(a.id)!, ready(3, a.id)]);
    expect(await fire(world)).toBeNull();
    expect(world.started).toEqual([3]);

    // nothing more to start, one Task runs with a place of the concurrency (2) free: still a stall
    items.set(a.id, [overlapped(1, a.id, [hit("PR #9", 40)])]);
    expect(world.running).toBe(1);
    expect(await fire(world)).not.toBeNull();

    // the places full: no stall
    world.running = 2;
    expect(await fire(world)).toBeNull();

    // nothing running again: stalled; turned off, the stall is gone
    world.running = 0;
    expect(await fire(world)).not.toBeNull();
    saveQueue(db, { enabled: false });
    expect(readQueue(db).stall).toBeNull();
  });

  test("a Task running is a stall while a place is free, not once the concurrency is full", async () => {
    const meta = workspace("meta");
    const a = workspace("a");
    saveQueue(db, { enabled: true, concurrency: 3, items: [{ workspaceId: a.id, number: 1 }] });
    const items = new Map([[a.id, [overlapped(1, a.id, [hit("PR #9", 40)])]]]);
    const world = { items, running: 1, usage: () => "", meta, started: [] as number[] };
    expect(await fire(world)).not.toBeNull();
    // the concurrency lowered to the one running: its places are full, no stall
    saveQueue(db, { enabled: true, concurrency: 1, items: [{ workspaceId: a.id, number: 1 }] });
    expect(await fire(world)).toBeNull();
  });

  test("a queue whose every PBI has its stage Task running records no stall, though places are free", async () => {
    const meta = workspace("meta");
    const a = workspace("a");
    saveQueue(db, { enabled: true, concurrency: 3, items: [{ workspaceId: a.id, number: 1 }] });
    // the queue's one PBI runs: no next one is left to start, so the free places are no stall — also when the firing
    // leaves the PBI out of what it reads (a stored conflict)
    const one = { ...ready(1, a.id), activeTaskId: "tsk_1" };
    db.insertTask(runningStage("tsk_1", a.id, 1));
    const items = new Map<string, BacklogItem[]>([[a.id, [{ ...one, sync: { ...one.sync, conflicts: [{ field: "body" } as never] } }]]]);
    const world = { items, running: 1, usage: () => "", meta, started: [] as number[] };
    expect(await fire(world)).toBeNull();
    items.set(a.id, [one]);
    expect(await fire(world)).toBeNull();
    expect(world.started).toEqual([]);
    // a second queued PBI that cannot start is left behind it: a stall
    saveQueue(db, { enabled: true, concurrency: 3, items: [{ workspaceId: a.id, number: 1 }, { workspaceId: a.id, number: 2 }] });
    items.set(a.id, [...items.get(a.id)!, overlapped(2, a.id, [hit("PR #9", 40)])]);
    expect(await fire(world)).not.toBeNull();
  });

  test("a queued PBI its Task holds as the pick sees it — a resume planned, a 状況確認 at work — is not one left", async () => {
    const meta = workspace("meta");
    const a = workspace("a");
    saveQueue(db, { enabled: true, concurrency: 3, items: [{ workspaceId: a.id, number: 1 }, { workspaceId: a.id, number: 2 }, { workspaceId: a.id, number: 3 }] });
    // PBI 1 runs; PBI 2's 実装 Task stopped with its resume planned; PBI 3 has a 状況確認 at work: the pick skips all three
    db.insertTask(runningStage("tsk_1", a.id, 1));
    db.insertTask(runningStage("tsk_2", a.id, 2, { status: "error", resumeAt: Date.now() + 3 * HOUR, resumeReason: "limit" }));
    db.insertTask(runningStage("tsk_3", a.id, 3, { stage: { issue: 3, action: "check", auto: true } }));
    const held = [1, 2, 3].map((n) => ({ ...ready(n, a.id), activeTaskId: `tsk_${n}` }));
    const world = { items: new Map<string, BacklogItem[]>([[a.id, held]]), running: 1, usage: () => "", meta, started: [] as number[] };
    expect(await fire(world)).toBeNull();
    expect(world.started).toEqual([]);
  });

  test("a PBI held at its workspace's limit records no stall", async () => {
    const meta = workspace("meta");
    const a = workspace("a");
    saveQueue(db, { enabled: true, concurrency: 3, limits: { [a.id]: 1 }, items: [{ workspaceId: a.id, number: 1 }, { workspaceId: a.id, number: 3 }] });
    const items = new Map([[a.id, [overlapped(1, a.id, [hit("PR #9", 40)]), ready(3, a.id)]]]);
    // the workspace's one implementation runs: its PBI 3 waits at the limit, and that is no stall
    const world = { items, running: 1, runningIn: 1, usage: () => "", meta, started: [] as number[] };
    expect(await fire(world)).toBeNull();
    expect(world.started).toEqual([]);
    // the same PBI with no implementation of the workspace running starts: the limit held it
    world.runningIn = 0;
    expect(await fire(world)).toBeNull();
    expect(world.started).toEqual([3]);
  });

  test("a firing held only by the usage limit records no stall", async () => {
    const meta = workspace("meta");
    const a = workspace("a");
    saveQueue(db, { enabled: true, items: [{ workspaceId: a.id, number: 1 }, { workspaceId: a.id, number: 3 }] });
    const items = new Map([[a.id, [overlapped(1, a.id, [hit("PR #9", 40)])]]]);
    const world = { items, running: 0, usage: (_: BacklogAction) => "", meta, started: [] as number[] };
    expect(await fire(world)).not.toBeNull();

    // a PBI that could go is left for its runner's usage limit: the firing starts nothing, and is no stall
    items.set(a.id, [...items.get(a.id)!, ready(3, a.id)]);
    world.usage = (action) => (action === "complete" ? "claude の使用量 five_hour が 95%（80% 以上）: 始めない" : "");
    expect(await fire(world)).toBeNull();
    expect(world.started).toEqual([]);
    expect(readQueue(db).lastNote).toContain("進められる項目が無い");

    // every runner at its limit returns early: no stall either
    world.usage = () => "claude の使用量 five_hour が 95%（80% 以上）: 始めない";
    expect(await fire(world)).toBeNull();
  });
});

/** The notice as `GET /api/asks` makes it, from the queue as stored now. */
const stallAsk = (over: Partial<Parameters<typeof queueStallAsk>[0]> & { now: number }) =>
  queueStallAsk({ queue: readQueue(db), running: 0, limitMs: HOUR, asks: [], pbiOf: () => null, refUrl: () => null, ownerOf: () => null, taskOf: () => null, staleGrant: () => false, workspaceName: (id) => `name of ${id}`, ...over });
const question = (over: Partial<Ask> & { id: string }): Ask => ({
  ...unanswered,
  kind: "stop",
  needs: "person",
  state: "open",
  at: 0,
  changedAt: 0,
  workspace: { id: "ws_a", name: "a" },
  pbi: null,
  issue: null,
  task: null,
  reason: null,
  question: null,
  choices: [],
  recommendation: null,
  next: null,
  source: { label: "", url: null, taskId: null },
  route: "task",
  conditions: [],
  ...over,
});
const pbiRef = (number: number) => ({ number, title: `PBI ${number}`, url: `https://github.com/acme/app/issues/${number}` });
/** A runner whose every turn ends ok (depends-resume.test.ts's fake, cut down). */
function fakeAdapter(): RunnerAdapter {
  const turn: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" }, { t: "message.delta", role: "assistant", text: "done" }, { t: "session.end", status: "ok", summary: "done" }];
  return {
    id: "claude",
    async detect() {
      return { available: true };
    },
    start(_opts, emit) {
      let resolveExit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (resolveExit = r));
      const play = () => queueMicrotask(() => turn.forEach(emit));
      play();
      const session: RunnerSession = {
        send: (text) => {
          emit({ t: "message.delta", role: "user", text });
          play();
        },
        respondPermission: () => undefined,
        abort: async () => resolveExit(null),
        close: async () => resolveExit(0),
        exited,
      };
      return session;
    },
  };
}

describe("the stall's notice", () => {
  test("a queue with nothing to start for the limit raises one ask", () => {
    const read = [
      { workspaceId: "ws_a", items: [overlapped(1, "ws_a", [hit("PR #9", 40)])] },
      { workspaceId: "ws_b", items: [overlapped(1, "ws_b", [hit("Task #5", 3)])] },
    ];
    saveQueue(db, { enabled: true, items: [{ workspaceId: "ws_a", number: 1 }, { workspaceId: "ws_b", number: 1 }] });
    noteQueue(db, ["進められる項目が無い"], 1_000, nextStall(readQueue(db).stall, { stalled: true, holders: stallHolders(read) }, 1_000));

    // before the limit: none
    expect(stallAsk({ now: 1_000 + HOUR - 1 })).toBeNull();
    const first = stallAsk({ now: 1_000 + HOUR + 20 * 60_000 })!;
    expect(first).toMatchObject({ id: "notice:queue-stall@1000", kind: "notice", needs: "person", state: "open", at: 1_000, question: "キューが 1 時間 20 分止まっています", reason: "始められる PBI が無い（実装の Task 0 件）", answers: [] });
    // both workspaces' holders, by the same rule
    expect(first.stall!.rows.map((r) => `${r.workspace.name} ${r.refs.map((x) => x.ref).join(" ")} ${r.held}`).sort()).toEqual(["name of ws_a PR #9 1", "name of ws_b Task #5 1"]);

    // the next firing still starts nothing: still one, with the same id
    noteQueue(db, ["進められる項目が無い"], 2 * HOUR, nextStall(readQueue(db).stall, { stalled: true, holders: stallHolders(read) }, 2 * HOUR));
    const again = stallAsk({ now: 3 * HOUR });
    expect(again?.id).toBe(first.id);
    expect(again?.question).toBe("キューが 2 時間 59 分止まっています");
  });

  test("the notice names the free places while a Task runs, and none once the concurrency is full", () => {
    saveQueue(db, { enabled: true, concurrency: 3, items: [{ workspaceId: "ws_a", number: 1 }] });
    noteQueue(db, ["進められる項目が無い"], 1_000, nextStall(readQueue(db).stall, { stalled: true, holders: [] }, 1_000));
    const got = stallAsk({ now: 1_000 + HOUR + 20 * 60_000, running: 1 })!;
    expect(got).toMatchObject({ id: "notice:queue-stall@1000", question: "キューの枠が 2 つ空いたまま 1 時間 20 分、次が始まっていません", reason: "始められる PBI が無い（工程 Task 1 件 / 同時に動かす数 3）" });
    expect(stallAsk({ now: 1_000 + HOUR + 20 * 60_000, running: 3 })).toBeNull();
  });

  test("the ask names the holders and what waits for the person", () => {
    // four holders in ws_a: PR 9 (PBI 40) holds 1, 2, 3; Task 5 (PBI 50) holds 1, 2; the place of PBI 30 holds 4; PR 11 (no PBI) holds 5
    const items = [
      overlapped(1, "ws_a", [hit("PR #9", 40), hit("Task #5", 50)]),
      overlapped(2, "ws_a", [hit("PR #9", 40), hit("Task #5", 50)]),
      overlapped(3, "ws_a", [hit("PR #9", 40)]),
      overlapped(4, "ws_a", [{ ...hit("Task #77", null), turn: 30 }]),
      overlapped(5, "ws_a", [hit("PR #11", null)]),
    ];
    saveQueue(db, { enabled: true, items: [1, 2, 3, 4, 5].map((number) => ({ workspaceId: "ws_a", number })) });
    noteQueue(db, ["進められる項目が無い"], 0, nextStall(null, { stalled: true, holders: stallHolders([{ workspaceId: "ws_a", items }]) }, 0));
    const asks = [
      // PBI 40's stage Task stopped for a merge (no pbi on it, its stage Issue): holds what PR 9 holds
      question({ id: "stop:tk_40", task: { id: "tk_40", title: "t", stageIssue: 40 }, question: "PR #12 のマージの許可", source: { label: "Task", url: null, taskId: "tk_40" } }),
      // PBI 50's decision: what Task 5 holds and the PBIs waiting for it, each once
      question({ id: "decision:ws_a#50@x", kind: "decision", pbi: pbiRef(50), issue: { number: 50, url: pbiRef(50).url }, question: "進め方の問い", source: { label: "#50", url: pbiRef(50).url, taskId: null }, waiting: [pbiRef(6), pbiRef(7), pbiRef(1)], at: 5 }),
      // a queued PBI's own check, holding nothing else
      question({ id: "check:tk_3", kind: "check", pbi: pbiRef(3), task: { id: "tk_3", title: "t" }, question: "昇格してよいか", source: { label: "Task", url: null, taskId: "tk_3" } }),
      // not listed: answered, automatic, a wait, a PBI neither queued nor holding, another workspace's PBI 40
      question({ id: "decision:ws_a#40@old", kind: "decision", pbi: pbiRef(40), state: "answered" }),
      question({ id: "stop:auto", needs: "auto", pbi: pbiRef(40) }),
      question({ id: "wait:ws_a#1@x", kind: "wait", pbi: pbiRef(1) }),
      question({ id: "decision:ws_a#99@x", kind: "decision", pbi: pbiRef(99) }),
      question({ id: "decision:ws_b#40@x", kind: "decision", workspace: { id: "ws_b", name: "b" }, pbi: pbiRef(40) }),
    ];
    const got = stallAsk({ now: HOUR, asks, pbiOf: (_w, n) => pbiRef(n), refUrl: (_w, ref) => `url of ${ref}` })!;
    // every holder and each question that is the person's: what names no Task stays by itself, the most held first
    expect(got.stall!.rows.map((r) => [r.refs.map((x) => x.ref).join(" "), r.askId, r.held])).toEqual([
      // PBI 50's decision holds 1, 2 (Task 5's), 6, 7
      ["#50", "decision:ws_a#50@x", 4],
      // the stop of PBI 40's stage Task: what PR 9 holds (a question goes before an equal holder)
      ["#40", "stop:tk_40", 3],
      ["PR #9", null, 3],
      ["Task #5", null, 2],
      ["#3", "check:tk_3", 1],
      ["#30 の順番", null, 1],
      ["PR #11", null, 1],
    ]);
    expect(got.stall!.rows[2]!.refs).toEqual([{ ref: "PR #9", url: "url of PR #9" }]);
  });

  test("a question of a queued PBI counts the PBI itself", () => {
    // PBI 3 is queued and held by nobody; PBI 40 is not queued, its holder PR 9 holds 1 and 2
    const items = [overlapped(1, "ws_a", [hit("PR #9", 40)]), overlapped(2, "ws_a", [hit("PR #9", 40)]), overlapped(3, "ws_a", [])];
    saveQueue(db, { enabled: true, items: [1, 2, 3].map((number) => ({ workspaceId: "ws_a", number })) });
    noteQueue(db, ["進められる項目が無い"], 0, nextStall(null, { stalled: true, holders: stallHolders([{ workspaceId: "ws_a", items }]) }, 0));
    const asks = [
      question({ id: "decision:ws_a#3@x", kind: "decision", pbi: pbiRef(3), question: "自分の問い" }),
      question({ id: "decision:ws_a#40@x", kind: "decision", pbi: pbiRef(40), question: "相手の問い" }),
    ];
    const got = stallAsk({ now: HOUR, asks, pbiOf: (_w, n) => pbiRef(n), refUrl: (_w, ref) => `url of ${ref}` })!;
    expect(got.stall!.rows.flatMap((r) => (r.askId ? [[r.pbi!.number, r.held]] : []))).toEqual([[40, 2], [3, 1]]);
  });

  test("a question the work went on from counts once a PBI's 実装 waits on it (the person's), not while only the planning goes on", () => {
    saveQueue(db, { enabled: true, items: [{ workspaceId: "ws_a", number: 3 }] });
    noteQueue(db, ["推奨の確定待ち: #3（問い #3）"], 0, nextStall(null, { stalled: true, holders: [] }, 0));
    const going = (needs: Ask["needs"]) => question({ id: "proceed:ws_a#3@x", kind: "decision", needs, proceeding: true, pbi: pbiRef(3), issue: { number: 3, url: "u" }, question: "推奨のままでよいか" });
    const rows = (needs: Ask["needs"]) => (stallAsk({ now: HOUR, asks: [going(needs)], pbiOf: (_w, n) => pbiRef(n), refUrl: () => null })?.stall?.rows ?? []).flatMap((r) => (r.askId ? [[r.askId, r.pbi!.number, r.held]] : []));
    expect(rows("person")).toEqual([["proceed:ws_a#3@x", 3, 1]]);
    expect(rows("auto")).toEqual([]);
  });

  test("the rows name each holder's owning Task, one row per Task, the most held first", () => {
    const owner = (taskId: string, state: HolderOwner["state"], since = 10): HolderOwner => ({ taskId, title: `${taskId} の題`, state, since });
    // PR 71, 72, 73 are one Task's (it needs the person, though its PRs were just updated); the rest one Task each; PR 90 nobody's
    const owners: Record<string, HolderOwner> = {
      "PR #71": owner("tk_needs", "needs"),
      "PR #72": owner("tk_needs", "needs"),
      "PR #73": owner("tk_needs", "needs"),
      "PR #80": owner("tk_active", "active"),
      "PR #81": owner("tk_waits", "waits", 1),
      "PR #82": owner("tk_ended", "ended", 2),
    };
    const items = [
      overlapped(1, "ws_a", [hit("PR #71", 40), hit("PR #72", 40), hit("PR #80", 50), hit("PR #81", 51), hit("PR #82", 52)]),
      overlapped(2, "ws_a", [hit("PR #71", 40), hit("PR #73", 40), hit("PR #90", null)]),
      overlapped(3, "ws_a", [hit("PR #72", 40)]),
    ];
    saveQueue(db, { enabled: true, items: [1, 2, 3].map((number) => ({ workspaceId: "ws_a", number })) });
    noteQueue(db, ["進められる項目が無い"], 0, nextStall(null, { stalled: true, holders: stallHolders([{ workspaceId: "ws_a", items }]) }, 0));
    const reads = { now: HOUR, pbiOf: (_w: string, n: number) => pbiRef(n), refUrl: (_w: string, ref: string) => `url of ${ref}`, ownerOf: (_w: string, ref: string) => owners[ref] ?? null };
    const rows = stallAsk(reads)!.stall!.rows;
    expect(rows.map((r) => [r.owner?.taskId ?? null, r.owner?.state ?? null, r.held, r.refs.map((x) => x.ref).join(" ")])).toEqual([
      ["tk_needs", "needs", 3, "PR #71 PR #72 PR #73"],
      // equal counts: the longest in its state first, what names no Task last
      ["tk_waits", "waits", 1, "PR #81"],
      ["tk_ended", "ended", 1, "PR #82"],
      ["tk_active", "active", 1, "PR #80"],
      [null, null, 1, "PR #90"],
    ]);
    expect(rows[0]).toEqual({ workspace: { id: "ws_a", name: "name of ws_a" }, owner: owners["PR #71"]!, refs: ["PR #71", "PR #72", "PR #73"].map((ref) => ({ ref, url: `url of ${ref}` })), pbi: pbiRef(40), held: 3, headMoved: false, askId: null });

    // the same PBI's three PRs and one other owner: two rows
    const two = stallOwnerRows(stallHolders([{ workspaceId: "ws_a", items: [overlapped(1, "ws_a", [hit("PR #71", 40), hit("PR #72", 40), hit("PR #73", 40), hit("PR #80", 50)])] }]), [], { ...reads, workspaceName: () => null });
    expect(two).toHaveLength(2);

    // an owner that needs the person goes before an equal count in another state
    const tie = stallOwnerRows(stallHolders([{ workspaceId: "ws_a", items: [overlapped(1, "ws_a", [hit("PR #81", 51), hit("PR #71", 40)])] }]), [], { ...reads, workspaceName: () => null });
    expect(tie.map((r) => r.owner?.taskId)).toEqual(["tk_needs", "tk_waits"]);
  });

  test("a question joins its Task's row, which counts what its holders hold, and its text is in no row", () => {
    const owner: HolderOwner = { taskId: "tk_40", title: "#40 実装", state: "needs", since: 10 };
    const items = [overlapped(1, "ws_a", [hit("PR #9", 40)]), overlapped(2, "ws_a", [hit("PR #9", 40)])];
    saveQueue(db, { enabled: true, items: [1, 2, 3].map((number) => ({ workspaceId: "ws_a", number })) });
    noteQueue(db, ["進められる項目が無い"], 0, nextStall(null, { stalled: true, holders: stallHolders([{ workspaceId: "ws_a", items }]) }, 0));
    const text = "再チェックの監督者は job#1 で進行中";
    const asks = [
      question({ id: "stop:tk_40", task: { id: "tk_40", title: "t", stageIssue: 40 }, question: text, waiting: [pbiRef(2), pbiRef(7)] }),
      // a decision has no Task of its own: PBI 40's joins the row of the Task the records name for PBI 40, and PBI 3's, for
      // which they name none, is a row of its own
      question({ id: "decision:ws_a#40@x", kind: "decision", pbi: pbiRef(40), question: text, source: { label: "#40", url: pbiRef(40).url, taskId: null }, at: 6 }),
      question({ id: "decision:ws_a#3@x", kind: "decision", pbi: pbiRef(3), question: text, source: { label: "#3", url: pbiRef(3).url, taskId: null }, at: 5 }),
    ];
    const rows = stallAsk({ now: HOUR, asks, staleGrant: (q) => q.id === "stop:tk_40", pbiOf: (_w, n) => pbiRef(n), ownerOf: (_w, ref) => (ref === "PR #9" || ref === "#40" ? owner : null), taskOf: (id) => (id === "tk_40" ? owner : null) })!.stall!.rows;
    expect(rows).toEqual([
      { workspace: { id: "ws_a", name: "name of ws_a" }, owner, refs: [{ ref: "PR #9", url: null }], pbi: pbiRef(40), held: 2, headMoved: true, askId: "stop:tk_40" },
      { workspace: { id: "ws_a", name: "name of ws_a" }, owner: null, refs: [{ ref: "#3", url: pbiRef(3).url }], pbi: pbiRef(3), held: 1, headMoved: false, askId: "decision:ws_a#3@x" },
    ]);
    expect(JSON.stringify(rows)).not.toContain("進行中");
  });

  test("the card's row and the queue's line count the same PBIs for one owner", () => {
    const owner: HolderOwner = { taskId: "tk_40", title: "#40 実装", state: "needs", since: 10 };
    const wait = (number: number) => ({ number, kind: "pr" as const, open: true, state: "pending" as const, reason: "overlap" as const, pbi: { number: 40, title: null } });
    // the overlap holds 1-5 and the waits for PR 10 hold 5-7: 7 PBIs, one of them both ways. PR 90 is nobody's
    const items = [
      ...[1, 2, 3, 4].map((n) => overlapped(n, "ws_a", [hit("PR #9", 40)])),
      { ...overlapped(5, "ws_a", [hit("PR #9", 40)]), waits: [wait(10)] },
      { ...ready(6, "ws_a"), waits: [wait(10)] },
      { ...ready(7, "ws_a"), waits: [wait(10)] },
      overlapped(1, "ws_a", [hit("PR #90", null)]),
    ];
    const holders = stallHolders([{ workspaceId: "ws_a", items }]);
    // the owner's open question also names PBIs no holder holds, and its own PBI is queued: none of them is counted
    saveQueue(db, { enabled: true, items: [1, 2, 3, 4, 5, 6, 7, 40].map((number) => ({ workspaceId: "ws_a", number })) });
    noteQueue(db, ["進められる項目が無い"], 0, nextStall(null, { stalled: true, holders }, 0));
    const asks = [question({ id: "stop:tk_40", task: { id: "tk_40", title: "t", stageIssue: 40 }, waiting: [pbiRef(8), pbiRef(9)] })];
    const ownerOf = (_w: string, ref: string) => (ref === "PR #90" ? null : owner);
    const rows = stallAsk({ now: HOUR, asks, ownerOf, taskOf: () => owner })!.stall!.rows;
    expect(rows.map((r) => [r.owner?.taskId ?? null, r.held, r.askId])).toEqual([["tk_40", 7, "stop:tk_40"], [null, 1, null]]);
    // the line's owner needs the person, however lately its PRs were updated
    expect(holderLines(holders, ownerOf, (id) => `name of ${id}`)).toEqual([
      "name of ws_a: PR #9・PR #10 が 7 件を止めている（#40 の Task: 要対応）",
      "name of ws_a: PR #90 が 1 件を止めている",
    ]);
  });

  test("an answer made stale by a moved head is listed as waiting again", async () => {
    const a = workspace("a");
    const tasks = new TaskManager(db, new Map([["claude", fakeAdapter()]]), () => undefined, { idleMs: -1 });
    try {
      // a turn ends when the fake has played it: wait for that, not for a fixed time (a loaded machine is slower)
      const settle = async (id: string) => {
        for (let k = 0; k < 500 && db.getTask(id)?.status !== "done"; k++) await new Promise((r) => setTimeout(r, 10));
        expect(db.getTask(id)!.status).toBe("done");
      };
      const merge = (pr: number, id = `merge-${pr}`) => ({ id, op: "gh pr merge", target: `PR #${pr}`, reason: "permission" as const, evidence: "マージ判定が聞く", safety: "unknown" as const, conditions: [], actions: [], state: "waiting" as const, grant: `PR #${pr} をマージしてよい` });
      const start = async (pbi: number) => {
        const t = tasks.create({ cwd: home, title: `#${pbi} を完了`, prompt: "go", runner: "claude", workspaceId: a.id, stage: { issue: pbi, action: "complete" } });
        await settle(t.id);
        return t;
      };
      const head = "a".repeat(40);
      // the stage Task of PBI 40 stops asking to merge PR 12, the person answers it, and the grant is recorded with PR 12's head then
      const same = await start(40);
      expect(tasks.recordStop(same.id, merge(12)).ok).toBe(true);
      // a reply in the stop's own millisecond reads as given before it (answerOwner), which no person's reply is: let the clock move on first
      const stoppedAt = Date.now();
      while (Date.now() <= stoppedAt) await new Promise((r) => setTimeout(r, 1));
      await tasks.send(same.id, "PR #12 をマージしてよい");
      await settle(same.id);
      db.recordMergeGrant({ taskId: same.id, repo: "acme/app", kind: "answer", target: 12, by: "owner", head });
      // the head moves: the gate asks again, and the same Task stops again with the same grant
      expect(tasks.recordStop(same.id, merge(12, "merge-12-again")).ok).toBe(true);
      // PBI 41's Task asks for PR 13, allowed to another Task only; PBI 42's for PR 14, allowed it with no head read
      const other = await start(41);
      expect(tasks.recordStop(other.id, merge(13)).ok).toBe(true);
      db.recordMergeGrant({ taskId: "tk_other", repo: "acme/app", kind: "answer", target: 13, by: "owner", head });
      const none = await start(42);
      expect(tasks.recordStop(none.id, merge(14)).ok).toBe(true);
      db.recordMergeGrant({ taskId: none.id, repo: "acme/app", kind: "answer", target: 14, by: "owner" });

      // the questions as GET /api/asks reads them: each PBI's stage Task's stop records, through the backlog's items
      const items = ([[40, same], [41, other], [42, none]] as const).map(([number, t]) => item({ number, workspaceId: a.id, stage: "in-progress", stopSummary: reduceStops(db.listStopRecords([t.id]), { newestTaskId: t.id }) }));
      const asks = asksFromBacklog(items, Date.now(), { taskOf: (id) => db.getTask(id) });
      const stopOf = (t: Task) => asks.find((q) => q.kind === "stop" && q.task?.id === t.id)!;
      // asked again after an answer, the stop waits by itself (not the person's to answer, as the stop rules say)
      expect(stopOf(same)).toMatchObject({ needs: "auto", state: "open", grant: "PR #12 をマージしてよい" });

      saveQueue(db, { enabled: true, items: [40, 41, 42].map((number) => ({ workspaceId: a.id, number })) });
      noteQueue(db, ["進められる項目が無い"], 0, nextStall(null, { stalled: true, holders: [] }, 0));
      const got = stallAsk({ now: HOUR, asks, staleGrant: (q) => staleGrant(q, "acme/app", (taskId, repo, kind, target) => db.lastOwnerGrant(taskId, repo, kind, target)) })!;
      // no owner is read here, so each question is a row of its own, named by its ask
      const marks = Object.fromEntries(got.stall!.rows.map((r) => [r.askId, r.headMoved]));
      expect(marks).toEqual({ [stopOf(same).id]: true, [stopOf(other).id]: false, [stopOf(none).id]: false });
      // a merge grant answers an answer question too, as the gate reads it (mergeGrantAt)
      db.recordMergeGrant({ taskId: none.id, repo: "acme/app", kind: "merge", target: 15, by: "owner", head });
      expect(db.lastOwnerGrant(none.id, "acme/app", "answer", 15)).not.toBeNull();
      expect(db.lastOwnerGrant(none.id, "acme/app", "merge", 16)).toBeNull();
    } finally {
      await tasks.shutdown();
    }
  });

  test("the ask goes once the queue starts something", async () => {
    const meta = workspace("meta");
    const a = workspace("a");
    saveQueue(db, { enabled: true, items: [{ workspaceId: a.id, number: 1 }, { workspaceId: a.id, number: 3 }] });
    const items = new Map([[a.id, [overlapped(1, a.id, [hit("PR #9", 40)])]]]);
    const world = { items, running: 0, usage: () => "", meta, started: [] as number[] };
    const since = (await fire(world))!.since;
    expect(stallAsk({ now: since + HOUR })?.id).toBe(`notice:queue-stall@${since}`);
    // an 実装 Task of the queue runs before the next firing: none, read now
    expect(stallAsk({ now: since + HOUR, running: 1 })).toBeNull();
    // disabled before the next firing: none, read now
    expect(stallAsk({ now: since + HOUR, queue: { ...readQueue(db), enabled: false } })).toBeNull();

    // one starts: the record is gone, and the ask with it
    items.set(a.id, [...items.get(a.id)!, ready(3, a.id)]);
    expect(await fire(world)).toBeNull();
    expect(stallAsk({ now: since + 2 * HOUR })).toBeNull();

    // stalled afresh, then turned off: none
    world.running = 0;
    items.set(a.id, [overlapped(1, a.id, [hit("PR #9", 40)])]);
    const next = (await fire(world))!.since;
    expect(stallAsk({ now: next + HOUR })).not.toBeNull();
    saveQueue(db, { enabled: false });
    expect(stallAsk({ now: next + HOUR })).toBeNull();
  });

  test("the record of a stall with a place free raises the notice until the places fill", async () => {
    const meta = workspace("meta");
    const a = workspace("a");
    saveQueue(db, { enabled: true, concurrency: 3, items: [{ workspaceId: a.id, number: 1 }] });
    const items = new Map([[a.id, [overlapped(1, a.id, [hit("PR #9", 40)])]]]);
    const world = { items, running: 1, usage: () => "", meta, started: [] as number[] };
    const since = (await fire(world))!.since;
    expect(stallAsk({ now: since + HOUR, running: 1 })?.id).toBe(`notice:queue-stall@${since}`);
    // the places fill on the same record: no notice, and the record stays for the next firing
    expect(stallAsk({ now: since + HOUR, running: 3 })).toBeNull();
    expect(readQueue(db).stall?.since).toBe(since);
  });

  test("a usage limit alone raises none", async () => {
    const meta = workspace("meta");
    const a = workspace("a");
    saveQueue(db, { enabled: true, items: [{ workspaceId: a.id, number: 1 }, { workspaceId: a.id, number: 3 }] });
    const items = new Map([[a.id, [overlapped(1, a.id, [hit("PR #9", 40)]), ready(3, a.id)]]]);
    // the PBI that could go is left for its runner's usage limit: nothing starts, and no ask comes however long it lasts
    const world = { items, running: 0, usage: (action: BacklogAction) => (action === "complete" ? "claude の使用量 five_hour が 95%（80% 以上）: 始めない" : ""), meta, started: [] as number[] };
    expect(await fire(world)).toBeNull();
    expect(world.started).toEqual([]);
    expect(stallAsk({ now: Date.now() + 10 * HOUR })).toBeNull();
  });
});
