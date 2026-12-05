#!/usr/bin/env bun
/**
 * A tiny stand-in for `codex app-server` used by the session tests. Speaks the same JSON-RPC lines the recorded
 * fixtures show, deterministically:
 *   initialize → {}                          thread/start | thread/resume → {thread}; thread/fork → {thread: thread-forked}
 *   turn/start → {turn} then: turn/started, agentMessage delta/completed, one commandExecution approval request
 *                (answered by the client), commandExecution completed, tokenUsage, turn/completed
 *   turn/steer (while active) → {} and the text is echoed as another agentMessage
 *   turn/interrupt → {} then turn/completed(status: interrupted)
 * `features list` prints the memories row with the value of FAKE_CODEX_MEMORIES (default false) and exits.
 * A prompt starting with "subagent:" runs a subagent thread inside the main turn: thread/started (parentThreadId),
 * its turn/started, answer, a commandExecution approval request, usage, turn/completed; then the main turn finishes.
 * A prompt starting with "question:" asks two questions (item/tool/requestUserInput) and, once answered, ends the turn
 * with "Waiting for your choices".
 * A prompt starting with "mcp:" asks one MCP tool approval (mcpServer/elicitation/request, the shape recorded on 0.170.0; the word
 * after "mcp:" picks the tool's hint: read-only, destructive, write, or none) and ends the turn once answered; the answer's `action` is in the wire log.
 * A prompt starting with "limits:" reports the usage limits (account/rateLimits/updated) and ends the turn.
 * `account/read` answers with the JSON in the file FAKE_CODEX_ACCOUNT_FILE names, read at each request (a login that
 * changes under a running app-server); without the variable the method is unknown, as on an app-server without it.
 * With FAKE_CODEX_ACCOUNT_ANSWERS=<n> only the first n questions are answered; the later ones never are.
 * `skills/list` answers three skills (two enabled, one not). With FAKE_CODEX_SKILLS_HANG set it never answers, and
 * FAKE_CODEX_PID_FILE names a file the process writes its pid to at start, so a test can see it did not stay.
 * Prompts containing "crash" make the process exit 3 without a result; "sleep" keeps the turn open until interrupted.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const wireLog = process.argv.find((arg) => arg.startsWith("test_wire_log="))?.slice("test_wire_log=".length);
if (process.argv.includes("features") && process.argv.includes("list")) {
  console.log(`memories  stable  ${process.env.FAKE_CODEX_MEMORIES ?? "false"}`);
  process.exit(0);
}
if (wireLog) appendFileSync(wireLog, `${JSON.stringify({ argv: process.argv.slice(2) })}\n`);
if (process.env.FAKE_CODEX_PID_FILE) writeFileSync(process.env.FAKE_CODEX_PID_FILE, String(process.pid));
const enc = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");
let turnSeq = 0;
let accountReads = 0;
let active: { id: string; threadId: string; sleeping: boolean } | null = null;
let approvalSeq = 0;
const waiting = new Map<number, (d: string) => void>();
const thread = (id: string, cwd: string) => ({ id, cwd, cliVersion: "fake-0.1", sessionId: id, createdAt: 0, updatedAt: 0, status: { type: "idle" } });

const usage = (n: number) => ({ last: { totalTokens: n, inputTokens: n, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 }, total: { totalTokens: n, inputTokens: n, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 } });

/** Resolves once the subagent's turn is over, whether or not the main turn was interrupted meanwhile. */
async function runSubagent(parent: string) {
  const threadId = "thread-sub";
  const id = "turn-sub";
  enc({ method: "thread/started", params: { thread: { ...thread(threadId, "/tmp"), parentThreadId: parent } } });
  enc({ method: "thread/status/changed", params: { threadId, status: { type: "active", activeFlags: [] } } });
  enc({ method: "turn/started", params: { threadId, turn: { id, items: [], status: "inProgress" } } });
  enc({ method: "item/completed", params: { threadId, turnId: id, item: { type: "agentMessage", id: "msg-sub", text: "sub-report", phase: "final_answer" } } });
  enc({ method: "thread/tokenUsage/updated", params: { threadId, turnId: id, tokenUsage: usage(7) } });
  const itemId = "exec-sub";
  const reqId = approvalSeq++;
  const decision = await new Promise<string>((r) => {
    waiting.set(reqId, r);
    enc({ method: "item/commandExecution/requestApproval", id: reqId, params: { threadId, turnId: id, itemId, command: "/bin/sh -c 'ls'", cwd: "/tmp", commandActions: [{ type: "unknown", command: "ls" }], startedAtMs: 0 } });
  });
  enc({ method: "item/completed", params: { threadId, turnId: id, item: { type: "commandExecution", id: itemId, command: "/bin/sh -c 'ls'", cwd: "/tmp", commandActions: [], status: decision === "accept" ? "completed" : "declined", exitCode: decision === "accept" ? 0 : null, aggregatedOutput: decision === "accept" ? "ok\n" : null } } });
  enc({ method: "turn/completed", params: { threadId, turn: { id, items: [], status: "completed", error: null, durationMs: 3 } } });
  enc({ method: "thread/status/changed", params: { threadId, status: { type: "idle" } } });
}

