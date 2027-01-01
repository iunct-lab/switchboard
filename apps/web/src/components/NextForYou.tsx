import { Fragment, useState, type MouseEvent } from "react";
import type { Ask, Nudge, NudgeList } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { askCardParts, isReplyAsk, KIND_LABEL, needsItems, type NeedsItem } from "../asks.ts";
import { conversationAsks } from "../conductor.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { ago } from "../inProgress.ts";
import { answerable, AUTO_KEY, buttonsOf, foldRows, nextRows, quietFor, type NextRow, type NudgeButton } from "../nudges.ts";
import { workspaceTag } from "../taskList.ts";
import { NeedsRow } from "./NeedsList.tsx";
import { SaidLines, useSaidLines } from "./GrantHeads.tsx";
import { WorkspaceTag } from "./ui.tsx";

type CardProps = Omit<Parameters<typeof NeedsRow>[0], "item" | "whole" | "asks" | "sameCause" | "now">;

type Props = CardProps & {
  asks: Ask[];
  /** null until the first read came. */
  nudges: NudgeList | null;
  onReadNudges: (ids: string[]) => void;
  onCloseNudges: (ids: string[]) => void;
  onOpenBacklog: () => void;
};

const DOT: Record<Nudge["kind"], string> = { stalled: "err", failed: "err", turn: "wait", queue: "wait", done: "ok" };
const TITLE = { done: home.nextDoneTitle, failed: home.nextFailedTitle, stalled: home.nextStalledTitle, turn: home.nextTurnTitle };

const rowTitle = (row: NextRow) => {
  const n = row.nudges[0]!;
  return row.key === AUTO_KEY ? t(home.nextAutoTitle, { n: row.nudges.length }) : n.kind === "queue" ? t(home.nextQueueTitle) : t(TITLE[n.kind], { title: n.title });
};
/** The title a question's card is drawn with. */
const askTitle = ({ row, asks: [a] }: NeedsItem) => (row ? row.title.text : a!.task?.title ?? askCardParts(a!).title?.text ?? KIND_LABEL[a!.kind]);
/** The kind words its card is marked with. */
const askKind = ({ asks }: NeedsItem) => (isReplyAsk(asks[0]!) ? asks[0]!.reason ?? KIND_LABEL[asks[0]!.kind] : [...new Set(asks.map((x) => KIND_LABEL[x.kind]))].join("・"));

/** What the strip of a phone names: the first row of 「次にあなたがすること」, or the first question with no row. */
export function firstToDo(asks: Ask[] | null, nudges: NudgeList | null): string | null {
  const row = nextRows(nudges?.nudges ?? [], asks).rows[0];
  if (row) return rowTitle(row);
  const first = asks ? conversationAsks(asks).top[0] : undefined;
  return first ? askTitle(needsItems([first])[0]!) : null;
}

/**
 * 「次にあなたがすること」: the rows of what moved, over the cards of the questions waiting on the person. With no row it is the
 * cards alone. Nothing is marked read by being drawn: a row is by opening it or pressing one of its buttons, a card by
 * pressing one of its own. Opening, folding and 「済み」 send nothing to a Task or a question.
 */
