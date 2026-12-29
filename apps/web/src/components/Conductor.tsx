import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Ask, AskAnswer, AskAnswerResult, EventEnvelope, GrantHead, PendingApproval, TaskStopMark, TaskSummary, Workspace } from "@switchboard/protocol";
import { api } from "../api/index.ts";
import { OLDER_PAGE, type TaskDetail } from "../api/tasks.ts";
import { needsItems } from "../asks.ts";
import { conductorRows, conversationAsks, resultLinks, turnState, type ConductorRow, type ResultRow } from "../conductor.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { useMdView } from "../mdView.ts";
import { workspaceTag } from "../taskList.ts";
import { jstDateTime, jstTime } from "../time.ts";
import { AttachButton, AttachmentBar, AttachmentGallery, useAttachments, useDropZone } from "./Attachments.tsx";
import { IssueLink } from "./BacklogOwner.tsx";
import { Markdown } from "./Markdown.tsx";
import { ConductorReports } from "./ConductorReports.tsx";
import { NeedsRow } from "./NeedsList.tsx";
import { SaidLines, useSaidLines } from "./GrantHeads.tsx";
import { WorkspaceTag } from "./ui.tsx";

/** What the conversation reads from the app: the Task's detail kept like any open Task's, and every Workspace's questions. */
export type ConversationSource = {
  details: Record<string, TaskDetail>;
  load: (id: string) => Promise<void>;
  loadOlder: (id: string) => Promise<EventEnvelope[]>;
  /** The questions of every Workspace, whatever the header's scope: there is one conversation for all of them. */
  asks: Ask[] | null;
  approvals: PendingApproval[];
  tasks: TaskSummary[];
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
  /** The form that starts a Task directly, over the same words and files as the box. */
  compose: (draft: { text: string; onText: (v: string) => void; gone: number }, attach: ReturnType<typeof useAttachments>) => ReactNode;
};

/** How near the view's bottom the conversation's end counts as being read: what arrives then is followed. */
const AT_END_PX = 60;

/** The conductor's conversation at the top of Home: the questions waiting on the person, what was said, and the box. */
export function Conductor(props: Props) {
  const [taskId, setTaskId] = useState<string | null>(null);
  const [read, setRead] = useState(false);
  useEffect(() => {
    let alive = true;
    api.conductor().then(
      (c) => {
        if (!alive) return;
        setTaskId((id) => id ?? c.taskId);
        setRead(true);
      },
      (e) => alive && props.onError(String((e as Error).message ?? e)),
    );
    return () => {
      alive = false;
    };
  }, []);
  const detail = taskId ? props.details[taskId] : undefined;
  const held = !!detail;
  useEffect(() => {
    if (taskId && !held) void props.load(taskId);
  }, [taskId, held]);

  const rows = useMemo(() => conductorRows(detail?.events ?? []), [detail?.events]);
  const lastStatus = useMemo(() => detail?.events.filter((e) => e.ev.t === "status" && e.ev.text !== "thinking").at(-1)?.ev, [detail?.events]);
  const state = detail ? turnState(detail.task, lastStatus?.t === "status" ? lastStatus.text : undefined) : null;
  const waiting = props.asks ? conversationAsks(props.asks) : null;
  // an answered question leaves the conversation's cards: what was recorded of it is said where they are
  const { said, read: readSaid } = useSaidLines();
  const onAnswer: Props["onAnswer"] = async (ask, answer, seen) => {
    const done = await props.onAnswer(ask, answer, seen);
    if (done) readSaid(ask, answer, done);
  };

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
  // where the box sends: always the conductor on arriving. Under the direct form the conversation ends above the form.
  const [direct, setDirect] = useState(false);
  const toEnd = () => (direct ? log.current : end.current)?.scrollIntoView({ block: "end" });
  useEffect(() => {
    const main = root.current?.closest(".main");
    if (!main) return;
    const onScroll = () => {
      if (end.current) follow.current = Math.abs(end.current.getBoundingClientRect().bottom - main.getBoundingClientRect().bottom) < AT_END_PX;
    };
    main.addEventListener("scroll", onScroll, { passive: true });
    return () => main.removeEventListener("scroll", onScroll);
  }, []);
  const lastSeq = detail?.events.at(-1)?.seq;
  useEffect(() => {
    // not under the direct form: the view would move away from what is being written there
    if (follow.current && !direct) toEnd();
  }, [lastSeq]);
  // with nothing to answer, the page opens on the last of the conversation; with questions, on them
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current || !waiting || !read || (taskId && !held)) return;
    opened.current = true;
    if (waiting.total === 0 && rows.length) {
      follow.current = true;
      toEnd();
    }
  }, [!!waiting, read, taskId, held]);

  // 「以前の会話を読む」: the page before the first event held; a short page is the start. The view keeps its place.
  const firstSeq = detail?.events[0]?.seq ?? 1;
  const [olderEndAt, setOlderEndAt] = useState<number | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const fromBottom = useRef<number | null>(null);
  const loadOlder = () => {
    if (!taskId) return;
    const main = root.current?.closest(".main");
    fromBottom.current = main ? main.scrollHeight - main.scrollTop : null;
    setLoadingOlder(true);
    props
      .loadOlder(taskId)
      .then((page) => {
        if (page.length < OLDER_PAGE) setOlderEndAt(page[0]?.seq ?? firstSeq);
      })
      .catch((e) => props.onError(String((e as Error).message ?? e)))
      .finally(() => setLoadingOlder(false));
  };
  useLayoutEffect(() => {
    const main = root.current?.closest(".main");
    if (main && fromBottom.current !== null) main.scrollTop = main.scrollHeight - fromBottom.current;
    fromBottom.current = null;
  }, [firstSeq]);

  return (
    <section className="conductor" ref={root} aria-label={t(home.conductorHeading)}>
      <div className="row head">
        <h5>{t(home.conductorHeading)}</h5>
        {rows.length > 0 && (
          <button className="ghost" onClick={toEnd}>
            {t(home.conductorLatest)}
          </button>
        )}
      </div>
      {/* nothing until the questions are read: they come in the same draw as the cards' own */}
      {waiting && (
      <div className="card conductor-asks">
        <b className="conductor-count">{waiting.total ? t(home.conductorAsks, { n: waiting.total }) : t(home.conductorNoAsks)}</b>
        {waiting.top.map((a) => (
          <NeedsRow
            key={a.id}
            item={needsItems([a])[0]!}
            whole
            asks={props.asks!}
            approvals={props.approvals}
            tasks={props.tasks}
            workspaces={props.workspaces}
            stopMarks={props.stopMarks}
            onAnswer={onAnswer}
            onApprovalAnswered={props.onApprovalAnswered}
            onOpenTask={props.onOpenTask}
            onOpenAsks={props.onOpenAsks}
            onError={props.onError}
          />
        ))}
        <SaidLines lines={said} />
        {waiting.rest > 0 && (
          <button className="ghost link conductor-rest" onClick={props.onOpenAsks}>
            {t(home.conductorRest, { n: waiting.rest })}
          </button>
        )}
      </div>
      )}
      <div className="conductor-log" ref={log}>
        {detail && firstSeq > 1 && firstSeq !== olderEndAt && (
          <button className="ghost older" disabled={loadingOlder} onClick={loadOlder}>
            {t(home.conductorOlder)}
          </button>
        )}
        {taskId && !detail && <div className="muted">{t(home.loading)}</div>}
        {rows.map((r) => (
          <Row key={r.key} row={r} asks={props.asks} workspaces={props.workspaces} onError={props.onError} onOpenTask={props.onOpenTask} onOpenAsks={props.onOpenAsks} />
        ))}
        {state && (
          <div className="hint" role="status">
            {state.kind === "working" ? t(home.conductorWorking) : state.kind === "background" ? t(home.conductorBackground) : t(home.conductorQueued)}
            {state.why && <span> {state.why}</span>}
          </div>
        )}
      </div>
      <Box
        direct={direct}
        onDirect={setDirect}
        compose={props.compose}
        working={state?.kind === "working"}
        onError={props.onError}
        onSent={(id) => {
          follow.current = true;
          setTaskId(id);
          requestAnimationFrame(toEnd);
        }}
      />
      <div ref={end} />
    </section>
  );
}