async function runTurn(threadId: string, text: string) {
  const id = `turn-${++turnSeq}`;
  active = { id, threadId, sleeping: /sleep/.test(text) };
  enc({ method: "turn/started", params: { threadId, turn: { id, items: [], status: "inProgress" } } });
  if (/crash/.test(text)) {
    process.stderr.write("fake app-server: simulated crash\n");
    process.exit(3);
  }
  if (text.startsWith("question:")) {
    const reqId = approvalSeq++;
    await new Promise<string>((r) => {
      waiting.set(reqId, r);
      const option = (label: string) => ({ label, description: `${label}.` });
      enc({ method: "item/tool/requestUserInput", id: reqId, params: { threadId, turnId: id, itemId: "call-q", questions: [{ id: "area", header: "Area", question: "Which part?", isOther: true, isSecret: false, options: [option("web"), option("core")] }, { id: "note", header: "Note", question: "Anything else?", isOther: false, isSecret: false, options: null }], isBlocking: false, autoResolutionMs: null } });
    });
    enc({ method: "item/completed", params: { threadId, turnId: id, item: { type: "agentMessage", id: `msg-${id}`, text: "Waiting for your choices", phase: "final_answer" } } });
    active = null;
    enc({ method: "turn/completed", params: { threadId, turn: { id, items: [], status: "completed", error: null, durationMs: 5 } } });
    return;
  }
  if (text.startsWith("mcp:")) {
    const hint = text.slice(4).trim();
    const annotations = hint === "read-only" ? { readOnlyHint: true } : hint === "destructive" ? { readOnlyHint: false, destructiveHint: true } : hint === "write" ? { readOnlyHint: false, destructiveHint: false } : undefined;
    const reqId = approvalSeq++;
    const decision = await new Promise<string>((r) => {
      waiting.set(reqId, r);
      enc({ method: "mcpServer/elicitation/request", id: reqId, params: { threadId, turnId: id, serverName: "rec", mode: "form", _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_name: "drop_table", ...(annotations ? { tool_annotations: annotations } : {}), tool_params: { table: "logs" } }, message: 'Allow the rec MCP server to run tool "drop_table"?', requestedSchema: { type: "object", properties: {} } } });
    });
    enc({ method: "item/completed", params: { threadId, turnId: id, item: { type: "agentMessage", id: `msg-${id}`, text: decision === "accept" ? "ran" : "declined", phase: "final_answer" } } });
    active = null;
    enc({ method: "turn/completed", params: { threadId, turn: { id, items: [], status: "completed", error: null, durationMs: 5 } } });
    return;
  }
  if (text.startsWith("limits:")) {
    enc({ method: "account/rateLimits/updated", params: { rateLimits: { limitId: "codex", limitName: null, primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1790000000 }, secondary: { usedPercent: 34, windowDurationMins: 10080, resetsAt: 1790500000 }, credits: null, planType: "pro" } } });
    active = null;
    enc({ method: "turn/completed", params: { threadId, turn: { id, items: [], status: "completed", error: null, durationMs: 5 } } });
    return;
  }
  if (text.startsWith("subagent:")) {
    await runSubagent(threadId);
    if (active?.id !== id) return; // interrupted meanwhile
    enc({ method: "item/completed", params: { threadId, turnId: id, item: { type: "agentMessage", id: `msg-${id}`, text: "main-done", phase: "final_answer" } } });
    enc({ method: "thread/tokenUsage/updated", params: { threadId, turnId: id, tokenUsage: usage(12) } });
    active = null;
    enc({ method: "turn/completed", params: { threadId, turn: { id, items: [], status: "completed", error: null, durationMs: 5 } } });
    return;
  }
  enc({ method: "item/started", params: { threadId, turnId: id, item: { type: "agentMessage", id: `msg-${id}`, text: "", phase: "commentary" } } });
  enc({ method: "item/agentMessage/delta", params: { threadId, turnId: id, itemId: `msg-${id}`, delta: `echo:${text}` } });
  enc({ method: "item/completed", params: { threadId, turnId: id, item: { type: "agentMessage", id: `msg-${id}`, text: `echo:${text}`, phase: "final_answer" } } });
  if (active.sleeping) return; // stays open until turn/interrupt
  const itemId = `exec-${id}`;
  enc({ method: "item/started", params: { threadId, turnId: id, item: { type: "commandExecution", id: itemId, command: "/bin/sh -c 'touch x'", cwd: "/tmp", commandActions: [{ type: "unknown", command: "touch x" }], status: "inProgress" } } });
  const reqId = approvalSeq++;
  const decision = await new Promise<string>((r) => {
    waiting.set(reqId, r);
    enc({ method: "item/commandExecution/requestApproval", id: reqId, params: { threadId, turnId: id, itemId, command: "/bin/sh -c 'touch x'", cwd: "/tmp", commandActions: [{ type: "unknown", command: "touch x" }], startedAtMs: 0 } });
  });
  if (!active || active.id !== id) return; // interrupted meanwhile
  const accepted = decision === "accept";
  enc({ method: "item/completed", params: { threadId, turnId: id, item: { type: "commandExecution", id: itemId, command: "/bin/sh -c 'touch x'", cwd: "/tmp", commandActions: [], status: accepted ? "completed" : "declined", exitCode: accepted ? 0 : null, aggregatedOutput: accepted ? "ok\n" : null } } });
  enc({ method: "thread/tokenUsage/updated", params: { threadId, turnId: id, tokenUsage: { last: { totalTokens: 12, inputTokens: 10, cachedInputTokens: 4, cacheWriteInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 0 }, total: { totalTokens: 12, inputTokens: 10, cachedInputTokens: 4, cacheWriteInputTokens: 0, outputTokens: 2, reasoningOutputTokens: 0 } } } });
  active = null;
  enc({ method: "turn/completed", params: { threadId, turn: { id, items: [], status: "completed", error: null, durationMs: 5 } } });
}

