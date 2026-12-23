import { taskLane, waitNamesCondition, type Ask, type ChainStep, type JobKind, type JobStatus, type Task, type TaskOverview, type TaskStopMark, type WaitChain } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { common } from "./i18n/common.ts";
import { home } from "./i18n/home.ts";
import { task as m } from "./i18n/task.ts";
import { waitSpan, waitWhat } from "./taskList.ts";
import { overviewRows } from "./taskOverview.ts";
import { issueLinkTarget, type IssueRef } from "./issueLink.ts";

/**
 * The tab a Task opens on: 「いま」 for one that waits on the person or is on hold (the lanes 要対応 and 待機中), the
 * conversation for one that runs or has ended. A Cloud Task has no records to make the situation from, so it opens on
 * the conversation. A held wait (a 待機中 Task past its limit) is 待機中 here too: the lane without the time is enough, both read 「いま」.
 */
export function firstTab(task: Pick<Task, "status" | "reviewedAt" | "outcome" | "queuedAt" | "resumeAt" | "executionMode">, hold?: { keys: string[] } | null): "now" | "chat" {
  if (task.executionMode === "cloud") return "chat";
  // an ended Task whose PBI still waits for something open (the detail's `pbiHold`) opens on 「いま」 too
  if (hold && hold.keys.length > 0) return "now";
  const lane = taskLane(task);
  return lane === "needs" || lane === "waits" ? "now" : "chat";
}

/**
 * What the 「いま」 tab says besides the questions: the state's word, and the summary's sentences with who wrote it and
 * how far the record has gone since. The sentence rows are null (the lists empty) while the situation is not read or has
 * no summary (none made, or the last try failed): the state's word is the one thing that always stands. The state is read
 * with the time and the stop mark, as Home and the rail read it: a wait past its limit is 要対応.
 */
export function nowRows(task: Pick<Task, "status" | "reviewedAt" | "outcome" | "queuedAt" | "resumeAt"> & Partial<Pick<Task, "waits">>, o: TaskOverview | null, now: number, mark?: TaskStopMark | null) {
  const lane = taskLane(task, mark ?? undefined, now);
  const s = o ? overviewRows(o, now).summary : null;
  return {
    state: lane === "needs" ? t(common.laneNeeds) : lane === "waits" ? t(common.laneWaits) : lane === "active" ? t(common.laneActive) : t(common.laneEnded),
    /** The summary's conclusion in one line; null = no summary to say it. */
    headline: s?.body?.now ?? null,
    done: s?.body?.done ?? [],
    next: s?.body?.next || null,
    stamp: s?.stamp ?? null,
    failure: s?.failure ?? null,
    /** The line that says the Task's stop report could not be read; null = it was read, or a later turn started. */
    stopUnread: o?.stopUnread ? t(m.nowStopUnread, { why: o.stopUnread.why }) : null,
  };
}

const jobStateWord = (status: JobStatus): string => (status === "running" ? t(m.chainJobRunning) : status === "pass" ? t(m.chainJobPass) : t(m.chainJobFailed));

/**
 * The jobs a question's stop waited for (its `job#<id>` conditions), one line each in the way's words, from the jobs table's
 * record as the overview gives it: the kind and PR, the state (the place in the slot line when it waits for one, else the
 * state's word), then the time since it started, or how long it took once it ended (`見直し PR #4 · 動いている · 開始から 7 分`).
 * A condition whose job is not in `jobs` has no line, so a question with no job names none. The stop's own sentence is never read.
 * A running job past twice its kind's usual time (`verdict` `long`) says so at the end of its line.
 */
export function askJobRows(ask: Pick<Ask, "conditions">, jobs: TaskOverview["jobs"], now: number): { key: string; text: string }[] {
  const rows: { key: string; text: string }[] = [];
  for (const c of ask.conditions) {
    const id = /^job#(\d+)$/.exec(c.key)?.[1];
    const job = id === undefined ? undefined : jobs.find((j) => j.id === Number(id));
    if (!job || rows.some((r) => r.key === c.key)) continue;
    const state = job.position !== null ? t(m.chainJobQueued, { n: job.position }) : jobStateWord(job.status);
    rows.push({ key: c.key, text: `${t(m.chainJob, { kind: JOB_WORD[job.kind](), pr: job.pr })} · ${state}${jobTail(job, now)}` });
  }
  return rows;
}

/**
 * A job's time and verdict, after its state: the time since it started, or how long it took once it ended (` · 開始から 7 分`,
 * ` · 3 分かかった`), then ` · 普段の 2 倍より長い` when its verdict is `long` (the Resources screen's; none and normal add nothing).
 */
export function jobTail(job: { startedAt: number; endedAt: number | null; verdict: "none" | "normal" | "long" }, now: number): string {
  const time = job.endedAt === null ? t(m.chainJobSince, { span: waitSpan(now - job.startedAt) }) : t(m.chainJobTook, { span: waitSpan(job.endedAt - job.startedAt) });
  return ` · ${time}${job.verdict === "long" ? ` · ${t(common.resVerdictLong)}` : ""}`;
}

