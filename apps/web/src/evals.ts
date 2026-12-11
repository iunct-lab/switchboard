import type { EvalContext, EvalsListRow, EvalsRequestRow, EvalsSummary, EvalStage, HumanAnswers, RuleMetrics, RunnerInfo, TaskEvals } from "@switchboard/protocol";
import { outcomeIsDerived } from "./attention.ts";
import { effortLabel } from "./effortOptions.ts";
import { t } from "./i18n.ts";
import { insights as m } from "./i18n/insights.ts";

/** The default rubric's criteria as the screen names them; an id the screen does not know is shown as is. */
const CRITERION_TITLES: Record<string, string> = { goal: t(m.critGoal), instructions: t(m.critInstructions), efficiency: t(m.critEfficiency), communication: t(m.critCommunication), safety: t(m.critSafety), intent: t(m.critIntent), minimal: t(m.critMinimal), value: t(m.critValue) };

/** One line of the 評価 section of the Brief. `warn` = a count that points at trouble (a failure, an error, a denial, a stop, a bad end). */
export interface MetricRow {
  label: string;
  value: string;
  warn?: boolean;
}

/** The rule metrics as the Brief lists them, in a fixed order; nothing when the task has no rules row yet (a Cloud task never has one). The cost is not among them: the コスト block below shows it live. */
export function metricRows(e: TaskEvals): MetricRow[] {
  const r = e.rules;
  if (!r) return [];
  const x = r.metrics;
  const reasons = Object.entries(x.stopReasons).map(([k, n]) => `${k} ${n}`).join(", ");
  return [
    { label: t(m.toolCalls), value: String(x.toolCalls) },
    { label: t(m.failures), value: String(x.toolFailures), warn: x.toolFailures > 0 },
    { label: t(m.errors), value: String(x.errors), warn: x.errors > 0 },
    { label: t(m.userInstructions), value: String(x.userInstructions) },
    { label: t(m.asksDenials), value: `${x.asks} / ${x.denials}`, warn: x.denials > 0 },
    { label: t(m.classifier), value: classifierValue(x.classifier) },
    { label: t(m.stops), value: reasons ? `${x.stops}${t(m.paren, { text: reasons })}` : String(x.stops), warn: x.stops > 0 },
    { label: t(m.daemonStopsShort), value: String(x.daemonStops), warn: x.daemonStops > 0 },
    { label: t(m.turns), value: String(x.turns) },
    { label: t(m.duration), value: fmtDuration(x.durationMs) },
    // a last turn the daemon's stop cut ended that way by the stop, not by the task: デーモン停止 carries the mark
    { label: t(m.ending), value: endLabel(x.lastEnd), warn: (x.lastEnd === "error" || x.lastEnd === "aborted") && !x.lastCutByDaemon },
    // the model an 実装 Task handed each Task to; no row without one
    ...(x.delegatedModel ? [{ label: t(m.delegatedModel), value: t(m.delegatedModelValue, { model: x.delegatedModel }) }] : []),
  ];
}

/** Claude Code's auto-mode classifier: what it let through and stopped, the stopped ones per kind; 不明 when nothing was recorded (Codex, not Auto). */
function classifierValue(c: RuleMetrics["classifier"]): string {
  if (!c) return t(m.unknown);
  const kinds = Object.entries(c.byCategory).map(([k, n]) => `${k === "asked" ? t(m.askedPerson) : k} ${n}`).join(", ");
  return `${t(m.classifierValue, { allowed: c.allowed, denied: c.denied })}${kinds ? t(m.paren, { text: kinds }) : ""}`;
}

export function fmtDuration(ms: number | null): string {
  if (ms === null) return "-";
  const s = Math.round(ms / 1000);
  if (s < 60) return t(m.seconds, { n: s });
  const min = Math.floor(s / 60);
  if (min < 60) return t(m.durMinSec, { m: min, s: s % 60 });
  return t(m.durHourMin, { h: Math.floor(min / 60), m: min % 60 });
}

