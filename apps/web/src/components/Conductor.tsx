import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { flushSync } from "react-dom";
import { countsAsUnread, type Ask, type AskAnswer, type AskAnswerResult, type ConductorRead, type EventEnvelope, type GrantHead, type NudgeList, type PendingApproval, type TaskStopMark, type TaskSummary, type Workspace } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { OLDER_PAGE, type TaskDetail } from "../api/tasks.ts";
import { conductorRows, conversationAsks, conversationMarkdown, cutLine, followUpText, partedByPerson, resultLinks, rowText, spanStart, turnState, unreadFrom, type ConductorRow, type ResultRow, type ReturnRow } from "../conductor.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { useMdView } from "../mdView.ts";
import { workspaceTag } from "../taskList.ts";
import { jstDateTime, jstTime } from "../time.ts";
import { AttachButton, AttachmentBar, AttachmentGallery, useAttachments, useDropZone } from "./Attachments.tsx";
import { IssueLink } from "./BacklogOwner.tsx";
import { Markdown } from "./Markdown.tsx";
import { ConductorAsks, type AskCards } from "./ConductorAsks.tsx";
import { ConductorPatrol, Proposal } from "./ConductorPatrol.tsx";
import { ConductorReports } from "./ConductorReports.tsx";
import { ConductorReturn } from "./ConductorReturn.tsx";
import { ConductorWatch } from "./ConductorWatch.tsx";
import { firstToDo, NextForYou } from "./NextForYou.tsx";
import { CopyButton, WorkspaceTag } from "./ui.tsx";

/** What the conversation reads from the app: the Task's detail kept like any open Task's, and every Workspace's questions. */
export type ConversationSource = {
  details: Record<string, TaskDetail>;
  load: (id: string) => Promise<void>;
  loadOlder: (id: string) => Promise<EventEnvelope[]>;
  /** The questions of every Workspace, whatever the header's scope: there is one conversation for all of them. */
  asks: Ask[] | null;
  approvals: PendingApproval[];
  tasks: TaskSummary[];
  /** What of the conductor's conversation has not been read, as the daemon last said and what arrived since. */
  unread: ConductorRead | null;
  /** What moved that the person is told of; null until the first read came. */
  nudges: NudgeList | null;
  onReadNudges: (ids: string[]) => void;
  onCloseNudges: (ids: string[]) => void;
  onOpenBacklog: () => void;
};

type Props = ConversationSource & {
  workspaces: Workspace[];
  stopMarks: Record<string, TaskStopMark> | null;
  onAnswer: (ask: Ask, answer: AskAnswer, seen?: GrantHead[]) => Promise<AskAnswerResult | void>;
  onApprovalAnswered: (a: PendingApproval) => void;
  onAsksChanged: () => void;
  onOpenTask: (id: string) => void;
  onOpenAsks: () => void;
  onError: (msg: string) => void;
  /** A phone held upright: what waits on the person is open in the conversation's place (the strip's press). */
  digestOpen: boolean;
  onDigest: (open: boolean) => void;
  /** A stuck schedule or a stalled queue: the strip marks it. */
  alert: boolean;
  /** The form that starts a Task directly, over the same words and files as the box. */
  compose: (draft: { text: string; onText: (v: string) => void; gone: number }, attach: ReturnType<typeof useAttachments>) => ReactNode;
};

/** How near the view's bottom the conversation's end counts as being read: what arrives then is followed. */
const AT_END_PX = 60;

/** How long after a press outside the box it is closed: the press's click has arrived by then. */
const PRESS_OVER_MS = 100;

/** How long after a failed read of what the view starts from it is asked again. */
const RETRY_MS = 2000;

