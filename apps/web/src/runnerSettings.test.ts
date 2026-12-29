import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CliModelCandidates } from "./components/Settings.tsx";
import { choiceFor, choicePatch, Settings, type RunnerInfo } from "@switchboard/protocol";
import { resetCard } from "./settingsDefaults.ts";
import { AUTO_START_KINDS, choiceIdOf, initialChoice, jobRows, runnerDefaultLabel, candidatesOf, effectiveDefaultEffort, homeEmptyLabel, kindChoice, kindPick, modelsRowView, resetPatch, runnerRows, showsCliCandidates } from "./runnerSettings.ts";

const opt = (value: string) => ({ value, label: value });
const info = (p: Partial<RunnerInfo> & { id: string }): RunnerInfo => ({ available: true, permissionModes: [], models: [], efforts: [], ...p }) as RunnerInfo;
const claude = info({ id: "claude", models: [opt("opus")], efforts: [opt("high")], permissionModes: [{ value: "default", label: "d" }], subagents: true });
const codex = info({ id: "codex", models: [opt("gpt-6")], efforts: [opt("low"), opt("high")], permissionModes: [{ value: "on-request", label: "r" }], defaultModel: "gpt-6-luna", defaultEffort: "low" });
const adk = info({ id: "custom:x" });

describe("runnerRows", () => {
  test("claude and codex show the same rows in the same order", () => {
    expect(runnerRows(claude).map((r) => r.key)).toEqual(runnerRows(codex).map((r) => r.key));
  });
  test("a runner without subagents keeps the two subagent rows, not editable", () => {
    expect(runnerRows(codex).filter((r) => r.key.startsWith("subagent")).map((r) => r.editable)).toEqual([false, false]);
    expect(runnerRows(claude).filter((r) => r.key.startsWith("subagent")).map((r) => r.editable)).toEqual([true, true]);
  });
  test("runnerRows gives the same rows to custom:sample and custom:other with the same reported capabilities", () => {
    const caps = { models: [opt("m")], permissionModes: [{ value: "p", label: "p" }] };
    expect(runnerRows(info({ id: "custom:sample", ...caps }))).toEqual(runnerRows(info({ id: "custom:other", ...caps })));
    expect(runnerRows(info({ id: "custom:sample" }))).toEqual(runnerRows(info({ id: "custom:other" })));
    expect(runnerRows(info({ id: "custom:sample" })).find((r) => r.key === "autoResume")?.editable).toBe(false);
    expect(runnerRows(info({ id: "claude" })).find((r) => r.key === "autoResume")?.editable).toBe(true);
  });
  test("an ADK runner still has all 7 rows, none editable", () => {
    const rows = runnerRows(adk);
    expect(rows).toHaveLength(7);
    expect(rows.every((r) => !r.editable)).toBe(true);
  });
  test("the model list is editable for a bedrock login too", () => {
    expect(runnerRows({ ...claude, loginKind: "bedrock" }).find((r) => r.key === "models")?.editable).toBe(true);
    expect(runnerRows(claude).find((r) => r.key === "models")?.editable).toBe(true);
  });
  test("a bedrock login edits its list and keeps the CLI candidates; a runner without a list has none", () => {
    expect(showsCliCandidates({ ...claude, loginKind: "bedrock" })).toBe(true);
    expect(showsCliCandidates(codex)).toBe(true);
    expect(showsCliCandidates(adk)).toBe(false);
    expect(showsCliCandidates(info({ id: "custom:y", models: [opt("m")] }))).toBe(false);
  });
  test("a Bedrock list with no Bedrock id stays editable", () => {
    const bedrock = info({ id: "codex", models: [], listModels: [opt("gpt-6-sol")], loginKind: "bedrock" });
    expect(modelsRowView(bedrock)).toEqual({ folded: true, list: true, candidates: true });
  });
  test("the モデルの選択肢 row is shown for every runner: list, candidates only, or the plain 変えられない row", () => {
    expect(modelsRowView(claude)).toEqual({ folded: true, list: true, candidates: true });
    expect(modelsRowView({ ...claude, loginKind: "bedrock" })).toEqual({ folded: true, list: true, candidates: true });
    expect(modelsRowView(adk)).toEqual({ folded: false, list: false, candidates: false });
    expect(modelsRowView(info({ id: "custom:sample" }))).toEqual({ folded: false, list: false, candidates: false });
  });
});

