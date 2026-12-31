import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t } from "./i18n.ts";
import { app } from "./i18n/app.ts";
import { home } from "./i18n/home.ts";
import { taskLane } from "@switchboard/protocol";
import { grantHeadsChanged } from "./api/tasks.ts";
import type { DeviceAuthView, EventEnvelope, LedgerSummary, NudgeList, PendingApproval, ServerMessage, Task, TaskListItem, TaskStopMark, TaskSummary, TeleportProgress, TerminalStatus, Workspace } from "@switchboard/protocol";
import { APPROVALS_SOCKET_WAIT_MS, applyApprovalEvent, mergeFetched, readApprovalsAtLaunch, readAtTurnEnd } from "./approvals.ts";
import { mayHoldWait, sendStartsWithoutWait } from "./deviceAuth.ts";
import { mergeEvents, taskReader } from "./catchup.ts";
import { liveCountByWorkspace, openTask as openTaskShown, upsertSummary } from "./taskList.ts";
import { noticesFor, showNotice } from "./notify.ts";
import { useAsksRead } from "./asksRead.ts";
import { countArrived, readCount, type UnreadCount } from "./conductor.ts";
import { needsTotal } from "./asks.ts";
import { approvalsInScope, asksInScope, loadScope, resolveScope, saveScope, scopeFromSearch, scopeOptions, searchWithScope, tasksInScope, PickScope, type Scope } from "./scope.ts";
import { ScopeBand } from "./components/ScopeBand.tsx";
import { backlogTabShown, shownWorkspaces } from "./workspaceList.ts";
import { Approvals } from "./components/Approvals.tsx";
import { api } from "./api/index.ts";
import { connectEvents } from "./api/events.ts";
import { getToken, setToken } from "./api/request.ts";
import { type Health } from "./api/daemon.ts";
import { type TaskDetail } from "./api/tasks.ts";
import { type WorkspaceClone } from "./api/workspaces.ts";
import { attentionGroups, marksFromList, stopsToRead, type StopsSeen } from "./attention.ts";
import { journeyCancel, journeyEnd, journeyStart } from "./perf.ts";
import { loginRoute, runnerLoginLabel, sessionLabel, sessionRefreshDelay, STUCK_MESSAGE, STUCK_LOGIN, STUCK_RESCUE, withoutFromAuth } from "./login.ts";
import { drainBanner, newVersionLink, rebuildLink, releaseRereadMs, rescueLink, type ReleaseStatus } from "./release.ts";
import { archiveBanner } from "./archive.ts";
import { uplinkSkippedBanner } from "./machine.ts";
import { InvestigateButton } from "./components/InvestigateButton.tsx";
import { ErrorRemedy } from "./components/ErrorRemedy.tsx";
import { watchHealth } from "./healthWatch.ts";
import { Backlog } from "./components/Backlog.tsx";
import { IssuePage } from "./components/IssuePage.tsx";
import { ChangePage } from "./components/ChangePage.tsx";
import { Brief } from "./components/Brief.tsx";
import { Home } from "./components/Home.tsx";
import { workspaceRowId } from "./components/WorkspaceCard.tsx";
import { Ledger } from "./components/Ledger.tsx";
import { Insights } from "./components/Insights.tsx";
import { Resources } from "./components/Resources.tsx";
import { Schedules } from "./components/Schedules.tsx";
import { FeedbackDialog, OPEN_FEEDBACK_EVENT, type FeedbackPrefill } from "./components/Feedback.tsx";
import { Rail } from "./components/Rail.tsx";
import { RunnerLogin } from "./components/RunnerLogin.tsx";
import { Settings } from "./components/Settings.tsx";
import { TaskView } from "./components/TaskView.tsx";
import { Terminal } from "./components/Terminal.tsx";
import { RecentCheck } from "./components/RecentCheck.tsx";
import { usePageDropGuard } from "./components/Attachments.tsx";
import { screenLabel, type View } from "./screen.ts";
import { pathToWrite, viewFromPath } from "./route.ts";
import { insightsOpen, readLastPage } from "./insightsPages.ts";
import { OpenIssue } from "./issueLink.ts";
import { rememberRunnerLabels } from "./runners.ts";
import type { FeedbackTarget } from "./feedbackTarget.ts";
import { WorkMachinePair } from "./components/WorkMachinePair.tsx";
import { pairRouteOf } from "./workMachines.ts";

/** The screen the URL names (/approvals is the phone app's start), else Home. */
const screenAt = (): View => viewFromPath(location.pathname) ?? { name: "home" };

/** How often an open page reads /api/health again. */
const HEALTH_REFRESH_MS = 5 * 60_000;
const HEALTH_RETRY_MS = 3_000;