/** The conductor's conversation at the top of Home: what the person does next (what moved, and the questions), what it watches, what was said, and the box. */
export function Conductor(props: Props) {
  const [taskId, setTaskId] = useState<string | null>(null);
  const [read, setRead] = useState(false);
  // the whole conversation's start and size, of which the screen holds the last page alone
  const [span, setSpan] = useState<{ since: number | null; exchanges: number } | null>(null);
  // where the person had read to when the screen was opened, or came back into view: the unread line stands by it
  const [anchor, setAnchor] = useState<ConductorRead | null>(null);
  const [visible, setVisible] = useState(() => document.visibilityState === "visible");
  // whether the view is where it was to start from: nothing is marked read before
  const [placed, setPlaced] = useState(false);
  useEffect(() => {
    let alive = true;
    let again: ReturnType<typeof setTimeout> | undefined;
    const open = (retried = false): Promise<void> =>
      api.conductor().then(
        (c) => {
          if (!alive) return;
          setTaskId((id) => id ?? c.taskId);
          setSpan(c);
          setAnchor(c);
          setRead(true);
        },
        (e) => {
          if (!alive) return;
          if (!retried) props.onError(String((e as Error).message ?? e));
          // without it nothing is marked read: asked again while the screen is looked at (coming back asks by itself)
          clearTimeout(again);
          if (document.visibilityState === "visible") again = setTimeout(() => void open(true), RETRY_MS);
        },
      );
    const onVisibility = () => {
      const seen = document.visibilityState === "visible";
      setVisible(seen);
      // what came while hidden is not read: the line is decided again on the way back
      setPlaced(false);
      setAnchor(null);
      clearTimeout(again);
      if (seen) void open();
    };
    document.addEventListener("visibilitychange", onVisibility);
    void open();
    return () => {
      alive = false;
      clearTimeout(again);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);
  const detail = taskId ? props.details[taskId] : undefined;
  const held = !!detail;
  useEffect(() => {
    if (taskId && !held) void props.load(taskId);
  }, [taskId, held]);

  // the first event of a page that found nothing full before it: there is no more to read back
  const [olderEndAt, setOlderEndAt] = useState<number | null>(null);
  const unreadAt = anchor && anchor.unread > 0 ? anchor.readSeq : null;
  const from = useMemo(() => (unreadAt === null ? null : unreadFrom(detail?.events ?? [], unreadAt)), [detail?.events, unreadAt]);
  // the pages held reach back to the read position: a turn end at or before it, or the first event there is
  const reaches = useMemo(() => unreadAt === null || (detail?.events ?? []).some((e) => e.seq <= unreadAt && e.ev.t === "session.end") || (detail?.events[0]?.seq ?? 1) <= 1 || detail?.events[0]?.seq === olderEndAt, [detail?.events, unreadAt, olderEndAt]);
  const rows = useMemo(() => conductorRows(detail?.events ?? [], from === null || !reaches ? undefined : { from, readSeq: unreadAt! }), [detail?.events, from, reaches, unreadAt]);
  const lastStatus = useMemo(() => detail?.events.filter((e) => e.ev.t === "status" && e.ev.text !== "thinking").at(-1)?.ev, [detail?.events]);
  const state = detail ? turnState(detail.task, lastStatus?.t === "status" ? lastStatus.text : undefined) : null;
  // a message written while the screen is open: the count is of the whole conversation, so it is read again
  const lastSaid = detail?.events.filter((e) => e.ev.t === "message.delta" && e.ev.role === "user").at(-1)?.seq;
  useEffect(() => {
    if (lastSaid !== undefined) api.conductor().then(setSpan, (e) => props.onError(String((e as Error).message ?? e)));
  }, [lastSaid]);
  const parted = useMemo(() => partedByPerson(detail?.events ?? []), [detail?.events]);
  // the reply being written: its copy says it holds what has come so far
  const lastMessage = [...rows].reverse().find((r) => r.kind === "user" || r.kind === "assistant");
  const writing = state?.kind === "working" && lastMessage?.kind === "assistant" ? lastMessage.key : null;
  const waiting = props.asks ? conversationAsks(props.asks) : null;
  // a change of how the person is told comes with no message of its own: the conversation's record of it says so
  const rulesRev = useMemo(() => detail?.events.filter((e) => e.ev.t === "conduct.result" && e.ev.op === "notify").at(-1)?.seq, [detail?.events]);
  // what the conductor watches stands above the conversation: the view is placed once it is there
  const [watched, setWatched] = useState(false);

  // an operation the app carried out may have answered a question: no listed Task has to move for it
  const lastResult = rows.filter((r) => r.kind === "result").at(-1)?.key;
  const seenResult = useRef<string | undefined>(undefined);
  const wasRead = useRef(false);
  useEffect(() => {
    if (!held) return;
    if (wasRead.current && lastResult !== seenResult.current) props.onAsksChanged();
    wasRead.current = true;
    seenResult.current = lastResult;
  }, [held, lastResult]);

  const root = useRef<HTMLElement>(null);
  const end = useRef<HTMLDivElement>(null);
  const follow = useRef(false);
  const log = useRef<HTMLDivElement>(null);
  const box = useRef<BoxHandle>(null);
  // Drawn on a phone held upright alone (CSS): its height says whether this is one.
  const strip = useRef<HTMLButtonElement>(null);
  // read by the scroll listener: while the strip is open, what scrolls is not the conversation
  const digest = useRef(props.digestOpen);
  digest.current = props.digestOpen;
  // where the box sends: always the conductor on arriving. Under the direct form the conversation ends above the form.
  const [direct, setDirect] = useState(false);
  const toEnd = () => (direct ? log.current : end.current)?.scrollIntoView({ block: "end" });
  // the box is being used: on a phone it is one line until then, and it grows over what was at the view's bottom
  const [engaged, setEngaged] = useState(false);
  useLayoutEffect(() => {
    // where the strip is not drawn (a PC) the box does not change its height
    if (strip.current?.offsetHeight && engaged && follow.current && !direct && !props.digestOpen) toEnd();
  }, [engaged]);
  useEffect(() => {
    const main = root.current?.closest(".main");
    if (!main) return;
    const onScroll = () => {
      if (end.current && !digest.current) follow.current = Math.abs(end.current.getBoundingClientRect().bottom - main.getBoundingClientRect().bottom) < AT_END_PX;
    };
    main.addEventListener("scroll", onScroll, { passive: true });
    return () => main.removeEventListener("scroll", onScroll);
  }, []);
  const lastSeq = detail?.events.at(-1)?.seq;
  useEffect(() => {
    // not under the direct form: the view would move away from what is being written there. Not while hidden either
    if (follow.current && !direct && !props.digestOpen && document.visibilityState === "visible") toEnd();
  }, [lastSeq]);

  // 「以前の会話を読む」: the page before the first event held; a short page is the start. The view keeps its place.
  const firstSeq = detail?.events[0]?.seq ?? 1;
  const [loadingOlder, setLoadingOlder] = useState(false);
  const fromBottom = useRef<number | null>(null);
  // the read back to the unread line failed: asked again after a while, and nothing is marked read till the line is reached
  const [olderFailed, setOlderFailed] = useState(false);
  const olderTold = useRef(false);
  useEffect(() => {
    if (!olderFailed) return;
    const again = setTimeout(() => setOlderFailed(false), RETRY_MS);
    return () => clearTimeout(again);
  }, [olderFailed]);
  const loadOlder = (byPerson: boolean) => {
    if (!taskId) return;
    const main = root.current?.closest(".main");
    fromBottom.current = main ? main.scrollHeight - main.scrollTop : null;
    setLoadingOlder(true);
    props
      .loadOlder(taskId)
      .then((page) => {
        olderTold.current = false;
        if (page.length < OLDER_PAGE) setOlderEndAt(page[0]?.seq ?? firstSeq);
      })
      .catch((e) => {
        setOlderFailed(true);
        if (byPerson || !olderTold.current) props.onError(String((e as Error).message ?? e));
        olderTold.current = true;
      })
      .finally(() => setLoadingOlder(false));
  };
  useLayoutEffect(() => {
    const main = root.current?.closest(".main");
    if (main && fromBottom.current !== null && !props.digestOpen) main.scrollTop = main.scrollHeight - fromBottom.current;
    fromBottom.current = null;
  }, [firstSeq]);

  // The strip's press: what it holds is read from its top, and closing it comes back to where the conversation was.
  const kept = useRef<{ top: number; fromBottom: number; first: number; last: number | undefined } | null>(null);
  const pressStrip = () => {
    const main = root.current?.closest(".main");
    if (main && !props.digestOpen) kept.current = { top: main.scrollTop, fromBottom: main.scrollHeight - main.scrollTop, first: firstSeq, last: lastSeq };
    props.onDigest(!props.digestOpen);
  };
  useLayoutEffect(() => {
    const main = root.current?.closest(".main");
    if (!main) return;
    if (props.digestOpen) {
      main.scrollTop = 0;
      return;
    }
    const was = kept.current;
    kept.current = null;
    if (!was) return;
    // what arrived meanwhile is followed by one who was at the end; pages read back meanwhile are above the place
    if (follow.current && !direct && was.last !== lastSeq) toEnd();
    else main.scrollTop = was.first === firstSeq ? was.top : main.scrollHeight - was.fromBottom;
  }, [props.digestOpen]);
  // 「会話の最新へ」 of the heading: on a phone held upright it is behind the strip, which it closes
  const latest = () => {
    if (!props.digestOpen) return toEnd();
    kept.current = null;
    props.onDigest(false);
    requestAnimationFrame(toEnd);
  };
  // turned to a width with no strip, nothing could close it
  useEffect(() => {
    if (!props.digestOpen) return;
    const check = () => {
      if (strip.current?.offsetHeight) return;
      // the place kept is the other width's: what was being read stays in view instead, and what arrives does not move it
      kept.current = null;
      follow.current = false;
      props.onDigest(false);
    };
    window.addEventListener("resize", check);
    return () => window.removeEventListener("resize", check);
  }, [props.digestOpen]);

  // Where the view starts: on the unread line when there is one, whatever waits above it; else, the first time, on the last
  // of the conversation with nothing to answer and nothing told as moved, and on the top with either. On a phone held
  // upright both are behind the strip, so it is the last of the conversation.
  const unreadLine = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  const lineDrawn = rows.some((r) => r.kind === "unread");
  useLayoutEffect(() => {
    if (placed || props.digestOpen || !visible || !anchor || !waiting || !props.nudges || !watched || !read || (taskId && !held)) return;
    if (unreadAt !== null && detail) {
      if (!reaches && !loadingOlder && !olderFailed) loadOlder(false);
      // not back at it yet, or what the daemon counted has not all come
      if (!lineDrawn) return;
    }
    // back in view under the direct form: the view stays on what is being written there
    if (opened.current && direct) {
      // nothing to move
    } else if (lineDrawn) {
      follow.current = false;
      // the view does not keep its place for the pages read on the way to the line
      fromBottom.current = null;
      unreadLine.current?.scrollIntoView({ block: "start" });
    } else if (opened.current ? follow.current : (!!strip.current?.offsetHeight || (waiting.total === 0 && !props.nudges.nudges.length)) && rows.length) {
      follow.current = true;
      toEnd();
    }
    opened.current = true;
    setPlaced(true);
  }, [placed, visible, anchor, !!waiting, !!props.nudges, watched, read, taskId, held, reaches, lineDrawn, loadingOlder, olderFailed, props.digestOpen]);

  // Read = the conversation's end has been in view while the screen is visible. Watched only once the view is placed, so
  // what the page shows on the way there does not count. The box stuck over the bottom hides what is under it.
  const tail = useRef<HTMLDivElement>(null);
  // null while nothing watches the end
  const [atTail, setAtTail] = useState<boolean | null>(null);
  useEffect(() => {
    const main = root.current?.closest(".main");
    if (!placed || !main || !tail.current) return;
    const covered = direct ? 0 : Math.max(0, (root.current?.querySelector<HTMLElement>(".conductor-box")?.offsetHeight ?? 0) - 24);
    const watch = new IntersectionObserver((seen) => setAtTail(seen.at(-1)!.isIntersecting), { root: main, rootMargin: `0px 0px -${covered}px 0px` });
    watch.observe(tail.current);
    return () => {
      watch.disconnect();
      setAtTail(null);
    };
  }, [placed, direct, engaged]);
  const lastArrived = useMemo(() => detail?.events.filter((e) => countsAsUnread(e.ev)).at(-1)?.seq ?? 0, [detail?.events]);
  const sent = useRef(0);
  useEffect(() => {
    if (!atTail || !placed || !visible || !props.unread?.unread || lastArrived <= sent.current) return;
    sent.current = lastArrived;
    // not sent: it stays unread, and goes with the next look at the end
    api.readConductor(lastArrived).catch(() => {
      sent.current = 0;
    });
  }, [atTail, placed, visible, lastArrived, props.unread?.unread]);

  // 「新しい話を始める」: the line it makes arrives as any other record, and is followed
  const [cutting, setCutting] = useState(false);
  const cut = () => {
    follow.current = true;
    setCutting(true);
    api
      .cutConductor()
      .catch((e) => props.onError(String((e as Error).message ?? e)))
      .finally(() => setCutting(false));
  };

  return (
    <section className="conductor" ref={root} aria-label={t(home.conductorHeading)}>
      <button ref={strip} className="conductor-strip" aria-expanded={props.digestOpen} onClick={pressStrip}>
        <span className="conductor-strip-what">
          <span className="conductor-strip-head">
            <b>{t(home.nextHeading)}</b>
            {waiting && <span> {t(home.nextCounts, { unread: props.nudges?.unread ?? 0, waiting: waiting.total })}</span>}
          </span>
          {!props.digestOpen && <span className="conductor-strip-top">{firstToDo(props.asks, props.nudges)}</span>}
        </span>
        {props.alert && (
          <span className="conductor-strip-alert" role="img" aria-label={t(home.stripAlert)}>
            ⚠
          </span>
        )}
        <span className="conductor-strip-fold">{props.digestOpen ? `${t(home.bandClose)} ▲` : `${t(home.bandOpen)} ▼`}</span>
      </button>
      <div className="row head">
        <h5>{t(home.conductorHeading)}</h5>
        {rows.length > 0 && (
          <button className={`ghost conductor-latest${direct ? " direct" : ""}`} onClick={latest}>
            {t(home.conductorLatest)}
          </button>
        )}
        {detail && rows.length > 0 && (
          // the screen holds the last page alone: the whole record is read at the press
          <CopyButton label={t(home.conductorCopyAll)} text={() => api.taskSince(detail.task.id, 0).then((d) => conversationMarkdown(conductorRows(d.events), { workspaces: props.workspaces, tasks: props.tasks }))} partial={state?.kind === "working"} onError={props.onError} />
        )}
        {detail && rows.length > 0 && (
          <button className="ghost conductor-new" disabled={cutting || state !== null || parted || !span?.exchanges} onClick={cut}>
            {t(home.conductorNewTopic)}
          </button>
        )}
      </div>
      {/* nothing until the questions are read: they come in the same draw as the cards' own */}
      {waiting && (
        <NextForYou
          asks={props.asks!}
          nudges={props.nudges}
          approvals={props.approvals}
          tasks={props.tasks}
          workspaces={props.workspaces}
          stopMarks={props.stopMarks}
          onAnswer={props.onAnswer}
          onApprovalAnswered={props.onApprovalAnswered}
          onOpenTask={props.onOpenTask}
          onOpenAsks={props.onOpenAsks}
          onError={props.onError}
          onReadNudges={props.onReadNudges}
          onCloseNudges={props.onCloseNudges}
          onOpenBacklog={props.onOpenBacklog}
        />
      )}
      {/* drawn as soon as it is read: it does not wait for the questions, which take longer on a full instance */}
      <ConductorWatch nudges={props.nudges} rulesRev={rulesRev} workspaces={props.workspaces} onOpenTask={props.onOpenTask} onError={props.onError} onDrawn={() => setWatched(true)} />
      <div className="conductor-log" ref={log}>
        {detail && span && span.since !== null && (
          <div className="conductor-cut conductor-span">
            <span title={jstDateTime(span.since)}>{t(home.conductorSpan, { since: spanStart(span.since), n: span.exchanges })}</span>
            {firstSeq > 1 && firstSeq !== olderEndAt && (
              <button className="ghost older" disabled={loadingOlder} onClick={() => loadOlder(true)}>
                {t(home.conductorOlder)}
              </button>
            )}
          </div>
        )}
        {taskId && !detail && <div className="muted">{t(home.loading)}</div>}
        {rows.map((r) => (
          <Row key={r.key} unreadRef={unreadLine} row={r} partial={r.key === writing} asks={props.asks} workspaces={props.workspaces} tasks={props.tasks} onError={props.onError} onOpenTask={props.onOpenTask} onOpenAsks={props.onOpenAsks} onFollowUp={(row) => box.current?.followUp(row)} cards={props.asks && { asks: props.asks, approvals: props.approvals, tasks: props.tasks, workspaces: props.workspaces, stopMarks: props.stopMarks, onAnswer: props.onAnswer, onApprovalAnswered: props.onApprovalAnswered, onOpenTask: props.onOpenTask, onOpenAsks: props.onOpenAsks, onError: props.onError }} />
        ))}
        {state && (
          <div className="hint" role="status">
            {state.kind === "working" ? t(home.conductorWorking) : state.kind === "background" ? t(home.conductorBackground) : t(home.conductorQueued)}
            {state.why && <span> {state.why}</span>}
          </div>
        )}
      </div>
      <div className="conductor-tail" ref={tail} />
      <Box
        handle={box}
        direct={direct}
        onDirect={setDirect}
        engaged={engaged}
        onEngaged={setEngaged}
        compose={props.compose}
        working={state?.kind === "working"}
        onError={props.onError}
        above={
          atTail === false &&
          !direct &&
          !props.digestOpen && (
            <button className="conductor-jump" aria-label={t(home.conductorLatest)} onClick={toEnd}>
              ↓
            </button>
          )
        }
        onSent={(id) => {
          follow.current = true;
          // sent from under the open strip: back to the conversation, at its end
          kept.current = null;
          props.onDigest(false);
          setTaskId(id);
          requestAnimationFrame(toEnd);
        }}
      />
      <div ref={end} />
    </section>
  );
}

function Row(props: { unreadRef: Ref<HTMLDivElement>; row: ConductorRow; partial: boolean; asks: Ask[] | null; workspaces: Workspace[]; tasks: TaskSummary[]; onError: (msg: string) => void; onOpenTask: (id: string) => void; onOpenAsks: () => void; onFollowUp: (row: ReturnRow) => void; cards: AskCards | null }) {
  const r = props.row;
  const [view] = useMdView();
  const at = r.kind !== "unread" && r.at !== undefined && (
    <span className="at" title={jstDateTime(r.at)}>
      {jstTime(r.at)}
    </span>
  );
  switch (r.kind) {
    case "user":
    case "assistant":
      return (
        <div className={`msg ${r.kind}`}>
          <div className="who">
            {t(r.kind === "user" ? home.conductorYou : home.conductorName)}
            {at}
            {r.text && <CopyButton text={() => rowText(r)} partial={props.partial} onError={props.onError} />}
          </div>
          {r.text && <div className="tx">{r.kind === "assistant" && view === "preview" ? <Markdown text={r.text} /> : r.text}</div>}
          {r.attachments && <AttachmentGallery items={r.attachments} />}
        </div>
      );
    case "result":
      return (
        <>
          <Result row={r} onError={props.onError} asks={props.asks} workspaces={props.workspaces} tasks={props.tasks} onOpenTask={props.onOpenTask} onOpenAsks={props.onOpenAsks} />
          {r.shows && props.cards && <ConductorAsks shows={r.shows} {...props.cards} />}
        </>
      );
    case "reports":
      return <ConductorReports row={r} onError={props.onError} onOpenTask={props.onOpenTask} />;
    case "return":
      return <ConductorReturn row={r} workspaces={props.workspaces} onError={props.onError} onOpenTask={props.onOpenTask} onFollowUp={props.onFollowUp} />;
    case "patrol":
      return <ConductorPatrol row={r} workspaces={props.workspaces} tasks={props.tasks} cards={props.cards} onError={props.onError} onOpenTask={props.onOpenTask} />;
    case "cut":
      return (
        <div className="conductor-cut" title={jstDateTime(r.at)}>
          <span>{cutLine(r)}</span>
        </div>
      );
    case "unread":
      return (
        <div className="conductor-cut conductor-unread" ref={props.unreadRef}>
          <span>{t(home.conductorUnread, { n: r.n })}</span>
        </div>
      );
    case "note":
      return <div className={r.tone === "error" ? "note" : "hint"}>{r.text}</div>;
    case "end":
      return <div className="end error">{r.status === "aborted" ? t(home.conductorAborted) : t(home.conductorFailed, { why: r.summary ?? "" })}</div>;
  }
}

/** A result the app carried out or refused; a refused one with a next proposal draws that proposal's card under it. */
export function Result(props: { row: ResultRow; onError: (msg: string) => void; asks: Ask[] | null; workspaces: Workspace[]; tasks: TaskSummary[]; onOpenTask: (id: string) => void; onOpenAsks: () => void }) {
  const r = props.row;
  const links = resultLinks(r, props.asks);
  return (
    <>
      <div className={`card conduct-result ${r.ok ? "ok" : "ng"}`}>
        <div>
          <span className={`dot ${r.ok ? "ok" : "wait"}`} /> {r.text}
        </div>
        {(r.next || r.todo) && (
          <dl className="conduct-says">
            <dt>{t(home.conductorNextLabel)}</dt>
            <dd>{r.todo ?? t(r.next?.done ? home.conductorNextRan : home.conductorNextBelow)}</dd>
          </dl>
        )}
        <div className="needs-foot">
          <WorkspaceTag ws={workspaceTag(props.workspaces, r.workspaceId ?? null)} />
          {links.taskId && (
            <button className="ghost link" onClick={() => props.onOpenTask(links.taskId!)}>
              {t(home.conductorOpenTask)}
            </button>
          )}
          {links.issue && (
            <IssueLink {...links.issue} className="ghost link">
              {t(home.needsOpenIssue)}
            </IssueLink>
          )}
          {links.asksScreen && (
            <button className="ghost link" onClick={props.onOpenAsks}>
              {t(home.needsOpenAsks)}
            </button>
          )}
          <CopyButton text={() => rowText(r)} onError={props.onError} />
        </div>
      </div>
      {r.next && <Proposal seq={Number(r.key)} index={0} proposal={{ op: r.next.op, done: r.next.done }} workspaces={props.workspaces} tasks={props.tasks} onOpenTask={props.onOpenTask} />}
    </>
  );
}

/** What the conversation asks of the box from outside it. */
type BoxHandle = { followUp: (row: ReturnRow) => void };

/**
 * The box: words and files to the conductor, or the form that starts a Task directly — the same words and files in both.
 * What is written to the conductor is always words — no slash command is read from it.
 */
function Box(props: { handle: Ref<BoxHandle>; direct: boolean; onDirect: (v: boolean) => void; engaged: boolean; onEngaged: (v: boolean) => void; compose: Props["compose"]; working: boolean; above: ReactNode; onSent: (taskId: string) => void; onError: (msg: string) => void }) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  // why the daemon did not take the last message; the text and the files stay for another try
  const [refused, setRefused] = useState<string | null>(null);
  const attach = useAttachments(props.onError);
  const drop = useDropZone((files) => void attach.add(files), props.onError);
  const empty = !text.trim() && !attach.items.length;
  // the form is made on the first switch to it (opening Home reads nothing for it) and then kept: its choices stay
  const [formMade, setFormMade] = useState(false);
  // counts the messages that went: the form drops the title and the preset it had put around those words
  const [gone, setGone] = useState(0);
  const top = useRef<HTMLDivElement>(null);
  const written = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(props.handle, () => ({
    followUp: (row) => {
      // drawn within the press: a phone opens its keyboard only for a focus taken there
      flushSync(() => {
        props.onEngaged(true);
        props.onDirect(false);
        setText((draft) => followUpText(row, draft));
      });
      const a = written.current!;
      a.focus();
      a.setSelectionRange(a.value.length, a.value.length);
      a.scrollTop = a.scrollHeight;
    },
  }), []);
  // what keeps the box open: words or files not sent, the direct form, or why the last message was not taken
  const held = !empty || attach.busy || props.direct || refused !== null;
  useLayoutEffect(() => {
    if (held) props.onEngaged(true);
  }, [held]);
  // Closed by a press outside it alone, not by the field's blur: iOS Safari moves no focus to a pressed button, so the
  // field would shrink from under the press. It closes once the press is over: shrinking while the finger is down moves
  // what is being pressed at the conversation's end.
  useEffect(() => {
    if (held || !props.engaged) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      document.removeEventListener("pointerup", release);
      document.removeEventListener("pointercancel", release);
      timer = setTimeout(() => props.onEngaged(false), PRESS_OVER_MS);
    };
    const press = (e: PointerEvent) => {
      // pressed again before it closed: this press decides
      clearTimeout(timer);
      if (top.current?.contains(e.target as Node)) return;
      document.addEventListener("pointerup", release);
      // a press that turned into a scroll ends here
      document.addEventListener("pointercancel", release);
    };
    document.addEventListener("pointerdown", press);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("pointerdown", press);
      document.removeEventListener("pointerup", release);
      document.removeEventListener("pointercancel", release);
    };
  }, [held, props.engaged]);
  const choose = (direct: boolean) => {
    if (direct) setFormMade(true);
    props.onDirect(direct);
    // the form is taller than the box it replaces: brought into view from its top
    requestAnimationFrame(() => top.current?.scrollIntoView({ block: direct ? "start" : "end" }));
  };
  const send = async () => {
    if (empty || attach.busy || sending) return;
    const written = text;
    setSending(true);
    setRefused(null);
    try {
      const task = await api.sendConductor(written.trim(), attach.ids.length ? attach.ids : undefined);
      // what was typed while it was on its way stays
      setText((now) => (now === written ? "" : now));
      attach.clear();
      setGone((n) => n + 1);
      props.onSent(task.id);
    } catch (e) {
      const why = String((e as Error).message ?? e);
      setRefused(why);
      const sent = attach.ids.filter((id) => why.includes(id));
      if (sent.length) attach.dropSent(sent);
    } finally {
      setSending(false);
    }
  };
  return (
    <>
      <div ref={top} className={`conductor-box${props.direct ? " direct" : ""}`} data-engaged={props.engaged ? "" : undefined} data-keyboard-area>
        {props.above}
        <div className="conductor-mode" role="group" aria-label={t(home.conductorModeLabel)}>
          <button aria-pressed={!props.direct} onClick={() => choose(false)}>
            {t(home.conductorModeSend)}
          </button>
          <button aria-pressed={props.direct} onClick={() => choose(true)}>
            {t(home.conductorModeDirect)}
          </button>
        </div>
        <div hidden={props.direct}>
          {refused !== null && (
            <div className="note" role="alert">
              {t(home.conductorRefused, { why: refused })}
            </div>
          )}
          {props.working && <div className="hint conductor-add-hint">{t(home.conductorAddHint)}</div>}
          <div className="composer">
            <div className={`dropzone ${drop.dropping ? "dropping" : ""}`} {...drop.handlers}>
              <textarea
                ref={written}
                value={text}
                rows={2}
                aria-label={t(home.conductorBoxLabel)}
                placeholder={t(home.conductorPlaceholder)}
                onFocus={() => props.onEngaged(true)}
                // closed by a swipe, the box leaves the focus in the field: a press there fires no focus
                onClick={() => props.onEngaged(true)}
                onChange={(e) => setText(e.target.value)}
                onPaste={drop.onPaste}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void send();
                }}
              />
              <AttachmentBar items={attach.items} onRemove={attach.remove} busy={attach.busy} />
            </div>
            <AttachButton onFiles={(files) => void attach.add(files)} />
            <button className="pri" disabled={empty || attach.busy || sending} onClick={() => void send()}>
              {t(home.conductorSend)}
            </button>
          </div>
        </div>
      </div>
      {formMade && <div hidden={!props.direct}>{props.compose({ text, onText: setText, gone }, attach)}</div>}
    </>
  );
}
