import type { RunnerInfo } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { home } from "./i18n/home.ts";
import { settings } from "./i18n/settings.ts";

export interface ModelChoice {
  /** "" = leave the model to the CLI. */
  value: string;
  label: string;
}

/** The text of one option of a select that sits in a row of selects: "<label>: <text>", or the text alone when the row's name already says what it is (`bare`, or no label). */
export function optionText(label: string, text: string, bare?: boolean): string {
  return bare || !label ? text : `${label}: ${text}`;
}

/**
 * The choices of a model select: the CLI's own default first — named, so an empty model is never a surprise —
 * then the runner's list, then the current value when it is not on the list (typed by hand, or the full id the runner
 * reported for a running task). `emptyLabel` names the empty choice when it is not the CLI's own default (a Settings row says what it falls back to).
 */
export function modelOptions(runner: Pick<RunnerInfo, "models" | "cliDefaultModel"> | undefined, current: string, emptyLabel?: string): ModelChoice[] {
  const models = runner?.models ?? [];
  const out: ModelChoice[] = [{ value: "", label: emptyLabel ?? (runner?.cliDefaultModel ? t(home.cliDefaultNamed, { model: runner.cliDefaultModel }) : t(home.cliDefault)) }];
  for (const m of models) out.push({ value: m.value, label: t(home.modelChoice, { label: m.label, value: m.value }) });
  if (current && !models.some((m) => m.value === current)) out.push({ value: current, label: current });
  return out;
}

/**
 * The choices of 実装's Task ごとの実装: この会話で ("" = no subagent, the Task's own model does each Task) first, then a
 * subagent of each model on the runner's list; a saved value no longer on the list stays, marked so.
 */
export function taskModelOptions(runner: Pick<RunnerInfo, "models" | "listModels"> | undefined, current: string): ModelChoice[] {
  const models = runner?.listModels ?? runner?.models ?? [];
  const out: ModelChoice[] = [{ value: "", label: t(settings.taskModelHereOption) }];
  for (const m of models) out.push({ value: m.value, label: t(settings.taskModelChoice, { label: m.label }) });
  if (current && !models.some((m) => m.value === current)) out.push({ value: current, label: t(settings.taskModelMissing, { value: current }) });
  return out;
}
