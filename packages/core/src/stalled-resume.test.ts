// test-reads: none
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings, type AgentEvent, type RunnerAdapter, type RunnerSession, type Task } from "@switchboard/protocol";
import { NO_GH, NO_HISTORY, startServer, waitFor } from "./api-test-harness.ts";
import { loadConfig } from "./config.ts";
import { Db, type BacklogSnapshotEntry } from "./db.ts";
import { resumeDepends, STOP_WAITS_MS } from "./depends-resume.ts";
import { answerStoredDecision, askStoredDecision, commentStoredIssue } from "./backlog-edit.ts";
import { buildStartPrompt } from "./backlog-prompt.ts";
import { STOP_RESUME_PROMPT } from "./interrupted.ts";
import { outcomeFromStops, REPORT_LANGUAGE_LINE, type StopReport } from "./stops.ts";
import { RETRY_SENT_ACTION } from "./stop-retry.ts";
import { STALLED_RESUME_HEAD, STALLED_RESUME_MARK, STALLED_RESUME_OP, wakeStalledTasks } from "./stalled-resume.ts";
import { TaskManager } from "./tasks/manager.ts";
import { WAIT_STOPPED_ACTION, waitAnswerAction } from "./waits.ts";

// A Task that stopped with no wait that wakes it, and no work left for it to do, gets one turn; a second stall goes to the person.

type Play = AgentEvent[];
const KEY = { service: "github" as const, host: "github.com", repository: "acme/app" };
const PROJECT = { owner: "acme", number: 1 };
const SOURCE = { ...KEY, project: PROJECT, private: true };
const iso = (ms: number) => new Date(ms).toISOString();
const T0 = Date.parse("2026-12-20T00:00:00Z");

