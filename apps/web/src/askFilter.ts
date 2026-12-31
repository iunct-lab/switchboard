import type { Ask } from "@switchboard/protocol";
import { carriesGrant, KIND_LABEL, askCardParts, rowKey, waitGroups } from "./asks.ts";
import { ASK_TIERS, TIER_LABEL, tierOfRow } from "./askTier.ts";
import { applyFacets, facetActive, type Facet, type FacetSelection } from "./facetFilter.ts";
import { t } from "./i18n.ts";
import { panels as m } from "./i18n/panels.ts";

/** A line of 判断待ち as the filter reads it: the questions of one row, or the one of a card. */
type AskLine = { asks: Ask[] };
type AskCtx = { now: number };

const DAY = 86_400_000;

/**
 * The facets of 判断待ち's filter. A line holds a value when one of its questions does; its tier is the line's own, the
 * one of the heading it is under (`tierOfRow`). Tool approvals are not a kind here: they are never left out.
 */
export const ASK_FACETS: Facet<AskLine, AskCtx>[] = [
  {
    key: "tier",
    label: t(m.facetTier),
    options: ASK_TIERS.map((value) => ({ value, label: TIER_LABEL[value] })),
    match: (r, v) => tierOfRow(r.asks.filter((a) => a.state === "open" || a.state === "held")) === v,
  },
  {
    key: "kind",
    label: t(m.facetKind),
    options: [
      { value: "decision", label: KIND_LABEL.decision },
      { value: "check", label: KIND_LABEL.check },
      { value: "confirmation", label: KIND_LABEL.confirmation },
      { value: "stop", label: KIND_LABEL.stop },
      { value: "overwait", label: t(m.kindOverWait) },
      { value: "notice", label: KIND_LABEL.notice },
    ],
    // a wait past its limit carries which wait it is; a PBI's wait on a prerequisite is of no kind here
    match: (r, v) => r.asks.some((a) => (v === "overwait" ? !!a.wait : a.kind === v)),
  },
  {
    key: "impact",
    label: t(m.facetImpact),
    options: [{ value: "waiting", label: t(m.impactWaiting) }],
    match: (r) => r.asks.some((a) => a.unblocks.length > 0 || a.waiting.length > 0),
  },
  {
    key: "age",
    label: t(m.facetAge),
    options: [
      { value: "day", label: t(m.ageDay) },
      { value: "week", label: t(m.ageWeek) },
      { value: "older", label: t(m.ageOlder) },
    ],
    match: (r, v, c) => r.asks.some((a) => (v === "day" ? c.now - a.at <= DAY : v === "week" ? c.now - a.at <= 7 * DAY : c.now - a.at > 7 * DAY)),
  },
];

export const ASK_FILTER_KEY = "switchboard.asks.filter";

/** Whether anything narrows the screen: a picked value or a search. */
export const askFilterActive = (filter: FacetSelection, q: string): boolean => facetActive(filter) || q.trim() !== "";

/** What the search reads of a question: its titles, the words asked and the numbers of its PBI and Issues. */
function searched(a: Ask): string {
  const parts = askCardParts(a);
  return [parts.title?.text, parts.question, a.question, ...a.questions.map((q) => q.question), a.reason, a.pbi?.title, a.task?.title, ...[a.pbi?.number, a.issue?.number, a.task?.stageIssue].map((n) => (n ? `#${n}` : null))]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();
}

// a stop for a permission with no sentence to press still asks to be allowed, as its tier has it
const permissionStop = (a: Ask) => a.kind === "stop" && a.reason?.split(":")[0] === "permission";
const asksPermission = (a: Ask) => (a.state === "open" || a.state === "held") && (a.kind === "approval" || carriesGrant(a) || permissionStop(a));

/**
 * The questions of the lines the filter leaves, in the order given. A line is a tool approval or a wait past its limit
 * (a card each), else the questions of one row (`rowKey`); without `rows`, for a group drawn as a card per question, each
 * question is a line. `asks` is one group's.
 * A line with a tool approval or a permission still to give (open or held) is left whatever is picked or searched, and so
 * is one `keep` holds (what was answered here). One already answered or resolved asks for nothing and is narrowed as any.
 */
export function applyAskFilter(asks: Ask[], filter: FacetSelection, q: string, now: number, keep: (a: Ask) => boolean = () => false, rows = true): Ask[] {
  if (!askFilterActive(filter, q)) return asks;
  const needle = q.trim().toLowerCase();
  const cards = new Set(waitGroups(asks).flatMap((g) => g.asks));
  const keyOf = (a: Ask) => (!rows || a.kind === "approval" || cards.has(a) ? a.id : rowKey(a));
  const lines = new Map<string, AskLine>();
  for (const a of asks) {
    const line = lines.get(keyOf(a)) ?? { asks: [] };
    line.asks.push(a);
    lines.set(keyOf(a), line);
  }
  const all = [...lines.values()];
  const matched = new Set(applyFacets(all, filter, { now }, ASK_FACETS).filter((r) => !needle || r.asks.some((a) => searched(a).includes(needle))));
  const left = new Set(all.filter((r) => matched.has(r) || r.asks.some((a) => asksPermission(a) || keep(a))).flatMap((r) => r.asks));
  return asks.filter((a) => left.has(a));
}