export function NextForYou(props: Props) {
  const waiting = conversationAsks(props.asks);
  const { rows, cards } = nextRows(props.nudges?.nudges ?? [], props.asks);
  const { shown, folded } = foldRows(rows, props.asks);
  const [unfolded, setUnfolded] = useState(false);
  // by question id: the lines of a phone whose card is open
  const [openAsks, setOpenAsks] = useState<ReadonlySet<string>>(new Set());
  // by row key: the list of the group or the answer opened, the stop waiting for its second press, what was done or refused
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, { text: string; ok: boolean }>>({});
  // an answered question leaves the cards: what was recorded of it, and why the work waits, is said where they are
  const { said, read: readSaid } = useSaidLines({ waits: true });
  const onAnswer: Props["onAnswer"] = async (ask, answer, seen) => {
    const done = await props.onAnswer(ask, answer, seen);
    if (done) readSaid(ask, answer, done);
    return done;
  };

  const read = (list: Nudge[]) => {
    const ids = list.filter((n) => n.readAt === null).map((n) => n.id);
    if (ids.length) props.onReadNudges(ids);
  };
  const toggle = (key: string) => setOpened((o) => new Set(o.has(key) ? [...o].filter((k) => k !== key) : [...o, key]));
  const openTask = (n: Nudge) => {
    read([n]);
    props.onOpenTask(n.taskId!);
  };
  const note = (key: string, text: string, ok: boolean) => setNotes((all) => ({ ...all, [key]: { text, ok } }));
  const run = async (key: string, work: () => Promise<void>) => {
    setBusy(key);
    try {
      await work();
    } catch (e) {
      note(key, String((e as Error).message ?? e), false);
    } finally {
      setBusy(null);
    }
  };
  // the same way as a message written on the Task's own screen
  const askHow = (key: string, n: Nudge) =>
    run(key, async () => {
      await api.send(n.taskId!, t(home.nextAskText));
      note(key, t(home.nextAsked), true);
    });
  const stop = (key: string, n: Nudge, button: Extract<NudgeButton, { kind: "stop" }>, ask: Ask | undefined) =>
    run(key, async () => {
      setConfirming(null);
      if (button.answer === null) await api.abort(n.taskId!);
      else if (!(await onAnswer(ask!, button.answer))) return;
      note(key, t(home.nextStopped), true);
    });

  const buttons = (row: NextRow, ask: Ask | undefined) => {
    const n = row.nudges[0]!;
    const task = props.tasks.find((x) => x.id === n.taskId);
    return buttonsOf(n, task, ask).map((b, i) => {
      const button = (label: string, onClick: () => void, disabled = false) => (
        <button key={b.kind} className={i === 0 && b.kind !== "list" ? "pri" : undefined} data-do={b.kind} disabled={disabled} onClick={onClick}>
          {label}
        </button>
      );
      switch (b.kind) {
        case "result":
          return button(t(home.nextResult), () => openTask(n));
        case "open":
          return button(t(home.conductorOpenTask), () => openTask(n));
        case "done":
          return button(t(home.nextDone), () => props.onCloseNudges([n.id]));
        case "list":
          return button(t(opened.has(row.key) ? home.nextListClose : home.nextList), () => {
            read(row.nudges);
            toggle(row.key);
          });
        case "doneAll":
          return button(t(home.nextDoneAll), () => props.onCloseNudges(row.nudges.map((x) => x.id)));
        case "answer":
          return button(t(opened.has(row.key) ? home.nextAnswerClose : home.nextAnswer), () => {
            read([n]);
            toggle(row.key);
          });
        case "ask":
          return button(
            t(home.nextAsk),
            () => {
              read([n]);
              void askHow(row.key, n);
            },
            busy === row.key || notes[row.key]?.text === t(home.nextAsked),
          );
        case "stop":
          return confirming === row.key ? (
            <Fragment key={b.kind}>
              <button className="next-danger" data-do="stopSure" disabled={busy === row.key} onClick={() => void stop(row.key, n, b, ask)}>
                {t(home.nextStopSure)}
              </button>
              <button data-do="stopNot" onClick={() => setConfirming(null)}>
                {t(home.nextStopNot)}
              </button>
            </Fragment>
          ) : (
            button(
              t(home.nextStop),
              () => {
                read([n]);
                setConfirming(row.key);
              },
              busy === row.key,
            )
          );
        case "backlog":
          return button(t(home.nextBacklog), () => {
            read([n]);
            props.onOpenBacklog();
          });
      }
    });
  };

  const drawn = (row: NextRow) => {
    const n = row.nudges[0]!;
    const group = row.key === AUTO_KEY;
    const ask = n.kind === "turn" || n.kind === "stalled" ? props.asks.find((a) => a.id === n.askId) : undefined;
    const card = n.kind === "turn" && ask ? answerable(ask) : undefined;
    const quiet = group ? null : quietFor(n);
    const scheduled = row.nudges.filter((x) => x.scheduleId !== null).length;
    const title = rowTitle(row);
    const detail = group ? t(home.nextAutoKinds, { stage: row.nudges.length - scheduled, schedule: scheduled }) : n.detail;
    return (
      <div key={row.key} className="next-row" data-next={row.key} data-kind={n.kind}>
        <span className={`dot ${DOT[n.kind]}`} />
        <div className="next-body">
          <div className="next-title">{title}</div>
          {detail && <div className="next-detail">{detail}</div>}
          <div className="next-meta">
            {!group && <WorkspaceTag ws={workspaceTag(props.workspaces, n.workspaceId)} />}
            <span>{ago(n.at, Date.now())}</span>
            {quiet && <span className="next-quiet">{"days" in quiet ? t(home.nextQuietDays, quiet) : t(home.nextQuietHours, quiet)}</span>}
          </div>
          <div className="next-buttons">{buttons(row, ask)}</div>
          {group && opened.has(row.key) && (
            <ul className="next-list">
              {row.nudges.map((x) => (
                <li key={x.id}>
                  <button className="ghost link" onClick={() => openTask(x)}>
                    {x.title}
                  </button>
                  <WorkspaceTag ws={workspaceTag(props.workspaces, x.workspaceId)} />
                  <span>{ago(x.at, Date.now())}</span>
                </li>
              ))}
            </ul>
          )}
          {card && opened.has(row.key) && <NeedsRow {...props} item={card} whole asks={props.asks} onAnswer={onAnswer} />}
          {notes[row.key] && (
            <div className={notes[row.key]!.ok ? "hint" : "note"} role="status">
              {notes[row.key]!.text}
            </div>
          )}
        </div>
      </div>
    );
  };

  // a button of a card was pressed: the nudge that marks it was opened
  const onCard = (e: MouseEvent<HTMLDivElement>) => {
    const pressed = (e.target as HTMLElement).closest("button");
    const ids = pressed?.closest<HTMLElement>(".needs-row")?.dataset.ask?.split(" ") ?? [];
    read(ids.flatMap((id) => cards.get(id) ?? []));
  };

  return (
    <div className="card conductor-asks" onClickCapture={onCard}>
      {rows.length > 0 && (
        <div className="next-for-you">
          <div className="next-head">
            <b>{t(home.nextHeading)}</b>
            <span className="m">{t(home.nextCounts, { unread: props.nudges!.unread, waiting: waiting.total })}</span>
          </div>
          {(unfolded ? rows : shown).map(drawn)}
          {folded.length > 0 && (
            <button className="ghost link next-fold" onClick={() => setUnfolded(!unfolded)}>
              {unfolded ? t(home.nextFewer) : t(home.nextMore, { n: folded.length })}
            </button>
          )}
        </div>
      )}
      <b className="conductor-count">{waiting.total ? t(home.conductorAsks, { n: waiting.total }) : t(home.conductorNoAsks)}</b>
      {waiting.top.map((a) => {
        const item = needsItems([a])[0]!;
        const fresh = cards.get(a.id)?.readAt === null;
        const open = openAsks.has(a.id);
        return (
          <Fragment key={a.id}>
            {/* a phone held upright: the card is drawn under its line once pressed; elsewhere the line is not drawn */}
            <button className="ask-line" data-line={a.id} aria-expanded={open} onClick={() => setOpenAsks((o) => new Set(o.has(a.id) ? [...o].filter((k) => k !== a.id) : [...o, a.id]))}>
              {fresh && <span className="ask-line-new">{t(home.nextNew)}</span>}
              <span className="ask-line-title">
                <span className="badge ask-kind">{askKind(item)}</span> {askTitle(item)}
              </span>
              <span className="ask-line-fold">{open ? "▲" : "▼"}</span>
            </button>
            {fresh && <span className="next-new">{t(home.nextNew)}</span>}
            <NeedsRow {...props} item={item} whole asks={props.asks} onAnswer={onAnswer} />
          </Fragment>
        );
      })}
      <SaidLines lines={said} />
      {waiting.rest > 0 && (
        <button className="ghost link conductor-rest" onClick={props.onOpenAsks}>
          {t(home.conductorRest, { n: waiting.rest })}
        </button>
      )}
    </div>
  );
}
