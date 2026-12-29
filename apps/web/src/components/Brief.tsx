import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { isWorkingStatus, type CheckRun, Footprint, LedgerSummary, OpsLoad, RunnerInfo, StagedChange, Task, TaskEvals, TaskSummary, Workspace } from "@switchboard/protocol";
import { outcomeLabel } from "../attention.ts";
import { taskLoadLine } from "../ops.ts";
import { api } from "../api/index.ts";
import { type TaskDetail } from "../api/tasks.ts";
import type { ReleaseStatus } from "../release.ts";
import { ReleasePanel } from "./ReleasePanel.tsx";
import { ForkCompare } from "./ForkCompare.tsx";
import { CopyButton, fmtClock, fmtUsd, githubBudgetLabel, githubBudgetLow, pct, RunnerPill } from "./ui.tsx";
import { accountMark, windowLabel } from "../quota.ts";
import { resumeBlock } from "../resumeTag.ts";
import { ModelSelect } from "./ModelSelect.tsx";
import { EffortSelect } from "./EffortSelect.tsx";
import { AttachmentGallery } from "./Attachments.tsx";
import { ReplyGrantHeads, useReplyGrantHeads } from "./GrantHeads.tsx";
import { firstInstruction, foldTranscript } from "../transcript.ts";
import { HumanEvalForm, humanEvalKey } from "./HumanEvalForm.tsx";
import { humanAnswerMark, humanLabel, judgeAverage, judgeMin, judgeRows, metricRows, modelsLabel } from "../evals.ts";
import { jstDateTime } from "../time.ts";
import { t } from "../i18n.ts";
import { modelSuggestionNote } from "../routingNote.ts";
import { brief as m } from "../i18n/brief.ts";

/** How long 再評価 shows 判定中 without word from the daemon: the judge's 90 s, a fallback turn, and slack. */
const JUDGING_WAIT_MS = 200_000;

/** What the side panel reads when a task opens. */
export type SideReads = {
  fp: Footprint;
  load: OpsLoad;
  evals: TaskEvals;
  checks: { run: CheckRun | null; running: boolean; meta: boolean; current: boolean };
  staged: Array<Omit<StagedChange, "before" | "after">>;
};

/** Reads all at once and returns the ones that answered, so the caller can put them in state in one go (one commit, not one per response).
 * A read that fails is left out and the others still show; the order the answers arrive in does not change the result. */
export async function readSide(reads: { [K in keyof SideReads]: () => Promise<SideReads[K]> }): Promise<Partial<SideReads>> {
  const keys = Object.keys(reads) as Array<keyof SideReads>;
  const settled = await Promise.allSettled(keys.map((k) => reads[k]()));
  const out: Record<string, unknown> = {};
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") out[keys[i]!] = r.value;
  });
  return out as Partial<SideReads>;
}

/** A Task's checks are read again (a turn ended, `checks.updated`) only when the last read said they exist: only a Task of the meta
 * workspace has any, and that does not change, so a Task whose read said no is not asked again; one not read yet (or whose read failed) is. */
export function checksReadAgain(last: { meta: boolean } | null): boolean {
  return last === null || last.meta;
}

/** Drops the batch's evals, checks and staged changes when a newer read of the same kind started after the batch (`at` is each
 * kind's read counter when the batch started, `now` when it answered): that read's answer is the newer one, whichever lands last. */
export function freshSide(r: Partial<SideReads>, at: Record<"evals" | "checks" | "staged", number>, now: Record<"evals" | "checks" | "staged", number>): Partial<SideReads> {
  const out = { ...r };
  for (const k of ["evals", "checks", "staged"] as const) if (at[k] !== now[k]) delete out[k];
  return out;
}

