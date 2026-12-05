import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personWait, type AgentEvent, type RunnerAdapter, type RunnerSession, type StopRecord } from "@switchboard/protocol";
import { REPORT_LANGUAGE_LINE } from "./stops.ts";
import { Db } from "./db.ts";
import { DISK_CHECK_MS, DISK_FREE_MIN_BYTES, diskFreeBytes, diskFullHit } from "./diskfull.ts";
import { stopHeld } from "./backlog-pick.ts";
import { STOP_NOTE } from "./evals.ts";
import { lastStopWasDaemon } from "./interrupted.ts";
import { DISK_RESUME_PROMPT, MAX_CONSECUTIVE_STOPS, RateLimitResumer } from "./ratelimit.ts";
import { TaskManager } from "./tasks/manager.ts";
import { stopArmedQueues } from "./tasks/state.ts";

const GIB = DISK_FREE_MIN_BYTES;
const NOW = Date.parse("2026-10-30T10:00:00Z");

function fakeAdapter(turns: AgentEvent[][], sends: string[]): RunnerAdapter {
  let n = 0;
  return {
    id: "claude",
    async detect() {
      return { available: true };
    },
    start(_opts, emit) {
      let resolveExit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (resolveExit = r));
      const play = () => {
        const script = turns[Math.min(n++, turns.length - 1)] ?? [];
        queueMicrotask(() => {
          for (const ev of script) emit(ev);
        });
      };
      play();
      const session: RunnerSession = {
        send: (text) => {
          sends.push(text.replace(`${REPORT_LANGUAGE_LINE}\n\n`, ""));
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
  } as RunnerAdapter;
}

const start: AgentEvent = { t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" };
const call = (name: string, summary: string, ok = false): AgentEvent[] => [
  { t: "tool.call", id: "c1", name, input: { command: "x" }, summary: name },
  { t: "tool.result", id: "c1", ok, summary },
];
const end = (status: "ok" | "error" | "aborted" = "ok", summary = "stopped"): AgentEvent[] => [{ t: "session.end", status, summary }];
const CLAUDE_TURN = [start, ...call("Bash", "The disk is full: nothing was run."), ...end()];
const CODEX_TURN = [start, ...call("exec", "tar: x: Cannot write: No space left on device", false), ...end()];
const OK_TURN = [start, ...end("ok", "done")];

describe("a turn that says the disk is full", () => {
  let home: string;
  let db: Db;
  let tasks: TaskManager;
  let sends: string[];
  let free: number;
  let reads: number[];
  let now: number;
  let enabled: boolean;
  let resumer: RateLimitResumer;
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const boot = (turns: AgentEvent[][]) => {
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter(turns, sends)]]), () => undefined, { idleMs: -1 });
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now, diskFree: () => reads.shift() ?? free });
    resumer.start(3_600_000);
  };
  const run = async (turns: AgentEvent[][]) => {
    boot(turns);
    const t = tasks.create({ title: "t", prompt: "go", runner: "claude", cwd: home });
    await settle();
    return t.id;
  };
  const stopsOf = (id: string) => db.listEvents(id).map((e) => e.ev).filter((e): e is Extract<AgentEvent, { t: "stop.record" }> => e.t === "stop.record").map((e) => e.stop as StopRecord);

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sb-diskfull-"));
    db = new Db(join(home, "db.sqlite"));
    sends = [];
    free = GIB / 2;
    reads = [];
    now = NOW;
    enabled = true;
  });
  afterEach(async () => {
    resumer.stop();
    await tasks.shutdown();
    // a test that boots twice leaves its first manager
    stopArmedQueues();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("Claude's Bash result: a disk-full stop and the wait for space", async () => {
    const id = await run([CLAUDE_TURN]);
    const t = db.getTask(id)!;
    expect(t.resumeReason).toBe("disk");
    expect(t.resumeAt).toBe(NOW + DISK_CHECK_MS);
    const [stop] = stopsOf(id);
    expect(stop).toMatchObject({ reason: "disk-full", state: "waiting", evidence: "disk is full", conditions: [{ key: "diskFree", value: "0.5 GiB", met: false }] });
  });

  test("Codex's command result: the same stop, with only the words as its evidence", async () => {
    const id = await run([CODEX_TURN]);
    expect(db.getTask(id)!.resumeReason).toBe("disk");
    expect(stopsOf(id)[0]).toMatchObject({ reason: "disk-full", evidence: "No space left on device" });
  });

  test("an error of the turn counts; the reply of a turn that ended well does not", async () => {
    const id = await run([[start, ...end("error", "ENOSPC: write failed")]]);
    expect(db.getTask(id)!.resumeReason).toBe("disk");
    resumer.stop();
    await tasks.shutdown();
    const other = await run([[start, ...end("ok", "直しました: ENOSPC を見分けます")]]);
    expect(db.getTask(other)!.resumeReason).toBeNull();
    expect(stopsOf(other)).toEqual([]);
  });

  test("a read tool's result is a quote: no stop, no wait", async () => {
    const id = await run([[start, ...call("Read", "12\tconst t = /ENOSPC/;", true), ...end()]]);
    expect(db.getTask(id)!.resumeReason).toBeNull();
    expect(stopsOf(id)).toEqual([]);
  });

  test("the words on a disk with room are not a stop: a printed log, a full /tmp", async () => {
    free = GIB * 4;
    const id = await run([CLAUDE_TURN]);
    expect(db.getTask(id)!.resumeReason).toBeNull();
    expect(stopsOf(id)).toEqual([]);
  });

  test("a command that succeeded and printed the words is not a stop, even on a low disk", async () => {
    const id = await run([[start, ...call("Bash", "src/x.ts:3: ENOSPC", true), ...end()]]);
    expect(db.getTask(id)!.resumeReason).toBeNull();
    expect(stopsOf(id)).toEqual([]);
  });

  test("a disk stop after a daemon stop is not read as the daemon's", async () => {
    const id = await run([CLAUDE_TURN]);
    const text = db.listEvents(id).map((e) => e.ev).filter((e) => e.t === "status").map((e) => e.text).at(-1)!;
    expect(lastStopWasDaemon([{ t: "status", text: STOP_NOTE }, { t: "status", text }])).toBe(false);
  });

  test("a turn the person cut is theirs", async () => {
    const id = await run([[start, ...call("Bash", "No space left on device"), ...end("aborted")]]);
    expect(db.getTask(id)!.resumeReason).toBeNull();
  });

  test("free: 0.5 GiB keeps waiting and moves the check on; 2 GiB sends the follow-up once and closes the stop", async () => {
    const id = await run([CLAUDE_TURN, OK_TURN]);
    now += DISK_CHECK_MS;
    expect(await resumer.tick()).toEqual([]);
    expect(sends).toEqual([]);
    expect(db.getTask(id)!.resumeAt).toBe(now + DISK_CHECK_MS);

    free = GIB * 2;
    now += DISK_CHECK_MS;
    expect(await resumer.tick()).toEqual([id]);
    await settle();
    expect(sends).toEqual([DISK_RESUME_PROMPT]);
    expect(db.getTask(id)!.resumeAt).toBeNull();
    const stops = stopsOf(id);
    expect(stops.at(-1)).toMatchObject({ reason: "disk-full", state: "resolved", conditions: [{ key: "diskFree", value: "2.0 GiB", met: true }] });

    now += DISK_CHECK_MS;
    expect(await resumer.tick()).toEqual([]);
    expect(sends).toHaveLength(1);
  });

  test("free: not before the check is due, and not with auto-resume off", async () => {
    await run([CLAUDE_TURN, OK_TURN]);
    free = GIB * 2;
    expect(await resumer.tick()).toEqual([]);
    enabled = false;
    now += DISK_CHECK_MS;
    expect(await resumer.tick()).toEqual([]);
    expect(sends).toEqual([]);
  });

  test("free: a turn that fills the disk again waits again, with a new open stop", async () => {
    const id = await run([CLAUDE_TURN, CLAUDE_TURN]);
    reads = [GIB * 2]; // the tick sees room; the turn it starts ends on a full disk
    now += DISK_CHECK_MS;
    await resumer.tick();
    await settle();
    expect(db.getTask(id)!.resumeReason).toBe("disk");
    expect(stopsOf(id).at(-1)).toMatchObject({ state: "waiting" });
  });

  test("resumeNow ends the wait with its own words, whatever the disk says", async () => {
    const id = await run([CLAUDE_TURN, OK_TURN]);
    await resumer.resumeNow(id);
    await settle();
    expect(sends).toEqual([DISK_RESUME_PROMPT]);
    expect(stopsOf(id).at(-1)).toMatchObject({ state: "resolved", conditions: [{ key: "diskFree", value: "0.5 GiB", met: false }] });
    expect(db.listEvents(id).some((e) => e.ev.t === "status" && e.ev.text === "空き待ちを打ち切って今すぐ再開します")).toBe(true);
  });

  test("free: with auto-resume off nothing is sent, yet the stop ends once the space is back", async () => {
    const id = await run([CLAUDE_TURN, OK_TURN]);
    enabled = false;
    free = GIB * 2;
    now += DISK_CHECK_MS;
    expect(await resumer.tick()).toEqual([]);
    expect(sends).toEqual([]);
    expect(stopsOf(id).at(-1)).toMatchObject({ state: "resolved", conditions: [{ key: "diskFree", met: true }] });
  });

  test("free: a cancel or a reply closes the stop, so the backlog is not held by a wait nobody keeps", async () => {
    const id = await run([CLAUDE_TURN, OK_TURN]);
    resumer.cancel(id);
    expect(stopsOf(id).at(-1)).toMatchObject({ state: "resolved" });
    const other = await run([CLAUDE_TURN, OK_TURN]);
    await tasks.send(other, "空けました");
    await settle();
    expect(stopsOf(other).at(-1)).toMatchObject({ state: "resolved" });
  });

  test("free: a turn that keeps filling the disk is not resumed without end", async () => {
    const id = await run([CLAUDE_TURN]);
    let n = 0;
    while (db.getTask(id)!.resumeAt !== null && n++ < 30) {
      reads = [GIB * 2];
      now += DISK_CHECK_MS;
      await resumer.tick();
      await settle();
    }
    expect(sends.length).toBe(MAX_CONSECUTIVE_STOPS);
    expect(stopsOf(id).at(-1)).toMatchObject({ state: "exhausted" });
  });

  test("free: the look every 5 minutes does not count as a change of the task", async () => {
    const id = await run([CLAUDE_TURN]);
    const before = db.getTask(id)!.updatedAt;
    await new Promise((r) => setTimeout(r, 5));
    now += DISK_CHECK_MS;
    await resumer.tick();
    expect(db.getTask(id)!.updatedAt).toBe(before);
  });

  test("free: backlog-next leaves an item whose last Task waits for space, and takes it once the stop is closed", async () => {
    const id = await run([CLAUDE_TURN, OK_TURN]);
    const item = (state: string, met: boolean) => ({ stage: "in-progress", waits: [], prereqs: [], answeredAt: null, lastTask: db.getTask(id), stopSummary: [{ work: { taskId: id }, lastAt: 1, state, count: 1, changes: met ? [{ kind: "condition-met" }] : [], conditions: [{ key: "diskFree", value: "0.5 GiB", met }] }] }) as unknown as Parameters<typeof stopHeld>[0];
    expect(stopHeld(item("waiting", false))).toBe(true);
    expect(stopHeld(item("resolved", true))).toBe(false);
  });

  test("the words of one turn do not carry to the next", async () => {
    free = GIB * 4; // the first turn plans nothing
    const id = await run([CLAUDE_TURN, OK_TURN]);
    free = GIB / 2;
    await tasks.send(id, "続けて", { mirror: false });
    await settle();
    expect(db.getTask(id)!.resumeReason).toBeNull();
  });
});

