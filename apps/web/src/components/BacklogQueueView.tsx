import { Fragment, useEffect, useRef, useState } from "react";
import { BacklogQueueLimits, MAX_RUNNERS, type BacklogAction, type BacklogItem, type BacklogQueue, type BacklogQueueEntry, type BacklogQueueInput, type GrantHead, type Workspace } from "@switchboard/protocol";
import { SelectBox, QueueAutoSwitch, QueueOutside } from "./BacklogSelect.tsx";
import { IssueLink } from "./BacklogOwner.tsx";
import { HolderLine } from "./HolderLine.tsx";
import { t } from "../i18n.ts";
import { backlog as m } from "../i18n/backlog.ts";
import { common } from "../i18n/common.ts";
import { queuePlaceInput, selectedAfterFailure } from "../backlogSelect.ts";
import { api } from "../api/index.ts";
import { dropIndex, filteredMove, heldWhilePlacing, holderNote, moveEntry, noteParts, noteSummary, noteUrlOf, queueChips, queueFacts, queueMarks, queueRowHolders, queueSaver, queueSections, queueSlotsInput, queueSlotsOver, rowHeld, withoutEntries, withWaiting, keyOf, type QueueRow } from "../backlogQueue.ts";
import { activeTaskLine, startButton } from "../inProgress.ts";
import { itemMarks } from "../backlogView.ts";
import { jstDateTime } from "../time.ts";
import { Decision, ItemDetail, ItemFacts } from "./Backlog.tsx";
import { EditToggle, SyncLine } from "./IssueEditor.tsx";

/**
 * One row of the queue view: the order number (waiting rows), the numbered title, the list row's facts and
 * marks, its buttons and 外す; ▶ opens what the list row shows under it (a needs-decision item: the question and the
 * answer box). `item` null = its workspace's backlog does not have it here: the number and 外す only.
 */
