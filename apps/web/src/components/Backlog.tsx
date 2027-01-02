import { Fragment, useEffect, useRef, useState } from "react";
import type { Backlog as BacklogData, BacklogAction, BacklogIssuePage, BacklogItem, BacklogQueue, BacklogQueueEntry, BacklogQueueInput, BacklogStage, GrantHead, GrantHeadsChanged, Task, Workspace } from "@switchboard/protocol";
import { resolveScope, type Scope } from "../scope.ts"; import { devFlowWorkspaces } from "../workspaceList.ts";
import { api } from "../api/index.ts";
import { grantHeadsChanged } from "../api/tasks.ts";
import { grantHeadLine } from "../asks.ts";
import { BACKLOG_CHANGED_EVENT, backlogHeading, createWord, decisionQuestion, draftQuestion, syncSummary, githubSyncText, heldIssueText, workspaceErrorGuide } from "../backlogSync.ts";
import { activeTaskLine, ago, autoByWorkspace, inProgressState, readyPending, startButton, directButton, lastTaskLine, prereqLine, waitChain, waitOwner, waitRef, waitText, waitUrl, type PrereqPart } from "../inProgress.ts";
import { drainState, promotionLine, type PromotionDrain, type ReleaseStatus } from "../release.ts";
import { changeStateLabel } from "../changes.ts";
import { Flow } from "./Flow.tsx";
import { QueueView, useQueueSave } from "./BacklogQueueView.tsx";
import { Interventions } from "./Interventions.tsx";
import { Mockups } from "./Approvals.tsx";
import { RunnerLogin } from "./RunnerLogin.tsx";
import { Stops } from "./Stops.tsx";
import { UnsentLines } from "./UnsentLines.tsx";
import { DriveDoor } from "./DriveDoor.tsx";
import { EditToggle, KeptHere, SyncLine } from "./IssueEditor.tsx";
import { BundleDoor, BundleHoldLine, useBundleHolds } from "./BundleSection.tsx";
import { WorkspaceTag } from "./ui.tsx";
import { SelectBar, SelectBox, Selection } from "./BacklogSelect.tsx";
import { IssueLink, OwnerTask, Overlap } from "./BacklogOwner.tsx";
import { ChildTasks } from "./ChildTasks.tsx";
import { ClosedList } from "./ClosedList.tsx";
import { DerivedRows } from "./BacklogDerived.tsx";
import { jstDateTime } from "../time.ts";
import { t } from "../i18n.ts";
import { backlog as m } from "../i18n/backlog.ts";
import { withoutEntries } from "../backlogQueue.ts";
import { rowEstimate } from "../estimate.ts";
import { allWaiting, keepOpen, queuePlaceInput, rowsOf, toggleSelected } from "../backlogSelect.ts";
import { bundleGate, UNREAD } from "../bundle.ts";
import { applyView, backlogInScope, inBacklogScope, itemMarks, loadView, PRIORITIES, resetView, saveView, SORTS, STAGES, STATES, TYPES, viewSummary, type BacklogView } from "../backlogView.ts";

/** The first lines of a ## 状況 comment shown under its row; the rest is on the Issue. */
const REPORT_LINES = 3;

/** the list last read, kept while the tab is away so that opening it shows this at once; a page reload forgets it. */
let lastBacklog: BacklogData | null = null;

/**
 * A workspace whose backlog could not be read, with the repository variable its Project URL is under (each repository
 * names its own; unset = SWITCHBOARD_PROJECT_URL). Saving reads that workspace again.
 */
