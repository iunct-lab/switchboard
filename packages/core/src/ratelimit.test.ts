import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, RunnerAdapter, RunnerId, RunnerSession, StartOptions, Task } from "@switchboard/protocol";
import { abortOrphanedTasks, Db } from "./db.ts";
import { STOP_NOTE } from "./evals.ts";
import { consecutiveStops, lastStopWasDaemon, MAX_STOP_RESUMES, RESUME_CAP_STOP, STOP_RESUME_PROMPT } from "./interrupted.ts";
import { asksFromTasks } from "./asks.ts";
import { FALLBACK_DELAY_MS, GITHUB_NOTE, GITHUB_RESUME_PROMPT, GITHUB_WINDOW_MS, LATE_RETRY_MS, MAX_CONSECUTIVE_STOPS, MAX_FALLBACK_DELAY_MS, PAST_GRACE_MS, PROBE_AFTER_MS, RESUME_MARGIN_MS, RESUME_PROMPT, RateLimitResumer, type ResumeTunables, detectLimitStop, fallbackNote, fallbackRunner, fmtTime, githubLimitHit, isLimitText, jobsAtLimit, parseResetBanner, planResumeAt, resetFromQuota, usesGraphql } from "./ratelimit.ts";
import { parseStopReport, reduceStops, REPORT_LANGUAGE_LINE } from "./stops.ts";
import { ResumeSupersededError } from "./tasks/state.ts";
import { TaskManager } from "./tasks/manager.ts";
import { AUTO_RESUME_HEAD } from "./evals.ts";
import { assertRecordings, recordingText, skipRecordings } from "../../../scripts/recordings.ts";

// Fixed example: a Wednesday night stop over the 5-hour quota, resetting the next morning in Tokyo.
const BANNER = "You've hit your session limit · resets 4:10am (Asia/Tokyo)";
const STOP_TS = Date.parse("2026-09-09T14:30:00Z"); // 23:30 JST, a Wednesday
const RESETS_AT = 1788981000; // 2026-09-09T19:10:00Z = 04:10 JST
const WEEK_RESET = 1789344000; // 2026-09-14T00:00:00Z
const QUOTA: AgentEvent = { t: "quota", runner: "claude", windows: { five_hour: { utilization: 1.02, resetsAt: RESETS_AT }, seven_day: { utilization: 0.3, resetsAt: WEEK_RESET } }, status: "rejected", limitType: "five_hour" };
const LIMIT_TURN: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" }, QUOTA, { t: "message.delta", role: "assistant", text: BANNER }, { t: "session.end", status: "error", summary: BANNER }];
const OK_TURN: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" }, { t: "message.delta", role: "assistant", text: "done" }, { t: "session.end", status: "ok", summary: "done" }];

