import { describe, expect, test } from "bun:test";
import { modelOptions, optionText, taskModelOptions } from "./modelOptions.ts";

const claude = { models: [{ value: "claude-fable-5-1", label: "Fable 5.1" }, { value: "claude-haiku-4-5", label: "Haiku 4.5" }], cliDefaultModel: "haiku" };

describe("modelOptions", () => {
  test("the first choice is the CLI's default and says what it resolves to; the runner's models follow", () => {
    expect(modelOptions(claude, "")).toEqual([
      { value: "", label: "CLI 既定（haiku）" },
      { value: "claude-fable-5-1", label: "Fable 5.1（claude-fable-5-1）" },
      { value: "claude-haiku-4-5", label: "Haiku 4.5（claude-haiku-4-5）" },
    ]);
  });

  test("a CLI default that is not known is not guessed", () => {
    expect(modelOptions({ models: claude.models }, "")[0]).toEqual({ value: "", label: "CLI 既定" });
    expect(modelOptions(undefined, "")).toEqual([{ value: "", label: "CLI 既定" }]);
  });

  test("a current value that is not on the list (typed, or the full id a runner reported) stays selectable; one on the list is not doubled", () => {
    expect(modelOptions(claude, "claude-haiku-4-5-20251001").at(-1)).toEqual({ value: "claude-haiku-4-5-20251001", label: "claude-haiku-4-5-20251001" });
    expect(modelOptions(claude, "claude-haiku-4-5")).toHaveLength(3);
  });

  test("emptyLabel names the empty choice instead of the CLI default; the runner's models are unchanged", () => {
    expect(modelOptions(claude, "", "ランナーの既定（opus）")).toEqual([{ value: "", label: "ランナーの既定（opus）" }, ...modelOptions(claude, "").slice(1)]);
  });
});

describe("optionText", () => {
  test("the label in front of each option, unless the row already names it (bare) or there is no label", () => {
    expect(optionText("モデル", "Fable")).toBe("モデル: Fable");
    expect(optionText("モデル", "Fable", true)).toBe("Fable");
    expect(optionText("", "claude")).toBe("claude");
  });
});

describe("taskModelOptions", () => {
  test("complete task model: the empty choice (この会話で) first, then the runner's models; a saved value off the list stays, marked so; one on the list is not doubled", () => {
    expect(taskModelOptions(claude, "")).toEqual([
      { value: "", label: "Task ごとの実装: この会話で（サブエージェントなし）" },
      { value: "claude-fable-5-1", label: "Task ごとの実装: Fable 5.1 のサブエージェント" },
      { value: "claude-haiku-4-5", label: "Task ごとの実装: Haiku 4.5 のサブエージェント" },
    ]);
    expect(taskModelOptions(claude, "claude-sonnet-5-5").at(-1)).toEqual({ value: "claude-sonnet-5-5", label: "Task ごとの実装: claude-sonnet-5-5 のサブエージェント（一覧に無い）" });
    expect(taskModelOptions(claude, "claude-haiku-4-5")).toHaveLength(3);
    expect(taskModelOptions(undefined, "")).toEqual([{ value: "", label: "Task ごとの実装: この会話で（サブエージェントなし）" }]);
  });
  test("taskModelOptions offers the original ids on Bedrock", () => {
    const bedrock = { models: [{ value: "global.anthropic.claude-fable-5-1-v1:0", label: "Fable 5.1" }], listModels: [{ value: "claude-fable-5-1", label: "Fable 5.1" }] };
    expect(taskModelOptions(bedrock, "").map((o) => o.value)).toEqual(["", "claude-fable-5-1"]);
  });
});
