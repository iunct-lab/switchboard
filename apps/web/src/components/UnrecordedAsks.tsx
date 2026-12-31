import { useState } from "react";
import { choiceKey, type Ask, type AskAnswer, type GrantHead, type PolicyInput, type Task } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { answerButtons, askCardParts } from "../asks.ts";
import { t } from "../i18n.ts";
import { task as m } from "../i18n/task.ts";
import type { Item } from "../transcript.ts";
import { unrecordedAsks } from "../unrecordedAsks.ts";
import { AnswerArea } from "./Approvals.tsx";
import { IssueLink } from "./BacklogOwner.tsx";
import { SaidLines, useSaidLines } from "./GrantHeads.tsx";

const issueRef = (a: Ask) => `#${(a.pbi ?? a.issue)!.number}`;

/** The answer as its line says it: a choice by its short head, else the words or the button's label. */
function answerWord(ask: Ask, answer: AskAnswer): string {
  if (answer.kind === "choice") return choiceKey(answer.choice);
  if (answer.kind === "text") return answer.text;
  if (answer.kind === "confirm" && !answer.ok) return answer.text ?? "";
  if (answer.kind === "questions") return answer.answers.map((a) => a.text ?? a.choices.join(", ")).join(" / ");
  return answerButtons(ask).find((b) => b.answer.kind === answer.kind)?.label ?? answer.kind;
}

/**
 * Under the conversation: the Issues' questions a reply in it spoke of that still have no recorded answer
 * (`unrecordedAsks`), answered here with the 判断待ち screen's buttons. Nothing is recorded until one is pressed.
 */
export function UnrecordedAsks(props: {
  /** The whole list the app holds (`useAsksRead`), before any scope; null = not read. */
  asks: Ask[] | null;
  reread: () => void;
  task: Task;
  items: Item[];
  /** `unrecordedAsks`: false while older rows of the conversation are unread. */
  fromStart: boolean;
  hidden: boolean;
  onError: (msg: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  // answered here: gone at once, before the list is read again
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const [recorded, setRecorded] = useState<Array<{ id: string; line: string }>>([]);
  const { said, read } = useSaidLines({ waits: true });
  const shown = unrecordedAsks(props.asks ?? [], props.task, props.items, props.fromStart).filter((a) => !answered.has(a.id));
  const answer = (x: Ask, a: AskAnswer, policy?: PolicyInput, seen?: GrantHead[]) => {
    if (busy) return;
    setBusy(true);
    api
      .answerAsk(x, a, policy, seen)
      .then((r) => {
        read(x, a, r);
        // a question put on hold stays: it has no answer yet
        if (r.ask?.state !== "open" && r.ask?.state !== "held") setAnswered((s) => new Set(s).add(x.id));
        // answered before (elsewhere): this press wrote nothing, so no line says it did
        if (!r.already) {
          const line = t(m.unrecordedDone, { ref: issueRef(x), question: (askCardParts(x).question ?? x.reason ?? "").split("\n")[0]!, answer: answerWord(x, a) });
          setRecorded((s) => [...s.filter((l) => l.id !== x.id), { id: x.id, line }]);
        }
        if (r.ask?.resume?.state === "failed") props.onError(r.ask.resume.reason ? t(m.resumeFailedWhy, { reason: r.ask.resume.reason }) : t(m.resumeFailed));
      })
      .catch((e) => props.onError(String((e as Error).message ?? e)))
      .finally(() => {
        setBusy(false);
        props.reread();
      });
  };
  if (props.hidden || (!shown.length && !recorded.length)) return null;
  return (
    <section className="unrecorded-asks">
      {shown.length > 0 && (
        <>
          <b>{t(m.unrecordedHead, { count: shown.length })}</b>
          <div className="hint">{t(m.unrecordedWhy)}</div>
        </>
      )}
      {shown.map((x) => {
        const issue = x.pbi ?? x.issue;
        return (
          <div key={x.id} className="unrecorded-ask" data-ask={x.id}>
            {issue && (
              <div className="unrecorded-issue">
                <IssueLink workspaceId={x.workspace?.id ?? null} number={issue.number} url={issue.url}>
                  {issueRef(x)} {x.pbi?.title}
                </IssueLink>
              </div>
            )}
            <div className="unrecorded-question">{askCardParts(x).question ?? x.reason}</div>
            <AnswerArea ask={x} busy={busy} compact onAnswer={(a, policy, seen) => answer(x, a, policy, seen)} />
          </div>
        );
      })}
      {recorded.map((l) => (
        <div key={l.id} className="unrecorded-done" role="status">
          {l.line}
        </div>
      ))}
      <SaidLines lines={said} />
    </section>
  );
}