function WorkspaceError(props: { error: BacklogData["errors"][number]; loaded: boolean; projectVar: string | undefined; onSaved: () => void; onError: (msg: string) => void }) {
  const [name, setName] = useState(props.projectVar ?? "");
  const [edited, setEdited] = useState(false);
  const [saving, setSaving] = useState(false);
  // the workspaces may arrive after the error: show the saved name then, unless the person has typed meanwhile
  useEffect(() => {
    if (!edited) setName(props.projectVar ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.projectVar]);
  const save = () => {
    setSaving(true);
    api
      .setWorkspaceProjectVar(props.error.workspaceId, name.trim() || null)
      .then(() => {
        setEdited(false);
        props.onSaved();
      })
      .catch((e) => props.onError(t(m.saveVarFailed, { name: props.error.workspaceName, error: String(e.message ?? e) })))
      .finally(() => setSaving(false));
  };
  const guide = workspaceErrorGuide(props.error, props.projectVar);
  return (
    <div className="muted backlog-error" data-kind={props.error.kind}>
      <span className="backlog-error-msg">{guide.lead}</span>
      {guide.steps.length > 0 && (
        <ol className="backlog-error-steps">
          {guide.steps.map((s) => (
            <li key={s.text}>
              {s.text}
              {s.githubLogin && (
                <>
                  {" "}
                  <RunnerLogin runner="gh" onDone={props.onSaved} onError={props.onError} />
                </>
              )}
              {s.link && (
                <>
                  {" "}
                  <a href={s.link} target="_blank" rel="noreferrer">
                    {t(m.steps)}
                  </a>
                </>
              )}
            </li>
          ))}
        </ol>
      )}
      {props.error.kind !== "other" && <span className="hint backlog-error-detail">{t(m.errorDetail, { message: props.error.message })}</span>}
      {props.error.kind !== "gh-login" && (
        <div className="row">
          <label className="hint" htmlFor={`pv-${props.error.workspaceId}`}>
            {t(m.projectVarLabel)}
          </label>
          <input
            id={`pv-${props.error.workspaceId}`}
            value={name}
            placeholder="SWITCHBOARD_PROJECT_URL"
            onChange={(e) => {
              setEdited(true);
              setName(e.target.value);
            }}
          />
          <button className="ghost" disabled={!props.loaded || saving || name.trim() === (props.projectVar ?? "")} onClick={save}>
            {t(m.save)}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * The local changes of the workspaces in view, as rows that open each change's page (`L<n>`). The section stays while any
 * change is kept, even when none is open; the closed ones (merged or not) are folded under it.
 */
export function Changes(props: { changes: BacklogData["changes"]; onOpen: (workspaceId: string, number: number) => void }) {
  const opened = props.changes.filter((c) => c.state === "OPEN");
  const closed = props.changes.filter((c) => c.state !== "OPEN");
  if (props.changes.length === 0) return null;
  const row = (c: BacklogData["changes"][number]) => (
    <button key={`${c.workspaceId}#${c.number}`} className="row backlog-item change-row ghost" data-change={c.number} data-state={c.state} onClick={() => props.onOpen(c.workspaceId, c.number)}>
      <span className="t">
        L{c.number} {c.title}
      </span>
      <span className="m">
        {c.head} → {c.base}
      </span>
      <span className="m">{changeStateLabel(c)}</span>
      <span className="m">{jstDateTime(Date.parse(c.updatedAt))}</span>
    </button>
  );
  return (
    <section className="card backlog-changes">
      <div className="row head">
        <h5>
          {t(m.changes)} <span className="hint">{opened.length}</span>
        </h5>
      </div>
      {opened.map(row)}
      {closed.length > 0 && (
        <details>
          <summary className="hint">{t(m.closedChanges, { n: closed.length })}</summary>
          {closed.map(row)}
        </details>
      )}
    </section>
  );
}

type Answered = { key: string; n: number; heads: GrantHead[] };

/** What the answers given here permit: held by the screen, since an answered item's box goes away. An answer with no permission adds nothing. */
export function useAnswered() {
  const [lines, setLines] = useState<Answered[]>([]);
  const add = (item: BacklogItem, heads?: GrantHead[]) => {
    if (!heads?.length) return;
    const key = `${item.workspaceId}:${item.number}`;
    setLines((s) => [...s.filter((l) => l.key !== key), { key, n: item.number, heads }]);
  };
  return { lines, add, clear: () => setLines([]) };
}

/** 「#n に回答しました。許可の付く先: …」, one block per answered item. */
export function AnsweredLines(props: { lines: Answered[] }) {
  return (
    <>
      {props.lines.map((l) => (
        <div key={l.key} className="reply-grant hint" role="status">
          {t(m.answeredFor, { n: l.n })}
          {l.heads.map((h) => (
            <div key={`${h.repo}#${h.pr}`}>{grantHeadLine(h)}</div>
          ))}
        </div>
      ))}
    </>
  );
}

/**
 * The open question of a needs-decision item as plain text (no Markdown renderer) and a free-text answer. An answer with
 * a permission sentence is not saved on the first press: the heads it would be for are drawn under the box, and the next
 * press sends them as shown.
 */
export function Decision(props: { item: BacklogItem; folded?: boolean; onAnswered: (item: BacklogItem, grantHeads?: GrantHead[]) => void; onError: (msg: string) => void }) {
  const [draft, setDraft] = useState<{ text: string; asked: { issue: number; at: string } | null }>({ text: "", asked: null }); // `asked`: the question on screen when the draft was started; the answer goes to it
  const [sending, setSending] = useState(false);
  const d = props.item.decision;
  const [refusal, setRefusal] = useState<GrantHeadsChanged | null>(null);
  // ui-strings: value "→" — matched against the daemon's lines: a head that moved says from which to which
  const moved = refusal?.changes.filter((l) => l.includes("→")) ?? [];
  const send = () => {
    setSending(true);
    api
      .answerBacklog(props.item.workspaceId, props.item.number, draft.text, draft.asked?.issue, draft.asked?.at, refusal?.grantHeads)
      .then((r) => { setDraft({ text: "", asked: null }); setRefusal(null); props.onAnswered(props.item, r.grantHeads); })
      .catch((e) => {
        const heads = grantHeadsChanged(e);
        if (heads) return setRefusal(heads);
        props.onError(t(m.answerFailed, { n: props.item.number, error: String(e.message ?? e) }));
      })
      .finally(() => setSending(false));
  };
  const body = (
    <>
      {d ? (
        <>
          {d.issue !== props.item.number && (
            // asked on one of the in-progress PBI's Tasks; the answer goes there
            <div className="task-decision">
              <IssueLink workspaceId={props.item.workspaceId} number={d.issue} url={props.item.url.replace(/\/issues\/\d+$/, `/issues/${d.issue}`)}>
                Task #{d.issue}
              </IssueLink>{" "}
              {t(m.taskDecision)}
            </div>
          )}
          <div className="hint">{t(m.askedAt, { at: jstDateTime(Date.parse(d.at)) })}</div>
          <pre className="wrap">{d.body}</pre>
          <Mockups list={d.mockups ?? []} />
        </>
      ) : (
        <div className="muted">{t(m.noDecision)}</div>
      )}
      <textarea rows={3} value={draft.text} placeholder={t(m.answerPlaceholder)} onChange={(e) => setDraft({ text: e.target.value, asked: draftQuestion(draft, e.target.value, d ?? null) })} />
      {refusal && (
        <div className="reply-grant refused" role="alert">
          <div>{moved.length ? t(m.answerHeadsPushed, { error: refusal.changes[0] ?? "" }) : t(m.answerHeadsUnsaved)}</div>
          {moved.map((l) => (
            <div key={l}>{l}</div>
          ))}
          {refusal.grantHeads.map((h) => (
            <div key={`${h.repo}#${h.pr}`}>{grantHeadLine(h)}</div>
          ))}
        </div>
      )}
      <button className="pri" disabled={sending || !draft.text.trim()} onClick={send}>
        {t(m.answer)}
      </button>
    </>
  );
  // the list's card: the question in one line, the whole body and the answer box when opened — one card took
  // more than a phone's screen and the list could not be read through
  if (props.folded && d)
    return (
      <details className="decision folded">
        <summary>
          <span className="decision-q">{decisionQuestion(d.body)}</span>
          <span className="hint"> {t(m.decisionOpen)}</span>
        </summary>
        {/* the item's own sync line (its state, why it failed) with the rest of what opens */}
        <SyncLine sync={props.item.sync} />
        {body}
      </details>
    );
  return <div className="decision">{body}</div>;
}

/**
 * The first REPORT_LINES lines of a ## 状況 comment after its heading (the hint above already says 状況), then … when
 * there is more (plain text, like the ## 判断待ち).
 */
function reportHead(body: string): string {
  const lines = body.trim().replace(/^## 状況[^\n]*/, "").trim().split("\n"); // compared with the report's heading in the Issue body
  return lines.length > REPORT_LINES ? `${lines.slice(0, REPORT_LINES).join("\n")}\n…` : lines.join("\n");
}

/**
 * An in-progress row's moving / stopped, Project Status, time since the Issue changed and its last stage Task;
 * a running one is the row's 実行中 already.
 */
function InProgressFacts(props: { item: BacklogItem; now: number; onOpenTask: (id: string) => void }) {
  const { item, now } = props;
  const state = inProgressState(item);
  const last = item.lastTask;
  return (
    <>
      {item.projectStatus && <span className="m">{item.projectStatus}</span>}
      <span className="m state" data-state={state.running ? "running" : "stopped"}>
        {state.label}
      </span>
      <span className="m">{t(m.updated, { ago: ago(item.updatedAt, now) })}</span>
      <LastTask {...props} />
    </>
  );
}

/**
 * A row's last stage Task when it is not the running one (Ready rows too): opens its Task screen. One
 * waiting for the person's reply says 返事待ち, on a request / 分解待ち row too.
 */
function LastTask(props: { item: BacklogItem; now: number; onOpenTask: (id: string) => void }) {
  const last = props.item.lastTask;
  if (!last || last.id === props.item.activeTaskId) return null;
  return (
    <button className="ghost link" onClick={() => props.onOpenTask(last.id)}>
      {lastTaskLine(last, props.now, props.item.replyWaiting ? t(m.replyWaiting) : undefined)}
    </button>
  );
}

/**
 * What a Ready / in-progress row waits for: the PRs / Issues with their states (linked), how that comes
 * undone and whether backlog-next goes on by itself; the waits behind them folded under a <details>. Each of the row's
 * own waits names the PBI behind it and that PBI's stage Task (`waitOwner`): the Task opens, a stopped one can be
 * continued (続きを始める).
 */
function Waits(props: { item: BacklogItem; items: BacklogItem[]; auto: boolean; starting: number | null; onOpenTask: (id: string) => void; onStart: (pbi: number) => void }) {
  const { item } = props;
  const text = waitText(item, props.auto);
  if (!text) return null;
  const chain = waitChain(item, props.items);
  const owner = (w: BacklogItem["waits"][number]) => {
    const o = waitOwner(w, item, props.items);
    return o ? <OwnerTask owner={o} withTitle onOpenTask={props.onOpenTask} starting={props.starting} onStart={props.onStart} /> : <>{t(m.ownerUnknown)}</>;
  };
  const refs = (waits: BacklogItem["waits"], row: BacklogItem, owners = false) =>
    waits.map((w, n) => {
      const r = waitRef(w);
      return (
        <Fragment key={w.number}>
          {n > 0 && t(m.listSep)}
          <IssueLink workspaceId={row.workspaceId} number={w.number} url={waitUrl(row, w)}>
            {r.ref}
          </IssueLink>
          {t(m.paren, { text: r.state })}
          {owners && owner(w)}
        </Fragment>
      );
    });
  return (
    <div className="backlog-waits hint" data-issue={item.url} data-done={text.done}>
      <div>
        {text.label}
        {item.waits.length > 0 && <>: {refs(item.waits, item, true)}</>}
      </div>
      <div className="muted">
        {text.done || !text.cond ? text.next : `${text.cond} · ${text.next}`}
      </div>
      {chain.length > 0 && (
        <details>
          <summary>{t(m.chain, { n: chain.length })}</summary>
          {chain.map((s, n) => (
            <div key={n} style={{ paddingLeft: `${s.depth + 1}em` }}>
              {t(m.chainVia, { n: s.via.number })}{" "}
              {s.parent ? (
                <>
                  <IssueLink workspaceId={s.parent.workspaceId} number={s.parent.number} url={s.parent.url}>
                    #{s.parent.number}
                  </IssueLink>{" "}
                  {t(m.chainWaits)}
                  {refs(s.parent.waits, s.parent)}
                </>
              ) : (
                t(m.notRead)
              )}
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

/**
 * A Ready / in-progress row's prerequisites (`prereqLine`): 前提 (not done yet; backlog-next waits for them) and
 * 進められない (a person fixes the body or the prerequisite), the latter in the warning colour. The row's button still starts it.
 */
function Prereqs(props: { item: BacklogItem }) {
  const { waiting, stuck, confirming } = prereqLine(props.item);
  if (!waiting.length && !stuck.length && !confirming.length) return null;
  const parts = (ps: PrereqPart[]) =>
    ps.map((p, n) => (
      <Fragment key={p.ref}>
        {n > 0 && t(m.listSep)}
        {p.via.length > 0 && (
          <>
            {p.via.map((v, k) => (
              <Fragment key={v.number}>
                {k > 0 && t(m.listSep)}
                <IssueLink workspaceId={props.item.workspaceId} number={v.number} url={v.url}>
                  {k === 0 ? "Task " : ""}#{v.number}
                </IssueLink>
              </Fragment>
            ))}
            {p.moreVia > 0 && t(m.prereqMoreVia, { n: p.moreVia })}
            {t(m.prereqOf)}
          </>
        )}
        <IssueLink workspaceId={props.item.workspaceId} number={p.number} url={p.url}>
          {p.ref}
        </IssueLink>
        {p.after}
      </Fragment>
    ));
  return (
    <div className="backlog-prereqs hint" data-issue={props.item.url}>
      {waiting.length > 0 && <div>{t(m.prereqs)}{parts(waiting)}</div>}
      {confirming.length > 0 && <div>{t(m.prereqs)}{parts(confirming)}</div>}
      {stuck.length > 0 && <div className="warn">{t(m.stuck)}{parts(stuck)}</div>}
    </div>
  );
}

/**
 * A row's buttons (a board tile's too): the running stage Task's link, else the stage's start button and 閉じる
 * when the PBI can be closed.
 */
function RowActions(props: { item: BacklogItem; now: number; starting: number | null; onStart: (action: BacklogAction) => void; onOpenTask: (id: string) => void }) {
  const { item: i, now, starting } = props;
  if (i.activeTaskId)
    return (
      <button className="ghost link" onClick={() => props.onOpenTask(i.activeTaskId!)}>
        {activeTaskLine(i.lastTask?.id === i.activeTaskId ? i.lastTask : null, now)}
      </button>
    );
  const action = startButton(i);
  const direct = directButton(i);
  return (
    <>
      {action && (
        <button className="ghost" disabled={starting !== null} onClick={() => props.onStart(action[0])}>
          {action[1]}
        </button>
      )}
      {direct && (
        <button className="ghost" disabled={starting !== null} onClick={() => props.onStart(direct[0])}>
          {direct[1]}
        </button>
      )}
      {/* every Task closed and no confirmation left — pbi-complete's step 6 writes the result and closes it */}
      {i.closable && (
        <>
          <span className="m">{t(m.closable)}</span>
          <button className="ghost" disabled={starting !== null} onClick={() => props.onStart("close")}>
            {t(m.close)}
          </button>
        </>
      )}
    </>
  );
}

/**
 * A row's SP · Priority, then its estimate after a ` · ` (amber once the run time is more than twice the estimate). Used by the
 * list row, the board tile and a row's facts, so the estimate sits in the same span as the SP.
 */
function factsLine(i: BacklogItem, now: number) {
  const head = [i.storyPoints !== null ? `SP ${i.storyPoints}` : null, i.priority].filter(Boolean).join(" · ");
  const est = rowEstimate(i, now);
  return (
    <>
      {head}
      {est && (head ? " · " : "")}
      {est && (est.over ? <span className="warn">{est.text}</span> : est.text)}
    </>
  );
}

/** How many of a request's PBIs are closed; nothing while it has none in this repository. */
function PbiCount(props: { item: BacklogItem }) {
  const p = props.item.pbis;
  return p && p.total > 0 ? <span className="m num">PBI {p.done}/{p.total}</span> : null;
}

/**
 * A row's facts after its title (the list row's and an opened board tile's): the workspace, the Task count,
 * 分解済み, SP · Priority, an in-progress row's moving / stopped and its last stage Task (a Ready row's too, and one
 * waiting for the person's reply). `compact` (an opened list row, whose title line already has the workspace,
 * the Task count and SP · Priority) is the rest.
 */
export function ItemFacts(props: { item: BacklogItem; now: number; onOpenTask: (id: string) => void; compact?: boolean }) {
  const { item: i, now } = props;
  return (
    <>
      {!props.compact && <WorkspaceTag ws={{ id: i.workspaceId, name: i.workspaceName }} className="m workspace" />}
      {!props.compact && i.tasks && <span className="m num">Task {i.tasks.done}/{i.tasks.total}</span>}
      {!props.compact && <PbiCount item={i} />}
      {readyPending(i) && <span className="m">{t(m.readyPending)}</span>}
      {!props.compact && <span className="m">{factsLine(i, now)}</span>}
      {i.stage === "in-progress" && <InProgressFacts item={i} now={now} onOpenTask={props.onOpenTask} />}
      {(i.stage === "ready" || (i.replyWaiting && i.stage !== "in-progress")) && <LastTask item={i} now={now} onOpenTask={props.onOpenTask} />}
    </>
  );
}

/**
 * What a row shows under its facts (one part for the list row and an opened board tile, so what is added to the
 * list shows on the board too): the sync line, the PBI's mockups, an in-progress row's report, its waits,
 * prerequisites, overlap and stops, and 編集. `onStart` continues the PBI behind a wait (続きを始める).
 */
export function ItemDetail(props: { item: BacklogItem; items: BacklogItem[]; auto: boolean; starting: number | null; onStart: (pbi: number) => void; onOpenTask: (id: string) => void; onChanged: () => void; onError: (msg: string) => void }) {
  const { item: i } = props;
  // the children are read when the row opens, and only for a PBI that has any (the list does not carry them)
  const hasChildren = (i.tasks?.total ?? 0) > 0;
  const [children, setChildren] = useState<{ read: BacklogIssuePage["children"] | null; failed: string | null }>({ read: null, failed: null });
  useEffect(() => {
    if (!hasChildren) return;
    let live = true;
    setChildren({ read: null, failed: null });
    api.backlogIssuePage(i.workspaceId, i.number).then(
      (d) => live && setChildren({ read: d.page?.children ?? [], failed: null }),
      (e: unknown) => live && setChildren({ read: null, failed: e instanceof Error ? e.message : String(e) }),
    );
    return () => { live = false; };
  }, [hasChildren, i.workspaceId, i.number]);
  return (
    <>
      <div className="backlog-syncline">
        <SyncLine sync={i.sync} />
      </div>
      {/* the screen the PBI decided, as a question's mockups; nothing without a **画面イメージ** line */}
      <Mockups list={i.mockups} />
      {hasChildren && (
        children.failed ? <div className="hint backlog-children">{t(m.readFailedWith, { error: children.failed })}</div>
        : children.read === null ? <div className="hint backlog-children">{t(m.loading)}</div>
        : children.read.length > 0 && (
          <div className="backlog-children">
            <div className="hint">{t(m.pageChildren)}</div>
            <ChildTasks workspaceId={i.workspaceId} pbiUrl={i.url} children={children.read} />
          </div>
        )
      )}
      {i.stage === "in-progress" && i.report && (
        <div className="backlog-report">
          <div className="hint">{t(m.reportAt, { at: jstDateTime(Date.parse(i.report.at)) })}</div>
          <pre className="wrap">{reportHead(i.report.body)}</pre>
        </div>
      )}
      <Waits item={i} items={props.items} auto={props.auto} starting={props.starting} onOpenTask={props.onOpenTask} onStart={props.onStart} />
      <Prereqs item={i} />
      <Overlap item={i} items={props.items} onOpenTask={props.onOpenTask} />
      <Stops stops={i.stopSummary} issue={i.url} />
      <EditToggle target={i} onChanged={props.onChanged} onError={props.onError} />
    </>
  );
}

/**
 * A list row (a request, one waiting to be split, a Ready or an in-progress PBI): one line of what matters, the
 * ▶ (outside the title, first so it lines up), the numbered title (the Issue's link), the workspace, the Task count, SP ·
 * Priority, the marks and the row's buttons. ▶ opens the rest under it: the facts left (分解済み, an in-progress row's moving /
 * stopped, the last stage Task) and ItemDetail, the same part an opened board tile shows; whether it is open is not
 * kept. A closed row shows the stops that need the person (not folded); an open one has all of them in ItemDetail.
 */
function ListRow(props: { item: BacklogItem; items: BacklogItem[]; auto: boolean; now: number; starting: number | null; onStart: (action: BacklogAction) => void; onStartPbi: (pbi: number) => void; onOpenTask: (id: string) => void; onChanged: () => void; onError: (msg: string) => void }) {
  const { item: i } = props;
  const [open, setOpen] = useState(false);
  const label = t(open ? m.closeTile : m.openRow);
  return (
    <div className="backlog-listrow">
      <div className="row backlog-item" data-issue={i.url}>
        <SelectBox item={i} />
        <button className="ghost" aria-expanded={open} aria-label={label} title={label} data-open-row onClick={() => setOpen(!open)}>
          {open ? "▼" : "▶"}
        </button>
        <span className="t">
          <IssueLink workspaceId={i.workspaceId} number={i.number} url={i.url}>#{i.number}</IssueLink> {i.title}
        </span>
        <WorkspaceTag ws={{ id: i.workspaceId, name: i.workspaceName }} className="m workspace" />
        {i.tasks && <span className="m num">Task {i.tasks.done}/{i.tasks.total}</span>}
        <PbiCount item={i} />
        <span className="m">{factsLine(i, props.now)}</span>
        {itemMarks(i, props.auto).map((x) => (
          <span key={x.key} className={"mark" + (x.warn ? " warn" : "")} data-mark={x.key}>
            {x.label}
          </span>
        ))}
        <RowActions item={i} now={props.now} starting={props.starting} onStart={props.onStart} onOpenTask={props.onOpenTask} />
      </div>
      {open ? (
        <div className="backlog-row-detail">
          <div className="row backlog-row-facts">
            <ItemFacts item={i} now={props.now} onOpenTask={props.onOpenTask} compact />
          </div>
          <ItemDetail item={i} items={props.items} auto={props.auto} starting={props.starting} onStart={props.onStartPbi} onOpenTask={props.onOpenTask} onChanged={props.onChanged} onError={props.onError} />
        </div>
      ) : (
        <Stops stops={i.stopSummary} issue={i.url} only="needs-person" />
      )}
    </div>
  );
}

/**
 * A board tile: the numbered title (the Issue's link), SP · Priority, the marks of the row's sections
 * and the row's buttons. ▶ (outside the title) opens it on what the list row shows: its facts in place of SP ·
 * Priority and the marks, then ItemDetail; whether it is open is not kept. A needs-decision tile is its title only and
 * opens on the list card's parts: the sync line, the question and the answer box (which stays, with what was typed,
 * when it is closed again) and 編集.
 */
function Tile(props: { item: BacklogItem; items: BacklogItem[]; auto: boolean; now: number; starting: number | null; onStart: (action: BacklogAction) => void; onContinue: (pbi: number) => void; onOpenTask: (id: string) => void; onAnswered: (item: BacklogItem, grantHeads?: GrantHead[]) => void; onChanged: () => void; onError: (msg: string) => void }) {
  const { item: i } = props;
  const [opened, setOpened] = useState(false);
  const [open, setOpen] = useState(false);
  if (i.stage === "needs-decision")
    return (
      <details className="backlog-tile" data-issue={i.url} onToggle={(e) => e.currentTarget.open && setOpened(true)}>
        <summary className="t">
          #{i.number} {i.title}
        </summary>
        {opened && (
          <div className="backlog-tile-detail">
            <SyncLine sync={i.sync} />
            <Decision item={i} onAnswered={props.onAnswered} onError={props.onError} />
            <EditToggle target={i} onChanged={props.onChanged} onError={props.onError} />
          </div>
        )}
      </details>
    );
  const label = t(open ? m.closeTile : m.openTile);
  return (
    <div className="backlog-tile" data-issue={i.url}>
      <IssueLink className="t" workspaceId={i.workspaceId} number={i.number} url={i.url}>
        #{i.number} {i.title}
      </IssueLink>
      <div className="row">
        <SelectBox item={i} />
        <button className="ghost" aria-expanded={open} aria-label={label} title={label} data-open-tile onClick={() => setOpen(!open)}>
          {open ? "▼" : "▶"}
        </button>
        {open ? (
          <ItemFacts item={i} now={props.now} onOpenTask={props.onOpenTask} />
        ) : (
          <>
            <PbiCount item={i} />
            {(i.storyPoints !== null || i.priority || rowEstimate(i, props.now)) && <span className="m">{factsLine(i, props.now)}</span>}
            {/* which of the row's sections (待ち・前提・重なり・停止・返事待ち) the item has, without opening it */}
            {itemMarks(i, props.auto).map((x) => (
              <span key={x.key} className={"mark" + (x.warn ? " warn" : "")} data-mark={x.key}>
                {x.label}
              </span>
            ))}
          </>
        )}
        <RowActions item={i} now={props.now} starting={props.starting} onStart={props.onStart} onOpenTask={props.onOpenTask} />
      </div>
      {open && (
        <div className="backlog-tile-detail">
          <ItemDetail item={i} items={props.items} auto={props.auto} starting={props.starting} onStart={props.onContinue} onOpenTask={props.onOpenTask} onChanged={props.onChanged} onError={props.onError} />
        </div>
      )}
    </div>
  );
}

/**
 * Backlog screen: the open requests and PBIs on GitHub of every registered workspace, grouped by the stage
 * they are stuck at, each row naming its workspace. Read when opened and on 再読込 only (the daemon answers what it
 * imported from GitHub; 再読込 imports first); the last list shows first and the new one replaces it once read. GitHub stays the place to edit them. The stage buttons and answers act on the row's own workspace. The list
 * can be narrowed to one workspace (remembered in localStorage).
 */
/** Toggles `v` in `list`: in when absent, out when present. */
function toggle<T>(list: T[], v: T): T[] {
  return list.includes(v) ? list.filter((x) => x !== v) : [...list, v];
}

/**
 * The 表示 button and what it opens: open or closed, sort, and the stage / type / Priority chips. Always on the heading,
 * beside the title or number search; the conditions it sets are kept by the caller. The closed list is one
 * list by the day closed, so it has no layout or stage chips.
 */
const LAYOUTS: Array<[BacklogView["layout"], string]> = [
  ["list", t(m.layoutList)],
  ["board", t(m.layoutBoard)],
  ["queue", t(m.layoutQueue)],
];

function ViewPicker(props: { view: BacklogView; onChange: (v: BacklogView) => void }) {
  const { view, onChange } = props;
  const closed = view.state === "closed";
  const one = <K extends string>(list: Array<[K, string]>, on: K, set: (next: K) => BacklogView) => (
    <div className="chips">
      {list.map(([k, label]) => (
        <button key={k} className={`chip${on === k ? " on" : ""}`} aria-pressed={on === k} onClick={() => onChange(set(k))}>
          {label}
        </button>
      ))}
    </div>
  );
  const chips = <T extends string>(list: Array<[T, string]>, on: T[], set: (next: T[]) => BacklogView) =>
    list.map(([k, label]) => (
      <button key={k} className={`chip${on.includes(k) ? " on" : ""}`} aria-pressed={on.includes(k)} onClick={() => onChange(set(toggle(on, k)))}>
        {label}
      </button>
    ));
  return (
    <details className="backlog-view">
      <summary>{t(m.view)}</summary>
      <div className="backlog-view-body">
        {one(STATES, view.state, (state) => ({ ...view, state }))}
        {!closed && one(LAYOUTS, view.layout, (layout) => ({ ...view, layout }))}
        <label>
          {t(m.sort)}{" "}
          <select value={closed && view.sort === "updated" ? "default" : view.sort} onChange={(e) => onChange({ ...view, sort: e.target.value as BacklogView["sort"] })}>
            {SORTS.filter(([k]) => !closed || k !== "updated").map(([k, label]) => (
              <option key={k} value={k}>
                {closed && k === "default" ? t(m.sortClosed) : label}
              </option>
            ))}
          </select>
        </label>
        {!closed && <div className="chips">{chips(STAGES, view.stages, (stages) => ({ ...view, stages }))}</div>}
        <div className="chips">{chips(TYPES, view.types, (types) => ({ ...view, types }))}</div>
        <div className="chips">{chips(PRIORITIES.map((p): [string, string] => [p, p]), view.priorities, (priorities) => ({ ...view, priorities }))}</div>
        {viewSummary(view) && (
          <button className="ghost" onClick={() => onChange(resetView(view))}>
            {t(m.resetView)}
          </button>
        )}
      </div>
    </details>
  );
}

export function Backlog(props: { /** The header's Workspace scope: a Workspace id, or null for all. */ scope: Scope; /** The promotion's wait the band shows; `onDrain` gives the app the one read here, so the band and the promotion line show one value. */ drain: PromotionDrain | undefined; onDrain: (drain: PromotionDrain) => void; onError: (msg: string) => void; onStarted: (task: Task) => void; onOpenTask: (id: string) => void; onOpenSchedules: () => void; onOpenChange: (workspaceId: string, number: number) => void }) {
  const [data, setData] = useState<BacklogData | null>(lastBacklog);
  const [failure, setFailure] = useState<string | null>(null);
  const [busy, setBusy] = useState<"open" | "refresh" | null>(null);
  const [starting, setStarting] = useState<number | null>(null);
  const [approvals, setApprovals] = useState(0);
  const [release, setRelease] = useState<ReleaseStatus | null>(null);
  const promotion = promotionLine({ ...(release ?? { managed: true }), drain: props.drain });
  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  // the rows chosen, in the order chosen: the one place the choice lives (the queue, the bundle and the drive read it); not kept past this screen
  const [selected, setSelected] = useState<BacklogQueueEntry[]>([]);
  const [holds, readHolds] = useBundleHolds();
  const [workspacesUnread, setWorkspacesUnread] = useState(false);
  // whether backlog-next resumes a row whose waits closed: an enabled バックログを進める and an implement slot
  const [auto, setAuto] = useState<Record<string, boolean>>({});
  const [view, setView] = useState(() => loadView(localStorage));
  // the backlog queue: read with the list, saved at each change
  const [queue, setQueue] = useState<BacklogQueue | null>(null);
  // the run slots' limit (`Settings.maxRunners`) shown beside the queue's concurrency; null when it could not be read
  const [maxRunners, setMaxRunners] = useState<number | null>(null);
  const [queueFailure, setQueueFailure] = useState<string | null>(null);
  const { saveQueue, sendChosen, held } = useQueueSave({ setQueue, setMaxRunners, selected, setSelected, onError: props.onError });
  // the board's stage on a phone: not kept; none chosen = the first with a tile
  const [boardStage, setBoardStage] = useState<BacklogStage | null>(null);
  const closed = view.state === "closed";
  const [reloads, setReloads] = useState(0); // 再読込 done: the closed list reads again
  const changeView = (next: BacklogView) => {
    setView(next);
    saveView(localStorage, next);
  };
  const summary = viewSummary(view);
  const metaId = workspaces?.find((w) => w.kind === "meta")?.id ?? null;
  const projectVars = workspaces && Object.fromEntries(workspaces.map((w) => [w.id, w.projectVar]));
  const key = (i: BacklogItem) => `${i.workspaceId}:${i.number}`;
  // the header's scope; a Workspace that is no longer registered shows everything
  // the header's rule (an id not registered is all; kept until the list is read), not a copy of it
  const current = resolveScope(props.scope, workspaces ?? [], workspaces !== null);
  const now = Date.now();
  const inView = (workspaceId: string) => inBacklogScope(current, workspaceId);
  // the stage cards (list) or columns (board) the stage chips leave, and the rows they show in the view's order
  const stages = STAGES.filter(([stage]) => view.stages.length === 0 || view.stages.includes(stage));
  const scoped = data ? backlogInScope(data, current) : null;
  const shownItems = scoped ? applyView(scoped.items, view) : [];
  const columns = stages.map(([stage, label]) => ({ stage, label, items: shownItems.filter((i) => i.stage === stage) }));
  const currentStage = columns.find((c) => c.stage === boardStage)?.stage ?? columns.find((c) => c.items.length > 0)?.stage ?? columns[0]?.stage;
  const said = useAnswered();
  const answered = (item: BacklogItem, grantHeads?: GrantHead[]) => {
    said.add(item, grantHeads);
    // from lastBacklog, not this render's data: another answer may have landed since (two in flight)
    lastBacklog = lastBacklog && { ...lastBacklog, items: lastBacklog.items.filter((i) => key(i) !== key(item)) };
    setData(lastBacklog);
    load(true);
  };
  const start = (workspaceId: string, number: number, action: BacklogAction) => {
    setStarting(number);
    api
      .startBacklog(workspaceId, number, action)
      .then(props.onStarted)
      .catch((e) => {
        const running = (e.body as { taskId?: string } | undefined)?.taskId;
        if (e.status === 409 && running) props.onOpenTask(running);
        else props.onError(t(m.startFailed, { n: number, error: String(e.message ?? e) }));
      })
      .finally(() => setStarting(null));
  };
  // the wait's state and version, and those of the last release read
  const waitKeyOf = (d: PromotionDrain | undefined) => { const w = drainState(d); return w ? `${w.state} ${w.tag}` : null; };
  const waitKey = waitKeyOf(props.drain);
  const readAt = useRef(waitKey);
  // an answer without the status (sb-rescue or the daemon did not answer) says nothing of the wait: what is shown stays
  const readRelease = () =>
    void api
      .release()
      .then((r) => {
        if (!r.managed) return;
        readAt.current = waitKeyOf(r.drain);
        setRelease(r);
        props.onDrain(r.drain ?? null);
      })
      .catch(() => undefined);
  const load = (refresh: boolean) => {
    setBusy(refresh ? "refresh" : "open");
    readHolds();
    const workspacesRead = api.workspaces();
    workspacesRead.then((ws) => (setWorkspaces(ws), setWorkspacesUnread(false))).catch(() => setWorkspacesUnread(true));
    // read with the list (opened, 再読込): backlog-next may have been turned on or off meanwhile
    Promise.all([api.schedules(), workspacesRead]).then(([sc, ws]) => setAuto(autoByWorkspace(sc, ws))).catch(() => setAuto({}));
    api
      .backlogQueue()
      .then((q) => {
        setQueue(q);
        setQueueFailure(null);
      })
      .catch((e) => setQueueFailure(String(e.message ?? e)));
    api.settings().then((st) => setMaxRunners(st.maxRunners), () => setMaxRunners(null));
    readRelease();
    api
      .backlog(refresh)
      .then((b) => {
        lastBacklog = b;
        setData(b);
        setSelected((s) => keepOpen(s, b.items));
        setFailure(null);
      })
      .catch((e) => {
        const message = String(e.message ?? e);
        setFailure(message);
        props.onError(t(m.githubReadFailed, { error: message }));
      })
      .finally(() => {
        setBusy(null);
        if (refresh) setReloads((n) => n + 1);
      });
  };
  useEffect(() => {
    load(false);
    api
      .queue()
      .then((q) => setApprovals(q.waiting.length))
      .catch(() => setApprovals(0));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // the wait went on to another state or version (asked for, over, …): the hold read before it is the decision before it
  useEffect(() => {
    if (readAt.current === waitKey) return;
    readAt.current = waitKey;
    setRelease(null);
    readRelease();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitKey]);
  // an Issue saved from the instruction form (「自分で書いて保存」) while this screen is open
  useEffect(() => {
    const changed = () => load(false);
    addEventListener(BACKLOG_CHANGED_EVENT, changed);
    return () => removeEventListener(BACKLOG_CHANGED_EVENT, changed);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const keptHere = (workspaceId: string) => workspaces?.find((w) => w.id === workspaceId)?.backlog === "switchboard";
  // a row of the list and a tile of the board (`items` = every row read, for the waits behind one)
  const listRow = (i: BacklogItem) => <ListRow key={key(i)} item={i} items={data!.items} auto={auto[i.workspaceId] ?? false} now={now} starting={starting} onStart={(action) => start(i.workspaceId, i.number, action)} onStartPbi={(pbi) => start(i.workspaceId, pbi, "complete")} onOpenTask={props.onOpenTask} onChanged={() => load(false)} onError={props.onError} />;
  const tile = (i: BacklogItem) => <Tile key={key(i)} item={i} items={data!.items} auto={auto[i.workspaceId] ?? false} now={now} starting={starting} onStart={(action) => start(i.workspaceId, i.number, action)} onContinue={(pbi) => start(i.workspaceId, pbi, "complete")} onOpenTask={props.onOpenTask} onAnswered={answered} onChanged={() => load(false)} onError={props.onError} />;
  const chosen = rowsOf(selected, data?.items ?? []);
  const gate = bundleGate(chosen, workspaces ? metaId : workspacesUnread ? UNREAD : null, holds);
  return (
    <KeptHere.Provider value={keptHere}>
    <Selection.Provider value={{ selected, toggle: (e) => setSelected((s) => toggleSelected(s, e)) }}>
    <main className="main backlog">
      <section className="card">
        <div className="row head">
          <h5>Backlog</h5>
          <span className="hint backlog-heading">{backlogHeading(data?.fetchedAt ?? null, busy, workspaces ? devFlowWorkspaces(workspaces).filter((w) => inView(w.id)).map((w) => w.backlog) : null)}</span>
          <button className="ghost" disabled={busy !== null} onClick={() => load(true)}>
            {t(m.reload)}
          </button>
          <input className="backlog-search" type="search" placeholder={t(m.searchPlaceholder)} aria-label={t(m.searchPlaceholder)} value={view.query} onChange={(e) => changeView({ ...view, query: e.target.value })} />
          <ViewPicker view={view} onChange={changeView} />
        </div>
        {summary && (
          <div className="hint backlog-view-line">
            {summary}{" "}
            <button className="ghost link" onClick={() => changeView(resetView(view))}>
              {t(m.resetView)}
            </button>
          </div>
        )}
        {promotion && (
          <div className="hint promotion">
            {promotion.text}
            {promotion.link && (
              <>
                {" "}
                <a href={promotion.link} target="_blank" rel="noreferrer">
                  {t(m.rescuePage)}
                </a>
              </>
            )}
          </div>
        )}
        {approvals > 0 && (
          <button className="ghost link" onClick={props.onOpenSchedules}>
            {t(m.approvalsWaiting, { n: approvals })}
          </button>
        )}
        {failure && <div className="muted">{t(m.githubReadFailed, { error: failure })}</div>}
        {/* each workspace's sync line and what to fix to read one, folded under one line (they took a phone's
            whole first screen before the first item); open by itself when something is to be looked at */}
        {data && (() => {
          const syncs = scoped!.syncs;
          const errors = scoped!.errors;
          const sum = syncSummary(syncs, errors);
          return (
            <details className={`backlog-syncs${sum.bad ? " bad" : ""}`}>
              <summary className="hint">{sum.text}</summary>
            {syncs.map((x) => (
              <div key={x.workspaceId} className="hint backlog-sync" data-workspace={x.workspaceId}>
                <SyncLine sync={x.sync} line={githubSyncText(x)} scope={data.syncs.length > 1 ? { id: x.workspaceId, name: workspaces?.find((w) => w.id === x.workspaceId)?.name ?? x.workspaceId } : undefined} />
                {x.creates.map((c) => (
                  <div key={c.localId} className="m" data-sync={c.state}>
                    {t(m.createNoNumber, { word: createWord(c.state), title: c.title })}
                  </div>
                ))}
                {x.issues.map((h) => (
                  <EditToggle key={h.number} target={{ workspaceId: x.workspaceId, number: h.number, url: h.url }} summary={heldIssueText(h)} held onChanged={() => load(false)} onError={props.onError} />
                ))}
              </div>
            ))}
            {errors.map((e) => (
              <WorkspaceError
                key={e.workspaceId}
                error={e}
                loaded={projectVars !== null}
                projectVar={projectVars?.[e.workspaceId]}
                onSaved={() => {
                  load(true);
                }}
                onError={props.onError}
              />
            ))}
            </details>
          );
        })()}
        {holds && holds !== UNREAD && holds.map((hold, i) => (
          <BundleHoldLine
            key={`${hold.taskId}:${i}`}
            hold={hold}
            workspace={{ id: hold.workspaceId, name: workspaces?.find((w) => w.id === hold.workspaceId)?.name ?? hold.workspaceId }}
            now={now} onOpenTask={props.onOpenTask}
            onReleased={() => load(false) /* the holds, the promotion line and the schedules' state change with the hold */}
            onError={props.onError}
          />
        ))}
      </section>

      {scoped && <UnsentLines syncs={scoped.syncs} nameOf={(id) => workspaces?.find((w) => w.id === id)?.name ?? id} />}
      {scoped && <Changes changes={scoped.changes} onOpen={props.onOpenChange} />}
      {closed && <ClosedList workspaceId={current} view={view} reloads={reloads} />}
      {data && !closed && view.layout === "board" && (
        <>
          {/* phones only (CSS): one stage at a time instead of the columns side by side */}
          <nav className="subtabs backlog-board-tabs">
            {columns.map(({ stage, label, items }) => (
              <button key={stage} className={stage === currentStage ? "on" : ""} data-stage={stage} onClick={() => setBoardStage(stage)}>
                {label} {items.length}
              </button>
            ))}
          </nav>
          <div className="backlog-board">
            {columns.map(({ stage, label, items }) => (
              <section key={stage} className="card backlog-col" data-stage={stage} data-current={stage === currentStage}>
                <h5>
                  {label} <span className="hint">{items.length}</span>
                </h5>
                {stage === "derived" ? <DerivedRows items={items} row={tile} /> : items.map(tile)}
              </section>
            ))}
          </div>
        </>
      )}
      {!closed && view.layout === "queue" && queueFailure && <div className="muted">{t(m.queueReadFailed, { error: queueFailure })}</div>}
      {data && queue && !closed && view.layout === "queue" && (
        <QueueView
          queue={queue}
          maxRunners={maxRunners}
          items={data.items} syncs={data.syncs} workspace={workspaces?.find((w) => w.id === current) ?? null} onWorkspace={(w) => setWorkspaces((ws) => ws?.map((x) => (x.id === w.id ? w : x)) ?? ws)}
          inView={inView}
          auto={auto}
          now={now}
          starting={starting}
          onSave={saveQueue}
          held={held}
          onSelect={setSelected}
          onStart={(i, action) => start(i.workspaceId, i.number, action)}
          onOpenTask={props.onOpenTask}
          onAnswered={answered}
          onChanged={() => load(false)}
          onError={props.onError}
        />
      )}
      {data && !closed &&
        view.layout === "list" &&
        stages.map(([stage, label]) => {
          const items = shownItems.filter((i) => i.stage === stage);
          return (
            <section key={stage} className="card" data-stage={stage}>
              <div className="row head">
                <h5>
                  {label} <span className="hint">{items.length}</span>
                </h5>
              </div>
              {items.length === 0 && <div className="muted">{t(m.none)}</div>}
              {stage === "derived" ? <DerivedRows items={items} row={listRow} /> : items.map((i) =>
                i.stage === "needs-decision" ? (
                  // a card, not a row: the whole title is the link, then the question and the answer box
                  <div key={key(i)} className="decision-card">
                    <h5 className="backlog-item">
                      <IssueLink workspaceId={i.workspaceId} number={i.number} url={i.url}>
                        #{i.number} {i.title}
                      </IssueLink>{" "}
                      <WorkspaceTag ws={{ id: i.workspaceId, name: i.workspaceName }} className="m workspace" />
                    </h5>
                    <Decision item={i} folded onAnswered={answered} onError={props.onError} />
                    <EditToggle target={i} onChanged={() => load(false)} onError={props.onError} />
                  </div>
                ) : (
                  listRow(i)
                ),
              )}
            </section>
          );
        })}
      {/* the stage chips are not on screen while the closed list shows, so they do not narrow this either */}
      <Flow items={closed && scoped ? applyView(scoped.items, { ...view, stages: [] }) : shownItems} now={now} />
      {/* after the list's first read: interventions reads the whole event log in one synchronous pass, which holds the daemon and the list behind it */}
      {(data !== null || failure !== null) && <Interventions inView={(workspaceId) => workspaceId === null || inView(workspaceId)} onOpenTask={props.onOpenTask} />}
      {/* the rows chosen stay chosen while the closed list shows; the bar comes back with the open rows */}
      {/* stuck to the bottom with the bar of the rows chosen: the answered card may have been anywhere in the list */}
      <div className={said.lines.length ? "backlog-bottom" : "backlog-bottom none"}>
      {said.lines.length > 0 && (
        <div className="backlog-said">
          <AnsweredLines lines={said.lines} />
          <button className="ghost" onClick={said.clear}>
            {t(m.answeredClose)}
          </button>
        </div>
      )}
      {!closed && <SelectBar
        count={selected.length}
        canPlace={queue !== null}
        held={held}
        waiting={queue !== null && allWaiting(queue, data?.items ?? [], selected)}
        onPlace={(at) => {
          if (queue && selected.length) return sendChosen(queuePlaceInput(queue, selected, at));
        }}
        onRemove={() => {
          if (queue && selected.length) return sendChosen({ items: withoutEntries(queue, selected) });
        }}
        onClear={() => setSelected([])}
      >
        <BundleDoor
          chosen={chosen}
          gate={gate} metaId={metaId} holds={holds}
          onChanged={readHolds}
          onStarted={(task) => { setSelected([]); props.onStarted(task); }}
          onError={props.onError}
        />
        <DriveDoor chosen={chosen} onChanged={() => load(false)} onStarted={(task) => { setSelected([]); props.onStarted(task); }} onError={props.onError} />
      </SelectBar>}
      </div>
    </main>
    </Selection.Provider>
    </KeptHere.Provider>
  );
}