describe("rate limit: recognising the stop and its reset time", () => {
  test("Claude's banner and API rate-limit errors count; look-alikes and ordinary errors do not; Codex on wording only", () => {
    expect(isLimitText("claude", BANNER)).toBe(true);
    expect(isLimitText("claude", "You've hit your limit · resets 4pm")).toBe(true);
    expect(isLimitText("claude", 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"..."}}')).toBe(true);
    expect(isLimitText("claude", "Rate limited, try again later")).toBe(true);
    for (const notIt of ["runner exited (1)", "Cannot read properties of undefined", "at file:///cli.js:429:17", "Fixed #429", "Reached max turns (429)", "Context limit reached", "Bash tool output limit reached", "generate_limits failed", "error_max_turns"]) {
      expect(isLimitText("claude", notIt)).toBe(false);
    }
    expect(isLimitText("claude", undefined)).toBe(false);
    expect(isLimitText("codex", "You've reached your usage limit. Try again later.")).toBe(true);
    expect(isLimitText("codex", "stream disconnected before completion")).toBe(false);
    expect(isLimitText("codex", "disk quota exceeded")).toBe(false);
    expect(isLimitText("custom:sample", "rate limit")).toBe(false); // no subscription window to wait for
  });

  test("banner wall clock: next occurrence in the named zone (daemon's zone otherwise); just passed = that past moment (lifted late), long passed = tomorrow; 12am/12pm; 24 h", () => {
    expect(parseResetBanner(BANNER, STOP_TS)).toBe(RESETS_AT * 1000);
    // 04:11:30 JST: the reset passed 90 s ago and the runner still refused → the same (past) moment, not tomorrow
    expect(parseResetBanner(BANNER, RESETS_AT * 1000 + 90_000)).toBe(RESETS_AT * 1000);
    // 11:00 JST: 04:10 is beyond the grace → tomorrow
    expect(parseResetBanner(BANNER, RESETS_AT * 1000 + PAST_GRACE_MS + 1000)).toBe(RESETS_AT * 1000 + 24 * 3600 * 1000);
    // pm, other zone, DST-aware (New York in September is UTC−4)
    expect(parseResetBanner("You've hit your usage limit · resets 4pm (America/New_York)", Date.parse("2026-09-09T12:00:00Z"))).toBe(Date.parse("2026-09-09T20:00:00Z"));
    expect(parseResetBanner("resets 12am (UTC)", Date.parse("2026-09-09T12:00:00Z"))).toBe(Date.parse("2026-09-10T00:00:00Z"));
    expect(parseResetBanner("resets 12:30pm (UTC)", Date.parse("2026-09-09T12:00:00Z"))).toBe(Date.parse("2026-09-09T12:30:00Z"));
    expect(parseResetBanner("limit reached, resets at 16:10 (UTC)", Date.parse("2026-09-09T12:00:00Z"))).toBe(Date.parse("2026-09-09T16:10:00Z"));
    const noZone = parseResetBanner("resets 4:10am (Mars/Olympus)", STOP_TS);
    expect(noZone).toBeGreaterThan(STOP_TS - PAST_GRACE_MS);
    expect(noZone! - STOP_TS).toBeLessThanOrEqual(24 * 3600 * 1000);
    expect(parseResetBanner("no time here", STOP_TS)).toBeUndefined();
    expect(parseResetBanner("resets 25:00 (UTC)", STOP_TS)).toBeUndefined();
  });

  test("banner variants read best-effort: 'in N hours/minutes', a dated reset, a weekday reset (unverified wording)", () => {
    const now = Date.parse("2026-09-09T12:00:00Z"); // Wednesday
    expect(parseResetBanner("You've hit your weekly limit · resets in 3 hours", now)).toBe(now + 3 * 3600_000);
    expect(parseResetBanner("resets in 45 minutes", now)).toBe(now + 45 * 60_000);
    expect(parseResetBanner("resets in 1 hour 30 min", now)).toBe(now + 90 * 60_000);
    expect(parseResetBanner("resets Sep 15 at 4am (UTC)", now)).toBe(Date.parse("2026-09-15T04:00:00Z"));
    expect(parseResetBanner("resets on September 15, 2026 at 4:30pm (UTC)", now)).toBe(Date.parse("2026-09-15T16:30:00Z"));
    expect(parseResetBanner("resets Jan 2 at 1am (UTC)", Date.parse("2026-12-30T12:00:00Z"))).toBe(Date.parse("2027-01-02T01:00:00Z")); // year rolls over
    expect(parseResetBanner("resets Tue 4am (UTC)", now)).toBe(Date.parse("2026-09-15T04:00:00Z"));
    expect(parseResetBanner("resets Wed 4am (UTC)", now)).toBe(Date.parse("2026-09-16T04:00:00Z")); // today's 04:00 is 8 h past → next week
    expect(parseResetBanner("resets Wed 11:30am (UTC)", now)).toBe(Date.parse("2026-09-09T11:30:00Z")); // 30 min past → lifted late
  });

  test("quota: the window the runner names wins when used up, else the earliest used-up one; < 100 % or long past is not it; recently past counts", () => {
    const now = STOP_TS;
    const five = { window: "five_hour", utilization: 1.02, resetsAt: RESETS_AT };
    const week = { window: "seven_day", utilization: 1.0, resetsAt: WEEK_RESET };
    expect(resetFromQuota([five, { window: "seven_day", utilization: 0.3, resetsAt: WEEK_RESET }], now)?.at).toBe(RESETS_AT * 1000);
    expect(resetFromQuota([{ window: "five_hour", utilization: 0.78, resetsAt: RESETS_AT }], now)?.at).toBeUndefined();
    expect(resetFromQuota([five, { window: "seven_day", utilization: 0.995, resetsAt: WEEK_RESET }], now)?.at).toBe(RESETS_AT * 1000); // 99.5 % is not used up
    expect(resetFromQuota([five, week], now)?.at).toBe(RESETS_AT * 1000); // both used up, none named → the earlier reset
    expect(resetFromQuota([five, week], now, "seven_day")?.at).toBe(WEEK_RESET * 1000); // the runner says the weekly one binds
    expect(resetFromQuota([five, week], now, "seven_day")?.window).toBe("seven_day"); // with the window's name
    expect(resetFromQuota([five, week], now, "five_hour")?.at).toBe(RESETS_AT * 1000);
    expect(resetFromQuota([{ ...five, utilization: 0.5 }, week], now, "five_hour")?.at).toBe(WEEK_RESET * 1000); // named but not used up → the other
    expect(resetFromQuota([{ window: "five_hour", utilization: 1, resetsAt: Math.floor(now / 1000) - 60 }], now)?.at).toBe((Math.floor(now / 1000) - 60) * 1000); // a minute ago: lifted late
    expect(resetFromQuota([{ window: "five_hour", utilization: 1, resetsAt: Math.floor((now - PAST_GRACE_MS) / 1000) - 60 }], now)?.at).toBeUndefined(); // stale
    expect(resetFromQuota([{ window: "five_hour", utilization: 1, resetsAt: RESETS_AT * 1000 }], now)?.at).toBe(RESETS_AT * 1000); // ms accepted too
  });

  test("a model's own limit (Claude Code 2.1.325 'hit your Fable limit') is a stop; other model names too; its dated reset 'Nov 23, 11am (UTC)' is read", () => {
    const FABLE = "You've hit your Fable limit · resets Nov 23, 11am (UTC). Switch to another model, or wait for the limit to reset.";
    const stopAt = Date.parse("2026-11-17T18:16:57Z");
    const reset = Date.parse("2026-11-23T11:00:00Z");
    expect(isLimitText("claude", FABLE)).toBe(true);
    expect(isLimitText("claude", "You've hit your Opus 5.5 limit · resets Nov 23, 11am (UTC)")).toBe(true);
    expect(isLimitText("claude", "You've hit your weekly limit")).toBe(true);
    expect(isLimitText("claude", "hit your own context window and the output limit")).toBe(false); // more than two words before "limit"
    expect(parseResetBanner(FABLE, stopAt)).toBe(reset);
    expect(parseResetBanner("resets Sep 15 at 4am (UTC)", Date.parse("2026-09-09T12:00:00Z"))).toBe(Date.parse("2026-09-15T04:00:00Z")); // the older dated form still reads
    expect(parseResetBanner("resets Nov 23, 2026.", stopAt)).toBeUndefined(); // a year with no time is not read as a time ("20" of 2026)
    const q = [{ window: "seven_day_overage_included", utilization: 1, resetsAt: 1795431600 }];
    expect(detectLimitStop("claude", [FABLE], q, stopAt, "seven_day_overage_included")).toEqual({ text: FABLE, resetsAt: 1795431600 * 1000, source: "quota", window: "seven_day_overage_included" });
    expect(detectLimitStop("claude", [FABLE], [], stopAt)).toEqual({ text: FABLE, resetsAt: reset, source: "banner" });
  });

  test("a resume of another wait or of an older stop counts its own background jobs; only a resume right after a limit stop takes that stop's jobs", () => {
    const start: AgentEvent = { t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/tmp" };
    const user = (text: string): AgentEvent => ({ t: "message.delta", role: "user", text });
    const limitLine: AgentEvent = { t: "status", text: "使用上限で停止: You've hit your Fable limit。11/23 20:01 に自動再開します" };
    const oldStop: AgentEvent[] = [{ t: "background", count: 2, jobs: ["A", "B"] }, user("go on"), start, { t: "session.end", status: "error", summary: "limit" }, limitLine];
    const laterRun: AgentEvent[] = [{ t: "background", count: 1, jobs: ["C"] }, user(STOP_RESUME_PROMPT), start, { t: "session.end", status: "error", summary: "limit" }, limitLine];
    // the old stop was resumed and a person went on; days later the daemon-stop resume hits the limit with C running
    expect(jobsAtLimit([...oldStop, user(RESUME_PROMPT), start, { t: "session.end", status: "ok", summary: "" }, user("next"), start, { t: "session.end", status: "ok", summary: "" }, ...laterRun])).toEqual(["C"]);
    expect(jobsAtLimit(laterRun)).toEqual(["C"]); // no stop before it at all
    // right after the stop (notification turns in between, no message): the resume takes the stop's jobs
    expect(jobsAtLimit([...oldStop, { t: "background", count: 0, jobs: [] }, start, { t: "session.end", status: "ok", summary: "" }, user(RESUME_PROMPT), start, { t: "session.end", status: "error", summary: "limit" }, limitLine])).toEqual(["A", "B"]);
  });

  test("detection prefers the quota's time over the banner's, then the banner, then none; the plan: margin after a future reset, short retry after a passed one, doubling fallback when unknown", () => {
    const q = [{ window: "five_hour", utilization: 1.02, resetsAt: RESETS_AT + 300 }];
    expect(detectLimitStop("claude", [BANNER], q, STOP_TS)).toEqual({ text: BANNER, resetsAt: (RESETS_AT + 300) * 1000, source: "quota", window: "five_hour" });
    expect(detectLimitStop("claude", [BANNER], [], STOP_TS)).toEqual({ text: BANNER, resetsAt: RESETS_AT * 1000, source: "banner" });
    expect(detectLimitStop("claude", ["runner exited (1)", "API Error: 429 rate_limit_error"], [], STOP_TS)).toEqual({ text: "API Error: 429 rate_limit_error", source: "none" });
    expect(detectLimitStop("claude", ["runner exited (1)"], q, STOP_TS)).toBeUndefined(); // a used-up quota alone is not a stop
    expect(planResumeAt({ text: BANNER, resetsAt: RESETS_AT * 1000, source: "banner" }, STOP_TS)).toBe(RESETS_AT * 1000 + RESUME_MARGIN_MS);
    expect(planResumeAt({ text: BANNER, resetsAt: STOP_TS - 5000, source: "banner" }, STOP_TS)).toBe(STOP_TS + LATE_RETRY_MS); // passed: the window lifted late
    expect(planResumeAt({ text: BANNER, source: "none" }, STOP_TS)).toBe(STOP_TS + FALLBACK_DELAY_MS);
    expect(planResumeAt({ text: BANNER, source: "none" }, STOP_TS, 3)).toBe(STOP_TS + 4 * FALLBACK_DELAY_MS);
    expect(planResumeAt({ text: BANNER, source: "none" }, STOP_TS, 8)).toBe(STOP_TS + MAX_FALLBACK_DELAY_MS);
  });
});

/** A runner whose turns are scripted per start/send (the last script repeats); records what it was asked; can be made to refuse a send. */
function fakeAdapter(turns: AgentEvent[][], starts: StartOptions[], sends: string[], ctl: { failSend?: boolean; failStart?: boolean } = {}): RunnerAdapter {
  let n = 0;
  return {
    id: "claude",
    async detect() {
      return { available: true };
    },
    start(opts, emit) {
      if (ctl.failStart) {
        ctl.failStart = false;
        throw new Error("process did not start");
      }
      starts.push(opts);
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

describe("rate limit: a judgement that could not be made is not a usage limit", () => {
  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/auto-check-unchecked.jsonl"))("the turn's summary of auto-check-unchecked.jsonl (Claude Code 2.1.340) is not read as a limit", () => {
    assertRecordings("packages/adapters/claude/fixtures/auto-check-unchecked.jsonl");
    const result = recordingText("packages/adapters/claude/fixtures/auto-check-unchecked.jsonl").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.type === "result");
    expect(detectLimitStop("claude", [result.result], [], STOP_TS)).toBeUndefined();
  });
});

describe("rate limit: RateLimitResumer", () => {
  let home: string;
  let db: Db;
  let tasks: TaskManager;
  let starts: StartOptions[];
  let sends: string[];
  let broadcasts: unknown[];
  let now: number;
  let enabled: boolean;
  let resumer: RateLimitResumer;
  const ctl: { failSend?: boolean; failStart?: boolean } = {};
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const statuses = (id: string) => db.listEvents(id).map((e) => e.ev).filter((e): e is Extract<AgentEvent, { t: "status" }> => e.t === "status").map((e) => e.text);

  const boot = (turns: AgentEvent[][]) => {
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter(turns, starts, sends, ctl)]]), (m) => broadcasts.push(m), { idleMs: -1 });
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now });
    resumer.start(3_600_000); // the ticker is driven by hand here
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sb-ratelimit-"));
    db = new Db(join(home, "db.sqlite"));
    starts = [];
    sends = [];
    broadcasts = [];
    now = STOP_TS;
    enabled = true;
    ctl.failSend = false;
    ctl.failStart = false;
  });
  afterEach(async () => {
    resumer.stop();
    await tasks.shutdown();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("starts a deferred task: not before its time; once, as the first turn, after it; off = waits, 今すぐ再開 starts; cancel = never starts", async () => {
    boot([OK_TURN]);
    const at = now + 3_600_000;
    const mk = (title: string) => tasks.create({ cwd: home, title, prompt: "go", runner: "claude" }, undefined, undefined, { deferUntil: at });
    const t = mk("t");
    // made without a runner: idle, the plan and the held prompt on the row
    let cur = db.getTask(t.id)!;
    expect([starts.length, cur.status, cur.resumeAt, cur.resumeReason, cur.deferredPrompt]).toEqual([0, "idle", at, "start", "go"]);
    expect(await resumer.tick()).toEqual([]); // before its time
    expect(starts.length).toBe(0);
    now = at;
    enabled = false;
    expect(await resumer.tick()).toEqual([]); // setting off: waits
    expect(starts.length).toBe(0);
    enabled = true;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(starts.map((o) => o.prompt)).toEqual(["go"]); // the first turn, no session to resume
    expect(starts[0]?.resumeSessionId).toBeUndefined();
    cur = db.getTask(t.id)!;
    expect([cur.resumeAt, cur.resumeReason, cur.deferredPrompt, cur.status]).toEqual([null, null, null, "done"]);
    expect(await resumer.tick()).toEqual([]); // once
    expect(starts.length).toBe(1);
    // with the setting off, 今すぐ再開 starts it without waiting
    enabled = false;
    const u = mk("u");
    await resumer.resumeNow(u.id);
    await settle();
    expect(starts.length).toBe(2);
    expect(starts[1]?.prompt).toBe("go");
    expect(db.getTask(u.id)!.deferredPrompt).toBeNull();
    // cancel: never starts, the prompt goes, one line says so
    enabled = true;
    const v = mk("v");
    resumer.cancel(v.id);
    cur = db.getTask(v.id)!;
    expect([cur.resumeAt, cur.resumeReason, cur.deferredPrompt]).toEqual([null, null, null]);
    expect(statuses(v.id).at(-1)).toBe("開始を取り消しました（この Task は始まりません）");
    now = at + 1;
    expect(await resumer.tick()).toEqual([]);
    expect(starts.length).toBe(2);
  });

  test("a deferred start refused before its runner starts keeps the plan and the prompt, and tries again after the retry setting", async () => {
    boot([OK_TURN]);
    const at = now + 3_600_000;
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" }, undefined, undefined, { deferUntil: at });
    const send = tasks.send.bind(tasks);
    tasks.send = async () => { throw new Error("a Terminal holds the folder"); };
    // 今すぐ再開: the error goes to the person, the plan stays as it was
    await expect(resumer.resumeNow(t.id)).rejects.toThrow("a Terminal holds the folder");
    let cur = db.getTask(t.id)!;
    expect([cur.resumeAt, cur.resumeReason, cur.deferredPrompt, cur.status]).toEqual([at, "start", "go", "idle"]);
    // the due tick: refused, tried again FALLBACK_DELAY_MS later with a line
    now = at;
    expect(await resumer.tick()).toEqual([]);
    cur = db.getTask(t.id)!;
    expect([cur.resumeAt, cur.resumeReason, cur.deferredPrompt]).toEqual([at + FALLBACK_DELAY_MS, "start", "go"]);
    expect(statuses(t.id).at(-1)).toContain("開始できませんでした: a Terminal holds the folder");
    expect(await resumer.tick()).toEqual([]); // not on every tick
    tasks.send = send;
    now = at + FALLBACK_DELAY_MS;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(starts.map((o) => o.prompt)).toEqual(["go"]);
    expect(db.getTask(t.id)!.deferredPrompt).toBeNull();
  });

  test("a limit stop records resumeAt from the turn's quota (+ margin) and a note; the due tick sends the resume prompt on the same session; the setting off only records", async () => {
    boot([LIMIT_TURN, OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    let cur = db.getTask(t.id)!;
    expect(cur.status).toBe("error");
    expect(cur.resumeAt).toBe(RESETS_AT * 1000 + RESUME_MARGIN_MS);
    expect(statuses(t.id).at(-1)).toContain(`${fmtTime(cur.resumeAt!, now)} に自動再開します`); // 04:11 JST
    expect(statuses(t.id).at(-1)).toContain("quota");
    expect(broadcasts.some((m) => (m as { type: string; task?: { resumeAt: number | null } }).type === "task.updated" && (m as { task: { resumeAt: number | null } }).task.resumeAt === cur.resumeAt)).toBe(true);
    // not due yet
    expect(await resumer.tick()).toEqual([]);
    expect(sends).toEqual([]);
    // due, but the setting is off: nothing is sent, the plan stays
    now = cur.resumeAt! + 1;
    enabled = false;
    expect(await resumer.tick()).toEqual([]);
    expect(db.getTask(t.id)!.resumeAt).toBe(cur.resumeAt);
    // switched on: the next tick sends the follow-up to the same session; resumeAt is cleared; the turn ends ok
    enabled = true;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(sends).toEqual([RESUME_PROMPT]); // the live process took it (idleMs -1 keeps it)
    cur = db.getTask(t.id)!;
    expect(cur.resumeAt).toBeNull();
    expect(cur.status).toBe("done");
    expect(await resumer.tick()).toEqual([]); // nothing left
  });

  test("resume now answers the stops that show no grant: a stop showing a grant stays the person's question", async () => {
    boot([LIMIT_TURN, OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull();
    expect(tasks.recordStop(t.id, { id: "in", op: "choose", target: "name", reason: "input", evidence: "asked", safety: "before-effect", conditions: [], actions: [], state: "waiting" })).toMatchObject({ ok: true });
    expect(tasks.recordStop(t.id, { id: "pm", op: "git push", target: "origin", reason: "permission", evidence: "refused", safety: "before-effect", conditions: [], actions: [], state: "waiting", grant: "git push を origin の sb/x にすることだけ許可します" })).toMatchObject({ ok: true });
    await resumer.resumeNow(t.id);
    await settle();
    const last = (id: string) => db.listStopRecords([t.id]).filter((r) => r.id === `${t.id}/${id}`).at(-1)!;
    expect(last("in").answer?.ref).toStartWith("seq:");
    expect(last("pm").answer ?? null).toBeNull();
  });

  test("resume now with a note", async () => {
    boot([LIMIT_TURN, OK_TURN, LIMIT_TURN, OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    const at = db.getTask(t.id)!.resumeAt!;
    expect(at).not.toBeNull();
    await resumer.resumeNow(t.id, " Codex を待たずに進める \n");
    await settle();
    expect(sends).toEqual([`${RESUME_PROMPT}\n\nCodex を待たずに進める`]);
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    now = at + 1; // the old plan's time: no second resume
    expect(await resumer.tick()).toEqual([]);
    expect(sends.length).toBe(1);
    // blank note: the plain follow-up
    await tasks.send(t.id, "again"); // -> limit
    await settle();
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull();
    sends.length = 0;
    await resumer.resumeNow(t.id, "   ");
    await settle();
    expect(sends).toEqual([RESUME_PROMPT]);
    // a Task not started yet takes no note, and keeps its plan
    const u = tasks.create({ cwd: home, title: "u", prompt: "go", runner: "claude" }, undefined, undefined, { deferUntil: now + 3_600_000 });
    await expect(resumer.resumeNow(u.id, "extra")).rejects.toThrow("takes no note");
    expect(db.getTask(u.id)!.resumeReason).toBe("start");
    expect(db.getTask(u.id)!.deferredPrompt).toBe("go");
  });

  test("no free run slot: a due tick sends nothing and keeps resumeAt (one log line); once another Task ends, the next tick sends, once", async () => {
    const logs: string[] = [];
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter([LIMIT_TURN, OK_TURN], starts, sends, ctl)]]), (m) => broadcasts.push(m), { idleMs: -1, maxRunners: () => 1 });
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now, log: (m) => logs.push(m) });
    resumer.start(3_600_000);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    const due = db.getTask(t.id)!.resumeAt!;
    expect(db.getTask(t.id)!.status).toBe("error");
    // another Task takes the only slot
    const other = tasks.create({ cwd: home, title: "other", prompt: "hold", runner: "claude" });
    await settle(); // the fake ends its turn at once; the slot is held by the status below
    db.updateTask(other.id, { status: "running" });
    now = due + 1;
    expect(await resumer.tick()).toEqual([]);
    expect(await resumer.tick()).toEqual([]);
    expect(sends).toEqual([]);
    expect(db.getTask(t.id)!.resumeAt).toBe(due);
    expect(logs.filter((l) => l.includes("実行枠が空いていない"))).toHaveLength(2); // one line per tick
    expect(statuses(t.id).some((x) => x.includes("実行枠"))).toBe(false); // not a failure: no stop recorded
    db.updateTask(other.id, { status: "done" });
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(sends).toEqual([RESUME_PROMPT]);
  });

  test("実行枠待ち: 自動再開が待ち列に入っても失敗の記録は解決済みにならず、枠が空いて起動に失敗すれば再試行の予定に戻り、起動が通れば解決済みになる", async () => {
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter([LIMIT_TURN, OK_TURN], starts, sends, ctl)]]), (m) => broadcasts.push(m), { idleMs: -1, maxRunners: () => 1 });
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now, log: () => undefined });
    resumer.start(3_600_000);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    await tasks.releaseAndWait(t.id); // no process: a resume starts one, and that takes a slot
    now = db.getTask(t.id)!.resumeAt! + 1;
    ctl.failStart = true; // a first failure: the stop is on record and waiting
    expect(await resumer.tick()).toEqual([]);
    expect(tasks.stopOf(t.id, "resume-send")).toMatchObject({ state: "waiting" });
    now += LATE_RETRY_MS + 1;
    const other = tasks.create({ cwd: home, title: "other", prompt: "hold", runner: "claude" });
    await settle();
    db.updateTask(other.id, { status: "running" }); // the only slot is taken
    // the tick saw a free slot a moment before another turn took it: the turn goes to the queue (the race, made by hand)
    const queueResume = async () => {
      const real = tasks.freeSlots.bind(tasks);
      tasks.freeSlots = () => 1;
      try {
        expect(await resumer.tick()).toEqual([t.id]);
      } finally {
        tasks.freeSlots = real;
      }
    };
    await queueResume();
    expect(db.getTask(t.id)).toMatchObject({ status: "idle", resumeAt: null });
    expect(db.getTask(t.id)!.queuedAt).not.toBeNull();
    expect(db.isQueuedResume(t.id)).toBe(true);
    expect(tasks.stopOf(t.id, "resume-send")).toMatchObject({ state: "waiting", actions: expect.arrayContaining([expect.objectContaining({ what: "実行枠待ちに入れた" })]) });
    // a slot frees, the start throws: the resume is planned again, like a send that threw
    ctl.failStart = true;
    db.updateTask(other.id, { status: "done" });
    tasks.drain();
    expect(db.getTask(t.id)).toMatchObject({ status: "error", resumeAt: now + LATE_RETRY_MS, resumeReason: "limit" });
    expect(tasks.stopOf(t.id, "resume-send")).toMatchObject({ state: "waiting", conditions: [{ key: "resumeAt", met: false }] });
    expect(statuses(t.id).at(-1)).toContain("再試行します");
    // the retry waits in the queue again and starts: the stop is resolved only now
    now += LATE_RETRY_MS + 1;
    db.updateTask(other.id, { status: "running" });
    await queueResume();
    expect(tasks.stopOf(t.id, "resume-send")!.state).not.toBe("resolved");
    sends.length = 0;
    db.updateTask(other.id, { status: "done" });
    tasks.drain();
    await settle();
    expect(starts.at(-1)!.prompt).toBe(RESUME_PROMPT);
    expect(tasks.stopOf(t.id, "resume-send")).toMatchObject({ state: "resolved" });
  });

  test("実行枠待ち: 待ち列から始まる daemon のターンの起動の失敗は、自動再開の再試行にしない", async () => {
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter([OK_TURN], starts, sends, ctl)]]), (m) => broadcasts.push(m), { idleMs: -1, maxRunners: () => 1 });
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now, log: () => undefined });
    resumer.start(3_600_000);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    await tasks.releaseAndWait(t.id);
    const other = tasks.create({ cwd: home, title: "other", prompt: "hold", runner: "claude" });
    await settle();
    db.updateTask(other.id, { status: "running" }); // the only slot is taken
    await tasks.send(t.id, "job done", { daemon: true });
    expect(db.isQueuedResume(t.id)).toBe(true);
    ctl.failStart = true;
    db.updateTask(other.id, { status: "done" });
    tasks.drain();
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    expect(tasks.stopOf(t.id, "resume-send")).toBeFalsy();
  });

  test("実行枠待ち: 保留の経路で待ち列に入り、送る途中で起動に失敗した自動再開は解決済みにせず再試行の予定に戻す", async () => {
    let holdOnce = false;
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter([LIMIT_TURN, OK_TURN], starts, sends, ctl)]]), (m) => broadcasts.push(m), {
      idleMs: -1,
      maxRunners: () => 1,
      // the hold is on when the send looks, and lifted by the time the queue is drained (it lifted while the process closed)
      admissionHold: () => (holdOnce ? ((holdOnce = false), { wait: "昇格のため待機", detail: "test" }) : null),
    });
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now, log: () => undefined });
    resumer.start(3_600_000);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    now = db.getTask(t.id)!.resumeAt! + 1;
    holdOnce = true;
    ctl.failStart = true;
    // the tick saw no hold a moment before it came on (made by hand, as in the test above)
    const real = tasks.freeSlots.bind(tasks);
    tasks.freeSlots = () => 1;
    try {
      await resumer.tick();
    } finally {
      tasks.freeSlots = real;
    }
    await settle();
    expect(holdOnce).toBe(false); // the send went through the hold path
    expect(db.getTask(t.id)).toMatchObject({ resumeAt: now + LATE_RETRY_MS, resumeReason: "limit" });
    expect(tasks.stopOf(t.id, "resume-send")).toMatchObject({ state: "waiting" });
  });

  test("no free run slot: two Tasks due and one slot — a tick sends one, the other waits for the next tick", async () => {
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter([LIMIT_TURN, LIMIT_TURN, [], OK_TURN], starts, sends, ctl)]]), (m) => broadcasts.push(m), { idleMs: -1, maxRunners: () => 1 });
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now, log: () => undefined });
    resumer.start(3_600_000);
    const a = tasks.create({ cwd: home, title: "a", prompt: "go", runner: "claude" });
    await settle();
    const b = tasks.create({ cwd: home, title: "b", prompt: "go", runner: "claude" });
    await settle();
    now = Math.max(db.getTask(a.id)!.resumeAt!, db.getTask(b.id)!.resumeAt!) + 1;
    const first = await resumer.tick(); // the first resumed turn ([] — no end) holds the only slot
    expect(first).toHaveLength(1);
    expect(sends).toEqual([RESUME_PROMPT]);
    const rest = [a.id, b.id].filter((id) => id !== first[0]);
    expect(db.getTask(rest[0]!)!.resumeAt).not.toBeNull();
    await settle();
    expect(await resumer.tick()).toEqual([]); // the first one's turn is still running
    db.updateTask(first[0]!, { status: "done" }); // its turn ends: the slot is free again
    expect(await resumer.tick()).toEqual(rest);
    await settle();
    expect(sends).toEqual([RESUME_PROMPT, RESUME_PROMPT]);
  });

  test("lifted early: a report under 100% after the stop resumes on the next tick; a report from before the stop does not", async () => {
    boot([LIMIT_TURN, OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    let cur = db.getTask(t.id)!;
    expect(cur.resumeAt).toBe(RESETS_AT * 1000 + RESUME_MARGIN_MS);
    expect(cur.resumeWindow).toBe("five_hour"); // the window that stopped it, and when
    expect(cur.resumeSince).toBe(STOP_TS);
    // a report from before the stop, and another window under 100 % after it: not the signal
    db.upsertQuota("claude", "five_hour", 0.4, RESETS_AT, STOP_TS - 1000);
    db.upsertQuota("claude", "seven_day", 0.3, WEEK_RESET, STOP_TS + 1000);
    now = STOP_TS + 60_000;
    expect(await resumer.tick()).toEqual([]);
    // the same window at 100 % after the stop: still used up
    db.upsertQuota("claude", "five_hour", 1, RESETS_AT, STOP_TS + 2000);
    expect(await resumer.tick()).toEqual([]);
    // under 100 % after the stop, but the setting is off: nothing is sent
    db.upsertQuota("claude", "five_hour", 0.4, RESETS_AT, STOP_TS + 3000);
    enabled = false;
    expect(await resumer.tick()).toEqual([]);
    // on, but the send fails for a passing reason: the 5-minute retry is not cut short by the same report
    enabled = true;
    ctl.failSend = true;
    expect(await resumer.tick()).toEqual([]);
    expect(db.getTask(t.id)!.resumeAt).toBe(now + LATE_RETRY_MS);
    now += 30_000;
    expect(await resumer.tick()).toEqual([]);
    // a report after the failed send: the next tick sends once, before the planned time, and says why
    db.upsertQuota("claude", "five_hour", 0.4, RESETS_AT, now + 1);
    now += 30_000;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(sends).toEqual([RESUME_PROMPT]);
    expect(statuses(t.id).filter((x) => x.includes("より早く戻った"))).toHaveLength(2); // the failed try and the sent one
    expect(statuses(t.id).at(-1)).toBe(`使用上限が予定（${fmtTime(now - 30_000 + LATE_RETRY_MS, now)}）より早く戻ったと報告があったので再開します`);
    cur = db.getTask(t.id)!;
    expect([cur.resumeAt, cur.resumeWindow, cur.resumeSince]).toEqual([null, null, null]);
    expect(await resumer.tick()).toEqual([]);
    // Codex's limit is out of scope (its detection is unverified): the same report leaves its wait alone
    db.insertTask({ ...db.getTask(t.id)!, id: "t_codex", runner: "codex", status: "error", outcome: "unknown", resumeAt: now + 3_600_000, resumeReason: "limit", resumeWindow: "five_hour", resumeSince: now - 1 });
    db.upsertQuota("codex", "five_hour", 0.4, RESETS_AT, now);
    expect(await resumer.tick()).toEqual([]);
    expect(db.getTask("t_codex")!.resumeAt).toBe(now + 3_600_000); // not tried (a try would fail here and move it)
    expect(statuses("t_codex")).toEqual([]);
  });

  test("probe: a wait over 6 h tries once at 6 h; refused, it goes back to the reset + 60 s and does not count toward maxLimitStops", async () => {
    const weekReset = Math.floor(STOP_TS / 1000) + 5 * 24 * 3600; // the 7-day window, 5 days away
    const weekly: AgentEvent = { t: "quota", runner: "claude", windows: { five_hour: { utilization: 0.1, resetsAt: RESETS_AT }, seven_day: { utilization: 1.01, resetsAt: weekReset } }, status: "rejected", limitType: "seven_day" };
    const weekTurn: AgentEvent[] = [LIMIT_TURN[0]!, weekly, LIMIT_TURN[2]!, LIMIT_TURN[3]!];
    boot([weekTurn, weekTurn, OK_TURN]);
    // one stop in a row is the cap: a counted refusal of the probe would give up
    resumer.stop();
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now, tunables: () => ({ retryDelayMs: FALLBACK_DELAY_MS, retryMaxDelayMs: MAX_FALLBACK_DELAY_MS, maxLimitStops: 1, resumePrompt: "続けて" }) });
    resumer.start(3_600_000);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    const planned = weekReset * 1000 + RESUME_MARGIN_MS;
    let cur = db.getTask(t.id)!;
    expect([cur.resumeAt, cur.resumePlannedAt]).toEqual([STOP_TS + PROBE_AFTER_MS, planned]);
    expect(statuses(t.id).at(-1)).toContain(`${fmtTime(STOP_TS + PROBE_AFTER_MS, now)} に 1 回試し、だめなら ${fmtTime(planned, now)} に自動再開します`);
    now = STOP_TS + PROBE_AFTER_MS - 1;
    expect(await resumer.tick()).toEqual([]);
    // at 6 h: one try; the runner refuses again
    now = STOP_TS + PROBE_AFTER_MS;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(sends).toEqual([`${AUTO_RESUME_HEAD} 続けて`]);
    cur = db.getTask(t.id)!;
    expect([cur.resumeAt, cur.resumePlannedAt]).toEqual([planned, null]); // back to the reset + 60 s, no second try
    expect(statuses(t.id).at(-1)).toContain(`試しは使用上限で断られました。元の予定の ${fmtTime(planned, now)} に自動再開します`);
    expect(statuses(t.id).join("\n")).not.toContain("これ以上は再開しません"); // the probe did not use up maxLimitStops
    // the planned time: sent, and the turn goes on
    now = planned;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(sends).toHaveLength(2);
    expect(db.getTask(t.id)!.status).toBe("done");
  });

  test("probe: an early report during a wait with a try names the reset, and a refusal goes back to it", async () => {
    const weekReset = Math.floor(STOP_TS / 1000) + 5 * 24 * 3600;
    const weekly: AgentEvent = { t: "quota", runner: "claude", windows: { seven_day: { utilization: 1.01, resetsAt: weekReset } }, status: "rejected", limitType: "seven_day" };
    const weekTurn: AgentEvent[] = [LIMIT_TURN[0]!, weekly, LIMIT_TURN[2]!, LIMIT_TURN[3]!];
    boot([weekTurn, weekTurn]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    const planned = weekReset * 1000 + RESUME_MARGIN_MS;
    db.upsertQuota("claude", "seven_day", 0.4, weekReset, STOP_TS + 1000);
    now = STOP_TS + 60_000;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(statuses(t.id)).toContain(`使用上限が予定（${fmtTime(planned, now)}）より早く戻ったと報告があったので再開します`);
    expect(db.getTask(t.id)!).toMatchObject({ resumeAt: planned, resumePlannedAt: null });
  });

  test("probe: a wait of 6 h or less, with auto-resume off, or on Codex, plans the reset as before", async () => {
    const weekReset = Math.floor(STOP_TS / 1000) + 5 * 24 * 3600;
    const weekly: AgentEvent = { t: "quota", runner: "claude", windows: { seven_day: { utilization: 1.01, resetsAt: weekReset } }, status: "rejected", limitType: "seven_day" };
    boot([LIMIT_TURN, [LIMIT_TURN[0]!, weekly, LIMIT_TURN[2]!, LIMIT_TURN[3]!]]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" }); // the 5-hour window: 4 h 40 min away
    await settle();
    expect(db.getTask(t.id)!).toMatchObject({ resumeAt: RESETS_AT * 1000 + RESUME_MARGIN_MS, resumePlannedAt: null });
    enabled = false; // nothing would be sent at 6 h
    const t2 = tasks.create({ cwd: home, title: "t2", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t2.id)!).toMatchObject({ resumeAt: weekReset * 1000 + RESUME_MARGIN_MS, resumePlannedAt: null });
    // Codex: out of scope (its limit detection is unverified) — no try even with auto-resume on
    enabled = true;
    const codexTurn: AgentEvent[] = [{ t: "session.start", runner: "codex", runnerSessionId: "c-1", cwd: "/tmp" }, { t: "quota", runner: "codex", windows: { weekly: { utilization: 1.01, resetsAt: weekReset } }, status: "rejected", limitType: "weekly" }, { t: "session.end", status: "error", summary: "You've reached your usage limit. Try again later." }];
    const codex = new TaskManager(db, new Map([["codex", { ...fakeAdapter([codexTurn], [], []), id: "codex" }]]), () => undefined, { idleMs: -1 });
    const r2 = new RateLimitResumer(db, codex, { enabled: () => enabled, now: () => now });
    r2.start(3_600_000);
    const c = codex.create({ cwd: home, title: "c", prompt: "go", runner: "codex" });
    await settle();
    expect(db.getTask(c.id)!).toMatchObject({ resumeAt: weekReset * 1000 + RESUME_MARGIN_MS, resumePlannedAt: null });
    r2.stop();
    await codex.shutdown();
  });

  test("the window the runner names decides the wait; without a turn quota the runner's last report is used", async () => {
    const both: AgentEvent = { t: "quota", runner: "claude", windows: { five_hour: { utilization: 1.02, resetsAt: RESETS_AT }, seven_day: { utilization: 1.01, resetsAt: WEEK_RESET } }, limitType: "seven_day" };
    boot([[LIMIT_TURN[0]!, both, LIMIT_TURN[3]!], [LIMIT_TURN[0]!, LIMIT_TURN[3]!]]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)!.resumePlannedAt).toBe(WEEK_RESET * 1000 + RESUME_MARGIN_MS); // days away: tried once at 6 h first
    // a second task stops without a quota report of its own → the table's five_hour (fresh from task 1) applies
    db.upsertQuota("claude", "five_hour", 1.02, RESETS_AT, now);
    db.upsertQuota("claude", "seven_day", 0.3, WEEK_RESET, now);
    const t2 = tasks.create({ cwd: home, title: "t2", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t2.id)!.resumeAt).toBe(RESETS_AT * 1000 + RESUME_MARGIN_MS);
  });

  test("with the process released, the resume goes through --resume; the plan survives a reopened database; no session → dropped with a note; over budget → dropped with a note", async () => {
    boot([LIMIT_TURN, OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    await tasks.release(t.id);
    // a daemon restart: same file, new objects
    resumer.stop();
    await tasks.shutdown();
    db.close();
    db = new Db(join(home, "db.sqlite"));
    expect(db.getTask(t.id)!.resumeAt).toBe(RESETS_AT * 1000 + RESUME_MARGIN_MS);
    boot([OK_TURN]);
    now = RESETS_AT * 1000 + RESUME_MARGIN_MS;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(starts.length).toBe(2);
    expect(starts[1]?.resumeSessionId).toBe("sess-1");
    expect(starts[1]?.prompt).toBe(RESUME_PROMPT);
    expect(db.getTask(t.id)!.status).toBe("done");
    // no session id → cannot resume: cleared with a note, never sent
    db.updateTask(t.id, { runnerSessionId: null, resumeAt: now - 1, resumeReason: null, status: "error" });
    expect(await resumer.tick()).toEqual([]);
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    expect(statuses(t.id).at(-1)).toContain("再開できるセッションがありません");
    // over budget → dropped with a note (raising the budget and replying is the person's call)
    db.updateTask(t.id, { runnerSessionId: "sess-1", resumeAt: now - 1, resumeReason: null, status: "error", budgetUsd: 0.000001 });
    db.insertLedger({ session: null, taskId: t.id, runner: "claude", model: "m", inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, costUsd: 1, billedUsd: 0, billing: "claude.ai", source: "reported", ts: now });
    expect(await resumer.tick()).toEqual([]);
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    expect(statuses(t.id).at(-1)).toContain("予算");
    expect(starts.length).toBe(2);
  });

  test("a resumed turn that stops again is planned again; after the cap the daemon stops resuming; a person's reply starts the count over", async () => {
    boot([LIMIT_TURN]); // every turn hits the limit
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull(); // stop 1 (the person's turn)
    for (let i = 1; i < MAX_CONSECUTIVE_STOPS; i++) {
      now = db.getTask(t.id)!.resumeAt! + 1;
      expect(await resumer.tick()).toEqual([t.id]);
      await settle();
      expect(db.getTask(t.id)!.resumeAt).not.toBeNull(); // planned again
    }
    now = db.getTask(t.id)!.resumeAt! + 1;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(db.getTask(t.id)!.resumeAt).toBeNull(); // the 8th resume stopped too: no plan
    expect(statuses(t.id).at(-1)).toContain("これ以上は再開しません");
    expect(sends.length).toBe(MAX_CONSECUTIVE_STOPS);
    // the person replies and that turn stops on the limit too → a fresh count, planned again (their reply is a decision to go on)
    await tasks.send(t.id, "続けて");
    await settle();
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull();
    expect(statuses(t.id).at(-1)).toContain("自動再開します");
  });

  test("a reply or 中断 clears the plan; cancel forgets it with a note; resumeNow sends at once regardless of time and setting", async () => {
    boot([LIMIT_TURN, OK_TURN, LIMIT_TURN, OK_TURN, LIMIT_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull();
    await tasks.send(t.id, "continue please");
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    await settle();
    expect(db.getTask(t.id)!.status).toBe("done");
    await tasks.send(t.id, "again"); // → limit
    await settle();
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull();
    expect(resumer.pending().map((x) => x.id)).toEqual([t.id]);
    const cancelled = resumer.cancel(t.id);
    expect(cancelled.resumeAt).toBeNull();
    expect(statuses(t.id).at(-1)).toContain("取り消しました");
    expect(resumer.pending()).toEqual([]);
    expect(resumer.cancel(t.id).resumeAt).toBeNull(); // idempotent, no second note
    expect(statuses(t.id).filter((s) => s.includes("取り消しました")).length).toBe(1);
    // resumeNow: setting off, time not reached
    enabled = false;
    await tasks.send(t.id, "once more"); // → ok
    await settle();
    await tasks.send(t.id, "and again"); // → limit
    await settle();
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull();
    const before = sends.length;
    await resumer.resumeNow(t.id);
    expect(sends.at(-1)).toBe(RESUME_PROMPT);
    expect(sends.length).toBe(before + 1);
    // 中断 while a plan exists forgets it
    await settle();
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull(); // that turn hit the limit again (script end repeats)
    await tasks.abort(t.id);
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    await expect(resumer.resumeNow(t.id)).resolves.toBeDefined(); // still possible by hand (a new turn)
  });

  /** The 2026-11-17 recording: four background jobs, the first notification turn refused by the model's limit, three ok turns after it. */
  let emit!: (ev: AgentEvent) => void;
  async function subagentRun(jobs: string[] | undefined, count = 4) {
    const FABLE = "You've hit your Fable limit · resets Nov 23, 11am (UTC). Switch to another model, or wait for the limit to reset.";
    const stopAt = Date.parse("2026-11-17T18:16:57Z");
    const resetSec = 1795431600; // 2026-11-23T11:00:00Z
    now = stopAt;
    const adapter: RunnerAdapter = {
      id: "claude",
      async detect() {
        return { available: true };
      },
      start(_opts, e) {
        emit = e;
        let resolveExit!: (c: number | null) => void;
        const exited = new Promise<number | null>((r) => (resolveExit = r));
        queueMicrotask(() => {
          e({ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" });
          e({ t: "session.end", status: "ok", summary: "started four subagents" });
        });
        return {
          send: (text) => {
            sends.push(text.replace(`${REPORT_LANGUAGE_LINE}\n\n`, ""));
            e({ t: "message.delta", role: "user", text }); // as every adapter echoes what it sends
          },
          respondPermission: () => undefined,
          abort: async () => resolveExit(null),
          close: async () => resolveExit(0),
          exited,
        } satisfies RunnerSession;
      },
    };
    tasks = new TaskManager(db, new Map([["claude", adapter]]), (m) => broadcasts.push(m), { idleMs: -1 });
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now });
    resumer.start(3_600_000);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    emit({ t: "background", count, ...(jobs ? { jobs } : {}) });
    emit({ t: "background", count: count - 1, ...(jobs ? { jobs: jobs.slice(1) } : {}) });
    // the notification turn the runner starts itself: refused by the model's limit
    emit({ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" });
    emit({ t: "quota", runner: "claude", windows: { seven_day_overage_included: { utilization: 1, resetsAt: resetSec } }, status: "rejected", limitType: "seven_day_overage_included" });
    emit({ t: "session.end", status: "error", summary: FABLE });
    await settle();
    const planned = db.getTask(t.id)!.resumeAt;
    expect(planned).toBe(stopAt + PROBE_AFTER_MS); // the reset is days away: one early probe, as for any long wait
    // the other three notification turns end ok with an empty summary; the plan stays
    for (const count of [2, 1, 0]) {
      emit({ t: "background", count });
      emit({ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" });
      emit({ t: "session.end", status: "ok", summary: "" });
      await settle();
      expect(db.getTask(t.id)!.resumeAt).toBe(planned);
    }
    expect(await resumer.tick()).toEqual([]); // not yet due
    now = planned!;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(await resumer.tick()).toEqual([]); // once
    return t;
  }

  test("subagents stopped by a model's limit (2026-11-17 recording): the first notification turn's error plans the resume, the ok notification turns after it keep it, the due tick sends once", async () => {
    await subagentRun(["Fix promotion drain findings", "b", "c", "d"]);
    expect(sends.length).toBe(1);
  });

  test("the stop note and the resume prompt name the background jobs running at the limit; without jobs the prompt is the setting's text as before", async () => {
    const t = await subagentRun(["Fix promotion drain findings", "Review core", "Review web", "Write docs"]);
    const stop = statuses(t.id).find((s) => s.startsWith("使用上限で停止"))!;
    expect(stop).toContain("。上限の時点で動いていた背景の作業 4 件（Fix promotion drain findings ほか）。");
    expect(stop).toContain("に 1 回試し、だめなら");
    expect(sends).toEqual([`${RESUME_PROMPT}\n\n使用上限の時点で動いていた背景の作業: Fix promotion drain findings、Review core、Review web、Write docs。使用上限で止まったサブエージェントは、止まった所から続けさせてください。`]);
  });

  test("resumes refused by the same limit (the early try, then the resume at the planned time): every stop line and every resume names the jobs of the first stop", async () => {
    const names = ["Fix promotion drain findings", "Review core", "Review web", "Write docs"];
    const t = await subagentRun(names);
    const named = `使用上限の時点で動いていた背景の作業: ${names.join("、")}。`;
    const refuse = async () => {
      emit({ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" });
      emit({ t: "session.end", status: "error", summary: "You've hit your Fable limit · resets Nov 23, 11am (UTC)." });
      await settle();
    };
    expect(sends.length).toBe(1); // the try
    await refuse();
    expect(statuses(t.id).at(-1)).toContain("試しは使用上限で断られました");
    now = db.getTask(t.id)!.resumeAt!;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(sends[1]).toContain(named);
    // the resume at the planned time is refused too (the reset has passed, the limit still holds): the next one still names them
    await refuse();
    expect(statuses(t.id).at(-1)).toContain("上限の時点で動いていた背景の作業 4 件（Fix promotion drain findings ほか）。");
    now = db.getTask(t.id)!.resumeAt!;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(sends.length).toBe(3);
    expect(sends[2]).toContain(named);
  });

  test("a background event with fewer names than its count keeps the count in the stop line and the resume", async () => {
    const t = await subagentRun(["Fix promotion drain findings", "c", "d"], 4); // the runner left out a job with no description
    expect(statuses(t.id).find((s) => s.startsWith("使用上限で停止"))).toContain("。上限の時点で動いていた背景の作業 4 件（Fix promotion drain findings ほか）。");
    expect(sends[0]).toContain("使用上限の時点で動いていた背景の作業: Fix promotion drain findings、c、d ほか名前の無い 1 件。");
  });

  test("an old background event without names still gives the count; a stop with no background jobs keeps the stop line and RESUME_PROMPT as before", async () => {
    const t = await subagentRun(undefined);
    expect(statuses(t.id).find((s) => s.startsWith("使用上限で停止"))).toContain("。上限の時点で動いていた背景の作業 4 件。");
    expect(sends[0]).toContain("使用上限の時点で動いていた背景の作業: 4 件。");
    await tasks.shutdown();
    sends.length = 0;
    boot([LIMIT_TURN]);
    const u = tasks.create({ cwd: home, title: "u", prompt: "go", runner: "claude" });
    await settle();
    expect(statuses(u.id).at(-1)).not.toContain("背景の作業");
    now = db.getTask(u.id)!.resumeAt!;
    await resumer.tick();
    expect(sends).toEqual([RESUME_PROMPT]);
  });

  test("resumeNow refuses a task waiting on its runner's background jobs", async () => {
    boot([LIMIT_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull();
    db.updateTask(t.id, { status: "running", resumeAt: null });
    db.updateTask(t.id, { status: "background" });
    await expect(resumer.resumeNow(t.id)).rejects.toThrow("still running");
  });

  test("a resume that lost the race to a reply / cancel sends nothing (send asResume checks the plan after the wait); a passing send failure keeps the plan and retries", async () => {
    boot([LIMIT_TURN, OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    // the plan was cleared meanwhile (a cancel, a reply) → the resumer's own send is refused, nothing goes out
    resumer.cancel(t.id);
    await expect(tasks.send(t.id, RESUME_PROMPT, { asResume: true })).rejects.toBeInstanceOf(ResumeSupersededError);
    expect(sends).toEqual([]);
    // the same while the task is running
    db.updateTask(t.id, { resumeAt: now, resumeReason: null, status: "running" });
    await expect(tasks.send(t.id, RESUME_PROMPT, { asResume: true })).rejects.toBeInstanceOf(ResumeSupersededError);
    expect(db.getTask(t.id)!.resumeAt).toBe(now); // untouched
    db.updateTask(t.id, { status: "error" });
    // a passing failure: the process refuses the text → plan pushed by LATE_RETRY, a note, nothing dropped
    ctl.failSend = true;
    expect(await resumer.tick()).toEqual([]);
    expect(db.getTask(t.id)!.resumeAt).toBe(now + LATE_RETRY_MS);
    expect(statuses(t.id).at(-1)).toContain("再試行します");
    // recorded as the task's stop, waiting on this path's own timer — not a second retry of its own
    expect(tasks.stopOf(t.id, "resume-send")).toMatchObject({ op: "resume.send", reason: "transient", state: "waiting", conditions: [{ key: "resumeAt", met: false }], actions: [{ attempt: 1, ok: false }] });
    // and the retry goes through
    now += LATE_RETRY_MS + 1;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(sends).toEqual([RESUME_PROMPT]);
    expect(db.getTask(t.id)!.status).toBe("done");
    expect(tasks.stopOf(t.id, "resume-send")).toMatchObject({ state: "resolved", actions: [{ ok: false }, { ok: true }] });
  });

  test("a runner refusing to start with a 429 on stderr (error + session.end without a banner) is a stop with no known time → fallback delay", async () => {
    const turn: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" }, { t: "error", message: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}' }, { t: "session.end", status: "error", summary: "runner exited (1)" }];
    boot([turn]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)!.resumeAt).toBe(STOP_TS + FALLBACK_DELAY_MS);
    expect(statuses(t.id).at(-1)).toContain("15 分後");
    // the resumed turn fails the same way → the fallback doubles
    now = STOP_TS + FALLBACK_DELAY_MS + 1;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(db.getTask(t.id)!.resumeAt).toBe(now + 2 * FALLBACK_DELAY_MS);
  });

  test("an ordinary error is not a stop: no plan, nothing sent", async () => {
    boot([[{ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" }, { t: "session.end", status: "error", summary: "Cannot read properties of undefined" }]]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    now += 24 * 3600 * 1000;
    expect(await resumer.tick()).toEqual([]);
  });

  // a usage limit of another runner that the task reported as a stop
  const reportOf = (over: Record<string, unknown> = {}): Parameters<TaskManager["recordStop"]>[1] =>
    parseStopReport(JSON.stringify({ id: "codex-limit", op: "codex review", target: "PR", reason: "usage-limit", safety: "unknown", evidence: "Codex の週の上限", state: "waiting", conditions: [{ key: "runner#codex", value: "2026-09-11T04:00:00+09:00", met: false }], actions: [], ...over }))!;
  const REPORTED_RESET = Date.parse("2026-09-11T04:00:00+09:00");

  test("a reported usage-limit stop of another runner plans the resume at its reset", async () => {
    boot([OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    enabled = false; // planned while off: only shown
    expect(tasks.recordStop(t.id, reportOf()).ok).toBe(true);
    enabled = true;
    const cur = db.getTask(t.id)!;
    expect(cur.resumeAt).toBe(REPORTED_RESET + RESUME_MARGIN_MS);
    expect(cur.resumeReason).toBe("limit");
    expect(statuses(t.id).at(-1)).toContain("別のランナー（codex）の使用上限で停止: Codex の週の上限");
    expect(statuses(t.id).at(-1)).toContain("自動再開は OFF");
    expect(await resumer.tick()).toEqual([]); // not due
    // due, but the setting is off: only the plan
    now = cur.resumeAt! + 1;
    enabled = false;
    expect(await resumer.tick()).toEqual([]);
    expect(db.getTask(t.id)!.resumeAt).toBe(cur.resumeAt);
    enabled = true;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(sends).toEqual([RESUME_PROMPT]); // the same session, the usage-limit follow-up
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
  });

  test("a reported usage-limit stop without a time falls back to the quota then the retry delay", async () => {
    boot([OK_TURN]);
    const noTime = (id: string, value: string) => reportOf({ id, conditions: [{ key: "runner#codex", value, met: false }] });
    const a = tasks.create({ cwd: home, title: "a", prompt: "go", runner: "claude" });
    const b = tasks.create({ cwd: home, title: "b", prompt: "go", runner: "claude" });
    const c = tasks.create({ cwd: home, title: "c", prompt: "go", runner: "claude" });
    await settle();
    // no quota row of codex: the retry delay (the first of the consecutive stops)
    tasks.recordStop(a.id, noTime("x", "unknown"));
    expect(db.getTask(a.id)!.resumeAt).toBe(now + FALLBACK_DELAY_MS);
    expect(statuses(a.id).at(-1)).toContain(fmtTime(now + FALLBACK_DELAY_MS, now));
    // codex rows: one that lifted before the stop does not count, the earliest that lifts after it does
    const nowS = Math.floor(Date.now() / 1000);
    db.upsertQuota("codex", "five_hour", 1.02, nowS - 3600, Date.now());
    db.upsertQuota("codex", "weekly", 1.02, nowS + 3 * 3600, Date.now());
    db.upsertQuota("codex", "monthly", 0.5, nowS + 2 * 3600, Date.now());
    tasks.recordStop(b.id, noTime("x", "soon")); // unreadable is unknown
    expect(db.getTask(b.id)!.resumeAt).toBe((nowS + 2 * 3600) * 1000 + RESUME_MARGIN_MS);
    expect(statuses(b.id).at(-1)).toContain("codex");
    // stops that plan nothing: resolved, another reason, no runner# condition
    tasks.recordStop(c.id, reportOf({ id: "r", state: "resolved" }));
    tasks.recordStop(c.id, reportOf({ id: "d", reason: "depends", conditions: [{ key: "pr#12", value: "open", met: false }] }));
    tasks.recordStop(c.id, reportOf({ id: "n", conditions: [] }));
    expect(db.getTask(c.id)!.resumeAt).toBeNull();
  });

  test("a reported usage-limit stop is cleared by a reply and capped by maxLimitStops", async () => {
    const fenceTurn: AgentEvent[] = [OK_TURN[0]!, { t: "message.delta", role: "assistant", text: "```switchboard-stop\n" + JSON.stringify(reportOf()) + "\n```\n" }, OK_TURN[2]!];
    boot([OK_TURN, OK_TURN, fenceTurn]);
    resumer.stop();
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now, tunables: () => ({ retryDelayMs: FALLBACK_DELAY_MS, retryMaxDelayMs: MAX_FALLBACK_DELAY_MS, maxLimitStops: 1, resumePrompt: "続けて" }) });
    resumer.start(3_600_000);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    // a reply takes the plan
    tasks.recordStop(t.id, reportOf());
    expect(db.getTask(t.id)!.resumeAt).toBe(REPORTED_RESET + RESUME_MARGIN_MS);
    await tasks.send(t.id, "先に進めて");
    await settle();
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    // the same report again (a recorded duplicate) after the reply: the first one in a row is planned (maxLimitStops 1) ...
    tasks.recordStop(t.id, reportOf());
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull();
    now = db.getTask(t.id)!.resumeAt! + 1;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    // ... and the daemon's resumed turn reports it once more: the second in a row, no plan
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    expect(statuses(t.id).at(-1)).toContain("これ以上は再開しません");
    // resolved takes a standing plan back
    tasks.recordStop(t.id, reportOf({ id: "fresh" }));
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull();
    tasks.recordStop(t.id, reportOf({ id: "fresh", state: "resolved" }));
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    // the same stop with its time learned later moves the standing plan, without counting a second stop
    tasks.recordStop(t.id, reportOf({ id: "later", conditions: [{ key: "runner#codex", value: "unknown", met: false }] }));
    expect(db.getTask(t.id)!.resumeAt).toBe(now + FALLBACK_DELAY_MS);
    const learned = now + 2 * 3600_000;
    tasks.recordStop(t.id, reportOf({ id: "later", conditions: [{ key: "runner#codex", value: new Date(learned).toISOString(), met: false }] }));
    expect(db.getTask(t.id)!.resumeAt).toBe(learned + RESUME_MARGIN_MS);
    // after a daemon restart (a new resumer remembers no plan) resolved still takes the plan back
    resumer.stop();
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now });
    resumer.start(3_600_000);
    // ... but only the stop the plan came from: an older stop resolved leaves the newer one's plan
    tasks.recordStop(t.id, reportOf({ id: "newer", conditions: [{ key: "runner#codex", value: new Date(learned).toISOString(), met: false }] }));
    resumer.stop();
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now });
    resumer.start(3_600_000);
    tasks.recordStop(t.id, reportOf({ id: "later", state: "resolved" }));
    expect(db.getTask(t.id)!.resumeAt).toBe(learned + RESUME_MARGIN_MS);
    tasks.recordStop(t.id, reportOf({ id: "newer", state: "resolved" }));
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    // an identical repeat of an older stop (not written again) does not take the newer one's plan
    const at = (iso: number) => [{ key: "runner#codex", value: new Date(iso).toISOString(), met: false }];
    tasks.recordStop(t.id, reportOf({ id: "a", conditions: at(learned) }));
    tasks.recordStop(t.id, reportOf({ id: "b", conditions: at(learned + 3600_000) }));
    tasks.recordStop(t.id, reportOf({ id: "a", conditions: at(learned) }));
    expect(db.getTask(t.id)!.resumeAt).toBe(learned + 3600_000 + RESUME_MARGIN_MS);
    tasks.recordStop(t.id, reportOf({ id: "a", state: "resolved" }));
    expect(db.getTask(t.id)!.resumeAt).toBe(learned + 3600_000 + RESUME_MARGIN_MS);
    // once the newer stop is resolved, an identical repeat of an older open stop plans again
    tasks.recordStop(t.id, reportOf({ id: "c", conditions: at(learned) }));
    tasks.recordStop(t.id, reportOf({ id: "d", conditions: at(learned + 3600_000) }));
    tasks.recordStop(t.id, reportOf({ id: "d", state: "resolved" }));
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    tasks.recordStop(t.id, reportOf({ id: "c", conditions: at(learned) }));
    expect(db.getTask(t.id)!.resumeAt).toBe(learned + RESUME_MARGIN_MS);
    // a plan an older repeat made stays its own after a restart: E after C, the plan canceled, C repeated, restart, C resolved
    tasks.recordStop(t.id, reportOf({ id: "e", conditions: at(learned + 3600_000) }));
    tasks.setResumeAt(t.id, null);
    tasks.recordStop(t.id, reportOf({ id: "c", conditions: at(learned) }));
    expect(db.getTask(t.id)!.resumeAt).toBe(learned + RESUME_MARGIN_MS);
    resumer.stop();
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now });
    resumer.start(3_600_000);
    tasks.recordStop(t.id, reportOf({ id: "c", state: "resolved" }));
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    // the owner is the order written, not `at`: F, G and the rewritten F in one millisecond, then F resolved after a restart
    setSystemTime(new Date(Date.now()));
    try {
      tasks.recordStop(t.id, reportOf({ id: "f", conditions: at(learned) }));
      tasks.recordStop(t.id, reportOf({ id: "g", conditions: at(learned + 3600_000) }));
      tasks.setResumeAt(t.id, null);
      tasks.recordStop(t.id, reportOf({ id: "f", conditions: at(learned) }));
    } finally {
      setSystemTime();
    }
    expect(db.getTask(t.id)!.resumeAt).toBe(learned + RESUME_MARGIN_MS);
    resumer.stop();
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now, tunables: () => ({ retryDelayMs: FALLBACK_DELAY_MS, retryMaxDelayMs: MAX_FALLBACK_DELAY_MS, maxLimitStops: 2, resumePrompt: "続けて" }) });
    resumer.start(3_600_000);
    tasks.recordStop(t.id, reportOf({ id: "f", state: "resolved" }));
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    // a stop over maxLimitStops in a resumed turn takes the plan another stop of the turn made (no more resumes; it would read as the owner)
    const inner = resumer as unknown as { resumedByUs: Set<string>; stops: Map<string, number> };
    inner.resumedByUs.add(t.id);
    inner.stops.set(t.id, 1);
    tasks.recordStop(t.id, reportOf({ id: "h", conditions: at(learned) }));
    expect(db.getTask(t.id)!.resumeAt).toBe(learned + RESUME_MARGIN_MS);
    tasks.recordStop(t.id, reportOf({ id: "i", conditions: at(learned) }));
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    expect(statuses(t.id).at(-1)).toContain("これ以上は再開しません");
    // the plan's stop updated to another reason takes its plan back; an older stop resolved after it does not take a plan it does not own
    inner.resumedByUs.delete(t.id);
    tasks.recordStop(t.id, reportOf({ id: "j", conditions: at(learned) }));
    tasks.recordStop(t.id, reportOf({ id: "k", conditions: at(learned + 3600_000) }));
    tasks.recordStop(t.id, reportOf({ id: "k", reason: "permission", conditions: [] }));
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    tasks.recordStop(t.id, reportOf({ id: "l", conditions: at(learned + 3600_000) }));
    tasks.recordStop(t.id, reportOf({ id: "j", state: "resolved" }));
    expect(db.getTask(t.id)!.resumeAt).toBe(learned + 3600_000 + RESUME_MARGIN_MS);
  });
});

describe("a turn the daemon's stop cut continues on the next start (interrupted.ts)", () => {
  let home: string;
  let db: Db;
  let starts: StartOptions[];
  let sends: string[];
  let enabled: boolean;
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const statuses = (id: string) => db.listEvents(id).map((e) => e.ev).filter((e): e is Extract<AgentEvent, { t: "status" }> => e.t === "status").map((e) => e.text);
  // a turn still in flight when the daemon stops: it started, nothing ended it
  const HANGING: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" }, { t: "message.delta", role: "assistant", text: "working…" }];
  const daemon = (turns: AgentEvent[][]) => {
    const tasks = new TaskManager(db, new Map([["claude", fakeAdapter(turns, starts, sends)]]), () => undefined, { idleMs: -1 });
    const resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled });
    return { tasks, resumer };
  };

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sb-interrupted-"));
    db = new Db(join(home, "db.sqlite"));
    starts = [];
    sends = [];
    enabled = true;
  });
  afterEach(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("the shutdown notes the cut turn and plans it; the next daemon's first tick sends the stop's own prompt on the same session; a finished task is left alone", async () => {
    const a = daemon([HANGING]);
    const t = a.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    const finished = a.tasks.create({ cwd: home, title: "f", prompt: "go", runner: "claude" });
    await settle();
    db.updateTask(finished.id, { status: "done" }); // its process is still there, idle
    const before = Date.now();
    await a.tasks.shutdown();
    expect(db.getTask(t.id)!.status).not.toBe("running");
    expect(db.getTask(t.id)!.resumeAt).toBeGreaterThanOrEqual(before);
    expect(statuses(t.id).some((s) => s.startsWith(STOP_NOTE) && s.includes("自動再開します"))).toBe(true);
    expect(db.getTask(finished.id)!.resumeAt).toBeNull();

    const b = daemon([OK_TURN]);
    expect(await b.resumer.tick()).toEqual([t.id]);
    await settle();
    expect(starts.at(-1)!.resumeSessionId).toBe("sess-1");
    expect(starts.at(-1)!.prompt).toBe(STOP_RESUME_PROMPT);
    expect(db.getTask(t.id)!.status).toBe("done");
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    await b.tasks.shutdown();
  });

  test("auto-resume off: the plan is only recorded; a usage-limit stop after a daemon stop gets the limit's prompt", async () => {
    enabled = false;
    const a = daemon([HANGING]);
    const t = a.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    await a.tasks.shutdown();
    const b = daemon([LIMIT_TURN]);
    expect(await b.resumer.tick()).toEqual([]);
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull();
    const evs = () => db.listEvents(t.id).map((e) => e.ev);
    expect(lastStopWasDaemon(evs())).toBe(true);
    db.appendEvent(t.id, { t: "message.delta", role: "user", text: STOP_RESUME_PROMPT });
    db.appendEvent(t.id, { t: "status", text: "使用上限で停止: …" });
    expect(lastStopWasDaemon(evs())).toBe(false);
    expect(lastStopWasDaemon([])).toBe(false);
    await b.tasks.shutdown();
  });

  test(`${MAX_STOP_RESUMES} cuts in a row are the last continued (a task whose work takes the host down must not loop); a turn that ends ok or the person's message starts the count over`, async () => {
    const note: AgentEvent = { t: "status", text: `${STOP_NOTE}。…` };
    const resume: AgentEvent = { t: "message.delta", role: "user", text: STOP_RESUME_PROMPT };
    expect(consecutiveStops([note, resume, note])).toBe(2);
    expect(consecutiveStops([note, { t: "session.end", status: "ok" }, resume, note])).toBe(1);
    expect(consecutiveStops([note, resume, { t: "message.delta", role: "user", text: "つづけて" }, note])).toBe(1);
    expect(consecutiveStops([{ t: "status", text: "使用上限で停止: …" }])).toBe(0);

    for (let i = 1; i <= MAX_STOP_RESUMES + 1; i++) {
      const d = daemon([HANGING]);
      const t = i === 1 ? d.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" }) : db.listTasks()[0]!;
      if (i > 1) await d.tasks.send(t.id, STOP_RESUME_PROMPT, { asResume: true });
      await settle();
      await d.tasks.shutdown();
      const planned = db.getTask(t.id)!.resumeAt !== null;
      expect(planned).toBe(i <= MAX_STOP_RESUMES);
      // below the cap nothing asks the person
      expect(db.listStopRecords([t.id])).toHaveLength(i <= MAX_STOP_RESUMES ? 0 : 1);
    }
    const id = db.listTasks()[0]!.id;
    expect(statuses(id).at(-1)).toContain("自動再開しません");
    // at the cap the Task is not only marked in its own conversation: a stop waits for the person, and the asks screen asks
    const records = db.listStopRecords([id]);
    expect(records).toMatchObject([{ id: `${id}/${RESUME_CAP_STOP}`, op: "auto-resume", reason: "unknown", state: "waiting", evidence: `デーモンの停止で ${MAX_STOP_RESUMES + 1} 回続けて中断。自動再開の上限（${MAX_STOP_RESUMES} 回）` }]);
    expect(reduceStops(records)[0]!.next).toBe("decide");
    const asked = asksFromTasks({ approvals: [], tasks: [db.getTask(id)!], lastTurnQuestions: () => null, permissionEvents: () => [], stops: (t) => reduceStops(db.listStopRecords([t.id])), workspaceName: () => null, now: Date.now() });
    expect(asked.filter((a) => a.kind === "stop" && a.id.startsWith("stop:"))).toMatchObject([{ needs: "person", state: "open", task: { id }, reason: `unknown: デーモンの停止で ${MAX_STOP_RESUMES + 1} 回続けて中断。自動再開の上限（${MAX_STOP_RESUMES} 回）` }]);
  });

  test("a daemon that died without its shutdown: the next start closes the orphan and plans it the same way; no session, no plan", () => {
    const now = Date.now();
    const mk = (id: string, sess: string | null) => db.insertTask({ id, workspaceId: null, title: id, runner: "claude", cwd: home, scope: [home], status: "running", runnerSessionId: sess, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: "auto", effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgedBy: null, judgingAt: null, titlePending: false, stage: null, statusAt: now, createdAt: now, updatedAt: now });
    mk("task_a", "sess-a");
    mk("task_b", null);
    expect(abortOrphanedTasks(db, now)).toEqual(["task_a", "task_b"]);
    expect(db.getTask("task_a")).toMatchObject({ status: "aborted", resumeAt: now });
    expect(statuses("task_a").at(-1)).toStartWith(STOP_NOTE);
    expect(db.getTask("task_b")).toMatchObject({ status: "aborted", resumeAt: null });
  });

  test("a shutdown that planned the turn and was then killed mid-abort (left running) is one stop, not two", async () => {
    const a = daemon([HANGING]);
    const t = a.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    await a.tasks.shutdown();
    db.updateTask(t.id, { status: "running" }); // what a SIGKILL during the abort leaves
    expect(abortOrphanedTasks(db)).toEqual([t.id]);
    expect(statuses(t.id).filter((s) => s.startsWith(STOP_NOTE))).toHaveLength(1);
    expect(consecutiveStops(db.listEvents(t.id).map((e) => e.ev))).toBe(1);
  });

  test("「今すぐ再開」on a stop-planned task (auto-resume off) sends the stop's prompt, not the usage-limit one", async () => {
    enabled = false;
    const a = daemon([HANGING]);
    const t = a.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    await a.tasks.shutdown();
    const b = daemon([OK_TURN]);
    await b.resumer.resumeNow(t.id);
    await settle();
    expect(starts.at(-1)!.prompt).toBe(STOP_RESUME_PROMPT);
    expect(statuses(t.id)).toContain("中断されたターンを今すぐ再開します");
    await b.tasks.shutdown();
  });

  test("a turn waiting on a permission is cut and planned too", async () => {
    const ask: AgentEvent = { t: "permission.ask", id: "p1", kind: "exec", tool: "Bash", input: {}, detail: "ls" };
    const a = daemon([[...HANGING, ask]]);
    const t = a.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)!.status).toBe("waiting");
    await a.tasks.shutdown();
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull();
  });
});

describe("settings tunables: the resumer and the daemon-stop resume read quotaAndResume on every use", () => {
  let home: string;
  let db: Db;
  let starts: StartOptions[];
  let sends: string[];
  let now: number;
  let tunables: ResumeTunables;
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const statuses = (id: string) => db.listEvents(id).map((e) => e.ev).filter((e): e is Extract<AgentEvent, { t: "status" }> => e.t === "status").map((e) => e.text);
  // a stop with no reset time anywhere: the wait is the setting's
  const NO_TIME: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" }, { t: "error", message: 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}' }, { t: "session.end", status: "error", summary: "runner exited (1)" }];
  const HANGING: AgentEvent[] = [{ t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" }, { t: "message.delta", role: "assistant", text: "working…" }];
  const daemon = (turns: AgentEvent[][], maxStopResumes?: () => number) => {
    const tasks = new TaskManager(db, new Map([["claude", fakeAdapter(turns, starts, sends)]]), () => undefined, { idleMs: -1, maxStopResumes });
    const resumer = new RateLimitResumer(db, tasks, { enabled: () => true, now: () => now, tunables: () => tunables });
    resumer.start(3_600_000);
    return { tasks, resumer };
  };
  let d: ReturnType<typeof daemon> | undefined;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sb-tunables-"));
    db = new Db(join(home, "db.sqlite"));
    starts = [];
    sends = [];
    now = STOP_TS;
    tunables = { retryDelayMs: FALLBACK_DELAY_MS, retryMaxDelayMs: MAX_FALLBACK_DELAY_MS, maxLimitStops: MAX_CONSECUTIVE_STOPS, resumePrompt: "使用上限がリセットされました。中断した箇所から作業を続けてください。" };
  });
  afterEach(async () => {
    d?.resumer.stop();
    await d?.tasks.shutdown();
    d = undefined;
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("the defaults are today's constants: the default text after the head is RESUME_PROMPT", async () => {
    d = daemon([NO_TIME, OK_TURN]);
    const t = d.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    now = db.getTask(t.id)!.resumeAt! + 1;
    expect(await d.resumer.tick()).toEqual([t.id]);
    expect(sends).toEqual([RESUME_PROMPT]);
  });

  test("maxLimitStops 1: a resumed turn that stops again is not resumed", async () => {
    tunables.maxLimitStops = 1;
    d = daemon([LIMIT_TURN]);
    const t = d.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)!.resumeAt).not.toBeNull(); // the person's turn: planned
    now = db.getTask(t.id)!.resumeAt! + 1;
    expect(await d.resumer.tick()).toEqual([t.id]);
    await settle();
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    expect(statuses(t.id).at(-1)).toContain("これ以上は再開しません");
  });

  test("retryDelayMs 60 s / retryMaxDelayMs 120 s: a stop with no known time waits 60 s, then 120 s, then 120 s", async () => {
    tunables = { ...tunables, retryDelayMs: 60_000, retryMaxDelayMs: 120_000 };
    d = daemon([NO_TIME]);
    const t = d.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    const waits: number[] = [db.getTask(t.id)!.resumeAt! - now];
    for (let i = 0; i < 2; i++) {
      now = db.getTask(t.id)!.resumeAt! + 1;
      expect(await d.resumer.tick()).toEqual([t.id]);
      await settle();
      waits.push(db.getTask(t.id)!.resumeAt! - now);
    }
    expect(waits).toEqual([60_000, 120_000, 120_000]);
    expect(statuses(t.id)[0]).toContain("1 分後に試します");
    expect(planResumeAt({ text: "x", source: "none" }, 0, 3, tunables)).toBe(120_000);
  });

  test("resumePrompt: sent after the head, still the daemon's own text to the stop counter; a change takes effect on the next tick", async () => {
    tunables.resumePrompt = "続けて";
    d = daemon([NO_TIME]);
    const t = d.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    now = db.getTask(t.id)!.resumeAt! + 1;
    await d.resumer.tick();
    await settle();
    expect(sends).toEqual([`${AUTO_RESUME_HEAD} 続けて`]);
    const note: AgentEvent = { t: "status", text: `${STOP_NOTE}。…` };
    expect(consecutiveStops([note, { t: "message.delta", role: "user", text: sends[0]! }, note])).toBe(2); // not a person's message
    tunables = { ...tunables, resumePrompt: "再開して" };
    now = db.getTask(t.id)!.resumeAt! + 1;
    await d.resumer.tick();
    await settle();
    expect(sends.at(-1)).toBe(`${AUTO_RESUME_HEAD} 再開して`);
  });

  test("resumePrompt: 「今すぐ再開」sends the setting's text after the head too", async () => {
    tunables.resumePrompt = "続けて";
    d = daemon([NO_TIME, OK_TURN]);
    const t = d.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    await d.resumer.resumeNow(t.id);
    await settle();
    expect(sends).toEqual([`${AUTO_RESUME_HEAD} 続けて`]);
  });

  test("maxStopResumes 1: a second daemon stop in a row is not resumed, by the shutdown or at the next start", async () => {
    let t: Task | undefined;
    for (let i = 1; i <= 2; i++) {
      const s = daemon([HANGING], () => 1);
      t = i === 1 ? s.tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" }) : t!;
      if (i > 1) await s.tasks.send(t.id, STOP_RESUME_PROMPT, { asResume: true });
      await settle();
      s.resumer.stop();
      await s.tasks.shutdown();
      expect(db.getTask(t.id)!.resumeAt !== null).toBe(i === 1);
    }
    expect(statuses(t!.id).at(-1)).toContain("自動再開しません");
    // a daemon that died: the next start's orphan pass uses the same count
    const at = Date.now();
    db.updateTask(t!.id, { status: "running", resumeAt: null });
    expect(abortOrphanedTasks(db, at, 1)).toEqual([t!.id]);
    expect(db.getTask(t!.id)!.resumeAt).toBeNull();
    db.updateTask(t!.id, { status: "running", resumeAt: null });
    expect(abortOrphanedTasks(db, at, 10)).toEqual([t!.id]);
    expect(db.getTask(t!.id)!.resumeAt).toBe(at);
  });
});

describe("GitHub API limit met by a turn's commands", () => {
  const LINE = "GraphQL: API rate limit already exceeded for user ID 1.";
  const GH_RESET = RESETS_AT + 1200;
  const call = (id: string, name: string, input: unknown, summary: string, ok: boolean): AgentEvent[] => [
    { t: "tool.call", id, name, input, summary: name },
    { t: "tool.result", id, ok, summary },
  ];
  const start: AgentEvent = { t: "session.start", runner: "claude", runnerSessionId: "sess-1", cwd: "/tmp" };
  const end = (text = "Waiting for the GraphQL budget to return."): AgentEvent[] => [{ t: "message.delta", role: "assistant", text }, { t: "session.end", status: "ok", summary: text }];
  const GH_TURN: AgentEvent[] = [start, ...call("c1", "Bash", { command: "gh pr view 1" }, `Exit code 1\n${LINE}`, false), ...end()];

  let home: string;
  let db: Db;
  let tasks: TaskManager;
  let starts: StartOptions[];
  let sends: string[];
  let now: number;
  let enabled: boolean;
  let budget: { remaining: number; limit: number; resetsAt: number } | null;
  let resumer: RateLimitResumer;
  const ctl: { failSend?: boolean } = {};
  const settle = () => new Promise((r) => setTimeout(r, 30));
  const statuses = (id: string) => db.listEvents(id).map((e) => e.ev).filter((e): e is Extract<AgentEvent, { t: "status" }> => e.t === "status").map((e) => e.text);
  const boot = (turns: AgentEvent[][]) => {
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter(turns, starts, sends, ctl)]]), () => undefined, { idleMs: -1 });
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now, githubBudget: async () => budget });
    resumer.start(3_600_000);
  };
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "sb-ghlimit-"));
    db = new Db(join(home, "db.sqlite"));
    starts = [];
    sends = [];
    now = STOP_TS;
    enabled = true;
    budget = { remaining: 0, limit: 5000, resetsAt: GH_RESET };
    ctl.failSend = false;
  });
  afterEach(async () => {
    resumer.stop();
    await tasks.shutdown();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("githubLimitHit: the line at the head of a result counts, a read tool's or an indented quote does not", () => {
    boot([OK_TURN]); // nothing runs; the hooks expect a resumer
    expect(githubLimitHit("Bash", `Exit code 1\n${LINE}`)).toBe(LINE);
    expect(githubLimitHit("Bash", "gh: API rate limit exceeded for user ID 1.\nexit=1")).toBe("gh: API rate limit exceeded for user ID 1.");
    expect(githubLimitHit("Bash", "ok\n  GraphQL: API rate limit exceeded for user ID 1.")).toBeUndefined();
    expect(githubLimitHit("Grep", "packages/x.ts:3: // API rate limit exceeded for user")).toBeUndefined();
    expect(githubLimitHit("Read", `1\t${LINE}`)).toBeUndefined();
  });

  test("a turn that ended ok after a command met the limit: resumeAt is GitHub's reset + a minute with reason github and a note; due and on, the tick sends the GitHub follow-up; off, it only waits", async () => {
    boot([GH_TURN, OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    let cur = db.getTask(t.id)!;
    expect(cur.status).toBe("done");
    expect(cur.resumeAt).toBe(GH_RESET * 1000 + RESUME_MARGIN_MS);
    expect(cur.resumeReason).toBe("github");
    expect(statuses(t.id).at(-1)).toContain(GITHUB_NOTE);
    expect(statuses(t.id).at(-1)).toContain(`${fmtTime(cur.resumeAt!, now)} に自動再開します`);
    expect(statuses(t.id).at(-1)).toContain("rateLimit");
    expect(await resumer.tick()).toEqual([]);
    now = cur.resumeAt! + 1;
    enabled = false;
    expect(await resumer.tick()).toEqual([]);
    expect(db.getTask(t.id)!.resumeAt).toBe(cur.resumeAt);
    enabled = true;
    expect(await resumer.tick()).toEqual([t.id]);
    await settle();
    expect(sends).toEqual([GITHUB_RESUME_PROMPT]);
    cur = db.getTask(t.id)!;
    expect(cur.resumeAt).toBeNull();
    expect(cur.resumeReason).toBeNull();
  });

  test("the same command succeeding later in the turn takes the limit out; a quote in a read or off the line head is no hit; the line at the head of an ok result is", async () => {
    const same = [start, ...call("c1", "Bash", { command: "gh pr view 1" }, `Exit code 1\n${LINE}`, false), ...call("c2", "Bash", { command: "gh pr view 1" }, "ok", true), ...end("done")];
    const quotes = [start, ...call("c1", "Grep", { pattern: "rate limit" }, "packages/x.ts:3: // API rate limit exceeded for user", true), ...call("c2", "Bash", { command: "cat log" }, `log:\n  ${LINE}`, true), ...end("done")];
    const loop = [start, ...call("c1", "Bash", { command: "until gh pr view 1; do sleep 60; done; date" }, `${LINE}\n${LINE}\nok`, true), ...end()];
    for (const [turn, planned] of [[same, false], [quotes, false], [loop, true]] as const) {
      boot([turn, OK_TURN]);
      const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
      await settle();
      const cur = db.getTask(t.id)!;
      expect([turn === loop ? "loop" : turn === same ? "same" : "quotes", cur.resumeAt !== null, cur.resumeReason]).toEqual([turn === loop ? "loop" : turn === same ? "same" : "quotes", planned, planned ? "github" : null]);
      resumer.stop();
      await tasks.shutdown();
    }
  });

  test("usesGraphql: gh commands on GraphQL count, REST and other tools do not", () => {
    boot([OK_TURN]); // nothing runs; the hooks expect a resumer
    for (const command of ["gh pr view 2", "gh issue list", "gh project item-list 1", "gh api graphql -f query=x", "cd x && gh  pr view 2"]) expect([command, usesGraphql("Bash", { command })]).toEqual([command, true]);
    for (const command of ['/bin/bash -lc "gh pr view 2"', "/bin/zsh -lc 'gh issue list'", 'bash -c "cd x && gh pr view \\"a b\\""']) expect([command, usesGraphql("exec", { command, cwd: "/tmp" })]).toEqual([command, true]);
    for (const command of ['/bin/bash -lc "grep \'gh pr\' x"', '/bin/bash -lc "grep -nE \\"gh api|gh pr\\" x"', '/bin/bash -lc "echo \\"run: a && gh pr view\\""']) expect([command, usesGraphql("exec", { command, cwd: "/tmp" })]).toEqual([command, false]);
    for (const command of ["gh api repos/x/y", "gh run list", "bun test", "highlight pr"]) expect([command, usesGraphql("Bash", { command })]).toEqual([command, false]);
    expect(usesGraphql("Read", { command: "gh pr view 2" })).toBe(false);
    expect(usesGraphql("Monitor", { command: "gh pr checks 2" })).toBe(false);
    expect(usesGraphql("Bash", null)).toBe(false);
    // the words without gh running, or a run whose failure could not show: no proof
    for (const command of ['grep -n "gh pr" docs/merge-gate.md', "echo waiting for gh pr view", 'git commit -m "fix gh pr view retry"', "gh pr view --help", "gh pr view 1 2>/dev/null || true", "gh pr view 1 >/dev/null 2>&1", "gh pr view 1 &>/dev/null", 'grep -nE "gh api|gh pr" docs/merge-gate.md', 'echo "run: a && gh pr view"', 'git commit -m "$(cat <<EOF\nfix\ngh pr view 1\nEOF\n)"', "cat <<EOF\ngh pr view 1\nEOF", "gh pr view 1 > out.txt 2>&1; echo done", "gh pr view 1 &", "gh pr view 1 -h"]) expect([command, usesGraphql("Bash", { command })]).toEqual([command, false]);
    expect(usesGraphql("Bash", { command: "gh pr view 1", run_in_background: true })).toBe(false);
    for (const command of ["gh pr view 1 2>&1 | head", "(gh pr view 1)", "git fetch; gh issue list", "git fetch\ngh pr view 1", "x | gh project list"]) expect([command, usesGraphql("Bash", { command })]).toEqual([command, true]);
  });

  test("a command hitting the limit again is the turn's latest hit, whatever hit in between", async () => {
    const other = "gh: API rate limit exceeded for user ID 1.";
    const turn = [start, ...call("c1", "Bash", { command: "gh pr view 1" }, `Exit code 1\n${LINE}`, false), ...call("c2", "Bash", { command: "gh issue view 3" }, `Exit code 1\n${other}`, false), ...call("c3", "Bash", { command: "gh pr view 1" }, `Exit code 1\n${LINE}`, false), ...end()];
    boot([turn, OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(statuses(t.id).at(-1)).toContain(LINE);
  });

  test("a stale limit with the budget back after the most auto-resumes in a row gets no give-up note: nothing is left of the run", async () => {
    boot([...Array(MAX_CONSECUTIVE_STOPS + 1).fill(GH_TURN), OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    for (let i = 1; i <= MAX_CONSECUTIVE_STOPS; i++) {
      now = db.getTask(t.id)!.resumeAt! + 1;
      if (i === MAX_CONSECUTIVE_STOPS) {
        now = Date.now() + GITHUB_WINDOW_MS + 60_000;
        budget = { remaining: 5000, limit: 5000, resetsAt: Math.floor(now / 1000) + 600 };
      }
      expect(await resumer.tick()).toEqual([t.id]);
      await settle();
    }
    expect(db.getTask(t.id)).toMatchObject({ status: "done", resumeAt: null, resumeReason: null });
    expect(statuses(t.id).filter((s) => s.includes("これ以上は再開しません"))).toEqual([]);
  });

  test("another GraphQL command succeeding after the limit: the turn ends done with no plan and no note, though the budget reads low", async () => {
    const turn = [start, ...call("c1", "Bash", { command: "gh pr view 1" }, `Exit code 1\n${LINE}`, false), ...call("c2", "Bash", { command: "gh issue view 3" }, `Exit code 1\n${LINE}`, false), ...call("c3", "Bash", { command: "gh pr view 2" }, "ok", true), ...end("done")];
    boot([turn, OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)).toMatchObject({ status: "done", resumeAt: null, resumeReason: null });
    expect(statuses(t.id).filter((s) => s.includes(GITHUB_NOTE))).toEqual([]);
  });

  test("a limit met a whole window ago with the budget back plans nothing; with the budget still out, or within the window, it plans", async () => {
    for (const [ago, remaining, planned] of [[GITHUB_WINDOW_MS + 60_000, 5000, false], [GITHUB_WINDOW_MS + 60_000, 0, true], [GITHUB_WINDOW_MS - 60_000, 5000, true]] as const) {
      now = Date.now() + ago; // the hit is stamped by the real clock; the resumer's clock is this one
      budget = { remaining, limit: 5000, resetsAt: Math.floor(now / 1000) + 600 };
      boot([GH_TURN, OK_TURN]);
      const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
      await settle();
      const cur = db.getTask(t.id)!;
      expect([ago, remaining, cur.status, cur.resumeAt !== null, statuses(t.id).some((s) => s.includes(GITHUB_NOTE))]).toEqual([ago, remaining, "done", planned, planned]);
      resumer.cancel(t.id);
      resumer.stop();
      await tasks.shutdown();
    }
  });

  test("only REST succeeding after the limit, within the window: planned as before", async () => {
    const turn = [start, ...call("c1", "Bash", { command: "gh pr view 1" }, `Exit code 1\n${LINE}`, false), ...call("c2", "Bash", { command: "gh api repos/x/y" }, "{}", true), ...end("done")];
    boot([turn, OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)).toMatchObject({ status: "done", resumeAt: GH_RESET * 1000 + RESUME_MARGIN_MS, resumeReason: "github" });
    expect(statuses(t.id).at(-1)).toContain(GITHUB_NOTE);
  });

  test("a turn that ended on another error after meeting the limit is planned too; a cancel while the budget is read leaves no plan; a failed GitHub follow-up keeps its reason", async () => {
    // an unrelated error at the end: not the runner's limit, still GitHub's
    const errTurn: AgentEvent[] = [start, ...call("c1", "Bash", { command: "gh pr view 1" }, `Exit code 1\n${LINE}`, false), { t: "session.end", status: "error", summary: "runner exited (1)" }];
    boot([errTurn, OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)).toMatchObject({ status: "error", resumeAt: GH_RESET * 1000 + RESUME_MARGIN_MS, resumeReason: "github" });
    resumer.cancel(t.id); // not in the ticks below
    resumer.stop();
    await tasks.shutdown();

    // the budget read is slow; the person cancels the plan (or replies) meanwhile: the late answer plans nothing
    let release!: (b: typeof budget) => void;
    const slow = new Promise<typeof budget>((r) => (release = r));
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter([GH_TURN, OK_TURN], starts, sends, ctl)]]), () => undefined, { idleMs: -1 });
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now, githubBudget: () => slow });
    resumer.start(3_600_000);
    const t2 = tasks.create({ cwd: home, title: "t2", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t2.id)!.resumeAt).toBeNull();
    await tasks.send(t2.id, "続けて"); // a reply: the turn the plan was for is over
    await settle();
    release(budget);
    await settle();
    expect(db.getTask(t2.id)!.resumeAt).toBeNull();
    expect(statuses(t2.id).some((x) => x.startsWith(GITHUB_NOTE))).toBe(false);
    resumer.stop();
    await tasks.shutdown();

    // the person cancels while the read is pending and nothing is planned yet: the late answer plans nothing either
    let release2!: (b: typeof budget) => void;
    const slow2 = new Promise<typeof budget>((r) => (release2 = r));
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter([GH_TURN, OK_TURN], starts, sends, ctl)]]), () => undefined, { idleMs: -1 });
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now, githubBudget: () => slow2 });
    resumer.start(3_600_000);
    const t4 = tasks.create({ cwd: home, title: "t4", prompt: "go", runner: "claude" });
    await settle();
    resumer.cancel(t4.id);
    release2(budget);
    await settle();
    expect(db.getTask(t4.id)!.resumeAt).toBeNull();
    expect(statuses(t4.id).at(-1)).toContain("取り消しました");
    expect(await resumer.tick()).toEqual([]);
    resumer.stop();
    await tasks.shutdown();

    // 中断 of the finished task while the read is pending: the same; and two limited turns in a row with reads still
    // open each keep their own marker — the older answer plans nothing, the newer turn gets its plan
    const reads: Array<(b: typeof budget) => void> = [];
    tasks = new TaskManager(db, new Map([["claude", fakeAdapter([GH_TURN, GH_TURN, GH_TURN, OK_TURN], starts, sends, ctl)]]), () => undefined, { idleMs: -1 });
    resumer = new RateLimitResumer(db, tasks, { enabled: () => enabled, now: () => now, githubBudget: () => new Promise((r) => reads.push(r)) });
    resumer.start(3_600_000);
    const t5 = tasks.create({ cwd: home, title: "t5", prompt: "go", runner: "claude" });
    await settle();
    await tasks.abort(t5.id);
    reads.shift()!(budget);
    await settle();
    expect(db.getTask(t5.id)!.resumeAt).toBeNull();
    const t6 = tasks.create({ cwd: home, title: "t6", prompt: "go", runner: "claude" });
    await settle();
    await tasks.send(t6.id, "もう一度"); // the second turn meets the limit too; both reads are open
    await settle();
    expect(reads).toHaveLength(2);
    reads.shift()!(budget); // the first turn's answer: superseded, and it must not take the second turn's marker
    await settle();
    expect(db.getTask(t6.id)!.resumeAt).toBeNull();
    reads.shift()!(budget);
    await settle();
    expect(db.getTask(t6.id)).toMatchObject({ resumeAt: GH_RESET * 1000 + RESUME_MARGIN_MS, resumeReason: "github" });
    resumer.cancel(t6.id);
    resumer.stop();
    await tasks.shutdown();

    // the follow-up could not be sent: the retry keeps the GitHub reason, and sends the GitHub prompt when it can
    boot([GH_TURN, OK_TURN]);
    const t3 = tasks.create({ cwd: home, title: "t3", prompt: "go", runner: "claude" });
    await settle();
    now = db.getTask(t3.id)!.resumeAt! + 1;
    ctl.failSend = true;
    expect(await resumer.tick()).toEqual([]);
    expect(db.getTask(t3.id)).toMatchObject({ resumeAt: now + LATE_RETRY_MS, resumeReason: "github" });
    now += LATE_RETRY_MS + 1;
    expect(await resumer.tick()).toEqual([t3.id]);
    await settle();
    expect(sends.at(-1)).toBe(GITHUB_RESUME_PROMPT);
  });

  test("the budget not readable: a fallback delay; back already: a short retry; 「今すぐ再開」sends the GitHub follow-up and the daemon-stop prompt is not it", async () => {
    budget = null;
    boot([GH_TURN, OK_TURN, OK_TURN]);
    const t = tasks.create({ cwd: home, title: "t", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t.id)!.resumeAt).toBe(now + FALLBACK_DELAY_MS);
    expect(statuses(t.id).at(-1)).toContain("残量を読めない");
    await resumer.resumeNow(t.id);
    await settle();
    expect(sends.at(-1)).toBe(GITHUB_RESUME_PROMPT);
    expect(db.getTask(t.id)!.resumeAt).toBeNull();
    expect(lastStopWasDaemon(db.listEvents(t.id).map((e) => e.ev))).toBe(false);
    // the note alone decides: a daemon stop and its follow-up before it do not make the next resume the stop's
    expect(lastStopWasDaemon([{ t: "status", text: `${STOP_NOTE}（1 回目）` }, { t: "message.delta", role: "user", text: STOP_RESUME_PROMPT }, { t: "status", text: `${GITHUB_NOTE}: x。01:00 に自動再開します` }])).toBe(false);
    // back already (the host's wait is over): a short retry, not a wait until a reset that passed
    budget = { remaining: 4000, limit: 5000, resetsAt: GH_RESET };
    resumer.stop();
    await tasks.shutdown();
    boot([GH_TURN, OK_TURN]);
    const t2 = tasks.create({ cwd: home, title: "t2", prompt: "go", runner: "claude" });
    await settle();
    expect(db.getTask(t2.id)!.resumeAt).toBe(now + LATE_RETRY_MS);
  });
});

