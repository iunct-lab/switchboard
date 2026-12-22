// The single-shot readers (the judge, the title, the Workspace choice, the suggestion turn they share) hand each reported
// usage to their caller with the runner session id that the turn's `session.start` named. This file covers the readers
// and the null case. The row each production writer writes is asserted through that writer in its feature test:
// evals.api.test.ts (rubric judge and judge), judge.api.test.ts, merge-consent.api.test.ts, routing.api.test.ts,
// tasks-overview.api.test.ts (summary), task-title.api.test.ts, suggest-workspace.test.ts (workspace choice).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentEvent, JudgeSettings, RunnerAdapter, RunnerId, RunnerSession, StartOptions, Workspace } from "@switchboard/protocol";
import type { WithChoice } from "./settings-choice.ts";
import { Db } from "./db.ts";
import { readBuiltinModel } from "./model-id.ts";
import { ledgerRowFor } from "./pricing.ts";
import { judgeTurn, type JudgeInput } from "./judge.ts";
import { suggestTitle } from "./suggest-title.ts";
import { runSuggestionTurn } from "./suggest-llm.ts";
import { WorkspaceSuggester, type WorkspaceContext } from "./suggest-workspace.ts";

let dir: string;
let db: Db;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "switchboard-ledger-sessions-"));
  db = new Db(join(dir, "switchboard.db"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A runner that names its session in `session.start` (when given) and answers `text` with one reported usage. */
function fakeRunner(id: RunnerId, sessionId: string | undefined, text: string): RunnerAdapter {
  const modes = id === "claude" ? ["plan"] : ["read-only"];
  return {
    id,
    permissionModes: modes.map((value) => ({ value, label: value, description: value })),
    async detect() {
      return { available: true, version: "fake" };
    },
    start(opts: StartOptions, emit) {
      let resolveExit!: (c: number | null) => void;
      const exited = new Promise<number | null>((r) => (resolveExit = r));
      const events: AgentEvent[] = [
        { t: "session.start", runner: id, runnerSessionId: sessionId, cwd: opts.cwd } as AgentEvent,
        { t: "message.delta", role: "assistant", text },
        { t: "usage", source: "reported", model: "fake-model", inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
        { t: "session.end", status: "ok" },
      ];
      queueMicrotask(() => (events.forEach(emit), resolveExit(0)));
      const session: RunnerSession = { send: () => undefined, respondPermission: () => undefined, abort: async () => resolveExit(0), close: async () => resolveExit(0), exited };
      return session;
    },
  };
}

/** The ledger row a caller writes from a single-shot usage, read back from the table: its session column. */
function bookedSession(runner: RunnerId, ev: Extract<AgentEvent, { t: "usage" }>, session: string | null): string | null {
  db.insertLedger(ledgerRowFor(undefined, readBuiltinModel, { id: "single-shot", runner, model: null }, ev, 1_000, { session }));
  return (db.sqlite.query("SELECT session FROM ledger ORDER BY id DESC LIMIT 1").get() as { session: string | null }).session;
}

const JUDGE_SETTINGS: WithChoice<JudgeSettings> = { enabled: true, runner: "claude", model: "fake-model", effort: "", recapChars: 12_000, laterChars: 4_000, laterEachChars: 600, pbiChars: 800, requestChars: 800, skillChars: 20_000 };
const JUDGE_INPUT: JudgeInput = { title: "README の誤字を直す", prompt: "README のインストール手順の誤字を直してください。", lastReply: "直しました。" };

describe("the single-shot readers hand each usage with the session it ran in", () => {
  test("the suggestion turn passes the runner's session id from session.start with each reported usage", async () => {
    const seen: Array<string | null> = [];
    const out = await runSuggestionTurn({ adapter: fakeRunner("claude", "sess-turn", "ok"), cwd: dir, onUsage: (_ev, session) => seen.push(session), log: () => undefined }, "prompt", new AbortController().signal);
    expect(out).toBe("ok");
    expect(seen).toEqual(["sess-turn"]);
  });

  test("a runner that names no session gives null, and the row still books", async () => {
    const seen: Array<string | null> = [];
    await runSuggestionTurn({ adapter: fakeRunner("codex", undefined, "ok"), cwd: dir, onUsage: (ev, session) => (seen.push(session), bookedSession("codex", ev, session)) }, "prompt", new AbortController().signal);
    expect(seen).toEqual([null]);
    expect(bookedSession("codex", { t: "usage", source: "reported", model: "m", inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 }, null)).toBeNull();
  });

  test("the judge: the usage it reports carries the session, and the row written from it keeps it", async () => {
    const booked: Array<string | null> = [];
    const adapters = new Map<RunnerId, RunnerAdapter>([["claude", fakeRunner("claude", "sess-judge", '{"result": "finished", "reason": "終わっている"}')]]);
    await judgeTurn(JUDGE_INPUT, { adapters, settings: JUDGE_SETTINGS, cwd: dir, onUsage: (runner, ev, session) => booked.push(bookedSession(runner, ev, session)) });
    expect(booked).toEqual(["sess-judge"]);
    expect((db.sqlite.query("SELECT session FROM ledger WHERE runner = 'claude'").all() as Array<{ session: string }>).map((r) => r.session)).toEqual(["sess-judge"]);
  });

  test("the title: the usage it reports carries the session of the runner that answered", async () => {
    const booked: Array<string | null> = [];
    const adapters = new Map<RunnerId, RunnerAdapter>([["claude", fakeRunner("claude", "sess-title", "README の誤字を直す")]]);
    const out = await suggestTitle({ prompt: "README の誤字を直して", reply: "直しました" }, { adapters, cwd: dir, tries: [{ runner: "claude", model: "fake-model" }], onUsage: (runner, ev, session) => booked.push(bookedSession(runner, ev, session)) });
    expect(out.title).toBe("README の誤字を直す");
    expect(booked).toEqual(["sess-title"]);
  });

  test("the Workspace choice: the usage it reports carries the session the answering runner named", async () => {
    const workspaces = [{ id: "ws_a", name: "a", path: join(dir, "a"), kind: "repo", backlog: "github" } as unknown as Workspace];
    const ctx: WorkspaceContext = { title: "a の README", prompt: "a の README を直して", workspaces, runners: ["claude"] };
    const booked: Array<string | null> = [];
    const suggester = new WorkspaceSuggester({ adapter: fakeRunner("claude", "sess-ws", '{"workspaceId": "ws_a", "reason": "a の仕事"}'), cwd: dir, permissionMode: "plan", onUsage: (ev, session) => booked.push(bookedSession("claude", ev, session)) });
    expect((await suggester.suggest(ctx, new AbortController().signal)).workspaceId).toBe("ws_a");
    expect(booked).toEqual(["sess-ws"]);
  });
});
