import { useImperativeHandle, useState, type Ref } from "react";
import { type Ask, type AskAnswer, type GrantHead, type PolicyInput, type Task } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { answerButtons, askCardParts, choiceParts } from "../asks.ts";
import { t } from "../i18n.ts";
import { task as m } from "../i18n/task.ts";
import type { Item } from "../transcript.ts";
import { looksLikeAnswer, typedAnswers, unrecordedAsks } from "../unrecordedAsks.ts";
import { AnswerArea } from "./Approvals.tsx";
import { IssueLink } from "./BacklogOwner.tsx";
import { SaidLines, useSaidLines } from "./GrantHeads.tsx";

const issueRef = (a: Ask) => `#${(a.pbi ?? a.issue)!.number}`;

/** The answer as its line says it: a choice with its words, else the text or the button's label. */
function answerWord(ask: Ask, answer: AskAnswer): string {
  if (answer.kind === "choice") return choiceParts(answer.choice).head;
  if (answer.kind === "text") return answer.text;
  if (answer.kind === "confirm" && !answer.ok) return answer.text ?? "";
  if (answer.kind === "questions") return answer.answers.map((a) => a.text ?? a.choices.join(", ")).join(" / ");
  return answerButtons(ask).find((b) => b.answer.kind === answer.kind)?.label ?? answer.kind;
}

/** What the composer asks of the box: take the questions on screen as a reply is sent, then record what it answered. */
export interface TypedReply {
  /** Returns what to call with the reply's text once it has reached the Task. */
  capture: () => (text: string) => void;
}

/**
 * Under the conversation: the Issues' decisions a reply of the Task asked, or the person named, that have no recorded
 * answer (`unrecordedAsks`), answered with the 判断待ち screen's buttons, or by a reply of the choice's symbol alone
 * (`typedAnswers`). Only a reply sent from the composer records: no row of the conversation does.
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
  ref?: Ref<TypedReply>;
}) {
  const [busy, setBusy] = useState(false);
  // answered here: gone at once, before the list is read again
  const [answered, setAnswered] = useState<ReadonlySet<string>>(new Set());
  const [recorded, setRecorded] = useState<Array<{ id: string; line: string }>>([]);
  const { said, read } = useSaidLines({ waits: true });
  // the last reply of symbols that recorded nothing: said here, so it is not taken for an answer
  const [missed, setMissed] = useState<string | null>(null);
  const shown = unrecordedAsks(props.asks ?? [], props.task, props.items, props.fromStart).filter((a) => !answered.has(a.id));
  /** The buttons' way of recording an answer; a typed reply goes the same way. */
  const record = (x: Ask, a: AskAnswer, policy?: PolicyInput, seen?: GrantHead[]) =>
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
      .catch((e) => props.onError(String((e as Error).message ?? e)));
  const answer = (x: Ask, a: AskAnswer, policy?: PolicyInput, seen?: GrantHead[]) => {
    if (busy) return;
    setBusy(true);
    setMissed(null);
    void record(x, a, policy, seen).finally(() => {
      setBusy(false);
      props.reread();
    });
  };
  useImperativeHandle(props.ref, () => ({
    capture: () => {
      // the questions as drawn when the reply is sent: one that comes up while it is on its way is not answered by it
      const onScreen = props.hidden ? [] : shown;
      const items = props.items;
      return (text) => {
        const answers = typedAnswers(onScreen, text, items);
        setMissed(!answers.length && looksLikeAnswer(onScreen, text) ? text.trim() : null);
        if (!answers.length) return;
        setBusy(true);
        void (async () => {
          for (const { ask, answer } of answers) await record(ask, answer);
          setBusy(false);
          props.reread();
        })();
      };
    },
  }));
  if (props.hidden || (!shown.length && !recorded.length)) return null;
  return (
    <section className="unrecorded-asks">
      {shown.length > 0 && (
        <>
          <b>{t(m.unrecordedHead, { count: shown.length })}</b>
          <div className="hint">{t(m.unrecordedWhy)}</div>
          {missed && <div className="hint warn unrecorded-missed" role="status">{t(m.unrecordedMissed, { text: missed })}</div>}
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
            <AnswerArea ask={x} busy={busy} compact noText onAnswer={(a, policy, seen) => answer(x, a, policy, seen)} />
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
