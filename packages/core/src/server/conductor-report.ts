/** Puts a report of each PBI that ended into the conductor's conversation. No turn is started for it. */
import type { BacklogIssueData, BacklogProjectItemData, BacklogRecord, BacklogRepositoryKey, Workspace } from "@switchboard/protocol";
import { localBacklogSource } from "../backlog-gh.ts";
import { withoutMarker } from "../backlog-merge.ts";
import { changeLinks, childNumbersOf, projectItemOf, shownRecords, storedChildren, storedIssueStates, waitingChildrenOf } from "../backlog-stored.ts";
import { endedBefore, mergedPulls, reportOf, reportsDue, type EndedBefore, type ReportIssue } from "../conductor-report.ts";
import { conductorTask, ensureConductor } from "./conductor.ts";
import type { ServerContext } from "./context.ts";

/**
 * By repository: from when the ends of its PBIs are reported (what ended before the app first looked at it is not), and
 * the PBIs that had ended then by their ids (`endedBefore`). It stays with the repository, whichever checkouts of it are registered.
 */
const SINCE_KEY = "conductor.reportSince";
type Since = Record<string, { since: number; ended: EndedBefore[] }>;
const keyOf = (s: BacklogRepositoryKey): string => `${s.service}/${s.host}/${s.repository}`;

/**
 * The look for ended PBIs (every `afterCheckMs`, and once after the start), of every workspace whose backlog is read. A
 * report that could not be recorded stays due: the record itself is what says that it was made. Synchronous, so two
 * looks never overlap.
 */
export const reportDone = (sc: Pick<ServerContext, "db" | "tasks" | "cfg" | "adapterMap" | "choiceOf" | "backlogReads">, now = Date.now()): void => {
  for (const ws of sc.db.listWorkspaces()) {
    try {
      if (sc.backlogReads(ws)) reportWorkspace(sc, ws, now);
    } catch (e) {
      console.error(`[conductor] report of the ended PBIs of ${ws.id}: ${String((e as Error)?.message ?? e)}`);
    }
  }
  // a repository whose last checkout was removed is new again if it comes back
  const all = sc.db.getSetting<Since>(SINCE_KEY, {});
  const read = new Set(sc.db.listWorkspaces().map((w) => keyOf(sc.db.getWorkspaceBacklogSource(w.id) ?? localBacklogSource(w.id))));
  const gone = Object.keys(all).filter((k) => {
    const [service, host, ...repository] = k.split("/");
    return !read.has(k) && !sc.db.getBacklogRepository({ service: service!, host: host!, repository: repository.join("/") } as BacklogRepositoryKey);
  });
  if (gone.length) sc.db.setSetting(SINCE_KEY, Object.fromEntries(Object.entries(all).filter(([k]) => !gone.includes(k))));
};

