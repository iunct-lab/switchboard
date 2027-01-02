import { useEffect, useRef, useState } from "react";
import type { ConductOp, TaskSummary, Workspace } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { type PatrolBlocked, patrolHead, proposalHead, proposalSays, proposalTarget, proposalText, rowText, type PatrolRow } from "../conductor.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { type IssueRef } from "../issueLink.ts";
import { useMdView } from "../mdView.ts";
import { jstDateTime, jstTime } from "../time.ts";
import { type AskCards, ConductorAsks } from "./ConductorAsks.tsx";
import { IssueLink } from "./BacklogOwner.tsx";
import { Markdown } from "./Markdown.tsx";
import { CopyButton } from "./ui.tsx";

/** A Task that could not be read is read again after this. */
const LOOK_AGAIN_MS = 5_000;

type Props = { row: PatrolRow; workspaces: Workspace[]; tasks: TaskSummary[]; cards?: AskCards | null; onError: (msg: string) => void; onOpenTask: (id: string) => void };

/**
 * What the conductor wrote at a patrol, with a card for each proposal and one for each operation it could not offer. Its words
 * may hold what Tasks and Issues wrote: drawn like a reply (Markdown or as written), and nothing runs until a card's button is pressed.
 */
export function ConductorPatrol(props: Props) {
  const r = props.row;
  const [view] = useMdView();
  return (
    <div className="msg assistant conduct-patrol">
      <div className="who">
        {t(patrolHead(r))}
        <span className="at" title={jstDateTime(r.at)}>
          {jstTime(r.at)}
        </span>
        <CopyButton text={() => rowText(r, props)} onError={props.onError} />
      </div>
      <div className="tx">{view === "preview" ? <Markdown text={r.text} /> : r.text}</div>
      {r.proposals.map((p, i) => (
        <Proposal key={i} seq={r.seq} index={i} proposal={p} workspaces={props.workspaces} tasks={props.tasks} onOpenTask={props.onOpenTask} />
      ))}
      {(r.blocked ?? []).map((b, i) => (
        <Blocked key={i} item={b} workspaces={props.workspaces} tasks={props.tasks} cards={props.cards ?? null} onOpenTask={props.onOpenTask} />
      ))}
    </div>
  );
}

/**
 * The Task an operation names, as the screen can show it: the one the list holds, else the one read by its id. `looking`
 * while the read is under way; `failed` says why the last read failed (it is read again).
 */
function useOperationTask(op: ConductOp, tasks: TaskSummary[]) {
  // the list holds no archived Task, and an operation may name one: that one is read by itself
  const taskId = op.op === "send" ? op.taskId : null;
  const listed = taskId === null ? undefined : tasks.find((x) => x.id === taskId);
  const [looked, setLooked] = useState<{ title: string | null } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const toLook = taskId !== null && !listed;
  useEffect(() => {
    if (!toLook) return;
    let alive = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    // the id is the conductor's own writing: kept to one part of the address
    const look = () =>
      api.taskMeta(encodeURIComponent(taskId)).then(
        (d) => alive && (setFailed(null), setLooked({ title: d.task.title })),
        (e) => {
          if (!alive) return;
          if ((e as { status?: number }).status === 404) return void (setFailed(null), setLooked({ title: null }));
          // not read is not gone: read again, and nothing is pressed until where it goes is known
          setFailed(String((e as Error).message ?? e));
          again = setTimeout(() => void look(), LOOK_AGAIN_MS);
        },
      );
    void look();
    return () => {
      alive = false;
      clearTimeout(again);
    };
  }, [taskId, toLook]);
  const found = listed ?? (taskId !== null && looked?.title != null ? { id: taskId, title: looked.title } : null);
  const looking = toLook && !looked;
  return { found, looking, failed };
}

/**
 * One proposal: what the press carries out is read on the card before it — the kind, where to, and the words as written
 * (never as Markdown, which would hide an address). A long text is cut, and the button waits until it is opened.
 */