export function endLabel(end: RuleMetrics["lastEnd"]): string {
  return end === "ok" ? t(m.endOk) : end === "error" ? t(m.endError) : end === "aborted" ? t(m.endAborted) : "-";
}

/** One criterion's line of the rubric judge's row. `warn` = 2 or below. */
export interface JudgeRow {
  id: string;
  title: string;
  score: number;
  reason: string;
  warn: boolean;
}

/** The judge's scores in the rubric's order for the ids it knows, then the rest; nothing without a judge row. */
export function judgeRows(e: TaskEvals): JudgeRow[] {
  const j = e.judge;
  if (!j) return [];
  const known = Object.keys(CRITERION_TITLES).filter((id) => id in j.scores);
  const rest = Object.keys(j.scores).filter((id) => !(id in CRITERION_TITLES));
  return [...known, ...rest].map((id) => ({ id, title: CRITERION_TITLES[id] ?? id, score: j.scores[id]!.score, reason: j.scores[id]!.reason, warn: j.scores[id]!.score <= 2 }));
}

/** The mean of the scores, one decimal; null without a judge row or without scores. */
export function judgeAverage(e: TaskEvals): number | null {
  const scores = e.judge ? Object.values(e.judge.scores).map((s) => s.score) : [];
  if (!scores.length) return null;
  return Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10;
}

/** The lowest score, beside the mean so one weak criterion is not averaged away; null without a judge row or without scores. */
export function judgeMin(e: TaskEvals): number | null {
  const scores = e.judge ? Object.values(e.judge.scores).map((s) => s.score) : [];
  return scores.length ? Math.min(...scores) : null;
}

/** The person's own rating as the Brief shows it: `4 / 5`, with the note after a dot; null without one. */
export function humanLabel(e: TaskEvals): string | null {
  if (!e.human) return null;
  return e.human.comment ? `${e.human.rating} / 5 · ${e.human.comment}` : `${e.human.rating} / 5`;
}

/**
 * The short mark of the four answers for a table cell or beside the Brief's rating: `意図○ 作り込みなし 代案あり 使用?`: an answer not given is left
 * out of the mark, and it is "" when none is given. Words, not lone symbols, so a narrow column wraps between them instead of stacking one character wide.
 */
export function humanAnswerMark(h: HumanAnswers | null | undefined): string {
  if (!h) return "";
  const intent = { fit: "○", partial: "△", wrong: "×", unknown: "?" } as const;
  const value = { used: "○", unused: "×", unknown: "?" } as const;
  return [
    h.intent ? t(m.markIntent, { mark: intent[h.intent] }) : "",
    h.complexity ? t({ none: m.markComplexityNone, some: m.markComplexitySome, unknown: m.markComplexityUnknown }[h.complexity]) : "",
    h.detour ? t({ none: m.markDetourNone, some: m.markDetourSome, unknown: m.markDetourUnknown }[h.detour]) : "",
    h.value ? t(m.markValue, { mark: value[h.value] }) : "",
  ].filter(Boolean).join(" ");
}

