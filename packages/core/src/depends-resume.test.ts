// test-reads: none
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings, SettingsPatch, StopRecord, type AgentEvent, type BacklogRecord, type Job, type RunnerAdapter, type RunnerSession } from "@switchboard/protocol";
import { Db, type BacklogSnapshotEntry } from "./db.ts";
import { appAnswered } from "./answers-harness.ts";
import { storedAnswers } from "./backlog-answers.ts";
import { answeredFromRecords, decisionIssueWaits, dependsResumePrompt, dependsWaits, JOB_END_RESUME_MARK, jobResumePrompt, meetJobConditions, resumeDepends, resumeUnwaitedJobs, resumeDueAfters, resumeJobsOnTurnEnd, selfResumedStageTask, STOP_WAITS_MS, stateFromRecords, waitsClosed, type WaitState } from "./depends-resume.ts";
import { AUTO_RESUME_HEAD } from "./evals.ts";
import { blockersOf } from "./asks.ts";
import { WAIT_WOKEN_ACTION } from "./waits.ts";
import { lastStopMark, reduceStops, REPORT_LANGUAGE_LINE, type StopReport } from "./stops.ts";
import { TaskManager } from "./tasks/manager.ts";
import { releasedOf } from "./server/backlog-read.ts";
import { resumeDueWaits } from "./server/lifecycle.ts";

// A Task that stopped on another session's work is resumed when that work closes: which stops wait on what.

let n = 0;
const stop = (over: Partial<StopRecord> = {}): StopRecord =>
  StopRecord.parse({
    id: `t1/s${++n}`,
    work: { workspaceId: "ws1", issue: null, taskId: "t1" },
    op: "parallel-guard overlap",
    target: "Task #52",
    reason: "depends",
    conditions: [{ key: "pr#12", value: "open", met: false }],
    state: "waiting",
    at: n * 1000,
    ...over,
  });

const KEY = { service: "github" as const, host: "github.com", repository: "acme/app" };
const PROJECT = { owner: "acme", number: 1 };
const rec = (r: Record<string, unknown>) => ({ ...KEY, base: null, local: null, fetchedAt: 1, fetchState: "fetched", ...r }) as BacklogRecord;
const pr = (number: number, state: "OPEN" | "MERGED" | "CLOSED", over: Record<string, unknown> = {}) =>
  rec({ objectKind: "pull-request", externalId: `PR_${number}`, remote: { number, state, isDraft: false, labels: [], closes: [], mergeCommit: null, updatedAt: "", files: [], closedAt: null, mergedAt: null }, ...over });
const issue = (number: number, state: "OPEN" | "CLOSED", labels = ["type:task"]) =>
  rec({ objectKind: "issue", externalId: `I_${number}`, remote: { number, title: "", url: "", state, stateReason: null, body: "", labels, milestone: null, parent: null, subIssues: [], createdAt: "", updatedAt: "", closedAt: null } });
const item = (number: number, status: string | null, project = PROJECT) =>
  rec({ objectKind: "project-item", externalId: `PVTI_${number}_${project.owner}_${project.number}`, remote: { issue: number, owner: project.owner, project: project.number, fields: { Status: status } } });

describe("depends-resume", () => {
  test("dependsWaits picks open depends stops with wait keys", () => {
    const pick = stop({ conditions: [{ key: "pr#12", value: "open", met: false }, { key: "issue#34", value: "open", met: false }, { key: "issue#35", value: "open", met: true }] });
    const records = [
      pick,
      stop({ reason: "decision" }), // not a wait on other work
      stop({ conditions: [] }), // waits on nothing it names
      stop({ conditions: [{ key: "pr#12", value: "open", met: false }, { key: "resetsAt", value: "1", met: false }] }), // a time is not closed by GitHub
      stop({ conditions: [{ key: "pr#12", value: "merged", met: true }] }), // nothing left to wait for
      stop({ state: "resolved" }),
    ];
    expect(dependsWaits(records)).toEqual([{ stop: pick, numbers: [12, 34], jobs: [], promoted: [] }]);
    // a job of the daemon is a wait too, kept apart from GitHub's numbers
    const job = stop({ conditions: [{ key: "job#7", value: "done", met: false }, { key: "pr#12", value: "open", met: false }] });
    expect(dependsWaits([job])).toEqual([{ stop: job, numbers: [12], jobs: [7], promoted: [] }]);
    // the newest record of a stop decides: one resolved later is not open
    const later = { ...pick, state: "resolved" as const, at: pick.at + 1 };
    expect(dependsWaits([pick, later])).toEqual([]);
  });

  test("after: a date with a time zone is a wait, kept apart from the numbers; a value that is no such time is not one", () => {
    const due = "2026-11-20T09:00:00+09:00";
    const only = stop({ conditions: [{ key: "after", value: due, met: false }] });
    const both = stop({ conditions: [{ key: "pr#12", value: "open", met: false }, { key: "after", value: due, met: false }] });
    expect(dependsWaits([only, both])).toEqual([
      { stop: only, numbers: [], jobs: [], promoted: [], after: Date.parse(due) },
      { stop: both, numbers: [12], jobs: [], promoted: [], after: Date.parse(due) },
    ]);
    // no zone, or no time at all: nothing to wait for by the clock
    expect(dependsWaits([stop({ conditions: [{ key: "after", value: "2026-11-20T09:00:00", met: false }] }), stop({ conditions: [{ key: "after", value: "soon", met: false }] })])).toEqual([]);
    // a date already marked met is over
    expect(dependsWaits([stop({ conditions: [{ key: "after", value: due, met: true }] })])).toEqual([]);
  });

  test("after: waitsClosed is open before the date, closed at it and after", () => {
    const at = Date.parse("2026-11-20T00:00:00Z");
    const states = () => "closed" as const;
    expect(waitsClosed({ numbers: [], after: at }, states, undefined, at - 1)).toBe(false);
    expect(waitsClosed({ numbers: [], after: at }, states, undefined, at)).toBe(true);
    expect(waitsClosed({ numbers: [], after: at }, states, undefined, at + 1)).toBe(true);
    expect(waitsClosed({ numbers: [12], after: at }, () => "open", undefined, at + 1)).toBe(false);
  });

  test("dependsResumePrompt names the parallel guard only when a PR or an Issue was waited for", () => {
    expect(dependsResumePrompt([], ["2026-11-20T09:00:00+09:00"])).not.toContain("並列ガード");
    expect(dependsResumePrompt([], ["2026-11-20T09:00:00+09:00"])).toContain("を過ぎました。中断した箇所から作業を続けてください。");
    expect(dependsResumePrompt(["pr#12"])).toContain("片づきました。並列ガードの overlap をやり直してから、中断した箇所から作業を続けてください。");
    expect(dependsResumePrompt(["pr#12"], ["2026-11-20T09:00:00+09:00"])).toContain("並列ガードの overlap をやり直してから");
  });

  test("dependsResumePrompt after names the date that passed", () => {
    expect(dependsResumePrompt([], ["2026-11-20T09:00:00+09:00"])).toContain("期日 2026-11-20T09:00:00+09:00 を過ぎました");
    expect(dependsResumePrompt(["pr#12"], ["2026-11-20T09:00:00+09:00"])).toContain("待っていた pr#12 が片づきました。期日 2026-11-20T09:00:00+09:00 を過ぎました");
  });

  test("waitsClosed needs every wait closed", () => {
    const states = stateFromRecords([
      pr(12, "MERGED"), pr(13, "CLOSED"), pr(14, "OPEN"),
      issue(30, "CLOSED"), issue(31, "OPEN"), issue(32, "OPEN"), issue(33, "OPEN"), issue(36, "OPEN", ["type:pbi"]),
      item(31, "Backlog"), item(32, "In progress"), item(33, "In progress", { owner: "other", number: 1 }),
      pr(15, "MERGED", { fetchState: "unavailable" }),
    ], PROJECT);
    expect([12, 13, 14, 30, 31, 32, 33, 36, 15, 99].map(states)).toEqual([
      "closed", "closed", "open", // a PR merged or closed is closed
      "closed", "closed", "open", // a Task closed, or not In progress any more, is closed
      "unknown", // a Status of another Project does not count
      "open", // an open Issue that is not a Task
      "unknown", "unknown", // not read as it is, not stored
    ]);
    expect(waitsClosed({ numbers: [12, 13, 30, 31] }, states)).toBe(true);
    expect(waitsClosed({ numbers: [12, 14] }, states)).toBe(false);
    expect(waitsClosed({ numbers: [12, 32] }, states)).toBe(false);
    expect(waitsClosed({ numbers: [12, 99] }, states)).toBe(false);
  });

  test("an edit made here and not sent yet counts over what GitHub last answered", () => {
    const local = (r: BacklogRecord, value: unknown) => ({ ...r, local: value }) as BacklogRecord;
    const backlog = item(31, "Backlog");
    const reopened = issue(30, "CLOSED");
    const states = stateFromRecords([
      issue(31, "OPEN"), local(backlog, { ...backlog.remote!, fields: { Status: "In progress" } }), // set In progress here
      local(reopened, { ...reopened.remote!, state: "OPEN" }), item(30, "In progress"), // reopened here
    ], PROJECT);
    expect([31, 30].map(states)).toEqual(["open", "open"]);
  });
});

