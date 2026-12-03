import type { RunnerId } from "@switchboard/protocol";

/** What Home's parallel run row shows and what the request carries: one result, so the checkbox and the request cannot differ. */
export type ComposeShadow = {
  /** The row is drawn at all. */
  show: boolean;
  /** The runner the row names: the saved default; null when none is saved or not loaded. */
  runner: RunnerId | null;
  /** The named runner is the saved default. */
  saved: boolean;
  checked: boolean;
  disabled: boolean;
  /** Why the row is off: the default is the primary itself, is not detected, or is not loaded yet or could not be read. */
  note: "same" | "missing" | "loading" | "unread" | null;
  /** The request's `shadowRunner`: the named runner when checked, `null` when not (also while the default is loading or could not be read). */
  field: RunnerId | null;
};

/**
 * `shadowDefault`: the saved default (undefined = not loaded yet, "unread" = the settings could not be read). `touched`: what a click on the box chose, null = untouched.
 * The row names only the saved default, whatever the primary runner is; with none saved there is no row and the field is null.
 */
export function composeShadow(v: { runner: string; shadowDefault: RunnerId | null | undefined | "unread"; touched: boolean | null; runnerOk: ReadonlySet<string> }): ComposeShadow {
  const { runner, shadowDefault, touched, runnerOk } = v;
  const none = { show: false, runner: null, saved: false, checked: false, disabled: true, note: null } as const;
  if (shadowDefault === undefined) return { show: true, runner: null, saved: false, checked: false, disabled: true, note: "loading", field: null };
  if (shadowDefault === "unread") return { show: true, runner: null, saved: false, checked: false, disabled: true, note: "unread", field: null };
  if (shadowDefault === null) return { ...none, field: null };
  if (shadowDefault === runner) return { show: true, runner: shadowDefault, saved: true, checked: false, disabled: true, note: "same", field: null };
  if (!runnerOk.has(shadowDefault)) return { show: true, runner: shadowDefault, saved: true, checked: false, disabled: true, note: "missing", field: null };
  const checked = touched ?? true;
  return { show: true, runner: shadowDefault, saved: true, checked, disabled: false, note: null, field: checked ? shadowDefault : null };
}

/** The saved default after a failed settings read: "unread" only while nothing was read yet; a failed re-read keeps the value already read. */
export function afterFailedRead(prev: RunnerId | null | undefined | "unread"): RunnerId | null | "unread" {
  return prev === undefined ? "unread" : prev;
}
