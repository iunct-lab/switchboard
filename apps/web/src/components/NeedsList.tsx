import { useEffect, useMemo, useState } from "react";
import type { Ask, AskAnswer, AskAnswerResult, GrantHead, PendingApproval, TaskStopMark, TaskSummary, Workspace } from "@switchboard/protocol";
import { IssueLink } from "./BacklogOwner.tsx";
import { api } from "../api/index.ts";
import { mcpHintLabel, summarize } from "../approvals.ts";
import { TIER_LABEL, tierOfRow } from "../askTier.ts";
import { alwaysShown, askTaskId, answerButtons, askHead, askCardParts, carriesGrant, deferredLine, fixWaitLine, fixWaitRows, hasChoices, isReplyAsk, issueOpenLink, KIND_LABEL, needsItems, questionHead, takesReply, unlistedApprovals, waitersLine, waitingAskRows, waitRowTarget, type NeedsItem } from "../asks.ts";
import { ago } from "../inProgress.ts";
import { jstStamp } from "../time.ts";
import { repliesFor } from "../presetReplies.ts";
import { holderLink } from "../queueStall.ts";
import { workspaceTag } from "../taskList.ts";
import { t } from "../i18n.ts";
import { home } from "../i18n/home.ts";
import { panels as pm } from "../i18n/panels.ts";
import { AnswerArea, AskQuestion } from "./Approvals.tsx";
import { AskBackground } from "./AskContext.tsx";
import { SaidLines, useSaidLines } from "./GrantHeads.tsx";
import { HolderLine } from "./HolderLine.tsx";
import { PresetReplies } from "./PresetReplies.tsx";
import { WorkspaceTag } from "./ui.tsx";

/** How many lines show before すべて: a line with a tool approval or a grant in it is never folded into it (`alwaysShown`). */
export const ATTENTION_SHOWN = 8;

/** The window event that unfolds 要対応's rows past ATTENTION_SHOWN (a link to one of them). */
export const SHOW_ALL_NEEDS = "switchboard:show-all-needs";

/** The same-cause line under a Task's row (`Home` makes it from the Tasks that stopped the same way): how many, and what 片づける does. */
export type SameCause = { n: number; onReview: () => void };

type Props = {
  asks: Ask[];
  approvals: PendingApproval[];
  tasks: TaskSummary[];
  workspaces: Workspace[];
  stopMarks: Record<string, TaskStopMark> | null;
  /** The question answered by the answer given (the same call the 判断待ち screen makes); nothing back = it was not taken. */
  onAnswer: (ask: Ask, a: AskAnswer, seen?: GrantHead[]) => Promise<AskAnswerResult | void>;
  onOpenTask: (id: string) => void;
  onOpenAsks: () => void;
  onError: (m: string) => void;
  /** A live tool approval was answered (it leaves the list the app keeps). */
  onApprovalAnswered?: (a: PendingApproval) => void;
  /** By Task id: the Tasks that stopped the same way as this one, in more than one Task. */
  sameCause?: Record<string, SameCause>;
  /** The clock of the ages (tests fix it). */
  now?: number;
};

/**
 * 要対応 from the questions (`GET /api/asks`): a line for each thing the person has to answer — its title, the question,
 * the answer in place (the 判断待ち screen's AnswerArea, compact) and a link to the conversation. The order is the list's
 * (`rankAsks`): it is not sorted again. Past ATTENTION_SHOWN lines the rest fold into すべて, except the lines that are never
 * folded (a tool approval, a grant). A live tool approval the list does not have yet comes first, as on the 判断待ち screen.
 * What a safety confirmation is of is whole above its button, as on that screen: a tool approval's command is not cut, a
 * settings change shows its values and its warning, and every question of the line that sends a grant has its own answer
 * here (none behind 答える or ほか n 問).
 */