/** A runner whose every turn ends ok in session `sess-1`; records the turns it was sent (ratelimit.test.ts's fake, cut down). `ctl.failSend` refuses the next send. */
function fakeAdapter(sends: string[], ctl: { failSend?: boolean; summary?: string } = {}): RunnerAdapter {
  const turn = (): AgentEvent[] => [{ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" }, { t: "message.delta", role: "assistant", text: "done" }, { t: "session.end", status: "ok", summary: ctl.summary ?? "done" }];
  return {
    id: "claude",
    async detect() {
      return { available: true };
    },
    start(_opts, emit) {
      let resolveExit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (resolveExit = r));
      const play = () => queueMicrotask(() => turn().forEach(emit));
      play();
      const session: RunnerSession = {
        send: (text) => {
          if (ctl.failSend) {
            ctl.failSend = false;
            throw new Error("runner process has exited; resume the task instead");
          }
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
  };
}

describe("resumeDepends", () => {
  let home: string;
  let db: Db;
  let tasks: TaskManager;
  let sends: string[];
  const ctl: { failSend?: boolean } = {};
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const SOURCE = { ...KEY, project: PROJECT, private: true };
  const WAIT = { id: "overlap", op: "parallel-guard overlap", target: "Task #52", reason: "depends" as const, evidence: "PR #12 と同じファイル", safety: "read-only" as const, conditions: [{ key: "pr#12", value: "open", met: false }, { key: "issue#34", value: "open", met: false }], actions: [], state: "waiting" as const };
  const store = (records: BacklogRecord[]) => db.putBacklogSnapshot(KEY, { records: records.map((r) => ({ objectKind: r.objectKind, externalId: r.externalId, remote: r.remote, fetchState: r.fetchState }) as BacklogSnapshotEntry), cursor: null, syncedAt: Date.now() });
  const stopOf = (id: string, stop = "overlap") => db.listStopRecords([id]).filter((r) => r.id === `${id}/${stop}`).at(-1)!;
  const start = async (over: { stage?: { issue: number; action: "complete" } } = {}) => {
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app", ...over });
    await settle();
    expect(db.getTask(t.id)!.status).toBe("done");
    expect(tasks.recordStop(t.id, WAIT).ok).toBe(true);
    return t;
  };
  const resume = () => resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now() });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sb-depends-"));
    db = new Db(join(home, "db.sqlite"));
    db.upsertWorkspace({ id: "ws_app", name: "app", path: home, kind: "repo" });
    db.setWorkspaceBacklogSource("ws_app", SOURCE);
    sends = [];
    ctl.failSend = false;
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter(sends, ctl)]]), () => undefined, { idleMs: -1 });
  });
  afterEach(async () => {
    await tasks.shutdown();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("a Task taken in from another machine is never given a turn, a stop, an answer or a stop order here — by the automatic resume or by any caller", async () => {
    const t = await start();
    db.sqlite.query("UPDATE tasks SET machine = 'pc1' WHERE id = ?").run(t.id);
    store([pr(12, "MERGED"), issue(34, "CLOSED"), item(34, "Done")]);
    const events = () => (db.sqlite.query("SELECT count(*) AS n FROM events WHERE task_id = ?").get(t.id) as { n: number }).n;
    const before = events();
    const sent = sends.length;
    // the automatic resume: its waits all closed, and still nothing is sent or recorded
    expect(await resume()).toEqual([]);
    expect(await resumeDueAfters({ db, tasks, now: Date.now() })).toEqual([]);
    expect(stopOf(t.id).state).toBe("waiting");
    // and the one check every way of acting on a Task passes
    const line = "この Task は pc1 で動きました。返信は pc1 の Switchboard から行います。";
    await expect(tasks.send(t.id, "続けて")).rejects.toThrow(line);
    await expect(tasks.send(t.id, "続けて", { daemon: true })).rejects.toThrow(line);
    await expect(tasks.send(t.id, "続けて", { asResume: true })).rejects.toThrow(line);
    await expect(tasks.abort(t.id)).rejects.toThrow(line);
    await expect(tasks.setModel(t.id, null)).rejects.toThrow(line);
    await expect(tasks.setPermissionMode(t.id, "default")).rejects.toThrow(line);
    await expect(tasks.startDeferred(t.id)).rejects.toThrow();
    expect(() => tasks.respondPermission(t.id, "p1", "allow")).toThrow(line);
    expect(() => tasks.recordStop(t.id, WAIT)).toThrow(line);
    expect(() => tasks.setResumeAt(t.id, Date.now() + 1000)).toThrow(line);
    expect(() => tasks.forkTask(t.id, 1)).toThrow(line);
    expect(() => meetJobConditions({ db, tasks, taskId: t.id, jobId: 1 })).not.toThrow();
    tasks.record(t.id, { t: "status", text: "written here" }); // its events are numbered on its own machine
    await settle();
    expect(events()).toBe(before);
    expect(sends.length).toBe(sent);
    expect(db.getTask(t.id)).toMatchObject({ status: "done", resumeAt: null, machine: "pc1" });
    // the lists the daemon acts on by itself leave it out
    expect([db.listTasksUpdatedSince(0), db.listTasksOnStops(0), db.listTasksWithWaits()].flat().map((x) => x.id)).not.toContain(t.id);
  });

  test("a work machine gives no Task a turn of its own: the daemon's turn is refused, a person's reply goes", async () => {
    await tasks.shutdown();
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter(sends, ctl)]]), () => undefined, { idleMs: -1, workMachine: true });
    const t = await start();
    const sent = sends.length;
    await expect(tasks.send(t.id, "自動の続き", { daemon: true })).rejects.toThrow("作業場のマシンでは行いません");
    expect(sends.length).toBe(sent);
    await tasks.send(t.id, "人の返信");
    await settle();
    expect(sends.at(-1)).toContain("人の返信");
  });

  test("resumes the same task when its waits close: the follow-up turn in its session, the stop resolved under the same id", async () => {
    const t = await start();
    tasks.recordStop(t.id, { ...WAIT, id: "ask", op: "ask", target: "", reason: "decision", conditions: [] }); // another stop, still open
    store([pr(12, "MERGED"), issue(34, "OPEN"), item(34, "Backlog")]);
    expect(await resume()).toEqual([t.id]);
    await settle();
    // the daemon's turn is no answer of the person's to the task's other stops (send's `daemon`)
    expect(db.listStopRecords([t.id]).filter((r) => r.id === `${t.id}/ask`).at(-1)!).toMatchObject({ state: "waiting", answer: null });
    expect(sends).toEqual([dependsResumePrompt(["pr#12", "issue#34"])]);
    expect(sends[0]).toStartWith(AUTO_RESUME_HEAD);
    const s = stopOf(t.id);
    expect(s).toMatchObject({ state: "resolved", reason: "depends", conditions: [{ key: "pr#12", met: true }, { key: "issue#34", met: true }] });
    expect(s.actions.at(-1)).toMatchObject({ what: "待ちが片づいた: pr#12, issue#34", ok: true });
    expect(s.answer).toBeNull(); // the daemon's turn is no answer of the person's
  });

  test("an issue answered meets the condition of a decision stop", async () => {
    const ASK = { ...WAIT, id: "ask", op: "ask", target: "", reason: "decision" as const, conditions: [{ key: "issue#34", value: "## 回答", met: false }] };
    const comment = (id: string, body: string, ms: number) => rec({ objectKind: "comment", externalId: id, remote: { issue: 34, body, createdAt: new Date(ms).toISOString() } });
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app" });
    await settle();
    expect(tasks.recordStop(t.id, ASK).ok).toBe(true);
    const asked = stopOf(t.id, "ask").at;
    const open = () => stopOf(t.id, "ask");
    // no answer, or one written before the stop: still not met
    store([issue(34, "OPEN", [])]);
    expect(await resume()).toEqual([]);
    store([issue(34, "OPEN", []), comment("C_1", "## 回答\n\nA", asked - 60_000), comment("C_2", "進めます", asked + 60_000)]);
    appAnswered(db, KEY);
    expect(await resume()).toEqual([]);
    expect(open().conditions[0]!.met).toBe(false);
    // an answer after the stop: met, still waiting, nothing sent
    store([issue(34, "OPEN", []), comment("C_3", "## 回答\n\nB", asked + 60_000)]);
    // written on the service only: the stop still waits
    expect(await resume()).toEqual([]);
    expect(open().conditions[0]!.met).toBe(false);
    appAnswered(db, KEY);
    expect(await resume()).toEqual([]);
    expect(open()).toMatchObject({ state: "waiting", reason: "decision", conditions: [{ key: "issue#34", met: true }] });
    expect(open().actions.at(-1)).toMatchObject({ what: "回答か Issue の終わりを見た: issue#34", ok: true });
    await settle();
    expect(sends).toEqual([]);
    // the Task reports the same stop again, not met: the next import meets it again, with the first report's time
    expect(tasks.recordStop(t.id, ASK).ok).toBe(true);
    expect(open().conditions[0]!.met).toBe(false);
    expect(decisionIssueWaits(db.listStopRecords([t.id]))[0]!.since).toBe(asked);
    expect(await resume()).toEqual([]);
    expect(open().conditions[0]!.met).toBe(true);
    // read as answered: the person is not asked again (not decide), and the Task's mark carries the answer
    expect(reduceStops(db.listStopRecords([t.id]))[0]).toMatchObject({ next: "wait", answered: true });
    expect(lastStopMark(db.listStopRecords([t.id]))!.answered).toBe(true);
    // the runner writing met itself is not an answer the daemon saw: still the person's to decide
    const self = { ...open(), conditions: [{ key: "issue#34", value: "## 回答", met: true }], actions: [] };
    expect(reduceStops([self])[0]).toMatchObject({ next: "decide", answered: false });
    // the same id asked again after it resolved: counted from the new question, not the first one
    const own = open();
    const asks = [{ ...own, at: 1, conditions: ASK.conditions }, { ...own, at: 2, state: "resolved" as const }, { ...own, at: 3, conditions: ASK.conditions }];
    expect(decisionIssueWaits(asks)[0]!.since).toBe(3);
    // closing the Issue is enough
    expect(tasks.recordStop(t.id, ASK).ok).toBe(true);
    store([issue(34, "CLOSED", [])]);
    expect(await resume()).toEqual([]);
    expect(open()).toMatchObject({ state: "waiting", conditions: [{ key: "issue#34", met: true }] });
    expect(sends).toEqual([]);
    // an Issue not read gives no answer
    const unread = [{ ...issue(34, "CLOSED", []), fetchState: "unavailable" } as BacklogRecord];
    expect(answeredFromRecords(unread, new Map())(34, 0)).toBe(false);
    // and an answer the app wrote to it is not read while the Issue is not: read again, it is there
    db.applyBacklogEdit(KEY, { records: [], operations: [{ issue: "I_34", targetKind: "comment", target: "c_unread", kind: "comment", payload: { body: "## 回答\n\nA" } }] });
    expect(storedAnswers(db, KEY, [issue(34, "OPEN", [])]).has(34)).toBe(true);
    expect(storedAnswers(db, KEY, unread).size).toBe(0);
  });

  test("an answer sent after the stop does not meet a decision stop asked while it was being sent; one written after the stop does", async () => {
    const ASK = { ...WAIT, id: "ask", op: "ask", target: "", reason: "decision" as const, conditions: [{ key: "issue#34", value: "## 回答", met: false }] };
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app" });
    await settle();
    expect(tasks.recordStop(t.id, ASK).ok).toBe(true);
    const asked = stopOf(t.id, "ask").at;
    const open = () => stopOf(t.id, "ask");
    store([issue(34, "OPEN", [])]);
    // an answer the app wrote at `written` (its operation's time), sent to the service 60 seconds later
    const write = (body: string, written: number, local: string) => {
      // the comment's record and its operation, as an answer the app writes keeps them until it is sent
      const local34 = { issue: 34, body, createdAt: new Date(written).toISOString() };
      return db.applyBacklogEdit(KEY, { records: [{ objectKind: "comment", externalId: local, local: local34 }], operations: [{ issue: "I_34", targetKind: "comment", target: local, kind: "comment", payload: { body } }] }, written)[0]!;
    };
    const send = (op: string, body: string, service: string, written: number) => {
      const sentAt = new Date(written + 60_000).toISOString();
      db.setBacklogOperationResult(op, { status: "done", remoteId: service, record: { externalId: service, remote: { issue: 34, body, createdAt: sentAt } } });
      return () => store([issue(34, "OPEN", []), rec({ objectKind: "comment", externalId: service, remote: { issue: 34, body, createdAt: sentAt } })]);
    };
    // written 30 seconds before the stop, sent 30 seconds after it: GitHub's time is after the stop, the app's is not
    const first = write("## 回答\n\nA", asked - 30_000, "C_local_1");
    const importFirst = send(first, "## 回答\n\nA", "C_1", asked - 30_000);
    // between the send result and the next import: only the send result's time is stored
    expect(await resume()).toEqual([]);
    expect(open().conditions[0]!.met).toBe(false);
    importFirst();
    expect(await resume()).toEqual([]);
    expect(open().conditions[0]!.met).toBe(false);
    // written 60 seconds after the stop: met once it is sent
    const second = write("## 回答\n\nB", asked + 60_000, "C_local_2");
    send(second, "## 回答\n\nB", "C_2", asked + 60_000)();
    expect(await resume()).toEqual([]);
    expect(open().conditions[0]!.met).toBe(true);
    await settle();
    expect(sends).toEqual([]);
  });

  describe("promoted", () => {
    const SHA = "a1b2c3d4e5f6";
    const startPromoted = async () => {
      const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app" });
      await settle();
      expect(tasks.recordStop(t.id, { ...WAIT, conditions: [{ key: `promoted#${SHA}`, value: "open", met: false }] }).ok).toBe(true);
      return t;
    };

    test("promoted: dependsWaits names the sha; waitsClosed needs every sha closed and reads none as unknown", () => {
      const s = stop({ conditions: [{ key: `promoted#${SHA}`, value: "open", met: false }, { key: "promoted#0123456", value: "open", met: true }] });
      expect(dependsWaits([s])).toEqual([{ stop: s, numbers: [], jobs: [], promoted: [SHA] }]);
      const w = { numbers: [], promoted: [SHA, "0123456"] };
      const only = (closed: string) => (sha: string): WaitState => (sha === closed ? "closed" : "open");
      expect(waitsClosed(w, () => "closed", () => "closed", 0, only(SHA))).toBe(false);
      expect(waitsClosed({ numbers: [], promoted: [SHA] }, () => "closed", () => "closed", 0, only(SHA))).toBe(true);
      expect(waitsClosed({ numbers: [], promoted: [SHA] }, () => "closed")).toBe(false); // no judge given
    });

    test("promoted: closed sends one turn and resolves the stop; open and unknown send nothing; each sha is asked once", async () => {
      const t = await startPromoted();
      const asked: string[] = [];
      const judge = (state: WaitState) => async (sha: string) => (asked.push(sha), state);
      for (const state of ["open", "unknown"] as const) {
        expect(await resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), promotedOf: judge(state) })).toEqual([]);
        expect(stopOf(t.id).state).toBe("waiting");
      }
      expect(await resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now() })).toEqual([]); // no judge: unknown
      expect(await resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), promotedOf: judge("closed") })).toEqual([t.id]);
      await settle();
      expect(sends).toEqual([dependsResumePrompt([`promoted#${SHA}`])]);
      expect(stopOf(t.id)).toMatchObject({ state: "resolved", conditions: [{ key: `promoted#${SHA}`, met: true }] });
      expect(asked).toEqual([SHA, SHA, SHA]);
      expect(await resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), promotedOf: judge("closed") })).toEqual([]);
    });

    /** A judge whose answers are held until `release` (as a git read is). */
    const held = () => {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      return { release, judge: async (): Promise<WaitState> => (await gate, "closed") };
    };

    test("promoted: two passes that overlap send one turn", async () => {
      await startPromoted();
      const a = held();
      const b = held();
      const first = resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), promotedOf: a.judge });
      const second = resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), promotedOf: b.judge });
      a.release();
      await first;
      await settle(); // the first follow-up turn ends
      b.release();
      await second;
      await settle();
      expect(sends).toHaveLength(1);
    });

    test("promoted: a stop the person resolved while the judge was answering sends no turn", async () => {
      const t = await startPromoted();
      const j = held();
      const run = resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), promotedOf: j.judge });
      tasks.recordStop(t.id, { ...WAIT, conditions: [{ key: `promoted#${SHA}`, value: "open", met: false }], state: "resolved", actions: [{ attempt: 1, at: Date.now(), what: "利用者が止めた", ok: true }] });
      j.release();
      await run;
      await settle();
      expect(sends).toEqual([]);
    });

    test("promoted: two Tasks waiting on one sha ask it once in the pass", async () => {
      await startPromoted();
      await startPromoted();
      const asked: string[] = [];
      await resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), promotedOf: async (sha) => (asked.push(sha), "open") });
      expect(asked).toEqual([SHA]);
    });

    test("promoted: a stage Task gets its turn, without the overlap step", async () => {
      const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app", stage: { issue: 50, action: "complete" } });
      await settle();
      expect(tasks.recordStop(t.id, { ...WAIT, conditions: [{ key: `promoted#${SHA}`, value: "open", met: false }] }).ok).toBe(true);
      expect(await resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), promotedOf: async () => "closed" })).toEqual([t.id]);
      await settle();
      expect(stopOf(t.id).state).toBe("resolved");
      expect(sends).toEqual([dependsResumePrompt([`promoted#${SHA}`])]);
      expect(sends[0]).not.toContain("overlap");
      expect(dependsResumePrompt([`promoted#${SHA}`, "pr#12"])).toContain("overlap");
    });

    const stageTask = async () => {
      const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app", stage: { issue: 50, action: "complete" } });
      await settle();
      return t;
    };
    const PROMO = { ...WAIT, id: "promo", conditions: [{ key: `promoted#${SHA}`, value: "open", met: false }] };
    const closedJudge = { promotedOf: async (): Promise<WaitState> => "closed" };

    test("promoted: a stage Task a newer stage Task of its Issue took over gets no turn", async () => {
      const older = await stageTask();
      expect(tasks.recordStop(older.id, PROMO).ok).toBe(true);
      await Bun.sleep(5);
      const newer = await stageTask();
      expect(db.lastStageTask("ws_app", 50)!.id).toBe(newer.id);
      expect(await resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), ...closedJudge })).toEqual([]);
      await settle();
      expect(sends).toEqual([]);
    });

    test("promoted: a stage Task gets one turn whichever of its waits closes last", async () => {
      const t = await stageTask();
      expect(tasks.recordStop(t.id, { ...WAIT, conditions: [{ key: "pr#12", value: "open", met: false }] }).ok).toBe(true);
      expect(tasks.recordStop(t.id, PROMO).ok).toBe(true);
      store([pr(12, "OPEN")]);
      expect(await resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), ...closedJudge })).toEqual([]); // the promotion closed first
      expect(stopOf(t.id, "promo").state).toBe("waiting");
      store([pr(12, "MERGED")]);
      expect(await resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), ...closedJudge })).toEqual([t.id]);
      await settle();
      expect(sends).toHaveLength(1);
      expect([stopOf(t.id).state, stopOf(t.id, "promo").state]).toEqual(["resolved", "resolved"]);
    });

    test("promoted: a stage Task's closed PR stop is recorded at once while only its promotion stop is held", async () => {
      const t = await stageTask();
      const OTHER = "0123456789ab";
      expect(tasks.recordStop(t.id, { ...WAIT, conditions: [{ key: "pr#12", value: "open", met: false }] }).ok).toBe(true);
      expect(tasks.recordStop(t.id, PROMO).ok).toBe(true);
      expect(tasks.recordStop(t.id, { ...WAIT, id: "promo2", conditions: [{ key: `promoted#${OTHER}`, value: "open", met: false }] }).ok).toBe(true);
      store([pr(12, "MERGED")]);
      const judge = async (sha: string): Promise<WaitState> => (sha === SHA ? "closed" : "open");
      expect(await resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), promotedOf: judge })).toEqual([]);
      expect([stopOf(t.id).state, stopOf(t.id, "promo").state, stopOf(t.id, "promo2").state]).toEqual(["resolved", "waiting", "waiting"]);
      expect(await resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), ...closedJudge })).toEqual([t.id]);
      await settle();
      expect(sends).toHaveLength(1);
    });

    test("promoted: a judge that throws reads as unknown and the pass goes on", async () => {
      const t = await startPromoted();
      const other = await start();
      store([pr(12, "MERGED"), issue(34, "CLOSED")]);
      expect(await resumeDepends({ db, tasks, workspaceId: "ws_app", now: Date.now(), promotedOf: async () => { throw new Error("git"); } })).toEqual([other.id]);
      expect(stopOf(t.id).state).toBe("waiting");
    });

    // the judgement wired to a real repository: two commits, the running version is the newer one
    describe("promoted: the running version judged by git", () => {
      let repo: string;
      let old: string;
      let current: string;
      const gitIn = (args: string[]) => {
        const r = Bun.spawnSync(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
        return r.exitCode === 0 ? Promise.resolve(r.stdout.toString().trim()) : Promise.reject(Object.assign(new Error(r.stderr.toString()), { exitCode: r.exitCode }));
      };
      let gitCalls = 0;
      const git = (args: string[]) => {
        gitCalls++;
        return gitIn(args);
      };
      // one context for the whole test, as the daemon's: the answers kept for `current` are shared across looks
      let ctx: { db: Db; git: typeof git; releaseKnown: { current: string; of: Map<string, boolean> } | null; releaseStatus: () => Promise<never> };
      const sc = () => ctx;
      // the daemon's own look (lifecycle.ts), with the daemon's judge
      const patrol = () => resumeDueWaits({ db, tasks, releasedOf: (sha) => releasedOf(sc(), sha) });
      const waitOn = async (sha: string, workspaceId: string) => {
        const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId });
        await settle();
        expect(tasks.recordStop(t.id, { ...WAIT, conditions: [{ key: `promoted#${sha}`, value: "open", met: false }] }).ok).toBe(true);
        return t;
      };

      beforeEach(async () => {
        repo = mkdtempSync(join(tmpdir(), "sb-depends-git-"));
        await git(["init", "-q"]);
        await git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "one"]);
        old = await git(["rev-parse", "HEAD"]);
        await git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "two"]);
        current = await git(["rev-parse", "HEAD"]);
        db.upsertWorkspace({ id: "ws_meta", name: "meta", path: repo, kind: "meta" });
        ctx = { db, git, releaseKnown: null, releaseStatus: async () => ({ managed: true, current }) as never };
        gitCalls = 0;
      });
      afterEach(() => rmSync(repo, { recursive: true, force: true }));

      test("promoted: a sha the running version contains sends one turn and resolves the stop", async () => {
        const t = await waitOn(old, "ws_meta");
        expect(await patrol()).toEqual([t.id]);
        await settle();
        expect(sends).toEqual([dependsResumePrompt([`promoted#${old}`])]);
        expect(stopOf(t.id)).toMatchObject({ state: "resolved", conditions: [{ key: `promoted#${old}`, met: true }] });
        expect(await patrol()).toEqual([]); // once
      });

      test("promoted: a sha the running version does not contain sends nothing", async () => {
        await git(["checkout", "-q", "-b", "later"]);
        await git(["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "three"]);
        const ahead = await git(["rev-parse", "HEAD"]);
        const t = await waitOn(ahead, "ws_meta");
        expect(await patrol()).toEqual([]);
        await settle();
        expect(sends).toEqual([]);
        expect(stopOf(t.id).state).toBe("waiting");
        // the answer is kept for this `current`: the next look does not ask git again, a new `current` does
        const asked = gitCalls;
        expect(await patrol()).toEqual([]);
        expect(gitCalls).toBe(asked);
        current = ahead;
        expect(await patrol()).toEqual([t.id]);
        expect(gitCalls).toBe(asked + 1);
      });

      test("promoted: a sha this checkout does not have sends nothing", async () => {
        const t = await waitOn("0123456789abcdef0123456789abcdef01234567", "ws_meta");
        expect(await patrol()).toEqual([]);
        await settle();
        expect(sends).toEqual([]);
        expect(stopOf(t.id).state).toBe("waiting");
      });

      test("promoted: the Task of a workspace that is not the meta one is resumed the same", async () => {
        const t = await waitOn(old, "ws_app");
        expect(await patrol()).toEqual([t.id]);
        await settle();
        expect(sends).toEqual([dependsResumePrompt([`promoted#${old}`])]);
        expect(stopOf(t.id).state).toBe("resolved");
      });

      test("promoted: not under sb-rescue, or with no meta workspace, no sha is judged", async () => {
        await waitOn(old, "ws_app");
        expect(await releasedOf({ ...sc(), releaseStatus: async () => ({ managed: false }) }, old)).toBeNull();
        db.sqlite.query("DELETE FROM workspaces WHERE id = 'ws_meta'").run();
        expect(await releasedOf(sc(), old)).toBeNull();
        expect(await patrol()).toEqual([]);
      });
    });
  });

  describe("after", () => {
    // a few days ahead of the real clock: the Task's stops are looked at for a week after it changed
    const DUE = Math.floor((Date.now() + 3 * 24 * 3600_000) / 1000) * 1000;
    const DUE_TEXT = new Date(DUE).toISOString();
    const waitAfter = (conditions: { key: string; value: string; met: boolean }[]) => ({ ...WAIT, conditions });
    const startAfter = async (conditions: { key: string; value: string; met: boolean }[], workspaceId = "ws_app") => {
      const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId });
      await settle();
      expect(tasks.recordStop(t.id, waitAfter(conditions)).ok).toBe(true);
      return t;
    };
    const at = (now: number, workspaceId: string | null = "ws_app") => resumeDepends({ db, tasks, workspaceId, now });

    test("after: not sent before the date, sent at it and after, with the date in the turn", async () => {
      const t = await startAfter([{ key: "after", value: DUE_TEXT, met: false }]);
      expect(await at(DUE - 1)).toEqual([]);
      await settle();
      expect(sends).toEqual([]);
      expect(stopOf(t.id).state).toBe("waiting");
      expect(await at(DUE)).toEqual([t.id]); // exactly at the date is over
      await settle();
      expect(sends).toEqual([dependsResumePrompt([], [DUE_TEXT])]);
      expect(stopOf(t.id)).toMatchObject({ state: "resolved", conditions: [{ key: "after", met: true }] });
      expect(await at(DUE + 1000)).toEqual([]); // not sent twice
    });

    test("a Task of another machine is passed over and does not stop the others' resume", async () => {
      const foreign = await startAfter([{ key: "after", value: DUE_TEXT, met: false }]);
      const local = await startAfter([{ key: "after", value: DUE_TEXT, met: false }]);
      db.sqlite.query("UPDATE tasks SET machine = 'pc1' WHERE id = ?").run(foreign.id);
      const stops = () => db.listStopRecords([foreign.id]).length;
      const before = stops();
      expect(await resumeDueAfters({ db, tasks, now: DUE })).toEqual([local.id]);
      await settle();
      expect(sends).toEqual([dependsResumePrompt([], [DUE_TEXT])]);
      expect(stops()).toBe(before);
      expect(stopOf(foreign.id).state).toBe("waiting");
    });

    test("after: sent after the date too", async () => {
      const t = await startAfter([{ key: "after", value: DUE_TEXT, met: false }]);
      expect(await at(DUE + 3600_000)).toEqual([t.id]);
    });

    test("after with pr#N: waits for both", async () => {
      const t = await startAfter([{ key: "pr#12", value: "open", met: false }, { key: "after", value: DUE_TEXT, met: false }]);
      store([pr(12, "OPEN")]);
      expect(await at(DUE + 1)).toEqual([]); // the date is past, the PR is not
      store([pr(12, "MERGED")]);
      expect(await at(DUE - 1)).toEqual([]); // the PR is closed, the date is not past
      expect(await at(DUE)).toEqual([t.id]);
      await settle();
      expect(sends).toEqual([dependsResumePrompt(["pr#12"], [DUE_TEXT])]);
    });

    test("after: a Task of a workspace that is not backlog-synced is sent too", async () => {
      db.upsertWorkspace({ id: "ws_other", name: "other", path: home, kind: "repo" });
      const t = await startAfter([{ key: "after", value: DUE_TEXT, met: false }], "ws_other");
      expect(await at(DUE - 1, "ws_other")).toEqual([]);
      expect(await at(DUE, "ws_other")).toEqual([t.id]);
    });

    test("after: resumeDueAfters sends without an import, to a workspace that is not backlog-synced and to a Task without a workspace", async () => {
      db.upsertWorkspace({ id: "ws_other", name: "other", path: home, kind: "repo" });
      const other = await startAfter([{ key: "after", value: DUE_TEXT, met: false }], "ws_other");
      const none = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
      await settle();
      expect(tasks.recordStop(none.id, waitAfter([{ key: "after", value: DUE_TEXT, met: false }])).ok).toBe(true);
      expect(await resumeDueAfters({ db, tasks, now: DUE - 1 })).toEqual([]);
      expect((await resumeDueAfters({ db, tasks, now: DUE })).sort()).toEqual([other.id, none.id].sort());
      await settle();
      expect(sends).toEqual([dependsResumePrompt([], [DUE_TEXT]), dependsResumePrompt([], [DUE_TEXT])]);
      expect(await resumeDueAfters({ db, tasks, now: DUE + 1000 })).toEqual([]); // once
    });

    // the minutes a cut wait's other side may still need
    const SOON = Math.floor((Date.now() + 10 * 60_000) / 60_000) * 60_000;
    const SOON_TEXT = new Date(SOON).toISOString();
    const stageAfter = async (conditions: { key: string; value: string; met: boolean }[]) => {
      const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app", stage: { issue: 50, action: "complete" } });
      await settle();
      expect(tasks.recordStop(t.id, waitAfter(conditions)).ok).toBe(true);
      return t;
    };

    test("after: a date 10 minutes ahead is not closed at 9 minutes and is sent once at 10", async () => {
      const t = await startAfter([{ key: "after", value: SOON_TEXT, met: false }]);
      expect(await resumeDueAfters({ db, tasks, now: SOON - 60_000 })).toEqual([]);
      expect(stopOf(t.id).state).toBe("waiting");
      expect(await resumeDueAfters({ db, tasks, now: SOON })).toEqual([t.id]);
      await settle();
      expect(sends).toEqual([dependsResumePrompt([], [SOON_TEXT])]);
      expect(stopOf(t.id).state).toBe("resolved");
      expect(await resumeDueAfters({ db, tasks, now: SOON + 60_000 })).toEqual([]);
    });

    test("after: a stage Task's stop on a date only gets one turn at the date, in the same Task", async () => {
      const t = await stageAfter([{ key: "after", value: SOON_TEXT, met: false }]);
      expect(await resumeDueAfters({ db, tasks, now: SOON - 1 })).toEqual([]);
      expect(await resumeDueAfters({ db, tasks, now: SOON })).toEqual([t.id]);
      await settle();
      expect(sends).toEqual([dependsResumePrompt([], [SOON_TEXT])]);
      expect(stopOf(t.id).state).toBe("resolved");
      expect(await resumeDueAfters({ db, tasks, now: SOON + 60_000 })).toEqual([]);
    });

    test("after: a stage Task a newer stage Task of its Issue took over gets no turn at the date", async () => {
      const older = await stageAfter([{ key: "after", value: SOON_TEXT, met: false }]);
      await Bun.sleep(5);
      const newer = await stageAfter([]);
      expect(db.lastStageTask("ws_app", 50)!.id).toBe(newer.id);
      expect(await resumeDueAfters({ db, tasks, now: SOON })).toEqual([]);
      await settle();
      expect(sends).toEqual([]);
      expect(stopOf(older.id).state).toBe("resolved"); // recorded, as a PR stop is: no turn
    });

    test("after: a stage Task's stop on a PR and a date is only resolved: backlog-next starts what comes next", async () => {
      const t = await stageAfter([{ key: "pr#12", value: "open", met: false }, { key: "after", value: SOON_TEXT, met: false }]);
      store([pr(12, "MERGED")]);
      expect(await at(SOON)).toEqual([]);
      await settle();
      expect(sends).toEqual([]);
      expect(stopOf(t.id).state).toBe("resolved");
    });

    test("after: a person's decision with a date written on it is not sent", async () => {
      const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app" });
      await settle();
      for (const reason of ["decision", "permission", "input", "auth"] as const) {
        expect(tasks.recordStop(t.id, { ...WAIT, id: reason, reason, conditions: [{ key: "after", value: SOON_TEXT, met: false }] }).ok).toBe(true);
      }
      expect(await resumeDueAfters({ db, tasks, now: SOON })).toEqual([]);
      for (const reason of ["decision", "permission", "input", "auth"]) expect(stopOf(t.id, reason).state).toBe("waiting");
      await settle();
      expect(sends).toEqual([]);
    });

    test("after: the turn closes the Task's open cut-wait stop with the woken mark; one that could not be sent stays open", async () => {
      const t = await startAfter([{ key: "after", value: SOON_TEXT, met: false }]);
      const CUT = { ...WAIT, id: "wait/4242-1700000000000", op: "wait", target: "タグの作成", reason: "transient" as const, conditions: [] };
      expect(tasks.recordStop(t.id, CUT).ok).toBe(true);
      ctl.failSend = true;
      expect(await resumeDueAfters({ db, tasks, now: SOON })).toEqual([]);
      expect(stopOf(t.id, CUT.id)).toMatchObject({ state: "waiting" });
      ctl.failSend = false;
      expect(await resumeDueAfters({ db, tasks, now: SOON })).toEqual([t.id]);
      await settle();
      expect(stopOf(t.id, CUT.id)).toMatchObject({ state: "resolved", reason: "transient" });
      expect(stopOf(t.id, CUT.id).actions.at(-1)).toMatchObject({ what: WAIT_WOKEN_ACTION, ok: true });
    });
  });

  test("stage task stop is only resolved: backlog-next starts what comes next", async () => {
    const t = await start({ stage: { issue: 50, action: "complete" } });
    store([pr(12, "MERGED"), issue(34, "CLOSED")]);
    expect(await resume()).toEqual([]);
    await settle();
    expect(sends).toEqual([]);
    expect(stopOf(t.id).state).toBe("resolved");
  });

  test("does not resume while a wait is open, not read, or the task has no session or a resume planned", async () => {
    const t = await start();
    const before = db.listStopRecords([t.id]).length;
    for (const records of [[pr(12, "MERGED"), issue(34, "OPEN"), item(34, "In progress")], [pr(12, "MERGED")], [pr(12, "MERGED"), issue(34, "CLOSED", ["type:task"]), pr(12, "OPEN")]]) {
      store(records);
      expect(await resume()).toEqual([]);
    }
    store([pr(12, "MERGED"), issue(34, "CLOSED")]);
    tasks.setResumeAt(t.id, Date.now() + 60_000); // a usage-limit resume will continue it
    expect(await resume()).toEqual([]);
    tasks.setResumeAt(t.id, null);
    db.updateTask(t.id, { status: "background" }); // its runner's background jobs are still going
    expect(await resume()).toEqual([]);
    db.updateTask(t.id, { status: "done" });
    db.updateTask(t.id, { runnerSessionId: null });
    expect(await resume()).toEqual([]);
    await settle();
    expect(sends).toEqual([]);
    expect(db.listStopRecords([t.id])).toHaveLength(before); // the record did not move
    expect(stopOf(t.id).state).toBe("waiting");
  });

  test("sends once: the next import finds the stop resolved", async () => {
    const t = await start();
    store([pr(12, "MERGED"), issue(34, "CLOSED")]);
    expect(await resume()).toEqual([t.id]);
    await settle();
    expect(await resume()).toEqual([]);
    await settle();
    expect(sends).toHaveLength(1);
  });

  test("a turn that could not be sent puts the stop back to waiting with the reason; the next import sends it", async () => {
    const t = await start();
    store([pr(12, "MERGED"), issue(34, "CLOSED")]);
    ctl.failSend = true;
    expect(await resume()).toEqual([]);
    const s = stopOf(t.id);
    expect(s.state).toBe("waiting");
    expect(s.actions.at(-1)).toMatchObject({ ok: false, what: expect.stringContaining("続きを送れなかった: runner process has exited") });
    expect(await resume()).toEqual([t.id]);
    await settle();
    expect(sends).toHaveLength(1);
    expect(stopOf(t.id).state).toBe("resolved");
  });

  test("中断 while the turn waits for the runner's process to close: nothing is sent", async () => {
    const t = await start();
    store([pr(12, "MERGED"), issue(34, "CLOSED")]);
    let open!: () => void;
    (tasks as unknown as { closing: Map<string, Promise<void>> }).closing.set(t.id, new Promise<void>((r) => (open = r)));
    const resumed = resume();
    await settle();
    await tasks.abort(t.id);
    open();
    expect(await resumed).toEqual([]);
    await settle();
    expect(sends).toEqual([]);
  });

  test("a task that stopped twice gets one turn, once neither of its stops still waits", async () => {
    const t = await start(); // stop `overlap` waits on pr#12 and issue#34
    tasks.recordStop(t.id, { ...WAIT, id: "overlap-2", conditions: [{ key: "pr#13", value: "open", met: false }] });
    store([pr(12, "MERGED"), issue(34, "CLOSED"), pr(13, "OPEN")]);
    expect(await resume()).toEqual([]); // pr#13 still holds it: the closed stop is resolved, nothing is sent
    expect(stopOf(t.id).state).toBe("resolved");
    store([pr(12, "MERGED"), issue(34, "CLOSED"), pr(13, "MERGED")]);
    expect(await resume()).toEqual([t.id]);
    await settle();
    expect(sends).toEqual([dependsResumePrompt(["pr#13"])]);
    // both closed at once: one turn naming every key
    const u = await start();
    tasks.recordStop(u.id, { ...WAIT, id: "overlap-2", conditions: [{ key: "pr#13", value: "open", met: false }] });
    sends.length = 0;
    expect(await resume()).toEqual([u.id]);
    await settle();
    expect(sends).toEqual([dependsResumePrompt(["pr#12", "issue#34", "pr#13"])]);
  });
  describe("job#<id>", () => {
    const JOB_WAIT = { ...WAIT, reason: "depends" as StopRecord["reason"], id: "overlap", op: "ops-kit job request", target: "PR #12", evidence: "ローカル CI を頼んだ", conditions: [{ key: "job#1", value: "done", met: false }] };
    const startJob = async (over: { stage?: { issue: number; action: "complete" } } = {}, wait: StopReport = JOB_WAIT) => {
      const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app", ...over });
      await settle();
      const job = db.insertJob({ kind: "local-ci", taskId: t.id, pr: 12, runner: null, cwd: home, startedAt: Date.now(), repo: "", head: null, as: null, kinds: [] });
      expect(tasks.recordStop(t.id, { ...wait, conditions: wait.conditions.map((c) => (c.key === "job#1" ? { ...c, key: `job#${job.id}` } : c)) }).ok).toBe(true);
      return { t, job };
    };
    const end = (id: number, code = 1) => db.finishJob(id, { status: code === 0 ? "pass" : "fail", exitCode: code, summary: `fail（終了コード ${code}）\nerror: 2 tests failed\nログ: /jobs/${id}/log`, endedAt: Date.now() })!;

    const DECISION = { ...JOB_WAIT, id: "ask", op: "ask", target: "", reason: "decision" as StopRecord["reason"] };

    test("a job's end meets job# on a stop that is not depends", async () => {
      const { t, job } = await startJob({}, DECISION);
      const blockers = () => blockersOf({ waits: [], stops: reduceStops(db.listStopRecords([t.id])), approvalPending: false });
      expect(blockers().some((b) => b.detail.startsWith(`job#${job.id}`))).toBe(true); // running: it holds the answer back
      end(job.id);
      meetJobConditions({ db, tasks, taskId: t.id, jobId: job.id });
      await settle();
      expect(stopOf(t.id, "ask")).toMatchObject({ state: "waiting", reason: "decision", conditions: [{ key: `job#${job.id}`, met: true }] });
      expect(db.getTask(t.id)!.status).toBe("done");
      expect(sends).toEqual([]);
      expect(blockers().filter((b) => b.detail.startsWith("job#"))).toEqual([]);
    });

    test("a retrying stop is not recorded again at a job's end", async () => {
      const { t, job } = await startJob({}, { ...DECISION, reason: "transient", state: "retrying", actions: [{ attempt: 1, at: 1, what: "fetch", ok: null }] });
      const before = stopOf(t.id, "ask");
      end(job.id);
      meetJobConditions({ db, tasks, taskId: t.id, jobId: job.id });
      expect(stopOf(t.id, "ask")).toEqual(before); // recording it again would book one more retry
    });

    test("an ended job's condition stays met when the stop is reported again", async () => {
      const { t, job } = await startJob({}, DECISION);
      const again = { ...DECISION, conditions: [{ key: `job#${job.id}`, value: "done", met: false }] };
      tasks.recordStop(t.id, { ...again, id: "dep", reason: "depends" as const }); // the same condition on a depends stop
      end(job.id);
      expect(tasks.recordStop(t.id, again).ok).toBe(true); // the Task reports it open once more after the end
      expect(stopOf(t.id, "ask")).toMatchObject({ state: "waiting", conditions: [{ key: `job#${job.id}`, met: true }] });
      expect(stopOf(t.id, "dep")).toMatchObject({ state: "waiting", conditions: [{ key: `job#${job.id}`, met: false }] }); // depends is left to resumeDepends
      expect(await resume()).toEqual([t.id]);
      await settle();
      expect(sends).toHaveLength(1);
      expect(stopOf(t.id, "dep")).toMatchObject({ state: "resolved", conditions: [{ key: `job#${job.id}`, met: true }] });
      expect(await resume()).toEqual([]);
    });

    test("waits while the job runs; once it ends, one turn with its result", async () => {
      const { t, job } = await startJob();
      expect(await resume()).toEqual([]);
      expect(stopOf(t.id).state).toBe("waiting");
      const ended = end(job.id);
      expect(await resume()).toEqual([t.id]);
      await settle();
      expect(sends).toEqual([jobResumePrompt([ended])]);
      expect(sends[0]).toStartWith(AUTO_RESUME_HEAD);
      expect(sends[0]).toContain(`job#${job.id} local-ci PR #12: fail（終了コード 1）`);
      expect(sends[0]).toContain("error: 2 tests failed");
      expect(stopOf(t.id)).toMatchObject({ state: "resolved", conditions: [{ key: `job#${job.id}`, met: true }] });
      expect(await resume()).toEqual([]); // once
    });

    test("after with a job: goes on once both are over, and the turn says the date passed", async () => {
      const due = Math.floor((Date.now() + 24 * 3600_000) / 1000) * 1000;
      const dueText = new Date(due).toISOString();
      const { t, job } = await startJob({}, { ...JOB_WAIT, conditions: [{ key: "job#1", value: "done", met: false }, { key: "after", value: dueText, met: false }] });
      const ended = end(job.id, 0);
      expect(await resumeDepends({ db, tasks, workspaceId: "ws_app", now: due - 1 })).toEqual([]); // the job ended, the date is not past
      expect(await resumeDepends({ db, tasks, workspaceId: "ws_app", now: due })).toEqual([t.id]);
      await settle();
      expect(sends).toEqual([jobResumePrompt([ended], [], [dueText])]);
      expect(sends[0]).toContain(`期日 ${dueText} を過ぎました`);
    });

    test("a stop on a PR and a job goes on once both closed", async () => {
      const { t, job } = await startJob({}, { ...JOB_WAIT, conditions: [{ key: "pr#12", value: "open", met: false }, { key: "job#1", value: "done", met: false }] });
      end(job.id, 0);
      expect(await resume()).toEqual([]); // the PR is not read yet
      store([pr(12, "MERGED")]);
      expect(await resume()).toEqual([t.id]);
      await settle();
      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain("pass（終了コード 0）");
      expect(sends[0]).toContain("pr#12");
    });

    test("a job stop is not held by a PR wait: its result is sent at once, and the PR gets its own turn later", async () => {
      const { t, job } = await startJob();
      expect(tasks.recordStop(t.id, { ...WAIT, id: "pr", conditions: [{ key: "pr#12", value: "open", met: false }] }).ok).toBe(true);
      end(job.id);
      expect(await resume()).toEqual([t.id]);
      await settle();
      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain(`job#${job.id} local-ci PR #12: fail`);
      expect(stopOf(t.id, "overlap").state).toBe("resolved");
      expect(stopOf(t.id, "pr").state).toBe("waiting");
      store([pr(12, "MERGED")]);
      expect(await resume()).toEqual([t.id]);
      await settle();
      expect(sends).toHaveLength(2);
      expect(sends[1]).toBe(dependsResumePrompt(["pr#12"]));
    });

    test("a stage Task gets its job's result past an open PR wait, and the PR's close only resolves the stop (backlog-next's)", async () => {
      const { t, job } = await startJob({ stage: { issue: 50, action: "complete" } });
      expect(tasks.recordStop(t.id, { ...WAIT, id: "pr", conditions: [{ key: "pr#12", value: "open", met: false }] }).ok).toBe(true);
      end(job.id);
      expect(await resume()).toEqual([t.id]);
      await settle();
      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain(`job#${job.id} local-ci PR #12: fail`);
      expect(stopOf(t.id, "pr").state).toBe("waiting");
      store([pr(12, "MERGED")]);
      expect(await resume()).toEqual([]);
      await settle();
      expect(sends).toHaveLength(1);
      expect(stopOf(t.id, "pr").state).toBe("resolved");
    });

    test("two job stops: nothing is sent when the first ends, and one turn carries both results when the second ends", async () => {
      const { t, job } = await startJob();
      const job2 = db.insertJob({ kind: "local-ci", taskId: t.id, pr: 12, runner: null, cwd: home, startedAt: Date.now(), repo: "", head: null, as: null, kinds: [] });
      expect(tasks.recordStop(t.id, { ...JOB_WAIT, id: "second", conditions: [{ key: `job#${job2.id}`, value: "done", met: false }] }).ok).toBe(true);
      end(job.id);
      expect(await resume()).toEqual([]);
      expect(stopOf(t.id, "overlap").state).toBe("waiting");
      end(job2.id);
      expect(await resume()).toEqual([t.id]);
      await settle();
      expect(sends).toHaveLength(1);
      expect(sends[0]).toContain(`job#${job.id} `);
      expect(sends[0]).toContain(`job#${job2.id} `);
      expect(stopOf(t.id, "overlap").state).toBe("resolved");
      expect(stopOf(t.id, "second").state).toBe("resolved");
    });

    test("a job that ended while the Task was still in its turn is picked up when the turn ends (resumeJobsOnTurnEnd)", async () => {
      const stop = resumeJobsOnTurnEnd(db, tasks);
      const { t, job } = await startJob();
      db.sqlite.query("UPDATE tasks SET workspace_id = NULL WHERE id = ?").run(t.id); // no import will look again
      db.updateTask(t.id, { status: "running" }); // the turn that asked for the job has not ended yet
      const ended = end(job.id);
      expect(await resumeDepends({ db, tasks, workspaceId: null, now: Date.now() })).toEqual([]); // the job's end: skipped
      db.updateTask(t.id, { status: "done" });
      await tasks.send(t.id, "続き", { daemon: true }); // a turn of the Task ends
      await settle();
      await settle();
      expect(sends).toEqual(["続き", jobResumePrompt([ended])]);
      stop();
    });

    test("a stage Task gets its job's turn too", async () => {
      const { t, job } = await startJob({ stage: { issue: 50, action: "complete" } });
      end(job.id);
      expect(await resume()).toEqual([t.id]);
      await settle();
      expect(sends).toHaveLength(1);
    });
  });

  describe("selfResumedStageTask", () => {
    const AFTER = "2099-01-01T00:00:00+09:00";
    const SHA_OF = "abcdef1";
    const open = (id: string, conditions: StopRecord["conditions"], over: { reason?: "decision"; op?: string; state?: "resolved" } = {}) => ({ ...WAIT, id, conditions, ...over });

    test("names the Issue's latest stage Task when its open stop waits only on a date or a promotion, with what is still awaited", async () => {
      const t = await start({ stage: { issue: 60, action: "complete" } });
      expect(tasks.recordStop(t.id, open("after", [{ key: "after", value: AFTER, met: false }, { key: "pr#99", value: "merged", met: true }])).ok).toBe(true);
      expect(selfResumedStageTask(db, "ws_app", 60, Date.now())).toEqual({ task: expect.objectContaining({ id: t.id }), awaits: [`after ${AFTER}`] });
      const p = await start({ stage: { issue: 61, action: "complete" } });
      expect(tasks.recordStop(p.id, open("promo", [{ key: `promoted#${SHA_OF}`, value: "open", met: false }])).ok).toBe(true);
      expect(selfResumedStageTask(db, "ws_app", 61, Date.now())).toEqual({ task: expect.objectContaining({ id: p.id }), awaits: [`promoted#${SHA_OF}`] });
    });

    test("is null for a stop that waits on a PR, an Issue or an answer, for a closed stop, for an older Task, and for a Task a newer stage Task of its Issue took over", async () => {
      await start({ stage: { issue: 62, action: "complete" } }); // its WAIT stop: pr#12 and issue#34
      expect(selfResumedStageTask(db, "ws_app", 62, Date.now())).toBeNull();
      const asked = await start({ stage: { issue: 63, action: "complete" } });
      expect(tasks.recordStop(asked.id, open("ask", [{ key: "issue#34", value: "open", met: false }], { reason: "decision", op: "ask" })).ok).toBe(true);
      expect(selfResumedStageTask(db, "ws_app", 63, Date.now())).toBeNull();
      const closed = await start({ stage: { issue: 64, action: "complete" } });
      expect(tasks.recordStop(closed.id, open("after", [{ key: "after", value: AFTER, met: false }], { state: "resolved" })).ok).toBe(true);
      expect(selfResumedStageTask(db, "ws_app", 64, Date.now())).toBeNull();
      const older = await start({ stage: { issue: 65, action: "complete" } });
      expect(tasks.recordStop(older.id, open("after", [{ key: "after", value: AFTER, met: false }])).ok).toBe(true);
      expect(selfResumedStageTask(db, "ws_app", 65, Date.now() + STOP_WAITS_MS + 60_000)).toBeNull();
      await Bun.sleep(5);
      await start({ stage: { issue: 65, action: "complete" } });
      expect(selfResumedStageTask(db, "ws_app", 65, Date.now())).toBeNull();
    });
  });
});