/** One turn: the session starts, the reply (if any), the session ends ok. */
const turn = (text?: string): Play => [
  { t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" },
  ...(text ? [{ t: "message.delta", role: "assistant", text } as AgentEvent] : []),
  { t: "session.end", status: "ok", summary: "done" },
];
const fence = (report: Record<string, unknown>) => `報告します。\n\`\`\`switchboard-stop\n${JSON.stringify(report)}\n\`\`\``;
const WAIT_ON_PR: StopReport = { id: "ask", op: "parallel-guard overlap", target: "PR #12", reason: "depends", evidence: "PR #12 と同じファイル", safety: "read-only", conditions: [{ key: "pr#12", value: "open", met: false }], actions: [], state: "waiting" };

/** A fake runner: each turn plays the next of `plays` (a plain `done` turn when none is queued). */
function adapter(sends: string[], ctl: { plays: Play[]; failSend?: boolean }): RunnerAdapter {
  return {
    id: "claude",
    async detect() {
      return { available: true };
    },
    start(opts, emit) {
      let resolveExit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (resolveExit = r));
      const play = (events: Play) => queueMicrotask(() => events.forEach(emit));
      // the first prompt is on the record as the real adapters put it there
      play([{ t: "message.delta", role: "user", text: opts.prompt }, ...(ctl.plays.shift() ?? turn())]);
      const session: RunnerSession = {
        send: (text) => {
          if (ctl.failSend) {
            ctl.failSend = false;
            throw new Error("runner process has exited; resume the task instead");
          }
          sends.push(text.replace(`${REPORT_LANGUAGE_LINE}\n\n`, ""));
          emit({ t: "message.delta", role: "user", text });
          play(ctl.plays.shift() ?? turn());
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

const issue = (number: number, over: { state?: "OPEN" | "CLOSED"; labels?: string[]; body?: string; subIssues?: number[] } = {}): BacklogSnapshotEntry => ({
  objectKind: "issue",
  externalId: `I_${number}`,
  fetchState: "fetched",
  remote: { number, title: `#${number}`, url: `https://github.com/acme/app/issues/${number}`, state: over.state ?? "OPEN", stateReason: null, body: over.body ?? "", labels: over.labels ?? ["type:task"], milestone: null, parent: null, subIssues: over.subIssues ?? [], createdAt: iso(T0), updatedAt: iso(T0), closedAt: null },
});
const status = (number: number, value: string): BacklogSnapshotEntry => ({ objectKind: "project-item", externalId: `PVTI_${number}`, fetchState: "fetched", remote: { issue: number, owner: "acme", project: 1, fields: { Status: value } } });

describe("stalled Tasks", () => {
  let home: string;
  let db: Db;
  let tasks: TaskManager;
  let sends: string[];
  const ctl: { plays: Play[]; failSend?: boolean } = { plays: [] };
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const now = () => Date.now();
  const sweep = (on = true) => wakeStalledTasks({ db, tasks, now: now(), settings: Settings.parse({ stalledResume: on }) });

  /** The Backlog as the stored snapshot of the workspace: a PBI 5 in progress with child 51 open, and the other Issues the cases need. */
  const storeBacklog = (extra: BacklogSnapshotEntry[] = []) => {
    db.putBacklogSnapshot(KEY, {
      records: [
        issue(5, { labels: ["type:pbi"], subIssues: [51] }),
        issue(51, { labels: ["type:task"] }),
        status(5, "In progress"),
        ...extra,
      ],
      cursor: null,
      syncedAt: now(),
    });
  };

  /** A Task that runs `reply` as its first turn and ends there (no send). */
  const stopped = async (over: { stage?: { issue: number; action: "complete" | "to-pbi" | "to-tasks" | "close" | "direct" | "check" } }, reply?: string, prompt = "go") => {
    ctl.plays.push(turn(reply));
    const t = tasks.create({ cwd: home, title: "t", prompt, runner: "claude", workspaceId: "ws_app", ...over });
    await settle();
    expect(db.getTask(t.id)!.status).toBe("done");
    return t;
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sb-stalled-"));
    db = new Db(join(home, "db.sqlite"));
    db.upsertWorkspace({ id: "ws_app", name: "app", path: home, kind: "repo" });
    db.setWorkspaceBacklogSource("ws_app", SOURCE);
    sends = [];
    ctl.plays = [];
    ctl.failSend = false;
    tasks = new TaskManager(db, new Map([["claude", adapter(sends, ctl)]]), () => undefined, { idleMs: -1 });
  });
  afterEach(async () => {
    await tasks.shutdown();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("wakes a stalled Task", async () => {
    storeBacklog();
    // six ways a Task stops with no wait that wakes it: no report, a report that cannot be read, a fence in ```json, a
    // report without `met`, a report that is resolved with its condition unmet, and a job that ended under the Task
    const cases: Array<{ reply?: string; job?: boolean; seen?: string }> = [
      { reply: "done" },
      { reply: "報告します。\n```switchboard-stop\nnot json\n```", seen: "停止の報告を読めませんでした" },
      { reply: "```json\n" + JSON.stringify(WAIT_ON_PR) + "\n```" },
      { reply: fence({ ...WAIT_ON_PR, conditions: [{ key: "pr#12", value: "open" }] }), seen: "停止の報告を読めませんでした" },
      { reply: fence({ ...WAIT_ON_PR, state: "resolved" }) },
      { reply: "done", job: true },
    ];
    for (const c of cases) {
      sends.length = 0;
      const t = await stopped({ stage: { issue: 5, action: "complete" } }, c.reply);
      if (c.job) {
        const job = db.insertJob({ kind: "local-ci", taskId: t.id, pr: 12, runner: null, cwd: home, startedAt: now(), repo: "", head: null, as: null, kinds: [] });
        db.finishJob(job.id, { status: "fail", exitCode: 1, summary: "error: 2 tests failed", endedAt: now() });
      }
      // the woken turn ends on a wait the app watches: the Task is left to that wait from then on
      ctl.plays.push(turn(fence({ ...WAIT_ON_PR, id: "after" })));
      expect(await sweep()).toEqual([t.id]);
      await settle();
      expect(sends).toHaveLength(1);
      expect(sends[0]).toStartWith(STALLED_RESUME_HEAD);
      expect(sends[0]).toContain("工程の Issue #5（pbi）");
      expect(sends[0]).toContain("子 Task #51: 開いている");
      if (c.seen) expect(sends[0]).toContain(c.seen);
      if (c.job) expect(sends[0]).toContain("error: 2 tests failed");
      expect(db.lastUserMessage(t.id)!.text).toContain(STALLED_RESUME_HEAD);
      expect(db.listEvents(t.id).some((e) => e.ev.t === "status" && e.ev.text === STALLED_RESUME_MARK)).toBe(true);
      expect(await sweep()).toEqual([]);
      await settle();
      expect(sends).toHaveLength(1);
    }
  });

  test("leaves a Task that something wakes, and a Task whose work is over", async () => {
    storeBacklog([
      issue(9, { labels: ["needs-decision", "type:task"] }), // the Issue asks the person
      issue(10, { labels: ["type:pbi"], subIssues: [101], body: "**前提**: #11" }), // a prerequisite still open
      issue(11, { labels: ["type:task"] }),
      issue(101, { labels: ["type:task"] }),
      status(10, "In progress"),
      issue(6, { labels: ["type:pbi"], subIssues: [61] }), // every child closed
      issue(61, { labels: ["type:task"], state: "CLOSED" }),
      status(6, "In progress"),
      issue(14, { labels: ["type:pbi"], subIssues: [61] }), // every child closed, whatever the Project's Status says
      status(14, "Done"),
      issue(15, { labels: ["type:pbi"], subIssues: [61] }),
      status(15, "Ready"),
      issue(7, { labels: ["type:request"], body: "## 派生 PBI\n#5" }), // a request that already has its PBI
      issue(8, { labels: ["direct-returned"] }), // a direct Task that came back without a change
      issue(12, { labels: ["type:pbi"], subIssues: [] }),
      status(12, "Ready"), // to-tasks is over once the PBI is Ready
      issue(13, { labels: ["type:task"], state: "CLOSED" }), // a closed Issue
    ]);
    const cases: Array<{ issue: number; action: "complete" | "to-pbi" | "to-tasks" | "close" | "direct" | "check" }> = [
      { issue: 9, action: "to-pbi" }, // needs-decision
      { issue: 10, action: "complete" }, // a prerequisite is open (Backlog waits)
      { issue: 6, action: "complete" }, // all children done
      { issue: 6, action: "close" },
      { issue: 14, action: "complete" },
      { issue: 15, action: "complete" },
      { issue: 7, action: "to-pbi" }, // the PBI exists
      { issue: 7, action: "direct" }, // PBIs took its work over
      { issue: 8, action: "direct" }, // came back
      { issue: 12, action: "to-tasks" }, // Ready
      { issue: 5, action: "check" }, // a status check reads and reports
      { issue: 13, action: "complete" }, // the Issue is closed
    ];
    for (const c of cases) {
      await stopped({ stage: { issue: c.issue, action: c.action } });
      expect([c, await sweep()]).toEqual([c, []]);
    }
    // a non-stage Task whose only job asks for no PR (pr 0): nothing to wait for
    const noPr = await stopped({});
    const j = db.insertJob({ kind: "tag-ci", taskId: noPr.id, pr: 0, runner: null, cwd: home, startedAt: now(), repo: "", head: null, as: null, kinds: [] });
    db.finishJob(j.id, { status: "pass", exitCode: 0, summary: "", endedAt: now() });
    expect(await sweep()).toEqual([]);
    // a Task that waits for the person on an open question: not woken, and nothing is written for it
    const asked = await stopped({ stage: { issue: 5, action: "complete" } });
    expect(tasks.recordStop(asked.id, { ...WAIT_ON_PR, id: "ask", reason: "decision", op: "ask", target: "", conditions: [] }).ok).toBe(true);
    expect(await sweep()).toEqual([]);
    expect(sends).toEqual([]);
  });

  test("leaves a Task that something wakes: a Task without a stage, its PR open, in every state that something else moves", async () => {
    storeBacklog([
      { objectKind: "pull-request", externalId: "PR_90", fetchState: "fetched", remote: { number: 90, title: "p", url: "https://github.com/acme/app/pull/90", state: "MERGED", isDraft: false, body: "", labels: [], headRefName: "h", baseRefName: "main", headRefOid: "h", createdAt: iso(T0), updatedAt: iso(T0), closedAt: iso(T0), mergedAt: iso(T0), mergeCommit: "m", closes: [], files: [], mergeStateStatus: null } as never },
    ]);
    const asked = async (prNumber = 12, end = true, reply?: string) => {
      const t = await stopped({}, reply);
      const job = db.insertJob({ kind: "local-ci", taskId: t.id, pr: prNumber, runner: null, cwd: home, startedAt: now(), repo: "", head: null, as: null, kinds: [] });
      if (end) db.finishJob(job.id, { status: "pass", exitCode: 0, summary: "", endedAt: now() });
      return t;
    };
    const WAITING = { ...WAIT_ON_PR, conditions: [{ key: "pr#12", value: "open", met: false }] };
    const cases: Array<[string, (t: Task) => void]> = [
      ["a resume planned", (t) => void tasks.setResumeAt(t.id, now() + 3600_000)],
      ["queued", (t) => void db.sqlite.query("UPDATE tasks SET queued_at = ? WHERE id = ?").run(now(), t.id)],
      ["reviewed", (t) => void db.updateTask(t.id, { reviewedAt: now() })],
      ["archived", (t) => void db.updateTask(t.id, { archivedAt: now() })],
      ["waits for a tool approval", (t) => void db.sqlite.query("UPDATE tasks SET status = 'waiting' WHERE id = ?").run(t.id)],
      ["at work", (t) => void db.sqlite.query("UPDATE tasks SET status = 'running' WHERE id = ?").run(t.id)],
      ["a depends stop the app resumes", (t) => void tasks.recordStop(t.id, WAITING)],
      ["a planned retry", (t) => void expect(tasks.recordStop(t.id, { ...WAITING, reason: "transient", conditions: [], state: "retrying" }, "runner").ok).toBe(true)],
      // 止める resolves the stop, so nothing open says that the person ended the wait
      ["a question whose answer goes on an Issue", (t) => void tasks.recordStop(t.id, { ...WAITING, reason: "decision", conditions: [{ key: "issue#9", value: "answer", met: false }] })],
      ["a wait the person ended", (t) => void tasks.recordStop(t.id, { ...WAITING, state: "resolved", actions: [{ attempt: 1, at: now(), what: waitAnswerAction(WAIT_STOPPED_ACTION, "pr#12"), ok: true }] })],
    ];
    for (const [name, move] of cases) {
      const t = await asked();
      move(t);
      expect([name, await sweep()]).toEqual([name, []]);
      db.sqlite.query("UPDATE tasks SET status = 'done', archived_at = 1 WHERE id = ?").run(t.id);
    }
    await asked(12, false); // a job of its own still runs
    expect(await sweep()).toEqual([]);
    await asked(90); // its PR is merged
    expect(await sweep()).toEqual([]);
    // the question tool's question, with no stop report beside it
    ctl.plays.push([turn()[0]!, { t: "question.ask", id: "q", questions: [{ header: null, question: "A か B か", options: [{ label: "A", description: null }, { label: "B", description: null }], multiSelect: false }] }, turn()[1]!]);
    const q = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude", workspaceId: "ws_app", stage: { issue: 5, action: "complete" } });
    await settle();
    expect(db.lastTurnQuestions(q.id)!.questions).toHaveLength(1);
    expect(await sweep()).toEqual([]);
    // an older stage Task of the Issue: only the latest one is woken
    const older = await stopped({ stage: { issue: 5, action: "complete" } });
    db.sqlite.query("UPDATE tasks SET created_at = created_at - 60000 WHERE id IN (?, ?)").run(older.id, q.id);
    const newer = await stopped({ stage: { issue: 5, action: "complete" } });
    expect(sends).toEqual([]);
    // a retry whose continuation was sent stays `retrying` with nothing planned: the turn that stalled after it is woken
    const retried = await asked();
    const plan = tasks.recordStop(retried.id, { ...WAITING, reason: "transient", conditions: [], state: "retrying" }, "runner");
    if (!plan.ok) throw new Error(plan.why);
    tasks.recordStop(retried.id, { ...WAITING, reason: "transient", conditions: [], state: "retrying", actions: [...plan.stop.actions, { attempt: 1, at: now(), what: RETRY_SENT_ACTION(1), ok: null }] });
    // a stop for the person whose condition nothing reads (only a decision on an Issue is read): no one is asked, so it is woken
    const wrongKeys: string[] = [];
    for (const [reason, key] of [["unknown", "pr#12"], ["input", "issue#9"], ["decision", "pr#12"]] as const) {
      const t = await asked();
      expect(tasks.recordStop(t.id, { ...WAITING, reason, conditions: [{ key, value: "done", met: false }] }).ok).toBe(true);
      wrongKeys.push(t.id);
    }
    // the same Task with nothing that moves it is woken, so the cases above are left for their own reason
    const plain = await asked();
    expect((await sweep()).sort()).toEqual([newer.id, plain.id, retried.id, ...wrongKeys].sort());
  });

  test("a request with PBIs: a Task told to carry out an answer is woken until its ## 結果; the Task that made the PBIs is not", async () => {
    storeBacklog([issue(20, { labels: ["type:request"], body: "## 派生 PBI\n- #5" })]);
    const asked = now() - 1000;
    askStoredDecision(db, SOURCE, 20, "\n**問い**: どうするか", asked);
    answerStoredDecision(db, SOURCE, 20, "PBI を足す", now(), { question: { at: new Date(asked).toISOString() }, screen: true, heads: {} });
    const stage = { issue: 20, action: "to-pbi" as const };
    // the to-pbi that made the PBIs ran after the same answer and was told nothing of it
    await stopped({ stage }, "done", buildStartPrompt({ number: 20, stage: "request" }, "to-pbi"));
    expect(await sweep()).toEqual([]);
    const carrying = await stopped({ stage }, "done", buildStartPrompt({ number: 20, stage: "derived" }, "to-pbi"));
    ctl.plays.push(turn(fence({ ...WAIT_ON_PR, id: "after" })));
    expect(await sweep()).toEqual([carrying.id]);
    await settle();
    const done = await stopped({ stage }, "done", buildStartPrompt({ number: 20, stage: "derived" }, "to-pbi"));
    commentStoredIssue(db, SOURCE, 20, "## 結果\n\n足した", now() + 1000);
    expect(await sweep()).not.toContain(done.id);
  });

  test("second stall goes to the person", async () => {
    storeBacklog();
    const t = await stopped({ stage: { issue: 5, action: "complete" } });
    expect(await sweep()).toEqual([t.id]);
    await settle();
    expect(sends).toHaveLength(1);
    // the woken turn ends again with no report
    ctl.plays.push(turn());
    await settle();
    expect(await sweep()).toEqual([]);
    const stops = db.listStopRecords([t.id]).filter((r) => r.op === STALLED_RESUME_OP);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.state).toBe("exhausted");
    expect(stops[0]!.reason).toBe("unknown");
    expect(stops[0]!.evidence).toContain("起こしても待ちが決まらなかった");
    expect(outcomeFromStops(db.listStopRecords([t.id]), false)).toBe("needs_action");
    expect(db.getTask(t.id)!.outcome).toBe("needs_action");
    // and the sweep does not write it again nor send
    expect(await sweep()).toEqual([]);
    expect(db.listStopRecords([t.id]).filter((r) => r.op === STALLED_RESUME_OP)).toHaveLength(1);
    expect(sends).toHaveLength(1);
  });

  test("second stall goes to the person: GET /api/asks shows it", async () => {
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: join(home, "daemon"), SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [adapter(sends, ctl)], { port: 0, selfdevChecks: false, dryRunRestart: true, gh: NO_GH });
    try {
      c.db.setSetting("settings", { judge: { enabled: false } });
      const t = c.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
      await waitFor(async () => c.db.getTask(t.id)!.status === "done");
      const job = c.db.insertJob({ kind: "local-ci", taskId: t.id, pr: 12, runner: null, cwd: home, startedAt: now(), repo: "", head: null, as: null, kinds: [] });
      c.db.finishJob(job.id, { status: "pass", exitCode: 0, summary: "", endedAt: now() });
      const look = () => wakeStalledTasks({ db: c.db, tasks: c.tasks, now: now(), settings: { stalledResume: true } });
      const asks = async () => ((await (await fetch(`http://127.0.0.1:${c.server.port}/api/asks`)).json()) as { asks: Array<{ task: { id: string } | null }> }).asks.filter((a) => a.task?.id === t.id);
      expect(await look()).toEqual([t.id]);
      await waitFor(async () => sends.length === 1 && c.db.getTask(t.id)!.status === "done");
      expect(await look()).toEqual([]);
      expect(sends).toHaveLength(1);
      const shown = await asks();
      expect(shown).toHaveLength(1);
      expect(JSON.stringify(shown[0])).toContain("起こしても待ちが決まらなかった");
    } finally {
      await c.stop();
    }
  });

  test("the person's reply after a second stall lets the Task be woken again", async () => {
    storeBacklog();
    const t = await stopped({ stage: { issue: 5, action: "complete" } });
    await sweep();
    await settle();
    ctl.plays.push(turn());
    await settle();
    await sweep();
    expect(sends).toHaveLength(1);
    // the person answers: a new turn that also ends without a report
    ctl.plays.push(turn());
    await tasks.send(t.id, "続けてください");
    await settle();
    expect(sends).toHaveLength(2);
    expect(await sweep()).toEqual([t.id]);
    await settle();
    expect(sends).toHaveLength(3);
    expect(sends[2]).toStartWith(STALLED_RESUME_HEAD);
    // that turn stalls too: the person is asked again, the answer to the earlier stop does not count for this one
    expect(db.getTask(t.id)!.outcome).not.toBe("needs_action");
    expect(await sweep()).toEqual([]);
    expect(db.getTask(t.id)!.outcome).toBe("needs_action");
    expect(new Set(db.listStopRecords([t.id]).filter((r) => r.op === STALLED_RESUME_OP).map((r) => r.id)).size).toBe(2);
  });

  test("a woken turn whose wait is over without a new turn is woken again, not handed to the person", async () => {
    // a stage Task gets no turn when the Issue it waited on closes, and none when the person's answer comes on an Issue
    for (const reason of ["depends", "decision"] as const) {
      storeBacklog([issue(9)]);
      const t = await stopped({ stage: { issue: 5, action: "complete" } });
      ctl.plays.push(turn(fence({ ...WAIT_ON_PR, reason, conditions: [{ key: "issue#9", value: "closed", met: false }] })));
      expect(await sweep()).toEqual([t.id]);
      await settle();
      expect(await sweep()).toEqual([]);
      storeBacklog([issue(9, { state: "CLOSED" })]);
      await resumeDepends({ db, tasks, workspaceId: "ws_app", now: now() });
      expect(db.lastUserMessage(t.id)!.text).toContain(STALLED_RESUME_HEAD); // no turn came
      expect([reason, await sweep()]).toEqual([reason, [t.id]]);
      await settle();
      // this turn records nothing: now the person is asked
      expect(await sweep()).toEqual([]);
      expect(db.listStopRecords([t.id]).filter((r) => r.op === STALLED_RESUME_OP)).toHaveLength(1);
    }
    // a woken turn that reports a wait nothing moves (resolved with its condition unmet) has not decided its wait
    storeBacklog();
    const t = await stopped({ stage: { issue: 5, action: "complete" } });
    ctl.plays.push(turn(fence({ ...WAIT_ON_PR, state: "resolved" })));
    expect(await sweep()).toEqual([t.id]);
    await settle();
    expect(await sweep()).toEqual([]);
    expect(db.getTask(t.id)!.outcome).toBe("needs_action");
  });

  describe("a woken turn that decided no wait: the person is asked, not the Task woken again", () => {
    const depends = (key: string, value = "done", over: Partial<StopReport> = {}) => fence({ ...WAIT_ON_PR, conditions: [{ key, value, met: false }], ...over });
    const resume = () => resumeDepends({ db, tasks, workspaceId: "ws_app", now: now() });
    const gaveUp = (t: Task) => db.listStopRecords([t.id]).filter((r) => r.op === STALLED_RESUME_OP).length;
    const closed = (n: number) => ({ ...issue(n, { state: "CLOSED" }), remote: { ...issue(n, { state: "CLOSED" }).remote, closedAt: iso(T0) } }) as BacklogSnapshotEntry;
    const endedJob = (taskId: string) => {
      const j = db.insertJob({ kind: "local-ci", taskId, pr: 0, runner: null, cwd: home, startedAt: T0, repo: "", head: null, as: null, kinds: [] });
      db.finishJob(j.id, { status: "pass", exitCode: 0, summary: "", endedAt: T0 });
      return j.id;
    };
    const wake = async (reply: (t: Task) => string | undefined) => {
      const t = await stopped({ stage: { issue: 5, action: "complete" } });
      ctl.plays.push(turn(reply(t)));
      expect(await sweep()).toEqual([t.id]);
      await settle();
      return t;
    };

    // over before the woken turn began: what it names was not going to wake it
    for (const [name, reply] of [
      ["a closed Issue", () => depends("issue#9")],
      ["a question on a closed Issue", () => depends("issue#9", "answer", { reason: "decision" })],
      ["a job that ended", (t: Task) => depends(`job#${endedJob(t.id)}`)],
      ["a date that passed", () => depends("after", "2026-12-01T00:00:00Z")],
    ] as Array<[string, (t: Task) => string]>) {
      test(`it waits on ${name}`, async () => {
        storeBacklog([closed(9)]);
        const t = await wake(reply);
        await resume(); // the app closes the wait, with a turn of its own for a job and a date
        await settle();
        expect(await sweep()).toEqual([]);
        expect(gaveUp(t)).toBe(1);
      });
    }

    test("it names again a wait it waited on before", async () => {
      // no closing time is stored, so the first one counts; the second does not
      storeBacklog([issue(9)]);
      const t = await wake(() => depends("issue#9"));
      storeBacklog([issue(9, { state: "CLOSED" })]);
      await resume();
      ctl.plays.push(turn(depends("issue#9")));
      expect(await sweep()).toEqual([t.id]);
      await settle();
      await resume();
      expect(await sweep()).toEqual([]);
      expect(gaveUp(t)).toBe(1);
    });

    test("it withdraws its wait in the same turn", async () => {
      storeBacklog();
      const t = await wake(() => `${depends("pr#12")}\n\n${depends("pr#12", "open", { state: "resolved" })}\n`);
      expect(db.listStopRecords([t.id]).map((r) => r.state)).toEqual(["waiting", "resolved"]);
      expect(await sweep()).toEqual([]);
      expect(gaveUp(t)).toBe(1);
    });

    test("it is continued by the daemon after a cut", async () => {
      storeBacklog();
      const t = await wake(() => undefined);
      await tasks.send(t.id, STOP_RESUME_PROMPT, { daemon: true });
      await settle();
      expect(await sweep()).toEqual([]);
      expect(gaveUp(t)).toBe(1);
    });
  });

  test("a report nothing moved, then the same wait reported as it should be, is a wait decided", async () => {
    storeBacklog([issue(9)]);
    const t = await stopped({ stage: { issue: 5, action: "complete" } }, fence({ ...WAIT_ON_PR, conditions: [{ key: "issue#9", value: "closed", met: false }], state: "resolved" }));
    ctl.plays.push(turn(fence({ ...WAIT_ON_PR, conditions: [{ key: "issue#9", value: "closed", met: false }] })));
    expect(await sweep()).toEqual([t.id]);
    await settle();
    storeBacklog([issue(9, { state: "CLOSED" })]);
    await resumeDepends({ db, tasks, workspaceId: "ws_app", now: now() });
    expect(await sweep()).toEqual([t.id]);
  });

  test("the person wrote after the wake: the next stall is a new one", async () => {
    storeBacklog();
    const t = await stopped({ stage: { issue: 5, action: "complete" } });
    expect(await sweep()).toEqual([t.id]);
    await settle();
    await tasks.send(t.id, "続けてください");
    await settle();
    expect(await sweep()).toEqual([t.id]);
  });

  test("a person's message that quotes the wake line is not a wake", async () => {
    storeBacklog();
    const t = await stopped({ stage: { issue: 5, action: "complete" } });
    await tasks.send(t.id, `これは何ですか: ${STALLED_RESUME_HEAD}`);
    await settle();
    expect(await sweep()).toEqual([t.id]);
  });

  test("a send that fails leaves no line saying it went on, and the next sweep sends again", async () => {
    storeBacklog();
    const t = await stopped({ stage: { issue: 5, action: "complete" } });
    ctl.failSend = true;
    expect(await sweep()).toEqual([]);
    await settle();
    expect(sends).toEqual([]);
    expect(db.listEvents(t.id).some((e) => e.ev.t === "status" && e.ev.text === STALLED_RESUME_MARK)).toBe(false);
    expect(db.listStopRecords([t.id]).filter((r) => r.op === STALLED_RESUME_OP)).toEqual([]);
    expect(await sweep()).toEqual([t.id]);
    await settle();
    expect(sends).toHaveLength(1);
  });

  test("off: with the setting off no Task is sent to and nothing is recorded", async () => {
    storeBacklog();
    const t = await stopped({ stage: { issue: 5, action: "complete" } });
    expect(await sweep(false)).toEqual([]);
    await settle();
    expect(sends).toEqual([]);
    expect(db.listStopRecords([t.id])).toEqual([]);
    expect(Settings.parse({}).stalledResume).toBe(true);
  });

  test("the window is a week: an older Task is not looked at", async () => {
    storeBacklog();
    await stopped({ stage: { issue: 5, action: "complete" } });
    expect(await wakeStalledTasks({ db, tasks, now: now() + STOP_WAITS_MS + 60_000, settings: { stalledResume: true } })).toEqual([]);
    expect(sends).toEqual([]);
  });
});
