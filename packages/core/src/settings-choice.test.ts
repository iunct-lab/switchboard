import { describe, expect, test } from "bun:test";
import { Settings } from "@switchboard/protocol";
import { choiceOf } from "./server/routing.ts";

const sc = (patch: object, listed: string[] = ["low", "high"]) => ({
  settings: () => Settings.parse(patch),
  tasks: { checkEffort: (_r: string, e: string) => (listed.includes(e) ? undefined : "not listed") },
}) as never;

describe("choiceOf", () => {
  test("the job's own value, then the runner's default, then empty (the CLI's own)", () => {
    const base = { choices: { judge: { runner: "codex", model: "m1", effort: "high" }, "default:codex": { runner: "codex", model: "d-model", effort: "low" } } };
    expect(choiceOf(sc(base), "judge")).toEqual({ runner: "codex", model: "m1", effort: "high" });
    expect(choiceOf(sc({ choices: { ...base.choices, judge: { runner: "codex", model: "", effort: "" } } }), "judge")).toEqual({ runner: "codex", model: "d-model", effort: "low" });
    expect(choiceOf(sc({ choices: { judge: { runner: "codex", model: "", effort: "" } } }), "judge")).toEqual({ runner: "codex", model: "", effort: "" });
  });

  test("an effort the runner does not list is dropped, also a default one", () => {
    expect(choiceOf(sc({ choices: { judge: { runner: "codex", model: "", effort: "max" } } }), "judge").effort).toBe("");
    expect(choiceOf(sc({ choices: { judge: { runner: "codex", model: "", effort: "" }, "default:codex": { runner: "codex", model: "", effort: "max" } } }), "judge").effort).toBe("");
  });

  test("a runner's own rows (review:<runner>) fall to its default; a kind without a runner follows autoStart", () => {
    expect(choiceOf(sc({ choices: { "review:codex": { runner: "codex", model: "r1", effort: "" }, "default:codex": { runner: "codex", model: "d", effort: "high" } } }), "review:codex")).toEqual({ runner: "codex", model: "r1", effort: "high" });
    const s = sc({ choices: { autoStart: { runner: "codex", model: "auto-m", effort: "" }, "default:codex": { runner: "codex", model: "d", effort: "" } } });
    expect(choiceOf(s, "kind:fix")).toMatchObject({ runner: "codex", model: "d" });
  });

  test("a runner named for one use takes the row's model only when the row is that runner's", () => {
    const s = sc({ choices: { judge: { runner: "codex", model: "m1", effort: "" }, "default:claude": { runner: "claude", model: "c-d", effort: "" } } });
    expect(choiceOf(s, "judge", "claude")).toEqual({ runner: "claude", model: "c-d", effort: "" });
    expect(choiceOf(s, "judge", "codex").model).toBe("m1");
  });
});
