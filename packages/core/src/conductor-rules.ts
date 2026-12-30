/**
 * What the person decided to be told of, held against a nudge. A rule changes no record: what it hides is left out when
 * the nudges are listed, so removing it brings them back. No question or permission is a matter of it.
 */
import type { Nudge, NotifyRule, NotifyWhen } from "@switchboard/protocol";
import type { Db } from "./db.ts";

/** The settings row that holds them. */
export const RULES_KEY = "conductor.rules";
export const MAX_RULES = 20;
export const rulesOf = (db: Db): NotifyRule[] => db.getSetting<NotifyRule[]>(RULES_KEY, []);

/** Whether the conditions hide any nudge; without, the words are for the patrols alone. */
export const hidesNudges = (when: NotifyWhen | null | undefined): boolean => !!when && (when.streak !== undefined || when.only !== undefined);

type Told = Pick<Nudge, "kind" | "workspaceId" | "scheduleId" | "taskId">;

const names = (when: NotifyWhen, n: Told): boolean =>
  (!when.kinds || when.kinds.includes(n.kind)) && (when.workspaceId === undefined || n.workspaceId === when.workspaceId) && (!when.schedule || n.scheduleId !== null);

/**
 * Whether a rule keeps `nudge` from being told. `streakOf`: the failures in a row of its schedule up to its Task; it is
 * asked only for what tells of a schedule's failure. `morning`: as the morning's patrol sees it, which is given what was
 * kept for it.
 */
export function hiddenBy<T extends Told>(rules: NotifyRule[], nudge: T, streakOf: (nudge: T) => number, morning = false): boolean {
  return rules.some(({ when }) => {
    if (!when || !names(when, nudge)) return false;
    if (when.only === "morning" && !morning) return true;
    const failure = nudge.scheduleId !== null && (nudge.kind === "failed" || nudge.kind === "stalled");
    if (when.streak === undefined || !failure) return false;
    const failures = streakOf(nudge);
    // a stalled run that has not failed waits on something, and would wait untold
    return failures < when.streak && !(nudge.kind === "stalled" && failures === 0);
  });
}