export function Brief(props: { task: Task; detail?: TaskDetail; ledger: LedgerSummary | null; onAbort: () => void; checksRev?: number; evalsRev?: number; /** 改善要望にする: opens the feedback dialog with a draft from this task's evaluations. */ onImprove?: (taskId: string) => void; onRestarting?: () => void; runners?: RunnerInfo[]; noTerminal?: boolean; onTask?: (t: Task) => void; tasks?: TaskSummary[]; onOpenTask?: (id: string) => void; workspaces?: Workspace[]; open: boolean; onClose: () => void; /** 評価をお願い: scroll to 自分の評価 once the evals are read, then onFocused */ focus?: "human"; onFocused?: () => void }) {
  // Shadow run: the linked task, whichever side this one is. Derived from the task list so no extra fetch is needed.
  const shadowTask = props.task.shadowOf ? undefined : props.tasks?.find((t) => t.shadowOf === props.task.id);
  const primaryTask = props.task.shadowOf ? props.tasks?.find((t) => t.id === props.task.shadowOf) : undefined;
  // Fork: the Task this one was split from, and the Tasks split from this one, from the Task list.
  const forkParent = props.task.forkOf ? props.tasks?.find((t) => t.id === props.task.forkOf) : undefined;
  const forksOf = (id: string) => (props.tasks?.filter((t) => t.forkOf === id) ?? []).sort((a, b) => a.createdAt - b.createdAt); // numbered in the order made, not the list's recency order
  const forkChildren = forksOf(props.task.id);
  // 並べて見る: the parent and the fork to show on the right first; closed when another Task opens
  const [compare, setCompare] = useState<{ parentId: string; childId: string } | null>(null);
  const compareParent = compare ? props.tasks?.find((t) => t.id === compare.parentId) : undefined; // from the live list: its status decides what can be archived
  useEffect(() => setCompare(null), [props.task.id]);
  const [fp, setFp] = useState<Footprint | null>(null);
  // Permission mode: the daemon's list for this runner; a change applies live (Claude) or from the next turn (Codex).
  const runnerInfo = props.runners?.find((r) => r.id === props.task.runner);
  const modes = runnerInfo?.permissionModes ?? [];
  const [modeErr, setModeErr] = useState<string | null>(null);
  const [modeBusy, setModeBusy] = useState(false);
  // What the runner itself last reported: session.start.permissionMode, or the `permission mode: X` status echo after a live switch.
  const events = props.detail?.events;
  const reportedMode = useMemo(() => {
    for (let i = (events?.length ?? 0) - 1; i >= 0; i--) {
      const ev = events![i]!.ev;
      if (ev.t === "session.start" && ev.permissionMode) return ev.permissionMode;
      if (ev.t === "status" && ev.text.startsWith("permission mode: ")) return ev.text.slice("permission mode: ".length);
    }
    return undefined;
  }, [events]);
  useEffect(() => setModeErr(null), [props.task.id]);
  // Model: stored now, used from the next turn (the daemon resumes the session with it).
  const [modelErr, setModelErr] = useState<string | null>(null);
  const [modelBusy, setModelBusy] = useState(false);
  const modelNote = modelSuggestionNote(props.task.routing);
  useEffect(() => setModelErr(null), [props.task.id]);
  const changeModel = (model: string) => {
    setModelBusy(true);
    api
      .setTaskModel(props.task.id, model || null)
      .then((t) => {
        setModelErr(null);
        props.onTask?.(t);
      })
      .catch((e) => setModelErr(String(e.message ?? e)))
      .finally(() => setModelBusy(false));
  };
  // Thinking effort: same as the model — stored now, used from the next turn.
  const [effortErr, setEffortErr] = useState<string | null>(null);
  const [sessionErr, setSessionErr] = useState<string | null>(null);
  const [effortBusy, setEffortBusy] = useState(false);
  useEffect(() => setEffortErr(null), [props.task.id]);
  const changeEffort = (effort: string) => {
    setEffortBusy(true);
    api
      .setTaskEffort(props.task.id, effort || null)
      .then((t) => {
        setEffortErr(null);
        props.onTask?.(t);
      })
      .catch((e) => setEffortErr(String(e.message ?? e)))
      .finally(() => setEffortBusy(false));
  };
  const changeMode = (mode: string) => {
    setModeBusy(true);
    api
      .setPermissionMode(props.task.id, mode)
      .then((t) => {
        setModeErr(null);
        props.onTask?.(t); // do not wait for the WebSocket (it may be reconnecting)
      })
      .catch((e) => setModeErr(String(e.message ?? e)))
      .finally(() => setModeBusy(false));
  };
  // the host's load this task caused: one line under the footprint
  const [load, setLoad] = useState<OpsLoad | null>(null);
  const loadLine = load ? (load.available ? taskLoadLine(load.groups) : t(m.loadUnavailable)) : null;

  const quota = (props.ledger?.quota ?? []).filter((q) => q.runner === props.task.runner);
  const [staged, setStaged] = useState<Array<Omit<StagedChange, "before" | "after">>>([]);
  const [stagedErr, setStagedErr] = useState<string | null>(null);
  const [budgetErr, setBudgetErr] = useState<string | null>(null);
  // Usage-limit resume: the plan is on the task; whether the daemon acts on it is the runner's setting.
  const autoResumeOn = props.runners?.find((r) => r.id === props.task.runner)?.autoResume;
  const [resumeBusy, setResumeBusy] = useState(false);
  const [resumeErr, setResumeErr] = useState<string | null>(null);
  const [resumeNote, setResumeNote] = useState("");
  useEffect(() => setResumeNote(""), [props.task.id]);
  useEffect(() => setResumeErr(null), [props.task.id]);
  // a note for the resume is words to the Task as a reply is: what its permission could be for is drawn with the box
  const noteShown = props.task.executionMode !== "cloud" && props.task.resumeAt !== null && resumeBlock(props.task, autoResumeOn).canNote;
  const grant = useReplyGrantHeads(props.task.id, noteShown ? props.task.resumeAt : null);
  /** `null` = nothing changed: the refusal is drawn over the note. */
  const resumeCall = (fn: () => Promise<Task | null>) => {
    setResumeBusy(true);
    fn()
      .then((t) => {
        setResumeErr(null);
        if (t) props.onTask?.(t);
      })
      .catch((e) => setResumeErr(String(e.message ?? e)))
      .finally(() => setResumeBusy(false));
  };
  const [openDiff, setOpenDiff] = useState<string | null>(null);
  const stagingSeq = useRef(0);
  // artifact = something was staged or applied; the reject status note also bumps this counter
  const artifacts = props.detail?.events.filter((e) => e.ev.t === "artifact" || (e.ev.t === "status" && e.ev.text.startsWith("staged change rejected"))).length ?? 0;
  // Self-dev: checks of this repository after a task on the meta workspace
  const [checks, setChecks] = useState<{ run: CheckRun | null; running: boolean; meta: boolean; current: boolean } | null>(null);
  const checksRef = useRef(checks);
  checksRef.current = checks;
  const checksSeq = useRef(0);
  const [checkOpen, setCheckOpen] = useState<string | null>(null);
  const [restartMsg, setRestartMsg] = useState<string | null>(null);
  const ended = props.detail?.events.filter((e) => e.ev.t === "session.end").length ?? 0;
  // Evals: the rule counts, read again when a turn ends (the daemon counts them then); the previous ones stay up while a turn runs.
  // Another task's counts never show under this one: cleared on a task change, and a response for an earlier request is dropped.
  const [evals, setEvals] = useState<TaskEvals | null>(null);
  const answerMark = humanAnswerMark(evals?.human);
  const judgeLow = evals ? judgeMin(evals) : null;
  const evalsSeq = useRef(0);
  // 再評価: asked in the background; this task's evals.updated (→ evalsRev) brings the new row — also after a
  // failed scoring, which the daemon announces the same way. The timer is the way out if that message never comes.
  const [judging, setJudging] = useState(false);
  const [judgeErr, setJudgeErr] = useState<string | null>(null);
  useEffect(() => {
    setEvals(null);
    setJudging(false);
    setJudgeErr(null);
  }, [props.task.id]);
  // Opening a task reads the footprint, the load, the evals, the checks and the staged changes together and puts the answers in
  // state in one go: each answer on its own is a commit, and a commit that changes the panel is a style recalculation of its own.
  // The effects below for the evals, the checks and the staged changes skip the read this one covers and read again on their own triggers.
  const firstRead = useRef(new Set<string>());
  useEffect(() => {
    const id = props.task.id;
    const at = { evals: ++evalsSeq.current, checks: ++checksSeq.current, staged: ++stagingSeq.current };
    firstRead.current = new Set(["evals", "checks", "staged"]);
    setFp(null);
    setLoad(null);
    let live = true;
    void readSide({ fp: () => api.footprint(id), load: () => api.opsLoad(7, id), evals: () => api.taskEvals(id), checks: () => api.checks(id), staged: () => api.staging(id) }).then((r) => {
      if (!live) return;
      const f = freshSide(r, at, { evals: evalsSeq.current, checks: checksSeq.current, staged: stagingSeq.current });
      if (f.fp) setFp(f.fp);
      if (f.load) setLoad(f.load);
      if (f.evals) {
        setEvals(f.evals);
        if (props.evalsRev) setJudging(false);
      }
      if (f.checks) setChecks(f.checks);
      if (f.staged) setStaged(f.staged);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- evalsRev is read once, as the evals effect reads it; a later change is its trigger
  }, [props.task.id]);
  useEffect(() => {
    if (firstRead.current.delete("evals")) return; // the read on opening is in the batch above
    const seq = ++evalsSeq.current;
    api
      .taskEvals(props.task.id)
      .then((e) => {
        if (seq !== evalsSeq.current) return;
        setEvals(e);
        if (props.evalsRev) setJudging(false); // this task's row changed (or its scoring failed): the wait is over
      })
      .catch(() => undefined);
  }, [props.task.id, ended, props.evalsRev]);
  useEffect(() => {
    if (!judging) return;
    const timer = setTimeout(() => setJudging(false), JUDGING_WAIT_MS);
    return () => clearTimeout(timer);
  }, [judging]);
  const rejudge = () => {
    setJudging(true);
    setJudgeErr(null);
    api.judgeEvals(props.task.id).catch((e) => {
      setJudging(false);
      setJudgeErr(String(e.message ?? e));
    });
  };
  useEffect(() => {
    if (props.focus !== "human" || !props.open || !evals) return;
    document.getElementById("brief-human-eval")?.scrollIntoView({ block: "center" });
    props.onFocused?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- onFocused is a fresh closure on every render; the scroll is for this focus request
  }, [props.focus, props.open, evals]);
  // which task is open, for an answer that arrives later: a save that lands after a switch is dropped
  const openTaskId = useRef(props.task.id);
  openTaskId.current = props.task.id;
  useEffect(() => {
    setChecks(null);
    setRestartMsg(null);
  }, [props.task.id]);
  useEffect(() => {
    if (firstRead.current.delete("checks")) return;
    if (!checksReadAgain(checksRef.current)) return;
    const seq = ++checksSeq.current;
    api
      .checks(props.task.id)
      .then((c) => {
        if (seq === checksSeq.current) setChecks(c);
      })
      .catch(() => undefined);
  }, [props.task.id, props.checksRev, ended]);
  // Releases: under sb-rescue new code arrives by promoting a commit (ReleasePanel); sb-rescue checks it and goes back by itself.
  const [release, setRelease] = useState<ReleaseStatus | null>(null);
  const managed = release?.managed === true;
  const isMeta = checks?.meta === true;
  useEffect(() => {
    if (!isMeta) return setRelease(null);
    const load = () => api.release().then(setRelease).catch(() => undefined);
    void load();
    const timer = setInterval(load, 3000); // a read that failed once (sb-rescue restarting) is tried again; a promotion ends in a restart
    return () => clearInterval(timer);
  }, [isMeta, props.task.id]);
  const restart = (force = false) =>
    api
      .restartDaemon(props.task.id, force)
      .then((r) => {
        setRestartMsg(r.restarting ? (r.supervised ? t(m.restartingSupervised) : t(m.restarting)) : t(m.restartNotRun));
        if (r.restarting) props.onRestarting?.();
      })
      .catch((e) => setRestartMsg(String(e.message ?? e)));
  useEffect(() => {
    setStaged([]);
    setStagedErr(null);
    setOpenDiff(null);
  }, [props.task.id]);
  const loadStaged = () => {
    const seq = ++stagingSeq.current;
    return api
      .staging(props.task.id)
      .then((s) => {
        if (seq === stagingSeq.current) setStaged(s);
      })
      .catch(() => undefined);
  };
  useEffect(() => {
    if (firstRead.current.delete("staged")) return;
    void loadStaged();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.task.id, artifacts]);
  const decide = (sid: string, action: "apply" | "reject") =>
    (action === "apply" ? api.stagingApply(props.task.id, sid) : api.stagingReject(props.task.id, sid))
      .then(() => setStagedErr(null))
      .catch((e) => setStagedErr(String(e.message ?? e)))
      .then(loadStaged);
  const cloud = props.task.executionMode === "cloud";
  const sessionId = (cloud ? props.task.cloudSession?.id : props.task.runnerSessionId) || null;
  const busy = isWorkingStatus(props.task.status);
  const contextWindow = 200_000;
  // A Task just created is read before anything was said: until the next read, the page's own events serve, when they hold the log from its start.
  const said = props.detail?.instructionEvents?.length ? props.detail.instructionEvents : props.detail?.events[0]?.seq === 1 ? props.detail.events : undefined;
  const instruction = useMemo(() => firstInstruction(foldTranscript(said ?? []).items), [said]);

  return (
    <aside className={`side ${props.open ? "open" : ""}`}>
      {/* Phones only: the Brief is laid over the chat there. */}
      <button className="ghost brief-close" onClick={props.onClose}>
        {t(m.close)}
      </button>
      <div className="blk">
        <h5>{t(m.overviewHeading)}</h5>
        {/* The instruction the task was started with: read here, beside the end of a long conversation. */}
        {instruction && (
          <div className="blk brief-instruction">
            <h5>{t(m.instructionHeading)}</h5>
            <div className="tx">{instruction.text}</div>
            {instruction.attachments && <AttachmentGallery items={instruction.attachments} />}
          </div>
        )}
        {props.detail?.sourceCloudTask && <p><button className="ghost" onClick={() => props.onOpenTask?.(props.detail!.sourceCloudTask!.id)}>{t(m.sourceCloudTask)}</button>{t(m.continuingLocally)}<span className="hint">{t(m.workingCopy, { cwd: props.task.cwd })}</span></p>}
        {props.detail?.localContinuations.map((lt) => <p key={lt.id}><button className="ghost" onClick={() => props.onOpenTask?.(lt.id)}>{t(m.localTask, { title: lt.title })}</button> <span className="hint">{t(m.workingCopy, { cwd: lt.cwd })}</span></p>)}
        {props.noTerminal && <div className="hint">{t(m.noTerminal)}</div>}
        <div className="kv">
          {props.task.workspaceReason && (
            <>
              <span>Workspace</span>
              <span>
                {props.workspaces?.find((w) => w.id === props.task.workspaceId)?.name ?? props.task.cwd}
                <span className="hint">{t(m.workspaceAuto, { reason: props.task.workspaceReason })}</span>
              </span>
            </>
          )}
          <span>{t(m.runner)}</span>
          <span>
            <RunnerPill runner={props.task.runner} />{" "}
            {props.task.routing ? (
              props.task.routing.overridden ? (
                <span className="hint" title={t(m.ruleTitle, { rule: props.task.routing.ruleId })}>
                  {t(m.overridden, { suggested: props.task.routing.suggested, reason: props.task.routing.reason })}
                </span>
              ) : (
                <span className="hint" title={t(m.ruleTitle, { rule: props.task.routing.ruleId })}>
                  {t(m.asRecommended, { reason: props.task.routing.reason })}
                </span>
              )
            ) : (
              <span className="hint">{t(m.manualChoice)}</span>
            )}
            {/* LLM の提案は作成後に届く助言で、ランナーは決めない。提案と実際を並べるだけで、どちらが良かったかは言わない */}
            {props.task.routing?.llm && (
              <span className="hint llm-suggest" title={t(m.llmTitle)}>
                {" · "}{t(m.llmSuggest, { runner: props.task.routing.llm.runner, reason: props.task.routing.llm.reason, actual: props.task.runner, outcome: outcomeLabel(props.task.outcome) })}
              </span>
            )}
            {modelNote && <><br /><span className="hint">{t(m.modelSuggested, modelNote)}</span></>}
          </span>
          <span>{t(m.model)}</span>
          <span>
            {cloud ? <span>{t(m.cloudModel)}</span> : <ModelSelect runner={runnerInfo} value={props.task.model ?? ""} onChange={changeModel} label={t(m.model)} disabled={modelBusy} />}
            {!cloud && runnerInfo && runnerInfo.models.length > 0 && <div className="hint">{isWorkingStatus(props.task.status) ? t(m.modelNextTurn) : t(m.modelNextReply)}</div>}
            {modelErr && <div className="hint warn">{modelErr}</div>}
          </span>
          <span>{t(m.effort)}</span>
          <span>
            {cloud ? <span>{t(m.cloudModel)}</span> : <EffortSelect runner={runnerInfo} value={props.task.effort ?? ""} onChange={changeEffort} label={t(m.effort)} disabled={effortBusy} />}
            {!cloud && runnerInfo && runnerInfo.efforts.length > 0 && <div className="hint">{isWorkingStatus(props.task.status) ? t(m.modelNextTurn) : t(m.effortNextReply)}</div>}
            {effortErr && <div className="hint warn">{effortErr}</div>}
          </span>
          <span>{t(m.approval)}</span>
          <span>
            {cloud ? <span>{t(m.cloudApproval)}</span> : modes.length > 0 ? (
              <>
                <select value={props.task.permissionMode ?? ""} disabled={modeBusy} onChange={(e) => changeMode(e.target.value)} aria-label={t(m.modeLabel)} title={modes.find((pm) => pm.value === props.task.permissionMode)?.description ?? ""}>
                  {props.task.permissionMode === null && <option value="">{t(m.modeUnset)}</option>}
                  {props.task.permissionMode && !modes.some((pm) => pm.value === props.task.permissionMode) && <option value={props.task.permissionMode}>{props.task.permissionMode}</option>}
                  {modes.map((pm) => (
                    <option key={pm.value} value={pm.value}>
                      {pm.label}
                    </option>
                  ))}
                </select>
                <div className="hint">
                  {props.task.runner === "claude" ? t(m.modeLive) : t(m.modeNextTurn)}
                  {reportedMode ? t(m.modeReported, { mode: reportedMode }) : ""}
                  {t(m.modeRules)}
                </div>
                {modeErr && <div className="hint warn">{modeErr}</div>}
              </>
            ) : (
              <span>{t(m.modeNone)}</span>
            )}
          </span>
          <span>{t(m.session)}</span>
          <span>
            <span className="mono" style={{ wordBreak: "break-all" }}>{sessionId ?? (cloud ? t(m.unconfirmed) : "—")}</span>
            {sessionId && <> <CopyButton text={() => sessionId} onError={setSessionErr} /></>}
            {sessionErr && <div className="hint warn">{sessionErr}</div>}
          </span>
          <span>{t(m.origin)}</span>
          <span>
            {props.task.origin === "terminal" ? (
              <>
                {t(m.originTerminal)}
                <div className="hint">{t(m.originTerminalHint)}</div>
              </>
            ) : (
              <>Switchboard{props.task.scheduleId ? t(m.originSchedule) : ""}</>
            )}
            {props.detail?.history && (
              <div className="hint mono" title={props.detail.history.path} style={{ wordBreak: "break-all" }}>
                {props.task.origin === "terminal" ? t(m.historyImported, { path: props.detail.history.pathDisplay, at: jstDateTime(props.detail.history.importedAt) }) : t(m.historyLog, { path: props.detail.history.pathDisplay })}
              </div>
            )}
          </span>
          {props.task.forkOf && (
            <>
              <span>{t(m.forkOf)}</span>
              <span>
                <button className="ghost" onClick={() => props.onOpenTask?.(props.task.forkOf!)} title={forkParent?.title}>{t(m.openForkParent)}</button>
                {forkParent && <button className="ghost" onClick={() => setCompare({ parentId: forkParent.id, childId: props.task.id })}>{t(m.forkCompare)}</button>}
                <div className="hint">{t(m.forkOfHint)}</div>
              </span>
            </>
          )}
          {forkChildren.length > 0 && (
            <>
              <span>{t(m.forks)}</span>
              <span>
                {forkChildren.map((c, i) => (
                  <div key={c.id}>
                    <button className="ghost" onClick={() => props.onOpenTask?.(c.id)} title={c.title}>
                      {t(m.openForkBefore, { n: i + 1 })}<RunnerPill runner={c.runner} />{t(m.openForkAfter)}
                    </button>
                    <button className="ghost" onClick={() => setCompare({ parentId: props.task.id, childId: c.id })}>{t(m.forkCompare)}</button>
                  </div>
                ))}
              </span>
            </>
          )}
          {(shadowTask || props.task.shadowOf) && (
            <>
              <span>{t(m.shadow)}</span>
              <span>
                {shadowTask ? (
                  <>
                    <button className="ghost" onClick={() => props.onOpenTask?.(shadowTask.id)} title={shadowTask.title}>
                      <RunnerPill runner={shadowTask.runner} />{t(m.openShadow)}
                    </button>
                    <div className="hint">
                      {shadowTask.shadowStopped
                        ? t(m.shadowStopped, { runner: shadowTask.runner })
                        : shadowTask.status === "waiting"
                          ? t(m.shadowWaiting, { runner: shadowTask.runner })
                          : t(m.shadowRunning, { runner: shadowTask.runner })}
                      {t(m.shadowSeparate)}
                    </div>
                  </>
                ) : (
                  <>
                    {primaryTask ? (
                      <button className="ghost" onClick={() => props.onOpenTask?.(primaryTask.id)} title={primaryTask.title}>
                        {t(m.openPrimaryBefore)}<RunnerPill runner={primaryTask.runner} />{t(m.openPrimaryAfter)}
                      </button>
                    ) : (
                      <span className="mono">{props.task.shadowOf}</span>
                    )}
                    <div className="hint">
                      {props.task.shadowStopped
                        ? t(m.copyStopped)
                        : t(m.copyRunning)}
                    </div>
                  </>
                )}
              </span>
            </>
          )}
        </div>
      </div>

      <div className="blk">
        <h5>{t(m.scopeHeading)}</h5>
        <div className="tree">
          {props.task.scope.map((d) => (
            <div key={d} className={d === props.task.cwd ? "on" : ""} title={d}>
              {shorten(d)}
            </div>
          ))}
        </div>
        <div className="kv" style={{ marginTop: 8 }}>
          <span>{t(m.contextSize)}</span>
          <span className="num">{fp ? t(m.footprint, { files: fp.files.toLocaleString(), k: Math.round(fp.estTokens / 1000), more: fp.truncated ? "+" : "" }) : t(m.measuring)}</span>
        </div>
        <div className={`meter ${fp && fp.estTokens > contextWindow * 0.6 ? "warn" : ""}`}>
          <i style={{ width: `${fp ? Math.min(100, (fp.estTokens / contextWindow) * 100) : 0}%` }} />
        </div>
        <div className="hint">{t(m.footprintHint)}</div>
        {loadLine && (
          <div className="kv" data-brief-load>
            <span>{t(m.load)}</span>
            <span className="num">{loadLine}</span>
          </div>
        )}
      </div>

      <div className="blk evals">
        <h5>{t(m.evalsHeading)}</h5>
        {evals && modelsLabel(evals) && (
          <div className="kv">
            <span>{t(m.model)}</span>
            <span title={evals.models.length >= 2 ? evals.models.join(" → ") : undefined}>{modelsLabel(evals)}</span>
          </div>
        )}
        {cloud ? (
          <div className="hint">{t(m.cloudEvals)}</div>
        ) : evals === null ? (
          <div className="hint">{t(m.loading)}</div>
        ) : !evals.rules ? (
          <div className="hint">{t(m.evalsAfterTurn)}</div>
        ) : (
          <>
            <div className="kv">
              {metricRows(evals).map((r) => (
                <Fragment key={r.label}>
                  <span>{r.label}</span>
                  <span className={`num${r.warn ? " warn" : ""}`}>{r.value}</span>
                </Fragment>
              ))}
            </div>
            <div className="kv" style={{ marginTop: 8 }}>
              <span>{t(m.rubric)}</span>
              <span className="num">
                {judging ? t(m.judging) : evals.judge ? (
                  <>
                    {t(m.judgeAverage, { avg: judgeAverage(evals) ?? "-" })}{" "}
                    <span className={judgeLow !== null && judgeLow <= 2 ? "judge-min warn" : "judge-min"}>{judgeLow ?? "-"}</span>{" "}
                    {t(m.judgeAverageTail, { by: evals.judge.by, rubric: evals.judge.rubric })}
                  </>
                ) : t(m.notJudged)}{" "}
                <button className="ghost" disabled={busy || judging} onClick={rejudge} title={t(m.rejudgeTitle)}>
                  {t(m.rejudge)}
                </button>
              </span>
              {judgeRows(evals).map((r) => (
                <Fragment key={r.id}>
                  <span>{r.title}</span>
                  {/* two children per criterion keep the grid's label / value parity: the reason sits inside the value cell */}
                  <span className={`num${r.warn ? " warn" : ""}`}>
                    {r.score} / 5
                    <span className="hint" style={{ display: "block", whiteSpace: "normal" }}>
                      {r.reason}
                    </span>
                  </span>
                </Fragment>
              ))}
            </div>
            {evals.judge?.summary && <div className="hint">{evals.judge.summary}</div>}
            {judgeErr && <div className="hint warn">{judgeErr}</div>}
          </>
        )}
        {evals && (
          <>
            <div className="kv" id="brief-human-eval" style={{ marginTop: 8 }}>
              <span>{t(m.humanEval)}</span>
              <span className="num">
                {humanLabel(evals) ?? t(m.none)}
                {answerMark && <span style={{ display: "inline-block", marginLeft: 8 }}>{answerMark}</span>}
              </span>
            </div>
            <HumanEvalForm
              key={humanEvalKey(props.task.id, evals.human)}
              taskId={props.task.id}
              human={evals.human}
              onSaved={(e) => {
                if (openTaskId.current === props.task.id) setEvals(e);
              }}
            />
            {props.onImprove && (
              <div className="row" style={{ marginTop: 6 }}>
                <button className="ghost" onClick={() => props.onImprove?.(props.task.id)} title={t(m.improveTitle)}>
                  {t(m.improve)}
                </button>
              </div>
            )}
          </>
        )}
      </div>

      <div className="blk">
        <h5>{t(m.costHeading)}</h5>
        {cloud ? <div className="hint">{t(m.cloudCost)}</div> : <div className="kv">
          <span>{t(m.taskCost)}</span>
          <span className="num">{fmtUsd(props.detail?.cost.costUsd ?? 0)}</span>
          <span>{t(m.tokens)}</span>
          <span className="num">{((props.detail?.cost.tokens ?? 0) / 1000).toFixed(1)}k</span>
          <span>{t(m.budget)}</span>
          <span className="num">
            {props.task.budgetUsd === null ? (
              <span className="hint">{t(m.none)}</span>
            ) : (
              <>
                {fmtUsd(props.detail?.cost.costUsd ?? 0)} / {fmtUsd(props.task.budgetUsd)}
                {(props.detail?.cost.costUsd ?? 0) > props.task.budgetUsd && <span className="warn">{t(m.overBudget)}</span>}{" "}
                <button className="ghost" onClick={() => api.setBudget(props.task.id, props.task.budgetUsd! * 2).catch((e) => setBudgetErr(String(e.message ?? e)))} title={t(m.doubleBudget)}>
                  ×2
                </button>
                {(props.detail?.cost.costUsd ?? 0) > props.task.budgetUsd && busy && (
                  <button className="ghost" onClick={props.onAbort} title={t(m.abortTitle)}>
                    {t(m.abort)}
                  </button>
                )}
                {budgetErr && <span className="warn"> {budgetErr}</span>}
              </>
            )}
          </span>
          {quota.map((q) => (
            <QuotaKv key={`${q.account}-${q.window}`} window={[accountMark(quota, q), windowLabel(q.window)].filter(Boolean).join(" · ")} utilization={q.utilization} />
          ))}
          {/* not shown while it cannot be read: unknown is not 0 */}
          {props.ledger?.github && (
            <>
              <span>{t(m.githubBudget)}</span>
              <span className={`num ${githubBudgetLow(props.ledger.github) ? "warn" : ""}`}>{githubBudgetLabel(props.ledger.github)}</span>
            </>
          )}
        </div>}
      </div>

      {!cloud && props.task.resumeAt !== null && (() => {
        const rb = resumeBlock(props.task, autoResumeOn);
        return (
        <div className="blk">
          <h5>{rb.heading}</h5>
          <div className="hint">
            {rb.stopped}
            {rb.parts.map((p, i) => (typeof p === "string" ? <Fragment key={i}>{p}</Fragment> : <b key={i}>{p.b}</b>))}
          </div>
          {rb.canNote && (
            <>
              <label htmlFor="resume-note" style={{ display: "block", marginTop: 8 }}>{t(m.resumeNoteLabel)}</label>
              <ReplyGrantHeads state={grant} />
              <textarea id="resume-note" rows={3} value={resumeNote} disabled={resumeBusy} placeholder={t(m.resumeNotePlaceholder)} onChange={(e) => setResumeNote(e.target.value)} />
              <div className="hint">{t(m.resumeNoteHint)}</div>
            </>
          )}
          <div className="actions" style={{ marginTop: 6 }}>
            <button className="pri" disabled={resumeBusy || busy || !rb.canResumeNow} onClick={() => resumeCall(async () => {
              try {
                const next = await api.resumeNow(props.task.id, resumeNote, grant.seen());
                grant.sent();
                setResumeNote("");
                return next;
              } catch (e) {
                if (grant.refused(e)) return null;
                throw e;
              }
            })} title={rb.nowTitle}>
              {t(m.resumeNow)}
            </button>
            <button disabled={resumeBusy} onClick={() => resumeCall(() => api.cancelResume(props.task.id))} title={t(m.cancelResumeTitle)}>
              {t(m.cancelResume)}
            </button>
          </div>
          {resumeErr && <div className="hint warn">{resumeErr}</div>}
        </div>
        );
      })()}

      <div className="blk">
        <h5>{t(m.actionsHeading)}</h5>
        <div className="actions">
          <button disabled={cloud || !busy} onClick={props.onAbort}>
            {t(m.abort)}
          </button>
        </div>
        <div className="hint" style={{ marginTop: 6 }}>
          {cloud ? t(m.cloudActions) : t(m.diffTabHint)}
        </div>
      </div>

      {!cloud && checks?.meta && (
        <div className="blk">
          <h5>{t(m.selfDevHeading)}</h5>
          {!checks.run && !checks.running && <div className="hint">{t(m.checksAuto)}</div>}
          {checks.running && <div className="hint">{t(m.checksRunning)}</div>}
          {checks.run && !checks.current && !checks.running && <div className="hint warn">{t(m.checksStale)}</div>}
          {checks.run && (
            <div className="kv">
              {checks.run.results.map((r) => (
                <span key={r.kind} className="fm-row" style={{ gridColumn: "1 / -1", display: "flex", gap: 8 }}>
                  <button className="row link" onClick={() => setCheckOpen(checkOpen === r.kind ? null : r.kind)} style={{ flex: 1 }}>
                    <span className="t">{r.kind}</span>
                    <span className={`m ${r.ok ? "ok" : "fail"}`}>
                      {r.ok ? "✓" : "✕"} {r.summary} · {(r.durationMs / 1000).toFixed(1)}s
                    </span>
                  </button>
                </span>
              ))}
              {checkOpen && <pre className="diff" style={{ gridColumn: "1 / -1" }}>{checks.run.results.find((r) => r.kind === checkOpen)?.output || "(no output)"}</pre>}
            </div>
          )}
          <div className="actions" style={{ marginTop: 6 }}>
            <button disabled={checks.running || busy} onClick={() => api.runChecks(props.task.id).then(setChecks).catch(() => undefined)}>
              {t(m.runChecks)}
            </button>
            {managed ? null : (
              <>
                <button className="pri" disabled={busy || checks.running || !checks.run?.ok || !checks.current} onClick={() => void restart(false)} title={t(m.restartTitle)}>
                  {t(m.restart)}
                </button>
                {checks.run && !checks.run.ok && (
                  <button className="ghost" disabled={busy} onClick={() => void restart(true)} title={t(m.forceRestartTitle)}>
                    {t(m.forceRestart)}
                  </button>
                )}
              </>
            )}
          </div>
          {managed && <ReleasePanel disabled={busy} />}
          {release && !release.managed && release.error && <div className="hint warn">{release.error}</div>}
          {restartMsg && <div className="hint">{restartMsg}</div>}
          <div className="hint">{t(m.selfDevHint)}</div>
        </div>
      )}

      {staged.length > 0 && (
        <div className="blk">
          <h5>{t(m.stagingHeading)}</h5>
          {stagedErr && <div className="hint warn">{stagedErr}</div>}
          {staged.map((c) => (
            <div key={c.id} className="staged">
              <button className="row link" onClick={() => setOpenDiff(openDiff === c.id ? null : c.id)} title={c.path}>
                <span className="t mono">{c.rel}</span>
                <span className="tag">{c.kind}</span>
                <span className={`m ${c.status}`}>{c.status === "pending" ? t(m.stagedPending) : c.status === "applied" ? t(m.stagedApplied) : t(m.reject)}</span>
              </button>
              {openDiff === c.id && <pre className="diff">{c.diff || t(m.noDiff)}</pre>}
              {c.status === "pending" && (
                <div className="actions">
                  <button className="pri" onClick={() => void decide(c.id, "apply")}>
                    {t(m.apply)}
                  </button>
                  <button onClick={() => void decide(c.id, "reject")}>{t(m.reject)}</button>
                </div>
              )}
            </div>
          ))}
          <div className="hint">{t(m.stagingHint)}</div>
        </div>
      )}

      {!cloud && props.task.runner === "claude" && props.detail && (
        <div className="blk">
          <h5>Workspace MCP</h5>
          <div className="kv">
            <span>{t(m.mcpServers)}</span>
            <span title={t(m.mcpServersTitle)}>{props.detail.mcpServers?.length ? props.detail.mcpServers.join(t(m.mcpSeparator)) : t(m.mcpNone)}</span>
          </div>
        </div>
      )}
      {compare && compareParent && <ForkCompare parent={compareParent} forks={forksOf(compareParent.id)} childId={compare.childId} onOpenTask={(id) => props.onOpenTask?.(id)} onTask={(x) => props.onTask?.(x)} onClose={() => setCompare(null)} />}
    </aside>
  );
}

/** `window`: the window in words, after the account's mark when the runner has two accounts. */
function QuotaKv(props: { window: string; utilization: number }) {
  return (
    <>
      <span>{t(m.quotaWindow, { window: props.window })}</span>
      <span className="num">{pct(props.utilization)}</span>
    </>
  );
}

function shorten(p: string) {
  const home = "/Users/";
  if (p.startsWith(home)) {
    const rest = p.slice(home.length).split("/").slice(1).join("/");
    return `~/${rest}`;
  }
  return p;
}
