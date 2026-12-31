import { useId, useState } from "react";
import type { Ask } from "@switchboard/protocol";
import { askCardParts, askTaskId, issueOpenLink, KIND_LABEL } from "../asks.ts";
import { shownState, type PickOption, type ShownAsk, type ShownState } from "../conductor.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { ago } from "../inProgress.ts";
import { workspaceTag } from "../taskList.ts";
import { AskQuestion } from "./Approvals.tsx";
import { AskBackground, AskWhy } from "./AskContext.tsx";
import { SaidLines, useSaidLines } from "./GrantHeads.tsx";
import { IssueLink } from "./BacklogOwner.tsx";
import { NeedsRow } from "./NeedsList.tsx";
import { WorkspaceTag } from "./ui.tsx";

/** What a question's card takes, whichever way it is drawn. */
export type AskCards = Omit<Parameters<typeof NeedsRow>[0], "item" | "whole" | "sameCause" | "now">;

type Picked = Extract<ShownState, { state: "pick" }> & { option: PickOption };

const titleOf = (a: Ask): string => askCardParts(a).title?.text ?? a.source.label ?? KIND_LABEL[a.kind];

/**
 * The questions a result of the conductor names, answered where they are. One that permits nothing and is answered by a
 * choice is chosen here and confirmed with the others by one press, each through the same call as any button; what the
 * person's words chose is chosen already, and nothing is recorded before the press. The rest keep their own card.
 */
export function ConductorAsks({ shows, ...cards }: AskCards & { shows: ShownAsk[] }) {
  // by question id: what the person pressed over what came chosen (null = left out)
  const [picks, setPicks] = useState<Record<string, string | null>>({});
  // by question id: the line of what this screen recorded, which outlives the question in the list
  const [recorded, setRecorded] = useState<Record<string, string>>({});
  // the questions the person answers on their own card instead: it has the box for words
  const [ownWords, setOwnWords] = useState<readonly string[]>([]);
  const [sending, setSending] = useState(false);
  const [unsent, setUnsent] = useState(0);
  const { said, read } = useSaidLines({ waits: true });
  const id = useId();
  const onAnswer: AskCards["onAnswer"] = async (ask, answer, seen) => {
    const done = await cards.onAnswer(ask, answer, seen);
    if (done) read(ask, answer, done);
    return done;
  };
  const questions = shows.map((s) => ({ askId: s.askId, ...shownState(s, cards.asks) }));
  const chosen = (q: (typeof questions)[number] & { state: "pick" }) => (q.askId in picks ? picks[q.askId] : q.said);
  const pickable = questions.filter((q) => q.state === "pick" && !recorded[q.askId] && !ownWords.includes(q.askId));
  const picked = questions.flatMap((q): Picked[] => {
    if (q.state !== "pick" || recorded[q.askId] || ownWords.includes(q.askId)) return [];
    const option = q.options.find((o) => o.choice === chosen(q));
    return option ? [{ ...q, option }] : [];
  });
  const confirm = async () => {
    setSending(true);
    setUnsent(0);
    try {
      for (const [i, q] of picked.entries()) {
        const done = await onAnswer(q.ask, q.option.answer);
        // not taken (a passkey check closed, a question that changed): the rest stay chosen, and no check is asked again
        if (!done) return setUnsent(picked.length - i - 1);
        // another answer came first, or the words did not reach the Task: it is not this press that is recorded
        if (done.already || (done.ask?.resume?.state === "failed" && done.ask.state === q.ask.state)) continue;
        setRecorded((r) => ({ ...r, [q.ask.id]: t(home.pickRecorded, { title: titleOf(q.ask), choice: q.option.head }) }));
      }
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="conduct-asks">
      {questions.map((q) => {
        if (recorded[q.askId] || q.state === "done" || q.state === "later")
          return (
            <div key={q.askId} className="hint conduct-pick-done" data-shown={q.askId}>
              {recorded[q.askId] ?? (q.state === "later" ? t(home.pickLater, { title: titleOf(q.ask) }) : q.state === "done" && q.ask ? t(home.pickDone, { title: titleOf(q.ask) }) : t(home.pickClosed))}
            </div>
          );
        if (q.state === "card" || ownWords.includes(q.askId))
          return (
            <div key={q.askId} className="card" data-shown={q.askId}>
              <NeedsRow {...cards} item={q.item} whole onAnswer={onAnswer} />
            </div>
          );
        const a = q.ask;
        const taskId = askTaskId(a);
        const link = taskId ? null : issueOpenLink(a);
        return (
          <div key={q.askId} className="card conduct-pick" data-shown={q.askId}>
            <div className="needs-title" id={`${id}-${q.askId}`}>
              {titleOf(a)}
            </div>
            <AskBackground text={a.background} />
            <AskQuestion text={askCardParts(a).question ?? a.reason ?? KIND_LABEL[a.kind]} />
            <div className="conduct-pick-options" role="group" aria-labelledby={`${id}-${q.askId}`}>
              {q.options.map((o) => {
                const on = chosen(q) === o.choice;
                return (
                  <button key={o.choice} aria-pressed={on} disabled={sending} onClick={() => setPicks((p) => ({ ...p, [q.askId]: on ? null : o.choice }))}>
                    <span aria-hidden="true">{on ? "●" : "○"}</span>
                    <span>
                      {o.head}
                      {o.recommended && <span className="tag">{t(home.pickRecommended)}</span>}
                      {q.said === o.choice && <span className="tag">{t(home.pickSaid)}</span>}
                      {o.sub && <span className="m">{o.sub}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
            <AskWhy why={a.recommendation?.why} />
            <div className="needs-foot">
              <WorkspaceTag ws={workspaceTag(cards.workspaces, a.workspace?.id ?? null)} />
              <span className="m">{ago(a.at, Date.now())}</span>
              {taskId ? (
                <button className="ghost link" onClick={() => cards.onOpenTask(taskId)}>
                  {t(home.needsOpenTalk)}
                </button>
              ) : link ? (
                <IssueLink {...link} className="ghost link">
                  {t(home.needsOpenIssue)}
                </IssueLink>
              ) : null}
              {(a.answers.includes("text") || a.answers.includes("confirm")) && (
                <button className="ghost link" disabled={sending} onClick={() => setOwnWords((o) => [...o, q.askId])}>
                  {t(home.pickOwnWords)}
                </button>
              )}
            </div>
          </div>
        );
      })}
      {pickable.length > 0 && (
        <div className="conduct-pick-confirm">
          <button className="pri" disabled={!picked.length || sending} onClick={() => void confirm()}>
            {t(home.pickConfirm, { n: picked.length })}
          </button>
          <span className="hint">{t(home.pickHint)}</span>
        </div>
      )}
      {unsent > 0 && (
        <div className="note" role="status">
          {t(home.pickStopped, { n: unsent })}
        </div>
      )}
      <SaidLines lines={said} />
    </div>
  );
}
