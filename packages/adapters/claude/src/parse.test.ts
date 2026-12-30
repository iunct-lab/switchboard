// test-reads: none
import { recordingText, skipRecordings, assertRecordings } from "../../../../scripts/recordings.ts";
import { describe, expect, test } from "bun:test";
import { AgentEvent, QUESTION_DEFERRED_REPLY } from "@switchboard/protocol";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountName, buildArgs, childEnv, otelEnv, CLAUDE_EFFORTS, CLAUDE_LOGIN_HINT, CLAUDE_MODELS, CLAUDE_PERMISSION_MODES, cliDefaultModelFromSettings, createClaudeAdapter, loginStatus, sessionEnv, subagentEnv, claudeBedrockModel, readClaudeModel } from "./index.ts";
import { askQuestionsOf, createClaudeParser, permissionResponseLine, setPermissionModeLine, summarizeToolInput } from "./parse.ts";

const fixture = recordingText("packages/adapters/claude/fixtures/write-with-permission.jsonl");
const resumeFixture = recordingText("packages/adapters/claude/fixtures/resume-turn.jsonl");
const forkFixture = recordingText("packages/adapters/claude/fixtures/fork-turn.jsonl");
const forkToolFixture = recordingText("packages/adapters/claude/fixtures/fork-turn-tool.jsonl");
const resumeMissingFixture = recordingText("packages/adapters/claude/fixtures/resume-missing.jsonl");
const resumeCostFixture = recordingText("packages/adapters/claude/fixtures/resume-cost.jsonl");
const backgroundFixture = recordingText("packages/adapters/claude/fixtures/background-notification.jsonl");
const hookHeartbeatFixture = recordingText("packages/adapters/claude/fixtures/hook-heartbeat.jsonl");
const guardUnavailableFixture = recordingText("packages/adapters/claude/fixtures/guard-unavailable.jsonl");

function replay() {
  const p = createClaudeParser();
  const events = fixture.split("\n").flatMap((l) => p.feed(l));
  return events;
}

/** A Claude home with no synced skills, so a test of the settings does not read this machine's. */
const emptyHome = () => mkdtempSync(join(tmpdir(), "switchboard.nohome."));

describe("claude stream-json → AgentEvent (recorded replay)", () => {
  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/write-with-permission.jsonl"))("every emitted event validates against the protocol schema", () => {
    assertRecordings("packages/adapters/claude/fixtures/write-with-permission.jsonl");
    for (const ev of replay()) expect(() => AgentEvent.parse(ev)).not.toThrow();
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/write-with-permission.jsonl"))("session.start carries the runner session id, cwd and model", () => {
    assertRecordings("packages/adapters/claude/fixtures/write-with-permission.jsonl");
    const start = replay().find((e) => e.t === "session.start");
    expect(start).toBeDefined();
    if (start?.t !== "session.start") throw new Error();
    expect(start.runner).toBe("claude");
    expect(start.runnerSessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(start.cwd).toBe("/tmp/spike");
    expect(start.model).toBe("claude-haiku-4-5-20251001");
    expect(start.runnerVersion).toBe("2.1.261");
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/write-with-permission.jsonl"))("a Write tool call surfaces as tool.call → permission.ask → tool.result(ok)", () => {
    assertRecordings("packages/adapters/claude/fixtures/write-with-permission.jsonl");
    const evs = replay();
    const call = evs.find((e) => e.t === "tool.call");
    const ask = evs.find((e) => e.t === "permission.ask");
    const res = evs.find((e) => e.t === "tool.result");
    if (call?.t !== "tool.call" || ask?.t !== "permission.ask" || res?.t !== "tool.result") throw new Error("missing events");
    expect(call.name).toBe("Write");
    expect(call.summary).toBe("/tmp/spike/spike-note.txt");
    expect(ask.kind).toBe("write");
    expect(ask.tool).toBe("Write");
    expect(ask.toolUseId).toBe(call.id);
    expect(res.id).toBe(call.id);
    expect(res.ok).toBe(true);
    expect(evs.indexOf(call)).toBeLessThan(evs.indexOf(ask));
    expect(evs.indexOf(ask)).toBeLessThan(evs.indexOf(res));
    // the successful Write becomes an artifact(diff) for the 差分 tab
    const art = evs.find((e) => e.t === "artifact");
    if (art?.t !== "artifact") throw new Error("no artifact");
    expect(art).toMatchObject({ kind: "diff", path: "/tmp/spike/spike-note.txt" });
    expect(evs.indexOf(art)).toBeGreaterThan(evs.indexOf(res));
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/write-with-permission.jsonl"))("assistant text is emitted once (streamed deltas win over the assistant echo)", () => {
    assertRecordings("packages/adapters/claude/fixtures/write-with-permission.jsonl");
    const text = replay()
      .filter((e) => e.t === "message.delta" && e.role === "assistant")
      .map((e) => (e.t === "message.delta" ? e.text : ""))
      .join("");
    expect(text).toContain("Created `spike-note.txt`");
    expect(text.split("Created `spike-note.txt`").length).toBe(2);
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/write-with-permission.jsonl"))("quota comes from rate_limit_event with both windows", () => {
    assertRecordings("packages/adapters/claude/fixtures/write-with-permission.jsonl");
    const q = replay().find((e) => e.t === "quota");
    if (q?.t !== "quota") throw new Error();
    expect(q.runner).toBe("claude");
    expect(q.windows.five_hour?.utilization).toBeCloseTo(0.16);
    expect(q.windows.seven_day?.utilization).toBeCloseTo(0.02);
    expect(q.limitType).toBe("five_hour");
    expect(q.status).toBe("allowed");
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/write-with-permission.jsonl"))("result yields reported usage with cost, then session.end ok", () => {
    assertRecordings("packages/adapters/claude/fixtures/write-with-permission.jsonl");
    const evs = replay();
    const usage = evs.filter((e) => e.t === "usage" && e.source === "reported");
    expect(usage.length).toBe(1);
    const u = usage[0];
    if (u?.t !== "usage") throw new Error();
    expect(u.costUsd).toBeCloseTo(0.021436, 6);
    expect(u.model).toBe("claude-haiku-4-5-20251001");
    expect(u.outputTokens).toBe(398); // modelUsage's, with what subagents spent; result.usage says 385
    expect(u.cumulative).toBe(true);
    const end = evs.at(-1);
    expect(end?.t).toBe("session.end");
    if (end?.t === "session.end") expect(end.status).toBe("ok");
  });
});

describe("result → usage per model", () => {
  test("every model of modelUsage is its own cumulative usage, with that model's cost and tokens", () => {
    const p = createClaudeParser();
    const evs = p.feed(JSON.stringify({
      type: "result", subtype: "success", total_cost_usd: 1.25,
      usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 },
      modelUsage: {
        "claude-opus-5-5": { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40, costUSD: 1.0 },
        "claude-haiku-5-5": { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.25 },
      },
    }));
    expect(evs.filter((e) => e.t === "usage")).toEqual([
      { t: "usage", source: "reported", model: "claude-opus-5-5", inputTokens: 10, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 40, costUsd: 1.0, cumulative: true },
      { t: "usage", source: "reported", model: "claude-haiku-5-5", inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.25, cumulative: true },
    ]);
    expect(evs.at(-1)?.t).toBe("session.end");
  });
});