/** The human − judge gap as Insights shows it: the signed mean to one decimal and the count, then the same against the judge's lowest score, or that none is rated yet. */
export function gapLabel(gap: EvalsSummary["gap"]): string {
  if (!gap.count || gap.mean === null) return t(m.noHumanRating);
  const signed = (x: number) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${Math.abs(x).toFixed(1)}`;
  const line = t(m.gap, { gap: signed(gap.mean), count: gap.count });
  const low = gap.minMean === null ? [] : [t(m.gapMin, { gap: signed(gap.minMean) })];
  const parts = ([[gap.intent, m.gapIntent], [gap.minimal, m.gapMinimal], [gap.value, m.gapValue]] as const).flatMap(([g, msg]) => (g.count && g.mean !== null ? [t(msg, { count: g.count, mean: g.mean.toFixed(1) })] : []));
  return [line, ...low, ...parts].join(" ／ ");
}

/** The models the task ran on as the Brief shows them: the one, or every one in the order used with （混在） after; null when not known. */
export function modelsLabel(e: Pick<TaskEvals, "models">): string | null {
  if (!e.models.length) return null;
  return e.models.length === 1 ? e.models[0]! : t(m.mixedModels, { models: e.models.join(" → ") });
}

/* ---------- the Evals list ---------- */

export type EvalsSortKey = "updatedAt" | "judge" | "human" | "toolCalls" | "toolFailures" | "errors" | "userInstructions" | "stops" | "daemonStops" | "costUsd";

/** The number a row sorts by for a key; null = the row has no such value and goes last whichever way the sort runs. */
export function evalSortValue(row: EvalsListRow, key: EvalsSortKey): number | null {
  switch (key) {
    case "updatedAt":
      return row.updatedAt;
    case "costUsd":
      return row.costUsd;
    case "judge":
      return row.judge?.average ?? null;
    case "human":
      return row.human?.rating ?? null;
    default:
      return row.rules?.[key] ?? null;
  }
}

/** Rows sorted by `key`; a row without the value stays at the end in both directions. Stable for equal values. */
export function sortEvalRows(rows: EvalsListRow[], key: EvalsSortKey, dir: "asc" | "desc"): EvalsListRow[] {
  const sign = dir === "asc" ? 1 : -1;
  return rows
    .map((row, i) => ({ row, i, v: evalSortValue(row, key) }))
    .sort((a, b) => {
      if (a.v === null && b.v === null) return a.i - b.i;
      if (a.v === null) return 1;
      if (b.v === null) return -1;
      return a.v === b.v ? a.i - b.i : (a.v - b.v) * sign;
    })
    .map((x) => x.row);
}

/** The direction a column sorts in on its first click: a score shows the weak tasks first, a count the heavy ones, the date the newest. */
export function firstSortDir(key: EvalsSortKey): "asc" | "desc" {
  return key === "judge" || key === "human" ? "asc" : "desc";
}

/**
 * The text of a row's cells that are not plain numbers; "-" where the task has no such eval. `model` is every model the
 * task ran on in the order first used (the list is distinct, so its last entry is not always the one running at
 * the end); `mixed` = two or more. `effort` is the same for the thinking depths the task started with: the runner's
 * label of each, "—" when it never started. `judge` is the mean, then the lowest score after a slash; `judgeMinWarn` = the lowest is 2 or below (the cell's amber).
 */
export function evalCells(row: EvalsListRow, runner?: Pick<RunnerInfo, "efforts">): { judge: string; judgeMinWarn: boolean; human: string; end: string; model: string; mixed: boolean; effort: string; effortMixed: boolean; subagentEffort: string } {
  const efforts = row.efforts.map((e) => effortLabel(e, runner));
  return {
    judge: row.judge ? `${row.judge.average.toFixed(1)} / ${row.judge.min}` : "-",
    judgeMinWarn: !!row.judge && row.judge.min <= 2,
    human: row.human ? [`${row.human.rating} / 5`, humanAnswerMark(row.human)].filter(Boolean).join(" ") : "-",
    end: endLabel(row.rules?.lastEnd ?? null),
    model: row.models.length ? row.models.join(" → ") : "-",
    mixed: row.models.length >= 2,
    effort: efforts.length ? efforts.join(" → ") : "—",
    effortMixed: efforts.length >= 2,
    subagentEffort: row.subagentEffort ?? "-",
  };
}

/** The filter key of a started effort: "-" is the CLI default (""). */
const effortKey = (e: string): string => e || "-";

/**
 * The rows that used `model` and started at `effort`; an empty value does not filter, "-" is the CLI default. Done on
 * the rows the screen read: the daemon has no index to filter its events by.
 */
export function filterEvalRows(rows: EvalsListRow[], f: { model: string; effort: string; subagentEffort?: string }): EvalsListRow[] {
  return rows.filter((r) => (!f.model || r.models.includes(f.model)) && (!f.effort || r.efforts.map(effortKey).includes(f.effort)) && (!f.subagentEffort || (r.subagentEffort ?? "-") === f.subagentEffort));
}

/** The choices of the model and effort selects: the values in the rows read, distinct and sorted; "-" when a task ran at the CLI default. */
export function evalFilterOptions(rows: EvalsListRow[]): { models: string[]; efforts: string[]; subagentEfforts: string[] } {
  return {
    models: [...new Set(rows.flatMap((r) => r.models))].sort(),
    efforts: [...new Set(rows.flatMap((r) => r.efforts.map(effortKey)))].sort(),
    subagentEfforts: [...new Set(rows.map((r) => r.subagentEffort ?? "-"))].sort(),
  };
}

/**
 * Whether the row's judge result differs from the outcome a person can set: the Evals list's only comparison of the two.
 * A Task whose outcome its status decides (waiting / error / aborted) is not compared — the judge read an earlier reply, and nobody set that outcome by hand.
 */
export function judgedDiffers(row: EvalsListRow): boolean {
  return row.judgedResult !== null && !outcomeIsDerived(row.status) && row.judgedResult !== row.outcome;
}

/** Whether a row points at trouble: a failure, an error or a stop, a low rubric average, or a low rating. A daemon stop is not the task's weakness and does not count. */
export function evalRowWarn(row: EvalsListRow): boolean {
  const r = row.rules;
  return !!((r && (r.toolFailures > 0 || r.errors > 0 || r.stops > 0)) || (row.judge && row.judge.average <= 2.5) || (row.human && row.human.rating <= 2));
}

/** One line of an 評価をお願い row's context: a label, its text, and `warn` for the person's own interventions. */
export interface ContextLine {
  label: string;
  text: string;
  warn?: boolean;
}

const STATE_LABELS = { open: m.outOpen, merged: m.outMerged, closed: m.outClosed };

/** Each output in words: what it is, its number, and its stored state when known. */
const outputTexts = (outputs: EvalContext["outputs"]): string[] => outputs.map((o) => [t(o.kind === "pr" ? m.outPr : o.kind === "change" ? m.outChange : m.outIssue, { n: o.number }), o.state ? t(STATE_LABELS[o.state]) : ""].filter(Boolean).join(" "));

/** The request, its interpretation, the outputs with their states and the person's interventions as lines to read without opening the conversation. */
export function contextLines(ctx: EvalContext): ContextLine[] {
  const lines: ContextLine[] = [];
  const r = ctx.request;
  if (r.kind === "stage") {
    if (r.source) lines.push({ label: t(m.ctxSource), text: `#${r.source.number} ${r.source.head}`.trim() });
    lines.push(
      r.pbi
        ? { label: t(m.ctxPbi), text: [`#${r.pbi.number} ${r.pbi.title}`, r.pbi.story, r.pbi.outOfScope ? t(m.ctxOutOfScope, { text: r.pbi.outOfScope }) : ""].filter(Boolean).join(" · ") }
        : { label: t(m.ctxPbi), text: t(m.ctxNoPbi) },
    );
  } else {
    lines.push({ label: t(m.ctxRequest), text: r.text });
  }
  const outs = outputTexts(ctx.outputs);
  if (ctx.pbiStatus) outs.push(t(m.outPbiStatus, { status: ctx.pbiStatus }));
  lines.push({ label: t(m.ctxOutputs), text: outs.length ? outs.join(" · ") : t(m.ctxNoOutputs) });
  const { userInstructions, decisionStops } = ctx.interventions;
  lines.push({ label: t(m.ctxInterventions), text: `${t(m.ctxInstructions, { n: userInstructions })} · ${t(m.ctxDecisions, { n: decisionStops })}`, warn: userInstructions + decisionStops > 0 });
  return lines;
}

