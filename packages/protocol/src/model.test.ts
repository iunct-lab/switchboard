// test-reads: apps/ packages/ scripts/ ops-kit/ rescue/ aws/
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { z } from "zod";
import { AgentEvent, StopRecord } from "./events.ts";
import { PendingApproval } from "./model/ask.ts";
import { BacklogHeldEdit } from "./model/backlog-records.ts";
import { BacklogSyncConflict } from "./model/backlog.ts";
import { FlowPbi } from "./model/flow.ts";
import { Settings } from "./model/settings.ts";
import { CloudSessionRef, CreateTaskInput, taskSummary, type Task } from "./model/task.ts";

test("creation defaults Local and preserves explicit Cloud", () => {
  expect(CreateTaskInput.parse({ title: "task", prompt: "explain" }).executionMode).toBe("local");
  expect(CreateTaskInput.parse({ title: "task", prompt: "explain" }).runner).toBe("claude");
  expect(CreateTaskInput.parse({ title: "task", prompt: "explain", executionMode: "cloud" }).executionMode).toBe("cloud");
});

test("Cloud references reject foreign hosts, credentials, query strings and mismatched IDs", () => {
  const id = "session_0123456789abcdefghijklmn";
  expect(CloudSessionRef.parse({ id, url: `https://claude.ai/code/${id}` }).id).toBe(id);
  for (const url of [`http://claude.ai/code/${id}`, `https://example.com/code/${id}`, `https://user@claude.ai/code/${id}`, `https://claude.ai/code/${id}?code=secret`, `https://claude.ai/code/session_other`, `https://claude.ai/code/${id}#secret`]) {
    expect(CloudSessionRef.safeParse({ id, url }).success).toBe(false);
  }
  // an ID that is not a session ID is refused even when the URL is built from it
  for (const bad of ["abc", "session_a/../b", "session_a?x=1"]) expect(CloudSessionRef.safeParse({ id: bad, url: `https://claude.ai/code/${bad}` }).success).toBe(false);
});

describe("what zod 4 changed, kept as zod 3 had it", () => {
  test("an empty settings row still fills the nested defaults: .prefault, not 4's .default that stops at {}", () => {
    const s = Settings.parse({});
    expect(s.routing.llm.timeoutMs).toBe(5000);
    expect(s.evals.judge.enabled).toBe(true);
    expect(s.titles.auto).toBe(true);
    expect(s.quotaAndResume.maxLimitStops).toBe(8);
  });

  test("a flow row may leave out a stage: 4's z.record over an enum would need every key", () => {
    const pbi = { repo: "o/r", number: 1, title: "t", url: "u", storyPoints: null, closedAt: "c", stages: {}, userWaitMs: 0 };
    const shape = FlowPbi.pick({ stages: true });
    expect(shape.safeParse(pbi).success).toBe(true);
  });

  test("a key of unknown value may be absent: JSON.stringify drops undefined, and 4 refuses a missing z.unknown()", () => {
    const conflict = { field: null, remoteRead: false, revision: "r" };
    expect(BacklogSyncConflict.pick({ base: true, local: true, remote: true }).safeParse(conflict).success).toBe(true);
    expect(BacklogHeldEdit.shape.conflict.safeParse({ remoteRead: false, revision: "r" }).success).toBe(true);
    expect(PendingApproval.shape.input.safeParse(undefined).success).toBe(true);
    expect(z.object({ input: PendingApproval.shape.input }).safeParse({}).success).toBe(true);
    expect(AgentEvent.safeParse({ t: "tool.call", id: "c", name: "Read", summary: "s" }).success).toBe(true);
    expect(AgentEvent.safeParse({ t: "permission.ask", id: "p", kind: "other", tool: "T", detail: "d" }).success).toBe(true);
  });

  test("a stop's lenient keys stay optional in the tools/list schema: 4 lists a bare .catch() as required", () => {
    const required = (z.toJSONSchema(StopRecord, { io: "input" }) as { required: string[] }).required;
    expect(required).not.toContainAnyValues(["reason", "safety", "state"]);
    const stop = { id: "s", work: { workspaceId: null, issue: null, taskId: "t" }, op: "o", at: 1 };
    expect(StopRecord.parse(stop)).toMatchObject({ reason: "unknown", safety: "unknown", state: "waiting" });
    expect(StopRecord.parse({ ...stop, reason: "nope", safety: null, state: 1 })).toMatchObject({ reason: "unknown", safety: "unknown", state: "waiting" });
  });
});

