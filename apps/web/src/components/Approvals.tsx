import { Fragment, useCallback, useEffect, useId, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from "react";
import type { Artifact, Ask, AskAnswer, AskBatch, AskChanged, AskList, GrantHead, PendingApproval, PolicyInput, TaskStopMark, TaskSummary } from "@switchboard/protocol";
import { heldKey, outcomeLabel, waitingRows } from "../attention.ts";
import { REASON_LABEL } from "../interventions.ts";
import { common } from "../i18n/common.ts";
import { api } from "../api/index.ts";
import { ArtifactBody } from "./Artifacts.tsx";
import { DeviceAuth } from "./DeviceAuth.tsx";
import { WaitGroups, type WaitFailure } from "./WaitGroups.tsx";
import { IssueLink } from "./BacklogOwner.tsx";
import type { IssueRef } from "../issueLink.ts";
import { mcpHintLabel, summarize } from "../approvals.ts";
import { t } from "../i18n.ts";
import { panels as m } from "../i18n/panels.ts";
import { home as hm } from "../i18n/home.ts";
import { stallAskOf, stallRows } from "../queueStall.ts";
import { WorkspaceTag } from "./ui.tsx";
import { ReplyGrantHeads, SaidLines, useCardGrantHeads, useSaidLines } from "./GrantHeads.tsx";
import { AwsLoginBox } from "./AwsLoginBox.tsx";
import { AskBackground, AskWhy } from "./AskContext.tsx";
import { runnerLabel } from "../runners.ts";
import { asksInScope, stallOutsideScope, type Scope } from "../scope.ts";
import { task as tm } from "../i18n/task.ts";
import { TIER_LABEL, TIER_NOTE, tierSections } from "../askTier.ts";
import { applyAskFilter, ASK_FACETS, ASK_FILTER_KEY, askFilterActive } from "../askFilter.ts";
import { facetActive, facetStore, loadFacets, saveFacets, type FacetSelection } from "../facetFilter.ts";
import { FacetFilter } from "./FacetFilter.tsx";
import { answerOf, answersOf, type QuestionChoice } from "../questions.ts";
import { grantHeadLine, headsBeside, headsOfGrant, askTaskId, waitCardPage, answerButtons, answeredHere, deferredLine, cardState, answeredInRow, answerRoute, appliedLine, askCardParts, askRows, questionHead, shownWhy, repliesToTask, replyPreview, replyTarget, takesReply, BATCH_LABEL, batchLines, blockerLines, groupAsks, confirmable, settledCount, hiddenByBatches, initialPolicyForm, keptAnswers, KIND_LABEL, policyInput, policySummary, previousLines, pruneAnswered, resumeLabel, rowKey, scopeLabel, STATE_LABEL, issueOpenLink, unblockLinks, waitChoices, waitersLine, waitGroups, workspaceChips, workspaceKey, workspaceSections, needsCount, unlistedApprovals, type Answered, type AnsweredHere, type AskRow, type PolicyForm } from "../asks.ts";

/** The 「次回も使う」 form of a card: the range, target, conditions and expiry, and what would be saved. */
function PolicyDetails(props: { ask: Ask; busy: boolean; form: PolicyForm; setForm: Dispatch<SetStateAction<PolicyForm | null>>; policy: PolicyInput | undefined; answerText: string }) {
  const { ask: x, busy, form, setForm, policy, answerText } = props;
  const name = useId(); // as in QuestionFields: each drawing is its own radio group
  return (
    <details className="ask-policy" onToggle={(e) => { const open = e.currentTarget.open; setForm((f) => (f && f.opened !== open ? { ...f, opened: open } : f)); }}>
      <summary>{t(m.policyReuse, { scope: scopeLabel(form.scope, x) })}</summary>
      <div className="ask-policy-body">
        {x.policy.scopes.map((s) => (
          <label key={s} className="ask-policy-scope">
            <input type="radio" name={name} checked={form.scope === s} disabled={busy} onChange={() => setForm({ ...form, scope: s })} /> {scopeLabel(s, x)}
          </label>
        ))}
        {form.scope !== "once" && (
          <>
            <label className="ask-policy-field">
              {t(m.policyTarget)}
              <input value={form.target} disabled={busy} onChange={(e) => setForm({ ...form, target: e.target.value })} />
            </label>
            {form.when.map((w, i) => (
              <label key={w.key} className="ask-policy-scope">
                <input type="checkbox" checked={w.on} disabled={busy} onChange={(e) => setForm({ ...form, when: form.when.map((y, j) => (j === i ? { ...y, on: e.target.checked } : y)) })} /> {t(m.policyCondition, { key: w.key, value: w.value })}
              </label>
            ))}
            <label className="ask-policy-field">
              {t(m.policyExpires)}
              <input type="date" value={form.expires} disabled={busy} onChange={(e) => setForm({ ...form, expires: e.target.value })} />
            </label>
            {policy && (
              <ul className="hint ask-policy-summary">
                {policySummary(x, policy, answerText).map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </details>
  );
}

/**
 * A question tool's questions on a card: a fieldset per question — its options (checkboxes for multiSelect), or a
 * free-text field for a question without options — and one 回答する once every question has an answer. The first
 * question's text is the card's own question above, so its fieldset does not say it again.
 */
function QuestionFields(props: { ask: Ask; busy: boolean; onAnswer: (a: AskAnswer, policy?: PolicyInput, seen?: GrantHead[]) => void }) {
  const { ask: x, busy } = props;
  // the heads an answer's permission would be for: read as the card is drawn, and never waited for by a send
  const grant = useCardGrantHeads(x, true, busy);
  const [choices, setChoices] = useState<(QuestionChoice | undefined)[]>([]); // indexed like x.questions
  const name = useId(); // one question can be drawn twice on a page (Home): each drawing is its own radio group
  const answer = answersOf(x.questions, choices);
  const update = (i: number, fn: (c: QuestionChoice) => QuestionChoice) => setChoices((s) => Object.assign([...s], { [i]: fn(s[i] ?? { labels: [], text: "" }) }));
  return (
    <div className="ask-questions">
      {x.questions.map((q, i) => (
        <fieldset key={i}>
          {(q.header || i > 0 || q.multiSelect) && (
            <legend>
              {q.header && <span className="tag">{q.header}</span>}
              {i > 0 && q.question}
              {q.multiSelect && <span className="hint">{t(tm.multiSelect)}</span>}
            </legend>
          )}
          {q.options.map((o) => (
            <label key={o.label} className="opt">
              <input
                type={q.multiSelect ? "checkbox" : "radio"}
                name={`${name}:${i}`}
                checked={(choices[i]?.labels ?? []).includes(o.label)}
                disabled={busy}
                onChange={(e) => update(i, (c) => ({ ...c, labels: q.multiSelect ? (e.target.checked ? [...c.labels, o.label] : c.labels.filter((l) => l !== o.label)) : [o.label] }))}
              />
              <span>
                {o.label}
                {o.description && <span className="hint"> — {o.description}</span>}
              </span>
            </label>
          ))}
          {!q.options.length && <textarea placeholder={t(tm.writeAnswer)} value={choices[i]?.text ?? ""} disabled={busy} onChange={(e) => update(i, (c) => ({ ...c, text: e.target.value }))} />}
          {answerOf(q, choices[i]) && <div className="hint">{t(tm.answerLine, { answer: answerOf(q, choices[i]) })}</div>}
        </fieldset>
      ))}
      <ReplyGrantHeads state={grant} />
      <button className="pri" disabled={busy || !answer} title={answer ? "" : t(tm.answerAllTitle)} onClick={() => answer && props.onAnswer(answer, undefined, grant.seen())}>
        {t(tm.answer)}
      </button>
      <div className="hint ask-answer-route">{answerRoute(x)}</div>
    </div>
  );
}

/** The PRs a permission is for, each with the head the answer is checked against. */
function GrantHeadLines(props: { heads: Ask["grantHeads"] }) {
  return (
    <>
      {props.heads.map((h) => (
        <div key={`${h.repo}#${h.pr}`} className="ask-grant ask-grant-head">
          {grantHeadLine(h)}
        </div>
      ))}
    </>
  );
}

/**
 * A card's answers: what an answer does not take away, then one button per answer with what it sends and where,
 * and free text when the question takes it (a confirmation's 違う with its reason). Every button is off while one is
 * being sent, so a second tap sends nothing. A grant is on a line of its own. Also the Task screen's (TaskView).
 * A question tool's questions are answered together by QuestionFields, with no free-text box of the card's own.
 * `noText` = buttons only (the Task screen's box under the conversation).
 */
export function AnswerArea(props: { ask: Ask; busy: boolean; onAnswer: (a: AskAnswer, policy?: PolicyInput, seen?: GrantHead[]) => void; compact?: boolean; noText?: boolean }) {
  const { ask: x, busy } = props;
  // a grant the check folded in is shown and pressed here too: the options' answer is sent with it as the grant seen
  const grants = x.answers.includes("questions") ? answerButtons(x).filter((b) => b.answer.kind === "grant") : [];
  const from = askCardParts(x).from;
  if (x.answers.includes("questions"))
    return (
      <div className="ask-answer">
        {from && <div className="hint ask-from">{from}</div>}
        {blockerLines(x).map((l) => (
          <div key={l} className="hint warn ask-blocker">
            {l}
          </div>
        ))}
        <GrantHeadLines heads={headsBeside(x.grantHeads, grants.map((b) => b.grant))} />
        {grants.length > 0 && (
          <div className="ask-buttons">
            {grants.map((b) => (
              <div key={b.label} className="ask-button">
                <button className={b.primary ? "pri" : undefined} disabled={busy} onClick={() => props.onAnswer(b.answer)}>
                  {b.label}
                  {b.sub && <span className="ask-button-sub">{b.sub}</span>}
                </button>
                {b.grant && <div className="ask-grant">{t(m.grant, { grant: b.grant })}</div>}
                {b.grant && <GrantHeadLines heads={headsOfGrant(x.grantHeads, b.grant)} />}
              </div>
            ))}
          </div>
        )}
        <QuestionFields ask={x} busy={busy} onAnswer={props.onAnswer} />
      </div>
    );
  return <AnswerButtons {...props} from={from} />;
}

function AnswerButtons(props: { ask: Ask; busy: boolean; onAnswer: (a: AskAnswer, policy?: PolicyInput, seen?: GrantHead[]) => void; compact?: boolean; noText?: boolean; from: string | null }) {
  const { ask: x, busy, compact, noText, from } = props;
  const [text, setText] = useState("");
  // compact (Home's row): no 「次回も使う」 form (nor its note), and no line under 保留's button
  const [form, setForm] = useState<PolicyForm | null>(() => (compact ? null : initialPolicyForm(x)));
  const policy = policyInput(form);
  const answer = (a: AskAnswer, seen?: GrantHead[]) => props.onAnswer(a, a.kind === "hold" || a.kind === "deny" || a.kind === "confirm" ? undefined : policy, seen);
  const buttons = answerButtons(x);
  const takesText = x.answers.includes("text");
  const reply = takesReply(x);
  const confirm = x.answers.includes("confirm");
  // the heads a reply's permission would be for: read once its box is touched
  const toTask = repliesToTask(x);
  const [touched, setTouched] = useState(false);
  const grant = useCardGrantHeads(x, toTask && touched, busy);
  if (!buttons.length && !takesText && !confirm && !x.blockers.length && !x.policy.note) return null;
  return (
    <div className="ask-answer">
      {from && <div className="hint ask-from">{from}</div>}
      {x.kind === "stop" && x.lastReply && <LastReply text={x.lastReply} />}
      {blockerLines(x).map((l) => (
        <div key={l} className="hint warn ask-blocker">
          {l}
        </div>
      ))}
      {/* a PR a permission sentence names that no button's line shows */}
      <GrantHeadLines heads={headsBeside(x.grantHeads, buttons.map((b) => b.grant))} />
      {(buttons.length > 0 || takesText) && form && <PolicyDetails ask={x} busy={busy} form={form} setForm={setForm} policy={policy} answerText={buttons[0]?.send ?? t(m.typedText)} />}
      {/* a grant's note (not saved as a policy) is the API's refusal only: the card is as its mockup */}
      {x.policy.note && !form && !compact && !x.grant && !x.grants.some(Boolean) && <div className="hint ask-policy-note">{x.policy.note}</div>}
      {buttons.length > 0 && (
        <div className={buttons.some((b) => b.sub && (b.answer.kind === "choice" || b.answer.kind === "confirm")) ? "ask-buttons has-impact" : "ask-buttons"}>
          {buttons.map((b) => (
            <div key={b.label} className="ask-button">
              <button className={b.primary ? "pri" : undefined} disabled={busy} onClick={() => answer(b.answer)}>
                {b.label}
                {b.sub && !(compact && b.answer.kind === "hold") && <span className="ask-button-sub">{b.sub}</span>}
              </button>
              {b.grant && <div className="ask-grant">{t(m.grant, { grant: b.grant })}</div>}
              {b.grant && <GrantHeadLines heads={headsOfGrant(x.grantHeads, b.grant)} />}
            </div>
          ))}
        </div>
      )}
      <AskWhy why={shownWhy(x)} />
      {/* a wait's answer is not sent to its Task: its two buttons say what they do */}
      {(takesText || confirm || buttons.some((b) => b.answer.kind !== "dismiss")) && !(reply && buttons.length === 0) && !waitChoices(x) && (
        <div className="hint ask-answer-route">
          {answerRoute(x)}
          {policy && (takesText || buttons.some((b) => b.answer.kind !== "hold" && b.answer.kind !== "deny" && b.answer.kind !== "confirm")) ? t(m.savePolicy, { scope: scopeLabel(form!.scope, x) }) : ""}
        </div>
      )}
      {/* a reply and a grant both go to the Task: said right above its box */}
      {reply && <div className="hint ask-reply-target">{replyTarget(x)}</div>}
      {toTask && <ReplyGrantHeads state={grant} />}
      {(takesText || confirm) && !noText && (
        <div className="ask-text">
          <textarea value={text} placeholder={confirm ? t(m.reasonPlaceholder) : t(m.textPlaceholder)} onFocus={toTask ? () => setTouched(true) : undefined} onChange={(e) => setText(e.target.value)} disabled={busy} />
          <button disabled={busy || !text.trim()} onClick={() => answer(confirm ? { kind: "confirm", ok: false, text: text.trim() } : { kind: "text", text: text.trim() }, toTask ? grant.seen() : undefined)}>
            {confirm ? t(m.sendWrong) : reply ? t(m.replyAndContinue) : t(m.sendAnswer)}
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * One question as a card: what it is about and the question first, what changed or went on after an answer, the screen
 * mockups, the answer, and the facts the records have folded in 記録. `liveHead` is a live approval's own head (its title
 * and command); `standalone` is a card of its own (a row's questions are drawn inside the row).
 */
function AskCard(props: { ask: Ask; was: Answered | undefined; waitAnswer?: "stop" | "keep"; live: boolean; liveHead: ReactNode; sending: boolean; standalone: boolean; /** What was recorded of the answer in words given here. */ said?: string; onAnswer: (a: AskAnswer, policy?: PolicyInput, seen?: GrantHead[]) => void; onOpenTask: (id: string) => void }) {
  const { ask: x, was, live, sending } = props;
  const resume = resumeLabel(x);
  const state = cardState(x, props.waitAnswer);
  const parts = askCardParts(x);
  const taskId = askTaskId(x);
  // a question no button answers (a stop that takes no answer, a question tool's question without options) is answered in the Task's conversation
  const talk = !live && !x.answers.length && x.needs === "person" && (x.state === "open" || x.state === "held") && taskId !== null;
  return (
    <section className={`ask${props.standalone ? " card" : " ask-item"}${live ? " approval" : ""}`} data-ask={x.id}>
      <div className="ask-tags">
        <span className={`badge ask-kind ask-kind-${x.kind}`}>{KIND_LABEL[x.kind]}</span>
        <span className={`badge ask-state ask-state-${state}`}>{STATE_LABEL[state]}</span>
        {x.tier && (x.state === "open" || x.state === "held") && <span className={`badge tier-mark tier-${x.tier}`}>{TIER_LABEL[x.tier]}</span>}
        {waitersLine(x) && <span className="badge ask-unblocks">{waitersLine(x)}</span>}
      </div>
      {x.unblocks.length + x.waiting.length > 0 && (
        <div className="hint ask-unblocks-list">
          {unblockLinks([...x.unblocks, ...x.waiting], x.workspace?.id ?? null).map((u) => (
            <IssueLink key={u.number} workspaceId={u.workspaceId} number={u.number} url={u.url}>
              #{u.number} {u.title}
            </IssueLink>
          ))}
        </div>
      )}
      {/* what it is about and the question, before the answer buttons: a card read from its buttons up */}
      {parts.title && (
        <div className="ask-title">
          {waitCardPage(x) ?? parts.title.link ? (
            <IssueLink {...(waitCardPage(x) ?? parts.title.link!)}>{parts.title.text}</IssueLink>
          ) : (
            parts.title.text
          )}
        </div>
      )}
      {/* a live approval's own head says what it asks; a long question shows its first lines, 全文 opens it */}
      {!live && <AskBackground text={x.background} />}
      {parts.question && !live && <AskQuestion text={parts.question} />}
      {/* a stop, and a wait past its limit, have no question: the reason is what is read first */}
      {(x.kind === "stop" || x.kind === "wait") && x.needs === "person" && x.reason && (x.state === "open" || x.state === "held") && !live && <div className="ask-question ask-stop-reason">{x.reason}</div>}
      {x.stall && <StallRows ask={x} onOpenTask={props.onOpenTask} />}
      {props.liveHead}
      {was?.changes && (
        <div className={`hint ${was.changed ? "warn " : ""}ask-changes`}>
          {was.changed ? t(m.askChanged) : t(m.changedAtAnswer)}
          <ul>
            {was.changes.map((c) => (
              <li key={c}>{c}</li>
            ))}
          </ul>
        </div>
      )}
      {previousLines(x).length > 0 && (x.state === "open" || x.state === "held") && (
        <div className="hint warn ask-previous">
          {t(m.previousDiffers)}
          <ul>
            {previousLines(x).map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </div>
      )}
      {appliedLine(x) && <div className="hint ask-applied">{appliedLine(x)}</div>}
      {resume && (
        <div className={`badge ask-resume ask-resume-${resume.tone}`}>
          {resume.text}
          {x.resume?.state === "running" && x.resume.taskId && (
            <button className="ghost link" onClick={() => props.onOpenTask(x.resume!.taskId!)}>
              {t(m.openTask)}
            </button>
          )}
        </div>
      )}
      {/* what a confirmation is of — what confirming does (the warning) and every changed value, whole — is read above its button, never folded; a long value scrolls in place */}
      {parts.confirm.map((f, i) => (
        <div key={f.label} className={`ask-confirm-part${i === 0 ? " warn" : ""}`}>
          <div className="ask-confirm-label">{f.label}</div>
          <pre className="ask-confirm-value">{f.value}</pre>
        </div>
      ))}
      {/* seen before the answer buttons, to compare and then choose */}
      <Mockups list={x.mockups} />
      {props.said && <div className="reply-grant hint" role="status">{props.said}</div>}
      {/* before the facts: on a phone the buttons stay in the first screenful */}
      {props.waitAnswer ? (
        <div className="hint ask-wait-answered">{t(props.waitAnswer === "stop" ? m.waitAnsweredStop : m.waitAnsweredKeep)}</div>
      ) : (
        <AnswerArea key={x.id} ask={x} busy={sending} onAnswer={props.onAnswer} />
      )}
      {talk && (
        <button className="ghost link ask-talk" onClick={() => props.onOpenTask(taskId)}>
          {t(m.answerInTask)}
        </button>
      )}
      <details className="ask-record">
        <summary>{t(m.record)}</summary>
        <dl className="ask-facts">
          {parts.facts.map((f) => (
            <div key={f.label} className="ask-fact">
              <dt>{f.label}</dt>
              <dd>
                {f.link ? (
                  <IssueLink {...f.link}>{f.value}</IssueLink>
                ) : (
                  f.value
                )}
              </dd>
            </div>
          ))}
        </dl>
        {parts.unknown.length > 0 && <div className="hint ask-unknown">{t(m.unknownFacts, { labels: parts.unknown.join("・") })}</div>}
      </details>
    </section>
  );
}

/**
 * What holds a stalled queue (queueStall.ts), on Home's card and on the notice's card here: one line per owner, each
 * opening its Task or the Issue its question is on; the PR numbers in a line open them on GitHub. No answer is taken here.
 */
export function StallRows(props: { ask: Ask; onOpenTask: (id: string) => void; shown?: number; onOpenAsks?: () => void }) {
  const { rows, more } = stallRows(props.ask, { shown: props.shown });
  return (
    <div className="stall-rows">
      {rows.length > 0 && <div className="stall-group">{t(hm.stallOwnersHeading)}</div>}
      {rows.map((r, i) => (
        <div key={i} className="stall-row">
          <span className="t">
            <span className="stall-one">
              <WorkspaceTag ws={r.workspace} />
              {r.title}
            </span>
            <span className="stall-count">
              {r.state !== null && t(hm.stallOwnerState, { state: r.state, since: r.since! })}
              {r.refs.map((x, k) => (
                <Fragment key={k}>
                  {k > 0 && "・"}
                  {x.href ? <IssueLink {...x.href}>{x.text}</IssueLink> : x.text}
                </Fragment>
              ))}
              {r.refs.length > 0 && " ／ "}
              {r.count}
              {r.badge && <span className="badge stall-head-moved">{r.badge}</span>}
            </span>
          </span>
          {r.taskId ? (
            <button className="ghost link" onClick={() => props.onOpenTask(r.taskId!)}>
              {r.action}
            </button>
          ) : r.href ? (
            <IssueLink {...r.href}>{r.action}</IssueLink>
          ) : (
            r.openAsks &&
            props.onOpenAsks && (
              <button className="ghost link" onClick={props.onOpenAsks}>
                {t(hm.stallOpenAsks)}
              </button>
            )
          )}
        </div>
      ))}
      {more > 0 && props.onOpenAsks && (
        <button className="ghost link stall-more" onClick={props.onOpenAsks}>
          {t(hm.stallMore, { n: more })}
        </button>
      )}
    </div>
  );
}

/** Where a question's card leads to, as links (not answers): the Task's conversation and the Issue, each once however many questions share it. */
function AskLinks(props: { asks: Ask[]; onOpenTask: (id: string) => void }) {
  const tasks = new Map<string, string>();
  const issues = new Map<string, IssueRef>();
  for (const x of props.asks) {
    const id = askTaskId(x);
    if (id && !tasks.has(id)) tasks.set(id, x.task?.title ?? id);
    const link = issueOpenLink(x);
    // by workspace and number: a backlog kept here gives every Issue the url ""
    const key = link ? `${link.workspaceId ?? ""}#${link.number}:${link.url}` : "";
    if (link && !issues.has(key)) issues.set(key, link);
  }
  if (tasks.size === 0 && issues.size === 0) return null;
  return (
    <div className="ask-links">
      {[...tasks].map(([id, title]) => (
        <button key={id} className="ghost link" onClick={() => props.onOpenTask(id)}>
          {tasks.size > 1 ? `${t(m.seeTaskTalk)}: ${title}` : t(m.seeTaskTalk)}
        </button>
      ))}
      {[...issues].map(([url, link]) => (
        <IssueLink key={url} {...link} className="ghost link">
          {t(m.openIssue)}
        </IssueLink>
      ))}
    </div>
  );
}

/**
 * 判断待ち: every question waiting on the user — tool approvals, the backlog's decisions and confirmations, a Task's
 * operational check, stops and waits — split into the person's, the automatic ones, answered and resolved. The person's
 * are a line per target (a PBI, else a Task) that opens in place to the questions and their answers; a tool approval stays
 * a card of its own, answered with one tap, and goes first. Elsewhere is a link (the Task's conversation, the Issue).
 */
export function Approvals(props: { approvals: PendingApproval[]; /** The header's Workspace scope: a Workspace id, or null for all. */ scope: Scope; /** The Tasks and their stop marks: 待機中's count is Home's (`waitingCount`). */ tasks: TaskSummary[]; stopMarks: Record<string, TaskStopMark> | null; onAnswered: (a: PendingApproval) => void; onOpenTask: (id: string) => void; onError: (msg: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [list, setList] = useState<AskList | null>(null);
  const [failed, setFailed] = useState(false);
  // the cards answered here, by the id they were shown with, and the one being sent
  const [answered, setAnswered] = useState<Map<string, Answered>>(new Map());
  const [sending, setSending] = useState<string | null>(null);
  // the conditions picked are kept in the browser; the search only while the screen is open
  const [filter, setFilter] = useState<FacetSelection>(() => loadFacets(facetStore(), ASK_FILTER_KEY, ASK_FACETS));
  const [q, setQ] = useState("");
  const changeFilter = (next: FacetSelection) => {
    setFilter(next);
    const store = facetStore();
    if (store) saveFacets(store, ASK_FILTER_KEY, next);
  };
  // the rows opened, by row key; only while the screen is open, and a list read again does not close one
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  // the questions answered here, each with the ids the list already had answered for it then: the answer's result stays in
  // its row when the list has it (a decision under a new id); one answered elsewhere goes where the list has it
  const [answeredRows, setAnsweredRows] = useState<AnsweredHere[]>([]);
  // the Workspace whose questions going on by their recommendation are being confirmed together
  const [confirming, setConfirming] = useState<string | null>(null);
  // a heading's button of the waits past their limit is being sent, and the questions its last press could not answer
  const [waitSending, setWaitSending] = useState(false);
  const [waitFailed, setWaitFailed] = useState<WaitFailure[]>([]);
  // the waits answered from their own card, by the id and what was answered: the card says it in place of its buttons until the list read again no longer has it (not kept anywhere)
  const [waitAnswered, setWaitAnswered] = useState<Map<string, "stop" | "keep">>(new Map());
  const { said, read: readSaid } = useSaidLines();
  const { onError } = props;
  const seq = useRef(0);
  const load = useCallback(() => {
    const mine = ++seq.current;
    api
      .asks()
      .then((l) => {
        if (mine !== seq.current) return; // an older answer never overwrites a newer one
        setList(l);
        setAnswered((m) => pruneAnswered(m, l.asks));
        setWaitAnswered((w) => (w.size === 0 ? w : new Map([...w].filter(([id]) => l.asks.some((a) => a.id === id)))));
        setFailed(false);
      })
      .catch((e) => {
        if (mine !== seq.current) return;
        setFailed(true);
        onError(t(m.loadAsksFailed, { error: String(e.message ?? e) }));
      });
  }, [onError]);
  // on open, and when an approval comes or goes (the live list moves first; the rest is read again with it)
  const approvalKeys = props.approvals.map((a) => `${a.taskId}/${a.id}`).join(" ");
  // a wait passing its limit sends no event: its question is read when the Tasks past their limit change
  const held = heldKey(props.tasks, props.stopMarks, Date.now());
  useEffect(load, [load, approvalKeys, held]);
  // while a Task logs in for an SSO batch (its device code, and the rest going on after it), or an AWS login waits, they are read again
  const loggingIn = list?.batches.some((b) => b.loggingIn || (b.kind === "aws" && b.awsLogin?.state === "waiting")) ?? false;
  useEffect(() => {
    if (!loggingIn) return;
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [loggingIn, load]);

  const answer = (a: PendingApproval, decision: "allow" | "deny") => {
    setBusy(`${a.taskId}/${a.id}`);
    api
      .permission(a.taskId, a.id, decision)
      .then(() => props.onAnswered(a))
      .catch((e) => props.onError(t(m.answerFailedFor, { title: a.taskTitle, error: String(e.message ?? e) })))
      .finally(() => setBusy(null));
  };
  const askId = (a: PendingApproval) => `approval:${a.taskId}:${a.id}`;
  const send = (x: Ask, answer: AskAnswer, policy?: PolicyInput, seen?: GrantHead[]) => {
    if (sending || waitSending || waitAnswered.has(x.id)) return;
    setSending(x.id);
    setWaitFailed((f) => f.filter((y) => y.id !== x.id));
    // a wait past its limit that is answered is gone from the list read again: only what it was answered is kept here until then
    const wait = waitChoices(x);
    const done = (v: Answered) => {
      setAnswered((m) => new Map(m).set(x.id, v));
      if (x.kind === "approval") return;
      const here = answeredHere(list?.asks ?? [], x);
      setAnsweredRows((r) => [...r, here]);
    };
    api
      .answerAsk(x, answer, policy, seen)
      .then((r) => {
        readSaid(x, answer, r);
        if (wait) setWaitAnswered((w) => new Map(w).set(x.id, answer.kind === "choice" && answer.choice === wait.keep ? "keep" : "stop"));
        else done({ ask: r.ask ?? x, changes: r.changes.length ? r.changes : undefined });
        const pending = props.approvals.find((a) => askId(a) === x.id);
        if (pending) props.onAnswered(pending);
        load();
      })
      .catch((e: Error & { status?: number; body?: AskChanged }) => {
        if (e.status === 409 && e.body?.changes) {
          // the question changed: what changed, kept on the question now (by its id), which comes with the list read again;
          // with no question now (answered elsewhere, gone) the reason is said at once
          const current = e.body.current;
          if (current) setAnswered((m) => new Map(m).set(current.id, { ask: current, changes: e.body!.changes, changed: true }));
          else props.onError(t(m.answerChanged, { error: e.body.error, changes: e.body.changes.join(" / ") }));
          load();
        } else props.onError(t(m.answerFailed, { error: String(e.message ?? e) }));
      })
      .finally(() => setSending(null));
  };
  // `shown`: the questions listed under the button as the person pressed it — the ones they saw are the ones confirmed
  const confirmAll = (workspaceId: string, shown: Ask[]) => {
    if (sending || confirming || waitSending) return;
    setConfirming(workspaceId);
    api
      .confirmProceeding(workspaceId, shown.map((a) => a.id))
      .catch((e) => props.onError(t(m.confirmAllFailed, { error: String(e.message ?? e) })))
      // read again either way: a failure part way leaves the ones already confirmed out of the group
      .finally(() => {
        setConfirming(null);
        load();
      });
  };
  // `shown`: the questions under the heading as the person pressed its button — only these are answered (one that came up
  // since is not), each with its own choice. One that fails says so on its own; the others stay answered
  const answerWaits = (shown: Ask[], which: "stop" | "keep") => {
    if (sending || confirming || waitSending) return;
    const targets = shown.flatMap((x) => { const c = waitChoices(x); const choice = c ? c[which] : null; return choice !== null && !waitAnswered.has(x.id) ? [{ id: x.id, ask: x, label: x.task?.title ?? x.task?.id ?? x.id, choice }] : []; });
    setWaitSending(true);
    setWaitFailed([]);
    Promise.all(targets.map((g) => api.answerAsk(g.ask, { kind: "choice", choice: g.choice }).then((): WaitFailure[] => [], (e): WaitFailure[] => [{ id: g.id, text: t(m.waitAnswerFailed, { label: g.label, error: String(e.message ?? e) }) }])))
      .then((r) => setWaitFailed(r.flat()))
      .finally(() => {
        setWaitSending(false);
        load();
      });
  };
  const anySending = sending !== null || confirming !== null || waitSending;
  const live = (x: Ask) => (x.kind === "approval" && x.state === "open" ? props.approvals.find((a) => x.id === askId(a)) : undefined);
  // the live approvals the list does not have yet (it is loading, failed, or older): still answered with one tap
  const unlisted = unlistedApprovals(list?.asks ?? [], props.approvals);
  // `buttons` false: the card's answer buttons answer it; the title and the command stay
  const approvalHead = (a: PendingApproval, buttons = true) => (
    <>
      <button className="ghost link t" onClick={() => props.onOpenTask(a.taskId)}>
        {a.taskTitle}
      </button>
      {mcpHintLabel(a.mcpHint) && <span className={"mcp-mark mcp-" + a.mcpHint} title={t(tm.mcpHintNote)}>{mcpHintLabel(a.mcpHint)}</span>}
      <pre className="approval-detail">{summarize(a)}</pre>
      {/* one tap, before the facts: on a phone the buttons stay in the first screenful */}
      {buttons && <div className="approval-actions">
        <button className="pri" disabled={busy !== null} onClick={() => answer(a, "allow")}>
          {t(m.allow)}
        </button>
        <button disabled={busy !== null} onClick={() => answer(a, "deny")}>
          {t(m.deny)}
        </button>
      </div>}
    </>
  );
  // a question answered here that the list no longer has (a check whose Task went on, a confirmation) stays, as the
  // answer returned it — unless the list has it answered under its new id (a decision's names the answer's time)
  const kept = list ? keptAnswers(answered, list.asks) : [];
  const all = list ? [...list.asks, ...kept] : [];
  const chips = workspaceChips(all);
  // the header's scope as it is: a registered Workspace without questions is cut to none, not shown as all
  const narrowed = props.scope;
  const batches = list?.batches ?? [];
  const stall = stallOutsideScope(all, narrowed);
  // a batch's questions are answered on its card
  const visible = asksInScope(hiddenByBatches(all, batches), narrowed);
  // the cards' badge is on the question as answered here (a kept answer is not the person's any more)
  const cardOf = (shown: Ask) => { const was = answered.get(shown.id); return was && !was.changed ? was.ask : shown; };
  // a question answered here stays in the person's row, with what the answer did, until the screen is opened again (a tool approval is a card of its own: it goes where the list has it)
  // one that went on by its recommendation was never the person's: answered here, it goes where the list has it
  const stays = (a: Ask) => { const was = answered.get(a.id); return a.kind !== "approval" && !a.proceeding && (!!was && !was.changed || answeredInRow(a, answeredRows)); };
  // the filter narrows each group's lines; what was answered here stays, so the answer's result can be read
  const filtering = askFilterActive(filter, q);
  const narrow = (list: Ask[], rows = true) => applyAskFilter(list, filter, q, Date.now(), (a) => stays(a) || answered.has(a.id), rows);
  // 待機中 is what Home lists under it (`waitingRows`): the Tasks that wait, and the question rows whose Task is not one of them
  const waitRows = waitingRows(props.tasks, props.stopMarks, all, Date.now(), { stall: stallAskOf(all), batches });
  const visibleIds = new Set(visible.map((a) => a.id));
  // a waiting Task is no question: it has no condition to hold, and the search reads its title
  const waitTasksShown = waitRows.tasks.filter((w) => (narrowed === null || (w.task.workspaceId ?? "") === narrowed) && !facetActive(filter) && w.task.title.toLowerCase().includes(q.trim().toLowerCase()));
  const waitAskRowsShown = waitRows.asks.filter((r) => r.asks.some((a) => visibleIds.has(a.id)) && narrow(r.asks).length > 0);
  const waitingTotal = waitTasksShown.length + waitAskRowsShown.length;
  const waitingGroup = { key: "waiting" as const, label: t(common.laneWaits), asks: waitAskRowsShown.flatMap((r) => r.asks).filter((a) => visibleIds.has(a.id)) };
  const grouped = groupAsks(visible.filter((a) => !stays(a))).flatMap((g) => {
    const left = g.key === "waiting" ? [] : g.key === "person" ? g.asks : narrow(g.asks, false);
    return left.length > 0 ? [{ ...g, asks: left }] : [];
  });
  // in the groups' order: after the person's and the ones going on by their recommendation
  const others = waitingTotal === 0 ? grouped : [...grouped.filter((g) => g.key === "person" || g.key === "proceeding"), waitingGroup, ...grouped.filter((g) => g.key !== "person" && g.key !== "proceeding")];
  const personBase = others.find((g) => g.key === "person");
  const personAsks = narrow(visible.filter((a) => stays(a) || personBase?.asks.includes(a))).map(cardOf);
  const person = personAsks.length > 0 ? { key: "person" as const, label: personBase?.label ?? t(tm.groupPerson), asks: personAsks } : null;
  const scoped = [...(person ? [person] : []), ...others.filter((g) => g.key !== "person")];
  // the waits past their limit that are answered here: a heading per kind of wait, out of the rows
  const waits = waitGroups(personAsks).flatMap((g) => g.asks);
  const inWaits = new Set(waits.map((a) => a.id));
  const tiers = tierSections({
    approvals: personAsks.filter((a) => a.kind === "approval"),
    sections: workspaceSections(personAsks.filter((a) => a.kind !== "approval" && !inWaits.has(a.id))).map((s) => ({ ...s, rows: askRows(s.asks) })),
    waits,
  }, answeredRows);
  const waitsShown = tiers.flatMap((s) => s.waits);
  // a failure whose question is no longer under a heading (it changed, or left the list) is still said
  const waitFailedGone = waitFailed.filter((f) => !waitsShown.some((a) => a.id === f.id));
  const personShown = tiers.reduce((n, s) => n + s.approvals.length + s.sections.reduce((k, w) => k + w.rows.length, 0) + s.waits.length, waitFailedGone.length);
  // the group's heading counts as the screen's does: the rows still open, and the tool approvals still open
  const personOpen = tiers.reduce((n, s) => n + s.open, 0);
  // the live approvals not in the list yet have no Workspace: shown (and counted) whatever the filter
  const open = (narrowed === null ? needsCount(all) : (chips.find((c) => c.key === narrowed)?.count ?? 0)) + unlisted.length;
  const toggle = (key: string) => setExpanded((s) => { const n = new Set(s); if (!n.delete(key)) n.add(key); return n; });
  const card = (x: Ask, standalone: boolean) => {
    const a = live(x);
    return <AskCard key={x.id} ask={x} was={answered.get(x.id)} waitAnswer={waitAnswered.get(x.id)} live={!!a} liveHead={a ? approvalHead(a, !x.answers.length) : null} sending={anySending} standalone={standalone} said={said.find((l) => l.id === x.id)?.said} onAnswer={(an, policy, seen) => send(x, an, policy, seen)} onOpenTask={props.onOpenTask} />;
  };
  const rowView = (r: AskRow) => {
    const isOpen = expanded.has(r.key);
    return (
      <section key={r.key} className="card ask-row" data-row={r.key}>
        <button className="ask-row-head" aria-expanded={isOpen} onClick={() => toggle(r.key)}>
          <span className="ask-row-title">{r.title.text}</span>
          {r.lead && <span className="ask-row-lead">{r.lead}</span>}
          <span className="ask-tags">
            {r.tier && <span className={`badge tier-mark tier-${r.tier}`}>{TIER_LABEL[r.tier]}</span>}
            {r.kinds.map((k) => (
              <span key={k} className={`badge ask-kind ask-kind-${k}`}>{KIND_LABEL[k]}</span>
            ))}
            {waitersLine(r) && <span className="badge ask-unblocks">{waitersLine(r)}</span>}
          </span>
        </button>
        {isOpen && (
          <div className="ask-row-body">
            {r.asks.map((x) => card(cardOf(x), false))}
            <AskLinks asks={r.asks} onOpenTask={props.onOpenTask} />
          </div>
        )}
      </section>
    );
  };

  return (
    <main className="main approvals">
      <section className="card">
        <div className="row head">
          <h5>
            {t(m.approvalsHeading)} <span className="hint">{open}</span>
          </h5>
          <button className="ghost" onClick={load}>
            {t(m.reload)}
          </button>
        </div>
        {/* narrows on top of the header's scope */}
        <div className="ask-filters">
          <FacetFilter prefix="asks" q={q} onQ={setQ} searchLabel={t(m.askSearchLabel)} facets={ASK_FACETS} filter={filter} onChange={changeFilter} />
          {filtering && <div className="hint ask-filter-hint">{t(m.filterHint)}</div>}
        </div>
        {filtering && list && personShown === 0 && others.every((g) => g.key === "person") && waitingTotal === 0 && <div className="hint ask-filter-none">{t(m.filterNone)}</div>}
        {failed && <div className="hint warn ask-failed">{list ? t(m.failedStale) : t(m.failedNone)}{t(m.failedRetry)}</div>}
        {!list && !failed && <div className="muted">{t(m.loading)}</div>}
        {list && list.asks.length === 0 && <div className="muted">{t(m.noAsks)}</div>}
      </section>
      {/* the stalled queue's notice, which the scope leaves out, so what Home's card sends here is here; not counted, and the filter leaves it, as it does the batches (logins and deploy approvals) */}
      {stall && card(stall, true)}
      {batches.map((b) => (
        <BatchCard key={b.id} batch={b} onOpenTask={props.onOpenTask} onError={props.onError} onDone={load} />
      ))}
      {unlisted.map((a) => (
        <section key={askId(a)} className="card ask approval" data-ask={askId(a)}>
          <div className="ask-tags">
            <span className="badge ask-kind ask-kind-approval">{KIND_LABEL.approval}</span>
            <span className="badge ask-state ask-state-open">{STATE_LABEL.open}</span>
            <span className="badge tier-mark tier-now">{TIER_LABEL.now}</span>
          </div>
          {approvalHead(a)}
        </section>
      ))}
      {/* of an answer whose card is gone */}
      <SaidLines lines={said.filter((l) => !all.some((a) => a.id === l.id))} />
      {scoped.map((g) => {
        const isPerson = g.key === "person";
        if (isPerson && personShown === 0) return null;
        const body = isPerson ? (
          <>
            {tiers.map((tier) => (
              <div key={tier.tier} className={`ask-tier ask-tier-${tier.tier}`} data-tier={tier.tier}>
                <h5 className="ask-tier-head">
                  {TIER_LABEL[tier.tier]} <span className="hint">{tier.open}</span>
                </h5>
                <div className="hint ask-tier-note">{TIER_NOTE[tier.tier]}</div>
                {/* an approval the live list does not have yet has no Task heading of its own: the link leads to its Task */}
                {tier.approvals.map((x) => (live(x) ? card(x, true) : <div key={x.id}>{card(x, true)}<AskLinks asks={[x]} onOpenTask={props.onOpenTask} /></div>))}
                {tier.sections.map((ws) => (
                  <div key={ws.key} className="ask-workspace" data-workspace={ws.key}>
                    <h6 className="ask-workspace-head">
                      {ws.name} <span className="hint">{ws.rows.filter((r) => r.open).length}</span>
                    </h6>
                    {ws.rows.map(rowView)}
                  </div>
                ))}
                <WaitGroups groups={waitGroups(tier.waits)} busy={anySending} failures={waitFailed} answered={waitAnswered} card={(x) => card(x, true)} onAnswerAll={answerWaits} onOpenTask={props.onOpenTask} />
              </div>
            ))}
            {waitFailedGone.map((f) => (
              <div key={f.id} className="hint warn ask-wait-failed">
                {f.text}
              </div>
            ))}
          </>
        ) : (
          <>
            {g.key === "auto" && <div className="hint">{t(m.autoHint)}</div>}
            {g.key === "waiting" &&
              waitTasksShown.map((w) => (
                <button key={w.task.id} className="row link ask-waiting-task" data-task={w.task.id} onClick={() => props.onOpenTask(w.task.id)}>
                  <span className="dot idle" />
                  <span className="t">{w.task.title}</span>
                  <span className="m">{w.reason ? REASON_LABEL[w.reason] : outcomeLabel(w.task.outcome)}</span>
                </button>
              ))}
            {g.key === "proceeding" && <div className="hint">{t(m.proceedingHint)}</div>}
            {workspaceSections(g.asks).map((ws) => (
              <div key={ws.key} className="ask-workspace" data-workspace={ws.key}>
                <h6 className="ask-workspace-head">
                  {ws.name} <span className="hint">{ws.asks.length}</span>
                </h6>
                {/* one press for the Workspace: the work already went on with these, so confirming them lets nothing new through */}
                {g.key === "proceeding" && ws.key !== "" && confirmable(ws.asks) > 0 && (
                  <button className="ask-confirm-all" disabled={anySending} onClick={() => confirmAll(ws.key, ws.asks)}>
                    {t(m.confirmAllProceeding)}
                  </button>
                )}
                {ws.asks.map((shown) => {
                  const x = cardOf(shown);
                  return (
                    <div key={x.id}>
                      {card(x, true)}
                      {x.deferred && <div className="hint ask-deferred">{deferredLine(x)}</div>}
                      {!live(x) && <AskLinks asks={[x]} onOpenTask={props.onOpenTask} />}
                    </div>
                  );
                })}
              </div>
            ))}
          </>
        );
        // the groups with nothing to do are folded into one line with their count: open only while the screen is (no state kept)
        if (!isPerson)
          return (
            <details key={g.key} className={`ask-group ask-fold ask-group-${g.key}`}>
              <summary className="ask-fold-head">
                {g.label} <span className="hint">{g.key === "waiting" ? waitingTotal : g.asks.length}</span>
                {g.key === "done" && settledCount(g.asks) > 0 && <span className="hint ask-settled">{t(m.settledCount, { count: settledCount(g.asks) })}</span>}
              </summary>
              {body}
            </details>
          );
        return (
          <section key={g.key} className={`ask-group ask-group-${g.key}`}>
            <h5 className="ask-group-head">
              {g.label} <span className="hint">{personOpen}</span>
            </h5>
            {body}
          </section>
        );
      })}
      {/* what a Workspace could not read is no help in answering, so it comes after every row instead of pushing them down */}
      {list && list.errors.length > 0 && (
        <section className="card ask-errors">
          {list.errors.map((e) => (
            <div key={e.workspaceId} className="hint">
              {e.workspaceName}: {e.message}
            </div>
          ))}
        </section>
      )}
    </main>
  );
}

/**
 * The Tasks stopped on the same wait, across Workspaces: sso = one 「ログインする」 sends the oldest Task on to log
 * in (its device code shows here), the rest go on after it; deploy = the chosen Tasks (all at first) get the approval;
 * aws = a runner's AWS session lapsed: its login command (Settings) logs in again here, and the stopped Tasks go on after.
 */
export function BatchCard(props: { batch: AskBatch; onOpenTask: (id: string) => void; onError: (m: string) => void; onDone: () => void }) {
  const { batch: b } = props;
  const [off, setOff] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [changed, setChanged] = useState(false);
  const chosen = b.asks.map((a) => a.taskId).filter((id) => !off.has(id));
  const awsRunner = b.runner ?? "";
  const awsStart = () => {
    setBusy(true);
    api.awsLogin(awsRunner).catch((e) => props.onError(t(common.awsLoginFailedWhy, { error: String(e.message ?? e) }))).finally(() => { setBusy(false); props.onDone(); });
  };
  const awsCancel = () => {
    setBusy(true);
    api.awsLoginCancel(awsRunner).catch((e) => props.onError(t(common.awsLoginFailedWhy, { error: String(e.message ?? e) }))).finally(() => { setBusy(false); props.onDone(); });
  };
  const press = () => {
    setBusy(true);
    setChanged(false);
    api
      // deploy: the chosen Tasks with their questions as this card shows them — the approval is for what was seen
      .answerBatch(b.id, b.kind === "sso" ? undefined : chosen, b.kind === "sso" ? undefined : b.asks.filter((a) => !off.has(a.taskId)).map((a) => a.askId), b.kind === "sso" ? undefined : b.asks.filter((a) => !off.has(a.taskId)).map((a) => a.stopId))
      // 409: a chosen Task's question or stop changed (or left the batch) since the card was drawn — what was not sent yet is not; the batch is read again below.
      // The notice stays on this card (above its button), not in the screen's error banner
      .catch((e: Error & { status?: number }) => (e.status === 409 ? setChanged(true) : props.onError(t(m.batchFailed, { batch: BATCH_LABEL[b.kind], error: String(e.message ?? e) }))))
      // read again either way: a failure part way leaves the Tasks already sent out of the batch
      .finally(() => {
        setBusy(false);
        props.onDone();
      });
  };
  return (
    <section className="card ask ask-batch" data-batch={b.id}>
      <h5>
        {b.kind === "aws" ? t(common.awsLostTitle, { runner: runnerLabel(awsRunner) }) : BATCH_LABEL[b.kind]} <span className="hint">{b.asks.length + (b.loggingIn ? 1 : 0)}</span>
      </h5>
      {b.loggingIn && (
        <div className="ask-batch-login">
          <div className="hint">
            {t(m.loggingIn)}<button className="ghost link" onClick={() => props.onOpenTask(b.loggingIn!.taskId)}>{b.loggingIn.title}</button>
          </div>
          <DeviceAuth auth={b.deviceAuth} onError={props.onError} />
        </div>
      )}
      <ul className="ask-batch-tasks">
        {batchLines(b).map((l) => (
          <li key={l.taskId} data-task={l.taskId}>
            {b.kind === "deploy" && (
              <input type="checkbox" checked={!off.has(l.taskId)} disabled={busy} onChange={(e) => setOff((s) => { const n = new Set(s); if (e.target.checked) n.delete(l.taskId); else n.add(l.taskId); return n; })} />
            )}{" "}
            <button className="ghost link" onClick={() => props.onOpenTask(l.taskId)}>{l.text}</button>
          </li>
        ))}
      </ul>
      {changed && <div className="hint warn ask-changes" role="alert">{t(m.askChanged)}</div>}
      <div className="approval-actions">
        {b.kind === "aws" ? (
          b.awsCommand ? <AwsLoginBox view={b.awsLogin ?? null} busy={busy} onStart={awsStart} onCancel={awsCancel} /> : <div className="hint">{t(common.awsLoginNoCommand)}</div>
        ) : b.kind === "sso" ? (
          <button className="pri" disabled={busy || b.loggingIn !== null || b.asks.length === 0} onClick={press}>{t(m.logIn)}</button>
        ) : (
          <button className="pri" disabled={busy || chosen.length === 0} onClick={press}>{t(m.approveAll)}</button>
        )}
      </div>
    </section>
  );
}

/**
 * A question's screen mockups: a button per title, and the one pressed opened below in the artifact view of the
 * Task screen. Pressing it again closes it. Nothing when there are none.
 */
export function Mockups(props: { list: Artifact[] }) {
  const [open, setOpen] = useState<string | null>(null);
  if (props.list.length === 0) return null;
  const shown = props.list.find((a) => a.id === open) ?? null;
  return (
    <div className="mockups">
      <div className="hint">{t(m.mockups)}</div>
      <div className="mockup-buttons">
        {props.list.map((a) => (
          <button key={a.id} className="ghost mockup" aria-pressed={a.id === open} onClick={() => setOpen(a.id === open ? null : a.id)}>
            {a.title}
          </button>
        ))}
      </div>
      {shown && <ArtifactBody key={shown.id} a={shown} shown onRefreshed={() => undefined} />}
    </div>
  );
}

/** A question card's question: whole when short; the first lines and 全文 when long. */
export function AskQuestion(props: { text: string }) {
  const q = questionHead(props.text);
  if (!q.more) return <div className="ask-question">{props.text}</div>;
  return (
    <details className="ask-question">
      <summary>
        <span className="q-head">{q.head}</span>
        <span className="hint q-more"> {t(m.questionWhole)}</span>
        <span className="hint q-less">{t(m.questionFold)}</span>
      </summary>
      {props.text}
    </details>
  );
}

/** A stop's Task's last reply, as it is (never read for questions): the first lines, 全文 opens the rest; open only while the screen is. */
function LastReply(props: { text: string }) {
  const r = replyPreview(props.text);
  return (
    <div className="ask-lastreply">
      <div className="hint ask-lastreply-label">{t(m.lastReply)}</div>
      {!r.more ? (
        <div className="ask-lastreply-text">{props.text}</div>
      ) : (
        <details className="ask-lastreply-text">
          <summary>
            <span className="q-head">{r.head} …</span>
            <span className="hint q-more"> {t(m.lastReplyAll)}</span>
            <span className="hint q-less">{t(m.lastReplyFold)}</span>
          </summary>
          {props.text}
        </details>
      )}
    </div>
  );
}