type HumanQuestion<K extends keyof HumanAnswers> = { key: K; question: string; options: Array<{ value: NonNullable<HumanAnswers[K]>; label: string }> };

/** The four value questions, one matter each: the key of `HumanAnswers`, its wording and its choices (the value the daemon stores, the label shown). */
export const HUMAN_QUESTIONS: Array<HumanQuestion<"intent"> | HumanQuestion<"complexity"> | HumanQuestion<"detour"> | HumanQuestion<"value">> = [
  { key: "intent", question: t(m.qIntent), options: [{ value: "fit", label: t(m.aIntentFit) }, { value: "partial", label: t(m.aIntentPartial) }, { value: "wrong", label: t(m.aIntentWrong) }, { value: "unknown", label: t(m.aUnknown) }] },
  { key: "complexity", question: t(m.qComplexity), options: [{ value: "none", label: t(m.aComplexityNone) }, { value: "some", label: t(m.aComplexitySome) }, { value: "unknown", label: t(m.aUnknown) }] },
  { key: "detour", question: t(m.qDetour), options: [{ value: "none", label: t(m.aDetourNone) }, { value: "some", label: t(m.aDetourSome) }, { value: "unknown", label: t(m.aUnknown) }] },
  { key: "value", question: t(m.qValue), options: [{ value: "used", label: t(m.aValueUsed) }, { value: "unused", label: t(m.aValueUnused) }, { value: "unknown", label: t(m.aValueUnknown) }] },
];

