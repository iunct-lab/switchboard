/**
 * The report of a PBI that came to its end, put together from its stored records alone (no runner, no summary by a
 * model): which PBIs are due, and what each report says. What the records do not hold is left empty, never guessed.
 */
import type { AgentEvent, Artifact, BacklogAction, BacklogIssueData, BacklogIssuePage, Job } from "@switchboard/protocol";
import { confirmationsOf, criteria, pbiFactsOf, postMergeOf } from "./backlog-item.ts";
import { allTasksClosed, pbiProgress } from "./pbi-progress.ts";

export type Report = Extract<AgentEvent, { t: "conduct.report" }>;
export type ReportState = Report["state"];

const TEXT = 200;
const LEFT = 400;
const ROWS = 20;
const ARTIFACTS = 5;
const WORKED_BY = 6;

const clip = (s: string, n: number): string => {
  const chars = [...s.replace(/\s+/g, " ").trim()];
  return chars.length > n ? `${chars.slice(0, n).join("")}…` : chars.join("");
};
/** At most `ROWS` of `all`; past it the last row says how many are left out. */
const rows = <T>(all: T[], more: (rest: T[]) => T): T[] => (all.length > ROWS ? [...all.slice(0, ROWS), more(all.slice(ROWS))] : all);

/** A PBI as the look for ended ones reads it. The ids are the records' first ones (`BacklogRecord.firstId`). */
export interface ReportIssue {
  id: string;
  issue: Pick<BacklogIssueData, "number" | "state" | "stateReason" | "labels" | "body">;
  /** Made in the app: once GitHub has it, GitHub's times are of when it was given it. */
  madeHere: boolean;
  tasks: { total: number; done: number };
  closedTasks: string[];
  /** When it closed, and when the last of its Tasks did (epoch ms); null = not known. */
  closedAt: number | null;
  doneAt: number | null;
  /** The Project's Status, read only when it decides. */
  status: () => string | null;
}
/** A PBI that had ended when its repository was first looked at. */
export type EndedBefore = { id: string; state: ReportState; tasks: string[] };

/** How a PBI ended, or null: closed as done, or being checked with its result written (`In review`: the stage writes the result before it sets it). */
function endOf({ issue, tasks, status }: ReportIssue): ReportState | null {
  if (!issue.labels.includes("type:pbi")) return null;
  if (issue.state === "CLOSED") return issue.stateReason === "NOT_PLANNED" || issue.stateReason === "DUPLICATE" ? null : "closed";
  return allTasksClosed(tasks) && pbiProgress(pbiFactsOf({ labels: issue.labels, body: issue.body, status: null, tasks })).checking && status() === "In review" ? "checking" : null;
}

/**
 * What had ended at the first look of a repository, whose times do not tell it later: the PBIs made here, and those being
 * checked. One GitHub made is told by when it closed (`since`).
 */
export const endedBefore = (issues: ReportIssue[]): EndedBefore[] =>
  issues.flatMap((p) => {
    const state = endOf(p);
    return state && (p.madeHere || state === "checking") ? [{ id: p.id, state, tasks: p.closedTasks }] : [];
  });

/**
 * The PBIs to report now, the first to end first; not one that had ended before the first look (`ended`, `since`).
 * `reported` holds, by PBI, the Tasks that were closed at its last report: it is due again only once another Task is closed.
 */
export function reportsDue<T extends ReportIssue>({ issues, reported, ended, since }: { issues: T[]; reported: Map<string, string[]>; ended: EndedBefore[]; since: number }): Array<{ pbi: T; state: ReportState; endedAt: number }> {
  const old = new Map(ended.map((e) => [`${e.id} ${e.state}`, e.tasks]));
  return issues
    .flatMap((pbi) => {
      const before = reported.get(pbi.id);
      if (before && pbi.closedTasks.every((t) => before.includes(t))) return [];
      const state = endOf(pbi);
      if (!state) return [];
      const then = old.get(`${pbi.id} ${state}`);
      if (!before && then && pbi.closedTasks.every((t) => then.includes(t))) return [];
      const endedAt = (state === "closed" ? pbi.closedAt : pbi.doneAt) ?? 0;
      return state === "closed" && !pbi.madeHere && endedAt < since ? [] : [{ pbi, state, endedAt }];
    })
    .sort((a, b) => a.endedAt - b.endedAt || a.pbi.issue.number - b.pbi.issue.number);
}

/** The lines of the first `## 結果` section outside fences; null = none. */
function resultLines(body: string): string[] | null {
  let out: string[] | null = null;
  let fence: string | null = null;
  for (const line of body.replace(/\r\n/g, "\n").split("\n")) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (mark && (!fence || (mark[0] === fence[0] && mark.length >= fence.length))) {
      fence = fence ? null : mark;
      continue;
    }
    if (fence) continue;
    if (/^## /.test(line)) {
      if (out) break;
      if (/^## 結果(?:\s|$|[（(])/.test(line)) out = [];
    } else out?.push(line);
  }
  return out;
}

/**
 * What the PBI's `## 結果` says was left: the text after `残したもの` on its line (a note in parentheses before the colon
 * kept) with the deeper lines under it, or the lines under a heading of that name. null = nothing: no such line, or
 * `なし` with nothing after it.
 */