function Row(props: { row: ConductorRow; asks: Ask[] | null; workspaces: Workspace[]; onError: (msg: string) => void; onOpenTask: (id: string) => void; onOpenAsks: () => void }) {
  const r = props.row;
  const [view] = useMdView();
  const at = r.at !== undefined && (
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
          </div>
          {r.text && <div className="tx">{r.kind === "assistant" && view === "preview" ? <Markdown text={r.text} /> : r.text}</div>}
          {r.attachments && <AttachmentGallery items={r.attachments} />}
        </div>
      );
    case "result":
      return <Result row={r} asks={props.asks} workspaces={props.workspaces} onOpenTask={props.onOpenTask} onOpenAsks={props.onOpenAsks} />;
    case "reports":
      return <ConductorReports row={r} onError={props.onError} />;
    case "note":
      return <div className={r.tone === "error" ? "note" : "hint"}>{r.text}</div>;
    case "end":
      return <div className="end error">{r.status === "aborted" ? t(home.conductorAborted) : t(home.conductorFailed, { why: r.summary ?? "" })}</div>;
  }
}

function Result(props: { row: ResultRow; asks: Ask[] | null; workspaces: Workspace[]; onOpenTask: (id: string) => void; onOpenAsks: () => void }) {
  const r = props.row;
  const links = resultLinks(r, props.asks);
  return (
    <div className={`card conduct-result ${r.ok ? "ok" : "ng"}`}>
      <div>
        <span className={`dot ${r.ok ? "ok" : "wait"}`} /> {r.text}
      </div>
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
      </div>
    </div>
  );
}

/**
 * The box: words and files to the conductor, or the form that starts a Task directly — the same words and files in both.
 * What is written to the conductor is always words — no slash command is read from it.
 */
function Box(props: { direct: boolean; onDirect: (v: boolean) => void; compose: Props["compose"]; working: boolean; onSent: (taskId: string) => void; onError: (msg: string) => void }) {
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
      <div ref={top} className={`conductor-box${props.direct ? " direct" : ""}`} data-keyboard-area>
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
          {props.working && <div className="hint">{t(home.conductorAddHint)}</div>}
          <div className="composer">
            <div className={`dropzone ${drop.dropping ? "dropping" : ""}`} {...drop.handlers}>
              <textarea
                value={text}
                rows={2}
                aria-label={t(home.conductorBoxLabel)}
                placeholder={t(home.conductorPlaceholder)}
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
