/**
 * What 「次にあなたがすること」 draws from the nudges and the questions: the rows and their order, which question card a nudge
 * marks instead of a row, and each row's buttons. Nothing is read or sent here.
 */
import { isWorkingStatus, myTurnAsks, type Ask, type AskAnswer, type Nudge, type NudgeKind, type TaskSummary } from "@switchboard/protocol";
import { alwaysShown, needsItems, waitChoices, type NeedsItem } from "./asks.ts";
import { conversationAsks } from "./conductor.ts";

/** How many rows show before 「ほか n 件」. */
export const ROWS_SHOWN = 5;

/** The key of the one row of the ends of the Tasks that ran by themselves. */
export const AUTO_KEY = "auto";

/** One row: `nudges` has one, or every end of the Tasks that ran by themselves (the newest first). */
export interface NextRow {
  key: string;
  nudges: Nudge[];
}

const RANK: Record<NudgeKind, number> = { stalled: 1, queue: 1, failed: 2, turn: 3, done: 4 };
/** One raised again comes before everything. */
const rank = (n: Nudge) => (n.raises > 1 ? 0 : RANK[n.kind]);
const inGroup = (n: Nudge) => n.kind === "done" && n.auto;

/**
 * The rows, and by question id the turns whose question is among the cards: those make no row, the card is marked.
 * A turn that was opened and whose question is gone is left out until the app closes it.
 */
export function nextRows(nudges: Nudge[], asks: Ask[] | null): { rows: NextRow[]; cards: Map<string, Nudge> } {
  const carded = new Set(asks ? conversationAsks(asks).top.map((a) => a.id) : []);
  const mine = asks ? new Set(myTurnAsks(asks).map((a) => a.id)) : null;
  const cards = new Map<string, Nudge>();
  const rows: NextRow[] = [];
  const ended: Nudge[] = [];
  for (const n of nudges) {
    if (n.kind === "turn" && n.askId !== null) {
      if (carded.has(n.askId)) {
        cards.set(n.askId, n);
        continue;
      }
      if (n.readAt !== null && mine && !mine.has(n.askId)) continue;
    }
    if (inGroup(n)) ended.push(n);
    else rows.push({ key: n.id, nudges: [n] });
  }
  if (ended.length) rows.push({ key: AUTO_KEY, nudges: [...ended].sort((a, b) => b.at - a.at) });
  rows.sort((a, b) => rank(a.nudges[0]!) - rank(b.nudges[0]!) || b.nudges[0]!.at - a.nudges[0]!.at);
  return { rows, cards };
}

/** The first rows and the folded rest. A turn on a tool approval or a grant is never folded, as its card never is. */
export function foldRows(rows: NextRow[], asks: Ask[] | null): { shown: NextRow[]; folded: NextRow[] } {
  const kept = (r: NextRow) => {
    const ask = r.nudges[0]!.kind === "turn" ? asks?.find((a) => a.id === r.nudges[0]!.askId) : undefined;
    return !!ask && alwaysShown(answerable(ask) ?? { key: ask.id, kind: "row", asks: [ask], row: null });
  };
  const shown = rows.filter((r, i) => i < ROWS_SHOWN || kept(r));
  return { shown, folded: rows.filter((r) => !shown.includes(r)) };
}

export type NudgeButton =
  | { kind: "result" | "done" | "list" | "doneAll" | "answer" | "open" | "ask" | "backlog" }
  /** `answer` null = the Task is at work and is stopped; else the question's own stop choice. */
  | { kind: "stop"; answer: AskAnswer | null };

/** The question's card, or none: one answered or put off elsewhere keeps its row until the app's next look. */
export const answerable = (ask: Ask): NeedsItem | undefined => needsItems([ask])[0];

/** What can be done from a row. `task` and `ask`: the nudge's, when the screen holds them. */
export function buttonsOf(nudge: Nudge, task: TaskSummary | undefined, ask?: Ask): NudgeButton[] {
  const open: NudgeButton[] = nudge.taskId === null ? [] : [{ kind: "open" }];
  const asking: NudgeButton[] = nudge.taskId === null ? [] : [{ kind: "ask" }];
  switch (nudge.kind) {
    case "done":
      return nudge.auto ? [{ kind: "list" }, { kind: "doneAll" }] : [{ kind: "result" }, { kind: "done" }];
    case "turn":
      return [...(ask && answerable(ask) ? [{ kind: "answer" as const }] : []), ...open];
    case "stalled": {
      const choice = ask ? waitChoices(ask)?.stop : undefined;
      const stop: NudgeButton[] = task && isWorkingStatus(task.status) ? [{ kind: "stop", answer: null }] : choice !== undefined ? [{ kind: "stop", answer: { kind: "choice", choice } }] : [];
      return [...asking, ...stop, ...open, { kind: "done" }];
    }
    case "failed":
      return [...open, ...asking, { kind: "done" }];
    case "queue":
      return [{ kind: "backlog" }, { kind: "done" }];
  }
}

/** For a nudge raised again: how long nothing had moved when it was last raised, and how many times it was told. */
export function quietFor(n: Nudge): ({ days: number } | { hours: number }) & { times: number } | null {
  if (n.raises < 2) return null;
  const hours = Math.max(1, Math.floor((n.raisedAt - n.at) / 3_600_000));
  return hours < 24 ? { hours, times: n.raises } : { days: Math.floor(hours / 24), times: n.raises };
}
