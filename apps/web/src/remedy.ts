import { isWorkingStatus, RemedyOp, type TaskStatus } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { remedy } from "./i18n/remedy.ts";

/**
 * A remedy is a fixed operation an error line offers (`Settings.remedies`: error key → operation). The key is made from the
 * text as the person sees it, with the numbers, shas and times taken out, so the same error with other numbers still matches.
 */
export function errorKey(text: string): string {
  const key = text
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g, "#") // a sha (at least one digit, so an ordinary word is kept)
    .replace(/\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[T ]\d{1,2}:\d{2}(?::\d{2})?)?/g, "#") // a date, with its time
    .replace(/\d{1,2}:\d{2}(?::\d{2})?/g, "#") // a time
    .replace(/\d+/g, "#") // any other number: sizes, exit codes, counts
    .replace(/\s+/g, " ")
    .trim();
  // a longer line (a refusal carries the candidate's output, its cause last) keeps its start and a hash of all of it
  return key.length <= KEY_MAX ? key : `${key.slice(0, KEY_MAX - 10)} #${fnv1a(key)}`;
}

/** The longest key the settings take (`RemedyKey`). */
const KEY_MAX = 500;

/** FNV-1a over the UTF-16 units, 8 hex digits: the same line gives the same hash on every screen. */
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** The operation an error line's text is registered to, or null. */
export function remedyFor(remedies: Record<string, RemedyOp>, text: string): RemedyOp | null {
  const key = errorKey(text);
  return Object.hasOwn(remedies, key) ? (remedies[key] ?? null) : null;
}

/** The operations the choice offers, in order. The rescue ones only where a rescue page exists (sb-rescue runs the daemon). */
export function remedyChoices(rescue: boolean): RemedyOp[] {
  return rescue ? RemedyOp.options : ["daemon-restart"];
}

/** The rescue page's button each rescue operation opens (`rescue/src/page.html`, `DO_TARGETS`). */
const RESCUE_BUTTON: Record<Exclude<RemedyOp, "daemon-restart">, string> = {
  "rescue-restart": "restart",
  "rescue-rollback": "rollback",
  "rescue-tmp-clean": "tmp-clean",
};

/** The Tasks a restart stops: every working one (turn, approval, or a background process left), as the daemon's own gate counts them. */
export function stoppingTasks(tasks: { title: string; status: TaskStatus }[]): { title: string; status: string }[] {
  return tasks.filter((x) => isWorkingStatus(x.status)).map((x) => ({ title: x.title, status: x.status }));
}

export type RemedyAction = { kind: "restart"; confirm: string; body: { force: true } } | { kind: "open"; url: string };

/**
 * What pressing a remedy does. A restart asks first, naming the working Tasks (`stoppingTasks`; the daemon's own gate
 * is skipped by `force`, so the confirmation is what holds them back). A rescue operation only opens the rescue page at
 * its button, which asks again. Null when the operation needs a rescue page and there is none.
 */
export function remedyAction(op: RemedyOp, ctx: { rescuePage: string | null; stopping: { title: string; status: string }[] }): RemedyAction | null {
  if (op === "daemon-restart") {
    const confirm = ctx.stopping.length
      ? t(remedy.restartConfirm, { tasks: ctx.stopping.map((s) => `・${s.title}`).join("\n") })
      : t(remedy.restartConfirmNone);
    return { kind: "restart", confirm, body: { force: true } };
  }
  if (!ctx.rescuePage) return null;
  return { kind: "open", url: `${ctx.rescuePage}#do=${RESCUE_BUTTON[op]}` };
}

/**
 * Pressing a registered remedy. A restart reads the Tasks now, asks, and only sends the restart when the person accepts;
 * a rescue operation only opens the rescue page. Returns what happened, so the caller can say why nothing was done.
 */
export async function pressRemedy(
  op: RemedyOp,
  deps: { rescuePage: string | null; tasks: () => Promise<{ title: string; status: TaskStatus }[]>; confirm: (text: string) => boolean; restart: (force: true) => Promise<unknown>; open: (url: string) => void },
): Promise<"restarted" | "declined" | "opened" | "no-rescue"> {
  const stopping = op === "daemon-restart" ? stoppingTasks(await deps.tasks()) : [];
  const action = remedyAction(op, { rescuePage: deps.rescuePage, stopping });
  if (!action) return "no-rescue";
  if (action.kind === "open") {
    deps.open(action.url);
    return "opened";
  }
  if (!deps.confirm(action.confirm)) return "declined";
  await deps.restart(action.body.force);
  return "restarted";
}