describe("jobRows", () => {
  const rows = jobRows(Settings.parse({ choices: { "kind:fix": { runner: "codex", model: "m", effort: "e" } }, autoStart: { byKind: { complete: {} } } }), ["claude", "codex"]);
  test("every row has a runner, a model and an effort", () => {
    for (const r of rows) {
      expect(typeof r.runner).toBe("string");
      expect(typeof r.model).toBe("string");
      expect(typeof r.effort).toBe("string");
    }
  });
  test("the status summary row shows the saved runner, model and effort", () => {
    const r = jobRows(Settings.parse({ choices: { overview: { runner: "codex", model: "m", effort: "low" } } }), []).find((x) => x.id === "overview");
    expect(r).toMatchObject({ runner: "codex", model: "m", effort: "low" });
  });
  test("order: manual, common, only the kinds with their own choice, then the rest", () => {
    expect(rows.map((r) => r.id)).toEqual(["manual", "autoStart", "kind:fix", "kind:complete", "review", "recheck", "review:claude", "review:codex", "judge", "judgeFallback", "routing", "titles", "overview", "conductor"]);
    expect(rows.find((r) => r.id === "kind:fix")).toMatchObject({ runner: "codex", model: "m", effort: "e" });
    expect(rows.find((r) => r.id === "kind:complete")?.runner).toBe("same");
    const kinds = AUTO_START_KINDS.map(([k]) => k);
    expect(kinds.indexOf("fix")).toBeLessThan(kinds.indexOf("complete"));
  });
  test("review is a runner choice only", () => {
    expect(rows.find((r) => r.id === "review")).toMatchObject({ runner: "other", model: "", effort: "", runnerOnly: true });
  });
  test("jobRows: recheck and review model rows", () => {
    // the defaults: the recheck is unset (it follows the review setting), and each review runner's model / effort is the runner's default
    expect(rows.find((r) => r.id === "recheck")).toMatchObject({ runner: "", model: "", effort: "", runnerOnly: true });
    expect(rows.find((r) => r.id === "review:claude")).toMatchObject({ runner: "claude", model: "", effort: "" });
    expect(rows.find((r) => r.id === "review:codex")).toMatchObject({ runner: "codex", model: "", effort: "" });
    // the saved values come out as they are, each on its own runner's row
    const saved = jobRows(Settings.parse({ recheckRunner: "same", choices: { "review:codex": { runner: "codex", model: "gpt-6", effort: "low" }, "review:claude": { runner: "claude", model: "", effort: "high" } } }), ["claude", "codex"]);
    expect(saved.find((r) => r.id === "recheck")?.runner).toBe("same");
    expect(saved.find((r) => r.id === "review:claude")).toMatchObject({ runner: "claude", model: "", effort: "high" });
    expect(saved.find((r) => r.id === "review:codex")).toMatchObject({ runner: "codex", model: "gpt-6", effort: "low" });
    // only the runners passed in get a row
    expect(jobRows(Settings.parse({ choices: { "review:codex": { runner: "codex", model: "gpt-6", effort: "" } } }), ["claude"]).filter((r) => r.id.startsWith("review:")).map((r) => r.id)).toEqual(["review:claude"]);
  });
  test("the titles row reads the saved titles setting", () => {
    expect(rows.find((r) => r.id === "titles")).toMatchObject({ runner: "codex", model: "gpt-6-luna" });
  });
});

describe("initialChoice", () => {
  const nd = choiceFor(Settings.parse({ choices: { manual: { runner: "claude", model: "opus", effort: "high" } } }), "manual");
  test("the runner's own default when hand-started Tasks are on another runner", () => {
    expect(initialChoice("codex", codex, nd)).toEqual({ model: "gpt-6-luna", effort: "low" });
  });
  test("the saved hand-start choice wins on its runner", () => {
    expect(initialChoice("claude", claude, nd)).toEqual({ model: "opus", effort: "high" });
  });
  test("the suggestion's model wins when it is for this runner", () => {
    expect(initialChoice("codex", codex, nd, { runner: "codex", model: "gpt-6-x" })).toEqual({ model: "gpt-6-x", effort: "low" });
    expect(initialChoice("codex", codex, nd, { runner: "claude", model: "opus" }).model).toBe("gpt-6-luna");
  });
  test("nothing saved: empty (the CLI's own default)", () => {
    expect(initialChoice("claude", undefined, choiceFor(Settings.parse({}), "manual"))).toEqual({ model: "", effort: "" });
  });
});

