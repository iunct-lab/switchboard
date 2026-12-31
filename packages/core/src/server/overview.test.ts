// test-reads: packages/core/config/pricing.json
// The summary of a Task's situation, made from a context built by hand: a real Db and the real entrances, the answer by hand.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OverviewSettings, type OverviewSummary, type Task } from "@switchboard/protocol";
import { Db } from "../db.ts";
import { loadPricing } from "../pricing.ts";
import type { summarizeTask } from "../task-summary.ts";
import { setupOverview, summarizeNow } from "./overview.ts";
import { readBuiltinModel } from "../model-id.ts";

let home: string;
let db: Db;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "switchboard-test-overview-"));
  db = new Db(join(home, "db.sqlite"));
});
afterEach(() => {
  db.close();
  rmSync(home, { recursive: true, force: true });
});

const task = (id: string): Task =>
  ({ id, workspaceId: null, title: id, runner: "claude", cwd: "/tmp", scope: [], status: "done", runnerSessionId: null, executionMode: "local", cloudSession: null, sourceCloudTaskId: null, model: null, routing: null, budgetUsd: null, scheduleId: null, permissionMode: null, effort: null, origin: "switchboard", resumeAt: null, resumeReason: null, resumeWindow: null, resumeSince: null, resumePlannedAt: null, queuedAt: null, deferredPrompt: null, shadowOf: null, forkOf: null, forkSeq: null, forkTurn: null, shadowStopped: false, workspaceReason: null, outcome: "unknown", reviewedAt: null, archivedAt: null, judgedResult: null, judgedReason: null, judgingAt: null, judgedBy: null, titlePending: false, stage: null, statusAt: 1, createdAt: 1, updatedAt: 1 }) as Task;

const PRICING = loadPricing([join(import.meta.dir, "..", "..", "config", "pricing.json")]).table;
const SUMMARY = (now: string): OverviewSummary => ({ now, next: "次", done: ["済"], changes: [] });
type Fake = typeof summarizeTask;
type Entry = { listeners: { turnEnd: Array<(id: string) => void>; toolCall: Array<(id: string) => void> } };

/** The context the entrances read: the real Db and `summarizeNow`, a TaskManager that only keeps its listeners, the model's answer by hand. */
function context(summarize: Fake, every = 40) {
  const entry: Entry = { listeners: { turnEnd: [], toolCall: [] } };
  const tasks = { onTurnEnd: (l: (id: string) => void) => entry.listeners.turnEnd.push(l), onToolCall: (l: (id: string) => void) => entry.listeners.toolCall.push(l) };
  const sc = {
    db,
    tasks,
    opts: { summarize },
    settings: () => ({ overview: OverviewSettings.parse({ everyToolCalls: every }) }),
    adapterMap: new Map(),
    choiceOf: () => ({ runner: "claude" as const, model: "claude-sonnet-5-5", effort: "" }),
    suggestDir: home,
    judgeStop: new AbortController(),
    pricingTable: () => PRICING,
    readModel: readBuiltinModel,
    loginKindOf: () => undefined,
    summarizing: null as string | null,
    summaryCalls: new Map<string, number>(),
    summaryWaiting: new Set<string>(),
    summarizeNow: (id: string, o?: { force?: boolean }) => summarizeNow(sc as never, id, o),
  };
  setupOverview(sc as never);
  return { sc, entry };
}
const say = (id: string, n = 1) => {
  for (let i = 0; i < n; i++) db.appendEvent(id, { t: "message.delta", role: "assistant", text: `返答 ${i}` });
};
const tools = (id: string, n: number) => {
  for (let i = 0; i < n; i++) db.appendEvent(id, { t: "tool.call", id: `c${i}`, name: "Bash", summary: `bun test ${i}`, input: {} } as never);
};
const lastSeq = (id: string) => db.listEvents(id).at(-1)!.seq;
const until = async (f: () => boolean) => {
  for (let i = 0; i < 200 && !f(); i++) await Bun.sleep(5);
  expect(f()).toBe(true);
};
const answer = (now: string): Fake => (async () => ({ ...SUMMARY(now), runner: "codex", model: "gpt-6-luna" })) as Fake;

