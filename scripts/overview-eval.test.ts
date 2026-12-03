import { describe, expect, test } from "bun:test";
import type { AgentEvent, EventEnvelope } from "../packages/protocol/src/index.ts";
import { checkpoints, parseArgs } from "./overview-eval.ts";

const tool = (seq: number): EventEnvelope => ({ taskId: "t", seq, ts: seq, ev: { t: "tool.call", name: "Bash", summary: "x" } as AgentEvent });
const said = (seq: number): EventEnvelope => ({ taskId: "t", seq, ts: seq, ev: { t: "message.delta", role: "assistant", text: "x" } as AgentEvent });
// seq 1..n, each a tool call, then one reply
const record = (tools: number): EventEnvelope[] => [...Array.from({ length: tools }, (_, i) => tool(i + 1)), said(tools + 1)];

describe("checkpoints", () => {
  test("every N tool calls and the end", () => {
    expect(checkpoints(record(100), 40, 9)).toEqual([40, 80, 101]);
  });
  test("a long Task takes at most maxSteps steps: the interval is raised", () => {
    expect(checkpoints(record(300), 40, 3)).toEqual([100, 200, 301]);
    expect(checkpoints(record(299), 40, 3)).toEqual([100, 200, 300]);
    expect(checkpoints(record(300), 40, 3).length).toBeLessThanOrEqual(3);
  });
  test("a short Task is one step at its end; an empty record none", () => {
    expect(checkpoints(record(10), 40, 3)).toEqual([11]);
    expect(checkpoints([], 40, 3)).toEqual([]);
  });
});

describe("parseArgs", () => {
  const base = ["--db", "d.sqlite", "--tasks", "a, b", "--candidates", "codex:gpt-6-luna,claude:claude-haiku-5-5", "--out", "o"];
  test("reads the flags", () => {
    expect(parseArgs(base)).toEqual({ db: "d.sqlite", tasks: ["a", "b"], candidates: [{ runner: "codex", model: "gpt-6-luna" }, { runner: "claude", model: "claude-haiku-5-5" }], out: "o", maxSteps: 3, effort: "" });
  });
  test("a candidate without a known runner and a model, or a missing flag, is refused", () => {
    expect(parseArgs(base.map((a) => (a.startsWith("codex") ? "gpt:x" : a)))).toBeNull();
    expect(parseArgs(base.map((a) => (a.startsWith("codex") ? "codex:" : a)))).toBeNull();
    expect(parseArgs(base.slice(0, 6))).toBeNull();
  });
});