export function NeedsList(props: Props) {
  const items = useMemo(() => needsItems(props.asks), [props.asks]);
  const unlisted = unlistedApprovals(props.asks, props.approvals);
  const [all, setAll] = useState(false);
  // a link to a row folded under すべて (a 待機中 row's owner) shows all first
  useEffect(() => {
    const show = () => setAll(true);
    window.addEventListener(SHOW_ALL_NEEDS, show);
    return () => window.removeEventListener(SHOW_ALL_NEEDS, show);
  }, []);
  const shown = items.filter((i, n) => all || n < ATTENTION_SHOWN || alwaysShown(i));
  const folded = items.length - shown.length;
  // an answered row is gone from the list: what was recorded of it, and why the work waits, is said here
  const { said, read } = useSaidLines({ waits: true });
  const onAnswer: Props["onAnswer"] = async (ask, ans, seen) => {
    const done = await props.onAnswer(ask, ans, seen);
    if (done) read(ask, ans, done);
  };
  return (
    <>
      {unlisted.map((a) => (
        <UnlistedApproval key={`${a.taskId}/${a.id}`} approval={a} onOpenTask={props.onOpenTask} onError={props.onError} onAnswered={props.onApprovalAnswered} />
      ))}
      {shown.map((i) => (
        <NeedsRow key={i.key} item={i} {...props} onAnswer={onAnswer} />
      ))}
      <SaidLines lines={said} />
      {(folded > 0 || (all && items.length > ATTENTION_SHOWN)) && (
        <button className="ghost link" onClick={() => setAll(!all)}>
          {all ? t(home.attentionFewer) : t(home.attentionAll, { n: items.length })}
        </button>
      )}
    </>
  );
}

