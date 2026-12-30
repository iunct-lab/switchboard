// test-reads: none
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { type AgentEvent, REPLY_QUEUED, type RunnerAdapter, type RunnerId, type RunnerSession, type StartOptions, StopRecord, type Task } from "@switchboard/protocol";
import { abortOrphanedTasks, Db } from "./db.ts";
import { STOP_NOTE } from "./evals.ts";
import { readBuiltinModel } from "./model-id.ts";
import { isFableModel, type TurnEnd, versionAtLeast, stopArmedQueues } from "./tasks/state.ts";
import { kitPath, taskAllowRules } from "./tasks/sessions.ts";
import { TaskManager } from "./tasks/manager.ts";
import { stopAskId } from "./asks.ts";
import { grantHeadKey } from "./merge-grants.ts";
import { reduceStops, REPORT_LANGUAGE_LINE, StopReport } from "./stops.ts";
import { stopsAnswered } from "./stop-answer.ts";
import { grantRecorder } from "./server/task-hooks.ts";

/**
 * A lingering runner like `claude -p --input-format stream-json`: the first turn ends, the process stays, and the test
 * starts the next turn on the runner's own (what a background job's notification does) through `emit`.
 */
type Fake = { emit: (ev: AgentEvent) => void; closes: number; exit: (code: number | null) => void; sent: string[]; prompt?: string; abortEmits?: AgentEvent[] };
function fakeAdapter(fakes: Fake[]): RunnerAdapter {
  return {
    id: "claude",
    async detect() {
      return { available: true };
    },
    start(opts, emit) {
      let resolveExit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (resolveExit = r));
      const fake: Fake = { emit, closes: 0, exit: (c) => resolveExit(c), sent: [], prompt: opts.prompt };
      fakes.push(fake);
      queueMicrotask(() => {
        emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
        emit({ t: "session.end", status: "ok", summary: "待ちます" });
      });
      const session: RunnerSession = {
        send: (text) => void fake.sent.push(text),
        respondPermission: () => undefined,
        abort: async () => {
          for (const ev of fake.abortEmits ?? []) emit(ev); // what the runner reports for the turn it cut, before it exits
          resolveExit(null);
        },
        close: async () => {
          fake.closes++;
          resolveExit(0);
        },
        exited,
      };
      return session;
    },
  };
}

const IDLE_MS = 40;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let home: string;
let db: Db;
let tasks: TaskManager;
let fakes: Fake[];
let ends: { task: Task; turn: TurnEnd }[];

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sb-tasks-"));
  db = new Db(join(home, "db.sqlite"));
  fakes = [];
  ends = [];
  tasks = new TaskManager(db, new Map([["claude", fakeAdapter(fakes)]]), () => undefined, { idleMs: IDLE_MS });
  tasks.onTurnEnd((_id, task, turn) => ends.push({ task, turn }));
});
afterEach(() => {
  // a manager a test made and did not shut down would tick on this test's closed database
  stopArmedQueues();
  rmSync(home, { recursive: true, force: true });
});

async function finishedTask(): Promise<Task> {
  const wsId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
  const t = tasks.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
  await sleep(0);
  expect(db.getTask(t.id)!.status).toBe("done");
  return t;
}

describe("a turn the runner starts on its own", () => {
  test("runner-started turn is in flight: running, and the idle release does not close it", async () => {
    const t = await finishedTask();
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    expect(db.getTask(t.id)!.status).toBe("running");
    await sleep(IDLE_MS * 3);
    expect(fakes[0]!.closes).toBe(0);
    expect(db.getTask(t.id)!.status).toBe("running");
  });

  test("runner-started turn ends like a sent turn: done, turn-end listeners, idle release again", async () => {
    const t = await finishedTask();
    ends.length = 0;
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    fakes[0]!.emit({ t: "session.end", status: "ok", summary: "CI は通りました" });
    expect(db.getTask(t.id)!.status).toBe("done");
    expect(ends.map((e) => e.turn.end.summary)).toEqual(["CI は通りました"]);
    await sleep(IDLE_MS * 3);
    expect(fakes[0]!.closes).toBe(1);
  });

  test("runner-started turn after an error ends as error", async () => {
    const t = await finishedTask();
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    fakes[0]!.emit({ t: "session.end", status: "error", summary: "boom" });
    expect(db.getTask(t.id)!.status).toBe("error");
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    expect(db.getTask(t.id)!.status).toBe("running");
  });

  test("process lost mid runner-started turn: the task ends in error, not a silent done", async () => {
    const t = await finishedTask();
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    fakes[0]!.exit(137);
    await sleep(0);
    expect(db.getTask(t.id)!.status).toBe("error");
    const evs = db.listEvents(t.id).map((e) => e.ev);
    expect(evs.at(-1)).toMatchObject({ t: "session.end", status: "error", summary: "runner exited (137)" });
  });

  test("a released process's late session.start does not reopen the task", async () => {
    const t = await finishedTask();
    await sleep(IDLE_MS * 3);
    expect(fakes[0]!.closes).toBe(1);
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    expect(db.getTask(t.id)!.status).toBe("done");
  });
});

describe("repeated thinking status", () => {
  const statuses = (id: string) => db.listEvents(id).map((e) => e.ev).filter((ev) => ev.t === "status");

  test("consecutive thinking status is recorded once", async () => {
    const t = await finishedTask();
    const fake = fakes[0]!;
    fake.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    fake.emit({ t: "status", text: "permission mode → plan" });
    for (let i = 0; i < 100; i++) fake.emit({ t: "status", text: "thinking" });
    expect(statuses(t.id).filter((ev) => ev.text === "thinking")).toHaveLength(1);
    const before = db.listEvents(t.id).map((e) => e.ev);
    expect(before.filter((ev) => ev.t === "status").at(-1)).toEqual({ t: "status", text: "thinking" });
    fake.emit({ t: "message.delta", role: "assistant", text: "答え" });
    for (let i = 0; i < 3; i++) fake.emit({ t: "status", text: "thinking" });
    fake.emit({ t: "session.end", status: "ok" });
    expect(statuses(t.id).filter((ev) => ev.text === "thinking")).toHaveLength(2);
  });

  test("other repeated status texts are all recorded", async () => {
    const t = await finishedTask();
    const fake = fakes[0]!;
    fake.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    fake.emit({ t: "status", text: "使用上限で止まりました" });
    fake.emit({ t: "status", text: "使用上限で止まりました" });
    expect(statuses(t.id).filter((ev) => ev.text === "使用上限で止まりました")).toHaveLength(2);
  });
});

describe("background work", () => {
  test("background work left after the turn keeps the process; the last job gone starts the idle clock", async () => {
    const t = await finishedTask();
    // the runner reported a job during the turn that just ended, as Claude does before its result
    fakes[0]!.emit({ t: "background", count: 1 });
    expect(tasks.backgroundJobs()).toBe(1);
    await sleep(IDLE_MS * 3);
    expect(fakes[0]!.closes).toBe(0);
    expect(db.getTask(t.id)!.status).toBe("background");
    fakes[0]!.emit({ t: "background", count: 0 });
    expect(db.getTask(t.id)!.status).toBe("done");
    expect(tasks.backgroundJobs()).toBe(0);
    await sleep(IDLE_MS * 3);
    expect(fakes[0]!.closes).toBe(1);
  });

  test("background work: a turn that ends with a job left does not arm the idle release", async () => {
    const t = await finishedTask();
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    fakes[0]!.emit({ t: "background", count: 2 });
    fakes[0]!.emit({ t: "session.end", status: "ok", summary: "待ちます" });
    expect(db.getTask(t.id)!.status).toBe("background");
    await sleep(IDLE_MS * 3);
    expect(fakes[0]!.closes).toBe(0);
    // the notification: the count drops, and the runner goes on in a turn of its own
    fakes[0]!.emit({ t: "background", count: 1 });
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    expect(db.getTask(t.id)!.status).toBe("running");
  });
});

