import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Schedule } from "@switchboard/protocol";
import { FollowsSettingsNote, ScheduleRunnerFacts } from "./components/Schedules.tsx";
import { sampleFields, usesRunner, scheduleCreateInput, scheduleDraft, scheduleEditPatch } from "./scheduleEdit.ts";

const base = { id: "s1", title: "夜間", cron: "0 3 * * *", workspaceId: "w1", runner: "claude", model: "opus", effort: "high", prompt: "go", action: "prompt", budgetUsd: 2, enabled: true } as unknown as Schedule;

test("scheduleEditPatch: nothing changed is an empty patch", () => {
  expect(scheduleEditPatch(base, scheduleDraft(base))).toEqual({ patch: {} });
});

test("scheduleEditPatch: stored whitespace around title and prompt is not a change", () => {
  const padded = { ...base, title: " 夜間 ", prompt: " go " } as Schedule;
  expect(scheduleEditPatch(padded, scheduleDraft(padded))).toEqual({ patch: {} });
});

test("scheduleEditPatch: only the changed field is sent", () => {
  expect(scheduleEditPatch(base, { ...scheduleDraft(base), cron: "30 4 * * *" })).toEqual({ patch: { cron: "30 4 * * *" } });
  expect(scheduleEditPatch(base, { ...scheduleDraft(base), title: " 夜間 " })).toEqual({ patch: {} });
});

test("scheduleEditPatch: a runner change carries the reset model and effort", () => {
  expect(scheduleEditPatch(base, { ...scheduleDraft(base), runner: "codex", model: "", effort: "" })).toEqual({ patch: { runner: "codex", model: "", effort: "" } });
});

test("scheduleEditPatch: an empty budget is no budget, a typo sends nothing", () => {
  expect(scheduleEditPatch(base, { ...scheduleDraft(base), budget: "" })).toEqual({ patch: { budgetUsd: null } });
  expect("error" in scheduleEditPatch(base, { ...scheduleDraft(base), budget: "abc" })).toBe(true);
  expect("error" in scheduleEditPatch(base, { ...scheduleDraft(base), budget: "0" })).toBe(true);
});

test("scheduleEditPatch: backlog-next keeps its workspace and prompt", () => {
  const b = { ...base, action: "backlog-next", prompt: "" } as Schedule;
  expect(scheduleEditPatch(b, { ...scheduleDraft(b), workspaceId: "other", prompt: "x" })).toEqual({ patch: {} });
});

test("scheduleCreateInput: a prompt schedule keeps its workspace and trimmed prompt; the meta-only kinds take the meta workspace and no prompt; insights runs on claude whatever runner the form held and keeps the shown model and effort", () => {
  const form = { title: " 夜間 ", cron: "0 3 * * *", wsId: "w1", metaId: "meta", runner: "codex" as const, model: "gpt-6", effort: "high", prompt: " go ", budgetUsd: 2 };
  expect(scheduleCreateInput({ ...form, action: "prompt" })).toEqual({ title: "夜間", cron: "0 3 * * *", workspaceId: "w1", runner: "codex", model: "gpt-6", effort: "high", prompt: "go", action: "prompt", budgetUsd: 2 });
  expect(scheduleCreateInput({ ...form, action: "backlog-next" })).toEqual({ title: "夜間", cron: "0 3 * * *", workspaceId: "meta", runner: "codex", prompt: "", action: "backlog-next" });
  expect(scheduleCreateInput({ ...form, action: "insights", model: "claude-opus-5-5", effort: "max" })).toEqual({ title: "夜間", cron: "0 3 * * *", workspaceId: "meta", runner: "claude", model: "claude-opus-5-5", effort: "max", prompt: "", action: "insights", budgetUsd: 2 });
  // no budget typed: the field is absent, not null (the server's nullable budget means "no limit" only when sent so)
  expect(scheduleCreateInput({ ...form, action: "prompt", budgetUsd: undefined })).toMatchObject({ budgetUsd: undefined });
});

test("sampleFields: a sample fills a prompt schedule with its title, cron, runner and prompt; the typed-over form is what scheduleCreateInput makes", () => {
  const sample = { id: "weekly-eval", title: "週次の評価レポート", cron: "0 9 * * 1", runner: "codex" as const, prompt: "  評価を読む  " };
  const f = sampleFields(sample);
  expect(f).toEqual({ action: "prompt", title: "週次の評価レポート", cron: "0 9 * * 1", runner: "codex", prompt: "  評価を読む  " });
  const form = { ...f, wsId: "w1", metaId: "meta", model: "", effort: "" };
  expect(scheduleCreateInput(form)).toMatchObject({ action: "prompt", title: "週次の評価レポート", cron: "0 9 * * 1", workspaceId: "w1", runner: "codex", prompt: "評価を読む" });
  // rewritten before adding: the row takes the form's values, not the sample's
  expect(scheduleCreateInput({ ...form, title: "自分の題", cron: "5 4 * * *", wsId: "w2", prompt: "別の指示" })).toMatchObject({ title: "自分の題", cron: "5 4 * * *", workspaceId: "w2", prompt: "別の指示" });
});

test("runnerless: the kinds that start no runner send no model, effort or budget; a prompt schedule does", () => {
  expect(["backlog-next", "secret-scan", "approval-window"].map(usesRunner)).toEqual([false, false, false]);
  expect(["prompt", "insights"].map(usesRunner)).toEqual([true, true]);
  for (const action of ["backlog-next", "secret-scan", "approval-window"] as const) {
    const b = { ...base, action, prompt: "", model: "m-old", effort: "low", budgetUsd: 3 } as Schedule;
    // the form held values the row had (or a stale draft): none of them goes out
    expect(scheduleEditPatch(b, { ...scheduleDraft(b), title: "新題", model: "x", effort: "high", budget: "", runner: "codex" })).toEqual({ patch: { title: "新題" } });
    expect(scheduleCreateInput({ title: "t", cron: "0 3 * * *", wsId: "w1", metaId: "meta", runner: "claude", model: "x", effort: "high", prompt: "", action, budgetUsd: 2 })).toEqual({ title: "t", cron: "0 3 * * *", workspaceId: "meta", runner: "claude", prompt: "", action });
  }
  const p = { ...base, action: "prompt" } as Schedule;
  expect(scheduleEditPatch(p, { ...scheduleDraft(p), model: "x", effort: "low" })).toMatchObject({ patch: { model: "x", effort: "low" } });
});

test("runnerless: the row shows no model or effort, and the note names Settings with a way there", () => {
  const facts = (action: Schedule["action"]) => renderToStaticMarkup(createElement(ScheduleRunnerFacts, { s: { ...base, action, model: "m-row", effort: "" } as Schedule, runners: [] }));
  expect(facts("backlog-next")).toBe("");
  expect(facts("secret-scan")).toBe("");
  expect(facts("prompt")).toContain("m-row");
  const note = renderToStaticMarkup(createElement(FollowsSettingsNote, { onOpenSettings: () => undefined }));
  expect(note).toContain("自動で始まる Task の既定");
  expect(note).toMatch(/<button[^>]*>設定 を開く<\/button>/);
});