describe("要約を作る入口", () => {
  test("ターンの終わりで作り、読んだ記録の seq と一緒に保存する", async () => {
    db.insertTask(task("tk_a"));
    say("tk_a", 2);
    const { entry } = context(answer("A"));
    for (const l of entry.listeners.turnEnd) l("tk_a");
    await until(() => db.taskSummary("tk_a")?.summary !== null && db.taskSummary("tk_a") !== null);
    const s = db.taskSummary("tk_a")!;
    expect(s.summary?.now).toBe("A");
    expect(s.seq).toBe(lastSeq("tk_a"));
    expect(s.by).toEqual({ runner: "codex", model: "gpt-6-luna" });
    expect(s.error).toBeNull();
  });

  test("途中は ツール N 回ごと（0 = 作らない）。作ると数え直す", async () => {
    db.insertTask(task("tk_a"));
    tools("tk_a", 3);
    const asked: string[] = [];
    const fake = (async (input: { lines: string }) => { asked.push(input.lines); return { ...SUMMARY("途中"), runner: "codex", model: "m" }; }) as unknown as Fake;
    const { entry, sc } = context(fake, 3);
    for (let i = 0; i < 2; i++) for (const l of entry.listeners.toolCall) l("tk_a");
    await Bun.sleep(20);
    expect(asked).toHaveLength(0);
    for (const l of entry.listeners.toolCall) l("tk_a");
    await until(() => asked.length === 1);
    await until(() => sc.summarizing === null);
    expect(db.taskSummary("tk_a")?.summary?.now).toBe("途中");
    for (let i = 0; i < 2; i++) for (const l of entry.listeners.toolCall) l("tk_a");
    await Bun.sleep(20);
    expect(asked).toHaveLength(1); // counted again from the one just made

    const off = context(fake, 0);
    for (let i = 0; i < 5; i++) for (const l of off.entry.listeners.toolCall) l("tk_a");
    await Bun.sleep(20);
    expect(asked).toHaveLength(1);
  });

  test("重ならない: 1 つ走っている間は、同じ Task も別の Task も作らず busy を返し、走っていたものが終わってから待っていた Task を作る", async () => {
    db.insertTask(task("tk_a"));
    db.insertTask(task("tk_b"));
    say("tk_a");
    say("tk_b");
    const asked: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const fake = (async (input: { title: string }) => { asked.push(input.title); if (asked.length === 1) await gate; return { ...SUMMARY(input.title), runner: "codex", model: "m" }; }) as unknown as Fake;
    const { sc } = context(fake);
    const first = sc.summarizeNow("tk_a");
    expect(await sc.summarizeNow("tk_a")).toEqual({ ok: false, busy: true });
    expect(await sc.summarizeNow("tk_b")).toEqual({ ok: false, busy: true });
    expect(asked).toEqual(["tk_a"]);
    expect(db.taskSummary("tk_b")).toBeNull();
    release();
    expect(await first).toEqual({ ok: true });
    await until(() => db.taskSummary("tk_b")?.summary?.now === "tk_b" && sc.summarizing === null);
    expect(asked).toEqual(["tk_a", "tk_b"]); // tk_a had nothing new to read the second time
  });

  test("ターンの終わりが途中の要約と重なっても、終わりまでの記録の要約が後で作られる", async () => {
    db.insertTask(task("tk_a"));
    tools("tk_a", 1);
    let calls = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const fake = (async () => { if (++calls === 1) await gate; return { ...SUMMARY(`n${calls}`), runner: "codex", model: "m" }; }) as unknown as Fake;
    const { entry, sc } = context(fake, 1);
    for (const l of entry.listeners.toolCall) l("tk_a"); // the mid-turn summary starts and is slow
    say("tk_a"); // the turn's last reply
    for (const l of entry.listeners.turnEnd) l("tk_a"); // the turn ends meanwhile; no further entrance comes
    release();
    await until(() => db.taskSummary("tk_a")?.seq === lastSeq("tk_a") && sc.summarizing === null);
    expect(db.taskSummary("tk_a")?.summary?.now).toBe("n2");
  });

  test("要約の後に会話の無い記録だけが増えたら、前の要約のまま読んだ seq を進める", async () => {
    db.insertTask(task("tk_a"));
    say("tk_a");
    let calls = 0;
    const { sc } = context((async () => { calls++; return { ...SUMMARY("A"), runner: "codex", model: "m" }; }) as unknown as Fake);
    await sc.summarizeNow("tk_a");
    db.appendEvent("tk_a", { t: "status", status: "done" } as never);
    expect(await sc.summarizeNow("tk_a")).toEqual({ ok: true, unchanged: true });
    expect(calls).toBe(1);
    expect(db.taskSummary("tk_a")).toMatchObject({ seq: lastSeq("tk_a"), summary: { now: "A" } });
  });

  test("記録の最後が session.end のときだけ turnEnded、force は新しい記録が無くても最新の記録から作り直す", async () => {
    db.insertTask(task("tk_a"));
    say("tk_a");
    const seen: Array<{ turnEnded: boolean; reread: boolean | undefined; lines: string }> = [];
    const { sc } = context((async (i: { turnEnded: boolean; reread?: boolean; lines: string }) => { seen.push({ turnEnded: i.turnEnded, reread: i.reread, lines: i.lines }); return { ...SUMMARY("A"), runner: "codex", model: "m" }; }) as unknown as Fake);
    tools("tk_a", 1);
    await sc.summarizeNow("tk_a");
    expect(seen[0]).toMatchObject({ turnEnded: false, reread: undefined });
    db.appendEvent("tk_a", { t: "message.delta", role: "assistant", text: "終わりの返答" });
    db.appendEvent("tk_a", { t: "session.end", status: "ok", summary: "終わり" });
    await sc.summarizeNow("tk_a");
    expect(seen[1]).toMatchObject({ turnEnded: true, reread: undefined });
    // nothing is new: not made without force, made again from the newest record with it
    expect(await sc.summarizeNow("tk_a")).toEqual({ ok: true, unchanged: true });
    expect(seen).toHaveLength(2);
    expect(await sc.summarizeNow("tk_a", { force: true })).toEqual({ ok: true });
    expect(seen[2]).toMatchObject({ turnEnded: true, reread: true });
    expect(seen[2]!.lines).toContain("返答 0");
  });

  test("session.end の後に状態の記録だけが足されても、ターンの終わりとして ask を保存し、新しいターンの記録があれば保存しない", async () => {
    db.insertTask(task("tk_a"));
    say("tk_a");
    db.appendEvent("tk_a", { t: "session.end", status: "ok", summary: "終わり" });
    db.appendEvent("tk_a", { t: "status", text: "idle" });
    const { sc } = context((async (i: { turnEnded: boolean }) => ({ ...SUMMARY("A"), ...(i.turnEnded ? { ask: { question: "進めますか", choices: ["はい"] } } : {}), runner: "codex", model: "m" })) as unknown as Fake);
    await sc.summarizeNow("tk_a");
    expect(db.taskSummary("tk_a")?.summary?.ask).toEqual({ question: "進めますか", choices: ["はい"] });
    // a new turn's record after the end: the record no longer ends at a turn's end
    db.appendEvent("tk_a", { t: "message.delta", role: "user", text: "続けて" });
    await sc.summarizeNow("tk_a");
    expect(db.taskSummary("tk_a")?.summary?.ask).toBeUndefined();
  });

  test("上限が小さすぎて行が入らないだけなら、読んでいない会話で seq を進めない", async () => {
    db.insertTask(task("tk_a"));
    say("tk_a");
    const { sc } = context((async () => ({ ...SUMMARY("A"), runner: "codex", model: "m" })) as unknown as Fake);
    await sc.summarizeNow("tk_a");
    const kept = lastSeq("tk_a");
    sc.settings = () => ({ overview: OverviewSettings.parse({ inputChars: 5 }) });
    say("tk_a");
    await sc.summarizeNow("tk_a");
    expect(db.taskSummary("tk_a")?.seq).toBe(kept);
  });

  test("Cloud の Task と記録の無い Task は作らない", async () => {
    db.insertTask(task("tk_c"));
    db.sqlite.query("UPDATE tasks SET execution_mode = 'cloud' WHERE id = ?").run("tk_c");
    db.insertTask(task("tk_empty"));
    say("tk_c");
    let calls = 0;
    const { sc } = context((async () => { calls++; return { ...SUMMARY("x"), runner: "codex", model: "m" }; }) as unknown as Fake);
    await sc.summarizeNow("tk_c");
    await sc.summarizeNow("tk_empty");
    expect(calls).toBe(0);
  });
});