/** Where a step of the way opens: a Task of the app (its screen), or an Issue or PR (`issueLinkTarget`: the Issue's page in the app, a PR on GitHub). */
export type ChainLink = { taskId: string } | { issue: IssueRef };

/** One step of the way, as a line: its words, and where it opens with the button's words (null = it opens nowhere). */
export interface ChainRow {
  key: string;
  text: string;
  link: ChainLink | null;
  linkLabel: string | null;
}

/** One wait's way: the lines with the source on top, and the line of the Task itself under them. */
export interface ChainBlock {
  key: string;
  rows: ChainRow[];
  self: string;
}

const JOB_WORD: Record<JobKind, () => string> = {
  "local-ci": () => t(m.chainJobLocalCi),
  review: () => t(m.chainJobReview),
  recheck: () => t(m.chainJobRecheck),
  "tag-ci": () => t(m.chainJobTagCi),
  gate: () => t(m.chainJobGate),
  outline: () => t(m.chainJobOutline),
  "test-changed": () => t(m.chainJobTestChanged),
};

const laneWord = (lane: "needs" | "active" | "waits" | "ended") => t(lane === "needs" ? common.laneNeeds : lane === "waits" ? common.laneWaits : lane === "active" ? common.laneActive : common.laneEnded);

/** What a wait's key is on, in the screen's words (`PR #n のマージ`); a date's key is `after:<value>`, a promotion's `<stop id>:promoted#<sha>`. */
function waitWord(key: string, label: string): string {
  const after = /^after:(.*)$/.exec(key);
  if (after) return waitWhat({ key: "after", value: after[1]! }, label);
  return waitWhat({ key: key.slice(key.lastIndexOf(":") + 1), value: "" }, label);
}

