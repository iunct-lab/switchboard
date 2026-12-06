import { expect, test } from "bun:test";
import type { AgentEvent, EventEnvelope, PendingApproval } from "@switchboard/protocol";
import { applyApprovalEvent, mcpHintLabel, mergeFetched, readApprovalsAtLaunch, readAtTurnEnd, summarize } from "./approvals.ts";

const env = (taskId: string, ev: AgentEvent, ts = 1): EventEnvelope => ({ taskId, seq: ts, ts, ev });
const ask = (id: string): AgentEvent => ({ t: "permission.ask", id, kind: "write", tool: "Write", input: { file_path: "src/a.ts" }, detail: "write src/a.ts\nsecond\nthird" });

test("an ask adds a row on top, once; only its answer removes it (the daemon keeps an ask open past session.end)", () => {
  let list: PendingApproval[] = [];
  list = applyApprovalEvent(list, env("t1", ask("p1"), 10));
  list = applyApprovalEvent(list, env("t2", ask("p1"), 20));
  list = applyApprovalEvent(list, env("t2", ask("p1"), 20));
  expect(list.map((a) => [a.taskId, a.id, a.askedAt])).toEqual([["t2", "p1", 20], ["t1", "p1", 10]]);
  list = applyApprovalEvent(list, env("t1", { t: "permission.resolved", id: "p1", decision: "allow", by: "user" }));
  expect(list.map((a) => a.taskId)).toEqual(["t2"]);
  expect(applyApprovalEvent(list, env("t2", { t: "session.end", status: "ok" }))).toBe(list);
});

test("other events leave the list as it is; a new row shows the task id until the title is looked up", () => {
  const list = applyApprovalEvent([], env("t9", ask("p"), 5));
  expect(list[0]!.taskTitle).toBe("t9");
  expect(applyApprovalEvent(list, env("t9", { t: "message.delta", role: "assistant", text: "x" }))).toBe(list);
});

test("a fetched list replaces what the stream built, keeping asks that arrived after the request went out", () => {
  const row = (taskId: string, askedAt: number) => applyApprovalEvent([], env(taskId, ask("p"), askedAt))[0]!;
  // missed while disconnected: t1 is gone on the daemon, t2 was asked meanwhile; t3 arrived over the socket during the fetch
  const current = [row("t3", 50), row("t1", 10)];
  const fetched = [row("t2", 30)];
  expect(mergeFetched(fetched, current, 40).map((a) => a.taskId)).toEqual(["t3", "t2"]);
});

test("summarize keeps the first two lines", () => {
  expect(summarize({ detail: "a\nb\nc", input: {} })).toBe("a\nb");
  expect(summarize({ detail: "", input: { command: "ls" } })).toBe('{"command":"ls"}');
});

test("mcp hint label: the four claims read as their marks, and an ask without a claim gets none", () => {
  expect(["read-only", "destructive", "write", "unknown"].map((h) => mcpHintLabel(h as "unknown"))).toEqual(["読むだけ", "壊す", "書く（壊さない）", "不明"]);
  expect(mcpHintLabel(undefined)).toBeNull();
  const row = applyApprovalEvent([], env("t1", { ...(ask("p1") as Extract<AgentEvent, { t: "permission.ask" }>), mcpHint: "destructive" }))[0]!;
  expect(mcpHintLabel(row.mcpHint)).toBe("壊す");
  expect(mcpHintLabel(applyApprovalEvent([], env("t1", ask("p2")))[0]!.mcpHint)).toBeNull();
});

test("at launch the approvals are read by the first connection; a socket that does not open in time gets a read of its own, and one that opens in time none", () => {
  const run = (open: boolean) => {
    let reads = 0;
    let fire: (() => void) | undefined;
    let connected = false;
    const cancel = readApprovalsAtLaunch(() => connected, () => reads++, 3000, (f) => ((fire = f), 1 as never), () => (fire = undefined));
    expect(reads).toBe(0);
    if (open) connected = true;
    fire?.();
    return { reads, cancel };
  };
  expect(run(false).reads).toBe(1);
  expect(run(true).reads).toBe(0);
  // already connected (a login again): read at once, no timer
  let reads = 0;
  readApprovalsAtLaunch(() => true, () => reads++, 3000, () => { throw new Error("no timer"); }, () => undefined);
  expect(reads).toBe(1);
  // cancelled: the timer is cleared
  let cleared = false;
  readApprovalsAtLaunch(() => false, () => undefined, 3000, () => 7 as never, () => (cleared = true))();
  expect(cleared).toBe(true);
});

test("a turn's end reads the approvals again only when the list holds an ask of that Task", () => {
  const held = applyApprovalEvent([], env("t1", ask("p1"), 10));
  expect(readAtTurnEnd(held, "t1")).toBe(true);
  expect(readAtTurnEnd(held, "t2")).toBe(false);
  expect(readAtTurnEnd([], "t1")).toBe(false);
});