describe("保存", () => {
  test("遅れて届いた古い要約は捨てる: 2 つを逆の順で終わらせても seq が大きい方が残る", () => {
    db.insertTask(task("tk_a"));
    const by = { runner: "codex" as const, model: "m" };
    expect(db.saveTaskSummary("tk_a", { summary: SUMMARY("新しい"), seq: 20, at: 2, by })).toBe(true);
    expect(db.saveTaskSummary("tk_a", { summary: SUMMARY("古い"), seq: 10, at: 3, by })).toBe(false);
    expect(db.taskSummary("tk_a")).toMatchObject({ seq: 20, at: 2, summary: { now: "新しい" } });
    expect(db.saveTaskSummary("tk_a", { summary: SUMMARY("さらに新しい"), seq: 30, at: 4, by })).toBe(true);
    expect(db.taskSummary("tk_a")?.summary?.now).toBe("さらに新しい");
  });

  test("要約は頼んだ時点までの記録の seq で保存し、待つ間に増えた記録は読んだことにしない", async () => {
    db.insertTask(task("tk_a"));
    say("tk_a");
    const asked = lastSeq("tk_a");
    const { sc } = context((async () => { tools("tk_a", 3); return { ...SUMMARY("A"), runner: "codex", model: "m" }; }) as unknown as Fake);
    await sc.summarizeNow("tk_a");
    expect(db.taskSummary("tk_a")?.seq).toBe(asked);
    expect(db.toolCallsAfter("tk_a", asked)).toBe(3);
  });

  test("toolCallsAfter は seq より後の tool.call だけ数える", () => {
    db.insertTask(task("tk_a"));
    tools("tk_a", 2);
    const mark = lastSeq("tk_a");
    say("tk_a");
    tools("tk_a", 3);
    expect(db.toolCallsAfter("tk_a", mark)).toBe(3);
    expect(db.toolCallsAfter("tk_a", 0)).toBe(5);
  });
});