describe("resumeUnwaitedJobs", () => {
  let home: string;
  let db: Db;
  let tasks: TaskManager;
  let sends: string[];
  const ctl: { failSend?: boolean; summary?: string } = {};
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const SOURCE = { ...KEY, project: PROJECT, private: true };
  const store = (records: BacklogRecord[]) => db.putBacklogSnapshot(KEY, { records: records.map((r) => ({ objectKind: r.objectKind, externalId: r.externalId, remote: r.remote, fetchState: r.fetchState }) as BacklogSnapshotEntry), cursor: null, syncedAt: Date.now() });
  // a Task that ended its turn with no stop on its job, and a job it asked for that ended after the turn
  const endedJob = async (over: { stage?: { issue: number; action: "complete" } } = {}, pr = 12) => {
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app", ...over });
    await settle();
    expect(db.getTask(t.id)!.status).toBe("done");
    const job = db.insertJob({ kind: "local-ci", taskId: t.id, pr, runner: null, cwd: home, startedAt: Date.now(), repo: "", head: null, as: null, kinds: [] });
    // the job ends once (a second call returns the same job)
    let done: Job | undefined;
    return { t, job, ended: () => (done ??= db.finishJob(job.id, { status: "fail", exitCode: 1, summary: `fail（終了コード 1）\nerror: 2 tests failed`, endedAt: Date.now() })!) };
  };
  const resume = (job: Job, jobEndResume = true) => resumeUnwaitedJobs({ db, tasks, job, now: Date.now(), settings: { jobEndResume } });
  const UNWAITED = { id: "ask", op: "ops-kit job request", target: "PR #12", reason: "depends" as const, evidence: "ローカル CI を頼んだ", safety: "read-only" as const, conditions: [{ key: "pr#99", value: "open", met: false }], actions: [], state: "waiting" as const };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sb-unwaited-"));
    db = new Db(join(home, "db.sqlite"));
    db.upsertWorkspace({ id: "ws_app", name: "app", path: home, kind: "repo" });
    db.setWorkspaceBacklogSource("ws_app", SOURCE);
    sends = [];
    ctl.failSend = false;
    ctl.summary = undefined;
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter(sends, ctl)]]), () => undefined, { idleMs: -1 });
  });
  afterEach(async () => {
    await tasks.shutdown();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("unwaited job: a Task that stopped with no stop report gets its job's result once, and the status line says so", async () => {
    const { t, ended } = await endedJob();
    const job = ended();
    expect(await resume(job)).toBe(t.id);
    await settle();
    expect(sends).toHaveLength(1);
    expect(sends[0]).toStartWith(AUTO_RESUME_HEAD);
    expect(sends[0]).toContain(`job#${job.id} local-ci PR #12: fail（終了コード 1）`);
    expect(sends[0]).toContain("error: 2 tests failed");
    expect(sends[0]).toContain("この仕事を待つ停止の報告は記録されていませんでした。");
    expect(sends[0]).toBe(jobResumePrompt([job], [], [], "この仕事を待つ停止の報告は記録されていませんでした。"));
    expect(db.listEvents(t.id).some((e) => e.ev.t === "status" && e.ev.text === `${JOB_END_RESUME_MARK}: job#${job.id}`)).toBe(true);
    expect(await resume(job)).toBeNull(); // once: the job is before the turn that was sent
  });

  test("unwaited job: a reply that ended in a ```json fence without a stop report still gets the job's result", async () => {
    ctl.summary = "```json\n{\"stop\": \"waiting\", \"job\": 1}\n```";
    const { t, ended } = await endedJob();
    const job = ended();
    expect(await resume(job)).toBe(t.id);
    await settle();
    expect(sends).toHaveLength(1);
    expect(sends[0]).toContain(`job#${job.id} local-ci PR #12`);
  });

  test("unwaited job without a stage: the job's PR is read as not closed (or not read), and a closed PR is left", async () => {
    const { t, ended } = await endedJob({}, 12);
    store([pr(12, "OPEN")]);
    expect(await resume(ended())).toBe(t.id);
    await settle();
    expect(sends).toHaveLength(1);
  });

  test("unwaited job without a stage: a PR not read sends too", async () => {
    const { t, ended } = await endedJob({}, 12);
    expect(await resume(ended())).toBe(t.id);
    await settle();
    expect(sends).toHaveLength(1);
  });

  test("unwaited job with a stage: the Issue is open in the stored records and the Task is its latest stage Task", async () => {
    const { t, ended } = await endedJob({ stage: { issue: 65, action: "complete" } }, 12);
    store([issue(65, "OPEN", ["type:pbi"])]);
    expect(await resume(ended())).toBe(t.id);
    await settle();
    expect(sends).toHaveLength(1);
  });

  test("unwaited job is left: a Task with a stop still open (waits on something) gets no turn", async () => {
    const { t, ended } = await endedJob();
    expect(tasks.recordStop(t.id, { ...UNWAITED, id: "wait", reason: "depends" as const }).ok).toBe(true);
    expect(await resume(ended())).toBeNull();
    await settle();
    expect(sends).toEqual([]);
  });

  test("unwaited job is left: a result that needs action gets no turn", async () => {
    const { t, ended } = await endedJob();
    db.updateTask(t.id, { outcome: "needs_action" });
    expect(await resume(ended())).toBeNull();
    await settle();
    expect(sends).toEqual([]);
  });

  test("unwaited job is left: a Task already reviewed gets no turn", async () => {
    const { t, ended } = await endedJob();
    db.updateTask(t.id, { reviewedAt: Date.now() });
    expect(await resume(ended())).toBeNull();
    expect(db.getTask(t.id)!.reviewedAt).not.toBeNull();
    await settle();
    expect(sends).toEqual([]);
  });

  test("unwaited job is left: an archived Task gets no turn", async () => {
    const { t, ended } = await endedJob();
    db.updateTask(t.id, { archivedAt: Date.now() });
    expect(await resume(ended())).toBeNull();
    await settle();
    expect(sends).toEqual([]);
  });

  test("unwaited job is left: a Task with a resume planned or a session not started gets no turn", async () => {
    const planned = await endedJob();
    db.updateTask(planned.t.id, { resumeAt: Date.now() + 3600_000 });
    expect(await resume(planned.ended())).toBeNull();
    const none = await endedJob();
    db.updateTask(none.t.id, { runnerSessionId: null });
    expect(await resume(none.ended())).toBeNull();
    await settle();
    expect(sends).toEqual([]);
  });

  test("unwaited job is left: a stage Task whose Issue is closed gets no turn", async () => {
    const { ended } = await endedJob({ stage: { issue: 65, action: "complete" } }, 12);
    store([issue(65, "CLOSED", ["type:pbi"])]);
    expect(await resume(ended())).toBeNull();
    await settle();
    expect(sends).toEqual([]);
  });

  test("unwaited job is left: a stage Task that is not its Issue's latest stage Task gets no turn", async () => {
    const { ended } = await endedJob({ stage: { issue: 65, action: "complete" } }, 12);
    store([issue(65, "OPEN", ["type:pbi"])]);
    await endedJob({ stage: { issue: 65, action: "complete" } }, 13); // a newer stage Task of the same Issue
    expect(await resume(ended())).toBeNull();
    await settle();
    expect(sends).toEqual([]);
  });

  test("unwaited job is left: a Task without a stage whose PR is closed gets no turn", async () => {
    const { ended } = await endedJob({}, 12);
    store([pr(12, "MERGED")]);
    expect(await resume(ended())).toBeNull();
    await settle();
    expect(sends).toEqual([]);
  });

  test("unwaited job is left: a Task whose stop names the job (the person stopped the wait) gets no turn", async () => {
    const { t, ended } = await endedJob();
    expect(tasks.recordStop(t.id, { ...UNWAITED, id: "stopped", state: "resolved" as const, conditions: [{ key: `job#${ended().id}`, value: "done", met: true }] }).ok).toBe(true);
    expect(await resume(ended())).toBeNull();
    await settle();
    expect(sends).toEqual([]);
  });

  test("unwaited job is left: a Task with another job still running gets no turn until it ends", async () => {
    const { t, ended } = await endedJob();
    db.insertJob({ kind: "local-ci", taskId: t.id, pr: 13, runner: null, cwd: home, startedAt: Date.now(), repo: "", head: null, as: null, kinds: [] });
    expect(await resume(ended())).toBeNull();
    await settle();
    expect(sends).toEqual([]);
  });

  test("unwaited jobs batched: the first job's end waits for the second; the second's end sends both results once", async () => {
    const { t, job: first } = await endedJob();
    const second = db.insertJob({ kind: "local-ci", taskId: t.id, pr: 13, runner: null, cwd: home, startedAt: Date.now(), repo: "", head: null, as: null, kinds: [] });
    const endedFirst = db.finishJob(first.id, { status: "pass", exitCode: 0, summary: "pass", endedAt: Date.now() })!;
    expect(await resume(endedFirst)).toBeNull();
    await settle();
    expect(sends).toEqual([]);
    const endedSecond = db.finishJob(second.id, { status: "fail", exitCode: 1, summary: "fail", endedAt: Date.now() })!;
    expect(await resume(endedSecond)).toBe(t.id);
    await settle();
    expect(sends).toHaveLength(1);
    expect(sends[0]).toContain(`job#${first.id} local-ci PR #12: pass`);
    expect(sends[0]).toContain(`job#${second.id} local-ci PR #13: fail`);
  });

  test("unwaited job off: with the setting off the same Task gets no turn and no status line", async () => {
    const { t, ended } = await endedJob();
    const job = ended();
    expect(await resume(job, false)).toBeNull();
    await settle();
    expect(sends).toHaveLength(0);
    expect(db.listEvents(t.id).some((e) => e.ev.t === "status" && e.ev.text.startsWith(JOB_END_RESUME_MARK))).toBe(false);
  });

  test("unwaited job: a send that fails leaves no status line saying it went on", async () => {
    const { t, ended } = await endedJob();
    ctl.failSend = true;
    await expect(resume(ended())).rejects.toThrow();
    expect(db.listEvents(t.id).some((e) => e.ev.t === "status" && e.ev.text.startsWith(JOB_END_RESUME_MARK))).toBe(false);
  });

  test("unwaited job off: the setting is on by default and a null sets it back", () => {
    expect(Settings.parse({}).jobEndResume).toBe(true);
    expect(SettingsPatch.parse({ jobEndResume: false }).jobEndResume).toBe(false);
    expect(SettingsPatch.parse({ jobEndResume: null }).jobEndResume).toBeNull();
  });
});
