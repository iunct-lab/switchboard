// test-reads: none
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeUsageLog } from "./usage-log.ts";

// Synthetic records shaped like Claude Code's session logs (no real session, account or prompt in them).
const ORG_MARKER = "ORG-MARKER-7f3a";
const EMAIL_MARKER = "owner-marker@example.invalid";

function usage(input: number, output: number, cacheRead = 0, cacheWrite = 0, oneHour?: number) {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
    ...(oneHour !== undefined ? { cache_creation: { ephemeral_1h_input_tokens: oneHour, ephemeral_5m_input_tokens: cacheWrite - oneHour } } : {}),
  };
}

function assistant(o: { session: string; msg: string; ts: string; usage?: object; model?: string; requestSessionId?: string; sidechain?: boolean; entrypoint?: string; cwd?: string }) {
  return JSON.stringify({
    type: "assistant",
    sessionId: o.session,
    ...(o.requestSessionId ? { requestSessionId: o.requestSessionId } : {}),
    timestamp: o.ts,
    cwd: o.cwd ?? "/work/app",
    entrypoint: o.entrypoint ?? "sdk-cli",
    isSidechain: o.sidechain ?? false,
    organizationId: ORG_MARKER,
    message: { id: o.msg, model: o.model ?? "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "answer" }], stop_reason: null, usage: o.usage ?? usage(10, 5, 100, 50, 20) },
  });
}

const SESSION = "11111111-aaaa-4aaa-8aaa-111111111111";
const PARENT = "22222222-bbbb-4bbb-8bbb-222222222222";

const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "switchboard-claude-usage-"));
const projects = join(root, "projects");
const project = join(projects, "-work-app");
mkdirSync(project, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

function readAll(path: string) {
  const size = Bun.file(path).size;
  let offset = 0;
  let state = "";
  const responses: ReturnType<typeof claudeUsageLog.read>["responses"] = [];
  // Read until nothing is left: a read stops at the last complete line.
  for (let i = 0; i < 100 && offset < size; i++) {
    const r = claudeUsageLog.read(path, offset, state);
    responses.push(...r.responses);
    if (r.offset === offset) break;
    offset = r.offset;
    state = r.state;
  }
  return { responses, offset, state };
}

describe("claude usage log (session records → LoggedResponse)", () => {
  test("the lines of one message.id are one response", () => {
    const path = join(project, `${SESSION}.jsonl`);
    writeFileSync(
      path,
      [
        JSON.stringify({ type: "user", sessionId: SESSION, timestamp: "2026-12-20T01:00:00.000Z", message: { role: "user", content: "hello" } }),
        assistant({ session: SESSION, msg: "msg_A", ts: "2026-12-20T01:00:01.000Z" }),
        assistant({ session: SESSION, msg: "msg_A", ts: "2026-12-20T01:00:01.100Z" }),
        assistant({ session: SESSION, msg: "msg_A", ts: "2026-12-20T01:00:01.200Z" }),
        assistant({ session: SESSION, msg: "msg_B", ts: "2026-12-20T01:00:02.000Z", usage: usage(7, 3) }),
      ].join("\n") + "\n",
    );
    const { responses } = readAll(path);
    expect(responses.map((r) => r.responseId)).toEqual(["msg_A", "msg_B"]);
    expect(responses[0]).toEqual({
      runner: "claude",
      session: SESSION,
      responseId: "msg_A",
      ts: Date.parse("2026-12-20T01:00:01.000Z"),
      model: "claude-opus-5-5",
      cwd: "/work/app",
      entrypoint: "sdk-cli",
      interactive: false,
      subagent: false,
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 50, cacheWrite1hTokens: 20 },
    });
    expect(responses[1]?.usage).toEqual({ inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, cacheWrite1hTokens: 0 });
  });

  test("a fork's copy of a parent response (requestSessionId differs) is not a response", () => {
    const path = join(project, `${SESSION}-fork.jsonl`);
    writeFileSync(
      path,
      [
        assistant({ session: "33333333-cccc-4ccc-8ccc-333333333333", requestSessionId: SESSION, msg: "msg_P", ts: "2026-12-20T02:00:00.000Z" }),
        assistant({ session: "33333333-cccc-4ccc-8ccc-333333333333", requestSessionId: "33333333-cccc-4ccc-8ccc-333333333333", msg: "msg_Q", ts: "2026-12-20T02:00:01.000Z", usage: usage(4, 2) }),
      ].join("\n") + "\n",
    );
    const { responses } = readAll(path);
    expect(responses.map((r) => r.responseId)).toEqual(["msg_Q"]);
  });

  test("a subagent file's responses carry the parent's session id and subagent: true", () => {
    const dir = join(project, PARENT, "subagents");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "agent-abc123.jsonl");
    // Some subagent lines carry no isSidechain at all (seen in the logs): the file's path marks them.
    const noSidechain = JSON.stringify({ ...JSON.parse(assistant({ session: PARENT, msg: "msg_T", ts: "2026-12-20T03:00:01.000Z" })), isSidechain: undefined });
    writeFileSync(path, [assistant({ session: PARENT, msg: "msg_S", ts: "2026-12-20T03:00:00.000Z", sidechain: true }), noSidechain].join("\n") + "\n");
    const { responses } = readAll(path);
    expect(responses).toHaveLength(2);
    expect(responses.map((r) => [r.responseId, r.session, r.subagent])).toEqual([
      ["msg_S", PARENT, true],
      ["msg_T", PARENT, true],
    ]);
  });

  test("a read stops at the last complete line and the next read from that offset gets the rest", () => {
    const path = join(project, `${SESSION}-partial.jsonl`);
    const first = assistant({ session: SESSION, msg: "msg_1", ts: "2026-12-20T04:00:00.000Z", usage: usage(1, 1) });
    const second = assistant({ session: SESSION, msg: "msg_2", ts: "2026-12-20T04:00:01.000Z", usage: usage(2, 2) });
    writeFileSync(path, first + "\n" + second.slice(0, 40));
    const r1 = claudeUsageLog.read(path, 0, "");
    expect(r1.responses.map((r) => r.responseId)).toEqual(["msg_1"]);
    expect(r1.offset).toBe(first.length + 1);
    appendFileSync(path, second.slice(40) + "\n");
    const r2 = claudeUsageLog.read(path, r1.offset, r1.state);
    expect(r2.responses.map((r) => r.responseId)).toEqual(["msg_2"]);
    expect(r2.offset).toBe(first.length + 1 + second.length + 1);
  });

  test("the same message split across two reads is still one response (the state carries the last id)", () => {
    const path = join(project, `${SESSION}-split.jsonl`);
    const a = assistant({ session: SESSION, msg: "msg_X", ts: "2026-12-20T05:00:00.000Z" });
    writeFileSync(path, a + "\n");
    const r1 = claudeUsageLog.read(path, 0, "");
    expect(r1.responses).toHaveLength(1);
    appendFileSync(path, assistant({ session: SESSION, msg: "msg_X", ts: "2026-12-20T05:00:00.500Z" }) + "\n");
    const r2 = claudeUsageLog.read(path, r1.offset, r1.state);
    expect(r2.responses).toHaveLength(0);
  });

  test("a cost-state record is the running total saved up to the record before it, also when a read starts at it", () => {
    const path = join(projects, "p", "cost-state.jsonl");
    mkdirSync(join(projects, "p"), { recursive: true });
    writeFileSync(path, assistant({ session: SESSION, msg: "m1", ts: "2026-12-01T10:00:01.000Z" }) + "\n");
    const before = claudeUsageLog.read(path, 0, "");
    expect(before.saved).toBeUndefined();
    appendFileSync(path, JSON.stringify({ type: "cost-state", modelUsage: { "claude-opus-5-5": { inputTokens: 4, outputTokens: 6, cacheReadInputTokens: 30, cacheCreationInputTokens: 10, costUSD: 0.5 } } }) + "\n");
    const { responses, saved } = claudeUsageLog.read(path, before.offset, before.state);
    expect(responses).toEqual([]);
    expect(saved).toEqual({
      ts: Date.parse("2026-12-01T10:00:01.000Z"),
      usage: [{ t: "usage", source: "reported", model: "claude-opus-5-5", inputTokens: 4, outputTokens: 6, cacheReadTokens: 30, cacheWriteTokens: 10, costUsd: 0.5, cumulative: true }],
    });
    rmSync(path);
  });

  test("records that are not responses are not returned, and the organization id in a record never leaves the reader", () => {
    const path = join(project, `${SESSION}-meta.jsonl`);
    writeFileSync(
      path,
      [
        JSON.stringify({ type: "session-owner", accountUuid: ORG_MARKER, email: EMAIL_MARKER }),
        JSON.stringify({ type: "ai-title", aiTitle: "a title" }),
        assistant({ session: SESSION, msg: "msg_M", ts: "2026-12-20T06:00:00.000Z", model: "<synthetic>", usage: usage(9, 9) }),
        assistant({ session: SESSION, msg: "msg_N", ts: "2026-12-20T06:00:01.000Z", usage: usage(0, 0) }),
        "not json {",
        assistant({ session: SESSION, msg: "msg_O", ts: "2026-12-20T06:00:02.000Z", usage: usage(3, 1) }),
      ].join("\n") + "\n",
    );
    const { responses } = readAll(path);
    expect(responses.map((r) => r.responseId)).toEqual(["msg_O"]);
    const text = JSON.stringify(responses) + JSON.stringify(claudeUsageLog.read(path, 0, "").state);
    expect(text).not.toContain(ORG_MARKER);
    expect(text).not.toContain(EMAIL_MARKER);
  });

  test("files() lists the session files and the subagent files, and nothing else", () => {
    // a subagent's file may sit deeper under subagents/ (a workflow's agents); it is listed and marked as a subagent's
    const nested = join(project, PARENT, "subagents", "workflows", "wf_abc");
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(nested, "agent-wf.jsonl"), assistant({ session: PARENT, msg: "msg_W", ts: "2026-12-20T03:00:02.000Z" }) + "\n");
    expect(readAll(join(nested, "agent-wf.jsonl")).responses.map((r) => [r.responseId, r.subagent])).toEqual([["msg_W", true]]);
    const listed = claudeUsageLog.files(projects).map((f) => f.path.slice(projects.length + 1)).sort();
    expect(listed).toContain(`-work-app/${SESSION}.jsonl`);
    expect(listed).toContain(`-work-app/${PARENT}/subagents/agent-abc123.jsonl`);
    expect(listed).toContain(`-work-app/${PARENT}/subagents/workflows/wf_abc/agent-wf.jsonl`);
    expect(listed.every((p) => p.endsWith(".jsonl"))).toBe(true);
    // the path says whose they are, so an unreadable file is still known: a subagent's is the folder's session
    for (const f of claudeUsageLog.files(projects)) expect(f.path.slice(projects.length + 1).split(/[/.]/)[1]).toBe(f.session!);
    expect(claudeUsageLog.files(join(root, "missing"))).toEqual([]);
  });
});
