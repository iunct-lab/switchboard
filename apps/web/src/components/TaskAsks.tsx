import { useEffect, useRef, useState } from "react";
import { type Ask, type AskAnswer, type GrantHead, type PolicyInput, type StopSummary, type Task } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { hasChoices, KIND_LABEL, readsTaskAsks, STATE_LABEL } from "../asks.ts";
import { t } from "../i18n.ts";
import { task as m } from "../i18n/task.ts";
import { AnswerArea } from "./Approvals.tsx";
import { SaidLines, useSaidLines } from "./GrantHeads.tsx";

/**
 * The Task's open operational checks and the stops a person answers, with the 判断待ち screen's buttons: a choice
 * or a grant goes as the person's reply, as it does there. Read again whenever the Task changes and after an answer —
 * only while it can have one (stopped 要対応, or a stop a person decides), so an ordinary Task's screen asks nothing more.
 * `pick` says which of the list's questions this place shows: the conversation's (`taskAsks`) or the 「いま」 tab's (`nowAsks`).
 * `always`: read whenever shown (the 「いま」 tab, drawn only for a 要対応 or 待機中 Task, whose approvals and waits past
 * their limit are not told by the stored outcome or a stop).
 */
export function TaskAsks(props: { task: Task; /** What answers in words recorded, held by the screen: the card's tab can go away with the answer. */ saidState: ReturnType<typeof useSaidLines>; stops: StopSummary[]; pick: (list: Ask[], taskId: string) => Ask[]; always?: boolean; hidden?: boolean; onError: (msg: string) => void; onChoices?: (has: boolean | null) => void; onRead?: (list: Ask[]) => void }) {
  const [asks, setAsks] = useState<Ask[]>([]);
  const [busy, setBusy] = useState(false);
  const id = props.task.id;
  const { read: readSaid } = props.saidState;
  const said = props.saidState.said.filter((l) => l.taskId === id);
  // only the newest read is shown: an older one answering late would bring back a list from before the Task changed
  const reads = useRef(0);
  const load = () => {
    const n = ++reads.current;
    api.asks().then(
      (l) => {
        if (n !== reads.current) return;
        setAsks(props.pick(l.asks, id));
        props.onRead?.(l.asks);
        readOnce.current = true;
        // the Task's screen draws its one-press replies beside this: told whether a question of this Task (in the whole
        // list: a wait past its limit, its Issue's ## 判断待ち) has choices or a grant to press
        props.onChoices?.(hasChoices(l.asks, id, props.task.stage ? { workspaceId: props.task.workspaceId, issue: props.task.stage.issue } : null));
      },
      // not read: what an earlier read of this Task said stands (its cards are still on screen); with none, the replies
      // are offered as before (the Task's own box still takes any reply)
      () => n === reads.current && !readOnce.current && props.onChoices?.(false),
    );
  };
  // another Task's answer does not stand for this one's
  const readOnce = useRef(false);
  useEffect(() => {
    readOnce.current = false;
    props.onChoices?.(null);
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  const cur = props.task;
  const may = readsTaskAsks(cur, props.stops, !!props.always);
  useEffect(() => {
    // a hidden one reads nothing: the other tab of the Task has the same cards and reads for both
    if (props.hidden) return;
    if (may) load();
    else {
      reads.current++;
      setAsks([]);
      props.onChoices?.(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, cur.updatedAt, cur.status, may, props.hidden]);
  const answer = (x: Ask, a: AskAnswer, policy?: PolicyInput, seen?: GrantHead[]) => {
    if (busy) return;
    setBusy(true);
    api
      .answerAsk(x, a, policy, seen)
      // a reply the Task refused (its budget) is a 200 whose resume failed: said, as the 判断待ち screen's badge says it
      .then((r) => {
        readSaid(x, a, r);
        if (r.ask?.resume?.state === "failed") props.onError(r.ask.resume.reason ? t(m.resumeFailedWhy, { reason: r.ask.resume.reason }) : t(m.resumeFailed));
      })
      .catch((e) => props.onError(String((e as Error).message ?? e)))
      .finally(() => {
        setBusy(false);
        load();
      });
  };
  // a card that is gone leaves what was recorded of its answer in its place
  const gone = said.filter((l) => !asks.some((x) => x.id === l.id));
  if (props.hidden || (!asks.length && !said.length)) return null;
  return (
    <div className="task-asks">
      {asks.map((x) => (
        <section key={x.id} className="card ask" data-ask={x.id}>
          <div className="ask-tags">
            <span className={`badge ask-kind ask-kind-${x.kind}`}>{KIND_LABEL[x.kind]}</span>
            <span className={`badge ask-state ask-state-${x.state}`}>{STATE_LABEL[x.state]}</span>
          </div>
          <b>{x.question ?? x.reason}</b>
          {said.filter((l) => l.id === x.id).map((l) => <div key={l.id} className="reply-grant hint" role="status">{l.said}</div>)}
          <AnswerArea key={x.id} ask={x} busy={busy} onAnswer={(a, policy, seen) => answer(x, a, policy, seen)} />
        </section>
      ))}
      <SaidLines lines={gone} untitled />
    </div>
  );
}