const dec = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += dec.decode(chunk, { stream: true });
  let nl: number;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    if (wireLog) appendFileSync(wireLog, line + "\n");
    const m = JSON.parse(line);
    if (typeof m.method !== "string") {
      // response to one of our requests (approval)
      const r = waiting.get(Number(m.id));
      if (r) {
        waiting.delete(Number(m.id));
        r(m.result?.decision ?? m.result?.action ?? "decline");
      }
      continue;
    }
    switch (m.method) {
      case "initialize":
        enc({ id: m.id, result: { userAgent: "fake" } });
        break;
      case "initialized":
        break;
      case "skills/list":
        if (process.env.FAKE_CODEX_SKILLS_HANG) break;
        enc({ id: m.id, result: { data: [{ cwd: m.params.cwds?.[0] ?? "", errors: [], skills: [
          { name: "alpha", description: "Alpha long description", shortDescription: "Alpha short", path: "/skills/alpha/SKILL.md", scope: "repo", enabled: true, pluginId: null },
          { name: "beta", description: "Beta description", path: "/skills/beta/SKILL.md", scope: "user", enabled: true, pluginId: null },
          { name: "gamma", description: "Gamma is off", path: "/skills/gamma/SKILL.md", scope: "user", enabled: false, pluginId: null },
        ] }] } });
        break;
      case "account/read":
        if (++accountReads > Number(process.env.FAKE_CODEX_ACCOUNT_ANSWERS ?? Infinity)) break;
        if (process.env.FAKE_CODEX_ACCOUNT_FILE) enc({ id: m.id, result: JSON.parse(readFileSync(process.env.FAKE_CODEX_ACCOUNT_FILE, "utf8")) });
        else enc({ id: m.id, error: { code: -32601, message: `unknown ${m.method}` } });
        break;
      case "thread/start":
        enc({ id: m.id, result: { thread: thread("thread-new", m.params.cwd), model: m.params.model ?? "gpt-6-luna", modelProvider: "openai" } });
        break;
      case "thread/fork":
        enc({ id: m.id, result: { thread: thread("thread-forked", m.params.cwd) } });
        break;
      case "thread/resume":
        enc({ id: m.id, result: { thread: thread(m.params.threadId, m.params.cwd) } });
        // codex replays the previous turn's usage on resume, with the OLD turn id
        enc({ method: "thread/tokenUsage/updated", params: { threadId: m.params.threadId, turnId: "turn-old", tokenUsage: { last: { totalTokens: 999, inputTokens: 999, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 }, total: { totalTokens: 999, inputTokens: 999, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 } } } });
        break;
      case "turn/start": {
        if (active) {
          enc({ id: m.id, error: { code: -32600, message: "a turn is already active" } });
          break;
        }
        const id = `turn-${turnSeq + 1}`;
        enc({ id: m.id, result: { turn: { id, items: [], status: "inProgress" } } });
        void runTurn(m.params.threadId, m.params.input[0].text);
        break;
      }
      case "turn/steer":
        if (!active || active.id !== m.params.expectedTurnId) {
          enc({ id: m.id, error: { code: -32600, message: "no such active turn" } });
          break;
        }
        enc({ id: m.id, result: {} });
        enc({ method: "item/completed", params: { threadId: active.threadId, turnId: active.id, item: { type: "agentMessage", id: `steer-${Date.now()}`, text: `steer:${m.params.input[0].text}`, phase: "final_answer" } } });
        break;
      case "turn/interrupt": {
        enc({ id: m.id, result: {} });
        const a = active;
        active = null;
        if (a) enc({ method: "turn/completed", params: { threadId: a.threadId, turn: { id: a.id, items: [], status: "interrupted", error: null } } });
        break;
      }
      default:
        enc({ id: m.id, error: { code: -32601, message: `unknown ${m.method}` } });
    }
  }
}