describe("a disk-full stop the Task reports itself", () => {
  let home: string;
  let db: Db;
  let tasks: TaskManager;
  let sends: string[];
  let free: number;
  let reads: number[] = [];
  let autoResume = true;
  let now: number;
  let resumer: RateLimitResumer;
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const fence = (state: string, id = "full") => "```switchboard-stop\n" + JSON.stringify({ id, op: "disk.write", target: "", reason: "disk-full", evidence: "空きが足りないので止まります", safety: "unknown", conditions: [], actions: [], state }) + "\n```";
  const said = (...fences: string[]): AgentEvent[] => [start, ...fences.map((f, i): AgentEvent => ({ t: "message.delta", role: "assistant", text: `止まります。\n${f}\n`, messageId: `m${i}` })), ...end()];
  const run = async (turns: AgentEvent[][]) => {
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter(turns, sends)]]), () => undefined, { idleMs: -1 });
    resumer = new RateLimitResumer(db, tasks, { enabled: () => autoResume, now: () => now, diskFree: () => reads.shift() ?? free });
    resumer.start(3_600_000);
    const t = tasks.create({ title: "t", prompt: "go", runner: "claude", cwd: home });
    await settle();
    return t.id;
  };
  const stopsOf = (id: string) => db.listEvents(id).map((e) => e.ev).filter((e): e is Extract<AgentEvent, { t: "stop.record" }> => e.t === "stop.record").map((e) => e.stop as StopRecord);
  const last = (id: string, rid: string) => stopsOf(id).filter((s) => s.id === `${id}/${rid}`).at(-1);

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sb-diskfull-"));
    db = new Db(join(home, "db.sqlite"));
    sends = [];
    free = GIB / 2;
    reads = [];
    now = NOW;
    autoResume = true;
  });
  afterEach(async () => {
    resumer.stop();
    await tasks.shutdown();
    stopArmedQueues();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("below the floor: the app waits for space, takes the report over, and sends the follow-up once the space is back", async () => {
    const id = await run([said(fence("waiting")), OK_TURN]);
    const t = db.getTask(id)!;
    expect(t.resumeReason).toBe("disk");
    expect(t.resumeAt).toBe(NOW + DISK_CHECK_MS);
    expect(last(id, "full")).toMatchObject({ state: "resolved" });
    expect(last(id, "full")!.actions.at(-1)).toMatchObject({ what: "アプリの空き待ちに引き継いだ", ok: true });
    expect(last(id, "disk-full")).toMatchObject({ state: "waiting", conditions: [{ key: "diskFree", value: "0.5 GiB", met: false }] });
    expect(t.outcome).toBe("waits");

    free = GIB * 2;
    now += DISK_CHECK_MS;
    expect(await resumer.tick()).toEqual([id]);
    await settle();
    expect(sends).toEqual([DISK_RESUME_PROMPT]);
    now += DISK_CHECK_MS;
    expect(await resumer.tick()).toEqual([]);
    expect(sends).toHaveLength(1);
  });

  test("at or above the floor: the Task's own reason stands, asked of the person, no wait", async () => {
    free = GIB * 4;
    const id = await run([said(fence("waiting"))]);
    const t = db.getTask(id)!;
    expect(t.resumeAt).toBeNull();
    expect(last(id, "full")).toMatchObject({ state: "waiting" });
    expect(last(id, "disk-full")).toBeUndefined();
    expect(t.outcome).toBe("needs_action");
  });

  test("a Task that stops on a full disk after every resume is resumed maxLimitStops times, then exhausted", async () => {
    const id = await run([said(fence("waiting"))]);
    let n = 0;
    while (db.getTask(id)!.resumeAt !== null && n++ < 30) {
      reads = [GIB * 2]; // the tick sees room; the turn it starts reports the full disk again
      now += DISK_CHECK_MS;
      await resumer.tick();
      await settle();
    }
    expect(sends.length).toBe(MAX_CONSECUTIVE_STOPS);
    expect(last(id, "disk-full")).toMatchObject({ state: "exhausted", conditions: [] });
    expect(last(id, "full")).toMatchObject({ state: "resolved" });
    expect(db.getTask(id)!.resumeAt).toBeNull();
    // the report was taken over, so the exhausted stop is the one that asks the person
    expect(db.getTask(id)!.outcome).toBe("needs_action");
  });

  test("auto-resume off at the turn end: the wait is planned but the report is not taken over, so the Task stays asked of the person after the space is back", async () => {
    autoResume = false;
    const id = await run([said(fence("waiting"))]);
    // the wait is planned as for a failed command (a reply or 今すぐ再開 ends it); only the hand-over is left out
    expect(db.getTask(id)!.resumeReason).toBe("disk");
    expect(last(id, "full")).toMatchObject({ state: "waiting" });
    expect(last(id, "disk-full")).toMatchObject({ state: "waiting" });
    expect(db.getTask(id)!.outcome).toBe("needs_action");
    free = GIB * 2;
    now += DISK_CHECK_MS;
    expect(await resumer.tick()).toEqual([]);
    const t = db.getTask(id)!;
    expect({ outcome: t.outcome, wait: personWait(t), sends }).toEqual({ outcome: "needs_action", wait: "needs", sends: [] });
  });

  test("auto-resume off and the report is named like the app's stop: the app does not overwrite it, and the Task stays asked of the person", async () => {
    autoResume = false;
    const id = await run([said(fence("waiting", "disk-full"))]);
    expect(db.getTask(id)!.resumeAt).toBeNull();
    expect(last(id, "disk-full")).toMatchObject({ state: "waiting", conditions: [] });
    free = GIB * 2;
    now += DISK_CHECK_MS;
    expect(await resumer.tick()).toEqual([]);
    const t = db.getTask(id)!;
    expect({ outcome: t.outcome, wait: personWait(t) }).toEqual({ outcome: "needs_action", wait: "needs" });
  });

  test("a report that is resolved, or waiting and then resolved in the same turn, reserves nothing", async () => {
    const a = await run([said(fence("resolved"))]);
    expect(db.getTask(a)!.resumeAt).toBeNull();
    expect(last(a, "disk-full")).toBeUndefined();
    resumer.stop();
    await tasks.shutdown();
    const b = await run([said(fence("waiting"), fence("resolved"))]);
    expect(db.getTask(b)!.resumeAt).toBeNull();
    expect(last(b, "disk-full")).toBeUndefined();
  });
});

describe("diskfull helpers", () => {
  test("diskFullHit: the words, nothing around them; a read tool sees none", () => {
    expect(diskFullHit("Bash", "/x/secret-path: No space left on device\n")).toBe("No space left on device");
    expect(diskFullHit("Bash", "all good")).toBeUndefined();
    for (const tool of ["Read", "Grep", "Glob"]) expect(diskFullHit(tool, "ENOSPC")).toBeUndefined();
  });

  test("diskFreeBytes reads the real filesystem", () => {
    expect(diskFreeBytes(tmpdir())).toBeGreaterThan(0);
  });
});
