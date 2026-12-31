import type { Ask, Task } from "@switchboard/protocol";
import { firstInstruction, type Item } from "./transcript.ts";

// ui-strings: value "[Switchboard" "（Task " "からの返信）" "（指揮からの連絡" "一時障害で止まった操作「" "利用者が AWS に" "利用者がまとめて" "ほかの Task で SSO" "利用者が " "を承認しました。続けてください。" "（方針 " "を適用: " "（進行型 job#" — what another Task, the conductor or the app sent, matched as the daemon writes them: a row does not say who sent it
const NOT_THE_PERSONS = /^(\[Switchboard|（Task [^）]*からの返信）|（指揮からの連絡|一時障害で止まった操作「|利用者が AWS に|利用者がまとめて|ほかの Task で SSO|（方針 \S+ を適用: |利用者が .* を承認しました。続けてください。$)|（進行型 job#\d+）$/;

/** The Issue numbers a text names; `owner/name#N` is another repository's. */
const numbersIn = (text: string): number[] => [...text.matchAll(/(?<![\w.-]\/[\w.-]+)#(\d+)(?!\w)/g)].map((m) => Number(m[1]));

/**
 * The Issues' open questions a reply in the Task's conversation spoke of, which that reply did not record: a reply
 * reaches the Task only. A reply names them by `#N`; one with no number takes those the Task's replies since the person's
 * previous row named. A screen hint only: nothing is judged or recorded from it.
 * `fromStart` false = older rows are still unread, so the first row held is not the first instruction.
 */
export function unrecordedAsks(asks: Ask[], task: Pick<Task, "id" | "workspaceId">, items: Item[], fromStart = true): Ask[] {
  const instruction = fromStart ? firstInstruction(items) : undefined;
  const replies: Array<{ at: number; numbers: Set<number> }> = [];
  let named: number[] = [];
  for (const it of items) {
    if (it.kind === "assistant") named.push(...numbersIn(it.text));
    if (it.kind !== "user" || it === instruction || !it.text || NOT_THE_PERSONS.test(it.text)) continue;
    const own = numbersIn(it.text);
    replies.push({ at: it.at ?? 0, numbers: new Set(own.length ? own : named) });
    named = [];
  }
  return asks.filter(
    (a) =>
      // asked on an Issue: another Task's approval, stop or question tool is answered in that Task, and recorded on no Issue
      a.route === "backlog" &&
      (a.state === "open" || a.state === "held") &&
      a.answers.length > 0 &&
      !a.deferred &&
      a.task?.id !== task.id &&
      (a.workspace?.id ?? null) === task.workspaceId &&
      replies.some((r) => a.at < r.at && [a.pbi?.number, a.issue?.number].some((n) => n !== undefined && r.numbers.has(n))),
  );
}