describe("admission hold", () => {
  let hold: { wait: string; detail: string } | null;
  let held: TaskManager;
  let wsId: string;
  beforeEach(() => {
    hold = null;
    held = new TaskManager(db, new Map([["claude", fakeAdapter(fakes)]]), () => undefined, { idleMs: 10_000, admissionHold: () => hold, drainTickMs: 3_600_000 });
    wsId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
  });
  afterEach(async () => void (await held.shutdown()));
  const statusLines = (id: string) => db.listEvents(id).map((e) => e.ev).flatMap((ev) => (ev.t === "status" ? [ev.text] : []));

  test("a new Task waits in the queue while the hold stands and starts when it ends and resumeAdmission is called", async () => {
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };
    const t = held.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    expect(db.getTask(t.id)).toMatchObject({ status: "idle" });
    expect(db.getTask(t.id)!.queuedAt).not.toBeNull();
    expect(fakes.length).toBe(0);
    expect(held.queueWait()).toBe("promotion");
    held.drain();
    expect(fakes.length).toBe(0);
    hold = null;
    expect(held.queueWait()).toBeNull();
    held.resumeAdmission();
    await sleep(0);
    expect(fakes.length).toBe(1);
    expect(db.getTask(t.id)!.queuedAt).toBeNull();
    expect(db.getTask(t.id)!.status).toBe("done");
  });

  test("a reply to a Task whose turn ended is queued with its text in the log, and its process is closed", async () => {
    const t = held.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    expect(db.getTask(t.id)!.status).toBe("done");
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };
    const r = await held.send(t.id, "次の指示");
    expect(r.queuedAt).not.toBeNull();
    expect(fakes[0]!.sent).toEqual([]);
    expect(fakes[0]!.closes).toBe(1);
    expect(statusLines(t.id).some((l) => l.startsWith(REPLY_QUEUED) && l.includes("次の指示") && l.includes("昇格待ち"))).toBe(true);
    hold = null;
    held.resumeAdmission();
    await sleep(0);
    expect(db.getTask(t.id)!.queuedAt).toBeNull();
  });

  test("a new Cloud Task waits in the queue while the hold stands", async () => {
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };
    const t = held.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude", executionMode: "cloud" });
    await sleep(0);
    expect(db.getTask(t.id)!.queuedAt).not.toBeNull();
    expect(fakes.length).toBe(0);
  });

  test("a reply to a turn in progress still reaches it", async () => {
    const t = held.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    expect(db.getTask(t.id)!.status).toBe("running");
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };
    const r = await held.send(t.id, "追い打ち");
    expect(r.queuedAt).toBeNull();
    expect(fakes[0]!.sent).toEqual([`${REPORT_LANGUAGE_LINE}\n\n追い打ち`]);
  });

  test("a reply to a Task left on background jobs is held, keeps the process, and is queued when the jobs end", async () => {
    const t = held.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    fakes[0]!.emit({ t: "background", count: 1 });
    expect(db.getTask(t.id)!.status).toBe("background");
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };
    const r = await held.send(t.id, "次の指示");
    expect(r.status).toBe("background");
    expect(r.queuedAt).toBeNull();
    expect(fakes[0]!.sent).toEqual([]);
    expect(fakes[0]!.closes).toBe(0);
    expect(statusLines(t.id).some((l) => l.startsWith(REPLY_QUEUED) && l.includes("次の指示") && l.includes("裏の処理"))).toBe(true);
    fakes[0]!.emit({ t: "background", count: 0 });
    await sleep(0);
    expect(db.getTask(t.id)).toMatchObject({ status: "idle" });
    expect(db.getTask(t.id)!.queuedAt).not.toBeNull();
    expect(fakes.length).toBe(1);
    expect(fakes[0]!.closes).toBe(1);
    hold = null;
    held.resumeAdmission();
    await sleep(0);
    expect(db.getTask(t.id)!.queuedAt).toBeNull();
    expect(fakes.length).toBe(2);
    expect(fakes[1]!.prompt).toContain("次の指示");
  });

  test("a reply held on background jobs waits through a turn the runner starts itself, and is queued when that turn ends", async () => {
    const t = held.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    fakes[0]!.emit({ t: "background", count: 1 });
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };
    await held.send(t.id, "次の指示");
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    expect(db.getTask(t.id)!.status).toBe("running");
    fakes[0]!.emit({ t: "background", count: 0 });
    await sleep(0);
    expect(db.getTask(t.id)!.queuedAt).toBeNull();
    fakes[0]!.emit({ t: "session.end", status: "ok", summary: "済み" });
    await sleep(0);
    expect(db.getTask(t.id)!.queuedAt).not.toBeNull();
    expect(fakes[0]!.sent).toEqual([]);
    expect(fakes[0]!.closes).toBe(1);
  });

  test("a reply held on background jobs is dropped when the Task is aborted", async () => {
    const t = held.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    fakes[0]!.emit({ t: "background", count: 1 });
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };
    await held.send(t.id, "次の指示");
    await held.abort(t.id);
    await sleep(0);
    hold = null;
    held.resumeAdmission();
    await sleep(0);
    expect(db.getTask(t.id)).toMatchObject({ status: "aborted", queuedAt: null });
    expect(fakes.length).toBe(1);
    expect(fakes[0]!.sent).toEqual([]);
  });

  test("a reply held on background jobs is dropped when the daemon stops", async () => {
    const t = held.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    fakes[0]!.emit({ t: "background", count: 1 });
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };
    await held.send(t.id, "次の指示");
    await held.shutdown();
    await sleep(5);
    expect(db.getTask(t.id)!.queuedAt).toBeNull();
    expect(fakes.length).toBe(1);
    expect(statusLines(t.id).some((l) => l.includes("デーモンが止まるので"))).toBe(true);
  });

  test("a reply held through a turn the runner started itself is dropped when that turn is aborted", async () => {
    const t = held.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    fakes[0]!.emit({ t: "background", count: 1 });
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };
    await held.send(t.id, "次の指示");
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    await held.abort(t.id);
    await sleep(5);
    expect(db.getTask(t.id)).toMatchObject({ status: "aborted", queuedAt: null });
    expect(statusLines(t.id).some((l) => l.includes("中断したので"))).toBe(true);
  });

  test("a reply held through a turn the runner started itself is queued when the runner dies in that turn", async () => {
    const t = held.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    fakes[0]!.emit({ t: "background", count: 1 });
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };
    await held.send(t.id, "次の指示");
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    fakes[0]!.emit({ t: "background", count: 0 });
    fakes[0]!.exit(137);
    await sleep(5);
    expect(db.getTask(t.id)!.queuedAt).not.toBeNull();
    hold = null;
    held.resumeAdmission();
    await sleep(0);
    expect(fakes.length).toBe(2);
    expect(fakes[1]!.prompt).toContain("次の指示");
  });

  test("a reply held on background jobs goes to the process when the hold ends before the jobs do", async () => {
    const t = held.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    fakes[0]!.emit({ t: "background", count: 1 });
    hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };
    await held.send(t.id, "次の指示");
    hold = null;
    held.resumeAdmission();
    await sleep(0);
    expect(fakes[0]!.sent).toEqual([`${REPORT_LANGUAGE_LINE}\n\n次の指示`]);
    expect(fakes.length).toBe(1);
    expect(db.getTask(t.id)!.status).toBe("running");
  });

  describe("a held reply's grant and answer", () => {
    const [GA, GB] = ["PR #12 を判定の外でマージしてよい", "PR #13 を判定の外でマージしてよい"];
    const grantRows = () => (db.sqlite.query("SELECT count(*) AS n FROM task_grants").get() as { n: number }).n;
    const refuse = (taskId: string, grant: string) =>
      db.appendEvent(taskId, { t: "stop.record", stop: { id: "s1", work: { workspaceId: wsId, issue: 306, taskId }, op: "gh pr merge", target: "PR", reason: "permission", evidence: "refused", safety: "before-effect", conditions: [], answer: null, actions: [], state: "waiting", grant, at: Date.now() } });
    const stopOf = (taskId: string) => reduceStops(db.listStopRecords([taskId]))[0]!;
    /** A reply shaped as `answerTask` sends it (the stops it answers read again in `going`, the grant recorded in `sent`); the answer route itself is driven in held-reply.test.ts. */
    const reply = (taskId: string, grant: string) => {
      const ask = { id: stopAskId(stopOf(taskId)), kind: "stop" as const, grant };
      const answered = () => stopsAnswered(ask, { kind: "grant", grant }, db.listStopRecords([taskId]));
      let answers = answered();
      expect(answers).not.toBeNull();
      return held.send(taskId, grant, {
        answers: (s) => answers!(s),
        going: () => {
          answers = answered();
          if (!answers) throw new Error("問いが新しくなりました");
        },
        sent: grantRecorder({ db, tasks: held, originRepoOf: () => "o/r" } as unknown as Parameters<typeof grantRecorder>[0], taskId, grant, { via: "screen", heads: { [grantHeadKey("o/r", 12)]: "1".repeat(40) }, taskWrote: true }),
      });
    };
    /** A Task left on background jobs with a permission stop, under the hold; the reply to it is held. */
    const heldTask = async (grant: string) => {
      const t = held.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
      await sleep(0);
      fakes[0]!.emit({ t: "background", count: 1 });
      refuse(t.id, grant);
      hold = { wait: "昇格待ち", detail: "デーモンを入れ替えます" };
      await reply(t.id, grant);
      return t;
    };

    test("held reply: nothing is recorded or answered while it waits, both when it is handed over", async () => {
      const t = await heldTask(GA);
      expect(grantRows()).toBe(0);
      expect(stopOf(t.id)).toMatchObject({ next: "decide" });
      expect(stopOf(t.id).answered).toBeFalsy();
      fakes[0]!.emit({ t: "background", count: 0 });
      await sleep(0);
      expect(db.getTask(t.id)!.queuedAt).not.toBeNull();
      expect(grantRows()).toBe(1);
      expect(stopOf(t.id).answered).toBeTruthy();
      expect(db.listStopRecords([t.id]).at(-1)!.answer?.ref).toMatch(/^seq:/);
    });

    test("held reply: dropped when the daemon stops, it leaves no grant and the stop stays the person's question", async () => {
      const t = await heldTask(GA);
      await held.shutdown();
      await sleep(5);
      expect(grantRows()).toBe(0);
      expect(stopOf(t.id)).toMatchObject({ next: "decide" });
      expect(stopOf(t.id).answered).toBeFalsy();
    });

    test("held reply: not handed over when the stop shows another grant by then, and a line says so", async () => {
      const t = await heldTask(GA);
      refuse(t.id, GB);
      hold = null;
      held.resumeAdmission();
      await sleep(0);
      expect(fakes[0]!.sent).toEqual([]);
      expect(fakes.length).toBe(1);
      expect(statusLines(t.id).filter((l) => l.includes("保留した返信は渡しません"))).toHaveLength(1);
      expect(grantRows()).toBe(0);
      expect(stopOf(t.id).answered).toBeFalsy();
    });
  });
});

describe("daemon stop", () => {
  test("shutdown with background work plans a resume for the finished task", async () => {
    const t = await finishedTask();
    fakes[0]!.emit({ t: "background", count: 1 });
    expect(await tasks.shutdown()).toEqual([t.id]);
    await sleep(5);
    expect(db.getTask(t.id)).toMatchObject({ status: "done", background: null });
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull();
    const notes = db.listEvents(t.id).map((e) => e.ev).filter((ev) => ev.t === "status" && ev.text.startsWith(STOP_NOTE));
    expect(notes).toHaveLength(1);
  });

  test("shutdown with background work keeps a limit's resume plan", async () => {
    const t = await finishedTask();
    const reset = Date.now() + 60 * 60_000;
    tasks.setResumeAt(t.id, reset);
    fakes[0]!.emit({ t: "background", count: 1 });
    expect(await tasks.shutdown()).toEqual([]);
    await sleep(5);
    expect(db.getTask(t.id)!.resumeAt).toBe(reset);
    expect(db.listEvents(t.id).map((e) => e.ev).some((ev) => ev.t === "status" && ev.text.startsWith(STOP_NOTE))).toBe(false);
  });

  test("shutdown without background work leaves the finished task as it is", async () => {
    const t = await finishedTask();
    expect(await tasks.shutdown()).toEqual([]);
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
  });
});