describe("--resume (recorded against Claude Code 2.1.261)", () => {
  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/resume-turn.jsonl"))("a resumed process re-announces the same session id and answers from the earlier context", () => {
    assertRecordings("packages/adapters/claude/fixtures/resume-turn.jsonl");
    const p = createClaudeParser();
    const evs = resumeFixture.split("\n").flatMap((l) => p.feed(l));
    for (const ev of evs) expect(() => AgentEvent.parse(ev)).not.toThrow();
    const start = evs.find((e) => e.t === "session.start");
    if (start?.t !== "session.start") throw new Error();
    // the id comes from the recording's init line: an id of a real run is not written into the tests
    const init = resumeFixture.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)).find((m) => m.type === "system" && m.subtype === "init");
    expect(init?.session_id).toBeString();
    expect(start.runnerSessionId).toBe(init.session_id);
    const text = evs.filter((e) => e.t === "message.delta" && e.role === "assistant").map((e) => (e.t === "message.delta" ? e.text : "")).join("");
    expect(text.toLowerCase()).toContain("pelican"); // the word was only ever said in the previous process
    expect(evs.at(-1)?.t).toBe("session.end");
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/resume-turn.jsonl"))("1-hour cache writes come out separately, from the stream's iterations and from the result", () => {
    assertRecordings("packages/adapters/claude/fixtures/resume-turn.jsonl");
    const p = createClaudeParser();
    const usage = resumeFixture.split("\n").flatMap((l) => p.feed(l)).filter((e) => e.t === "usage");
    // the result's figures are modelUsage's, which has no 1-hour split (the cost is the runner's own)
    expect(usage.map((e) => (e.t === "usage" ? [e.source, e.cacheWriteTokens, e.cacheWrite1hTokens] : []))).toEqual([["turn", 585, 585], ["reported", 585, undefined]]);
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/fork-turn.jsonl"))("fork: new session id, answers pelican not heron (Claude Code 2.1.314)", () => {
    assertRecordings("packages/adapters/claude/fixtures/fork-turn.jsonl");
    // one process of two turns (pelican, then heron), a process forked at the first turn's session.end.turn, and the parent resumed after it
    const p = createClaudeParser();
    const events = forkFixture.split("\n").flatMap((l) => p.feed(l));
    for (const ev of events) expect(() => AgentEvent.parse(ev)).not.toThrow();
    const ends = events.filter((e) => e.t === "session.end");
    const lines = forkFixture.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    const assistants = lines.filter((m) => m.type === "assistant").map((m) => m.uuid);
    expect(ends.map((e) => (e.t === "session.end" ? e.turn : undefined))).toEqual(assistants); // each turn here is one assistant line
    const sessions = [...new Set(lines.filter((m) => m.subtype === "init").map((m) => m.session_id))];
    expect(sessions).toHaveLength(2);
    expect(lines.filter((m) => m.subtype === "init").at(-1).session_id).toBe(sessions[0]); // the parent keeps its id
    const [fork, parent] = lines.filter((m) => m.type === "result").slice(-2).map((m) => (m.result as string).toLowerCase());
    expect(fork).toContain("pelican");
    expect(fork).not.toContain("heron");
    expect(parent).toContain("heron");
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/fork-turn-tool.jsonl"))("fork from a turn with a tool call: turn is its last assistant line, the fork still knows the result (Claude Code 2.1.314)", () => {
    assertRecordings("packages/adapters/claude/fixtures/fork-turn-tool.jsonl");
    // a turn that reads pelican from a file (tool_use line, then text line), a turn that changes it, a fork at the first turn, the parent resumed
    const p = createClaudeParser();
    const ends = forkToolFixture.split("\n").flatMap((l) => p.feed(l)).filter((e) => e.t === "session.end");
    const lines = forkToolFixture.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    const firstTurn = lines.slice(0, lines.findIndex((m) => m.type === "result")).filter((m) => m.type === "assistant");
    expect(firstTurn.map((m) => m.message.content[0].type)).toEqual(["tool_use", "text"]);
    expect(ends[0]?.t === "session.end" && ends[0].turn).toBe(firstTurn[1].uuid);
    const [fork, parent] = lines.filter((m) => m.type === "result").slice(-2).map((m) => (m.result as string).toLowerCase());
    expect(fork).toContain("pelican");
    expect(parent).toContain("heron");
  });

  test("session.end carries the last assistant uuid as turn; a subagent's line and an earlier turn's do not count", () => {
    const p = createClaudeParser();
    const feed = (m: object) => p.feed(JSON.stringify(m));
    const result = { type: "result", subtype: "success", result: "x" };
    feed({ type: "assistant", uuid: "u1", message: { content: [] } });
    feed({ type: "assistant", uuid: "sub", parent_tool_use_id: "toolu_1", message: { content: [] } });
    const end = feed(result).find((e) => e.t === "session.end");
    expect(end?.t === "session.end" && end.turn).toBe("u1");
    const next = feed(result).find((e) => e.t === "session.end");
    expect(next?.t === "session.end" && next.turn).toBeUndefined();
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/resume-missing.jsonl"))("resuming a session that no longer exists yields session.end(error) from the result line", () => {
    assertRecordings("packages/adapters/claude/fixtures/resume-missing.jsonl");
    const p = createClaudeParser();
    const evs = resumeMissingFixture.split("\n").flatMap((l) => p.feed(l));
    const end = evs.find((e) => e.t === "session.end");
    if (end?.t !== "session.end") throw new Error("no session.end");
    expect(end.status).toBe("error");
    expect(end.summary).toBe("error_during_execution");
    expect(evs.filter((e) => e.t === "usage" && e.source === "reported")).toHaveLength(0); // modelUsage is empty: nothing spent
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/resume-cost.jsonl"))("the result's cost is the session's running total, and --resume carries it on (Claude Code 2.1.311)", () => {
    assertRecordings("packages/adapters/claude/fixtures/resume-cost.jsonl");
    // two processes of one session: the second was started with --resume
    const results = resumeCostFixture.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l)).filter((m) => m.type === "result");
    expect(results).toHaveLength(2);
    expect(results[1].session_id).toBe(results[0].session_id);
    const p = createClaudeParser();
    const usage = resumeCostFixture.split("\n").flatMap((l) => p.feed(l)).filter((e) => e.t === "usage" && e.source === "reported");
    for (const ev of usage) expect(() => AgentEvent.parse(ev)).not.toThrow();
    const [a, b] = usage.map((e) => (e.t === "usage" ? e : null))!;
    expect([a?.model, b?.model, a?.cumulative, b?.cumulative]).toEqual(["claude-haiku-5-5", "claude-haiku-5-5", true, true]);
    // the resumed process does not start again from 0: its total includes the first process's, and so do its tokens
    expect(b!.costUsd!).toBeGreaterThan(a!.costUsd!);
    expect(b!.costUsd).toBe(results[1].total_cost_usd);
    expect(b!.cacheWriteTokens).toBe(a!.cacheWriteTokens + results[1].usage.cache_creation_input_tokens);
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/background-notification.jsonl"))("background jobs: the count goes up in the turn, back to 0 on the notification, and the process starts a turn of its own (Claude Code 2.1.311)", () => {
    assertRecordings("packages/adapters/claude/fixtures/background-notification.jsonl");
    // one live process: a turn that starts `sleep 15` with run_in_background and ends, then the job's notification
    const p = createClaudeParser();
    const events = backgroundFixture.split("\n").flatMap((l) => p.feed(l));
    for (const ev of events) expect(() => AgentEvent.parse(ev)).not.toThrow();
    const flow = events.filter((e) => e.t === "session.start" || e.t === "session.end" || e.t === "background").map((e) => (e.t === "background" ? `background ${e.count}` : e.t));
    expect(flow).toEqual(["session.start", "background 1", "session.end", "background 0", "session.start", "session.end"]);
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/hook-heartbeat.jsonl"))("hook heartbeat: each tool_progress heartbeat of a long Stop hook replays as hook.progress, the other events are those of a turn without it (Claude Code 2.1.332)", () => {
    assertRecordings("packages/adapters/claude/fixtures/hook-heartbeat.jsonl");
    // a `Stop` hook of `sleep 25` with CLAUDE_CODE_HOOK_HEARTBEAT_INTERVAL_MS=5000: five heartbeat lines, no --include-hook-events
    const lines = hookHeartbeatFixture.split("\n");
    const p = createClaudeParser();
    const all = lines.flatMap((l) => p.feed(l));
    for (const ev of all) expect(() => AgentEvent.parse(ev)).not.toThrow();
    expect(all.filter((e) => e.t === "hook.progress")).toEqual(Array.from({ length: 5 }, () => ({ t: "hook.progress", hook: "Stop", startedAt: null })));
    const q = createClaudeParser();
    const without = lines.filter((l) => !l.includes('"heartbeat":true')).flatMap((l) => q.feed(l));
    expect<unknown>(all.filter((e) => e.t !== "hook.progress")).toEqual(without);
    // a progress line of an ordinary tool (no `heartbeat`) is still dropped
    expect(createClaudeParser().feed('{"type":"tool_progress","tool_use_id":"toolu_1","tool_name":"Bash","elapsed_time_seconds":3}')).toEqual([]);
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/guard-unavailable.jsonl"))("guard unavailable (fixtures/guard-unavailable.jsonl): the blocked Bash replays as tool.result ok:false with the hook's reason (Claude Code 2.1.311)", () => {
    assertRecordings("packages/adapters/claude/fixtures/guard-unavailable.jsonl");
    // the guard in --settings points at a path that does not exist, with onFailure "block"; the model runs `touch ./made` once
    const p = createClaudeParser();
    const events = guardUnavailableFixture.split("\n").flatMap((l) => p.feed(l));
    for (const ev of events) expect(() => AgentEvent.parse(ev)).not.toThrow();
    const call = events.find((e) => e.t === "tool.call" && e.name === "Bash");
    if (call?.t !== "tool.call") throw new Error("no Bash tool.call");
    const result = events.find((e) => e.t === "tool.result" && e.id === call.id);
    if (result?.t !== "tool.result") throw new Error("no tool.result for the Bash call");
    expect(result.ok).toBe(false);
    expect(result.summary).toContain("PreToolUse:Bash hook error");
    expect(result.summary).toContain('blocking because onFailure is "block"');
  });

  test("sessionEnv: the task's own temp directory is the claude process's TMPDIR, and nothing else is changed without it", () => {
    const base = { cwd: "/w", scope: ["/w"], prompt: "p", env: { A: "1" } };
    expect(sessionEnv({ ...base, privateTmp: "/home/u/.switchboard/tmp/task_x" }).TMPDIR).toBe("/home/u/.switchboard/tmp/task_x");
    expect(sessionEnv({ ...base, privateTmp: "/p" }).A).toBe("1");
    expect(sessionEnv(base).TMPDIR).toBe(process.env.TMPDIR);
  });

  test("buildArgs: a new session takes the given id once; a resume and a fork take none", () => {
    const args = buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", sessionId: "new-id" });
    expect(args.filter((a) => a === "--session-id")).toHaveLength(1);
    expect(args[args.indexOf("--session-id") + 1]).toBe("new-id");
    expect(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p" })).not.toContain("--session-id");
    expect(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", sessionId: "new-id", resumeSessionId: "abc" })).not.toContain("--session-id");
    expect(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", sessionId: "new-id", resumeSessionId: "abc", fork: { turn: "u1" } })).not.toContain("--session-id");
    expect(createClaudeAdapter().takesSessionId).toBe(true);
  });

  test("buildArgs passes --resume and never --no-session-persistence", () => {
    const args = buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", resumeSessionId: "abc" });
    expect(args.slice(args.indexOf("--resume"), args.indexOf("--resume") + 2)).toEqual(["--resume", "abc"]);
    expect(args).not.toContain("--no-session-persistence");
  });

  test("buildArgs: fork passes --fork-session and --resume-session-at; a plain resume does not", () => {
    const args = buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", resumeSessionId: "abc", fork: { turn: "u1" } });
    expect(args.slice(args.indexOf("--resume"), args.indexOf("--resume") + 5)).toEqual(["--resume", "abc", "--fork-session", "--resume-session-at", "u1"]);
    expect(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", resumeSessionId: "abc" })).not.toContain("--fork-session");
  });

  test("buildArgs: persistSession false adds --no-session-persistence; unset, true or a resume does not", () => {
    expect(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", persistSession: false })).toContain("--no-session-persistence");
    expect(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p" })).not.toContain("--no-session-persistence");
    expect(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", persistSession: true })).not.toContain("--no-session-persistence");
    const resumed = buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", persistSession: false, resumeSessionId: "abc" });
    expect(resumed).toContain("--resume");
    expect(resumed).not.toContain("--no-session-persistence");
  });

  test("buildArgs: effort becomes --effort, also on a resume; none when unset or empty", () => {
    const flag = (args: string[]) => (args.includes("--effort") ? args[args.indexOf("--effort") + 1] : undefined);
    expect(flag(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", effort: "high" }))).toBe("high");
    expect(flag(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", effort: "low", resumeSessionId: "abc" }))).toBe("low");
    expect(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p" })).not.toContain("--effort");
    expect(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", effort: "" })).not.toContain("--effort");
  });

  test("buildArgs: guards become one PreToolUse Bash hook in --settings, none without guards", () => {
    const args = buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", guards: ["'/k/ops-kit/bin/deny-shared-tmp'", "/k/other"] }, ["--x"], emptyHome());
    const at = args.indexOf("--settings");
    expect(JSON.parse(args[at + 1]!)).toEqual({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "'/k/ops-kit/bin/deny-shared-tmp'", onFailure: "block" }, { type: "command", command: "/k/other", onFailure: "block" }] }] },
    });
    expect(args.at(-1)).toBe("--x");
    expect(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p" }, [], emptyHome())).not.toContain("--settings");
    expect(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", guards: [] }, [], emptyHome())).not.toContain("--settings");
  });

  test("buildArgs: synced skills from the manifests go to skillOverrides as off, alone or beside the hooks; no manifest adds nothing", () => {
    const home = mkdtempSync(join(tmpdir(), "switchboard.skills."));
    try {
      const settings = (o: { guards?: string[] } = {}) => {
        const args = buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", ...o }, [], home);
        const at = args.indexOf("--settings");
        return at < 0 ? undefined : JSON.parse(args[at + 1]!);
      };
      expect(settings()).toBeUndefined();
      mkdirSync(join(home, "skills", "synced", "a"), { recursive: true });
      mkdirSync(join(home, "skills", "synced", "b"), { recursive: true });
      mkdirSync(join(home, "skills", "synced", "broken"), { recursive: true });
      writeFileSync(join(home, "skills", "synced", "a", "manifest.json"), JSON.stringify({ skills: [{ name: "docx" }, { name: "pdf" }] }));
      writeFileSync(join(home, "skills", "synced", "b", "manifest.json"), JSON.stringify({ skills: [{ name: "xlsx" }, { skillId: "no-name" }] }));
      writeFileSync(join(home, "skills", "synced", "broken", "manifest.json"), "{not json");
      const off = { "anthropic-skills:docx": "off", "anthropic-skills:pdf": "off", "anthropic-skills:xlsx": "off" };
      expect(settings()).toEqual({ skillOverrides: off });
      expect(settings({ guards: ["/k/guard"] })).toEqual({
        hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/k/guard", onFailure: "block" }] }] },
        skillOverrides: off,
      });
      // the names are read at every start: a manifest that lost a skill stops switching it off
      writeFileSync(join(home, "skills", "synced", "a", "manifest.json"), JSON.stringify({ skills: [{ name: "docx" }] }));
      expect(Object.keys(settings()!.skillOverrides).sort()).toEqual(["anthropic-skills:docx", "anthropic-skills:xlsx"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("task settings allow skill operations: allow goes to permissions.allow in the same --settings as the hooks", () => {
    const settings = (o: { guards?: string[]; allow?: string[] }) => {
      const args = buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", ...o }, [], emptyHome());
      expect(args.filter((a) => a === "--settings").length).toBeLessThanOrEqual(1);
      const at = args.indexOf("--settings");
      return at < 0 ? undefined : JSON.parse(args[at + 1]!);
    };
    const hook = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/k/guard", onFailure: "block" }] }] };
    const allow = ["Bash(bun scripts/merge-gate.ts:*)", "Edit(//w/ops-kit/skills/**)"];
    expect(settings({ guards: ["/k/guard"], allow })).toEqual({ hooks: hook, permissions: { allow } });
    expect(settings({ allow })).toEqual({ permissions: { allow } });
    expect(settings({ guards: ["/k/guard"] })).toEqual({ hooks: hook });
    expect(settings({})).toBeUndefined();
    expect(settings({ guards: [], allow: [] })).toBeUndefined();
  });

  test("buildArgs: a one-off turn switches the commit attribution off, beside the other settings; a Task and a resume keep it", () => {
    const settings = (o: { persistSession?: boolean; resumeSessionId?: string; guards?: string[] }) => {
      const args = buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", ...o }, [], emptyHome());
      expect(args.filter((a) => a === "--settings").length).toBeLessThanOrEqual(1);
      const at = args.indexOf("--settings");
      return at < 0 ? undefined : JSON.parse(args[at + 1]!);
    };
    const attribution = { commit: "", pr: "" };
    expect(settings({ persistSession: false })).toEqual({ attribution });
    expect(settings({ persistSession: false, guards: ["/k/guard"] })).toEqual({
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "/k/guard", onFailure: "block" }] }] },
      attribution,
    });
    expect(settings({})).toBeUndefined();
    expect(settings({ persistSession: true })).toBeUndefined();
    expect(settings({ persistSession: false, resumeSessionId: "abc" })).toBeUndefined();
  });

  test("buildArgs: always --strict-mcp-config with only the handed MCP servers in --mcp-config", () => {
    const config = (args: string[]) => (args.includes("--strict-mcp-config") ? args[args.indexOf("--mcp-config") + 1] : undefined);
    expect(config(buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p" }))).toBe('{"mcpServers":{}}');
    const playwright = { command: "npx", args: ["@playwright/mcp@latest", "--headless"] };
    const args = buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", mcpServers: { playwright } }, ["--x"]);
    expect(JSON.parse(config(args)!)).toEqual({ mcpServers: { playwright } });
    expect(args.at(-1)).toBe("--x");
  });
});

describe("live permission mode switch (fake claude binary that records stdin)", () => {
  test("setPermissionMode writes the control request and settles on the control_response (refusal rejects, success resolves)", async () => {
    const { mkdtempSync, writeFileSync, chmodSync, rmSync, readFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "fake-claude-mode-"));
    const bin = join(dir, "claude");
    // Answers like 2.1.263: an unknown mode gets an error response, a known one success + the system/status echo.
    writeFileSync(
      bin,
      `#!/bin/sh
while IFS= read -r line; do
  printf '%s\\n' "$line" >> "${dir}/stdin.log"
  case "$line" in
    *set_permission_mode*bogus*) echo '{"type":"control_response","response":{"subtype":"error","request_id":"mode-1","error":"Cannot set permission mode: must be one of acceptEdits, auto, bypassPermissions, default, dontAsk, plan"}}';;
    *set_permission_mode*) echo '{"type":"control_response","response":{"subtype":"success","request_id":"mode-2","response":{"mode":"plan"}}}'; echo '{"type":"system","subtype":"status","status":null,"permissionMode":"plan"}';;
  esac
done
`,
    );
    chmodSync(bin, 0o755);
    try {
      const events: AgentEvent[] = [];
      const session = createClaudeAdapter({ bin }).start({ cwd: dir, scope: [dir], prompt: "hi", permissionMode: "auto" }, (e) => events.push(e));
      await expect(session.setPermissionMode!("bogus")).rejects.toThrow(/must be one of/);
      await session.setPermissionMode!("plan");
      await new Promise((r) => setTimeout(r, 200)); // the system/status echo follows the response, possibly in a later chunk
      expect(events.find((e) => e.t === "status" && e.text === "permission mode: plan")).toBeDefined();
      await session.close({ graceMs: 2000 });
      const lines = readFileSync(join(dir, "stdin.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(lines.map((l) => l.request?.subtype ?? l.type)).toEqual(["initialize", "user", "set_permission_mode", "set_permission_mode"]);
      expect(lines.slice(2).map((l) => l.request.mode)).toEqual(["bogus", "plan"]);
      await expect(session.setPermissionMode!("plan")).rejects.toThrow(/exited/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("process exit without a result line (fake claude binary)", () => {
  test("stderr becomes an error event and exited resolves with the exit code", async () => {
    const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "fake-claude-"));
    const bin = join(dir, "claude");
    writeFileSync(bin, "#!/bin/sh\necho 'No conversation found with session ID: 0000' 1>&2\nexit 1\n");
    chmodSync(bin, 0o755);
    try {
      const events: AgentEvent[] = [];
      const session = createClaudeAdapter({ bin }).start({ cwd: dir, scope: [dir], prompt: "hi", resumeSessionId: "0000" }, (e) => events.push(e));
      expect(await session.exited).toBe(1);
      const err = events.find((e) => e.t === "error");
      if (err?.t !== "error") throw new Error("no error event");
      expect(err.message).toContain("No conversation found with session ID: 0000");
      // an abort after the fact reports nothing: the turn never started
      await session.abort();
      expect(events.filter((e) => e.t === "session.end")).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("spawn plumbing", () => {
  test("child env drops the parent's Claude Code markers but keeps the rest", () => {
    const env = childEnv({ PATH: "/bin", CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "x", CLAUDE_PID: "1", HOME: "/h" });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
    // what the daemon adds (StartOptions.env) goes over what is inherited
    expect(childEnv({ PATH: "/bin", HOME: "/h" }, { PATH: "/kit/bin:/bin" })).toEqual({ PATH: "/kit/bin:/bin", HOME: "/h" });
  });

  test("subagentEffort: a chosen value becomes CLAUDE_CODE_SUBAGENT_EFFORT, none adds nothing, the parent's same-named variable never passes", () => {
    expect(childEnv({ PATH: "/bin" }, subagentEnv({ subagentEffort: "medium" }))).toEqual({ PATH: "/bin", CLAUDE_CODE_SUBAGENT_EFFORT: "medium" });
    expect(subagentEnv({})).toEqual({});
    const parent = { PATH: "/bin", CLAUDE_CODE_SUBAGENT_EFFORT: "max" };
    expect(childEnv(parent, subagentEnv({}))).toEqual({ PATH: "/bin" });
    expect(childEnv(parent, subagentEnv({ subagentEffort: "low" }))).toEqual({ PATH: "/bin", CLAUDE_CODE_SUBAGENT_EFFORT: "low" });
  });
  test("subagentModel: a chosen value becomes CLAUDE_CODE_SUBAGENT_MODEL, none adds nothing, the parent's same-named variable never passes", () => {
    expect(childEnv({ PATH: "/bin" }, subagentEnv({ subagentModel: "claude-sonnet-5-5" }))).toEqual({ PATH: "/bin", CLAUDE_CODE_SUBAGENT_MODEL: "claude-sonnet-5-5" });
    expect(subagentEnv({})).toEqual({});
    const parent = { PATH: "/bin", CLAUDE_CODE_SUBAGENT_MODEL: "opus" };
    expect(childEnv(parent, subagentEnv({}))).toEqual({ PATH: "/bin" });
    expect(subagentEnv({ subagentEffort: "low", subagentModel: "haiku" })).toEqual({ CLAUDE_CODE_SUBAGENT_EFFORT: "low", CLAUDE_CODE_SUBAGENT_MODEL: "haiku" });
  });

  test("otel: logs go to the loopback endpoint only, metrics and traces none, the parent's OTEL_* dropped", () => {
    const parent = { PATH: "/bin", OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example.com", OTEL_RESOURCE_ATTRIBUTES: "team=x", OTEL_METRICS_EXPORTER: "otlp" };
    expect(childEnv(parent)).toEqual({ PATH: "/bin" });
    const env = childEnv(parent, otelEnv({ otel: { endpoint: "http://127.0.0.1:4791/otel/t1/v1/logs", token: "mcp_t1" } }));
    expect(env).toEqual({
      PATH: "/bin",
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      OTEL_LOGS_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "http://127.0.0.1:4791/otel/t1/v1/logs",
      OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer mcp_t1",
      OTEL_LOG_TOOL_DETAILS: "1",
      OTEL_METRICS_EXPORTER: "none",
      OTEL_TRACES_EXPORTER: "none",
      OTEL_LOGS_EXPORT_INTERVAL: "5000",
    });
    // without an endpoint (cloud, tests) nothing is turned on
    expect(otelEnv({})).toEqual({});
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/classifier-stop.jsonl"))("classifier (recorded on 2.1.312): a stop is a failed tool.result and a status, no permission.ask", () => {
    assertRecordings("packages/adapters/claude/fixtures/classifier-stop.jsonl");
    const p = createClaudeParser();
    const events = recordingText("packages/adapters/claude/fixtures/classifier-stop.jsonl").split("\n").flatMap((l) => p.feed(l));
    for (const ev of events) AgentEvent.parse(ev);
    expect(events.filter((e) => e.t === "permission.ask")).toEqual([]);
    expect(events).toContainEqual({ t: "status", text: "permission denied by runner: Bash" });
    const failed = events.filter((e) => e.t === "tool.result" && !e.ok);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ summary: expect.stringContaining("denied by the Claude Code auto mode classifier") });
  });

  // Recorded on Claude Code 2.1.340 with the adapter's own arguments and environment and nothing else: the wire has no
  // warning line, with and without the four telemetry variables, and the allowed Bash replays as an ok turn.
  for (const [name, file] of [
    ["the four telemetry variables", "auto-check-default.jsonl"],
    ["without the four telemetry variables", "auto-check-default-no-telemetry.jsonl"],
  ] as const) {
    test.skipIf(skipRecordings(`packages/adapters/claude/fixtures/${file}`))(`auto mode's default launch (recorded on 2.1.340, ${name}): no warning line on the wire, the Bash is allowed and the turn ends ok`, () => {
      assertRecordings(`packages/adapters/claude/fixtures/${file}`);
      const text = recordingText(`packages/adapters/claude/fixtures/${file}`);
      expect(text).not.toContain("auto_mode_check_ends");
      const p = createClaudeParser();
      const events = text.split("\n").flatMap((l) => p.feed(l));
      for (const ev of events) AgentEvent.parse(ev);
      expect(events.filter((e) => e.t === "permission.ask")).toEqual([]);
      expect(events.filter((e) => e.t === "tool.result").map((e) => e.ok)).toEqual([true]);
      expect(events.at(-1)).toMatchObject({ t: "session.end", status: "ok" });
    });
  }

  // Recorded on Claude Code 2.1.340 with CLAUDE_CODE_AUTO_MODE_SERVER=0 (the built-in check): the warning is a system
  // line that no event carries, so the turn replays as an ok end, with and without the four telemetry variables.
  for (const [name, file] of [
    ["the four telemetry variables", "auto-check-warning.jsonl"],
    ["without the four telemetry variables", "auto-check-warning-no-telemetry.jsonl"],
  ] as const) {
    test.skipIf(skipRecordings(`packages/adapters/claude/fixtures/${file}`))(`auto mode's built-in check warning (recorded on 2.1.340, ${name}): the warning line is no event, the turn ends ok`, () => {
      assertRecordings(`packages/adapters/claude/fixtures/${file}`);
      const p = createClaudeParser();
      const events = recordingText(`packages/adapters/claude/fixtures/${file}`).split("\n").flatMap((l) => p.feed(l));
      for (const ev of events) AgentEvent.parse(ev);
      expect(JSON.stringify(events)).not.toContain("safety check");
      expect(events.at(-1)).toMatchObject({ t: "session.end", status: "ok", summary: "done" });
    });
  }

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/auto-check-unchecked.jsonl"))("auto mode could not check (recorded on 2.1.340): the Bash is a failed tool.result with the CLI's words, and the turn ends as an error whose summary says the check could not run", () => {
    assertRecordings("packages/adapters/claude/fixtures/auto-check-unchecked.jsonl");
    const p = createClaudeParser();
    const events = recordingText("packages/adapters/claude/fixtures/auto-check-unchecked.jsonl").split("\n").flatMap((l) => p.feed(l));
    for (const ev of events) AgentEvent.parse(ev);
    expect(events.filter((e) => e.t === "permission.ask")).toEqual([]);
    expect(events).toContainEqual({ t: "status", text: "permission denied by runner: Bash" });
    const failed = events.filter((e) => e.t === "tool.result" && !e.ok);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ summary: expect.stringContaining("cannot determine the safety of Bash") });
    expect(events.at(-1)).toMatchObject({ t: "session.end", status: "error", summary: expect.stringContaining("安全確認の仕組みが一時的に使えなかった") });
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/auto-check-ask.jsonl"))("auto mode could not check three times in a row (recorded on 2.1.340): the first two are denials, the third and fourth ask the person with reason classifier", () => {
    assertRecordings("packages/adapters/claude/fixtures/auto-check-ask.jsonl");
    const p = createClaudeParser();
    const events = recordingText("packages/adapters/claude/fixtures/auto-check-ask.jsonl").split("\n").flatMap((l) => p.feed(l));
    for (const ev of events) AgentEvent.parse(ev);
    const denialsAndAsks = events.filter((e) => e.t === "permission.ask" || (e.t === "status" && e.text === "permission denied by runner: Bash"));
    expect(denialsAndAsks.map((e) => e.t)).toEqual(["status", "status", "permission.ask", "permission.ask"]);
    for (const ask of denialsAndAsks.filter((e) => e.t === "permission.ask")) expect(ask).toMatchObject({ reason: "classifier", toolUseId: expect.stringMatching(/^toolu_/) });
    expect(events.at(-1)).toMatchObject({ t: "session.end", status: "error" });
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/classifier-ask.jsonl"))("classifier (recorded on 2.1.314): the first two blocks are stops, the third and later ask the person", () => {
    assertRecordings("packages/adapters/claude/fixtures/classifier-ask.jsonl");
    const p = createClaudeParser();
    const events = recordingText("packages/adapters/claude/fixtures/classifier-ask.jsonl").split("\n").flatMap((l) => p.feed(l));
    for (const ev of events) AgentEvent.parse(ev);
    const stopsAndAsks = events.filter((e) => e.t === "permission.ask" || (e.t === "status" && e.text === "permission denied by runner: Bash"));
    expect(stopsAndAsks.map((e) => e.t)).toEqual(["status", "status", "permission.ask", "permission.ask", "permission.ask"]);
    const asks = stopsAndAsks.filter((e) => e.t === "permission.ask");
    for (const ask of asks) expect(ask).toMatchObject({ reason: "classifier", toolUseId: expect.stringMatching(/^toolu_/) });
  });

  test("permission.ask: a classifier-reasoned can_use_tool carries reason classifier (docs/design/claude-otel.md)", () => {
    // hand-written lines to compare the reasons; the recording above is the real shape of the classifier's ask
    const line = (type?: string) => JSON.stringify({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "x" }, tool_use_id: "toolu_1", ...(type ? { decision_reason_type: type } : {}) } });
    const [ask] = createClaudeParser().feed(line("classifier"));
    expect(AgentEvent.parse(ask)).toMatchObject({ t: "permission.ask", toolUseId: "toolu_1", reason: "classifier" });
    for (const other of [undefined, "rule", "mode"]) {
      const [plain] = createClaudeParser().feed(line(other));
      expect(plain).not.toHaveProperty("reason");
    }
  });

  test("args enable bidirectional stream-json with host-answered permissions and --add-dir for extra scope", () => {
    const args = buildArgs({ cwd: "/repo", scope: ["/repo", "/other"], prompt: "x", model: "haiku", resumeSessionId: "abc" });
    expect(args).toContain("--permission-prompt-tool");
    expect(args[args.indexOf("--permission-prompt-tool") + 1]).toBe("stdio");
    expect(args[args.indexOf("--input-format") + 1]).toBe("stream-json");
    expect(args).toContain("--include-partial-messages");
    expect(args[args.indexOf("--add-dir") + 1]).toBe("/other");
    expect(args.filter((a) => a === "--add-dir").length).toBe(1);
    expect(args[args.indexOf("--resume") + 1]).toBe("abc");
    expect(args[args.indexOf("--model") + 1]).toBe("haiku");
  });

  test("permission mode: auto by default (what an interactive claude starts in; -p alone would be manual), explicit modes pass through", () => {
    const args = buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p" });
    expect(args[args.indexOf("--permission-mode") + 1]).toBe("auto");
    const plan = buildArgs({ cwd: "/w", scope: ["/w"], prompt: "p", permissionMode: "plan" });
    expect(plan[plan.indexOf("--permission-mode") + 1]).toBe("plan");
    expect(plan.filter((a) => a === "--permission-mode")).toHaveLength(1);
    const adapter = createClaudeAdapter();
    expect(adapter.defaultPermissionMode).toBe("auto");
    expect(adapter.permissionModes?.map((m) => m.value)).toEqual(["auto", "acceptEdits", "default", "plan", "dontAsk", "bypassPermissions"]);
    expect(CLAUDE_PERMISSION_MODES.filter((m) => m.danger).map((m) => m.value)).toEqual(["bypassPermissions"]);
  });

  test("set_permission_mode: request line shape and the system/status echo (recorded from 2.1.263)", () => {
    expect(JSON.parse(setPermissionModeLine("mode-1", "acceptEdits"))).toEqual({ type: "control_request", request_id: "mode-1", request: { subtype: "set_permission_mode", mode: "acceptEdits" } });
    const p = createClaudeParser();
    const echo = p.feed('{"type":"system","subtype":"status","status":null,"permissionMode":"acceptEdits","uuid":"u","session_id":"s"}');
    expect(echo).toEqual([{ t: "status", text: "permission mode: acceptEdits" }]);
    // a status message with a status keeps its old mapping
    expect(p.feed('{"type":"system","subtype":"status","status":"requesting","permissionMode":"auto"}')).toEqual([{ t: "status", text: "requesting" }]);
    // the success/error control_response is not an event; the session reports a refusal as a status note
    expect(p.feed('{"type":"control_response","response":{"subtype":"error","request_id":"mode-2","error":"Cannot set permission mode"}}')).toEqual([]);
  });

  test("permission response echoes input on allow and a message on deny", () => {
    const allow = JSON.parse(permissionResponseLine("r1", "allow", { a: 1 }));
    expect(allow.response.response).toEqual({ behavior: "allow", updatedInput: { a: 1 } });
    const deny = JSON.parse(permissionResponseLine("r1", "deny", { a: 1 }, "no"));
    expect(deny.response.response).toEqual({ behavior: "deny", message: "no" });
  });

  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/question-tool.jsonl"))("question tool ends the turn: AskUserQuestion is a question.ask, declined with the deferred reply, and the turn ends ok (2.1.318)", async () => {
    // recorded 2026-11-05 with Claude Code 2.1.318, claude-sonnet-5-5, --permission-mode default: two questions, declined, one line, result success
    const rel = "packages/adapters/claude/fixtures/question-tool.jsonl";
    assertRecordings(rel);
    const lines = recordingText(rel).split("\n").filter(Boolean);
    const p = createClaudeParser();
    const events = lines.filter((l) => !l.startsWith("> ")).flatMap((l) => p.feed(l));
    for (const e of events) AgentEvent.parse(e);
    expect(events.some((e) => e.t === "permission.ask")).toBe(false);
    const asks = events.filter((e) => e.t === "question.ask");
    expect(asks).toHaveLength(1);
    const ask = asks[0]!;
    if (ask.t !== "question.ask") throw new Error("not a question");
    expect(ask.questions.map((q) => [q.header, q.options.map((o) => o.label), q.multiSelect])).toEqual([["Area", ["web", "core"], false], ["Extras", ["tests", "docs"], true]]);
    expect(events.at(-1)).toMatchObject({ t: "session.end", status: "ok" });
    // byte-for-byte what the recording sent back (the "> " line)
    const request = JSON.parse(lines.find((l) => l.includes('"can_use_tool"'))!);
    const sent = lines.find((l) => l.startsWith("> ") && l.includes('"behavior":"deny"'))!;
    expect(permissionResponseLine(ask.id, "deny", request.request.input, QUESTION_DEFERRED_REPLY).trim()).toBe(sent.slice(2));
  });

  test("askQuestionsOf: header / description absent → null, multiSelect absent → false, a malformed entry left out", () => {
    expect(askQuestionsOf({ questions: [{ question: "q", options: [{ label: "a" }, { label: "b", description: "d" }, { x: 1 }] }, { header: 3 }, { question: "free", header: "H", multiSelect: true }] })).toEqual([
      { header: null, question: "q", options: [{ label: "a", description: null }, { label: "b", description: "d" }], multiSelect: false },
      { header: "H", question: "free", options: [], multiSelect: true },
    ]);
    expect(askQuestionsOf(null)).toEqual([]);
  });

  test("tool summaries prefer the human-relevant field", () => {
    expect(summarizeToolInput("Bash", { command: "ls -la", description: "list" })).toBe("ls -la");
    expect(summarizeToolInput("Grep", { pattern: "foo", path: "src" })).toBe("foo in src");
    expect(summarizeToolInput("Task", { x: 1, y: 2 })).toBe("Task(x, y)");
  });
});

describe("models", () => {
  test("cliDefaultModel is the model of the user's settings.json, read on every call; absent when unset, missing or malformed", () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-home-"));
    try {
      const adapter = createClaudeAdapter({ claudeHome: dir });
      expect(adapter.models).toBe(CLAUDE_MODELS);
      expect(adapter.cliDefaultModel?.()).toBeUndefined(); // no settings.json
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ model: "haiku", theme: "dark" }));
      expect(adapter.cliDefaultModel?.()).toBe("haiku");
      writeFileSync(join(dir, "settings.json"), JSON.stringify({ theme: "dark" }));
      expect(adapter.cliDefaultModel?.()).toBeUndefined();
      writeFileSync(join(dir, "settings.json"), "{ not json");
      expect(cliDefaultModelFromSettings(dir)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("efforts", () => {
  test.skipIf(skipRecordings("packages/adapters/claude/fixtures/effort-high.jsonl"))("effort: a turn recorded with --effort high (fixtures/effort-high.jsonl) replays as session.start … session.end(ok)", async () => {
    assertRecordings("packages/adapters/claude/fixtures/effort-high.jsonl");
    const lines = (recordingText("packages/adapters/claude/fixtures/effort-high.jsonl")).split("\n").filter(Boolean);
    expect(JSON.parse(lines[0]!).text).toContain("--effort high"); // what the CLI was started with
    expect(lines.some((l) => JSON.parse(l).per_turn_effort_active === true)).toBe(true);
    const p = createClaudeParser();
    const evs = lines.flatMap((l) => p.feed(l));
    for (const ev of evs) expect(() => AgentEvent.parse(ev)).not.toThrow();
    expect(evs[0]).toMatchObject({ t: "session.start", runner: "claude", runnerVersion: "2.1.296" });
    expect(evs.filter((e) => e.t === "message.delta").map((e) => (e.t === "message.delta" ? e.text : "")).join("")).toBe("2");
    expect(evs.at(-1)).toMatchObject({ t: "session.end", status: "ok" });
  });


  test("effort: the adapter lists the values claude --effort takes", () => {
    expect(createClaudeAdapter().efforts).toBe(CLAUDE_EFFORTS);
    expect(CLAUDE_EFFORTS.map((e) => e.value)).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });
});

describe("login", () => {
  /** A stand-in `claude`: `--version` answers, `auth status` runs `authStatus` (shell). */
  function fakeClaude(dir: string, authStatus: string): string {
    const bin = join(dir, `claude-${Math.random().toString(16).slice(2)}`);
    writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "2.1.281 (Claude Code)"; exit 0; fi\nif [ "$1 $2" = "auth status" ]; then ${authStatus}; fi\nexit 9\n`);
    chmodSync(bin, 0o755);
    return bin;
  }

  test("detect reports the login from the exit code of `claude auth status`: 0 = ok, 1 = expired, an unknown subcommand = unknown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-login-"));
    try {
      const ok = await createClaudeAdapter({ bin: fakeClaude(dir, `echo '{"loggedIn":true,"email":"a@b"}'; exit 0`) }).detect();
      expect(ok).toMatchObject({ available: true, version: "2.1.281", login: "ok", loginHint: CLAUDE_LOGIN_HINT });
      expect(JSON.stringify(ok)).not.toContain("a@b"); // the account named on stdout never reaches the detection
      const expired = await createClaudeAdapter({ bin: fakeClaude(dir, `echo '{"loggedIn":false}'; exit 1`) }).detect();
      expect(expired).toMatchObject({ available: true, login: "expired", loginHint: CLAUDE_LOGIN_HINT });
      const old = await createClaudeAdapter({ bin: fakeClaude(dir, `echo "error: unknown command 'auth'" >&2; exit 1`) }).detect();
      expect(old.login).toBe("unknown");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loginKind is the authMethod of `claude auth status`: claude.ai / api_key → console / absent or an old CLI → none; the account never reaches the detection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-login-"));
    const who = `"email":"someone@example.com","orgName":"Acme Org","accountName":"Some Person"`;
    const kind = async (stdout: string, exit = 0) => createClaudeAdapter({ bin: fakeClaude(dir, `echo '${stdout}'; exit ${exit}`) }).detect();
    try {
      const claudeAi = await kind(`{"loggedIn":true,"authMethod":"claude.ai",${who}}`);
      expect(claudeAi).toMatchObject({ login: "ok", loginKind: "claude.ai" });
      const api = await kind(`{"loggedIn":true,"authMethod":"api_key",${who}}`);
      expect(api).toMatchObject({ login: "ok", loginKind: "console" });
      for (const d of [claudeAi, api]) for (const secret of ["someone@example.com", "Acme Org", "Some Person"]) expect(JSON.stringify(d)).not.toContain(secret);
      const none = await kind(`{"loggedIn":true,${who}}`);
      expect(none.login).toBe("ok");
      expect(none.loginKind).toBeUndefined();
      expect((await kind(`not json`)).loginKind).toBeUndefined();
      expect((await kind(`{"loggedIn":false,"authMethod":"claude.ai"}`, 1))).toMatchObject({ login: "expired" });
      expect((await kind(`{"authMethod":"other"}`)).loginKind).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("bedrock from the CLI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-login-"));
    try {
      // the shape `claude auth status` printed on 2026-11-20 with CLAUDE_CODE_USE_BEDROCK=1
      const d = await createClaudeAdapter({ bin: fakeClaude(dir, `echo '{"loggedIn":true,"authMethod":"third_party","apiProvider":"bedrock","loginExpiresAt":null}'; exit 0`) }).detect();
      expect(d).toMatchObject({ login: "ok", loginKind: "bedrock", bedrockFrom: "cli" });
      expect(d.loginExpiresAt).toBeUndefined();
      // another provider or none is not Bedrock
      const other = await createClaudeAdapter({ bin: fakeClaude(dir, `echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}'; exit 0`) }).detect();
      expect(other).toMatchObject({ login: "ok", loginKind: "claude.ai" });
      expect(other.bedrockFrom).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("loginExpiresAt of `claude auth status`: ISO or a number (s below 1e12, else ms) → epoch ms; absent, unreadable or not JSON → none; the account never reaches the detection", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-login-"));
    const status = async (stdout: string) => loginStatus(fakeClaude(dir, `echo '${stdout}'; exit 0`));
    try {
      const d = await createClaudeAdapter({ bin: fakeClaude(dir, `echo '{"authMethod":"claude.ai","email":"a@example.com","orgName":"Acme Org","loginExpiresAt":"2026-11-20T00:15:00Z"}'; exit 0`) }).detect();
      expect(d).toMatchObject({ login: "ok", loginKind: "claude.ai", loginExpiresAt: Date.parse("2026-11-20T00:15:00Z") });
      for (const secret of ["a@example.com", "Acme Org"]) expect(JSON.stringify(d)).not.toContain(secret);
      expect((await status(`{"loginExpiresAt":1763597700}`)).expiresAt).toBe(1763597700_000);
      expect((await status(`{"loginExpiresAt":1763597700123}`)).expiresAt).toBe(1763597700123);
      expect((await status(`{"loginExpiresAt":"2026-11-20T09:15:00.5+09:00"}`)).expiresAt).toBe(Date.parse("2026-11-20T00:15:00.5Z"));
      for (const out of [`{"authMethod":"claude.ai"}`, `{"loginExpiresAt":"soon"}`, `{"loginExpiresAt":"0"}`, `{"loginExpiresAt":"2026-02-30T00:00:00Z"}`, `{"loginExpiresAt":"2026-11-20"}`, `{"loginExpiresAt":null}`, `{"loginExpiresAt":-1}`, `not json`]) {
        const r = await status(out);
        expect(r.login).toBe("ok");
        expect(r.expiresAt).toBeUndefined();
      }
      const none = await createClaudeAdapter({ bin: fakeClaude(dir, `echo '{"authMethod":"claude.ai"}'; exit 0`) }).detect();
      expect("loginExpiresAt" in none).toBe(false);
      // the usage-limit reports are kept under a hash of the organization and email (a pseudonym: who knows both can
      // compute it): the same login gives the same name, another another, and neither value appears in it; a status that
      // names neither gives no name
      const named = await status(`{"authMethod":"claude.ai","email":"a@example.com","orgId":"org-raw-0b9d3c1e"}`);
      expect(named.account).toMatch(/^[0-9a-f]{16}$/);
      expect(named.account).toBe(accountName("org-raw-0b9d3c1e:a@example.com"));
      expect((await status(`{"orgId":"org-raw-0b9d3c1e","email":"a@example.com"}`)).account).toBe(named.account);
      expect((await status(`{"orgId":"org-raw-0b9d3c1e","email":"b@example.com"}`)).account).not.toBe(named.account);
      for (const raw of ["a@example.com", "org-raw", "0b9d3c1e"]) expect(JSON.stringify(named)).not.toContain(raw);
      expect("account" in (await status(`{"authMethod":"claude.ai","orgId":""}`))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a multibyte character cut at the end of stderr does not break the stdout JSON", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-login-"));
    try {
      // 0xE3 0x81 is the first two bytes of あ: stderr ends mid-character while stdout is valid JSON
      const r = await loginStatus(fakeClaude(dir, `printf '\\343\\201' >&2; sleep 0.2; echo '{"authMethod":"api_key"}'; exit 0`));
      expect(r).toEqual({ login: "ok", kind: "console" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the claude adapter offers `auth logout`", () => {
    expect(createClaudeAdapter().logoutArgs).toEqual(["auth", "logout"]);
  });

  test("a status command that does not answer in time is unknown, not expired", async () => {
    const dir = mkdtempSync(join(tmpdir(), "claude-login-"));
    try {
      expect(await loginStatus(fakeClaude(dir, "sleep 5"), 100)).toEqual({ login: "unknown" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("process group (fake claude binary that leaves a child)", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (fn: () => boolean, ms = 2000) => {
    const end = Date.now() + ms;
    while (!fn() && Date.now() < end) await Bun.sleep(20);
    return fn();
  };
  /** Leaves `sleep 300 &` behind and keeps reading stdin; writes its own pid and the child's. */
  function setup() {
    const dir = mkdtempSync(join(tmpdir(), "fake-claude-pg-"));
    const bin = join(dir, "claude");
    writeFileSync(bin, `#!/bin/sh\necho $$ > "${dir}/self.pid"\nsleep 300 &\necho $! > "${dir}/child.pid"\ncat > /dev/null\n`);
    chmodSync(bin, 0o755);
    return { dir, bin };
  }
  const pids = async (dir: string) => {
    const read = (f: string) => {
      try {
        return Number(readFileSync(join(dir, f), "utf8").trim());
      } catch {
        return 0;
      }
    };
    await until(() => read("child.pid") > 0 && read("self.pid") > 0);
    return { self: read("self.pid"), child: read("child.pid") };
  };

  test("a runner that ignores SIGTERM is killed after the grace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fake-claude-pg-"));
    const bin = join(dir, "claude");
    writeFileSync(bin, `#!/bin/sh\ntrap '' TERM\necho $$ > "${dir}/self.pid"\nwhile :; do sleep 1; done\n`);
    chmodSync(bin, 0o755);
    try {
      const session = createClaudeAdapter({ bin }).start({ cwd: dir, scope: [dir], prompt: "hi" }, () => {});
      await until(() => existsSync(join(dir, "self.pid")));
      const self = Number(readFileSync(join(dir, "self.pid"), "utf8").trim());
      await session.close({ graceMs: 0 });
      expect(await until(() => !alive(self), 3000)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);

  test("a runner that exits by itself leaves nothing behind either", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fake-claude-pg-"));
    const bin = join(dir, "claude");
    // exits at once; `sleep` ignores SIGTERM here so only the SIGKILL after the exit can end it
    writeFileSync(bin, `#!/bin/sh\n(trap '' TERM; exec sleep 300) &\necho $! > "${dir}/child.pid"\nexit 0\n`);
    chmodSync(bin, 0o755);
    try {
      const session = createClaudeAdapter({ bin }).start({ cwd: dir, scope: [dir], prompt: "hi" }, () => {});
      await session.exited;
      const read = () => {
        try {
          return Number(readFileSync(join(dir, "child.pid"), "utf8").trim());
        } catch {
          return 0;
        }
      };
      await until(() => read() > 0);
      const child = read();
      expect(child).toBeGreaterThan(0);
      expect(await until(() => !alive(child))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const how of ["abort", "close"] as const) {
    test(`${how} ends the runner and the child it left behind`, async () => {
      const { dir, bin } = setup();
      try {
        const session = createClaudeAdapter({ bin }).start({ cwd: dir, scope: [dir], prompt: "hi" }, () => {});
        const { self, child } = await pids(dir);
        expect(alive(child)).toBe(true);
        if (how === "abort") await session.abort();
        else await session.close({ graceMs: 0 });
        await session.exited;
        expect(await until(() => !alive(child) && !alive(self))).toBe(true);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe("model ids", () => {
  test("readClaudeModel reads every spelling of an id as the same name and Bedrock form", () => {
    for (const [id, name, bedrock] of [
      ["claude-sonnet-5-5", "claude-sonnet-5-5", false],
      ["anthropic.claude-sonnet-5-5", "claude-sonnet-5-5", true],
      ["global.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5", true],
      ["jp.anthropic.claude-sonnet-5-5", "claude-sonnet-5-5", true],
      ["claude-sonnet-5-5[1m]", "claude-sonnet-5-5", false],
      ["claude-haiku-4-5-20251001", "claude-haiku-4-5-20251001", false],
    ] as const) expect(readClaudeModel(id)).toEqual({ name, bedrock });
    expect(readClaudeModel("gpt-6-luna")).toEqual({ name: "gpt-6-luna", bedrock: false });
    expect(createClaudeAdapter().readModel).toBe(readClaudeModel);
  });
  test("a Bedrock id of any region is kept in the Bedrock list; a plain one gets global.", () => {
    expect(claudeBedrockModel({ value: "jp.anthropic.claude-sonnet-5-5", label: "S" }).value).toBe("jp.anthropic.claude-sonnet-5-5");
    expect(claudeBedrockModel({ value: "claude-sonnet-5-5", label: "S" }).value).toBe("global.anthropic.claude-sonnet-5-5");
  });
  test("buildArgs hands a taskAgent over as --agents with the full id as written, at a start, a resume and a fork; no alias variable is added", () => {
    const taskAgent = { name: "task-implementer", description: "d", prompt: "do it", model: "jp.anthropic.claude-sonnet-5-5" };
    const agents = (args: string[]) => (args.includes("--agents") ? JSON.parse(args[args.indexOf("--agents") + 1]!) : null);
    const pins = (env: Record<string, string>) => Object.keys(env).filter((k) => k.startsWith("ANTHROPIC_DEFAULT_"));
    for (const more of [{}, { resumeSessionId: "abc" }, { resumeSessionId: "abc", fork: { turn: "u1" } }]) {
      const opts = { cwd: "/w", scope: ["/w"], prompt: "p", ...more };
      expect(agents(buildArgs({ ...opts, taskAgent }))).toEqual({ "task-implementer": { description: "d", prompt: "do it", model: "jp.anthropic.claude-sonnet-5-5" } });
      expect(buildArgs(opts)).not.toContain("--agents");
      for (const o of [opts, { ...opts, taskAgent }]) expect(pins(sessionEnv(o))).toEqual(pins(childEnv()));
    }
  });
});
