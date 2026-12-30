import { useEffect, useRef, useState } from "react";
import type { Ask, AskAnswer, AskAnswerResult, GrantHead } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { grantHeadsChanged } from "../api/tasks.ts";
import { askCardParts, grantHeadLine, reachesTask, waitsToResume } from "../asks.ts";
import { t } from "../i18n.ts";
import { task as m } from "../i18n/task.ts";

export interface ReplyGrantHeadsState {
  /** The heads drawn now. */
  heads: GrantHead[];
  /** Set once a send was refused for its heads: the lines of the refusal. */
  changes: string[] | null;
  /** The heads drawn now, for a send made later than the draw (a one-press reply after its wait). */
  seen: () => GrantHead[];
  /** Takes a failed send: true = it was refused for its heads, which are drawn now. */
  refused: (e: unknown) => boolean;
  /** The reply went: the refusal is no longer about anything typed. */
  sent: () => void;
}

/**
 * The PRs and heads a reply's permission could be for. Read for each new value of `when` (null = not now); never waited
 * for by a send, which says what was drawn when it was made.
 */
export function useReplyGrantHeads(taskId: string, when: string | number | null): ReplyGrantHeadsState {
  const [read, setRead] = useState<{ taskId: string; when: string | number; heads: GrantHead[] } | null>(null);
  const [refusal, setRefusal] = useState<{ taskId: string; heads: GrantHead[]; changes: string[] } | null>(null);
  useEffect(() => {
    if (when === null) return;
    let live = true;
    setRead(null);
    setRefusal(null);
    api.grantHeads(taskId).then((r) => live && setRead({ taskId, when, heads: r.heads }), () => undefined);
    return () => {
      live = false;
    };
  }, [taskId, when]);
  const refusedNow = refusal?.taskId === taskId ? refusal : null;
  const heads = refusedNow?.heads ?? (read?.taskId === taskId && read.when === when ? read.heads : []);
  const drawn = useRef<GrantHead[]>(heads);
  drawn.current = heads;
  return {
    heads,
    changes: refusedNow?.changes ?? null,
    seen: () => drawn.current,
    refused: (e) => {
      const x = grantHeadsChanged(e);
      if (x) setRefusal({ taskId, heads: x.grantHeads, changes: x.changes });
      return x !== null;
    },
    sent: () => setRefusal(null),
  };
}

/** 「この返信が許可になるなら、付く先: …」 over a reply's box, or why it was not sent; nothing when no open PR is named. */
export function ReplyGrantHeads(props: { state: ReplyGrantHeadsState }) {
  const { heads, changes } = props.state;
  if (changes) {
    const [first, ...rest] = changes;
    // a head that moved says from which to which; else the daemon's sentence already asks to check and send again
    // ui-strings: value "→" — matched against the daemon's lines
    const line = rest.some((l) => l.includes("→")) ? m.grantHeadsPushed : m.grantHeadsUnshown;
    return (
      <div className="reply-grant refused" role="alert">
        <div>{t(line, { error: first ?? "" })}</div>
        {rest.map((l) => (
          <div key={l}>{l}</div>
        ))}
      </div>
    );
  }
  if (!heads.length) return null;
  return (
    <div className="reply-grant hint">
      {t(m.grantHeadsLead)}
      {heads.map((h) => (
        <div key={`${h.repo}#${h.pr}`}>{grantHeadLine(h)}</div>
      ))}
    </div>
  );
}

/** A line about an answer given here: what was recorded of an answer in words, or why the work does not go on yet. */
export interface SaidLine {
  id: string;
  taskId: string;
  title: string;
  said: string;
}

/**
 * The heads a card draws for its answer, once `wanted`: read then, when the question changes, and again after a send that
 * left the card (`busy` over). Only for a card whose answer goes to its Task.
 */
export function useCardGrantHeads(ask: Ask, wanted: boolean, busy: boolean): ReplyGrantHeadsState {
  const [round, setRound] = useState(0);
  const was = useRef(busy);
  useEffect(() => {
    if (was.current && !busy) setRound((n) => n + 1);
    was.current = busy;
  }, [busy]);
  const on = wanted && reachesTask(ask);
  return useReplyGrantHeads(on ? ask.task.id : "", on ? `${ask.changedAt}:${round}` : null);
}

/**
 * After a card's answer in words (typed, or chosen for a question tool's questions): reads what was recorded of it (it waits for the read of the words), for the card that
 * stays, or for the place of one that is gone. Nothing for another answer, or when the words gave no permission.
 * With `waits` (a screen that draws no resume state where the row was), any answer that waits to resume gets a line too.
 */
export function useSaidLines(opts?: { waits?: boolean }) {
  const [said, setSaid] = useState<SaidLine[]>([]);
  const read = (ask: Ask, answer: AskAnswer, done: AskAnswerResult) => {
    const why = opts?.waits ? waitsToResume(done) : null;
    if (why !== null) {
      // its own id: the line of a recorded permission for the same question stands beside it
      const id = `${ask.id}:wait`;
      const title = askCardParts(ask).title?.text ?? ask.id;
      setSaid((s) => [...s.filter((l) => l.id !== id), { id, taskId: ask.task?.id ?? "", title, said: why }]);
    }
    if ((answer.kind !== "text" && answer.kind !== "questions") || !reachesTask(ask) || !done.ask) return;
    const { id, title } = ask.task;
    api.grantHeads(id, done.ask.changedAt).then((r) => {
      const line = r.said;
      if (line) setSaid((s) => [...s.filter((l) => l.id !== ask.id), { id: ask.id, taskId: id, title: title ?? id, said: line }]);
    }, () => undefined);
  };
  return { said, read };
}

/** Those lines where the answered cards were, each with its Task (not on the Task's own screen: `untitled`). */
export function SaidLines(props: { lines: SaidLine[]; untitled?: boolean }) {
  return (
    <>
      {props.lines.map((l) => (
        <div key={l.id} className="reply-grant hint" role="status">
          {props.untitled ? l.said : `${l.title}: ${l.said}`}
        </div>
      ))}
    </>
  );
}