export function Proposal(props: { seq: number; index: number; proposal: PatrolRow["proposals"][number]; workspaces: Workspace[]; tasks: TaskSummary[]; onOpenTask: (id: string) => void }) {
  const { op } = props.proposal;
  const says = proposalSays(op);
  const text = proposalText(op);
  const head = proposalHead(text);
  const [open, setOpen] = useState(false);
  const cut = head !== null && !open;

  const { found, looking, failed } = useOperationTask(op, props.tasks);
  const target = looking ? t(home.patrolLooking, { id: op.op === "send" ? op.taskId : "" }) : proposalTarget(op, { workspaces: props.workspaces, tasks: found ? [found] : [] });

  const [busy, setBusy] = useState(false);
  const going = useRef(false);
  const [ran, setRan] = useState(false);
  const [why, setWhy] = useState<string | null>(null);
  const done = props.proposal.done || ran;
  const run = async () => {
    if (going.current) return;
    going.current = true;
    setBusy(true);
    setWhy(null);
    try {
      const result = await api.runProposal(props.seq, props.index);
      if (result.ok) setRan(true);
      else setWhy(result.text);
    } catch (e) {
      setWhy(String((e as Error).message ?? e));
    } finally {
      going.current = false;
      setBusy(false);
    }
  };

  return (
    <article className="card conduct-proposal" data-proposal={`${props.seq}:${props.index}`}>
      <b>{t(home.patrolProposal, { kind: says.kind })}</b>
      {target && <div className="conduct-proposal-to">{t(home.patrolTarget, { to: target })}</div>}
      {looking && failed !== null && <div className="hint">{t(home.patrolLookFailed, { why: failed })}</div>}
      <div className="hint">{t(cut ? home.patrolCut : home.patrolWhole, { what: says.label })}</div>
      <div className="conduct-proposal-text">{cut ? head : text}</div>
      {head !== null && (
        <button className="ghost link conduct-proposal-more" data-do="more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t(home.patrolLess) : t(home.patrolMore, { n: [...text].length.toLocaleString() })}
        </button>
      )}
      {why !== null && !done && (
        <div className="note" role="alert">
          {why}
        </div>
      )}
      <div className="conduct-return-actions">
        {done ? (
          <span className="conduct-proposal-done" role="status">
            <span className="dot ok" /> {t(home.patrolRan)}
          </span>
        ) : (
          says.button !== null && (
            <button className="pri" data-do="run" disabled={cut || looking || busy} onClick={() => void run()}>
              {busy ? t(home.patrolRunning) : says.button}
            </button>
          )
        )}
        {found && (
          <button data-do="open" onClick={() => props.onOpenTask(found.id)}>
            {t(home.conductorOpenTask)}
          </button>
        )}
        {cut && !done && says.button !== null && <span className="hint">{t(home.patrolCutHint)}</span>}
      </div>
    </article>
  );
}

/**
 * An operation a patrol could not offer: no button that runs it; what holds it and what the person does, as words. Its
 * questions open in place with one press; its Issue (a stage, or a Task of a PBI) or its Task (a send) opens as on the other cards.
 */
function Blocked(props: { item: PatrolBlocked; workspaces: Workspace[]; tasks: TaskSummary[]; cards: AskCards | null; onOpenTask: (id: string) => void }) {
  const { op } = props.item;
  const { found, looking, failed } = useOperationTask(op, props.tasks);
  const [asks, setAsks] = useState(false);
  const target = looking ? t(home.patrolLooking, { id: op.op === "send" ? op.taskId : "" }) : proposalTarget(op, { workspaces: props.workspaces, tasks: found ? [found] : [] });
  // a request has no number yet, so it has no Issue to open
  const issue: IssueRef | null = op.op === "stage" || (op.op === "start" && op.issue !== undefined) ? { workspaceId: op.workspaceId, number: op.issue, url: "" } : null;
  return (
    <article className="card conduct-blocked" data-blocked={op.op}>
      <b>
        <span className="dot wait" /> {t(home.patrolBlockedHead, { to: target })}
      </b>
      {looking && failed !== null && <div className="hint">{t(home.patrolLookFailed, { why: failed })}</div>}
      <dl className="conduct-says">
        <dt>{t(home.patrolBlockedWhy)}</dt>
        <dd>{props.item.why}</dd>
        <dt>{t(home.patrolBlockedTodo)}</dt>
        <dd>{props.item.todo}</dd>
      </dl>
      {(props.item.askIds.length > 0 || issue || found) && (
        <div className="conduct-return-actions">
          {props.item.askIds.length > 0 && (
            <button data-do="asks" aria-expanded={asks} onClick={() => setAsks(!asks)}>
              {t(home.patrolBlockedAsks)}
            </button>
          )}
          {issue && (
            <IssueLink {...issue} className="ghost link">
              {t(home.needsOpenIssue)}
            </IssueLink>
          )}
          {found && (
            <button className="ghost link" data-do="open" onClick={() => props.onOpenTask(found.id)}>
              {t(home.conductorOpenTask)}
            </button>
          )}
        </div>
      )}
      {asks && props.cards && <ConductorAsks shows={props.item.askIds.map((askId) => ({ askId }))} {...props.cards} />}
    </article>
  );
}