describe("失敗と台帳", () => {
  test("失敗は理由を残して前の要約を消さず、Task の状態・更新時刻・費用に触らない。次の入口で作り直せる", async () => {
    db.insertTask(task("tk_a"));
    say("tk_a");
    let fail = false;
    const fake = (async () => { if (fail) throw new Error("runner is down"); return { ...SUMMARY("前"), runner: "codex", model: "m" }; }) as unknown as Fake;
    const { sc } = context(fake);
    await sc.summarizeNow("tk_a");
    say("tk_a");
    const before = { task: db.getTask("tk_a"), cost: db.taskCost("tk_a") };
    fail = true;
    expect(await sc.summarizeNow("tk_a")).toEqual({ ok: false, error: "runner is down" });
    const s = db.taskSummary("tk_a")!;
    expect(s.summary?.now).toBe("前");
    expect(s.error).toBe("runner is down");
    expect(s.errorAt).not.toBeNull();
    expect(db.getTask("tk_a")).toEqual(before.task);
    expect(db.taskCost("tk_a")).toEqual(before.cost);
    fail = false;
    expect(await sc.summarizeNow("tk_a")).toEqual({ ok: true });
    expect(db.taskSummary("tk_a")).toMatchObject({ error: null, seq: lastSeq("tk_a") });
  });

  test("利用料はその Task の台帳に載る", async () => {
    db.insertTask(task("tk_a"));
    say("tk_a");
    const fake = (async (_i: unknown, opts: { onUsage?: (r: string, ev: unknown) => void }) => {
      opts.onUsage?.("codex", { t: "usage", source: "reported", model: "m", inputTokens: 300, outputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.02 });
      return { ...SUMMARY("x"), runner: "codex", model: "m" };
    }) as unknown as Fake;
    const { sc } = context(fake);
    await sc.summarizeNow("tk_a");
    expect(db.taskCost("tk_a")).toEqual({ costUsd: 0.02, tokens: 340 });
  });
});