function reportWorkspace(sc: Parameters<typeof reportDone>[0], ws: Workspace, now: number): void {
  const { db } = sc;
  const source = db.getWorkspaceBacklogSource(ws.id);
  if (!source) return;
  const records = db.listBacklogRecords(source, "issue");
  const states = storedIssueStates(records);
  const waiting = waitingChildrenOf(records);
  // each number's record, as storedIssueStates picks it: one made here yields to GitHub's of the same number
  const recordOf = new Map<number, BacklogRecord>();
  for (const r of records) {
    const n = ((r.remote ?? r.local) as BacklogIssueData | null)?.number;
    if (n && (!recordOf.has(n) || recordOf.get(n)!.externalId.startsWith("sb:"))) recordOf.set(n, r);
  }
  const idOf = (n: number): string => { const r = recordOf.get(n)!; return r.firstId ?? r.externalId; };
  // a close made here has no closing time until it is sent
  const pending = new Map(db.listPendingBacklogOperations(source).flatMap((o) => (o.kind === "set" && o.field === "state" && o.payload === "CLOSED" ? [[o.issue, o.createdAt] as const] : [])));
  const closedHere = new Map(records.flatMap((r) => (pending.has(r.externalId) ? [[((r.remote ?? r.local) as BacklogIssueData).number, pending.get(r.externalId)!] as const] : [])));
  const closedAt = (i: BacklogIssueData): number | null => (i.state === "CLOSED" ? (i.closedAt ? Date.parse(i.closedAt) : (closedHere.get(i.number) ?? Date.parse(i.updatedAt))) : null);
  let items: ReturnType<typeof shownRecords> | undefined;
  const issues = [...states.values()].filter((i) => i.labels.includes("type:pbi")).map((issue): ReportIssue & { issue: BacklogIssueData; children: number[] } => {
    const made = waiting.get(issue.number) ?? [];
    const children = childNumbersOf(issue.subIssues, made);
    const closed = children.flatMap((n) => (states.get(n)?.state === "CLOSED" ? [states.get(n)!] : []));
    // one made here with no number yet counts as a Task too
    const unnumbered = made.filter((m) => m.number <= 0);
    const unnumberedClosed = unnumbered.filter((m) => m.state === "CLOSED");
    const record = recordOf.get(issue.number)!;
    return {
      id: idOf(issue.number),
      madeHere: !!record.firstId || /^(?:sb|local):/.test(record.externalId),
      issue,
      children,
      tasks: { total: children.length + unnumbered.length, done: closed.length + unnumberedClosed.length },
      closedTasks: [...closed.map((c) => idOf(c.number)), ...unnumberedClosed.map((m) => `local:${m.localId}`)],
      closedAt: closedAt(issue),
      doneAt: closed.length ? Math.max(...closed.map((c) => closedAt(c)!)) : null,
      status: () => {
        const item = projectItemOf((items ??= shownRecords(db, source, "project-item")), source, issue.number);
        const status = (item?.remote as BacklogProjectItemData | undefined)?.fields.Status;
        return typeof status === "string" ? status : null;
      },
    };
  });
  const all = db.getSetting<Since>(SINCE_KEY, {});
  const key = keyOf(source);
  // a backlog kept here only that went to this repository brings what is known of it: its Issues are the repository's now
  const moved = db.listWorkspaces().flatMap((w) => {
    const from = keyOf(localBacklogSource(w.id));
    const now = db.getWorkspaceBacklogSource(w.id);
    return from !== key && all[from] && now && keyOf(now) === key ? [from] : [];
  });
  let own = all[key];
  if (!own || moved.length) {
    const there = own ?? { since: now, ended: endedBefore(moved.length ? issues.filter((i) => !i.madeHere) : issues) };
    own = { since: there.since, ended: [...there.ended, ...moved.flatMap((k) => all[k]!.ended)] };
    db.setSetting(SINCE_KEY, { ...Object.fromEntries(Object.entries(all).filter(([k]) => !moved.includes(k))), [key]: own });
  }
  const task = conductorTask(sc);
  const reported = new Map((task ? db.conductReports(task.id) : []).map((r) => [r.pbi.id, r.tasks]));
  const due = reportsDue({ issues, reported, ...own });
  if (!due.length) return;
  const { id } = ensureConductor(sc);
  // the pull requests and the changes are read once for all of them
  const children = new Map(storedChildren(db, ws, due.flatMap((d) => d.pbi.children), changeLinks(db, ws)).map((c) => [c.number, c]));
  for (const { pbi, state, endedAt } of due) {
    const { issue, closedTasks } = pbi;
    const stageTasks = db.listStageTasks(ws.id, issue.number);
    const artifacts = stageTasks.flatMap((t) => db.listArtifacts(t.id));
    const own = pbi.children.flatMap((n) => children.get(n) ?? []);
    // the jobs record a repository in lower case; a Task that is gone cannot be opened
    const jobs = db.jobsOf(source.repository.toLowerCase(), own.flatMap(mergedPulls)).filter((j) => db.getTask(j.taskId));
    sc.tasks.record(id, reportOf({ workspace: ws, id: pbi.id, issue: { ...issue, body: withoutMarker(issue.body) }, state, endedAt, closedTasks, children: own, artifacts, jobs, stageTasks }));
  }
}