describe("a saved default effort the runner no longer lists (the daemon drops it and runs on the CLI's own)", () => {
  const stale = { ...codex, efforts: [opt("high")] }; // defaultEffort "low" is not listed
  test("effectiveDefaultEffort reads it as unset; a listed one stays", () => {
    expect(effectiveDefaultEffort(stale)).toBeUndefined();
    expect(effectiveDefaultEffort(codex)).toBe("low");
    expect(effectiveDefaultEffort({ ...codex, efforts: [] })).toBeUndefined();
    expect(effectiveDefaultEffort(undefined)).toBeUndefined();
  });
  test("the job rows' empty choice, Home's name and Home's first effort all say the CLI default, not the stale value", () => {
    expect(runnerDefaultLabel("effort", stale)).toBe("ランナーの既定（CLI 既定）");
    expect(homeEmptyLabel("effort", stale)).toBeUndefined();
    expect(initialChoice("codex", stale, choiceFor(Settings.parse({}), "manual")).effort).toBe("");
  });
});

describe("runnerDefaultLabel", () => {
  test("names what the empty choice comes to: the saved default (by its label), else the CLI's model, else the CLI's default", () => {
    expect(runnerDefaultLabel("model", { ...codex, models: [{ value: "gpt-6-luna", label: "Luna" }] })).toBe("ランナーの既定（Luna）");
    expect(runnerDefaultLabel("effort", codex)).toBe("ランナーの既定（low）");
    expect(runnerDefaultLabel("model", { ...claude, cliDefaultModel: "opus-x" })).toBe("ランナーの既定（opus-x）");
    expect(runnerDefaultLabel("effort", claude)).toBe("ランナーの既定（CLI 既定）");
    expect(runnerDefaultLabel("model", undefined)).toBe("ランナーの既定（CLI 既定）");
  });
});

describe("choicePatch of a job row", () => {
  const patchOf = (id: Parameters<typeof choiceIdOf>[0], p: { runner?: "codex"; model?: string; effort?: string }) => choicePatch(choiceIdOf(id)!, p);
  test("each job row saves as its own id in choices, with only the fields that changed", () => {
    const c = { runner: "codex", model: "m", effort: "high" } as const;
    for (const id of ["manual", "autoStart", "judge", "judgeFallback", "routing", "titles", "overview", "kind:fix"] as const) expect(patchOf(id, c)).toEqual({ choices: { [id]: c } });
    expect(patchOf("judge", { model: "" })).toEqual({ choices: { judge: { model: "" } } });
    expect(patchOf("review:codex", { model: "m" })).toEqual({ choices: { "review:codex": { model: "m" } } });
    expect(patchOf("review:codex", { effort: "" })).toEqual({ choices: { "review:codex": { effort: "" } } });
  });
  test("every job row but the review's and the recheck's (runner only) has a place to save in", () => {
    const ids = jobRows(Settings.parse({}), ["claude"]).map((r) => r.id).filter((id) => id !== "review" && id !== "recheck");
    for (const id of ids) expect(patchOf(id, { model: "x" })).toEqual({ choices: { [id]: { model: "x" } } });
  });
});

describe("resetPatch", () => {
  test("a runner block puts back that runner's default and subagent rows, permission mode and auto resume, and nothing else", () => {
    const p = resetPatch({ runner: "codex" });
    expect(Object.keys(p).sort()).toEqual(["autoResume", "choices", "defaultPermissionMode"]);
    expect(p.choices).toEqual({ "default:codex": null, "subagent:codex": null });
    expect(p.autoResume).toEqual({ codex: null });
    expect(p.defaultPermissionMode).toEqual({ codex: null });
  });
});

describe("candidatesOf", () => {
  test("a runner's block lists only its own runner's candidates (and errors)", () => {
    const found = [{ runner: "claude", candidates: [opt("opus")] }, { runner: "codex", candidates: [opt("gpt-6")] }, { runner: "codex", error: "x" }];
    expect(candidatesOf(found, [claude])).toEqual([{ runner: "claude", candidates: [opt("opus")] }]);
    expect(candidatesOf(found, [codex]).map((r) => r.runner)).toEqual(["codex", "codex"]);
    expect(candidatesOf(found, [claude, codex])).toEqual(found);
  });
});

describe("homeEmptyLabel", () => {
  test("Home names the empty choice after the runner's saved default; with none saved, the select keeps its CLI 既定", () => {
    expect(homeEmptyLabel("model", { ...codex, models: [{ value: "gpt-6-luna", label: "Luna" }] })).toBe("ランナーの既定（Luna）");
    expect(homeEmptyLabel("effort", codex)).toBe("ランナーの既定（low）");
    expect(homeEmptyLabel("model", claude)).toBeUndefined();
    expect(homeEmptyLabel("effort", claude)).toBeUndefined();
    expect(homeEmptyLabel("model", undefined)).toBeUndefined();
  });
});

