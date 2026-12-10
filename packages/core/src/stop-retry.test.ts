// test-reads: none
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgentEvent, type RunnerAdapter, type RunnerSession } from "@switchboard/protocol";
import { Db } from "./db.ts";
import { REPORT_LANGUAGE_LINE, StopReport } from "./stops.ts";
import { plannedRetry, resumeDueRetries, resumeRetriesOnTurnEnd, RETRY_SENT_ACTION, type RetryClock } from "./stop-retry.ts";
import { TaskManager } from "./tasks/manager.ts";

// A runner's retry the app continues: the runner reports `retrying` and ends its turn, and the app sends the continuation
// once the interval has passed (the clock's wait is recorded, not slept). Both routes are covered: the fence in the
// reply, and `task.note`'s stop (the same `recordStop` by the runner).

type Play = AgentEvent[];

/** The runner plays one scripted turn per prompt it is sent (the first at start); the turn's text may carry a fence. */
function fakeAdapter(sends: string[], plays: Play[]): RunnerAdapter {
  return {
    id: "claude",
    async detect() {
      return { available: true };
    },
    start(_opts, emit) {
      let resolveExit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (resolveExit = r));
      const play = (events: Play) => queueMicrotask(() => events.forEach(emit));
      play(plays.shift() ?? turn());
      const session: RunnerSession = {
        send: (text) => {
          sends.push(text.replace(`${REPORT_LANGUAGE_LINE}\n\n`, ""));
          emit({ t: "message.delta", role: "user", text });
          play(plays.shift() ?? turn());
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
/** One turn: the session starts, the reply's text (if any), the session ends ok. */
function turn(text?: string): Play {
  return [
    { t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" },
    ...(text ? [{ t: "message.delta", role: "assistant", text } as AgentEvent] : []),
    { t: "session.end", status: "ok", summary: "done" },
  ];
}

const fence = (report: Record<string, unknown>) => `報告します。\n\`\`\`switchboard-stop\n${JSON.stringify(report)}\n\`\`\``;
const RETRY = StopReport.parse({ id: "net", op: "gh api", target: "repos/o/r", reason: "transient", safety: "read-only", evidence: "HTTP 503", state: "retrying", actions: [{ attempt: 1, what: "再実行", ok: null }] });
const OK = StopReport.parse({ id: "net", op: "gh api", target: "repos/o/r", reason: "transient", safety: "read-only", evidence: "", state: "resolved", actions: [{ attempt: 1, what: "再実行で成功", ok: true }] });

const settle = () => new Promise((r) => setTimeout(r, 30));

let home: string;
let db: Db;
let tasks: TaskManager;
let sends: string[];
let plays: Play[];
let waits: number[];
let gate: Promise<void> | null;
let clock: RetryClock;
let dispose: () => void;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sb-stop-retry-"));
  db = new Db(join(home, "db.sqlite"));
  db.upsertWorkspace({ id: "ws_app", name: "app", path: home, kind: "repo" });
  sends = [];
  plays = [];
  waits = [];
  gate = null;
  clock = {
    now: () => Date.now(),
    wait: async (ms) => {
      waits.push(ms);
      if (gate) await gate;
    },
  };
  tasks = new TaskManager(db, new Map([["claude", fakeAdapter(sends, plays)]]), () => undefined, { idleMs: -1 });
  dispose = resumeRetriesOnTurnEnd(db, tasks, clock);
});
afterEach(async () => {
  dispose();
  await tasks.shutdown();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

/** A Task whose first turn plays `first` (its reply may carry a fence); it is done when this returns. */
async function startTask(first: Play) {
  plays.push(first);
  const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app" });
  await settle();
  expect(db.getTask(t.id)!.status).toBe("done");
  return t;
}
const stopsOf = (id: string) => db.listStopRecords([id]);
const latest = (id: string) => stopsOf(id).filter((s) => s.id === `${id}/net`).at(-1)!;

describe("a runner's retrying report goes on by the app", () => {
  test("the fence route: the continuation is sent once after the interval, with the try and the tries left, and the runner's resolved report closes it", async () => {
    plays.push(turn(fence(RETRY)));
    // the continuation's turn reports the operation resolved
    plays.push(turn(fence(OK)));
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app" });
    await settle();
    expect(sends).toEqual([expect.stringContaining("再試行 1 回目、残り 1 回")]);
    expect(waits).toHaveLength(1);
    expect(waits[0]!).toBeLessThanOrEqual(5_000);
    expect(waits[0]!).toBeGreaterThan(4_000);
    expect(latest(t.id).state).toBe("resolved");
    expect(stopsOf(t.id).some((s) => s.actions.some((a) => a.what === RETRY_SENT_ACTION(1)))).toBe(true);
    // nothing more is sent: the resolved stop is not planned
    await settle();
    expect(sends).toHaveLength(1);
  });

  test("the task.note route: the stop recorded by the runner plans the try; the turn's end sends it once", async () => {
    const t = await startTask(turn());
    // task.note's stop is recorded by the runner (the MCP handler's call)
    const r = tasks.recordStop(t.id, RETRY, "runner");
    expect(r.ok && r.retry).toEqual({ attempt: 1, delayMs: 5_000, left: 1 });
    // the turn that ends after it
    await tasks.send(t.id, "続き");
    await settle();
    expect(sends).toEqual(["続き", expect.stringContaining("再試行 1 回目、残り 1 回")]);
    expect(waits).toEqual([expect.any(Number)]);
    expect(waits[0]!).toBeGreaterThan(4_000);
    await settle();
    expect(sends).toHaveLength(2);
  });

  test("the same report twice before the continuation went (a note, then the fence) is one try: try 1 is sent, not try 2", async () => {
    const t = await startTask(turn());
    const first = tasks.recordStop(t.id, RETRY, "runner");
    const again = tasks.recordStop(t.id, RETRY, "runner");
    expect(again.ok && again.retry).toEqual({ attempt: 1, delayMs: 5_000, left: 1 });
    expect(again.ok && first.ok && again.stop).toEqual(first.ok && first.stop);
    await tasks.send(t.id, "続き");
    await settle();
    expect(sends).toEqual(["続き", expect.stringContaining("再試行 1 回目、残り 1 回")]);
  });

  test("the third try is refused by the rule and not sent: two continuations at most, the stop ends exhausted", async () => {
    plays.push(turn(fence(RETRY)));
    plays.push(turn(fence({ ...RETRY, actions: [{ attempt: 2, what: "再実行", ok: null }] })));
    plays.push(turn(fence({ ...RETRY, actions: [{ attempt: 3, what: "再実行", ok: null }] })));
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app" });
    await settle();
    expect(sends).toEqual([expect.stringContaining("再試行 1 回目、残り 1 回"), expect.stringContaining("再試行 2 回目、残り 0 回")]);
    expect(waits.map((w) => Math.round(w / 1000))).toEqual([5, 30]);
    expect(latest(t.id)).toMatchObject({ state: "exhausted" });
  });

  test("a safety unknown or a permission stop is never sent: recorded as it is, nothing waits", async () => {
    const unknown = { ...RETRY, id: "unk", safety: "unknown" };
    const permission = { ...RETRY, id: "perm", reason: "permission" };
    const t = await startTask(turn(`${fence(unknown)}\n${fence(permission)}`));
    await settle();
    expect(sends).toEqual([]);
    expect(waits).toEqual([]);
    expect(stopsOf(t.id).filter((s) => s.id === `${t.id}/unk`).at(-1)!.state).toBe("waiting");
    expect(stopsOf(t.id).filter((s) => s.id === `${t.id}/perm`).at(-1)!.state).toBe("waiting");
  });

  test("the turn's end and the daemon's start look at the same try: it is sent once", async () => {
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    plays.push(turn(fence(RETRY)));
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app" });
    await settle();
    // the turn's end is waiting for the interval; the start looks at the same try and does not send it again
    expect(await resumeDueRetries(db, tasks, Date.now(), clock)).toEqual([]);
    release();
    await settle();
    expect(sends).toEqual([expect.stringContaining("再試行 1 回目、残り 1 回")]);
    // and after it went, a look finds nothing planned
    expect(await resumeDueRetries(db, tasks, Date.now(), clock)).toEqual([]);
    expect(sends).toHaveLength(1);
    expect(latest(t.id).state).toBe("retrying");
  });

  test("a reply that reaches the Task while the interval runs is not followed by the continuation", async () => {
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    plays.push(turn(fence(RETRY)));
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app" });
    await settle();
    await tasks.send(t.id, "返信");
    await settle();
    release();
    await settle();
    expect(sends).toEqual(["返信"]);
    expect(stopsOf(t.id).some((s) => s.actions.some((a) => a.what.includes("続きを送らない") && a.what.includes("再試行 1 回目")))).toBe(true);
  });

  test("a reply during the interval, then the reply's turn reports the same stop again: that report is a new try and gets its continuation", async () => {
    let release!: () => void;
    gate = new Promise<void>((r) => (release = r));
    plays.push(turn(fence(RETRY)));
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app" });
    await settle();
    // the reply's turn tries again by itself, fails and reports the same stop while try 1's interval still runs
    plays.push(turn(fence(RETRY)));
    await tasks.send(t.id, "返信");
    await settle();
    expect(plannedRetry(latest(t.id))).toMatchObject({ attempt: 2, left: 0 });
    release();
    await settle();
    expect(sends).toEqual(["返信", expect.stringContaining("再試行 2 回目、残り 0 回")]);
  });

  test("a stop the daemon's own retry (exec.run) recorded is never continued by the app", async () => {
    const t = await startTask(turn());
    // no `runner`: the daemon's own try, as exec.run records it
    expect(tasks.recordStop(t.id, RETRY).ok).toBe(true);
    await tasks.send(t.id, "続き");
    await settle();
    expect(sends).toEqual(["続き"]);
    expect(waits).toEqual([]);
  });

  test("a planned try a restarted daemon finds is sent by resumeDueRetries, once", async () => {
    const t = await startTask(turn());
    expect(tasks.recordStop(t.id, RETRY, "runner").ok).toBe(true);
    expect(await resumeDueRetries(db, tasks, Date.now(), clock)).toEqual([t.id]);
    expect(sends).toEqual([expect.stringContaining("再試行 1 回目、残り 1 回")]);
    expect(await resumeDueRetries(db, tasks, Date.now(), clock)).toEqual([]);
    expect(sends).toHaveLength(1);
  });
});