test("the files under model/ are read through the package's entry point: nothing outside the package imports one of them by its path", () => {
  const root = join(import.meta.dir, "..", "..", "..");
  const sources = (dir: string, out: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) sources(p, out);
      else if (/\.(ts|tsx)$/.test(name)) out.push(p);
    }
    return out;
  };
  const deep = /(?:from|import)\s*\(?\s*["'][^"']*protocol\/src\/model\//;
  const found = ["apps", "packages", "scripts", "ops-kit", "rescue", "aws"]
    .flatMap((d) => sources(join(root, d)))
    .map((p) => relative(root, p))
    .filter((p) => !p.startsWith("packages/protocol/") && readFileSync(join(root, p), "utf8").split("\n").some((l) => deep.test(l)));
  expect(found).toEqual([]);
});

describe("Settings keeps every job's runner / model / effort in `choices` and nowhere else", () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  type Def = { type: string; innerType?: any; shape?: Record<string, any>; valueType?: any; element?: any; options?: any[] };
  /** The paths of the string fields whose name ends in `model` / `Model`, walking the schema through its wrappers, objects, records and arrays. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function modelFields(schema: any, path: string): string[] {
    const def = schema.def as Def;
    if (def.type === "object") return Object.entries(def.shape ?? {}).flatMap(([key, v]) => (/[mM]odel$/.test(key) && inner(v).def.type === "string" ? [`${path}.${key}`] : modelFields(v, `${path}.${key}`)));
    if (def.type === "record") return modelFields(def.valueType, `${path}[]`);
    if (def.type === "array") return modelFields(def.element, `${path}[]`);
    if (def.type === "union") return (def.options ?? []).flatMap((o) => modelFields(o, path));
    return def.innerType ? modelFields(def.innerType, path) : [];
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const inner = (schema: any): any => (schema.def.innerType ? inner(schema.def.innerType) : schema);

  test("no field of Settings other than `choices` holds a model id as a string", () => {
    expect(modelFields(Settings.omit({ choices: true }), "settings")).toEqual([]);
  });

  test("the walk does find a model field where there is one", () => {
    expect(modelFields(z.object({ group: z.object({ fooModel: z.string().default("") }).prefault({}) }), "s")).toEqual(["s.group.fooModel"]);
    expect(modelFields(z.object({ rows: z.record(z.string(), z.object({ model: z.string() })) }), "s")).toEqual(["s.rows[].model"]);
  });
});

describe("taskSummary auto", () => {
  // a Task with only the fields taskSummary() reads; the rest of the record is not needed here
  const task = (over: Record<string, unknown>) => ({ id: "tk_auto", title: "t", status: "done", origin: "switchboard", scheduleId: null, stage: null, ...over }) as unknown as Task;

  test("true for a scheduled run, a self-started stage, and a release review", () => {
    expect(taskSummary(task({ scheduleId: "sch_1" })).auto).toBe(true);
    expect(taskSummary(task({ stage: { issue: 1, action: "complete", auto: true } })).auto).toBe(true);
    expect(taskSummary(task({ origin: "release-review" })).auto).toBe(true);
  });

  test("false for a button-started stage, a new Task, and a terminal import", () => {
    expect(taskSummary(task({ stage: { issue: 1, action: "complete" } })).auto).toBe(false);
    expect(taskSummary(task({ stage: null })).auto).toBe(false);
    expect(taskSummary(task({ origin: "terminal" })).auto).toBe(false);
  });
});
