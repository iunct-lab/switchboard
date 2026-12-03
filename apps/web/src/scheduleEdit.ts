import { RUNNERLESS_ACTIONS, type RunnerId, type Schedule, type ScheduleInput, type ScheduleSampleInfo } from "@switchboard/protocol";
import { claudeOnlyAction } from "./scheduleActions.ts";
import { t } from "./i18n.ts";
import { backlog as m } from "./i18n/backlog.ts";

/** The edit form's values for one schedule row. Strings throughout: they are input values. */
export type ScheduleDraft = { title: string; cron: string; workspaceId: string; runner: RunnerId; model: string; effort: string; budget: string; prompt: string };

export const scheduleDraft = (s: Schedule): ScheduleDraft => ({
  title: s.title,
  cron: s.cron,
  workspaceId: s.workspaceId,
  runner: s.runner,
  model: s.model,
  effort: s.effort,
  budget: s.budgetUsd == null ? "" : String(s.budgetUsd),
  prompt: s.prompt,
});

/** Whether a kind of schedule starts a runner of its own; the runnerless kinds take their runner, model, effort and budget from Settings. */
export const usesRunner = (action: string): boolean => !(RUNNERLESS_ACTIONS as readonly string[]).includes(action);

/** Only the fields that changed. A runner change always carries model and effort: the form has already reset them to the CLI default. */
export function scheduleEditPatch(cur: Schedule, d: ScheduleDraft): { patch: Partial<ScheduleInput> } | { error: string } {
  const patch: Partial<ScheduleInput> = {};
  if (d.title.trim() !== cur.title.trim()) patch.title = d.title.trim();
  if (d.cron !== cur.cron) patch.cron = d.cron;
  if (cur.action === "prompt") {
    if (d.workspaceId !== cur.workspaceId) patch.workspaceId = d.workspaceId;
    if (d.prompt.trim() !== cur.prompt.trim()) patch.prompt = d.prompt.trim();
  }
  if (!usesRunner(cur.action)) return { patch }; // no runner, model, effort or budget fields on the form
  if (d.runner !== cur.runner) {
    patch.runner = d.runner;
    patch.model = d.model;
    patch.effort = d.effort;
  } else {
    if (d.model !== cur.model) patch.model = d.model;
    if (d.effort !== cur.effort) patch.effort = d.effort;
  }
  const budget = d.budget.trim();
  if (budget === "") {
    if (cur.budgetUsd != null) patch.budgetUsd = null;
  } else {
    const n = Number(budget);
    if (!Number.isFinite(n) || n <= 0) return { error: t(m.budgetPositive, { budget: d.budget }) };
    if (n !== cur.budgetUsd) patch.budgetUsd = n;
  }
  return { patch };
}

/**
 * The create form's body: the kinds that run on the meta workspace (backlog-next, secret-scan, insights) take the
 * meta workspace and no prompt; insights runs on claude whatever runner the form held (its select is locked, but the
 * saved defaults can land late) and keeps the model and effort the form shows — those are claude's, the form resets them
 * when the kind is chosen. A prompt schedule keeps its workspace and its trimmed prompt.
 */
export function scheduleCreateInput(f: { title: string; cron: string; wsId: string; metaId: string | undefined; runner: RunnerId; model: string; effort: string; prompt: string; action: Schedule["action"]; budgetUsd?: number }): ScheduleInput {
  const metaOnly = f.action !== "prompt";
  const onClaude = claudeOnlyAction(f.action);
  // the runner stays (the API still requires one); a runnerless kind sends no model, effort or budget
  if (!usesRunner(f.action)) return { title: f.title.trim(), cron: f.cron, workspaceId: f.metaId ?? "", runner: f.runner, prompt: "", action: f.action };
  return metaOnly
    ? { title: f.title.trim(), cron: f.cron, workspaceId: f.metaId ?? "", runner: onClaude ? "claude" : f.runner, model: f.model, effort: f.effort, prompt: "", action: f.action, budgetUsd: f.budgetUsd }
    : { title: f.title.trim(), cron: f.cron, workspaceId: f.wsId, runner: f.runner, model: f.model, effort: f.effort, prompt: f.prompt.trim(), action: f.action, budgetUsd: f.budgetUsd };
}

/**
 * The create form's values for a sample: a prompt schedule with the sample's title (no prefix), cron, runner and prompt.
 * Choosing it only fills the form; the row is made by the person's "add", so scheduleCreateInput takes it as any typed form.
 */
export const sampleFields = (s: ScheduleSampleInfo): { action: "prompt"; title: string; cron: string; runner: RunnerId; prompt: string } => ({
  action: "prompt",
  title: s.title,
  cron: s.cron,
  runner: s.runner,
  prompt: s.prompt,
});
