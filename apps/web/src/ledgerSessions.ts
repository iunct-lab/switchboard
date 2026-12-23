import type { LedgerSessionCompare, LedgerSessionRow, LedgerTokens } from "@switchboard/protocol";

/** The four token counts, in the order the screen shows them. */
export const TOKEN_KEYS = ["input", "output", "cacheRead", "cacheWrite"] as const satisfies ReadonlyArray<keyof LedgerTokens>;

type Sides = Pick<LedgerSessionRow, "live" | "log">;

/** Per token count, the rows the app wrote less the runner's records: above 0 = the app wrote more. */
export function sessionDiff(row: Sides): LedgerTokens {
  const { live, log } = row;
  return { input: live.input - log.input, output: live.output - log.output, cacheRead: live.cacheRead - log.cacheRead, cacheWrite: live.cacheWrite - log.cacheWrite };
}

/** Which way the rows differ at all: `live` = the app wrote more somewhere, `log` = the records hold more somewhere. */
export function diffDirections(rows: readonly Sides[]): { live: boolean; log: boolean } {
  const all = rows.flatMap((r) => Object.values(sessionDiff(r)));
  return { live: all.some((n) => n > 0), log: all.some((n) => n < 0) };
}

/** Whether the ledger's rows read from the records cover what the records hold beyond the app's own rows. */
export function picked(row: Sides & Pick<LedgerSessionRow, "pickedTokens">): boolean {
  const more = Object.values(sessionDiff(row)).reduce((a, n) => a + Math.max(0, -n), 0);
  return more > 0 && row.pickedTokens >= more;
}

/** A difference with its sign: `+7,498`, `−14`, `0`. */
export function signed(n: number): string {
  return n === 0 ? "0" : `${n > 0 ? "+" : "−"}${Math.abs(n).toLocaleString("en-US")}`;
}

/** A total in short: `14`, `8.6k`, `636k`, `70.3M`. */
export function short(n: number): string {
  if (n < 1000) return String(n);
  if (n < 99_950) return `${(n / 1000).toFixed(1)}k`;
  if (n < 999_500) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

/**
 * Reads the comparison for an open section and hands it to `show` (null while reading). A closed section reads nothing.
 * The returned function drops an answer that comes after the section was closed or the period changed.
 */
export function readSessions(open: boolean, days: number, read: (days: number) => Promise<LedgerSessionCompare>, show: (r: LedgerSessionCompare | "failed" | null) => void): (() => void) | undefined {
  if (!open) return undefined;
  let live = true;
  show(null);
  read(days)
    .then((r) => live && show(r))
    .catch(() => live && show("failed"));
  return () => {
    live = false;
  };
}
