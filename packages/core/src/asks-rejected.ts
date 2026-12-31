import type { Ask, BacklogItem } from "@switchboard/protocol";
import { afterTime } from "../../../scripts/parallel-guard.ts";
import { ANSWER_HEADING, type Comment } from "./backlog-comments.ts";
import { confirmHeadOf } from "./backlog-item.ts";
import { fmtTime } from "./ratelimit.ts";

const NOT_RIGHT = "」は違います: ";
const CONFIRMED = "」を確認しました。";
const HEAD = /^受け入れ条件 (\d+)「/;

/** The `## 回答` that says confirmation `n` is not right: the one place the sentence is written (`rejectionsOf` reads it). */
export const rejectLine = (n: number, text: string, reason: string): string => `${ANSWER_HEADING}\n\n受け入れ条件 ${n}「${text}${NOT_RIGHT}${reason}`;

/** The line number a `## 回答` is about and what follows `受け入れ条件 <n>「`, or null when it is not one `answerStoredConfirmation` writes. */
function readAnswer(body: string): { n: number; rest: string } | null {
  const trimmed = body.trimStart();
  if (!trimmed.startsWith(ANSWER_HEADING)) return null;
  const after = trimmed.slice(ANSWER_HEADING.length).trimStart();
  const m = HEAD.exec(after);
  return m ? { n: Number(m[1]), rest: after.slice(m[0].length) } : null;
}

/**
 * How the answer `rest` (from `readAnswer`) answered the line with `text`: its reason for a "違う", "" for a "確認しました", and null
 * when it was about other words (the line changed since). Reading against the line's own words keeps a reason that quotes the
 * separator from moving the cut.
 */
function answerTo(rest: string, text: string): { reason: string | null } | null {
  if (rest.startsWith(text + NOT_RIGHT)) return { reason: rest.slice(text.length + NOT_RIGHT.length) };
  if (rest.startsWith(text + CONFIRMED)) return { reason: null };
  return null;
}

/**
 * The same for a line whose way of checking was rewritten since (the condition before it is the same, `confirmHeadOf`). The
 * old words are not known, so the answer is the first of the two sentences after the condition.
 */
function answerToReworded(rest: string, text: string): { reason: string | null } | null {
  const head = confirmHeadOf(text);
  if (!head || !rest.startsWith(head)) return null;
  const no = rest.indexOf(NOT_RIGHT, head.length);
  const yes = rest.indexOf(CONFIRMED, head.length);
  if (no >= 0 && (yes < 0 || no < yes)) return { reason: rest.slice(no + NOT_RIGHT.length) };
  return yes >= 0 ? { reason: null } : null;
}

/**
 * The "違う" answers still told: per line `n`, the newest answer of `comments` (oldest first) when it is a "違う" given to the
 * condition the line of `lines` (the unchecked confirmations of the body now) with that `n` still has. `reworded`: how to
 * check it was rewritten since, so it no longer waits to be fixed (`pendingRejection`).
 */
export function rejectionsOf(comments: Comment[], lines: Array<{ n: number; text: string }>): NonNullable<BacklogItem["rejected"]> {
  const newest = new Map<number, { rest: string; at: string }>();
  for (const c of comments) {
    const a = readAnswer(c.body);
    if (a) newest.set(a.n, { rest: a.rest, at: c.createdAt });
  }
  return lines.flatMap((l) => {
    const r = newest.get(l.n);
    if (!r) return [];
    const same = answerTo(r.rest, l.text);
    const a = same ?? answerToReworded(r.rest, l.text);
    return a && a.reason !== null ? [{ n: l.n, text: l.text, reason: a.reason, at: r.at, ...(same ? {} : { reworded: true }) }] : [];
  });
}

/** What a line asked again says above its question, of the "違う" `r` it was answered with before: the words are cut at 200 characters. */
function askedAgain(r: { reason: string; at: string }, now: number): string {
  const words = [...r.reason.replace(/\s+/g, " ").trim()];
  const said = words.length > 200 ? `${words.slice(0, 200).join("")}…` : words.join("");
  return `${fmtTime(Date.parse(r.at), now)} に「違う」と答えた条件です。直した後の聞き直しで、前の答えは記録されています。前の答え: ${said}`;
}

