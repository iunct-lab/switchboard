// types only: a value import would pull the whole protocol (zod schemas) into the page's bundle
import type { FlowEstimate, FlowPbi, FlowStage, FlowView } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { panels as m } from "./i18n/panels.ts";

/** The stages in the order of the way, request to close. */
const STAGES: readonly FlowStage[] = ["request", "split", "wait", "build", "review-wait", "review", "close"];

/** The stages of a PBI's way from the request to its close, as the 流れ section names them. */
export const STAGE_LABEL: Record<FlowStage, string> = {
  request: t(m.stageRequest),
  split: t(m.stageSplit),
  wait: t(m.stageWait),
  build: t(m.stageBuild),
  "review-wait": t(m.stageReviewWait),
  review: t(m.stageReview),
  close: t(m.stageClose),
};

/** A length of time in the unit `ago` uses (分 / 時間 / 日); null is not known and shows a dash, never 0. */
export function span(ms: number | null): string {
  if (ms === null) return "—";
  const min = ms / 60_000;
  if (min < 1) return t(m.underMinute);
  if (min < 60) return t(m.spanMin, { n: Math.round(min) });
  if (min < 24 * 60) return t(m.spanHour, { n: +(min / 60).toFixed(1) });
  return t(m.spanDay, { n: +(min / (24 * 60)).toFixed(1) });
}

/** At least this much slower (or faster) than the 30 days before is coloured. */
const CHANGE = 0.2;

export type FlowRow = { stage: FlowStage; label: string; now: string; p90: string; before: string; change: string; tone: "slower" | "faster" | "same" };

/** One row per stage: the median now and before, the change between them, and whether it is 20% or more slower / faster. */
export function flowRows(view: FlowView): FlowRow[] {
  return STAGES.map((stage) => {
    const now = view.current.stages[stage];
    const before = view.previous.stages[stage];
    const known = now.p50 !== null && before.p50 !== null && before.p50 > 0;
    const ratio = known ? now.p50! / before.p50! : 1;
    return {
      stage,
      label: STAGE_LABEL[stage],
      now: span(now.p50),
      p90: span(now.p90),
      before: span(before.p50),
      change: known ? `${ratio >= 1 ? "+" : ""}${Math.round((ratio - 1) * 100)}%` : "—",
      tone: ratio >= 1 + CHANGE ? "slower" : ratio <= 1 - CHANGE ? "faster" : "same",
    };
  });
}

/** The stage the median is largest at, with its time; null when no stage is known. */
export function bottleneckLine(view: FlowView): string | null {
  const st = view.current.bottleneck;
  return st ? t(m.bottleneckLine, { stage: STAGE_LABEL[st], time: span(view.current.stages[st].p50) }) : null;
}

/** A PBI of the slowest list: the sum of its known stages and the stage that took longest. */
export function slowRow(p: FlowPbi): { workspaceId: string; number: number; title: string; url: string; total: string; longest: string } {
  const known = STAGES.flatMap((st) => (p.stages[st] === null || p.stages[st] === undefined ? [] : [[st, p.stages[st]!] as const]));
  const top = known.reduce<(typeof known)[number] | null>((a, b) => (a && a[1] >= b[1] ? a : b), null);
  return { workspaceId: p.workspaceId, number: p.number, title: p.title, url: p.url, total: known.length ? span(known.reduce((s, [, v]) => s + v, 0)) : "—", longest: top ? `${STAGE_LABEL[top[0]]} ${span(top[1])}` : "—" };
}

/** One Story Points row of a repository's table: the implementation's median with its p25–p75, and the other medians (a dash when unknown). */
export function spRows(e: FlowEstimate): Array<{ repo: string; storyPoints: number; count: number; implement: string; perTask: string; split: string; cost: string; outliers: string }> {
  return e.rows.map((r) => ({
    repo: e.repo,
    storyPoints: r.storyPoints,
    count: r.count,
    implement: r.implementMs.p50 === null ? "—" : `${span(r.implementMs.p50)}（${span(r.implementMs.p25)}〜${span(r.implementMs.p75)}）`,
    perTask: span(r.perTaskMs.p50),
    split: span(r.splitMs.p50),
    cost: r.costUsd.p50 === null ? "—" : `$${r.costUsd.p50.toFixed(2)}`,
    outliers: t(m.outlierCount, { n: r.outliers }),
  }));
}

/** The share of the judged PBIs that were from half to twice the median, with the counts; null when none was judged. */
export function withinLine(e: FlowEstimate): string | null {
  if (e.judged === 0) return null;
  return t(m.withinLine, { share: `${Math.round((e.within / e.judged) * 100)}%`, within: e.within, judged: e.judged });
}

/** The outliers in the flow's order (newest first): the number opens the PBI's page, the line has its SP, time and ratio (and its repository, shown when the flow has more than one). */
export function outlierRows(view: FlowView): Array<{ key: string; repo: string; workspaceId: string; number: number; title: string; sp: string; implement: string; ratio: string }> {
  return view.outliers.flatMap((o) =>
    o.judgement.kind === "judged"
      ? [{ key: `${o.repo}#${o.number}`, repo: o.repo, workspaceId: o.workspaceId, number: o.number, title: o.title, sp: `SP ${o.storyPoints}`, implement: span(o.judgement.implementMs), ratio: t(m.outlierRatio, { ratio: o.judgement.ratio.toFixed(1) }) }]
      : [],
  );
}