describe("kindChoice", () => {
  const auto = { runner: "claude", model: "opus", effort: "high" } as const;
  test("a kind with its own runner shows its own model and effort (empty = that runner's default)", () => {
    expect(kindChoice({ runner: "codex", model: "", effort: "" }, auto)).toEqual({ runner: "codex", model: "", effort: "" });
  });
  test("a kind that changed only its approval mode starts on the common row's choice, so it shows it (runner undefined = 共通)", () => {
    expect(kindChoice({ model: "", effort: "", permissionMode: "plan" }, auto)).toEqual({ runner: undefined, model: "opus", effort: "high" });
  });
  test("no choice of its own: the common row", () => {
    expect(kindChoice(undefined, auto)).toEqual({ runner: "claude", model: "opus", effort: "high" });
  });
  test("jobRows reads a kind the same way", () => {
    const s = Settings.parse({ choices: { autoStart: { runner: "claude", model: "opus", effort: "high" } }, autoStart: { byKind: { complete: { permissionMode: "plan" } } } });
    expect(jobRows(s, []).find((r) => r.id === "kind:complete")).toMatchObject({ runner: "same", model: "opus", effort: "high" });
  });
});

describe("kindPick", () => {
  const shown = { model: "opus", effort: "high" };
  const efforts = { efforts: [opt("high")] };
  test("a kind without its own runner sends the other shown value along, so a model change does not drop the shown effort", () => {
    expect(kindPick({ model: "", effort: "", permissionMode: "plan" }, shown, { model: "fable" }, efforts)).toEqual({ model: "fable", effort: "high" });
    expect(kindPick({ model: "", effort: "", permissionMode: "plan" }, shown, { effort: "" }, efforts)).toEqual({ model: "opus", effort: "" });
  });
  test("a shown effort the runner no longer lists is sent as empty (the daemon would refuse it)", () => {
    expect(kindPick({ model: "", effort: "" }, shown, { model: "fable" }, { efforts: [opt("low")] })).toEqual({ model: "fable", effort: "" });
  });
  test("a kind with its own runner, or none of its own yet, sends just the change (the daemon keeps or copies the rest)", () => {
    expect(kindPick({ runner: "codex", model: "", effort: "high" }, shown, { model: "gpt-6" }, efforts)).toEqual({ model: "gpt-6" });
    expect(kindPick(undefined, shown, { effort: "high" }, efforts)).toEqual({ effort: "high" });
  });
});

describe("CliModelCandidates", () => {
  const hiddenList = (runner: RunnerInfo) =>
    renderToStaticMarkup(createElement(CliModelCandidates, { runners: [runner], hidden: () => ["gpt-hidden-by-user"], disabled: false, save: async () => true, onError: () => {} }));
  test("on Bedrock a list with no Bedrock id still lists the hidden models to undo", () => {
    expect(hiddenList(info({ id: "codex", models: [opt("gpt-6-sol")] }))).toContain("gpt-hidden-by-user");
    expect(hiddenList(info({ id: "codex", models: [], listModels: [opt("gpt-6-sol")], loginKind: "bedrock" }))).toContain("gpt-hidden-by-user");
  });
});

test("判定と選択の表の既定に戻すは、カードの行の choices を全部消し、ランナーごとの既定の行は残す", () => {
  const defaults = Settings.parse({});
  const row = { runner: "codex", model: "m", effort: "" } as const;
  const saved = Settings.parse({ choices: { manual: row, "kind:fix": row, "review:codex": row, "review:claude": row, judge: row, "default:codex": row, "subagent:claude": row, completeTask: { model: "m", effort: "" } } });
  const rows = jobRows(defaults, ["claude", "codex"]).map((r) => r.id).filter((id) => !id.startsWith("kind:") && id !== "review" && id !== "recheck");
  const choices = (resetCard("jobsCard", defaults, saved) as { choices: Record<string, null> }).choices;
  // every row of the card (the saved ones of a family, and each single job) goes back by null; a runner's own default and subagent rows do not
  expect(Object.keys(choices).sort()).toEqual([...new Set([...rows.filter((id) => !id.startsWith("review:")), "kind:fix", "review:codex", "review:claude", "completeTask"])].sort());
  expect(Object.values(choices).every((v) => v === null)).toBe(true);
});