export function leftOf(body: string): string | null {
  const lines = resultLines(body) ?? [];
  const at = lines.findIndex((l) => /^#{3,} .*残したもの|(?:^\s*(?:[-*]\s+)?|[。.]\s*)(?:\*\*)?残したもの(?:\*\*)?(?:\s*[（(][^）)]*[）)]| \/ [^:：]{1,20})?(?:\*\*)?\s*[:：]/.test(l));
  if (at < 0) return null;
  const line = lines[at]!;
  const heading = line.startsWith("#");
  const indent = /^\s*/.exec(line)![0].length;
  const under: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (heading ? /^#/.test(l) : l.trim() !== "" && /^\s*/.exec(l)![0].length <= indent) break;
    if (l.trim()) under.push(l.trim());
  }
  const own = heading ? "" : line.slice(line.lastIndexOf("残したもの") + "残したもの".length).replace(/^\*\*/, "").replace(/^\s*[:：]\s*/, "").replace(/^\*\*\s*/, "");
  const text = [own, ...under].filter((s) => s !== "").join(" ").trim();
  return /^(?:[-*]\s+)?(?:なし|無し)?[。.]?$/.test(text) ? null : clip(text, LEFT);
}

/** A criterion's own sentence: what comes before how it is checked, without the record of a check. */
const sentence = (text: string): string => {
  const at = text.search(/（(?:検証|マージの後|利用者確認)[:：]/);
  return clip((at > 0 ? text.slice(0, at) : text).replace(/\s+— 確認: .*$/, ""), TEXT);
};

/**
 * The Tasks that worked on a PBI, from the app's records alone: those that asked for the local CI or the merge verdict of
 * one of its merged pull requests, the newest pull request first, then the newest stage Task of each stage. A Task is in
 * it once. `stageTasks` are the PBI's, newest first; `jobs` are those of Tasks that are still there.
 */
export function workedByOf({ pulls, jobs, stageTasks }: { pulls: number[]; jobs: Array<Pick<Job, "id" | "kind" | "pr" | "taskId">>; stageTasks: Array<{ id: string; action: BacklogAction | null }> }): Report["workedBy"] {
  const merged = new Set(pulls);
  const byPull = new Map<string, number>();
  for (const j of [...jobs].sort((a, b) => b.pr - a.pr || b.id - a.id)) {
    if ((j.kind === "local-ci" || j.kind === "gate") && merged.has(j.pr) && !byPull.has(j.taskId)) byPull.set(j.taskId, j.pr);
  }
  const stages = new Set<BacklogAction>();
  const staged = stageTasks.flatMap(({ id, action }) => {
    if (!action || stages.has(action)) return [];
    stages.add(action);
    return byPull.has(id) ? [] : [{ taskId: id, pull: null, action }];
  });
  return [...[...byPull].map(([taskId, pull]) => ({ taskId, pull, action: null })), ...staged].slice(0, WORKED_BY);
}

export interface ReportInput {
  workspace: { id: string; name: string };
  id: string;
  issue: Pick<BacklogIssueData, "number" | "title" | "url" | "body">;
  state: ReportState;
  endedAt: number;
  closedTasks: string[];
  children: Array<Pick<BacklogIssuePage["children"][number], "title" | "pulls" | "changes">>;
  /** Those of the PBI's stage Tasks that are not removed. */
  artifacts: Array<Pick<Artifact, "id" | "taskId" | "title" | "kind" | "source" | "createdAt">>;
  /** The jobs of the merged pull requests of `children` and the PBI's stage Tasks, as `workedByOf` takes them. */
  jobs: Parameters<typeof workedByOf>[0]["jobs"];
  stageTasks: Parameters<typeof workedByOf>[0]["stageTasks"];
}

/** The numbers of a child Task's merged pull requests. */
export const mergedPulls = (c: Pick<BacklogIssuePage["children"][number], "pulls">): number[] => c.pulls.filter((p) => p.state === "MERGED").map((p) => p.number);

export function reportOf({ workspace, id, issue, state, endedAt, closedTasks, children, artifacts, jobs, stageTasks }: ReportInput): Report {
  const all = criteria(issue.body);
  const confirms = new Set(confirmationsOf(issue.body).map((c) => c.n));
  const after = new Set(postMergeOf(issue.body).map((c) => c.n));
  const left = leftOf(issue.body);
  const look: Report["look"] = all.filter((c) => !c.checked).map((c) => ({ kind: confirms.has(c.n) ? "confirm" : after.has(c.n) ? "after-merge" : "unchecked", text: sentence(c.text) }));
  return {
    t: "conduct.report",
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    pbi: { id, number: issue.number, title: clip(issue.title.replace(/^PBI:\s*/, ""), TEXT), url: issue.url },
    state,
    endedAt,
    tasks: closedTasks,
    workedBy: workedByOf({ pulls: children.flatMap(mergedPulls), jobs, stageTasks }),
    changed: rows(
      children.map((c) => ({ title: clip(c.title.replace(/^Task:\s*/, ""), TEXT), pulls: mergedPulls(c), changes: c.changes.filter((x) => x.merged).map((x) => x.number) })),
      (rest) => ({ title: `ほか ${rest.length} 件`, pulls: rest.flatMap((r) => r.pulls), changes: rest.flatMap((r) => r.changes) }),
    ),
    checked: {
      done: all.filter((c) => c.checked).length,
      total: all.length,
      items: rows(all.map((c) => ({ text: sentence(c.text), ok: c.checked })), (rest) => ({ text: `ほか ${rest.length} 件`, ok: rest.every((r) => r.ok) })),
    },
    look: [...rows(look, (rest) => ({ kind: "unchecked" as const, text: `ほか ${rest.length} 件` })), ...(left ? [{ kind: "left" as const, text: left }] : [])],
    artifacts: [...artifacts].sort((a, b) => b.createdAt - a.createdAt).slice(0, ARTIFACTS).map((a) => ({ id: a.id, taskId: a.taskId, title: clip(a.title, TEXT), url: a.kind === "url" ? a.source : null })),
    hasResult: !!resultLines(issue.body)?.some((l) => l.trim() !== ""),
  };
}
