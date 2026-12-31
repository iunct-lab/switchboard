import type { Ask } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { panels as m } from "./i18n/panels.ts";

/**
 * 判断待ち's tiers as the screen says them. The tier of a question is the daemon's (`Ask.tier`): the screen does not
 * work it out again, it only groups and marks by it.
 */
export type AskTier = NonNullable<Ask["tier"]>;

/** The headings' order: what can be answered now is first. */
export const ASK_TIERS: readonly AskTier[] = ["now", "hands", "none"];

export const TIER_LABEL: Record<AskTier, string> = { now: t(m.tierNow), hands: t(m.tierHands), none: t(m.tierNone) };
export const TIER_NOTE: Record<AskTier, string> = { now: t(m.tierNowNote), hands: t(m.tierHandsNote), none: t(m.tierNoneNote) };

type Tiered = { tier?: Ask["tier"] };

/** The frontmost tier among the questions that have one; null = none has (all answered, or not the person's). */
export const tierOfRow = (list: Tiered[]): AskTier | null => ASK_TIERS.find((tier) => list.some((x) => x.tier === tier)) ?? null;

type Row = Tiered & { key: string; open: boolean };

/**
 * The person's questions under the three headings: a heading's tool approvals, its rows under their Workspaces (in the
 * order given; the Workspace with the most open rows of the heading first) and its waits past their limit, with how many of
 * them are still open. A heading with nothing is left out.
 * `answered` = what was answered here: a row with nothing left to answer stays under the heading it was answered in.
 */
export function tierSections<R extends Row, W extends { key: string; name: string; rows: R[] }>(
  given: { approvals: Ask[]; sections: W[]; waits: Ask[] },
  answered: Array<{ key: string; tier?: Ask["tier"] }> = [],
) {
  // what is still open places the row; one with no tier is as one answerable now, as the daemon orders it
  const rowTier = (r: R): AskTier => r.tier ?? tierOfRow(answered.filter((h) => h.key === r.key)) ?? "now";
  const openRows = (s: W) => s.rows.filter((r) => r.open).length;
  return ASK_TIERS.map((tier) => {
    const approvals = given.approvals.filter((a) => (a.tier ?? "now") === tier);
    const sections = given.sections.map((s) => ({ ...s, rows: s.rows.filter((r) => rowTier(r) === tier) })).filter((s) => s.rows.length > 0)
      .sort((x, y) => Number(x.key === "") - Number(y.key === "") || openRows(y) - openRows(x) || x.name.localeCompare(y.name));
    const waits = given.waits.filter((a) => (a.tier ?? "now") === tier);
    const open = approvals.filter((a) => a.state === "open" || a.state === "held").length + sections.reduce((n, s) => n + openRows(s), 0) + waits.length;
    return { tier, approvals, sections, waits, open };
  }).filter((s) => s.approvals.length + s.sections.length + s.waits.length > 0);
}