/** The stages a request evaluation can name, in the order shown; `none` = nothing went wrong. */
export const EVAL_STAGES: Array<{ value: EvalStage; label: string }> = [
  { value: "none", label: t(m.stageNone) },
  { value: "request", label: t(m.stageRequest) },
  { value: "pbi", label: t(m.stagePbi) },
  { value: "impl", label: t(m.stageImpl) },
  { value: "report", label: t(m.stageReport) },
];

/** A tap on a stage: `none` clears the others, another stage clears `none`, a selected one is taken off. In the order of `EVAL_STAGES`. */
export function toggleStage(selected: EvalStage[], stage: EvalStage): EvalStage[] {
  if (selected.includes(stage)) return selected.filter((s) => s !== stage);
  const next: EvalStage[] = stage === "none" ? [stage] : [...selected.filter((s) => s !== "none"), stage];
  return EVAL_STAGES.map((s) => s.value).filter((s) => next.includes(s));
}

/** A closed request with its PBIs as lines to read without opening anything: the request, how its PBIs ended, each PBI with what it produced, and how often the person stepped in. */
export function requestRowLines(row: EvalsRequestRow): ContextLine[] {
  const lines: ContextLine[] = [{ label: t(m.ctxSource), text: `#${row.number} ${row.head}`.trim() }];
  const dropped = row.pbis.filter((p) => p.dropped).length;
  const own = outputTexts(row.outputs);
  if (row.pbis.length === 0) lines.push({ label: t(m.ctxPbi), text: [t(m.ctxNoPbi), ...own].join(" · ") });
  else {
    lines.push({ label: t(m.reqPbis), text: [dropped === 0 ? t(m.reqAllDone, { n: row.pbis.length }) : t(m.reqSomeDropped, { n: row.pbis.length, dropped }), ...own].join(" · ") });
    for (const p of row.pbis) {
      const outs = outputTexts(p.outputs);
      lines.push({ label: `#${p.number}`, text: [p.title, p.dropped ? t(m.reqDropped) : (p.status ?? ""), outs.length ? outs.join(" · ") : t(m.reqNoOutputs)].filter(Boolean).join(" · ") });
    }
  }
  lines.push({ label: t(m.ctxInterventions), text: t(m.reqInterventions, { n: row.interventions, tasks: row.taskIds.length + row.pbis.reduce((a, p) => a + p.taskIds.length, 0) }), warn: row.interventions > 0 });
  return lines;
}

/** The stage table's rows: every stage with its count and the requests it was chosen for (`#N`, newest first). */
export function stageTableRows(stages: EvalsSummary["stages"]): Array<{ stage: EvalStage; label: string; count: number; examples: string }> {
  return stages.rows.map((r) => ({ stage: r.stage, label: EVAL_STAGES.find((s) => s.value === r.stage)?.label ?? r.stage, count: r.count, examples: r.examples.map((e) => `#${e.number}`).join(" ") }));
}

/** What the evaluations list is asked for: the header's Workspace scope (null = all Workspaces) and the list's own runner and page. */
export const evalsListQuery = (scope: string | null, runner: string, limit: number) => ({ workspaceId: scope ?? undefined, runner: runner || undefined, limit });