describe("the checkout's origin", () => {
  const git = (...args: string[]) => expect(spawnSync("git", ["-C", home, ...args]).status).toBe(0);
  const registered = { service: "github" as const, host: "github.com", repository: "acme/app-dev", project: { owner: "acme", number: 1 } };

  test("a task does not start in a checkout whose origin is not the registered repository", async () => {
    git("init", "-q");
    git("remote", "add", "origin", "https://github.com/acme/app.git");
    const wsId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
    db.setWorkspaceBacklogSource(wsId, registered);
    expect(() => tasks.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" })).toThrow("登録は acme/app-dev");
    expect(fakes).toHaveLength(0);
    const [t] = db.listTasks();
    expect(t!.status).toBe("error");
    const said = db.listEvents(t!.id).map((e) => e.ev).filter((ev) => ev.t === "status").map((ev) => (ev as { text: string }).text);
    expect(said.some((s) => s.includes("origin は acme/app") && s.includes("git remote set-url origin https://github.com/acme/app-dev.git"))).toBe(true);

    // a resume after the origin moved off the registration stops the same way
    git("remote", "set-url", "origin", "git@github.com:acme/app-dev.git");
    const ok = tasks.create({ workspaceId: wsId, cwd: home, title: "t2", prompt: "p", runner: "claude" });
    await sleep(IDLE_MS * 3);
    expect(fakes).toHaveLength(1);
    git("remote", "set-url", "origin", "https://github.com/acme/app.git");
    await expect(tasks.send(ok.id, "next")).rejects.toThrow("登録は acme/app-dev");
    expect(fakes).toHaveLength(1);
  });

  test("a workspace with no GitHub registration starts as before", async () => {
    git("init", "-q");
    git("remote", "add", "origin", "https://github.com/acme/app.git");
    const wsId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
    db.setWorkspaceBacklogSource(wsId, { service: "switchboard", host: "local", repository: wsId, project: { owner: "switchboard", number: 0 } });
    tasks.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    expect(fakes).toHaveLength(1);
  });
});

describe("a locked database under a runner's events", () => {
  const started = async () => {
    const wsId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
    const t = tasks.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(5);
    return t;
  };
  const lock = () => {
    db.sqlite.exec("PRAGMA busy_timeout = 0"); // the real SQLITE_BUSY at once, without the daemon's 5 s wait in the test
    const other = new Database(join(home, "db.sqlite"));
    other.exec("BEGIN IMMEDIATE");
    return other;
  };

  test("the events wait for the lock in order, the turn still ends, and a stop fence closing a reply is still read when the lock met its session.end", async () => {
    const t = await started();
    const other = lock();
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    fakes[0]!.emit({ t: "message.delta", role: "assistant", text: "一" } as never);
    fakes[0]!.emit({ t: "message.delta", role: "assistant", text: "二\n" } as never);
    const stop = { id: "x", op: "o", target: "t", reason: "transient", safety: "read-only", evidence: "e", state: "waiting", actions: [] };
    fakes[0]!.emit({ t: "message.delta", role: "assistant", text: `\`\`\`switchboard-stop\n${JSON.stringify(stop)}\n\`\`\`` } as never);
    fakes[0]!.emit({ t: "session.end", status: "ok", summary: "完了" });
    other.exec("COMMIT");
    other.close();
    await sleep(1200);
    expect(db.listEvents(t.id).filter((e) => e.ev.t === "message.delta" && e.ev.role === "assistant").map((e) => (e.ev as { text: string }).text).slice(0, 2)).toEqual(["一", "二\n"]);
    expect(db.listEvents(t.id).filter((e) => e.ev.t === "stop.record").length).toBe(1);
    expect(db.getTask(t.id)?.status).toBe("done");
  });

  test("a runner that exits under the lock ends after its held events, without throwing", async () => {
    const t = await started();
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    const other = lock();
    fakes[0]!.emit({ t: "message.delta", role: "assistant", text: "遺言" } as never);
    fakes[0]!.exit(1);
    await sleep(5);
    other.exec("COMMIT");
    other.close();
    await sleep(1200);
    const evs = db.listEvents(t.id).map((e) => e.ev);
    const reply = evs.findIndex((ev) => ev.t === "message.delta" && ev.role === "assistant" && ev.text === "遺言");
    const end = evs.findIndex((ev) => ev.t === "session.end" && ev.summary === "runner exited (1)");
    expect(reply).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(reply);
    expect(db.getTask(t.id)?.status).toBe("error");
  });
});

test("a turn-end listener that throws does not take the end of the turn back", async () => {
  const t = await finishedTask();
  const seen: unknown[] = [];
  (tasks as unknown as { broadcast: (m: unknown) => void }).broadcast = (m) => seen.push(m);
  let after = 0;
  tasks.onTurnEnd(() => {
    throw new Error("broken");
  });
  tasks.onTurnEnd(() => after++);
  fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
  const error = console.error;
  console.error = () => undefined;
  fakes[0]!.emit({ t: "session.end", status: "ok", summary: "終わり" });
  console.error = error;
  const evs = db.listEvents(t.id).map((e) => e.ev);
  expect(db.getTask(t.id)?.status).toBe("done");
  expect(evs.some((ev) => ev.t === "session.end" && ev.summary === "終わり")).toBe(true);
  expect(evs.some((ev) => ev.t === "error" && ev.message.includes("broken"))).toBe(true);
  expect(after).toBe(1);
  expect(seen.some((m) => (m as { type: string; task?: Task }).type === "task.updated" && (m as { task: Task }).task.status === "done")).toBe(true);
});

test("an event that fails for any other reason shows in the transcript and the next one still comes in", async () => {
  const t = await finishedTask();
  const append = db.appendEvent.bind(db);
  db.appendEvent = ((id: string, ev: AgentEvent) => {
    if (ev.t === "tool.result") throw new Error("broken");
    return append(id, ev);
  }) as typeof db.appendEvent;
  const error = console.error;
  console.error = () => undefined;
  fakes[0]!.emit({ t: "tool.result", id: "x" } as never);
  fakes[0]!.emit({ t: "status", text: "次" });
  console.error = error;
  db.appendEvent = append;
  const evs = db.listEvents(t.id).map((e) => e.ev);
  expect(evs.some((ev) => ev.t === "error" && ev.message.includes("tool.result"))).toBe(true);
  expect(evs.some((ev) => ev.t === "status" && ev.text === "次")).toBe(true);
});

describe("background jobs of a task whose turn ended", () => {
  test("the task says what is running and since when, until the job ends", async () => {
    const t = await finishedTask();
    fakes[0]!.emit({ t: "background", count: 1, jobs: ["local CI"] });
    expect(db.getTask(t.id)?.status).toBe("background");
    expect(db.getTask(t.id)?.background?.jobs).toEqual(["local CI"]);
    const since = db.getTask(t.id)!.background!.since;
    fakes[0]!.emit({ t: "background", count: 2, jobs: ["local CI", "review"] });
    expect(db.getTask(t.id)?.background).toEqual({ jobs: ["local CI", "review"], since });
    fakes[0]!.emit({ t: "background", count: 0, jobs: [] });
    expect(db.getTask(t.id)?.background).toBeNull();
    expect(db.getTask(t.id)?.status).toBe("done");
  });

  test("the turn's end decides the status: ok with a job left is background, error stays error with the mark kept, a reply runs it", async () => {
    const t = await finishedTask();
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    fakes[0]!.emit({ t: "background", count: 1, jobs: ["local CI"] });
    fakes[0]!.emit({ t: "session.end", status: "error", summary: "失敗" });
    expect(db.getTask(t.id)).toMatchObject({ status: "error", background: { jobs: ["local CI"] } });
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    fakes[0]!.emit({ t: "session.end", status: "ok", summary: "待ちます" });
    expect(db.getTask(t.id)?.status).toBe("background");
    await tasks.send(t.id, "続けて");
    expect(db.getTask(t.id)?.status).toBe("running");
    fakes[0]!.emit({ t: "session.end", status: "ok", summary: "待ちます" });
    expect(db.getTask(t.id)?.status).toBe("background");
  });

  test("onToolCall tells the listeners of every tool call after it is recorded, and a listener that throws does not stop the others", async () => {
    const t = await finishedTask();
    const told: Array<[string, number]> = [];
    const quiet = spyOn(console, "error").mockImplementation(() => {});
    tasks.onToolCall(() => { throw new Error("boom"); });
    tasks.onToolCall((id) => told.push([id, db.listEvents(id).filter((e) => e.ev.t === "tool.call").length]));
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    fakes[0]!.emit({ t: "tool.call", id: "c1", name: "Bash", summary: "ls", input: {} });
    fakes[0]!.emit({ t: "tool.call", id: "c2", name: "Bash", summary: "pwd", input: {} });
    quiet.mockRestore();
    expect(told).toEqual([[t.id, 1], [t.id, 2]]);
  });

  test("an abort while waiting on jobs aborts the task and tells the background-empty listeners once", async () => {
    const t = await finishedTask();
    const told: string[] = [];
    tasks.onBackgroundEmpty((id) => told.push(id));
    fakes[0]!.emit({ t: "background", count: 1, jobs: ["local CI"] });
    expect(db.getTask(t.id)?.status).toBe("background");
    await tasks.abort(t.id);
    await sleep(5);
    expect(db.getTask(t.id)).toMatchObject({ status: "aborted", background: null });
    expect(told).toEqual([t.id]);
  });

  test("an abort whose runner ends the cut turn as an error ends the task aborted", async () => {
    const t = await finishedTask();
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    expect(db.getTask(t.id)!.status).toBe("running");
    fakes[0]!.abortEmits = [{ t: "session.end", status: "error", summary: "interrupted" }];
    const back = await tasks.abort(t.id);
    expect(back.status).toBe("aborted");
    expect(db.getTask(t.id)!.status).toBe("aborted");
    expect(ends.at(-1)?.turn.end.status).toBe("aborted");
  });

  test("an abort that races a turn ending ok returns the finished task", async () => {
    const t = await finishedTask();
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    expect(db.getTask(t.id)!.status).toBe("running");
    fakes[0]!.abortEmits = [{ t: "session.end", status: "ok", summary: "finished first" }];
    const back = await tasks.abort(t.id);
    expect(back.status).toBe("done");
    expect(db.getTask(t.id)!.status).toBe("done");
  });

  test("a runner that exits while the task waits on jobs ends it as done and tells the listeners", async () => {
    const t = await finishedTask();
    const told: string[] = [];
    tasks.onBackgroundEmpty((id) => told.push(id));
    fakes[0]!.emit({ t: "background", count: 1, jobs: ["local CI"] });
    fakes[0]!.exit(137);
    await sleep(5);
    expect(db.getTask(t.id)).toMatchObject({ status: "done", background: null });
    expect(told).toEqual([t.id]);
  });

  test("a runner that exits mid turn with a job counted ends the turn done, not background", async () => {
    const t = await finishedTask();
    fakes[0]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/" });
    fakes[0]!.emit({ t: "background", count: 1, jobs: ["local CI"] });
    expect(db.getTask(t.id)?.status).toBe("running");
    fakes[0]!.exit(0);
    await sleep(5);
    expect(db.getTask(t.id)).toMatchObject({ status: "done", background: null });
  });

  test("a runner that dies with a job says so and plans a resume", async () => {
    const t = await finishedTask();
    fakes[0]!.emit({ t: "background", count: 1, jobs: ["local CI"] });
    fakes[0]!.exit(137);
    await sleep(5);
    expect(db.getTask(t.id)?.background).toBeNull();
    expect(db.getTask(t.id)?.resumeAt).not.toBeNull();
    expect(db.listEvents(t.id).some((e) => e.ev.t === "status" && e.ev.text.includes("local CI"))).toBe(true);
  });

  test("a daemon killed without its shutdown: the next start finds the done task, tells and plans a resume", async () => {
    const t = await finishedTask();
    fakes[0]!.emit({ t: "background", count: 1, jobs: ["local CI"] });
    const ids = abortOrphanedTasks(db);
    expect(ids).toContain(t.id);
    expect(db.getTask(t.id)?.background).toBeNull();
    expect(db.getTask(t.id)?.resumeAt).not.toBeNull();
    expect(db.listEvents(t.id).some((e) => e.ev.t === "status" && e.ev.text.includes("local CI"))).toBe(true);
  });
});

describe("skills by runner and review setting", () => {
  test("a Task's start renders the skills for its runner and the setting now, into its runner's place only", async () => {
    const meta = join(home, "meta");
    const repo = join(home, "repo");
    for (const d of [meta, repo]) {
      mkdirSync(d, { recursive: true });
      spawnSync("git", ["init", "-q"], { cwd: d });
    }
    mkdirSync(join(meta, "ops-kit/skills/demo"), { recursive: true });
    writeFileSync(join(meta, "ops-kit/skills/demo/SKILL.md"), ["# demo", "<!-- when review=other -->", "別のランナーに頼む", "<!-- end when -->", "<!-- when review=same -->", "同じランナーの新しいセッションに頼む", "<!-- end when -->", ""].join("\n"));
    db.upsertWorkspace({ name: "meta", path: meta, kind: "meta" });
    const wsId = db.upsertWorkspace({ name: "w", path: repo, kind: "repo" }).id;
    let review: "other" | "same" = "other";
    let env: Record<string, string> | undefined;
    const claude = fakeAdapter([]);
    const m = new TaskManager(db, new Map<RunnerId, RunnerAdapter>([["claude", { ...claude, start: (opts, emit) => ((env = opts.env), claude.start(opts, emit)) }], ["codex", { ...fakeAdapter([]), id: "codex" }]]), () => undefined, { idleMs: IDLE_MS, reviewRunner: () => review });
    const read = (target: string) => readFileSync(join(repo, target, "demo/SKILL.md"), "utf8");

    const first = m.create({ workspaceId: wsId, cwd: repo, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    expect(read(".claude/skills")).toContain("別のランナーに頼む");
    expect(read(".claude/skills")).not.toContain("同じランナー");
    expect(existsSync(join(repo, ".agents/skills"))).toBe(false);
    // the setting reaches a Task through the rendered text; the variable goes too, for a skill folder an earlier release left
    expect(env?.OPS_KIT_REVIEW_RUNNER).toBe("other");

    review = "same";
    m.create({ workspaceId: wsId, cwd: repo, title: "t", prompt: "p", runner: "codex" });
    await sleep(0);
    expect(read(".agents/skills")).toContain("同じランナーの新しいセッションに頼む");
    expect(read(".agents/skills")).not.toContain("別のランナー");
    expect(read(".claude/skills")).toContain("別のランナーに頼む"); // the Codex Task's start left the Claude copy alone

    await sleep(IDLE_MS * 3);
    await m.send(first.id, "続き");
    await sleep(0);
    expect(read(".claude/skills")).toContain("同じランナーの新しいセッションに頼む");
  });

  test("a Task's environment carries OPS_KIT_RECHECK_RUNNER and the skills are rendered with the recheck setting now (absent = other)", async () => {
    const meta = join(home, "meta");
    const repo = join(home, "repo");
    for (const d of [meta, repo]) {
      mkdirSync(d, { recursive: true });
      spawnSync("git", ["init", "-q"], { cwd: d });
    }
    mkdirSync(join(meta, "ops-kit/skills/demo"), { recursive: true });
    writeFileSync(join(meta, "ops-kit/skills/demo/SKILL.md"), ["# demo", "<!-- when recheck=other -->", "再チェックは別", "<!-- end when -->", "<!-- when recheck=same -->", "再チェックは同じ", "<!-- end when -->", ""].join("\n"));
    db.upsertWorkspace({ name: "meta", path: meta, kind: "meta" });
    const wsId = db.upsertWorkspace({ name: "w", path: repo, kind: "repo" }).id;
    let recheck: "other" | "same" | undefined;
    let env: Record<string, string> | undefined;
    const claude = fakeAdapter([]);
    const m = new TaskManager(db, new Map<RunnerId, RunnerAdapter>([["claude", { ...claude, start: (opts, emit) => ((env = opts.env), claude.start(opts, emit)) }]]), () => undefined, { idleMs: IDLE_MS, recheckRunner: () => recheck ?? "other" });
    const read = () => readFileSync(join(repo, ".claude/skills/demo/SKILL.md"), "utf8");
    m.create({ workspaceId: wsId, cwd: repo, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    expect(env?.OPS_KIT_RECHECK_RUNNER).toBe("other");
    expect(read()).toContain("再チェックは別");
    recheck = "same";
    m.create({ workspaceId: wsId, cwd: repo, title: "t2", prompt: "p", runner: "claude" });
    await sleep(0);
    expect(env?.OPS_KIT_RECHECK_RUNNER).toBe("same");
    expect(read()).toContain("再チェックは同じ");
    expect(read()).not.toContain("再チェックは別");
  });

  test("without a recheck setting, OPS_KIT_RECHECK_RUNNER and the skills follow the review setting", async () => {
    const meta = join(home, "meta-follow");
    const repo = join(home, "repo-follow");
    for (const d of [meta, repo]) {
      mkdirSync(d, { recursive: true });
      spawnSync("git", ["init", "-q"], { cwd: d });
    }
    mkdirSync(join(meta, "ops-kit/skills/demo"), { recursive: true });
    writeFileSync(join(meta, "ops-kit/skills/demo/SKILL.md"), ["# demo", "<!-- when recheck=other -->", "再チェックは別", "<!-- end when -->", "<!-- when recheck=same -->", "再チェックは同じ", "<!-- end when -->", ""].join("\n"));
    db.upsertWorkspace({ name: "meta", path: meta, kind: "meta" });
    const wsId = db.upsertWorkspace({ name: "w", path: repo, kind: "repo" }).id;
    let env: Record<string, string> | undefined;
    const claude = fakeAdapter([]);
    const m = new TaskManager(db, new Map<RunnerId, RunnerAdapter>([["claude", { ...claude, start: (opts, emit) => ((env = opts.env), claude.start(opts, emit)) }]]), () => undefined, { idleMs: IDLE_MS, reviewRunner: () => "same" });
    m.create({ workspaceId: wsId, cwd: repo, title: "t", prompt: "p", runner: "claude" });
    await sleep(0);
    expect(env?.OPS_KIT_REVIEW_RUNNER).toBe("same");
    expect(env?.OPS_KIT_RECHECK_RUNNER).toBe("same");
    expect(readFileSync(join(repo, ".claude/skills/demo/SKILL.md"), "utf8")).toContain("再チェックは同じ");
  });
});

describe("kitPath", () => {
  test("kitPath puts the kit's bin first and bun's folder last; without the meta workspace only PATH and bun's folder", () => {
    expect(kitPath("/m", "/a:/b")).toBe(["/m/ops-kit/bin", "/a:/b", dirname(process.execPath)].join(delimiter));
    expect(kitPath(null, "/a:/b")).toBe(["/a:/b", dirname(process.execPath)].join(delimiter));
  });
});

describe("task allow rules", () => {
  test("allow rules for stack pushes and backlog writes", () => {
    const rules = taskAllowRules("/meta", "/work");
    for (const r of ["Bash(gh stack submit:*)", "Bash(gh stack push:*)", "Bash(ops-kit pr push-rebased)", "Bash(ops-kit pr post-review:*)", "Bash(ops-kit pr reply-threads:*)", "Bash(ops-kit backlog:*)"]) expect(rules).toContain(r);
    // no bare push, no merge, no raw API: the merge stays with the gate and the rewrite push with its one command
    expect(rules.filter((r) => /git push|gh (pr|stack) merge|gh api/.test(r))).toEqual([]);
  });

  test("allow rules for promotion and guard release", () => {
    const rules = taskAllowRules("/meta", "/work");
    for (const r of ["Bash(bun scripts/promote.ts:*)", "Bash(bun /meta/scripts/promote.ts:*)", "Bash(bun scripts/parallel-guard.ts release:*)", "Bash(bun /meta/scripts/parallel-guard.ts release:*)"]) expect(rules).toContain(r);
    // no bare curl, and no claim / overlap / bare prefix of the guard
    expect(rules.filter((r) => /curl/.test(r))).toEqual([]);
    expect(rules.filter((r) => /parallel-guard\.ts(:\*| claim| overlap)/.test(r))).toEqual([]);
  });
});

describe("fable default budget", () => {
  let fableBudget: number | null;
  beforeEach(() => {
    fableBudget = 200;
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter(fakes)]]), () => undefined, { idleMs: IDLE_MS, defaultFableBudget: () => fableBudget });
  });
  const make = (extra: { model?: string; budgetUsd?: number } = {}) => {
    const wsId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
    return tasks.create({ workspaceId: wsId, cwd: home, title: "t", prompt: "p", runner: "claude", ...extra });
  };
  const notes = (id: string) => db.listEvents(id).map((e) => e.ev).filter((ev) => ev.t === "status" && ev.text.includes("既定の予算"));

  test("fable default budget on create", async () => {
    expect(make({ model: "claude-fable-5-1" }).budgetUsd).toBe(200);
    expect(make({ model: "fable" }).budgetUsd).toBe(200);
    expect(make({ model: "claude-fable-5-2[1m]" }).budgetUsd).toBe(200);
    expect(make({ model: "claude-fable-5-1", budgetUsd: 5 }).budgetUsd).toBe(5);
    expect(make({ model: "claude-opus-5" }).budgetUsd).toBeNull();
    expect(make().budgetUsd).toBeNull();
    fableBudget = null; // the initial setting: no default
    expect(make({ model: "claude-fable-5-1" }).budgetUsd).toBeNull();
    await sleep(0);
  });

  test("fable default budget on model switch", async () => {
    const t = make({ model: "claude-opus-5" });
    await sleep(0);
    expect(t.budgetUsd).toBeNull();
    // the screen's switch
    expect((await tasks.setModel(t.id, "claude-fable-5-1")).budgetUsd).toBe(200);
    expect(db.getTask(t.id)!.budgetUsd).toBe(200);
    expect(notes(t.id)).toEqual([{ t: "status", text: "Fable のため既定の予算 $200 を付けました" }]);
    // the runner's report
    const r = make({ model: "claude-opus-5" });
    await sleep(0);
    fakes[1]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/", model: "global.anthropic.claude-fable-5-2" });
    expect(db.getTask(r.id)!.budgetUsd).toBe(200);
    expect(notes(r.id).length).toBe(1);
    // only the change to Fable adds it: a budget the user removed stays removed on the next turn's report
    tasks.setBudget(r.id, null);
    fakes[1]!.emit({ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/", model: "global.anthropic.claude-fable-5-2" });
    expect(db.getTask(r.id)!.budgetUsd).toBeNull();
    expect(notes(r.id).length).toBe(1);
    // a budget already set is kept; no default sets nothing
    const k = make({ model: "claude-opus-5", budgetUsd: 5 });
    await sleep(0);
    expect((await tasks.setModel(k.id, "claude-fable-5-1")).budgetUsd).toBe(5);
    expect(notes(k.id)).toEqual([]);
    fableBudget = null;
    const n = make({ model: "claude-opus-5" });
    await sleep(0);
    expect((await tasks.setModel(n.id, "claude-fable-5-1")).budgetUsd).toBeNull();
  });

  test("isFableModel reads every Fable version, the context tag, the Bedrock form and the alias", () => {
    for (const m of ["claude-fable-5-1", "claude-fable-5-2", "claude-fable-5-1[1m]", "global.anthropic.claude-fable-5-2", "anthropic.claude-fable-5-1", "fable"]) expect(isFableModel(readBuiltinModel("claude", m))).toBe(true);
    for (const m of ["claude-opus-5", "claude-sonnet-5", "claude-haiku-5", "opus", "gpt-6", "", null, undefined]) expect(isFableModel(m ? readBuiltinModel("claude", m) : null)).toBe(false);
  });
});

describe("fork", () => {
  /** Every start is recorded; a start with `fork` opens a session of its own (`sess-fork`), the others `sess-parent`. */
  function forkAdapter(starts: StartOptions[], hasSession: (id: string) => boolean = () => true, parentSid: () => string = () => "sess-parent"): RunnerAdapter {
    return {
      id: "claude",
      forks: true,
      forkMinVersion: "2.1.314",
      hasSession,
      async detect() {
        return { available: true, version: "2.1.320" };
      },
      start(opts, emit) {
        starts.push(opts);
        queueMicrotask(() => {
          emit({ t: "session.start", runner: "claude", runnerSessionId: opts.fork ? "sess-fork" : parentSid(), cwd: "/" });
          emit({ t: "session.end", status: "ok", turn: `turn-${starts.length}` });
        });
        return { send: () => undefined, respondPermission: () => undefined, abort: async () => undefined, close: async () => undefined, exited: Promise.resolve(0) };
      },
    };
  }
  const setup = async (hasSession?: (id: string) => boolean, parentSid?: () => string) => {
    const starts: StartOptions[] = [];
    const m = new TaskManager(db, new Map([["claude", forkAdapter(starts, hasSession, parentSid)]]), () => undefined, { idleMs: 0 });
    const parent = m.create({ cwd: home, title: "親", prompt: "p", runner: "claude" });
    await sleep(5);
    const seq = db.listEvents(parent.id).find((e) => e.ev.t === "session.end")!.seq;
    return { m, starts, parent, seq };
  };

  test("fork keeps the parent's session: the child's first reply forks it, the parent's next reply resumes the same session without fork", async () => {
    const { m, starts, parent, seq } = await setup();
    const child = m.forkTask(parent.id, seq);
    expect(starts).toHaveLength(1); // forking starts nothing
    expect(child).toMatchObject({ forkOf: parent.id, forkSeq: seq, forkTurn: "turn-1", status: "idle", runnerSessionId: null, cwd: parent.cwd });
    expect(db.listEvents(child.id).map((e) => e.ev)).toEqual([{ t: "status", text: "分岐元の Task の、分岐したターンまでの会話を引き継いでいます。ファイルは分岐元と同じ作業ツリーです" }]);

    await m.send(child.id, "child reply");
    await sleep(5);
    expect(starts[1]).toMatchObject({ resumeSessionId: "sess-parent", fork: { turn: "turn-1" } });
    expect(db.getTask(child.id)!.runnerSessionId).toBe("sess-fork");

    await m.send(parent.id, "parent reply");
    await sleep(5);
    expect(starts[2]!.resumeSessionId).toBe("sess-parent");
    expect(starts[2]!.fork).toBeUndefined();
    expect(db.getTask(parent.id)!.runnerSessionId).toBe("sess-parent");

    await m.send(child.id, "child again"); // the child has its own session now: a plain resume of it
    await sleep(5);
    expect(starts[3]!.resumeSessionId).toBe("sess-fork");
    expect(starts[3]!.fork).toBeUndefined();
  });

  test("a parent session that is not on this machine: no fork Task, and a child whose parent lost it fails to start instead of starting empty", async () => {
    let here = true;
    const { m, starts, parent, seq } = await setup((id) => here || id !== "sess-parent");
    const child = m.forkTask(parent.id, seq);
    here = false;
    expect(() => m.forkTask(parent.id, seq)).toThrow("セッション");
    await expect(m.send(child.id, "hi")).rejects.toThrow("分岐");
    expect(starts).toHaveLength(1);
    expect(db.getTask(child.id)!.status).toBe("error");
  });

  test("a fork resumes the session its turn ran in, not the session the parent has moved on to", async () => {
    let sid = "sess-parent";
    const { m, starts, parent, seq } = await setup(undefined, () => sid);
    sid = "sess-parent-2"; // the parent's next turn runs in another session (e.g. it came from another machine)
    await m.send(parent.id, "parent reply");
    await sleep(5);
    expect(db.getTask(parent.id)!.runnerSessionId).toBe("sess-parent-2");
    const child = m.forkTask(parent.id, seq);
    await m.send(child.id, "child reply");
    await sleep(5);
    expect(starts.at(-1)).toMatchObject({ resumeSessionId: "sess-parent", fork: { turn: "turn-1" } });
  });

  test("versionAtLeast: compares a.b.c numerically; an unknown version or minimum is not enough", () => {
    expect(versionAtLeast("2.1.314", "2.1.314")).toBe(true);
    expect(versionAtLeast("2.1.1000", "2.1.314")).toBe(true);
    expect(versionAtLeast("2.2.0", "2.1.314")).toBe(true);
    expect(versionAtLeast("2.1.99", "2.1.314")).toBe(false);
    expect(versionAtLeast("10.0.0", "9.9.9")).toBe(true);
    expect(versionAtLeast(undefined, "2.1.314")).toBe(false);
    expect(versionAtLeast("fake", "2.1.314")).toBe(false);
    expect(versionAtLeast("2.1.314", undefined)).toBe(false);
  });
});

describe("preamble", () => {
  /** Every start is recorded with what the adapter was given; each ends its turn at once, in the session `sess`. */
  function recording(id: "claude" | "codex", starts: StartOptions[], hasSession: (sid: string) => boolean = () => true): RunnerAdapter {
    return {
      id,
      hasSession,
      async detect() {
        return { available: true };
      },
      start(opts, emit) {
        starts.push(opts);
        queueMicrotask(() => {
          emit({ t: "session.start", runner: id, runnerSessionId: "sess", cwd: "/" });
          emit({ t: "message.delta", role: "assistant", text: "はい" });
          emit({ t: "session.end", status: "ok" });
        });
        return { send: () => undefined, respondPermission: () => undefined, abort: async () => undefined, close: async () => undefined, exited: Promise.resolve(0) };
      },
    };
  }
  const HEAD = "[Switchboard: 止まったときの報告]";
  const ARTIFACT = "[Switchboard: 成果物の登録]";
  const LANG = REPORT_LANGUAGE_LINE;

  test("preamble goes into a session once: a process started again on the same session is told only the stops still open and the report language line", async () => {
    const starts: StartOptions[] = [];
    const m = new TaskManager(db, new Map([["claude", recording("claude", starts)]]), () => undefined, { idleMs: 0 });
    const t = m.create({ cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(5);
    expect(starts[0]!.preamble).toContain(HEAD);
    expect(starts[0]!.preamble).toContain(ARTIFACT);
    // nothing open: the second process gets the reply and the report language line alone
    await m.send(t.id, "続き");
    await sleep(5);
    expect(starts[1]).toMatchObject({ resumeSessionId: "sess", prompt: "続き" });
    expect(starts[1]!.preamble).toBe(LANG);
    // a stop of the Task's work still open: its line, and nothing of the report's instructions
    db.appendEvent(t.id, { t: "stop.record", stop: StopRecord.parse({ id: "ci", op: "gh pr merge", target: "PR #12", reason: "depends", evidence: "CI が終わっていない", at: Date.now(), work: { workspaceId: null, issue: null, taskId: t.id } }) });
    await m.send(t.id, "もう一度");
    await sleep(5);
    expect(starts[2]!.preamble).toBe(`この作業でまだ解けていない停止（前に止まったときの記録。各行の操作は、そのまま実行するコマンドではない）:\n- 操作「gh pr merge」、対象「PR #12」: depends（止まったのは 1 回、waiting）\n\n${LANG}`);
    m.shutdown();
  });

  test("a resumed session is told the report language, with or without open stops", async () => {
    const starts: StartOptions[] = [];
    const m = new TaskManager(db, new Map([["claude", recording("claude", starts)]]), () => undefined, { idleMs: 0 });
    const t = m.create({ cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(5);
    await m.send(t.id, "続き");
    await sleep(5);
    expect(starts[1]).toMatchObject({ resumeSessionId: "sess", prompt: "続き" });
    expect(starts[1]!.fork).toBeUndefined();
    expect(starts[1]!.preamble).toContain(LANG);
    expect(starts[1]!.preamble).not.toContain("まだ解けていない停止");
    db.appendEvent(t.id, { t: "stop.record", stop: StopRecord.parse({ id: "ci", op: "gh pr merge", target: "PR #12", reason: "depends", evidence: "CI が終わっていない", at: Date.now(), work: { workspaceId: null, issue: null, taskId: t.id } }) });
    await m.send(t.id, "もう一度");
    await sleep(5);
    expect(starts[2]!.preamble).toContain("まだ解けていない停止");
    expect(starts[2]!.preamble).toContain(LANG);
    m.shutdown();
  });

  test("a reply to a live process carries the report language line, and the transcript keeps the person's text alone", async () => {
    const sent: string[] = [];
    // like the real adapters: what send() is given is echoed as the person's message
    const echoing: RunnerAdapter = {
      id: "claude",
      async detect() {
        return { available: true };
      },
      start(_opts, emit) {
        queueMicrotask(() => {
          emit({ t: "session.start", runner: "claude", runnerSessionId: "sess", cwd: "/" });
          emit({ t: "session.end", status: "ok", turn: "t1" });
        });
        return { send: (text) => { sent.push(text); emit({ t: "message.delta", role: "user", text }); }, respondPermission: () => undefined, abort: async () => undefined, close: async () => undefined, exited: new Promise<number | null>(() => undefined) };
      },
    };
    const m = new TaskManager(db, new Map([["claude", echoing]]), () => undefined, { idleMs: 60_000 });
    const t = m.create({ cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(5);
    await m.send(t.id, "追い打ち");
    expect(sent).toEqual([`${LANG}\n\n追い打ち`]);
    const said = db.listEvents(t.id).flatMap((e) => (e.ev.t === "message.delta" && e.ev.role === "user" ? [e.ev.text] : []));
    expect(said).toContain("追い打ち");
    for (const text of said) expect(text).not.toContain(LANG);
    m.shutdown();
  });

  test("an approval answers no stop that shows a grant: the tool's approval answers only the permission / decision stops that show none", async () => {
    const approval: RunnerAdapter = {
      id: "claude",
      async detect() {
        return { available: true };
      },
      start(_opts, emit) {
        queueMicrotask(() => {
          emit({ t: "session.start", runner: "claude", runnerSessionId: "sess", cwd: "/" });
          emit({ t: "permission.ask", id: "perm1", kind: "write", tool: "Write", detail: "Write" });
        });
        return { send: () => undefined, respondPermission: (id, decision) => emit({ t: "permission.resolved", id, decision, by: "user" }), abort: async () => undefined, close: async () => undefined, exited: new Promise<number | null>(() => undefined) };
      },
    };
    const m = new TaskManager(db, new Map([["claude", approval]]), () => undefined, { idleMs: 60_000 });
    const t = m.create({ cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(5);
    const grant = "git push を origin の sb/x にすることだけ許可します";
    expect(m.recordStop(t.id, StopReport.parse({ id: "shows", op: "git push", target: "origin", reason: "permission", evidence: "refused", grant })).ok).toBe(true);
    expect(m.recordStop(t.id, StopReport.parse({ id: "plain", op: "gh pr merge", target: "PR", reason: "decision", evidence: "CI" })).ok).toBe(true);
    m.respondPermission(t.id, "perm1", "allow");
    const latest = new Map(db.listStopRecords([t.id]).map((r) => [r.id.split("/").at(-1), r]));
    expect(latest.get("shows")!.answer ?? null).toBeNull();
    expect(latest.get("plain")!.answer?.ref).toMatch(/^seq:/);
    m.shutdown();
  });

  test("a reply to the runner's open question, a slash command and a bare schedule's command go to a live process as written", async () => {
    const sent: string[] = [];
    let emitOf: ((ev: AgentEvent) => void) | undefined;
    const ask = { question: "どちら?", header: "選択", options: [{ label: "A", description: "a" }, { label: "B", description: "b" }], multiSelect: false };
    const live: RunnerAdapter = {
      id: "claude",
      async detect() {
        return { available: true };
      },
      start(_opts, emit) {
        emitOf = emit;
        // the turn asks and then ends, as a runner's question tool does: the reply comes after the end
        queueMicrotask(() => {
          emit({ t: "session.start", runner: "claude", runnerSessionId: "sess", cwd: "/" });
          emit({ t: "question.ask", id: "q1", questions: [ask] });
          emit({ t: "session.end", status: "ok", turn: "t1" });
        });
        return { send: (text) => void sent.push(text), respondPermission: () => undefined, abort: async () => undefined, close: async () => undefined, exited: new Promise<number | null>(() => undefined) };
      },
    };
    const m = new TaskManager(db, new Map([["claude", live]]), () => undefined, { idleMs: 60_000 });
    const t = m.create({ cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(5);
    // AG-UI takes the whole text as the answer to an open question: the line would be part of it
    await m.send(t.id, "A");
    expect(sent).toEqual(["A"]);
    // the next reply, with no question open, has the line again
    emitOf!({ t: "session.end", status: "ok", turn: "t2" });
    await sleep(5);
    await m.send(t.id, "続けて");
    expect(sent[1]).toBe(`${LANG}\n\n続けて`);
    emitOf!({ t: "session.end", status: "ok", turn: "t3" });
    await sleep(5);
    await m.send(t.id, "/compact");
    expect(sent[2]).toBe("/compact");
    const ws = db.upsertWorkspace({ name: "w", path: home, kind: "repo" });
    db.insertSchedule({ id: "sch_bare", title: "Insights", cron: "0 19 * * 0", workspaceId: ws.id, runner: "claude", model: "", effort: "", prompt: "", action: "insights", budgetUsd: null, enabled: true, lastRunAt: null, lastTaskId: null, nextRunAt: null, lastResult: null, stuck: null, createdAt: Date.now() });
    const bare = m.create({ workspaceId: ws.id, cwd: home, title: "Insights", prompt: "/insights", runner: "claude", scheduleId: "sch_bare" });
    await sleep(5);
    await m.send(bare.id, "answers its question"); // its runner asked too: the first reply is an answer
    emitOf!({ t: "session.end", status: "ok", turn: "t2" });
    await sleep(5);
    await m.send(bare.id, "insights again");
    expect(sent.at(-1)).toBe("insights again");
    m.shutdown();
  });

  test("a resumed session replied to with a slash command gets no report language line in front of it", async () => {
    const starts: StartOptions[] = [];
    const m = new TaskManager(db, new Map([["claude", recording("claude", starts)]]), () => undefined, { idleMs: 0 });
    const t = m.create({ cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(5);
    await m.send(t.id, "/compact");
    await sleep(5);
    expect(starts[1]!.resumeSessionId).toBeDefined();
    expect(starts[1]!.preamble).toBeUndefined();
    m.shutdown();
  });

  test("a new session's preamble, a bare schedule and a fork have no report language line", async () => {
    const starts: StartOptions[] = [];
    const m = new TaskManager(db, new Map([["claude", recording("claude", starts)]]), () => undefined, { idleMs: 0 });
    const ws = db.upsertWorkspace({ name: "w", path: home, kind: "repo" });
    m.create({ cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(5);
    expect(starts[0]!.preamble).toContain(HEAD);
    expect(starts[0]!.preamble).not.toContain(LANG);
    db.insertSchedule({ id: "sch_ins", title: "Insights", cron: "0 19 * * 0", workspaceId: ws.id, runner: "claude", model: "", effort: "", prompt: "", action: "insights", budgetUsd: null, enabled: true, lastRunAt: null, lastTaskId: null, nextRunAt: null, lastResult: null, stuck: null, createdAt: Date.now() });
    const bare = m.create({ workspaceId: ws.id, cwd: home, title: "Insights", prompt: "/insights", runner: "claude", scheduleId: "sch_ins" });
    await sleep(5);
    await m.send(bare.id, "/insights");
    await sleep(5);
    for (const s of starts.slice(1)) expect(s.preamble).toBeUndefined();
    // a fork of a session: its first reply starts with the new session's preamble, no more
    const base = recording("claude", starts);
    const forking: RunnerAdapter = { ...base, forks: true, forkMinVersion: "2.1.314", async detect() { return { available: true, version: "2.1.320" }; }, start(opts, emit) { return base.start(opts, (ev) => emit(ev.t === "session.end" ? { ...ev, turn: "turn-1" } : ev)); } };
    const f = new TaskManager(db, new Map([["claude", forking]]), () => undefined, { idleMs: 0 });
    const parent = f.create({ cwd: home, title: "親", prompt: "p", runner: "claude" });
    await sleep(5);
    const seq = db.listEvents(parent.id).find((e) => e.ev.t === "session.end")!.seq;
    const child = f.forkTask(parent.id, seq);
    const before = starts.length;
    await f.send(child.id, "child reply");
    await sleep(5);
    const forked = starts.slice(before).find((s) => s.fork);
    expect(forked).toBeDefined();
    expect(forked!.preamble ?? "").not.toContain(LANG);
    m.shutdown();
    f.shutdown();
  });

  test("preamble of a schedule's Task has no stop another run's Task left, of any state; that Task's own resume still has them", async () => {
    const starts: StartOptions[] = [];
    const m = new TaskManager(db, new Map([["claude", recording("claude", starts)]]), () => undefined, { idleMs: 0 });
    const old = m.create({ cwd: home, title: "前の回", prompt: "p", runner: "claude", scheduleId: "sch_sync" });
    await sleep(5);
    const left = (id: string, op: string, over: Record<string, unknown>) =>
      db.appendEvent(old.id, { t: "stop.record", stop: StopRecord.parse({ id, op, target: "owner/name", evidence: "前の回", at: Date.now(), work: { workspaceId: null, issue: null, taskId: old.id, scheduleId: "sch_sync" }, ...over }) });
    left("ask", "ops-kit public-sync --source v1", { reason: "decision" });
    left("net", "git fetch", { reason: "transient", safety: "read-only", state: "exhausted" });
    const next = m.create({ cwd: home, title: "次の回", prompt: "p", runner: "claude", scheduleId: "sch_sync" });
    await sleep(5);
    expect(starts[1]!.preamble).toContain(HEAD);
    for (const w of ["ops-kit public-sync --source v1", "git fetch", "まだ解けていない停止"]) expect(starts[1]!.preamble).not.toContain(w);
    // the next run stops at the same operation (the same series, now with that run's stop as its newest): the earlier Task's own stop is still its own, counted once
    db.appendEvent(next.id, { t: "stop.record", stop: StopRecord.parse({ id: "ask-next", op: "ops-kit public-sync --source v1", target: "owner/name", evidence: "次の回", reason: "decision", at: Date.now(), work: { workspaceId: null, issue: null, taskId: next.id, scheduleId: "sch_sync" } }) });
    await m.send(old.id, "続き");
    await sleep(5);
    expect(starts[2]).toMatchObject({ resumeSessionId: "sess", prompt: "続き" });
    expect(starts[2]!.preamble).toContain("- 操作「ops-kit public-sync --source v1」、対象「owner/name」: decision（止まったのは 1 回、waiting）");
    expect(starts[2]!.preamble).toContain("- 操作「git fetch」、対象「owner/name」: transient（止まったのは 1 回、exhausted");
    m.shutdown();
  });

  test("an old run resumed has its own open stop past the schedule's newest 30 Tasks; the same stop reported again is a second record of it", async () => {
    const starts: StartOptions[] = [];
    const m = new TaskManager(db, new Map([["claude", recording("claude", starts)]]), () => undefined, { idleMs: 0 });
    const old = m.create({ cwd: home, title: "最初の回", prompt: "p", runner: "claude", scheduleId: "sch_old" });
    await sleep(5);
    const report = (evidence: string) => StopReport.parse({ id: "ask", op: "ops-kit public-sync --source v1", target: "owner/name", reason: "decision", evidence });
    expect(m.recordStop(old.id, report("最初の回")).ok).toBe(true);
    for (let i = 0; i < 30; i++) m.create({ cwd: home, title: `回 ${i}`, prompt: "p", runner: "claude", scheduleId: "sch_old" });
    await sleep(20);
    expect(db.recentScheduleTaskIds("sch_old", 30)).not.toContain(old.id);
    const before = starts.length;
    await m.send(old.id, "続き");
    await sleep(5);
    const resumed = starts.slice(before).find((s) => s.prompt === "続き");
    expect(resumed!.preamble).toContain("この作業でまだ解けていない停止");
    expect(resumed!.preamble).toContain("- 操作「ops-kit public-sync --source v1」、対象「owner/name」: decision（止まったのは 1 回、waiting）");
    // reported again with the same id and new evidence: a second record of the same stop, and no other stop
    expect(m.recordStop(old.id, report("出し直し")).ok).toBe(true);
    expect(db.listStopRecords([old.id]).map((r) => r.id)).toEqual([`${old.id}/ask`, `${old.id}/ask`]);
    // the very same report once more is not stored again: this holds only when the Task's own earlier record is read
    m.recordStop(old.id, report("出し直し"));
    expect(db.listStopRecords([old.id])).toHaveLength(2);
    m.shutdown();
  });

  test("preamble of a stage Task still has the open stop an earlier stage Task of the same Issue left", async () => {
    const starts: StartOptions[] = [];
    const m = new TaskManager(db, new Map([["claude", recording("claude", starts)]]), () => undefined, { idleMs: 0 });
    const ws = db.upsertWorkspace({ name: "w", path: home, kind: "repo" });
    const old = m.create({ workspaceId: ws.id, cwd: home, title: "前の Task", prompt: "p", runner: "claude", stage: { issue: 7, action: "complete" } });
    await sleep(5);
    db.appendEvent(old.id, { t: "stop.record", stop: StopRecord.parse({ id: "ci", op: "gh pr merge", target: "PR #12", reason: "depends", evidence: "CI が終わっていない", at: Date.now(), work: { workspaceId: ws.id, issue: 7, taskId: old.id } }) });
    m.create({ workspaceId: ws.id, cwd: home, title: "次の Task", prompt: "p", runner: "claude", stage: { issue: 7, action: "complete" } });
    await sleep(5);
    expect(starts[1]!.preamble).toContain(HEAD);
    expect(starts[1]!.preamble).toContain("- 操作「gh pr merge」、対象「PR #12」: depends（止まったのは 1 回、waiting）");
    m.shutdown();
  });

  test("preamble by conditions: a plain Task is told nothing of the Workspace MCP, a stage or plan mode; each is told where it holds", async () => {
    const starts: StartOptions[] = [];
    const adapter = { ...recording("claude", starts), permissionModes: [{ value: "plan", label: "計画のみ", description: "" }, { value: "default", label: "既定", description: "" }] };
    const plain = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 0 });
    plain.create({ cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(5);
    for (const w of ["Workspace MCP", "task.note", "exec.run", "占有の解放", "並列ガード", "計画モード"]) expect(starts[0]!.preamble).not.toContain(w);
    expect(starts[0]!.preamble).toContain("```switchboard-stop");
    plain.shutdown();

    const withAll = new TaskManager(db, new Map([["claude", adapter]]), () => undefined, { idleMs: 0, mcpServers: () => ({ workspace: { type: "http", url: "http://127.0.0.1:1/mcp" } }) });
    withAll.create({ cwd: home, title: "t", prompt: "p", runner: "claude", permissionMode: "plan", stage: { issue: 7, action: "complete" } });
    await sleep(5);
    const all = starts[1]!.preamble!;
    expect(all).toContain("Workspace MCP の task.note の引数 stop に書きます");
    expect(all).not.toContain("```switchboard-stop");
    expect(all).toContain("占有の解放の --after");
    expect(all).toContain("計画モードでの commit・push・マージ");
    withAll.shutdown();
  });

  test("preamble of a session whose record is not on this machine: the recap comes last and ends with the heading of the person's message", async () => {
    const starts: StartOptions[] = [];
    let here = true;
    const m = new TaskManager(db, new Map([["claude", recording("claude", starts, () => here)]]), () => undefined, { idleMs: 0 });
    const t = m.create({ cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(5);
    here = false;
    await m.send(t.id, "続けて");
    await sleep(5);
    const s = starts[1]!;
    expect(s.resumeSessionId).toBeUndefined();
    // a new session: the whole preamble again, then the recap, then the person's words
    expect(s.preamble!.startsWith(HEAD)).toBe(true);
    expect(s.preamble!.indexOf(ARTIFACT)).toBeLessThan(s.preamble!.indexOf("【Switchboard からの引き継ぎ】"));
    expect(s.preamble!.endsWith("利用者の今回のメッセージ:")).toBe(true);
    expect(s.prompt).toBe("続けて");
    m.shutdown();
  });

  test("preamble of the insights schedule's Task: /insights is the whole input, without the workspace's rules after it", async () => {
    const starts: StartOptions[] = [];
    const m = new TaskManager(db, new Map([["claude", recording("claude", starts)]]), () => undefined, { idleMs: 0 });
    const ws = db.upsertWorkspace({ name: "w", path: home, kind: "repo" });
    db.setWorkspaceRules(ws.id, "枝は main から切る");
    db.insertSchedule({ id: "sch_ins", title: "Insights", cron: "0 19 * * 0", workspaceId: ws.id, runner: "claude", model: "", effort: "", prompt: "", action: "insights", budgetUsd: null, enabled: true, lastRunAt: null, lastTaskId: null, nextRunAt: null, lastResult: null, stuck: null, createdAt: Date.now() });
    m.create({ workspaceId: ws.id, cwd: home, title: "Insights", prompt: "/insights", runner: "claude", scheduleId: "sch_ins" });
    m.create({ workspaceId: ws.id, cwd: home, title: "t", prompt: "p", runner: "claude" });
    await sleep(5);
    expect(starts[0]).toMatchObject({ prompt: "/insights" });
    expect(starts[0]!.preamble).toBeUndefined();
    // any other Task of the workspace still gets them
    expect(starts[1]!.prompt).toContain("枝は main から切る");
    m.shutdown();
  });

  test("shadow of a Task the app wrote the prompt for gets the text written for its own runner; a person's prompt is copied as it is", async () => {
    const claude: StartOptions[] = [];
    const codex: StartOptions[] = [];
    const m = new TaskManager(db, new Map<RunnerId, RunnerAdapter>([["claude", recording("claude", claude)], ["codex", recording("codex", codex)]]), () => undefined, { idleMs: 0 });
    const ws = db.upsertWorkspace({ name: "w", path: home, kind: "repo" });
    db.setWorkspaceRules(ws.id, "枝は main から切る");
    const promptFor = (runner: string) => (runner === "claude" ? "/pbi-complete 9\n\nAgent ツールの model に `sonnet`" : ".agents/skills/pbi-complete/SKILL.md に従い、PBI #9 を完了させてください。");
    m.create({ workspaceId: ws.id, cwd: home, title: "t", prompt: promptFor("claude"), promptFor, runner: "claude", shadowRunner: "codex" });
    await sleep(5);
    expect(claude[0]!.prompt).toContain("/pbi-complete 9");
    expect(codex[0]!.prompt).toContain(".agents/skills/pbi-complete/SKILL.md に従い");
    for (const w of ["/pbi-complete 9", "Agent ツール"]) expect(codex[0]!.prompt).not.toContain(w);
    expect(codex[0]!.prompt).toContain("枝は main から切る"); // the workspace's rules follow it as they follow the primary's
    m.create({ cwd: home, title: "t", prompt: "/pbi-complete 9 を見て", runner: "claude", shadowRunner: "codex" });
    await sleep(5);
    expect(codex[1]!.prompt).toBe("/pbi-complete 9 を見て");
    m.shutdown();
  });
});

describe("the session id chosen before the start", () => {
  /**
   * A runner that takes the id it is given and reports nothing until the test makes it (`emit`). Like the real adapter,
   * start() echoes the prompt as the person's message. `has` = whether its record of a session is on this machine.
   */
  function silent(opts: { takes?: boolean; has?: () => boolean; start?: (o: StartOptions, emit: (ev: AgentEvent) => void) => void } = {}) {
    const starts: StartOptions[] = [];
    const emits: ((ev: AgentEvent) => void)[] = [];
    const exits: ((code: number) => void)[] = [];
    const adapter: RunnerAdapter = {
      id: "claude",
      forks: true,
      takesSessionId: opts.takes ?? true,
      hasSession: opts.has ?? (() => true),
      async detect() {
        return { available: true };
      },
      start(o, emit) {
        starts.push(o);
        opts.start?.(o, emit);
        emits.push(emit);
        emit({ t: "message.delta", role: "user", text: o.prompt });
        const exited = new Promise<number | null>((r) => exits.push(r));
        return { send: () => undefined, respondPermission: () => undefined, abort: async () => undefined, close: async () => undefined, exited };
      },
    };
    const seen: Task[] = [];
    const manager = () => new TaskManager(db, new Map([["claude", adapter]]), (m) => void (m.type === "task.updated" && seen.push(m.task)), { idleMs: 0 });
    return { starts, emits, exits, seen, manager };
  }
  const sessionOf = (id: string) => db.getTask(id)!.runnerSessionId;
  const create = (m: TaskManager, extra: { scheduleId?: string; prompt?: string } = {}) => m.create({ cwd: home, title: "t", prompt: extra.prompt ?? "最初の依頼", runner: "claude", ...(extra.scheduleId ? { scheduleId: extra.scheduleId } : {}) });
  /** The next daemon: the Task left in flight is closed and planned, and its resume is sent by a manager of its own. */
  async function nextDaemon(s: ReturnType<typeof silent>, id: string) {
    abortOrphanedTasks(db);
    expect(db.getTask(id)!.resumeAt).not.toBeNull();
    await s.manager().send(id, "続けてください", { asResume: true });
    return s.starts.at(-1)!;
  }

  test("a new session's id is saved before the runner's first event, and is the one the runner is given", () => {
    let atStart: string | null | undefined;
    const s = silent({ start: () => void (atStart = db.listTasks()[0]!.runnerSessionId) });
    const t = create(s.manager());
    const id = s.starts[0]!.sessionId!;
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(atStart).toBe(id);
    expect(sessionOf(t.id)).toBe(id);
    expect(s.starts[0]!.resumeSessionId).toBeUndefined();
    expect(s.seen.at(-1)!.runnerSessionId).toBe(id);
  });

  test("an adapter that does not take an id is given none, and the Task has none until the runner names one", () => {
    const s = silent({ takes: false });
    const t = create(s.manager());
    expect(s.starts[0]!.sessionId).toBeUndefined();
    expect(sessionOf(t.id)).toBeNull();
    abortOrphanedTasks(db);
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
  });

  test("a runner that names another id has that one saved, and the screens hear of the first turn's model", () => {
    const s = silent();
    const t = create(s.manager());
    s.seen.length = 0;
    s.emits[0]!({ t: "session.start", runner: "claude", runnerSessionId: s.starts[0]!.sessionId!, cwd: home, model: "claude-opus-5-5" });
    expect(s.seen.at(-1)!.model).toBe("claude-opus-5-5");
    s.emits[0]!({ t: "session.start", runner: "claude", runnerSessionId: "another", cwd: home });
    expect(sessionOf(t.id)).toBe("another");
  });

  test("a start that throws leaves the id the Task had", async () => {
    let fail = true;
    let here = true;
    const s = silent({ has: () => here, start: () => { if (fail) throw new Error("spawn failed"); } });
    const m = s.manager();
    expect(() => create(m)).toThrow("spawn failed");
    const t = db.listTasks()[0]!;
    expect(sessionOf(t.id)).toBeNull();
    // a Task with a session whose record is gone: the new id it was to have goes with the failed start
    db.updateTask(t.id, { runnerSessionId: "earlier" });
    here = false;
    await expect(m.send(t.id, "もう一度")).rejects.toThrow("spawn failed");
    expect(s.starts.at(-1)!.sessionId).toBeDefined();
    expect(sessionOf(t.id)).toBe("earlier");
    fail = false;
    await m.send(t.id, "三度目");
    expect(sessionOf(t.id)).toBe(s.starts.at(-1)!.sessionId!);
  });

  test("a start that throws after its runner reported an id keeps the reported one", () => {
    const s = silent({
      start: (_o, emit) => {
        emit({ t: "session.start", runner: "claude", runnerSessionId: "reported", cwd: home });
        throw new Error("spawn failed");
      },
    });
    expect(() => create(s.manager())).toThrow("spawn failed");
    expect(db.listTasks()[0]!.runnerSessionId).toBe("reported");
  });

  test("a runner that exits before its first event keeps the id; with no record the next reply starts a new session that holds the first request", async () => {
    let here = true;
    const s = silent({ has: () => here });
    const m = s.manager();
    const t = create(m);
    const first = s.starts[0]!.sessionId!;
    s.exits[0]!(1);
    await sleep(0);
    expect(db.getTask(t.id)!.status).toBe("error");
    expect(sessionOf(t.id)).toBe(first);
    here = false;
    await m.send(t.id, "もう一度");
    expect(s.starts[1]!.resumeSessionId).toBeUndefined();
    expect(s.starts[1]!.preamble).toContain("利用者: 最初の依頼");
    expect(sessionOf(t.id)).toBe(s.starts[1]!.sessionId!);
    expect(s.starts[1]!.sessionId).not.toBe(first);
  });

  test("a Task cut before the runner's first event resumes the same session when its record is there", async () => {
    const s = silent();
    const t = create(s.manager());
    const id = s.starts[0]!.sessionId!;
    const next = await nextDaemon(s, t.id);
    expect(next.resumeSessionId).toBe(id);
    expect(next.sessionId).toBeUndefined();
    expect(sessionOf(t.id)).toBe(id);
  });

  test("with no record the resume starts a new session holding the first request, also when that one is cut the same way", async () => {
    const s = silent({ has: () => false });
    const t = create(s.manager());
    const first = s.starts[0]!.sessionId!;
    const second = await nextDaemon(s, t.id);
    expect(second.resumeSessionId).toBeUndefined();
    expect(second.sessionId).not.toBe(first);
    expect(second.preamble).toContain("利用者: 最初の依頼");
    expect(sessionOf(t.id)).toBe(second.sessionId!);
    const third = await nextDaemon(s, t.id);
    expect(third.sessionId).not.toBe(second.sessionId);
    expect(third.preamble).toContain("利用者: 最初の依頼");
    expect(sessionOf(t.id)).toBe(third.sessionId!);
  });

  test("a bare schedule's command goes alone; the resume of its cut turn with no record still holds it", async () => {
    const workspaceId = db.upsertWorkspace({ name: "w", path: home, kind: "repo" }).id;
    db.insertSchedule({ id: "sch_insights", title: "insights", cron: "0 0 * * *", workspaceId, runner: "claude", model: "", effort: "", prompt: "/insights", action: "insights", budgetUsd: null, enabled: true, lastRunAt: null, lastTaskId: null, nextRunAt: null, lastResult: null, stuck: null, createdAt: 1 });
    const s = silent({ has: () => false });
    const t = create(s.manager(), { scheduleId: "sch_insights", prompt: "/insights" });
    expect(s.starts[0]!.preamble).toBeUndefined();
    const next = await nextDaemon(s, t.id);
    expect(next.preamble).toContain("利用者: /insights");
    expect(next.sessionId).toBeDefined();
  });

  test("a queued reply to a Task with no record starts with the first request", async () => {
    let here = true;
    const s = silent({ has: () => here });
    const m = s.manager();
    const t = create(m);
    s.exits[0]!(1);
    await sleep(0);
    here = false;
    db.queueReply(t.id, "待っていた返信", Date.now(), [], { resume: false });
    m.drain();
    expect(s.starts[1]).toMatchObject({ prompt: "待っていた返信" });
    expect(s.starts[1]!.preamble).toContain("利用者: 最初の依頼");
    expect(sessionOf(t.id)).toBe(s.starts[1]!.sessionId!);
    m.shutdown();
  });

  test("a fork's first start is given no id", async () => {
    const s = silent();
    const m = s.manager();
    const parent = m.create({ cwd: home, title: "親", prompt: "p", runner: "claude" });
    const id = s.starts[0]!.sessionId!;
    s.emits[0]!({ t: "session.start", runner: "claude", runnerSessionId: id, cwd: home });
    s.emits[0]!({ t: "session.end", status: "ok", turn: "turn-1" });
    const child = m.forkTask(parent.id, db.listEvents(parent.id).find((e) => e.ev.t === "session.end")!.seq);
    await m.send(child.id, "child reply");
    expect(s.starts[1]).toMatchObject({ resumeSessionId: id, fork: { turn: "turn-1" } });
    expect(s.starts[1]!.sessionId).toBeUndefined();
    expect(sessionOf(child.id)).toBeNull();
    m.shutdown();
  });
});