export function App() {
  usePageDropGuard(); // a file dropped outside a dropzone must not navigate the tab away
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  // a phone shows the status bar in one line; a tap opens it to read all of it (styles.css, .statusbar.open)
  const [statusOpen, setStatusOpen] = useState(false);
  // 改善要望にする: the draft the dialog opens with, from a task's evaluations
  const [feedbackPrefill, setFeedbackPrefill] = useState<FeedbackPrefill | undefined>();
  const [health, setHealth] = useState<Health | null>(null);
  // a pill anywhere shows a custom runner by its label: read from the last health before the children render
  rememberRunnerLabels(health?.runners);
  const [workspaces, setWorkspacesState] = useState<Workspace[]>([]);
  // the scope is resolved only after the first answer, so an empty list read from the daemon (the last one removed) also resolves
  const [workspacesRead, setWorkspacesRead] = useState(false);
  const setWorkspaces: typeof setWorkspacesState = useCallback((next) => {
    setWorkspacesState(next);
    setWorkspacesRead(true);
  }, []);
  const [clones, setClones] = useState<WorkspaceClone[]>([]);
  // an older answer must not overwrite a newer one (a clone that finished while the earlier read was still on the wire)
  const clonesSeq = useRef(0);
  const refreshClones = useCallback(() => {
    const n = ++clonesSeq.current;
    return api.workspaceClones().then((c) => {
      if (n === clonesSeq.current) setClones(c);
    }).catch(() => undefined);
  }, []);
  const [tasks, setTasks] = useState<TaskSummary[]>([]);
  const [listed, setListed] = useState(false); // the first task list came back
  const [ledger, setLedger] = useState<LedgerSummary | null>(null);
  const [details, setDetails] = useState<Record<string, TaskDetail>>({});
  // approval waits by Task: from the WebSocket and the Task's first load, never stored
  const [deviceAuths, setDeviceAuths] = useState<Record<string, DeviceAuthView | null>>({});
  // "continue locally" by Cloud Task: from the WebSocket; the open Task's first load brings the current one
  const [teleports, setTeleports] = useState<Record<string, TeleportProgress | null>>({});
  // Claude Code in each Task's terminal tab: task.terminals after hello replaces them all, task.terminal changes one
  const [terminals, setTerminals] = useState<Record<string, TerminalStatus>>({});
  // the unread of the conductor's conversation: conductor.read after hello replaces it, what arrives adds to it
  const [unread, setUnread] = useState<UnreadCount | null>(null);
  const conductorId = useRef<string | null>(null);
  // what moved that the person is told of: the list is read on nudges.updated (the first comes right after the connection),
  // and again when the conversation takes in an end or is read, which can change the unread with no such message
  const [nudges, setNudges] = useState<NudgeList | null>(null);
  const [nudgeUnread, setNudgeUnread] = useState(0);
  const [nudgeRev, setNudgeRev] = useState(0);
  const nudgesHeard = useRef(false);
  const nudgesSeq = useRef(0);
  const takeNudges = useCallback((list: NudgeList) => {
    nudgesSeq.current++;
    setNudges(list);
    setNudgeUnread(list.unread);
  }, []);
  const [view, setView] = useState<View>(screenAt);
  // the Workspace every screen shows: the URL's `ws` first (a link to another tab), else the saved one; null = all
  const [scope, setScope] = useState<Scope>(() => scopeFromSearch(location.search) ?? loadScope(localStorage));
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const approvalsRef = useRef(approvals);
  approvalsRef.current = approvals;
  const [railListOpen, setRailListOpen] = useState(false);
  const [briefOpen, setBriefOpen] = useState(false);
  const [connected, setConnected] = useState(false);
  const connectedRef = useRef(false);
  const [knowledgeRev, setKnowledgeRev] = useState(0);
  // bumped on each stop record: Home reads the schedules stuck on a stop again (a record does not move a Task's row)
  const [stopRev, setStopRev] = useState(0);
  const [stopMarks, setStopMarks] = useState<Record<string, TaskStopMark> | null>(null);
  const [tokenDraft, setTokenDraft] = useState("");
  const [checksRev, setChecksRev] = useState(0);
  // Evals: per task, how many times its judge row changed; the open task's Brief reads its evals again on its own count only
  const [evalsRev, setEvalsRev] = useState<Record<string, number>>({});
  // and how many of them in all, for the Evals screen's re-read
  const [evalsAnyRev, setEvalsAnyRev] = useState(0);
  const [restarting, setRestarting] = useState(false);
  const [authRev, setAuthRev] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [rescueHref, setRescueHref] = useState<string | null | undefined>(undefined);
  const [release, setRelease] = useState<ReleaseStatus | null>(null);
  // OS notices for approval waits: the list as of the last render names the task; `notified` keeps a reconnect quiet
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const notified = useRef(new Set<string>());

  // the list is read again: the scope may name a workspace registered since App last read it
  const openFeedback = (prefill?: FeedbackPrefill) => {
    setFeedbackPrefill(prefill);
    setFeedbackOpen(true);
    api.workspaces().then(setWorkspaces).catch(() => undefined);
  };
  // 要望にする on a throwaway app: the artifact's row asks for the dialog with its draft and source
  useEffect(() => {
    const onOpen = (e: Event) => openFeedback((e as CustomEvent<FeedbackPrefill>).detail);
    addEventListener(OPEN_FEEDBACK_EVENT, onOpen);
    return () => removeEventListener(OPEN_FEEDBACK_EVENT, onOpen);
  }, []);
  // the header's Insights: the page looked at last while it is still pinned (in any Workspace), else the list (a failed read is the list)
  const openInsights = async () => {
    const ids = await api.pinnedReports().then((rows) => rows.map((r) => r.id), () => []);
    setView({ name: "evals", page: insightsOpen(readLastPage((k) => localStorage.getItem(k)), ids) ?? undefined });
  };
  // 改善要望にする: the daemon drafts the request from the task's evaluations; the dialog opens with it
  const improveFromEvals = (taskId: string) => {
    api
      .evalsDraft(taskId)
      .then((d) => openFeedback({ text: d.text, source: { kind: "eval", taskId } }))
      .catch((e) => setError(String(e.message ?? e)));
  };
  useEffect(() => {
    if (nudgeRev === 0) return;
    const seq = ++nudgesSeq.current;
    api.nudges().then(
      (list) => seq === nudgesSeq.current && takeNudges(list),
      // the screen goes on without the rows; the next signal reads again
      () => seq === nudgesSeq.current && setNudges((held) => held ?? { nudges: [], unread: 0 }),
    );
  }, [nudgeRev, takeNudges]);
  const markNudges = useCallback(
    (mark: typeof api.readNudges, ids: string[]) => void mark(ids).then(takeNudges, (e) => setError(String(e.message ?? e))),
    [takeNudges],
  );
  const readNudges = useCallback((ids: string[]) => markNudges(api.readNudges, ids), [markNudges]);
  const closeNudges = useCallback((ids: string[]) => markNudges(api.closeNudges, ids), [markNudges]);
  const refreshLedger = useCallback(() => api.ledger().then(setLedger).catch(() => undefined), []);
  const refreshApprovals = useCallback(() => {
    const since = Date.now();
    api
      .approvals()
      .then((fetched) => setApprovals((prev) => mergeFetched(fetched, prev, since)))
      .catch(() => undefined);
  }, []);
  // Task details read whole on open and caught up through ?after= on each connect (taskReader in catchup.ts)
  const detailsRef = useRef(details);
  detailsRef.current = details;
  // Tasks whose read answered 404: a Task URL with no Task shows so, instead of 読み込み中… for good
  const [missing, setMissing] = useState<ReadonlySet<string>>(new Set());
  const reader = useMemo(
    () =>
      taskReader({
        read: api.task,
        held: () => detailsRef.current,
        update: setDetails,
        failed: (e, id) => {
          if ((e as Error & { status?: number }).status === 404) setMissing((m) => new Set(m).add(id));
          else setError(String(e.message ?? e));
        },
      }),
    [],
  );
  const loadTask = reader.load;
  // After a turn (usage / session.end / a stop record): the rest of the detail only (?limit=0). The events came
  // over the WebSocket already; reading them again would read the whole conversation each turn.
  // A Task whose detail is not held is not read: the answer would be dropped below, and a whole read on its way is followed past its snapshot (`missed`).
  const refreshTaskMeta = useCallback((id: string) => {
    if (!detailsRef.current[id]) return;
    api.taskMeta(id).then((d) => setDetails((prev) => (prev[id] ? { ...prev, [id]: { ...d, events: prev[id]!.events } } : prev))).catch(() => undefined);
  }, []);
  // 「以前の会話を読む」: the page before the first event held, merged by seq; resolves with the page
  const loadOlder = useCallback(async (id: string) => {
    const first = detailsRef.current[id]?.events[0]?.seq;
    if (!first || first <= 1) return [];
    const older = await api.taskEvents(id, first);
    setDetails((prev) => (prev[id] ? { ...prev, [id]: { ...prev[id]!, events: mergeEvents(prev[id]!.events, older) } } : prev));
    return older;
  }, []);
  // The last stop of each Task (below). The list a read of `GET /api/tasks` brings carries them (`TaskListItem.stop`): they
  // are taken from it, and what that list covered is kept, so the effect below does not read them a second time. `rev` is
  // the `stopRev` when the list was asked for: a record that came while it was on its way is read for.
  const stopSeen = useRef<StopsSeen | null>(null);
  const stopsSeq = useRef(0);
  const stopRevNow = useRef(0);
  const takeStopsFromList = useCallback((list: TaskListItem[], rev: number) => {
    stopsSeq.current++;
    setStopMarks(marksFromList(list));
    stopSeen.current = stopsToRead(null, list.filter((x) => x.archivedAt === null), rev).seen;
  }, []);
  // and, after a drop, the list again (task.updated sent while away; the first connect follows the launch's own read)
  const dropped = useRef(false);
  // the archived ones too once the rail has shown them: archived or brought back while away, from another tab
  const archivedShown = useRef(false);
  const catchUp = useCallback(() => {
    if (dropped.current) {
      const rev = stopRevNow.current;
      Promise.all([api.tasks(), archivedShown.current ? api.tasks({ archived: true }) : []])
        .then(([list, archived]) => {
          setTasks([...list, ...archived]);
          takeStopsFromList(list, rev);
        })
        .catch(() => undefined);
      // workspaces.updated sent while away
      api.workspaces().then(setWorkspaces).catch(() => undefined);
      refreshClones();
    }
    dropped.current = false;
    reader.connected();
  }, [reader]);
  const loadDeviceAuth = useCallback(
    (id: string) =>
      api
        .deviceAuth(id)
        // a message that came over the WebSocket while this was asked is newer: it stays
        .then((a) => setDeviceAuths((prev) => (id in prev ? prev : { ...prev, [id]: a })))
        .catch(() => undefined),
    [],
  );

  const readHealth = useCallback(() => void api.health().then(setHealth).catch(() => undefined), []);
  // a Task that queues may be the first sign of a promotion holding new turns back, and while that band shows, any Task's
  // change may be its end: the health is read again then, at most once in 10 seconds
  const drainRead = useRef(0);
  const drainShown = useRef(false);
  drainShown.current = !!health?.promotionDrain;
  const readDrain = useCallback((queued: boolean) => {
    if ((!queued && !drainShown.current) || Date.now() - drainRead.current < 10_000) return;
    drainRead.current = Date.now();
    readHealth();
  }, [readHealth]);
  useEffect(() => {
    api.health().then(setHealth).catch((e) => setError(t(home.coreUnreachable, { error: e.message })));
  }, [authRev]);
  // No answer yet (the daemon restarting under the page): nothing else is sent until it says who we are, so it is asked
  // again here; health through the edge is the one read the failure limit does not count
  useEffect(() => {
    if (health) return;
    const t = setInterval(() => void api.health().then((h) => { setHealth(h); setError(null); }).catch(() => undefined), HEALTH_RETRY_MS);
    return () => clearInterval(t);
  }, [health]);
  // the banners (a failed archive, a runner's login) follow the daemon while the page stays open; a failed read keeps the last
  useEffect(() => watchHealth(document, readHealth, HEALTH_REFRESH_MS), [readHealth]);

  // The cloud login's end: read again when it is reached: it shows the renewed cookie's later time, or the refusal, which sends the page to the passkey login below
  const sessionEnd = health?.session ? Math.min(health.session.idleUntil, health.session.expiresAt) : undefined;
  useEffect(() => {
    if (sessionEnd === undefined) return;
    const t = setTimeout(readHealth, sessionRefreshDelay(sessionEnd, Date.now()));
    return () => clearTimeout(t);
  }, [sessionEnd, readHealth]);

  // The daemon answers health with the runner list only to an authorized caller (a token, or the cloud login cookie).
  const login = health?.authRequired ? loginRoute({ authorized: health.runners !== undefined, hasToken: !!getToken(), mode: health.login, path: location.pathname + location.search }) : { kind: "none" as const };
  const needsToken = login.kind === "token";
  // The rescue page's link and the new-version mark come from one read, asked once the daemon lets us in and
  // again each time the connection changes (a promotion ends in a restart), but for the first connection, which follows the login's read. A failed ask keeps the last one: the link is for when the
  // daemon is in trouble, so "daemon offline" must not take it away.
  const authorized = health?.runners !== undefined;
  const firstUp = useRef(true);
  useEffect(() => {
    if (!authorized) return;
    if (connected && firstUp.current) {
      firstUp.current = false;
      return;
    }
    // Read again while the daemon is still comparing the host's tools: a new daemon's first answer has no rows yet. Nothing is
    // cancelled when the connection changes: the login's read is still on its way when the first connection comes, and its
    // answer and its re-reads must stand. The re-reads end by themselves once the daemon has compared.
    const read = (): Promise<void> =>
      api.release().then((r) => {
        setRelease(r);
        setRescueHref(rescueLink(r));
        const again = releaseRereadMs(r);
        if (again !== null) setTimeout(() => void read(), again);
      }).catch(() => undefined);
    void read();
  }, [authorized, connected]);
  // Nothing but health before the daemon says we are in: each refused read counts toward the failure limit
  useEffect(() => {
    if (!authorized) return;
    api.workspaces().then(setWorkspaces).catch(() => undefined);
    const rev = stopRevNow.current;
    // the rail's kept condition may have asked for the archived ones on mount (its effect runs before this one)
    Promise.all([api.tasks(), archivedShown.current ? api.tasks({ archived: true }).catch(() => []) : []])
      .then(([list, archived]) => {
        const t = [...list, ...archived];
        setTasks(t);
        takeStopsFromList(t, rev);
        setListed(true);
      })
      .catch(() => undefined);
    // the first connection reads them (below), after the socket is subscribed: one read, not two, at launch
    const cancel = readApprovalsAtLaunch(() => connectedRef.current, refreshApprovals, APPROVALS_SOCKET_WAIT_MS);
    void refreshLedger();
    return cancel;
  }, [authorized, refreshLedger, refreshApprovals, authRev, takeStopsFromList]);
  // read where it is shown (not at launch: one request more there, perf budget)
  useEffect(() => {
    if (authorized && view.name === "settings") void refreshClones();
  }, [authorized, view.name, refreshClones]);
  // Settings scrolls to one section once it has loaded (the section is not drawn before that): the release one from the
  // header, the Workspace one from Home (it is no longer the first card). n tells a second press from the first.
  const [settingsFocus, setSettingsFocus] = useState<{ id: string; n: number } | null>(null);
  useEffect(() => {
    if (view.name !== "settings") setSettingsFocus(null); // the next visit by the tab does not scroll
  }, [view.name]);
  const openSettingsAt = (id: string) => {
    setView({ name: "settings" });
    setSettingsFocus((f) => ({ id, n: (f?.n ?? 0) + 1 }));
  };
  const openRelease = () => openSettingsAt("release");
  const newVersion = newVersionLink(release);
  const rebuildMark = rebuildLink(release);
  const drain = drainBanner(health?.promotionDrain, Date.now());
  // in: the passkey page's mark has done its job; a later refusal must go back to the passkey page, not read as stuck
  useEffect(() => {
    const clean = authorized && withoutFromAuth(location.pathname + location.search);
    if (clean) history.replaceState(history.state, "", clean + location.hash);
  }, [authorized]);
  // `launch` ends once the list is in and health is (the composer's runner and 開始 wait for it)
  useEffect(() => {
    if (health && listed) journeyEnd("launch");
  }, [health, listed]);
  const passkeyUrl = login.kind === "passkey" ? login.url : null;
  useEffect(() => {
    if (passkeyUrl) location.assign(passkeyUrl);
  }, [passkeyUrl]);

  const openIssue = useCallback((workspaceId: string, number: number) => setView({ name: "issue", workspaceId, number }), []);
  const openChange = useCallback((workspaceId: string, number: number) => setView({ name: "change", workspaceId, number }), []);
  const openTask = useCallback((id: string) => setView({ name: "task", id }), []);
  // 評価をお願い: the Task with its Brief open at 自分の評価. The mark is read by the view effect below, which
  // otherwise closes the Brief on every view change.
  const [briefFocus, setBriefFocus] = useState<"human" | null>(null);
  const rateMark = useRef(false);
  const rateTask = useCallback((id: string) => {
    rateMark.current = true;
    setView({ name: "task", id });
  }, []);
  // The Local Task "ローカルで続ける" just switched to: its head says so until another screen opens. Memory only.
  const [switchedTo, setSwitchedTo] = useState<string | null>(null);
  useEffect(() => {
    if (switchedTo !== null && !(view.name === "task" && view.id === switchedTo)) setSwitchedTo(null);
  }, [view, switchedTo]);

  useEffect(() => {
    if (!authorized) return;
    const onMessage = (m: ServerMessage) => {
      for (const notice of noticesFor(m, tasksRef.current, notified.current))
        showNotice(notice, typeof Notification === "undefined" ? undefined : Notification, (id) => {
          window.focus();
          openTask(id);
        });
      // a task's ask can come before the render that lists it: the next notice names it all the same
      if (m.type === "task.updated") tasksRef.current = upsertSummary(tasksRef.current, m.task);
      if (m.type === "task.updated") readDrain(m.task.queuedAt !== null);
      if (m.type === "task.updated" && m.task.origin === "conductor") conductorId.current = m.task.id;
      if (m.type === "event") {
        const env: EventEnvelope = m.env;
        setUnread((held) => held && countArrived(held, env, conductorId.current));
        if (env.ev.t === "conduct.return") setNudgeRev((n) => n + 1);
        setApprovals((prev) => applyApprovalEvent(prev, env));
        if (env.ev.t === "session.end" && readAtTurnEnd(approvalsRef.current, env.taskId)) refreshApprovals(); // the daemon decides whether the turn's asks are still open
        if (!detailsRef.current[env.taskId]) reader.missed(env.taskId); // a whole read on its way follows past its snapshot
        setDetails((prev) => {
          const d = prev[env.taskId];
          if (!d) return prev;
          const events = mergeEvents(d.events, [env]);
          return events === d.events ? prev : { ...prev, [env.taskId]: { ...d, events } };
        });
        if (env.ev.t === "stop.record") {
          refreshTaskMeta(env.taskId); // the stop series is derived from the records
          setStopRev((n) => n + 1);
        }
        if (env.ev.t === "usage" || env.ev.t === "quota" || env.ev.t === "session.end") {
          void refreshLedger();
          if (env.ev.t !== "quota") refreshTaskMeta(env.taskId);
        }
      } else if (m.type === "knowledge.updated") {
        setKnowledgeRev((n) => n + 1);
      } else if (m.type === "workspaces.updated") {
        void api.workspaces().then(setWorkspaces);
        void refreshClones();
      } else if (m.type === "checks.updated") {
        setChecksRev((n) => n + 1);
      } else if (m.type === "evals.updated") {
        setEvalsRev((r) => ({ ...r, [m.taskId]: (r[m.taskId] ?? 0) + 1 }));
        setEvalsAnyRev((n) => n + 1);
      } else if (m.type === "daemon.restarting") {
        setRestarting(true);
        // If nothing comes back, stop pretending: the user needs to look at the daemon log.
        setTimeout(() => setRestarting((r) => (r ? false : r)), 45_000);
      } else if (m.type === "error") {
        setError(m.message);
      } else if (m.type === "task.updated") {
        upsertTask(m.task);
      } else if (m.type === "task.teleport") {
        setTeleports((prev) => ({ ...prev, [m.taskId]: m.progress }));
      } else if (m.type === "task.terminal") {
        const { taskId, status } = m;
        setTerminals(({ [taskId]: _, ...rest }) => (status === null ? rest : { ...rest, [taskId]: status }));
      } else if (m.type === "conductor.read") {
        setUnread(readCount(m.read));
        // the one sent on connecting comes before nudges.updated, which reads the list itself
        if (nudgesHeard.current) setNudgeRev((n) => n + 1);
      } else if (m.type === "nudges.updated") {
        nudgesHeard.current = true;
        setNudgeUnread(m.unread);
        setNudgeRev((n) => n + 1);
      } else if (m.type === "task.terminals") {
        setTerminals(m.terminals);
      } else if (m.type === "task.deviceAuth") {
        setDeviceAuths((prev) => ({ ...prev, [m.taskId]: m.auth }));
      }
    };
    const stop = connectEvents(onMessage, (c) => {
      setConnected(c);
      connectedRef.current = c;
      if (!c) dropped.current = true;
      if (c) setRestarting(false);
      // events missed while disconnected (a locked phone) are read again by catchUp through ?after=; the approvals
      // list and the approval waits are read again on their own (the open Task's wait is asked again)
      if (c) refreshApprovals();
      if (c && drainShown.current) readHealth(); // back after the promotion's restart: the band goes
      if (c) setDeviceAuths({});
      if (c) {
        // "continue locally" progress: what was cached may be older than what happened while away. Forget it (a message
        // from now on is newer); catchUp brings each held Task's current one with its detail.
        setTeleports({});
        catchUp();
      }
    });
    return () => {
      connectedRef.current = false;
      stop();
    };
  }, [authorized, refreshTaskMeta, refreshLedger, refreshApprovals, openTask, catchUp, reader, readDrain, readHealth]);

  // Each screen has its URL: a new screen is a history entry, so back / forward walk the screens. The first
  // screen and one popstate brought back only correct the address (a path that is no screen), never add an entry.
  const replaceNext = useRef(true);
  const viewRef = useRef(view);
  viewRef.current = view;
  useEffect(() => {
    const path = pathToWrite(view, location.pathname);
    const replace = replaceNext.current;
    replaceNext.current = false;
    if (path === null) return;
    if (replace) history.replaceState(history.state, "", path + location.search + location.hash);
    else history.pushState(null, "", path + searchWithScope(location.search, scopeRef.current));
  }, [view]);
  // a scope that is not registered (any more) or not shown in the header is all; until the Workspaces are read, the saved and the URL's one stay
  const releaseOnly = health?.releaseOnly ?? false;
  useEffect(() => {
    const resolved = resolveScope(scope, shownWorkspaces(workspaces, releaseOnly), workspacesRead);
    if (resolved !== scope) setScope(resolved);
  }, [scope, workspaces, workspacesRead, releaseOnly]);
  // the scope became a Workspace that does not use the development flow while Backlog is open: Backlog has no tab for it, so Home
  useEffect(() => {
    if (workspacesRead && view.name === "backlog" && !backlogTabShown(scope, workspaces)) setView({ name: "home" });
  }, [scope, workspaces, workspacesRead, view.name]);
  useEffect(() => {
    saveScope(localStorage, scope);
    history.replaceState(history.state, "", location.pathname + searchWithScope(location.search, scope) + location.hash);
  }, [scope]);
  useEffect(() => {
    // the same screen keeps its state (全画面's own entry, an open artifact): only another path changes the view
    const onPop = () => {
      const fromUrl = scopeFromSearch(location.search);
      if (fromUrl !== undefined) setScope(fromUrl);
      if (pathToWrite(viewRef.current, location.pathname) === null) return;
      replaceNext.current = true;
      setView(screenAt());
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  useEffect(() => {
    setRailListOpen(false); // a task picked from the phone's list replaces the list
    setBriefOpen(rateMark.current); // and another task does not open with the last one's Brief over it, unless 評価をお願い opened it
    setBriefFocus(rateMark.current ? "human" : null);
    rateMark.current = false;
  }, [view]);

  useEffect(() => {
    // not before the page is let in: a Task URL opened logged out reads it after the login, not into a 401 banner
    if (authorized && view.name === "task" && !details[view.id] && !missing.has(view.id)) void loadTask(view.id);
  }, [authorized, view, details, missing, loadTask]);
  // An ended stage Task's PBI hold changes without a turn of its own (the PR it waits for merges, the PBI closes): a held
  // detail is read again (the rest only, ?limit=0) when such a Task is opened, so its first tab follows the hold as it is now
  useEffect(() => {
    if (view.name !== "task") return;
    const d = detailsRef.current[view.id];
    if (d?.task.stage && taskLane(d.task) === "ended") refreshTaskMeta(view.id);
  }, [view, refreshTaskMeta]);
  // A wait exists only while a command of a working Task runs, in the turn or in the background after it: asked once for a
  // working Task (the WebSocket brings the rest), never for a finished one (opening it costs no extra request).
  const openStatus = view.name === "task" ? tasks.find((t) => t.id === view.id)?.status : undefined;
  useEffect(() => {
    if (view.name === "task" && openStatus !== undefined && mayHoldWait(openStatus) && !(view.id in deviceAuths)) void loadDeviceAuth(view.id);
  }, [view, openStatus, deviceAuths, loadDeviceAuth]);

  // only a pick in the rail is the `open-task` journey; the other ways in (Ledger, approvals, …) are not timed
  // (the task already open is not a journey: nothing is drawn again; it still navigates, closing the phone's list)
  const openTaskFromRail = useCallback(
    (id: string) => {
      if (!(view.name === "task" && view.id === id)) journeyStart("open-task");
      openTask(id);
    },
    [openTask, view],
  );
  /** A task as the daemon now has it — from the socket or from a request's response — into the list and the open detail. */
  const upsertTask = useCallback((task: Task) => {
    reader.updated(task);
    setTasks((prev) => upsertSummary(prev, task));
    setDetails((prev) => (prev[task.id] ? { ...prev, [task.id]: { ...prev[task.id]!, task } } : prev));
  }, [reader]);
  /** A Task a banner's 「調査を頼む」 started: into the list and the open detail, then on screen. */
  const startedTask = useCallback((task: Task) => {
    upsertTask(task);
    openTask(task.id);
  }, [upsertTask, openTask]);
  // Archived Tasks are read only when the rail asks to show them; Home leaves them out
  const live = useMemo(() => tasks.filter((t) => t.archivedAt === null), [tasks]);
  // The last stop of each Task: read again when a stop candidate (a stopped Task not 確認済み) comes or moves status
  // (`stopsToRead`; one going away is not read for), and on each stop record (`stopRev`: a record does not move a Task's
  // row), unless the list read just before covered them (`takeStopsFromList`). A failed read keeps the last value; an
  // answer that comes after a newer read started is dropped, so an older answer does not put back marks already gone.
  stopRevNow.current = stopRev;
  useEffect(() => {
    if (!authorized) {
      // signed out: an answer on its way is dropped, and the next sign-in reads again
      stopsSeq.current++;
      stopSeen.current = null;
      return;
    }
    const next = stopsToRead(stopSeen.current, live, stopRev);
    stopSeen.current = next.seen;
    if (!next.read) return;
    const seq = ++stopsSeq.current;
    api.taskStops().then((marks) => seq === stopsSeq.current && setStopMarks(marks)).catch(() => undefined);
  }, [authorized, live, stopRev]);
  // Whether a job a stop waits on sits in the host's queue changes with no record and no status: while a stop waits on a
  // job, the marks (and the questions with them) are read again each minute, so the lane follows the queue as core's asks do
  const waitsOnJob = useMemo(() => Object.values(stopMarks ?? {}).some((m) => m.state === "waiting" && m.conditions.some((c) => !c.met && c.key.startsWith("job#"))), [stopMarks]);
  useEffect(() => {
    if (!authorized || !waitsOnJob) return;
    const id = setInterval(() => setStopRev((n) => n + 1), 60_000);
    return () => clearInterval(id);
  }, [authorized, waitsOnJob]);
  // the questions Home and the rail share: read once here; before the login the read fails, so the login is part of the key
  const { asks, stall, batches, reread } = useAsksRead({ tasks: live, approvals, stopMarks, stopRev, view: authorized && listed ? view.name : "" });
  // the whole 要対応 (the rail's line and the header's 「すべて」), whatever the scope: a Workspace's own count and the others' are read from it
  const needsAll = needsTotal(asks, approvals, attentionGroups(live, stopMarks, Date.now()).needs.length);
  // the scope's own view for the rail and Home, filtered once here; the 要対応 line (`needsAll`) and the header's choices stay whole
  const scopedTasks = useMemo(() => tasksInScope(tasks, scope), [tasks, scope]);
  const scopedLive = useMemo(() => tasksInScope(live, scope), [live, scope]);
  const scopedAsks = useMemo(() => (asks ? asksInScope(asks, scope) : asks), [asks, scope]);
  const scopedApprovals = useMemo(() => approvalsInScope(approvals, live, scope), [approvals, live, scope]);
  const workspaceCounts = useMemo(() => liveCountByWorkspace(tasks), [tasks]);
  // opens a Workspace's shell with no Task; absent = this daemon cannot open one
  const openTerminal = health?.features?.pty === false ? undefined : (workspaceId: string) => setView({ name: "terminal", workspaceId });
  // where the instruction forms start: the scope's Workspace, 自動 for all (the form's own select can still move off it)
  const scopeTarget: FeedbackTarget | undefined = scope === null ? undefined : { id: scope, name: workspaces.find((w) => w.id === scope)?.name ?? scope };
  const backlogTab = backlogTabShown(scope, workspaces);
  // one number on the Home tab: the conversation's unread and what moved (an end told in the conversation is not in the latter)
  const homeUnread = (unread?.unread ?? 0) + nudgeUnread;
  // the queue is of every Workspace: a scope without a Backlog tab is left for all
  const openBacklog = () => {
    if (!backlogTabShown(scope, workspaces)) setScope(null);
    setView({ name: "backlog" });
  };
  const scopeChoices = scopeOptions(workspaces, asks, approvals, needsAll, releaseOnly);
  // the picked Workspace (the top band's path, ターミナル and 設定) and its settings (the top band and Home's band)
  const scopeWorkspace = scope === null ? null : workspaces.find((w) => w.id === scope) ?? null;
  const openWorkspaceSettings = (id: string) => openSettingsAt(workspaces.find((w) => w.id === id)?.kind === "repo" ? workspaceRowId(id) : "workspace");
  const showArchived = useCallback(() => {
    archivedShown.current = true;
    api.tasks({ archived: true }).then((list) => setTasks((prev) => list.reduce((acc, s) => {
      const i = acc.findIndex((t) => t.id === s.id);
      if (i < 0) return [s, ...acc];
      const next = [...acc];
      next[i] = s;
      return next;
    }, prev))).catch((e) => setError(String(e.message ?? e)));
  }, [upsertTask]);
  const archiveTask = useCallback((id: string, archived: boolean) => {
    api.setArchived(id, archived).then(upsertTask).catch((e) => setError(String(e.message ?? e)));
  }, [upsertTask]);

  const createTask = useCallback(
    async (input: Parameters<typeof api.createTask>[0]) => {
      journeyStart("new-task");
      setError(null);
      const t = await api.createTask(input).catch((e) => {
        journeyCancel("new-task");
        throw e;
      });
      setTasks((prev) => upsertSummary(prev, t));
      openTask(t.id);
    },
    [openTask],
  );

  const current = view.name === "task" ? details[view.id] : undefined;
  const shown = useRef<Task | undefined>(undefined);
  // a Task the daemon answered 404 for is gone even while the list still has it (removed from the database meanwhile)
  // the list holds summaries only: the open Task is its detail's, kept on screen while a failed catch-up reads it again
  shown.current = view.name === "task" ? openTaskShown(shown.current, view.id, current?.task) : undefined;
  const currentTask = view.name === "task" && !missing.has(view.id) ? shown.current : undefined;
  const runnerOk = useMemo(() => new Set((health?.runners ?? []).filter((r) => r.available).map((r) => r.id)), [health]);

  // the approval screen a PC's 「インスタンスにつなぐ」 opens (docs/design/work-machine.md, section 10): drawn only where the setup is on
  const pairHash = pairRouteOf(health, location.hash);
  if (pairHash) {
    return (
      <div className="app">
        <RecentCheck />
        {/* this screen stands outside the main layout, so it draws the error banner itself (a refused pair, a failed load) */}
        {error && (
          <div className="banner error" role="alert">
            {error}
            <button className="ghost" onClick={() => setError(null)}>
              {t(home.close)}
            </button>
          </div>
        )}
        <WorkMachinePair hash={pairHash} onError={setError} onDone={() => { history.replaceState(history.state, "", location.pathname + location.search); setView({ name: "home" }); }} />
      </div>
    );
  }

  return (
    <OpenIssue.Provider value={openIssue}>
    <PickScope.Provider value={scope === null ? { ids: new Set(scopeChoices.flatMap((o) => (o.id === null ? [] : [o.id]))), pick: setScope } : null}>
    <div className="app">
      <RecentCheck />
      <header className="chrome">
        <span className="brand">Switchboard</span>
        <nav className="tabs">
          <button className={view.name === "home" ? "on" : ""} onClick={() => setView({ name: "home" })}>
            {t(app.home)}
            {!!homeUnread && (
              <span className="badge" role="img" aria-label={t(home.tabUnread, { n: homeUnread })}>
                {homeUnread}
              </span>
            )}
          </button>
          <button className={view.name === "task" ? "on" : ""} disabled={view.name !== "task"}>
            {t(app.task)}
          </button>
          <button className={view.name === "ledger" ? "on" : ""} onClick={() => setView({ name: "ledger" })}>
            {t(app.ledger)}
          </button>
          <button className={view.name === "evals" ? "on" : ""} onClick={() => void openInsights()}>
            {t(app.insights)}
          </button>
          {backlogTab && (
            <button className={view.name === "backlog" || view.name === "issue" || view.name === "change" ? "on" : ""} onClick={() => setView({ name: "backlog" })}>
              {t(app.backlog)}
            </button>
          )}
          <button className={view.name === "resources" ? "on" : ""} onClick={() => setView({ name: "resources" })}>
            {t(app.resources)}
          </button>
          <button className={view.name === "schedules" ? "on" : ""} onClick={() => setView({ name: "schedules" })}>
            {t(app.schedules)}
          </button>
          <button className={view.name === "settings" ? "on" : ""} onClick={() => setView({ name: "settings" })}>
            {t(app.settings)}
          </button>
        </nav>
        <span className={`conn ${connected ? "ok" : "off"}`}>{connected ? t(app.connected) : t(app.offline)}</span>
        {/* Until the answer comes the slot is held by an invisible copy, so the tabs do not shrink under a tap. */}
        {rescueHref === undefined && (
          <span className="rescue-link" aria-hidden="true" style={{ visibility: "hidden" }}>
            {t(app.rescue)}
          </span>
        )}
        {newVersion && (
          <button className="new-version" onClick={openRelease}>
            <span className="wide">{newVersion.wide}</span>
            <span className="narrow">{newVersion.narrow}</span>
          </button>
        )}
        {rebuildMark && (
          <button className="new-version rebuild-mark" onClick={openRelease}>
            <span className="wide">{rebuildMark.wide}</span>
            <span className="narrow">{rebuildMark.narrow}</span>
          </button>
        )}
        {rescueHref && (
          <a className="rescue-link" href={rescueHref}>
            {t(app.rescue)}
          </a>
        )}
      </header>
      <ScopeBand place="top" options={scopeChoices} scope={scope} onScope={setScope} live={workspaceCounts} workspace={scopeWorkspace} onOpenTerminal={openTerminal} onOpenSettings={openWorkspaceSettings} />

      {login.kind === "stuck" && (
        <div className="banner error" role="alert">
          {STUCK_MESSAGE} <a href={STUCK_RESCUE}>{t(home.openRescue)}</a> <a href={STUCK_LOGIN}>{t(home.logout)}</a>
        </div>
      )}

      {needsToken && (
        <div className="banner" role="alert">
          <span>
            {t(home.tokenNeeded)}<code>~/.switchboard/token</code>{t(home.tokenPaste)}
          </span>
          <span className="row">
            <input value={tokenDraft} onChange={(e) => setTokenDraft(e.target.value)} placeholder="sb_…" className="mono" />
            <button
              className="pri"
              disabled={!tokenDraft.trim()}
              onClick={() => {
                setToken(tokenDraft.trim());
                setTokenDraft("");
                setAuthRev((n) => n + 1);
                location.reload();
              }}
            >
              {t(home.save)}
            </button>
          </span>
        </div>
      )}

      {restarting && <div className="banner">{t(home.restarting)}</div>}

      {health?.homeIsTemp && (
        <div className="banner error" role="alert">
          <span>
            {t(home.tempHomeBefore)}<code>{health.home}</code>{t(home.tempHomeLost)}<code>SWITCHBOARD_HOME</code>{t(home.tempHomeHidden)}<code>~/.switchboard</code>{t(home.tempHomeAfter)}
          </span>
        </div>
      )}
      {health?.archive && (
        <div className="banner error archive-failed" role="alert">
          <span>{archiveBanner(health.archive)}</span>
          <InvestigateButton row={{ kind: "archive", text: archiveBanner(health.archive) }} screen={screenLabel(view, currentTask)} onStarted={startedTask} onOpen={openTask} /><ErrorRemedy text={archiveBanner(health.archive)} />
        </div>
      )}
      {uplinkSkippedBanner(health?.uplinkSkipped) && (
        <div className="banner error uplink-skipped" role="alert">
          <span>{uplinkSkippedBanner(health?.uplinkSkipped)}</span>
          <InvestigateButton row={{ kind: "uplink", text: uplinkSkippedBanner(health?.uplinkSkipped) ?? "" }} screen={screenLabel(view, currentTask)} onStarted={startedTask} onOpen={openTask} /><ErrorRemedy text={uplinkSkippedBanner(health?.uplinkSkipped) ?? ""} />
        </div>
      )}
      {drain && (
        <div className="banner promotion-drain" role="status" title={drain.detail}>
          <details>
            <summary>{drain.line}</summary>
            <p>{drain.detail}</p>
          </details>
        </div>
      )}

      {health?.runners
        ?.filter((r) => r.login === "expired")
        .map((r) => (
          <div key={r.id} className="banner error login-expired" role="alert">
            <span>{t(home.loginExpired, { runner: r.id })}</span>
            <RunnerLogin runner={r.id} onDone={() => api.health({ recheck: true }).then(setHealth).catch(() => undefined)} onError={setError} />
            <button className="ghost" onClick={() => api.health({ recheck: true }).then(setHealth).catch((e) => setError(t(home.coreUnreachable, { error: e.message })))}>
              {t(home.recheck)}
            </button>
          </div>
        ))}

      {error && (
        <div className="banner error" role="alert">
          <span>{error}</span>
          {/* one group at the right, as the other bands keep their buttons */}
          <span>
            <InvestigateButton row={{ kind: "error", text: error }} screen={screenLabel(view, currentTask)} onStarted={startedTask} onOpen={openTask} /><ErrorRemedy text={error} />
            <button className="ghost" onClick={() => setError(null)}>
              {t(home.close)}
            </button>
          </span>
        </div>
      )}

      {/* the screens read on mount: they wait with the rest */}
      <div className="body">
        {authorized && (
          <>
        <Rail onFeedback={() => openFeedback()} workspaces={workspaces} tasks={scopedTasks} scope={scope} currentTaskId={view.name === "task" ? view.id : undefined} needs={needsAll} asks={scopedAsks} approvalsOpen={view.name === "approvals"} onApprovals={() => setView({ name: "approvals" })} listOpen={railListOpen} onToggleList={() => setRailListOpen((o) => !o)} onOpenTask={openTaskFromRail} onHome={() => setView({ name: "home" })} onShowArchived={showArchived} terminals={terminals} stall={stall} batches={batches} stopMarks={stopMarks} stopRev={stopRev} />
          <ScopeBand place="bottom" options={scopeChoices} scope={scope} onScope={setScope} live={workspaceCounts} workspace={null} onOpenSettings={openWorkspaceSettings} />

        {view.name === "home" && (
          <Home
            health={health}
            workspaces={workspaces}
            initialWorkspace={scopeTarget}
            scopeWorkspace={scopeWorkspace}
            onOpenTerminal={openTerminal}
            onOpenWorkspaceSettings={openWorkspaceSettings}
            tasks={scopedLive}
            queue={live}
            ledger={ledger}
            runnerOk={runnerOk}
            onCreate={createTask}
            onOpenTask={openTask}
            onOpenAsks={() => setView({ name: "approvals" })}
            onError={setError}
            asks={scopedAsks}
            stall={stall}
            batches={batches}
            terminals={terminals}
            onAsksChanged={reread}
            approvals={scopedApprovals.map((a) => ({ ...a, taskTitle: live.find((t) => t.id === a.taskId)?.title ?? a.taskTitle }))}
            onApprovalAnswered={(a) => setApprovals((prev) => prev.filter((x) => !(x.taskId === a.taskId && x.id === a.id)))}
            stopRev={stopRev}
            listed={listed}
            stopMarks={stopMarks}
            onOpenSettings={() => setView({ name: "settings" })}
            screen={screenLabel(view, currentTask)}
            onSent={(task) => { upsertTask(task); openTask(task.id); }}
            onOpenWorkspaces={() => openSettingsAt("workspace")}
            onOpenReport={(id) => setView({ name: "evals", report: id })}
            onOpenArtifacts={() => setView({ name: "evals", artifacts: true })}
            conversation={{ details, load: loadTask, loadOlder, asks, approvals, tasks: live, unread, nudges, onReadNudges: readNudges, onCloseNudges: closeNudges, onOpenBacklog: openBacklog }}
          />
        )}

        {view.name === "task" && currentTask && (
          <>
            <TaskView
              key={currentTask.id}
              task={currentTask}
              shadowTask={tasks.find((t) => t.shadowOf === currentTask.id)}
              pty={health?.features?.pty}
              detail={current}
              stopMark={stopMarks?.[currentTask.id] ?? null}
              asks={asks}
              onAsksChanged={reread}
              deviceAuth={deviceAuths[currentTask.id]}
              teleport={teleports[currentTask.id]}
              onSend={(text, attachmentIds, seenHeads) => {
                const id = currentTask.id;
                // the turn this starts is the first that can make a wait; the socket brings it, so it is not asked
                if (sendStartsWithoutWait(currentTask.status, connectedRef.current)) setDeviceAuths((prev) => (id in prev ? prev : { ...prev, [id]: null }));
                return api.send(id, text, attachmentIds, seenHeads).then(
                  () => undefined,
                  (e) => {
                    // a refusal for the heads is drawn where the reply was written, with the heads to send again with
                    if (!grantHeadsChanged(e)) setError(e.message);
                    throw e;
                  },
                );
              }}
              onPermission={(id, decision) => api.permission(currentTask.id, id, decision).catch((e) => setError(e.message))}
              onError={setError}
              onBrief={() => setBriefOpen(true)}
              onOpenTask={openTask}
              runners={health?.runners}
              onForked={(child) => { upsertTask(child); openTask(child.id); }}
              onContinuedLocally={(id) => { setSwitchedTo(id); openTask(id); }}
              switchedFromCloud={switchedTo === currentTask.id}
              openArtifact={view.artifact}
              onArchive={(archived) => archiveTask(currentTask.id, archived)}
              onLoadOlder={() => loadOlder(currentTask.id)}
              onStarted={(task) => { upsertTask(task); openTask(task.id); }}
            />
            <Brief open={briefOpen} onClose={() => setBriefOpen(false)} focus={briefFocus ?? undefined} onFocused={() => setBriefFocus(null)} task={currentTask} detail={current} ledger={ledger} onAbort={() => api.abort(currentTask.id).catch((e) => setError(e.message))} checksRev={checksRev} evalsRev={evalsRev[currentTask.id] ?? 0} onImprove={improveFromEvals} onRestarting={() => setRestarting(true)} runners={health?.runners} noTerminal={health?.features?.pty === false} onTask={upsertTask} tasks={tasks} onOpenTask={openTask} workspaces={workspaces} />
          </>
        )}
        {view.name === "task" && !currentTask && (
          <main className="main">
            {missing.has(view.id) ? (
              <div className="task-missing" role="alert">
                <p>{t(home.taskMissing, { id: view.id })}</p>
                <button onClick={() => setView({ name: "home" })}>{t(home.backHome)}</button>
              </div>
            ) : (
              t(home.loading)
            )}
          </main>
        )}
        {view.name === "terminal" && (() => {
          // only a registered Workspace has a shell: the daemon reads the path from its own row, never from the page
          const w = workspaces.find((x) => x.id === view.workspaceId);
          return (
            <main className="main workspace-terminal">
              <h2>{t(home.wsTerminalHead, { name: w?.name ?? view.workspaceId })}</h2>
              {w && <div className="hint">{w.path}</div>}
              <div className="terminal-pane">
                <Terminal key={view.workspaceId} target={{ workspace: view.workspaceId }} closable />
              </div>
            </main>
          );
        })()}
        {view.name === "ledger" && <Ledger ledger={ledger} runners={health?.runners ?? []} onOpenTask={openTask} onOpenInsights={() => setView({ name: "evals" })} onError={setError} />}
        {view.name === "evals" && <Insights workspaces={workspaces} workspaceScope={scope} runners={health?.runners} onOpenTask={openTask} onRateTask={rateTask} onError={setError} rev={evalsAnyRev} onImprove={improveFromEvals} openReport={view.report} scope={view.artifacts ? "all" : "reports"} onScope={(s) => setView({ name: "evals", artifacts: s === "all" })} onOpenArtifact={(taskId, artifactId) => setView({ name: "task", id: taskId, artifact: artifactId })} page={view.page ?? null} onPage={(id) => setView({ name: "evals", page: id ?? undefined })} onPageGone={() => { replaceNext.current = true; setView({ name: "evals" }); }} />}
        {view.name === "issue" && <IssuePage key={`${view.workspaceId}/${view.number}`} workspaceId={view.workspaceId} number={view.number} workspaces={workspaces} onError={setError} onBack={() => setView({ name: "backlog" })} onOpenTask={openTask} onOpenIssue={(workspaceId, number) => setView({ name: "issue", workspaceId, number })} onOpenChange={openChange} />}
        {view.name === "change" && <ChangePage key={`${view.workspaceId}/changes/${view.number}`} workspaceId={view.workspaceId} number={view.number} onBack={() => setView({ name: "backlog" })} />}
        {view.name === "backlog" && <Backlog scope={scope} drain={health?.promotionDrain} onDrain={(promotionDrain) => setHealth((h) => h && { ...h, promotionDrain })} onError={setError} onStarted={(task) => { upsertTask(task); openTask(task.id); }} onOpenTask={openTask} onOpenSchedules={() => setView({ name: "schedules" })} onOpenChange={openChange} />}
        {view.name === "approvals" && (
          <Approvals
            scope={scope}
            tasks={live}
            stopMarks={stopMarks}
            approvals={approvals.map((a) => ({ ...a, taskTitle: tasks.find((t) => t.id === a.taskId)?.title ?? a.taskTitle }))}
            onAnswered={(a) => setApprovals((prev) => prev.filter((x) => !(x.taskId === a.taskId && x.id === a.id)))}
            onOpenTask={openTask}
            onError={setError}
          />
        )}
        {view.name === "resources" && <Resources onOpenTask={openTask} />}
        {view.name === "schedules" && <Schedules workspaces={workspaces} runners={health?.runners ?? []} runnerOk={runnerOk} onOpenTask={openTask} onOpenSettings={() => setView({ name: "settings" })} onError={setError} />}
        {view.name === "settings" && <Settings
            tasks={tasks}
            focus={settingsFocus}
            health={health}
            workspaces={workspaces}
            clones={clones}
            onAddWorkspaceFromGithub={async (repo, backlog, ownCopy, ownCopyOwner) => {
              await api.addWorkspaceFromGithub(repo, backlog, ownCopy, ownCopyOwner);
              await refreshClones();
            }}
            onAddWorkspace={async (path, backlog) => {
              const ws = await api.addWorkspace(path, backlog);
              setWorkspaces((prev) => [...prev.filter((w) => w.id !== ws.id), ws]);
            }}
            onTaskStarted={(task) => {
              upsertTask(task);
              openTask(task.id);
            }} onOpenTask={openTask} knowledgeRev={knowledgeRev} runnerOk={runnerOk} onRunners={(runners) => setHealth((h) => (h ? { ...h, runners } : h))} onError={setError} />}
          </>
        )}
      </div>

      <FeedbackDialog open={feedbackOpen} screen={screenLabel(view, currentTask, view.name === "terminal" ? workspaces.find((w) => w.id === view.workspaceId)?.name : undefined)} health={health} workspaces={workspaces} runnerOk={runnerOk} workspace={feedbackPrefill?.source ? undefined : scopeTarget} prefill={feedbackPrefill} onCreate={async (input) => { await createTask(input); setFeedbackOpen(false); }} onOpenSettings={() => { setFeedbackOpen(false); setView({ name: "settings" }); }} onClose={() => setFeedbackOpen(false)} onSent={(task) => { upsertTask(task); openTask(task.id); }} onError={setError} />

      <footer className={`statusbar${statusOpen ? " open" : ""}`} onClick={() => setStatusOpen(!statusOpen)}>
        {health?.session && (
          <span title={sessionLabel(health.session, Date.now()).title}>
            <b>{sessionLabel(health.session, Date.now()).text}</b>
          </span>
        )}
        <span>
          {t(home.daemon)} <b>{health ? "OK" : "…"}</b>
          {health && t(home.protocol, { version: health.protocol })}
        </span>
        {(health?.runners ?? []).map((r) => {
          const expiry = runnerLoginLabel(r, Date.now());
          return (
            <span key={r.id} title={expiry?.bar ? expiry.title : undefined}>
              {r.id} <b>{r.available ? r.version ?? "OK" : t(home.unavailable)}</b>
              {expiry?.bar && <> · <b className="warn">{expiry.bar}</b></>}
            </span>
          );
        })}
        {health && (
          <span title={health.home}>
            {t(home.data)} <b className={health.homeIsTemp ? "warn" : ""}>{health.homeDisplay ?? health.home}</b>
          </span>
        )}
      </footer>
    </div>
    </PickScope.Provider>
    </OpenIssue.Provider>
  );
}