/** The waiting "違う" of confirmation `n`, unless its line was reworded or the PBI's Tasks all closed after it was sent (a Task that fixes it is done); a PBI with no Task yet still waits. */
export function pendingRejection(item: Pick<BacklogItem, "rejected" | "tasks">, n: number): { reason: string; at: string } | null {
  const r = item.rejected?.find((x) => x.n === n);
  if (!r || r.reworded) return null;
  const t = item.tasks;
  const fixed = !!t && t.total > 0 && t.done === t.total && t.doneAt !== null && Date.parse(t.doneAt) > Date.parse(r.at);
  return fixed ? null : { reason: r.reason, at: r.at };
}

/** Whether the newest answer of the item (an in-progress PBI's, `answeredAt`) is a waiting "違う": the confirmation's card carries its resume, so no question about the decision is asked as well. */
export const answeredByRejection = (item: Pick<BacklogItem, "rejected" | "answeredAt" | "tasks">): boolean =>
  !!item.answeredAt && !!item.rejected?.some((r) => Date.parse(r.at) === Date.parse(item.answeredAt!) && pendingRejection(item, r.n));

/**
 * The questions of an item's confirmations: an open one per unchecked confirmation line, and a waiting "違う" as an answered one
 * (`rejected`, with how the work goes on) that stays until it is fixed. A line asked again says the earlier "違う" as its `background`. A line of a PBI with an open Task is not among
 * `confirmations`, yet its waiting "違う" is still shown.
 */
export function confirmationAsks(i: BacklogItem, shared: Partial<Ask>, resume: (id: string, answeredAt: number | null) => Ask["resume"], now: number): Ask[] {
  const idOf = (n: number) => `confirm:${i.workspaceId}#${i.number}:${n}`;
  const out: Ask[] = [];
  const done = new Set<number>();
  const fixing = (n: number, text: string): Ask | null => {
    const r = pendingRejection(i, n);
    if (!r) return null;
    const at = Date.parse(r.at);
    done.add(n);
    return {
      ...(shared as Ask),
      id: idOf(n),
      kind: "confirmation",
      needs: "person",
      state: "answered",
      at,
      changedAt: at,
      reason: "受け入れ条件の利用者確認",
      question: text,
      rejected: { reason: r.reason, at },
      resume: resume(idOf(n), at),
      answers: [],
      next: `#${i.number} の続きの工程 Task（直す Task）`,
      source: { label: `#${i.number} の ## 回答`, url: i.url, taskId: null },
      route: "backlog",
    };
  };
  for (const c of i.confirmations) {
    const waiting = fixing(c.n, c.text);
    if (waiting) {
      out.push(waiting);
      continue;
    }
    // before its 期日 the line is listed but not answerable; the very time is past, as `afterTime` readers count it
    const due = c.after && afterTime(c.after) > now ? c.after : null;
    const at = Date.parse(i.updatedAt);
    const before = i.rejected?.find((x) => x.n === c.n);
    out.push({
      ...(shared as Ask),
      id: idOf(c.n),
      kind: "confirmation",
      needs: "person",
      state: "open",
      at,
      changedAt: at,
      reason: "受け入れ条件の利用者確認",
      question: c.text,
      ...(before ? { background: askedAgain(before, now) } : {}),
      ...(due ? { deferred: "due" as const, conditions: [{ key: "after", value: due, met: false }] } : {}),
      next: `PBI #${i.number} の受け入れ条件 ${c.n} のチェック`,
      source: { label: `#${i.number} の受け入れ条件 ${c.n}`, url: i.url, taskId: null },
      route: "backlog",
    });
  }
  for (const r of i.rejected ?? []) {
    const waiting = done.has(r.n) ? null : fixing(r.n, r.text);
    if (waiting) out.push(waiting);
  }
  return out;
}
