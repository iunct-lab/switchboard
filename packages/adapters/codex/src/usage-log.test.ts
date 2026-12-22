// test-reads: none
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexUsageLog } from "./usage-log.ts";

// Synthetic rollout records shaped like Codex's (no real thread, account or prompt in them).
const ACCOUNT_MARKER = "ACCOUNT-MARKER-5e9d";
const THREAD = "01a00000-0000-7000-8000-000000000001";
const TURN = "01a00000-0000-7000-8000-000000000002";
const PARENT = "01a00000-0000-7000-8000-000000000009";
const GUARDIAN = "01a00000-0000-7000-8000-00000000000a";

const line = (type: string, ts: string, payload: object) => JSON.stringify({ timestamp: ts, type, payload });

function sessionMeta(o: { id: string; sessionId?: string; originator?: string; source?: unknown }) {
  return line("session_meta", "2026-12-20T01:00:00.000Z", {
    id: o.id,
    session_id: o.sessionId ?? o.id,
    creator_account_id: ACCOUNT_MARKER,
    cwd: "/work/app",
    originator: o.originator ?? "switchboard",
    source: o.source ?? "vscode",
  });
}

function turnContext(turn: string, model: string | null) {
  return line("turn_context", "2026-12-20T01:00:00.500Z", { turn_id: turn, cwd: "/work/app", model });
}

function usageRecord(o: { ts: string; thread?: string; session?: string; turn?: string; response: string; model?: string | null; usage?: object; turnTotal?: object }) {
  return line("token_usage_record", o.ts, {
    thread_id: o.thread ?? THREAD,
    turn_id: o.turn ?? TURN,
    session_id: o.session ?? THREAD,
    root_turn_id: o.turn ?? TURN,
    response_id: o.response,
    ...(o.model !== undefined ? { model: o.model } : {}),
    ...(o.usage ? { usage: o.usage } : {}),
    turn_token_usage: o.turnTotal ?? o.usage,
  });
}

const counts = (input: number, cached: number, output: number, written = 0) => ({
  input_tokens: input,
  cached_input_tokens: cached,
  cache_write_input_tokens: written,
  output_tokens: output,
  reasoning_output_tokens: 0,
  total_tokens: input + output,
});

const root = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "switchboard-codex-usage-"));
const sessions = join(root, "sessions");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const day = join(sessions, "2026", "12", "20");
mkdirSync(day, { recursive: true });

function readAll(path: string) {
  const size = Bun.file(path).size;
  let offset = 0;
  let state = "";
  const responses: ReturnType<typeof codexUsageLog.read>["responses"] = [];
  for (let i = 0; i < 100 && offset < size; i++) {
    const r = codexUsageLog.read(path, offset, state);
    responses.push(...r.responses);
    if (r.offset === offset) break;
    offset = r.offset;
    state = r.state;
  }
  return { responses, offset, state };
}