/** One line of 要対応; also a question in the conductor's conversation, where `whole` keeps the text of one that grants uncut. */
export function NeedsRow(props: Props & { item: NeedsItem; whole?: boolean }) {
  const { item } = props;
  const a = item.asks[0]!;
  const [busy, setBusy] = useState(false);
  // a question tool with two questions or more is longer than a line: it opens on 答える
  const [open, setOpen] = useState(false);
  const foldAnswer = a.questions.length >= 2 && !carriesGrant(a);
  // the line's other open questions that send a grant: each answered here by its own button, not behind ほか n 問
  const granting = item.asks.slice(1).filter((x) => (x.state === "open" || x.state === "held") && carriesGrant(x));
  const elsewhere = item.asks.length - 1 - granting.length;
  const parts = askCardParts(a);
  const whole = props.whole === true && carriesGrant(a);
  const lead = item.row && !whole ? item.row.lead : parts.question ?? a.reason;
  // the background goes with the question the line leads with (`askRows` takes the first that has one)
  const asked = item.row && !whole ? item.asks.find((x) => askCardParts(x).question) ?? a : a;
  const taskId = item.asks.map(askTaskId).find((id) => id !== null) ?? null;
  const task = taskId ? props.tasks.find((x) => x.id === taskId) : undefined;
  const link = taskId ? null : item.asks.map(issueOpenLink).find((l) => l !== null) ?? null;
  const title = item.row ? item.row.title.text : a.task?.title ?? parts.title?.text ?? KIND_LABEL[a.kind];
  // the reason names a line made for a Task with no question of its own (返事待ち / 失敗); the rest are named by their kind
  const kinds = isReplyAsk(a) ? [a.reason ?? KIND_LABEL[a.kind]] : [...new Set(item.asks.map((x) => KIND_LABEL[x.kind]))];
  const mcp = a.kind === "approval" ? mcpHintLabel(props.approvals.find((p) => a.id === `approval:${p.taskId}:${p.id}`)?.mcpHint) : null;
  const waiters = item.row ? waitersLine(item.row) : waitersLine(a);
  // only what is not answerable now is marked: the rest of the list is
  const tier = tierOfRow(item.asks);
  // a line that is answered in words only (no button of any kind, no question tool): one-press replies under its box
  const wordsOnly = takesReply(a) && answerButtons(a).length === 0 && !a.answers.includes("questions");
  const cause = taskId && isReplyAsk(a) ? props.sameCause?.[taskId] : undefined;
  // 片づける on a line with no question of its own: the Task's existing 確認済み (a stage Task's Issue can then be started again)
  const settle = async () => {
    if (!taskId) return;
    setBusy(true);
    try {
      await api.setOutcome(taskId, { reviewed: true });
    } catch (e) {
      props.onError(String((e as Error).message ?? e));
    } finally {
      setBusy(false);
    }
  };
  const answer = async (ask: Ask, ans: AskAnswer, seen?: GrantHead[]) => {
    setBusy(true);
    try {
      await props.onAnswer(ask, ans, seen);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="needs-row" data-needs={item.key} data-ask={item.asks.map((x) => x.id).join(" ")}>
      <div className="needs-title">{title}</div>
      {a.wait?.unexpected && (
        <div className="needs-unexpected">
          <span className="tag unexpected">{t(home.waitUnexpected)}</span>
          <span className="m">{t(home.waitSource, { word: a.wait.unexpected.word })}</span>
        </div>
      )}
      {mcp && <span className="tag mcp-mark">{mcp}</span>}
      <AskBackground text={asked.background} />
      {/* what a tool approval allows is read whole (never cut to two lines); another question's lead is its first lines */}
      {lead && (a.kind === "approval" ? <pre className="approval-detail needs-detail">{lead}</pre> : <div className={whole ? "needs-whole" : "needs-lead"}>{whole ? lead : questionHead(lead).head}</div>)}
      {/* what a confirmation is of (a settings change: the warning and every changed value) is above its button, whole */}
      {parts.confirm.map((f, i) => (
        <div key={f.label} className={`ask-confirm-part${i === 0 ? " warn" : ""}`}>
          <div className="ask-confirm-label">{f.label}</div>
          <pre className="ask-confirm-value">{f.value}</pre>
        </div>
      ))}
      {foldAnswer && !open ? (
        <button className="needs-open-answer" onClick={() => setOpen(true)}>
          {t(home.needsAnswer)}
        </button>
      ) : (
        <AnswerArea key={a.id} ask={a} busy={busy} compact onAnswer={(ans, _policy, seen) => void answer(a, ans, seen)} />
      )}
      {granting.map((x) => (
        <div key={x.id} className="needs-granting" data-ask={x.id}>
          <AskBackground text={x.background} />
          <div className="needs-lead">{questionHead(askCardParts(x).question ?? x.reason ?? KIND_LABEL[x.kind]).head}</div>
          <AnswerArea ask={x} busy={busy} compact onAnswer={(ans, _policy, seen) => void answer(x, ans, seen)} />
        </div>
      ))}
      {elsewhere > 0 && (
        <button className="ghost link needs-more" onClick={props.onOpenAsks}>
          {t(home.needsMore, { n: elsewhere })}
        </button>
      )}
      {wordsOnly && taskId && task && (
        <PresetReplies taskId={taskId} replies={repliesFor(task.status, props.stopMarks?.[taskId], hasChoices(props.asks, taskId, a.task?.stageIssue != null ? { workspaceId: a.workspace?.id ?? null, issue: a.task.stageIssue } : null))} onSend={async (text, seenHeads) => { await api.send(taskId, text, undefined, seenHeads); }} onError={props.onError} />
      )}
      {isReplyAsk(a) && taskId && (
        <div className="needs-settle">
          <button disabled={busy} onClick={() => void settle()}>{t(home.settle)}</button>
          <span className="m">{a.task?.stageIssue ? t(home.settleStage, { n: a.task.stageIssue }) : t(home.settlePlain)}</span>
        </div>
      )}
      <div className="needs-foot">
        {tier && tier !== "now" && <span className={`badge tier-mark tier-${tier}`}>{TIER_LABEL[tier]}</span>}
        {kinds.map((k) => (
          <span key={k} className="badge ask-kind">{k}</span>
        ))}
        {waiters && <span className="badge ask-unblocks">{waiters}</span>}
        <WorkspaceTag ws={workspaceTag(props.workspaces, a.workspace?.id ?? null)} />
        <span className="m">{ago(a.at, props.now ?? Date.now())}</span>
        {taskId ? (
          <button className="ghost link" onClick={() => props.onOpenTask(taskId)}>
            {t(home.needsOpenTalk)}
          </button>
        ) : link ? (
          <IssueLink {...link} className="ghost link">
            {t(home.needsOpenIssue)}
          </IssueLink>
        ) : (
          // a line with neither a Task nor an Issue (a daemon's notice): its card on the 判断待ち screen says what to do
          <button className="ghost link" onClick={props.onOpenAsks}>
            {t(home.needsOpenAsks)}
          </button>
        )}
      </div>
      {cause && (
        <div className="row sub same-cause">
          <span className="m">{t(home.sameCause, { n: cause.n })}</span>
          <button onClick={cause.onReview}>{t(home.reviewGroup, { n: cause.n })}</button>
        </div>
      )}
    </div>
  );
}

/** A live tool approval the list does not have yet: still answered with one tap (the 判断待ち screen draws the same). */
function UnlistedApproval(props: { approval: PendingApproval; onOpenTask: (id: string) => void; onError: (m: string) => void; onAnswered?: (a: PendingApproval) => void }) {
  const { approval: p } = props;
  const [busy, setBusy] = useState(false);
  const send = (decision: "allow" | "deny") => {
    setBusy(true);
    api
      .permission(p.taskId, p.id, decision)
      .then(() => props.onAnswered?.(p))
      .catch((e) => props.onError(t(pm.answerFailedFor, { title: p.taskTitle, error: String(e.message ?? e) })))
      .finally(() => setBusy(false));
  };
  return (
    <div className="needs-row" data-needs={`approval:${p.taskId}:${p.id}`}>
      <div className="needs-title">{p.taskTitle}</div>
      {mcpHintLabel(p.mcpHint) && <span className="tag mcp-mark">{mcpHintLabel(p.mcpHint)}</span>}
      {/* every line of it, not the first two a phone-sized row takes elsewhere: 許可 is pressed here */}
      <pre className="approval-detail needs-detail">{summarize(p, Infinity)}</pre>
      <div className="ask-answer">
        <div className="ask-buttons">
          <div className="ask-button">
            <button className="pri" disabled={busy} onClick={() => send("allow")}>{t(pm.allow)}</button>
          </div>
          <div className="ask-button">
            <button disabled={busy} onClick={() => send("deny")}>{t(pm.deny)}</button>
          </div>
        </div>
      </div>
      <div className="needs-foot">
        <span className="badge ask-kind ask-kind-approval">{KIND_LABEL.approval}</span>
        <span className="m">{ago(p.askedAt, Date.now())}</span>
        <button className="ghost link" onClick={() => props.onOpenTask(p.taskId)}>
          {t(home.needsOpenTalk)}
        </button>
      </div>
    </div>
  );
}

/**
 * The question rows of 待機中 (`waitingAskRows`): the ones that cannot be answered now (`Ask.deferred`) and the waits that go on
 * by themselves, a line each with its title and why it waits. A confirmation
 * put off for later can be checked or taken back to 要対応; one that waits on another (blocked) opens its Task's conversation.
 */
export function DeferredList(props: { asks: Ask[]; /** The Tasks the screen lists by themselves: their own waits are not a row again (`waitingAskRows`). */ taskIds?: ReadonlySet<string>; workspaces: Workspace[]; onAnswer: Props["onAnswer"]; onOpenTask: (id: string) => void; now?: number }) {
  const rows = waitingAskRows(props.asks, props.taskIds ?? new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const press = async (a: Ask, ans: AskAnswer) => {
    setBusy(a.id);
    try {
      await props.onAnswer(a, ans);
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      {rows.map((r) => {
        const target = waitRowTarget(r);
        return (
        <div key={r.key} className="needs-row deferred-row" data-deferred={r.key}>
          <div className="needs-title">{target && "issue" in target ? <IssueLink {...target.issue}>{r.title.text}</IssueLink> : r.title.text}</div>
          {r.asks.map((a) => {
            // a wait that goes on by itself is said by its holders' lines; one with something unread keeps its reason too
            const byHolders = a.kind === "wait" && a.needs === "auto" && a.holders.length > 0;
            return (
              <div key={a.id} data-ask={a.id}>
                {/* what the buttons below answer: a put-off confirmation is checked on its Issue, so its text is read first */}
                {/* a put-off confirmation is checked from here, so its text is whole; another question's is its first lines */}
                {!byHolders && (askCardParts(a).question ?? a.reason) && (a.deferred === "later" ? <div className="needs-whole">{askCardParts(a).question ?? a.reason}</div> : <div className="needs-lead">{askHead(a)}</div>)}
                {/* a wait that goes on by itself says why in its lead (its reason) */}
                {a.deferred && <div className="needs-why m">{deferredLine(a)}</div>}
                {a.holders.map((h) => {
                  const link = a.workspace && holderLink({ workspace: a.workspace, ref: h.ref, url: h.url });
                  return (
                    <HolderLine
                      key={h.ref}
                      what={
                        <>
                          {link ? <IssueLink {...link}>{h.ref}</IssueLink> : h.ref}
                          {h.ref.startsWith("PR ") && t(home.holderMerge)}
                        </>
                      }
                      owner={h.owner}
                      now={props.now ?? Date.now()}
                      onOpenTask={props.onOpenTask}
                    />
                  );
                })}
                <div className="ask-buttons">
                  {a.deferred === "later" &&
                    answerButtons(a)
                      .filter((b) => b.answer.kind === "confirm" || b.answer.kind === "hold")
                      .map((b) => (
                        <div key={b.label} className="ask-button">
                          <button className={b.primary ? "pri" : undefined} disabled={busy === a.id} onClick={() => void press(a, b.answer)}>{b.label}</button>
                        </div>
                      ))}
                </div>
              </div>
            );
          })}
          {target && "taskId" in target && (
            <div className="ask-buttons">
              <button className="ghost link" onClick={() => props.onOpenTask(target.taskId)}>
                {t(home.needsOpenTalk)}
              </button>
            </div>
          )}
          <div className="needs-foot">
            <WorkspaceTag ws={workspaceTag(props.workspaces, r.asks[0]!.workspace?.id ?? null)} />
            <span className="m">{ago(r.asks[0]!.at, props.now ?? Date.now())}</span>
          </div>
        </div>
        );
      })}
    </>
  );
}

/**
 * The confirmations the person answered "違う" (`fixWaitRows`), each a card with no answer button: its PBI and the condition, the
 * reason that was sent, when and the link to the `## 回答` it was written as, what fixes it now, and the fixing Task's conversation.
 */
export function FixWaitList(props: { asks: Ask[]; workspaces: Workspace[]; onOpenTask: (id: string) => void; now?: number }) {
  const rows = fixWaitRows(props.asks);
  return (
    <>
      {rows.map((r) =>
        r.asks.map((a) => {
          const line = fixWaitLine(a);
          const taskId = a.resume?.taskId ?? null;
          return (
            <div key={a.id} className="needs-row fixwait-row" data-fixwait={a.id}>
              <div className="needs-title">{r.title.text}</div>
              {askCardParts(a).question && <div className="needs-lead">{questionHead(askCardParts(a).question!).head}</div>}
              {a.rejected && (
                <div className="fixwait-reason">
                  <AskQuestion text={t(home.fixWaitReason, { reason: a.rejected.reason })} />
                </div>
              )}
              <div className="m fixwait-sent">
                {a.rejected && t(home.fixWaitSent, { at: jstStamp(a.rejected.at) })} · {a.source.url ? <IssueLink workspaceId={a.workspace?.id ?? null} url={a.source.url}>{a.source.label}</IssueLink> : a.source.label}
              </div>
              {line && <div className="m fixwait-line">{line}</div>}
              {taskId && (
                <button className="ghost link" onClick={() => props.onOpenTask(taskId)}>
                  {t(home.fixWaitOpenTask)}
                </button>
              )}
              <div className="needs-foot">
                <WorkspaceTag ws={workspaceTag(props.workspaces, a.workspace?.id ?? null)} />
                <span className="m">{ago(a.rejected?.at ?? a.at, props.now ?? Date.now())}</span>
              </div>
            </div>
          );
        }),
      )}
      <div className="m fixwait-hint">{t(home.fixWaitHint)}</div>
    </>
  );
}
