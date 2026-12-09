import { describe, expect, test } from "bun:test";
import { choiceFor, Settings } from "@switchboard/protocol";

/**
 * A settings row as saved now (the parts of a real row that the change touches): the runner / model / effort of every job in
 * `choices`, the rest of each group beside it. It must read as it is, and a job with no row there holds what it ships with, so a
 * row saved with some choices never takes the others' defaults away. That a Task started by itself from such a row still starts on
 * the runner, model and effort it had is in settings-runners.api.test.ts (it needs the daemon).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const SAVED: Record<string, any> = {
  choices: {
    autoStart: { runner: "claude", model: "claude-opus-5-5", effort: "" },
    "kind:to-tasks": { runner: "claude", model: "claude-sonnet-5-5", effort: "" },
    "kind:check": { runner: "claude", model: "claude-haiku-5-5", effort: "" },
    judge: { runner: "claude", model: "claude-haiku-5-5", effort: "" },
    "default:codex": { runner: "codex", model: "gpt-6-luna", effort: "high" },
    completeTask: { model: "claude-sonnet-5-5", effort: "" },
  },
  autoStart: { byKind: { check: { permissionMode: "plan" } }, fallback: [], fallbackAt: 1 },
  judge: { enabled: true, recapChars: 12000, laterChars: 4000, laterEachChars: 600, pbiChars: 800, requestChars: 800, skillChars: 20_000 },
  judgeAndChoice: { judgeTimeoutMs: 60000, workspaceChoiceTimeoutMs: 60000 },
  routing: { llm: { enabled: false, timeoutMs: 5000 } },
  reviewRunner: "same",
  defaultPermissionMode: {},
  autoResume: { claude: true, codex: true },
  models: { claude: [{ value: "claude-opus-5-5", label: "Opus 5.5" }, { value: "claude-haiku-5-5", label: "Haiku 5.5" }], codex: [{ value: "gpt-6-luna", label: "GPT-6 Luna" }] },
};

describe("a settings row as saved", () => {
  const s = Settings.parse(SAVED);

  test("every saved value stays as it was", () => {
    expect(s.choices).toEqual(SAVED.choices);
    expect(s.autoStart).toMatchObject(SAVED.autoStart);
    expect(s.judge).toEqual(SAVED.judge);
    expect(s.routing.llm).toEqual(SAVED.routing.llm);
    expect({ reviewRunner: s.reviewRunner, defaultPermissionMode: s.defaultPermissionMode, autoResume: s.autoResume, models: s.models }).toEqual({ reviewRunner: SAVED.reviewRunner, defaultPermissionMode: SAVED.defaultPermissionMode, autoResume: SAVED.autoResume, models: SAVED.models });
  });

  test("a job with no row holds what it ships with, a saved row wins", () => {
    expect(choiceFor(s, "titles")).toEqual({ runner: "codex", model: "gpt-6-luna", effort: "" });
    expect(choiceFor(s, "judgeFallback")).toEqual({ runner: "claude", model: "claude-haiku-4-5", effort: "" });
    expect(choiceFor(s, "judge")).toEqual(SAVED.choices.judge);
    expect(choiceFor(s, "kind:fix")).toEqual({ model: "", effort: "" });
    expect(choiceFor(s, "review:claude")).toEqual({ runner: "claude", model: "", effort: "" });
  });

  test("a new instance's settings hold no row: every job ships with its own values", () => {
    expect(Settings.parse({}).choices).toEqual({});
  });
});