function QueueItem(props: { row: QueueRow; order: number | null; drag?: { dy: number | null; onDown: (e: React.PointerEvent<HTMLSpanElement>) => void; onMove: (e: React.PointerEvent<HTMLSpanElement>) => void; onUp: (e: React.PointerEvent<HTMLSpanElement>) => void; onCancel: () => void }; items: BacklogItem[]; auto: boolean; now: number; starting: number | null; onStart: (action: BacklogAction) => void; onContinue: (pbi: number) => void; onFirst?: () => void; top?: boolean; narrowed?: boolean; onRemove: () => void; held?: boolean; /** the workspace's limit, when it holds this waiting row */ heldAt?: number; /** a row waiting for its number: the title its creation was sent with */ waitTitle?: string; onOpenTask: (id: string) => void; onAnswered: (item: BacklogItem, grantHeads?: GrantHead[]) => void; onChanged: () => void; onError: (msg: string) => void }) {
  const { row, order } = props;
  const [open, setOpen] = useState(false);
  const i = row.item;
  const label = t(open ? m.closeTile : m.openTile);
  // one button for the stage, as the list row's (RowActions), short enough for a phone
  const action = i && !i.activeTaskId ? startButton(i) : null;
  // a row waiting for its number is named by its localId, as the server keys it
  const dataKey = `${row.entry.workspaceId}:${row.entry.number ?? `local:${row.entry.localId}`}`;
  const autoMarks = queueMarks(row.entry).map((x) => (
    <span key={x.key} className="mark" data-mark={x.key}>
      {x.label}
    </span>
  ));
  return (
    <div className={"queue-row" + (props.drag?.dy != null ? " dragging" : "")} data-queue={dataKey} data-issue={i?.url} style={props.drag?.dy != null ? { transform: `translateY(${props.drag.dy}px)` } : undefined}>
      <div className="queue-main">
        {props.drag ? (
          // drag to reorder — mouse and touch alike (Pointer Events); a long press is not needed, the handle does not scroll
          <span className="queue-handle" aria-label={t(m.queueDrag)} title={t(m.queueDrag)} data-queue-handle onPointerDown={props.drag.onDown} onPointerMove={props.drag.onMove} onPointerUp={props.drag.onUp} onPointerCancel={props.drag.onCancel}>
            ≡
          </span>
        ) : (
          <span className="queue-handle" aria-hidden />
        )}
        <span className="queue-order">{order ?? ""}</span>
        <div className="queue-body">
          {i ? (
            <>
              <div className="queue-title">
                <SelectBox item={i} /> <IssueLink workspaceId={i.workspaceId} number={i.number} url={i.url}>#{i.number}</IssueLink> {i.title}
              </div>
              <div className="queue-facts">
                <span>{queueFacts(i)}</span>
                {i.activeTaskId && <span className="mark run">{activeTaskLine(i.lastTask?.id === i.activeTaskId ? i.lastTask : null, props.now)}</span>}
                {itemMarks(i, props.auto).map((x) => (
                  <span key={x.key} className={"mark" + (x.warn ? " warn" : "")} data-mark={x.key}>
                    {x.label}
                  </span>
                ))}
                {i.decision && <span className="mark warn">{t(common.stageNeedsDecision)}</span>}
                {props.heldAt !== undefined && <span className="mark warn queue-held">{t(m.queueLimitHeld, { n: props.heldAt })}</span>}
                {autoMarks}
              </div>
              {/* a waiting row only: a row with its Task at work is not held */}
              {!i.activeTaskId && queueRowHolders(i, props.items).map((h) => <HolderLine key={h.what} what={h.what} owner={h.owner} now={props.now} onOpenTask={props.onOpenTask} />)}
            </>
          ) : row.entry.number === null ? (
            <>
              <div className="queue-title">{t(m.queueNumberWaiting)}</div>
              <div className="queue-facts">
                {props.waitTitle && <span>{props.waitTitle}</span>}
                {autoMarks}
              </div>
            </>
          ) : (
            <>
              <div className="queue-title muted">{t(m.queueUnread, { n: row.entry.number, workspace: row.entry.workspaceId })}</div>
              <div className="queue-facts">{autoMarks}</div>
            </>
          )}
        </div>
        <div className="queue-actions">
          {i?.activeTaskId && (
            <button className="queue-btn" onClick={() => props.onOpenTask(i.activeTaskId!)}>
              {t(m.queueOpenTask)}
            </button>
          )}
          {action && (
            <button className="queue-btn" disabled={props.starting !== null} onClick={() => props.onStart(action[0])}>
              {action[1]}
            </button>
          )}
          {i?.closable && !i.activeTaskId && (
            <button className="queue-btn" disabled={props.starting !== null} onClick={() => props.onStart("close")}>
              {t(m.close)}
            </button>
          )}
          {props.onFirst && (
            // a waiting row only; the first one of the rows shown is already at the top. Narrowed, it sends an order made on
            // the rows shown, which would undo a place not answered yet (`held`), as a drag does
            <button className="queue-btn" data-queue-first disabled={props.top || (props.narrowed && props.held)} onClick={props.onFirst}>
              {t(m.queueToTop)}
            </button>
          )}
          <button className="queue-btn" data-queue-remove disabled={props.held} onClick={props.onRemove}>
            {t(m.queueRemove)}
          </button>
          {i && (
            <button className="queue-btn queue-open" aria-expanded={open} aria-label={label} title={label} data-open-tile onClick={() => setOpen(!open)}>
              {open ? "▼" : "▶"}
            </button>
          )}
        </div>
      </div>
      {i && open && (
        <div className="backlog-tile-detail">
          {i.stage === "needs-decision" ? (
            <>
              <SyncLine sync={i.sync} />
              <Decision item={i} onAnswered={props.onAnswered} onError={props.onError} />
              <EditToggle target={i} onChanged={props.onChanged} onError={props.onError} />
            </>
          ) : (
            <>
              {/* the list row's facts: its last stage Task, a stopped or waiting one too, opens from here */}
              <div className="row backlog-item">
                <ItemFacts item={i} now={props.now} onOpenTask={props.onOpenTask} />
              </div>
              <ItemDetail item={i} items={props.items} auto={props.auto} starting={props.starting} onStart={props.onContinue} onOpenTask={props.onOpenTask} onChanged={props.onChanged} onError={props.onError} />
            </>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * The queue view: the backlog queue's on / off and how many run at once, its last decision, then the running
 * and the waiting PBIs in order (先頭へ, 外す), the PBIs not in it (a box on each row; the selection bar's 先頭に入れる / 末尾に入れる add the chosen ones) and the newest left ones (folded). Every
 * change is saved at once (`PUT /api/backlog/queue`); no save button, no draft.
 */
export function QueueView(props: { queue: BacklogQueue; maxRunners: number | null; items: BacklogItem[]; syncs: Array<{ workspaceId: string; backlog: "github" | "switchboard"; creates: Array<{ localId: string; title: string }> }>; workspace: Workspace | null; onWorkspace: (w: Workspace) => void; inView: (workspaceId: string) => boolean; auto: Record<string, boolean>; now: number; starting: number | null; onSave: (input: BacklogQueueInput) => unknown; held: boolean; onSelect: (entries: BacklogQueueEntry[]) => void; onStart: (item: BacklogItem, action: BacklogAction) => void; onOpenTask: (id: string) => void; onAnswered: (item: BacklogItem, grantHeads?: GrantHead[]) => void; onChanged: () => void; onError: (msg: string) => void }) {
  const { queue, items } = props;
  const s = queueSections(queue, items);
  // the concurrency field's text while it is edited: saved as soon as it is a whole number in the run slots' range; on blur it shows the saved value again
  const [slots, setSlots] = useState(String(queue.concurrency));
  useEffect(() => setSlots(String(queue.concurrency)), [queue.concurrency]);
  const slotsOver = queueSlotsOver(queue.concurrency, props.maxRunners);
  // the waiting row being dragged — by its entry, with the waiting entries when it was taken, where the pointer
  // started, how far it moved, and the other rows' middles then
  const [drag, setDrag] = useState<{ key: string; keys: string[]; startY: number; dy: number; mid: number; mids: number[] } | null>(null);
  const waitingList = useRef<HTMLDivElement>(null);
  const entryKey = keyOf;
  // the workspace the rows are narrowed to: a screen state only (not saved, not in the URL); one with no row any more shows all
  const [filter, setFilter] = useState<string | null>(null);
  const chips = queueChips(queue, s);
  const limitMax = BacklogQueueLimits.valueType.maxValue ?? 0;
  const chip = chips.find((c) => c.workspaceId === filter);
  const only = chip ? chip.workspaceId : null;
  const runningEntries = s.running.map((r) => r.entry);
  const waitingEntries = s.waiting.map((r) => r.entry);
  const shownRunning = s.running.filter((r) => only === null || r.entry.workspaceId === only);
  const shownWaiting = s.waiting.filter((r) => only === null || r.entry.workspaceId === only);
  const waitingKeys = shownWaiting.map((r) => entryKey(r.entry));
  const heldAt = (r: QueueRow) => {
    const c = chips.find((x) => x.workspaceId === r.entry.workspaceId);
    return c && rowHeld(c, r.item) ? c.limit! : undefined;
  };
  // the order of the rows shown changed: the whole waiting list, or (narrowed) that workspace's rows among themselves
  const reorder = (from: number, to: number): BacklogQueueInput => ({ items: only === null ? withWaiting(queue, runningEntries, moveEntry(waitingEntries, from, to)) : filteredMove(queue, runningEntries, waitingEntries, only, from, to) });
  const dragOf = (n: number) => {
    const key = waitingKeys[n]!;
    return {
      dy: drag?.key === key ? drag.dy : null,
      onDown: (e: React.PointerEvent<HTMLSpanElement>) => {
        const rows = [...(waitingList.current?.querySelectorAll<HTMLElement>(":scope > .queue-row") ?? [])].map((r) => r.getBoundingClientRect());
        if (!rows[n] || props.held) return; // an order made on what is shown would undo a place not answered yet
        e.currentTarget.setPointerCapture(e.pointerId);
        e.preventDefault();
        const mid = (r: DOMRect) => r.top + r.height / 2;
        setDrag({ key, keys: waitingKeys, startY: e.clientY, dy: 0, mid: mid(rows[n]!), mids: rows.filter((_, i) => i !== n).map(mid) });
      },
      onMove: (e: React.PointerEvent<HTMLSpanElement>) => {
        if (drag?.key === key) setDrag({ ...drag, dy: e.clientY - drag.startY });
      },
      // the browser took the gesture away (a scroll, another app): the row goes back, nothing is saved
      onCancel: () => {
        if (drag?.key === key) setDrag(null);
      },
      onUp: (e: React.PointerEvent<HTMLSpanElement>) => {
        if (drag?.key !== key) return;
        setDrag(null);
        // the waiting rows changed while it was dragged (a reload, a row that started): where it was dropped no longer means the same, nothing is saved
        if (drag.keys.join() !== waitingKeys.join() || props.held) return;
        const to = dropIndex(drag.mids, drag.mid + (e.clientY - drag.startY));
        if (to !== n) props.onSave(reorder(n, to));
      },
    };
  };
  // n = the row's place among the rows shown (a waiting row's drag and 先頭へ count from it; the order number is the whole queue's)
  const row = (r: QueueRow, order: number | null, n = 0) => (
    <QueueItem
      key={entryKey(r.entry)}
      row={r}
      order={order}
      drag={order !== null ? dragOf(n) : undefined}
      top={n === 0}
      narrowed={only !== null}
      heldAt={order !== null ? heldAt(r) : undefined}
      waitTitle={r.entry.number === null ? props.syncs.filter((s) => s.workspaceId === r.entry.workspaceId).flatMap((s) => s.creates).find((c) => c.localId === r.entry.localId)?.title : undefined}
      items={items}
      auto={r.item ? (props.auto[r.item.workspaceId] ?? false) : false}
      now={props.now}
      starting={props.starting}
      onStart={(action) => r.item && props.onStart(r.item, action)}
      onContinue={(pbi) => r.item && props.onStart({ ...r.item, number: pbi }, "complete")}
      // narrowed, it moves within the workspace's rows only (the others keep their places); whole, it is a place as before
      onFirst={order !== null ? () => props.onSave(only === null ? queuePlaceInput(queue, [r.entry], "first") : reorder(n, 0)) : undefined}
      onRemove={() => props.onSave({ items: withoutEntries(queue, [r.entry]) })}
      held={props.held}
      onOpenTask={props.onOpenTask}
      onAnswered={props.onAnswered}
      onChanged={props.onChanged}
      onError={props.onError}
    />
  );
  const note = queue.lastNote ? noteSummary(queue.lastNote) : null;
  // the workspace a note line starts with (`<name>: `); `noteParts` links only a line whose name is one workspace's
  const noteWorkspace = (l: string) => items.find((i) => i.workspaceName === /^([^:：]+)[:：] /.exec(l)?.[1])?.workspaceId ?? "";
  // a line's numbers as links to the Issues / PRs of its workspace
  const linked = (l: string, line = l) =>
    noteParts(line, (ws) => noteUrlOf(items, ws)).map((p, k) =>
      typeof p === "string" ? (
        <Fragment key={k}>{p}</Fragment>
      ) : (
        <IssueLink key={k} workspaceId={noteWorkspace(l)} number={p.number} url={p.url}>
          {p.text}
        </IssueLink>
      ),
    );
  // a holder line (`PR #n が k 件を止めている`) is said with its owner, and opens that Task
  const noteLine = (l: string) => {
    const h = holderNote(l, items, (ws) => noteUrlOf(items, ws));
    return h ? <HolderLine what={linked(l, h.text)} owner={h.owner} now={props.now} onOpenTask={props.onOpenTask} /> : linked(l);
  };
  return (
    <>
      <section className="card queue" data-queue-enabled={queue.enabled}>
        <div className="queue-bar">
          <label className="queue-switch">
            <input type="checkbox" role="switch" data-queue-switch checked={queue.enabled} onChange={(e) => props.onSave({ enabled: e.target.checked })} />
            <span className="queue-switch-track" aria-hidden />
            {t(m.queueEnabled)}
          </label>
          <span className="queue-slots" style={{ display: "inline-flex", flexDirection: "column" }}>
            <span>
              <label>
                {t(m.queueConcurrency)}{" "}
                <input
                  type="number"
                  data-queue-concurrency
                  min={MAX_RUNNERS.min}
                  max={MAX_RUNNERS.max}
                  step={1}
                  value={slots}
                  onChange={(e) => {
                    setSlots(e.target.value);
                    const n = queueSlotsInput(e.target.value);
                    if (n !== null && n !== queue.concurrency) props.onSave({ concurrency: n as BacklogQueue["concurrency"] });
                  }}
                  onBlur={() => setSlots(String(queue.concurrency))}
                />
              </label>
              {props.maxRunners !== null && <span className="hint"> {t(m.queueSlotsLimit, { n: props.maxRunners })}</span>}
            </span>
            {slotsOver !== null && <span className="hint queue-slots-over">{t(m.queueSlotsOver, { n: slotsOver })}</span>}
          </span>
          <span className="hint">{t(m.queueHow)}</span>
        </div>
        {props.workspace && <QueueAutoSwitch workspace={props.workspace} onChanged={props.onWorkspace} onError={props.onError} />}
        {/* the last decision in one line with its time; every reason folded */}
        {queue.lastNote && note && (
          <details className="queue-note">
            <summary className="hint">
              <span className="queue-note-line">{t(m.queueLastNote, { text: `${queue.lastNoteAt ? `${jstDateTime(queue.lastNoteAt)} ` : ""}${note.line}${note.rest ? t(m.queueNoteRest, { n: note.rest }) : ""}` })}</span>
            </summary>
            <ul>
              {queue.lastNote.split("\n").filter(Boolean).map((l, n) => (
                <li key={n} className="hint">
                  {noteLine(l)}
                </li>
              ))}
            </ul>
          </details>
        )}
        {queue.enabled && Object.values(props.auto).some(Boolean) && <div className="hint">{t(m.queueAuto)}</div>}
        {/* one chip per workspace in the queue: a press narrows the rows to it (its limit shows below), すべて goes back */}
        {chips.length > 0 && (
          <div className="queue-chips" role="group" aria-label={t(m.queueChipsLabel)}>
            <button type="button" className="queue-chip" aria-pressed={only === null} data-queue-chip="all" onClick={() => setFilter(null)}>
              {t(m.queueAll)} {t(m.queueChip, { running: s.running.length, limit: queue.concurrency, waiting: s.waiting.length })}
            </button>
            {chips.map((c) => (
              <button key={c.workspaceId} type="button" className="queue-chip" aria-pressed={only === c.workspaceId} data-queue-chip={c.workspaceId} onClick={() => setFilter(c.workspaceId)}>
                {c.name} {t(m.queueChip, { running: c.running, limit: c.limit === null ? t(m.queueNoLimit) : c.limit, waiting: c.waiting })}
              </button>
            ))}
          </div>
        )}
        {chip && (
          <div className="queue-limit" data-queue-limit-row>
            <label>
              {t(m.queueLimit)}{" "}
              <input
                type="number"
                min={0}
                max={limitMax}
                data-queue-limit
                value={chip.limit ?? ""}
                onChange={(e) => {
                  const v = e.target.valueAsNumber;
                  if (Number.isInteger(v) && v >= 0 && v <= limitMax) props.onSave({ limits: { ...queue.limits, [chip.workspaceId]: v } });
                }}
              />
            </label>
            <label>
              <input
                type="checkbox"
                data-queue-no-limit
                checked={chip.limit === null}
                onChange={(e) => {
                  const limits = { ...queue.limits };
                  if (e.target.checked) delete limits[chip.workspaceId];
                  else limits[chip.workspaceId] = 1;
                  props.onSave({ limits });
                }}
              />{" "}
              {t(m.queueNoLimit)}
            </label>
            {chip.limit === 0 && <span className="hint">{t(m.queueLimitZeroHint)}</span>}
          </div>
        )}
        <div className="queue-h">
          {t(m.queueRunning)} <span className="hint">{s.running.length} / {queue.concurrency}</span>
        </div>
        <div className="queue-list">{shownRunning.map((r) => row(r, null))}</div>
        <div className="queue-h">
          {t(m.queueWaiting)} <span className="hint">{shownWaiting.length}</span>
        </div>
        {queue.items.length === 0 && <div className="muted">{t(m.queueEmpty)}</div>}
        <div className="queue-list" ref={waitingList}>
          {shownWaiting.map((r, n) => row(r, s.waiting.indexOf(r) + 1, n))}
        </div>
        {shownWaiting.length > 1 && <div className="hint">{t(m.queueDragHint)}</div>}
        <details className="queue-ended">
          <summary className="hint">{t(m.queueEnded)}</summary>
          <ul>
            {s.ended.map((x) => (
              <li key={`${x.workspaceId}:${x.number}:${x.at}`} className="hint">
                #{x.number} {x.title} · {t({ closed: m.queueEndedClosed, removed: m.queueEndedRemoved, derived: m.queueEndedDerived }[x.reason])} · {jstDateTime(x.at)}
              </li>
            ))}
          </ul>
        </details>
      </section>
      <QueueOutside queue={queue} items={items} syncs={props.syncs} inView={props.inView} auto={props.auto} onSelect={props.onSelect} />
    </>
  );
}

/**
 * The queue's saves: each change shows at once and is sent after the one before it (queueSaver); a place shows the queue
 * as it is until its answer. `sendChosen` (the selection bar) clears the selection at once, and a failed send puts it
 * back to press again. `held` is on from a place until every save sent is settled (heldWhilePlacing).
 */
export function useQueueSave(deps: { setQueue: (f: (q: BacklogQueue | null) => BacklogQueue | null) => void; setMaxRunners: (n: number | null) => void; selected: BacklogQueueEntry[]; setSelected: (f: (s: BacklogQueueEntry[]) => BacklogQueueEntry[]) => void; onError: (msg: string) => void }) {
  // the selection the bar sent, with the input it sent
  const barSent = useRef<{ input: BacklogQueueInput; chosen: BacklogQueueEntry[] } | null>(null);
  const [held, setHeld] = useState(false);
  const [saveQueue] = useState(() =>
    heldWhilePlacing(
      queueSaver<BacklogQueue, BacklogQueueInput>({
        send: (input) => api.saveBacklogQueue(input),
        show: (f) => deps.setQueue(f),
        apply: (q, input) => (input.place ? q : { ...q, ...input }),
        // the run slots' limit is read with the queue (the screen reads it on load too)
        reread: () => api.backlogQueue().then((q) => (api.settings().then((st) => deps.setMaxRunners(st.maxRunners), () => deps.setMaxRunners(null)), q)),
        failed: (e, input) => (deps.onError(t(m.queueSaveFailed, { error: String((e as Error).message ?? e) })), barSent.current?.input === input && deps.setSelected((s) => selectedAfterFailure(barSent.current!.chosen, s))),
      }),
      setHeld,
    ),
  );
  const sendChosen = (input: BacklogQueueInput) => ((barSent.current = { input, chosen: deps.selected }), deps.setSelected(() => []), saveQueue(input));
  return { saveQueue, sendChosen, held };
}