describe("codex usage log (rollout records → LoggedResponse)", () => {
  test("each token_usage_record is one response; a repeated token_count adds none", () => {
    const path = join(day, `rollout-a-${THREAD}.jsonl`);
    writeFileSync(
      path,
      [
        sessionMeta({ id: THREAD, originator: "codex_exec", source: "exec" }),
        turnContext(TURN, "gpt-5.6"),
        usageRecord({ ts: "2026-12-20T01:00:01.000Z", response: "resp_1", usage: counts(1000, 400, 20) }),
        line("event_msg", "2026-12-20T01:00:01.100Z", { type: "token_count", info: null, rate_limits: null }),
        usageRecord({ ts: "2026-12-20T01:00:02.000Z", response: "resp_2", usage: counts(1500, 0, 30, 0) }),
        line("event_msg", "2026-12-20T01:00:02.100Z", { type: "token_count", info: { last_token_usage: counts(1500, 0, 30) } }),
        line("event_msg", "2026-12-20T01:00:02.200Z", { type: "token_count", info: { last_token_usage: counts(1500, 0, 30) } }),
      ].join("\n") + "\n",
    );
    const { responses } = readAll(path);
    expect(responses.map((r) => r.responseId)).toEqual(["resp_1", "resp_2"]);
    expect(responses[0]).toEqual({
      runner: "codex",
      session: THREAD,
      responseId: "resp_1",
      ts: Date.parse("2026-12-20T01:00:01.000Z"),
      model: "gpt-5.6",
      cwd: "/work/app",
      entrypoint: "codex_exec",
      interactive: false,
      subagent: false,
      usage: { inputTokens: 600, outputTokens: 20, cacheReadTokens: 400, cacheWriteTokens: 0, cacheWrite1hTokens: 0 },
    });
  });

  test("a version that writes only turn_token_usage gives the difference from the turn's previous total", () => {
    const path = join(day, `rollout-b-${THREAD}.jsonl`);
    writeFileSync(
      path,
      [
        sessionMeta({ id: THREAD }),
        turnContext(TURN, "gpt-5.6"),
        // no `usage`: the running total of the turn, then the next running total
        usageRecord({ ts: "2026-12-20T02:00:01.000Z", response: "resp_t1", turnTotal: counts(1000, 0, 10) }),
        usageRecord({ ts: "2026-12-20T02:00:02.000Z", response: "resp_t2", turnTotal: counts(1800, 500, 40) }),
      ].join("\n") + "\n",
    );
    const { responses } = readAll(path);
    expect(responses.map((r) => [r.responseId, r.usage.inputTokens, r.usage.cacheReadTokens, r.usage.outputTokens])).toEqual([
      ["resp_t1", 1000, 0, 10],
      ["resp_t2", 300, 500, 30],
    ]);
  });

  test("a record without its own model takes its turn's model from turn_context", () => {
    const path = join(day, `rollout-c-${THREAD}.jsonl`);
    writeFileSync(
      path,
      [
        sessionMeta({ id: THREAD }),
        turnContext(TURN, "gpt-5.6-mini"),
        usageRecord({ ts: "2026-12-20T03:00:01.000Z", response: "resp_m", model: null, usage: counts(10, 0, 1) }),
      ].join("\n") + "\n",
    );
    expect(readAll(path).responses[0]?.model).toBe("gpt-5.6-mini");
  });

  test("a guardian review is a subagent response of the parent session, and no account id leaves the reader", () => {
    const path = join(day, `rollout-g-${GUARDIAN}.jsonl`);
    writeFileSync(
      path,
      [
        sessionMeta({ id: GUARDIAN, sessionId: PARENT, source: { subagent: { other: "guardian" } } }),
        turnContext(TURN, "gpt-5.6"),
        usageRecord({ ts: "2026-12-20T04:00:01.000Z", thread: GUARDIAN, session: PARENT, response: "resp_g", usage: counts(50, 0, 5) }),
      ].join("\n") + "\n",
    );
    const { responses } = readAll(path);
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({ session: PARENT, responseId: "resp_g", subagent: true, interactive: false });
    expect(JSON.stringify(responses) + JSON.stringify(codexUsageLog.read(path, 0, "").state)).not.toContain(ACCOUNT_MARKER);
  });

  test("the originator says whether a person at a terminal wrote it", () => {
    const path = join(day, `rollout-o-${THREAD}.jsonl`);
    writeFileSync(path, [sessionMeta({ id: THREAD, originator: "codex-tui" }), usageRecord({ ts: "2026-12-20T05:00:01.000Z", response: "resp_o", usage: counts(10, 0, 1) })].join("\n") + "\n");
    expect(readAll(path).responses[0]?.interactive).toBe(true);
  });

  test("a read resumes from its offset with the state of the file's session_meta", () => {
    const path = join(day, `rollout-r-${THREAD}.jsonl`);
    const meta = sessionMeta({ id: THREAD });
    const first = usageRecord({ ts: "2026-12-20T06:00:01.000Z", response: "resp_r1", usage: counts(10, 0, 1) });
    writeFileSync(path, meta + "\n" + first + "\n");
    const r1 = codexUsageLog.read(path, 0, "");
    expect(r1.responses).toHaveLength(1);
    const second = usageRecord({ ts: "2026-12-20T06:00:02.000Z", response: "resp_r2", usage: counts(20, 0, 2) });
    appendFileSync(path, second.slice(0, 30));
    const r2 = codexUsageLog.read(path, r1.offset, r1.state);
    expect(r2.responses).toHaveLength(0);
    appendFileSync(path, second.slice(30) + "\n");
    const r3 = codexUsageLog.read(path, r2.offset, r2.state);
    expect(r3.responses.map((r) => [r.responseId, r.session])).toEqual([["resp_r2", THREAD]]);
  });

  test("files() walks the YYYY/MM/DD tree and lists only rollout files", () => {
    writeFileSync(join(day, "notes.txt"), "x");
    const listed = codexUsageLog.files(sessions).map((f) => f.path.slice(sessions.length + 1));
    expect(listed.every((p) => /^\d{4}\/\d{2}\/\d{2}\/rollout-.*\.jsonl$/.test(p))).toBe(true);
    expect(listed.length).toBeGreaterThan(0);
    expect(codexUsageLog.files(join(root, "missing"))).toEqual([]);
  });
});