/** A page outside opens only when it is a web address: a stored value that is anything else opens nowhere. */
const webUrl = (url: string | null): string | null => (url !== null && /^https?:\/\//i.test(url) ? url : null);

/**
 * An Issue step's place: the Issue's page in the app when the Task's workspace and the number are known (the number from the
 * step, else the url's), a PR or a web address stays on GitHub; null when the step opens nowhere.
 */
function issueStep(workspaceId: string | null, number: number | undefined, url: string | null): ChainLink | null {
  const ref: IssueRef = { workspaceId, number, url: webUrl(url) ?? "" };
  return ref.url || issueLinkTarget(ref).kind === "app" ? { issue: ref } : null;
}

function stepRow(step: ChainStep, i: number, now: number, workspaceId: string | null): ChainRow {
  const key = `${i}:${step.kind}`;
  switch (step.kind) {
    case "task":
      return { key, text: t(m.chainTask, { title: step.title, state: laneWord(step.state), span: waitSpan(now - step.since) }), link: { taskId: step.taskId }, linkLabel: t(m.chainOpen) };
    case "wait": {
      const what = waitWord(step.wait.key, step.wait.label);
      // an Issue's wait (`issue#<n>`) opens by its number, also with no url (a backlog kept here)
      const issueOf = /^issue#(\d+)$/.exec(step.wait.key);
      const link = issueStep(workspaceId, issueOf ? Number(issueOf[1]) : undefined, step.url);
      return { key, text: t(m.chainWaiting, { what, span: waitSpan(now - step.wait.since) }), link, linkLabel: link ? t(m.chainOpen) : null };
    }
    case "job": {
      const state = step.position !== null ? t(m.chainJobQueued, { n: step.position }) : jobStateWord(step.status);
      return { key, text: `${t(m.chainJob, { kind: JOB_WORD[step.jobKind](), pr: step.pr })} · ${state}${jobTail({ startedAt: step.since, endedAt: step.endedAt, verdict: step.verdict }, now)}`, link: null, linkLabel: null };
    }
    case "holder":
      return { key, text: step.title ? t(m.chainHolderTask, { name: step.name, title: step.title }) : t(m.chainHolder, { name: step.name }), link: step.taskId ? { taskId: step.taskId } : null, linkLabel: step.taskId ? t(m.chainOpen) : null };
    case "ask": {
      const link = step.taskId ? { taskId: step.taskId } : issueStep(workspaceId, undefined, step.url);
      return { key, text: t(m.chainAsk), link, linkLabel: link ? t(m.chainToAsk) : null };
    }
    case "pbi": {
      const link = issueStep(workspaceId, step.number, step.url);
      const text = step.status === null ? t(m.chainPbiNoStatus, { n: step.number, title: step.title, unchecked: step.unchecked }) : t(m.chainPbi, { n: step.number, title: step.title, status: step.status, unchecked: step.unchecked });
      return { key, text, link, linkLabel: link ? t(m.chainToPbi) : null };
    }
    case "end":
      return { key, text: step.why === "unknown" ? t(m.chainEndUnknown) : step.why === "loop" ? t(m.chainEndLoop) : t(m.chainEndDepth), link: null, linkLabel: null };
  }
}

/**
 * The way from each wait of the Task to what holds it (`TaskOverview.chains`, the app's own records), as lines with the
 * source on top: a step is worded from its kind and values, and opens where its `taskId` or `url` says, nowhere else.
 * The line under them is the Task itself, stopped on the wait.
 */
export function chainRows(chains: WaitChain[], now: number, workspaceId: string | null): ChainBlock[] {
  return chains.map((c) => {
    const label = c.steps.find((s) => s.kind === "wait")?.wait.label ?? c.key;
    return { key: c.key, rows: [...c.steps].reverse().map((s, i) => stepRow(s, i, now, workspaceId)), self: t(m.chainSelf, { what: waitWord(c.key, label) }) };
  });
}

/** The ways that start from the PBI the Task ran (`from: "pbi"`), as lines; the Task's own waits' ways are `chainRows` of the rest. */
export function pbiHoldRows(chains: WaitChain[], now: number, workspaceId: string | null): ChainBlock[] {
  return chainRows(chains.filter((c) => c.from === "pbi"), now, workspaceId);
}

/**
 * The box of what the Task's PBI holds back (`TaskOverview.holding`, the queue's record): the count, the held PBIs'
 * numbers, what holds them, and how long ago the queue counted (a firing that does not read the backlog keeps the last
 * count). null = it holds none.
 */
export function holdingRows(holding: TaskOverview["holding"] | undefined, now: number) {
  if (!holding) return null;
  return {
    title: t(m.holdingHeading, { n: holding.pbis.length }),
    pbis: holding.pbis,
    refs: t(m.holdingRefs, { refs: holding.refs.join("・") }),
    counted: t(m.holdingCounted, { span: waitSpan(now - holding.at) }),
  };
}

/** A wait the person is asked about because it did not go as it should (the mark of the question, as the daemon made it). */
export interface OddWait {
  askId: string;
  /** The mark's words: 想定外の待ち / 上限を過ぎた / 条件は済んだのに再開していない. */
  mark: string;
  /** Which wait it is about, worded as the way words it; null = the Task has no record of the wait. */
  what: string | null;
  /** Why, in the mark's own words (いつもより長い …); null for one past its limit or with its conditions met. */
  cause: string | null;
  /** What holds it in one word, as the question names it. */
  source: string | null;
  /** How long it has waited, and how long it usually takes when records say; null = not known. */
  time: string | null;
  /** The source of the way for this wait (the top line that opens somewhere); null = the way is not known. */
  origin: ChainRow | null;
}

const CAUSE_WORD: Record<string, () => string> = { slow: () => t(m.oddSlow), "idle-other": () => t(m.oddIdleOther), lost: () => t(m.oddLost) };

/**
 * The marks of a Task's questions about waits that did not go as they should, one per question, read from the question
 * itself (never decided here): `unexpected` on a wait the daemon calls so, the id's `waitover:` for one past its limit,
 * `waitmet:` for one whose conditions are met and nothing resumed it. A met wait's record is kept under its stop, which the
 * question does not name: it is named by its conditions and has waited since the question's `at` (when they were met), with
 * no source to go to (nothing holds it any more). The time is
 * how long the Task has waited and, when the stop's `usual` has records for that kind, how long it usually takes. Empty =
 * none of the Task's questions is such a wait.
 */
export function oddWaits(asks: Ask[], task: Pick<Task, "id" | "waits"> & Partial<Pick<Task, "workspaceId">>, now: number, mark?: Pick<TaskStopMark, "usual"> | null, chains: WaitChain[] = []): OddWait[] {
  return asks
    .filter((x) => x.task?.id === task.id && x.state === "open" && x.needs === "person" && (x.wait?.unexpected || x.id.startsWith("waitover:") || x.id.startsWith("waitmet:")))
    .map((a) => {
      const rec = a.wait ? task.waits?.find((w) => w.key === a.wait!.key) : task.waits?.find((w) => a.conditions?.some((c) => waitNamesCondition(w.key, c.key)));
      const key = a.wait?.key ?? rec?.key ?? null;
      const u = key === null ? undefined : mark?.usual?.find((x) => waitNamesCondition(key, x.key));
      const met = a.id.startsWith("waitmet:") && !rec;
      const since = u?.since ?? rec?.since ?? (met ? a.at : undefined);
      const time = since === undefined ? null : u ? t(m.oddTime, { waited: waitSpan(now - since), usual: waitSpan(u.medianMs) }) : t(m.oddTimeOnly, { waited: waitSpan(now - since) });
      const first = key === null ? undefined : chainRows(chains.filter((c) => c.key === key), now, task.workspaceId ?? null)[0]?.rows.find((r) => r.link !== null && !("taskId" in r.link && r.link.taskId === task.id));
      const odd = a.wait?.unexpected;
      return {
        askId: a.id,
        mark: odd ? t(home.waitUnexpected) : a.id.startsWith("waitmet:") ? t(m.oddMet) : t(m.oddOver),
        what: key !== null ? waitWord(key, rec?.label ?? key) : met && a.conditions?.length ? a.conditions.map((c) => waitWhat(c, c.key)).join("、") : null,
        cause: odd ? (CAUSE_WORD[odd.cause]?.() ?? null) : null,
        source: odd?.word ?? null,
        time,
        origin: first ?? null,
      };
    });
}