describe("fallbackRunner", () => {
  const now = Date.parse("2026-10-24T03:00:00Z");
  const later = Math.floor(now / 1000) + 3600; // seconds, like the quota rows
  const rows = (q: Partial<Record<RunnerId, Array<[string, number, number]>>>) => (r: RunnerId) => (q[r] ?? []).map(([window, utilization, resetsAt]) => ({ window, utilization, resetsAt }));
  const all = () => true;
  const cfg = (fallback: RunnerId[], fallbackAt = 0.9) => ({ fallback, fallbackAt });
  test.each<[string, RunnerId, RunnerId[], Partial<Record<RunnerId, Array<[string, number, number]>>>, (r: RunnerId) => boolean, RunnerId, boolean]>([
    ["not at its limit: as it is", "claude", ["codex"], { claude: [["five_hour", 0.89, later]] }, all, "claude", false],
    ["at its limit: the order's next", "claude", ["claude", "codex", "custom:sample"], { claude: [["five_hour", 0.95, later]] }, all, "codex", true],
    ["after the last, back to the head", "custom:sample", ["claude", "codex", "custom:sample"], { "custom:sample": [["five_hour", 0.95, later]] }, all, "claude", true],
    ["not in the order: from the head", "claude", ["codex", "custom:sample"], { claude: [["seven_day", 1, later]] }, all, "codex", true],
    ["the next at its limit too: skipped", "claude", ["claude", "codex", "custom:sample"], { claude: [["five_hour", 0.95, later]], codex: [["seven_day", 0.9, later]] }, all, "custom:sample", true],
    ["an undetected one: skipped", "claude", ["codex", "custom:sample"], { claude: [["five_hour", 0.95, later]] }, (r) => r !== "codex", "custom:sample", true],
    ["every one at its limit: the decided one", "claude", ["codex"], { claude: [["five_hour", 0.95, later]], codex: [["five_hour", 0.99, later]] }, all, "claude", false],
    ["an empty order: the decided one", "claude", [], { claude: [["five_hour", 1, later]] }, all, "claude", false],
    ["a window that has reset is not the limit", "claude", ["codex"], { claude: [["five_hour", 1, Math.floor(now / 1000) - 1]] }, all, "claude", false],
  ])("%s", (_, runner, fallback, q, installed, want, moved) => {
    const r = fallbackRunner(runner, cfg(fallback), rows(q), installed, now);
    expect(r.runner).toBe(want);
    expect(!!r.from).toBe(moved);
  });

  test("held: the decided runner at its limit with no alternative names its window; an empty order too; a moved or free one has none", () => {
    const hotRow = { claude: [["five_hour", 0.95, later] as [string, number, number]], codex: [["five_hour", 0.99, later] as [string, number, number]] };
    const want = { runner: "claude" as RunnerId, window: "five_hour", utilization: 0.95, resetsAt: later * 1000 };
    expect(fallbackRunner("claude", cfg(["codex"]), rows(hotRow), all, now)).toEqual({ runner: "claude", held: want });
    expect(fallbackRunner("claude", cfg([]), rows(hotRow), all, now)).toEqual({ runner: "claude", held: want });
    expect(fallbackRunner("claude", cfg(["codex"]), rows({ claude: hotRow.claude }), all, now).held).toBeUndefined(); // moved
    expect(fallbackRunner("claude", cfg([]), rows({ claude: [["five_hour", 0.5, later]] }), all, now)).toEqual({ runner: "claude" });
  });

  test("from names the window; the note is the transcript's line", () => {
    const r = fallbackRunner("claude", cfg(["codex"], 0.8), rows({ claude: [["five_hour", 0.5, later], ["seven_day", 0.85, later]] }), () => true, now);
    expect(r).toEqual({ runner: "codex", from: { runner: "claude", window: "seven_day", utilization: 0.85, resetsAt: later * 1000 } });
    expect(fallbackNote(r.runner, r.from!, now)).toBe(`claude が上限（0.85、${fmtTime(later * 1000, now)} に戻る）のため codex で開始`);
  });
});

describe("fmtTime: JST whatever the daemon's time zone", () => {
  test("fmtTime: the same JST day → HH:MM; another JST day → M/D HH:MM", () => {
    const now = Date.parse("2026-10-19T08:03:00Z");
    expect(fmtTime(now, now)).toBe("17:03");
    expect(fmtTime(Date.parse("2026-10-19T15:30:00Z"), now)).toBe("10/20 00:30");
  });
});
