import { isWorkMachine } from "../machine.ts";
import type { ReleaseReview } from "../release-review.ts";
import { releaseOrigin, type ReleaseOrigin } from "../release-origin.ts";
import { APP_JOB_TASK, type Workspace } from "@switchboard/protocol";
import { JobError, repoKeyOf, requestJob } from "../jobs.ts";
import { latestTag, promotionStep, nextDrain, expireDrain, askedExpiry, sawRescueBusy, drainHeld, askedInFlight, tagCiOf, tagCiPlan, type TagCiState, type DrainView, type PromotionDrain, type PromotionStep, type TagCi, reportPromoteFailure, type ReleaseState } from "../promotion.ts";
import { refusedFiles, type PromotionDecisionKind } from "../promotion-log.ts";
import { call } from "../backlog-gh.ts";
import { nextWakeFrom } from "../hostidle.ts";
import type { RescueStatus, ServerContext, ServerContextInit } from "./context.ts";

export const drainLimitMs = (sc: Pick<ServerContext, "opts" | "settings">) => sc.opts.promotionDrainLimitMs ?? sc.settings().release.drainMinutes * 60_000;

/** How long sb-rescue may stay silent (not answer busy) while a restart that was asked for keeps new starts held: it went away in the middle of the promotion. Longer than a status read takes; a busy answer starts the count again, and the drain limit bounds the whole hold. */
export const askedHoldMs = (sc: Pick<ServerContext, "opts">) => sc.opts.promotionAskedHoldMs ?? 30 * 60_000;

/** How often sb-rescue's status is read while a restart is awaited; a request counts as on its way for twice that before sb-rescue shows it. */
const askedPollMs = (sc: Pick<ServerContext, "opts">) => sc.opts.promotionAskedPollMs ?? 5_000;
/** How much of a decision's reason is kept: sb-rescue's refusal is its whole answer, file names included. */
const REASON_CHARS = 300;

export const setDrain = (sc: Pick<ServerContext, "promotionDrain" | "tasks" | "stopped">, next: PromotionDrain) => {
  const held = drainHeld(sc.promotionDrain);
  sc.promotionDrain = next;
  // after the caller's turn: the Task manager may be the one asking (a start reads the hold)
  if (held && !drainHeld(next)) queueMicrotask(() => { if (!sc.stopped) sc.tasks.resumeAdmission(); });
};

/**
 * The hold on every new start, read by the Task manager on each start. Time is applied here: a wait for Tasks past its
 * limit stops holding (no Task is cut, the promotion stays pending and 判断待ち tells the person), and so does a restart
 * that was asked for and never came.
 */
export const drainHold = (sc: Pick<ServerContext, "promotionDrain" | "drainLimitMs" | "askedHoldMs" | "setDrain" | "scheduler">): { wait: string; detail: string } | null => {
  const was = sc.promotionDrain;
  const at = Date.now();
  const now = expireDrain(was, sc.drainLimitMs(), sc.askedHoldMs(), at);
  if (now !== was && was) {
    sc.setDrain(now);
    const why = askedExpiry(was, sc.drainLimitMs(), sc.askedHoldMs(), at);
    const text = was.state === "asked"
      ? why === "limit"
        ? `昇格を頼んでから ${Math.round(sc.drainLimitMs() / 60_000)} 分たっても終わらないので、新しい開始の保留を外した: ${was.tag}`
        : `昇格を頼んでから ${Math.round(sc.askedHoldMs() / 60_000)} 分たっても再起動が来ないので、新しい開始の保留を外した: ${was.tag}`
      : `昇格の保留が上限 ${Math.round(sc.drainLimitMs() / 60_000)} 分を超えたので外した: ${was.tag}。新しいターンは始まる。昇格は待ったままで、動いている・待っている Task は切らない（判断待ちに知らせる。切って入れるのは「待たずに昇格する」を押したときだけ）`;
    queueMicrotask(() => sc.scheduler.note(text));
  }
  return drainHeld(sc.promotionDrain) ? { wait: "昇格を待っているので昇格の後に始まる", detail: `${sc.promotionDrain!.tag} を待っている` } : null;
};

/**
 * A restart is about to be asked for by hand (the button, a Task's `scripts/promote.ts`): from this call on nothing new
 * starts, so no turn begins between the request and the restart. The caller calls the result with whether sb-rescue
 * took the request: `false` puts back what was there (unless something else changed it meanwhile).
 */
export const holdForRestart = (sc: Pick<ServerContext, "promotionDrain" | "setDrain" | "watchAsked">, label: string): ((taken: boolean) => void) => {
  const before = sc.promotionDrain;
  const mine = nextDrain(before, label, "asked", Date.now());
  sc.setDrain(mine);
  return (taken) => {
    if (taken) return sc.watchAsked();
    if (sc.promotionDrain === mine) sc.setDrain(before);
  };
};

/**
 * While a restart that was asked for is awaited: sb-rescue's status is read every few seconds, and when it is no longer
 * busy and this daemon still runs, the promotion ended without a restart (refused, failed before the switch, or a
 * switch that needed none) — the hold on new starts ends at once instead of at the next interval check. Nothing is
 * asked for from here: the next check decides again.
 */
export const watchAsked = (sc: Pick<ServerContext, "askedWatch" | "opts" | "promotionDrain" | "releaseStatus" | "drainHold" | "setDrain" | "scheduler" | "stopped" | "watchAsked">) => {
  if (sc.askedWatch || sc.stopped) return;
  const tick = async () => {
    sc.askedWatch = null;
    if (sc.stopped || sc.promotionDrain?.state !== "asked") return;
    try {
      const s = await sc.releaseStatus();
      if (sc.stopped) return;
      // a busy sb-rescue is working on the restart it took: that answer is counted before time is applied
      if (s.managed && (s as RescueStatus).busy && sc.promotionDrain) sc.setDrain(sawRescueBusy(sc.promotionDrain, Date.now()));
      sc.drainHold(); // the longest it is held without an answer, and the drain limit
      const d = sc.promotionDrain;
      if (d?.state !== "asked") return;
      const rescue = s.managed ? (s as RescueStatus) : null;
      if (rescue && !askedInFlight(d, !!rescue.busy, Date.now(), 2 * askedPollMs(sc))) {
        sc.setDrain(nextDrain(d, d.tag, "off", Date.now()));
        sc.scheduler.note(`${d.tag} の昇格は再起動なしで終わったので、新しい開始の保留を外した${rescue.lastError ? `: ${rescue.lastError}` : ""}`);
        return;
      }
    } catch { /* a status that could not be read is read again */ }
    sc.watchAsked();
  };
  sc.askedWatch = setTimeout(() => void tick(), askedPollMs(sc));
  sc.askedWatch.unref();
};

export const releaseStatus = async (sc: Pick<ServerContext, "cfg" | "askRescue">): Promise<RescueStatus | { managed: false; error?: string }> => {
  if (!sc.cfg.rescueUrl) return { managed: false };
  try {
    const r = await sc.askRescue("/api/status");
    if (!r.ok) return { managed: false, error: `sb-rescue answered ${r.status} at ${sc.cfg.rescueUrl}` };
    const s = (await r.json()) as Omit<RescueStatus, "managed">;
    return { ...s, managed: true };
  } catch (e) {
    return { managed: false, error: `sb-rescue did not answer at ${sc.cfg.rescueUrl}: ${String((e as Error).message ?? e)}` };
  }
};

/** sb-rescue builds, checks on a spare port, switches and rolls back by itself; this only asks (202 = started). */
export const requestPromote = async (sc: Pick<ServerContext, "askRescue" | "bundlePromotionHold">, commit: string, expectSha?: string, ifNoRestart = false): Promise<{ status: number; body: object }> => {
  // every way in ends here, so the hold of a bundle of work is checked here: nothing is asked of sb-rescue while it stands
  const held = sc.bundlePromotionHold();
  if (held) return { status: 409, body: { error: `束の作業中（Task ${held.taskId}）。止めを解いてから昇格する` } };
  // `expectSha`: from an update source the release is asked for by its tag, with the commit that was checked; a tag moved since is not built
  // `ifNoRestart`: only a switch that keeps the Tasks; sb-rescue refuses (409, `restart: true`) a release that needs a restart
  const r = await sc.askRescue("/api/promote", { method: "POST", body: JSON.stringify({ commit, ...(expectSha ? { expectSha } : {}), ...(ifNoRestart ? { ifNoRestart: true } : {}) }) });
  return { status: r.status, body: (await r.json()) as object };
};

/** Running and waiting Tasks, and those whose turn ended with background jobs still going: a restart cuts all of them. */
export const busyTasks = (sc: Pick<ServerContext, "db">) => sc.db.listActiveTasks().length;

/** What a promotion with a restart waits for, the automatic one and its hold on new starts alike: every Task a restart would cut (a turn under way, a turn stopped on an approval or a question, background jobs). */
export const drainBusy = (sc: Pick<ServerContext, "db">) => sc.db.listWorkingTasks("gate").length;

/**
 * The drain as the screens read it: while new starts are held for the Tasks, with its limit and what it waits for;
 * `asked` once the restart was asked for; `expired` after the limit ended the hold (the promotion still waits for
 * `tasks` Tasks); null when nothing waits for Tasks.
 */
export const drainView = (sc: Pick<ServerContext, "drainHold" | "promotionDrain" | "drainLimitMs" | "drainBusy" | "db">): DrainView => {
  sc.drainHold();
  const d = sc.promotionDrain;
  if (!d || d.state === "off") return null;
  const queued = sc.db.listQueuedTasks().length;
  if (d.state === "asked") return { tag: d.tag, since: d.since, asked: d.askedAt ?? d.since, queued };
  if (d.lifted !== undefined) return { expired: { tag: d.tag, at: d.lifted, since: d.since, tasks: sc.drainBusy() } };
  return { tag: d.tag, since: d.since, limitMs: sc.drainLimitMs(), tasks: sc.drainBusy(), queued };
};

/**
 * The tag CI's result for a tag of a development origin, from the app's own records of tag CI jobs (`tagCiOf`): the Release's
 * body is not read. A tag with no result gets a tag CI job started by the app (`tagCiPlan`: one at a time, a limited number of
 * tries) and the promotion waits for it — `{ waiting }`, whatever the `tagCi` setting says: a tag is never brought in before the
 * CI of its own commit has been asked for and has answered. The job's end asks the promotion again (`setupJobs`). Only a commit
 * whose jobs ended without judging it too often, or that no job can be asked for, has no result (`none`), and then the setting decides.
 */
export const tagCi = async (sc: Pick<ServerContext, "opts" | "cfg" | "db" | "jobDeps" | "metaWorkspace" | "git">, tag: string, sha: string): Promise<TagCiState> => {
  if (sc.opts.tagCi) return sc.opts.tagCi(tag, sha);
  const meta = sc.metaWorkspace();
  const repo = meta ? repoKeyOf(meta.path, meta) : "";
  const planNow = () => {
    const jobs = sc.db.tagCiJobsOf(repo, sha);
    return { jobs, plan: tagCiPlan(jobs, sc.db.tagCiRunning(repo, APP_JOB_TASK), Date.now()) };
  };
  // what the check answers for a plan that is not "start"
  const answer = ({ jobs, plan }: ReturnType<typeof planNow>): TagCiState => plan.do === "settled" ? tagCiOf(jobs) : plan.do === "wait" ? { waiting: plan.retry ? `job#${plan.job}（判定なしで終わった。頼み直しを待つ）` : `job#${plan.job}` } : "none";
  const first = planNow();
  if (first.plan.do !== "start") return answer(first);
  // a candidate runs on a copy of the database: the live daemon's jobs are not its to start
  if (first.plan.do === "start" && meta && !sc.cfg.candidate) {
    // the tag of the commit the promotion decided about may not be in the clone the job reads yet: fetched here, asynchronously, only when it is missing (a request does not wait for the network)
    const has = async () => !!(await sc.git(["-C", meta.path, "tag", "-l", "v*", "--points-at", sha]).catch(() => ""));
    if (!(await has())) await sc.git(["-C", meta.path, "fetch", "-q", "--tags", "origin"]).catch(() => undefined);
    // asked again after the await: a check that came meanwhile may have started the job (one at a time)
    const again = planNow();
    if (again.plan.do !== "start") return answer(again);
    try {
      const job = requestJob(sc.jobDeps, { kind: "tag-ci", taskId: APP_JOB_TASK, cwd: meta.path, sha }, { app: true });
      return { waiting: `job#${job.id}` };
    } catch (e) {
      // a request the app could not make counts as a try that ended without judging, so it is waited for and asked again, not taken for a commit with no CI
      console.error(`[promotion] tag CI job for ${tag}: ${String((e as Error)?.message ?? e)}`);
      // a request that failed after it recorded itself (the process could not be started: status 500) has its own aborted record, which is the try; one refused before any record has none, and is recorded here
      if (e instanceof JobError && e.status === 500) return { waiting: `job#${sc.db.tagCiJobsOf(repo, sha).at(-1)?.id ?? "?"}（頼めなかった。頼み直しを待つ）` };
      const now = Date.now();
      const tried = sc.db.insertJob({ kind: "tag-ci", taskId: APP_JOB_TASK, pr: 0, runner: null, cwd: meta.path, startedAt: now, repo, head: sha, as: null, kinds: [] });
      sc.db.finishJob(tried.id, { status: "aborted", exitCode: null, summary: `aborted（頼めなかった: ${String((e as Error)?.message ?? e)}）`, endedAt: now });
      return { waiting: `job#${tried.id}（頼めなかった。頼み直しを待つ）` };
    }
  }
  return "none";
};

/**
 * The newest release of a public copy's clone, for 動いている版: `ahead` is the commits counted from what runs (from
 * HEAD when nothing is managed; null when they cannot be counted, as from an update source), `newer` whether it is newer
 * than what runs. Reads the tags already fetched (the interval check fetches), so it makes no network call. Null for a
 * clone with no tag. A development origin's checkout answers the same way: its newest tag is the one the tag CI judges
 * before it is brought in.
 */
export const latestRelease = async (sc: Pick<ServerContext, "latestOfSource" | "git" | "cfg">, current: string | null, source?: string | null): Promise<{ tag: string; sha: string; ahead: number | null; newer: boolean } | null> => {
  if (source) {
    const l = await sc.latestOfSource(source);
    // no git: the commits cannot be counted (`ahead` null), only whether it is newer than what runs
    // the release that runs is not offered again: sb-rescue answers `newer` from what runs, and an answer kept from before the switch is caught by the sha
    return l ? { tag: l.tag, sha: l.sha, ahead: null, newer: l.newer && l.sha !== current } : null;
  }
  const tag = (await sc.git(["tag", "-l", "v*", "--sort=-v:refname"]).catch(() => "")).split("\n")[0]?.trim();
  if (!tag) return null;
  const sha = await sc.git(["rev-list", "-n", "1", tag]);
  const ahead = await sc.git(["rev-list", "--count", `${current ?? "HEAD"}..${sha}`]).then(Number, () => null);
  return { tag, sha, ahead, newer: ahead !== null && ahead > 0 };
};

/** The check of the newest version, as `GET /api/daemon/release` shows it: `kind` is what `origin.check` says is checked before a promotion. */
export type ReleaseCheck = { kind: "tag-ci" | "diff-review"; state: "none" | "running" | "ok" | "concern" | "failed"; reason: string | null; findings: Array<{ path: string; why: string }>; link: string | null; at: number | null };

/**
 * The check of `latest` (the newest version), read only: the tag CI's result from the app's own job records (`tagCiOf`),
 * or a running tag CI job, or the check of its diff (`releaseReviewFor`), by `origin.check`. It never asks for a job
 * (`tagCi` does that, from the promotion), so a GET leaves the records as they were.
 */
export function releaseCheckOf(sc: Pick<ServerContext, "db" | "metaWorkspace" | "releaseReviewFor">, origin: ReleaseOrigin, latest: { tag: string; sha: string }): ReleaseCheck {
  if (origin.check === "diff-review") {
    const r = sc.releaseReviewFor(latest);
    return { kind: "diff-review", state: r?.state ?? "none", reason: r?.reason ?? null, findings: r?.findings ?? [], link: null, at: r?.at ?? null };
  }
  const meta = sc.metaWorkspace();
  const repo = meta ? repoKeyOf(meta.path, meta) : "";
  const jobs = sc.db.tagCiJobsOf(repo, latest.sha);
  const judged = [...jobs].reverse().find((j) => j.result?.tagCi);
  const result = tagCiOf(jobs);
  if (judged && result !== "none") {
    const at = judged.endedAt ?? judged.startedAt;
    return { kind: "tag-ci", state: result === "pass" ? "ok" : "failed", reason: result === "pass" ? null : judged.summary, findings: [], link: `/api/jobs/${judged.id}`, at };
  }
  const running = sc.db.tagCiRunning(repo, APP_JOB_TASK);
  if (running) return { kind: "tag-ci", state: "running", reason: null, findings: [], link: `/api/jobs/${running.id}`, at: running.startedAt };
  return { kind: "tag-ci", state: "none", reason: null, findings: [], link: null, at: null };
}

export const latestOfSource = async (sc: Pick<ServerContext, "sourceLatest" | "askRescue" | "opts">, source: string): Promise<{ tag: string; sha: string; newer: boolean } | null> => {
  // kept 10 minutes with a value, 5 with none; only startServer's option shortens it
  const keepMs = sc.opts.sourceLatestKeepMs ?? (sc.sourceLatest?.value ? 10 * 60_000 : 5 * 60_000);
  if (sc.sourceLatest?.source === source && Date.now() - sc.sourceLatest.at < keepMs) return sc.sourceLatest.value;
  const value = await sc.askRescue("/api/latest-release").then(async (r) => (r.ok ? ((await r.json()) as { tag: string; sha: string; newer: boolean }) : null), () => null);
  sc.sourceLatest = { source, at: Date.now(), value };
  return value;
};

/** Before picking: bring the app up to the newest tag, or hold everything while that tag failed to start. */
export const promotionFirst = async (sc: Pick<ServerContext, "releaseStatus" | "latestOfSource" | "git" | "cfg" | "releaseReviewFor" | "drainBusy" | "db" | "settings" | "requestPromote" | "reviewStartFailed" | "REVIEW_RETRY_MS" | "startReleaseReview" | "heldSince" | "promotionHold" | "drainHold" | "setDrain" | "promotionDrain" | "promotionAsked" | "opts" | "backlog" | "tagCi" | "watchAsked" | "bundlePromotionHold" | "updatePressed">, meta: Workspace, { report, by }: { report: boolean; by: "check" | "backlog-next" | "idle" }): Promise<string | null> => {
  const status = await sc.releaseStatus();
  if (!status.managed) return null;
  // an update source (sb-rescue builds from tarballs, no git): the newest release comes from it, and it is a public copy by being the source
  const source = (status as ReleaseState).source ?? null;
  const latest = source ? await sc.latestOfSource(source) : await latestTag(sc.git).catch(() => null);
  // a newest release that cannot be read this time says nothing new about a tag held for room: its hold and notice stay
  if (!latest && sc.promotionHold?.disk) return null;
  const current = (status as ReleaseState).current;
  // exit 0 = the tag's commit is an ancestor of what runs (git throws on any other exit). From a source (no history) sb-rescue
  // compares the tags: one that is not above what runs counts as in it, so nothing goes down a version by itself
  const latestInCurrent = !!latest && !!current && latest.sha !== current && (source ? !(latest as { newer?: boolean }).newer : await sc.git(["merge-base", "--is-ancestor", latest.sha, current]).then(() => true, () => false));
  // a public copy's clone checks the tag's diff first: the check is the Task of origin release-review titled with the tag
  const publicCopy = !!latest && (await releaseOrigin(sc, source ?? null)).check === "diff-review";
  let review: ReleaseReview | "start" | undefined;
  if (publicCopy) {
    review = sc.releaseReviewFor(latest!) ?? "start";
  }
  // a development origin: a tag is brought in by itself only on its tag CI's result (a public copy has the check of the diff instead)
  const auto = sc.settings().release.auto;
  // the press belongs to the tag it was made for: a newer tag, or the tag's commit running already, ends it
  // (a newest tag that could not be read this time does not end it: the read is asked again on the next firing)
  // (read before the tag CI is asked: a press makes its tag CI asked for, whatever `auto` says)
  if (sc.updatePressed && latest && (sc.updatePressed.tag !== latest.tag || sc.updatePressed.sha !== latest.sha || latest.sha === current || latestInCurrent)) sc.updatePressed = null;
  const pressed = sc.updatePressed && !sc.updatePressed.stopped ? { tag: sc.updatePressed.tag, sha: sc.updatePressed.sha } : undefined;
  // the tag CI is asked for by the setting `promote`, and by a press at any setting (`review` asks it too, and never promotes on it)
  const ci = latest && !publicCopy && (auto !== "off" || !!pressed) && latest.sha !== current && !latestInCurrent ? await sc.tagCi(latest.tag, latest.sha) : undefined;
  // the pressed tag's CI failed: the press stops here, and only the dialog's button goes on (as a concern stops it below)
  if (pressed && ci === "fail" && sc.updatePressed?.tag === pressed.tag && sc.updatePressed.sha === pressed.sha) sc.updatePressed = { ...sc.updatePressed, stopped: "failed" };
  sc.drainHold(); // time is applied before the next state is made from it
  // a restart asked for by hand that is still on its way: its hold is not this check's to change
  const foreign = askedInFlight(sc.promotionDrain, !!(status as RescueStatus).busy, Date.now(), 2 * askedPollMs(sc));
  const settle = (tag: string | null, mode: Parameters<typeof nextDrain>[2]) => { if (!foreign) sc.setDrain(nextDrain(sc.promotionDrain, tag, mode, Date.now())); };
  // counted after the last await before each decision: a Task that ends while git runs either counts as ended here or finds the hold set
  const decide = (needsRestart = false) => promotionStep({ status: status as ReleaseState, latest, busyTasks: sc.drainBusy(), latestInCurrent, review, auto, pressed, needsRestart, bundle: sc.bundlePromotionHold(), ci, requireCi: sc.settings().release.tagCi });
  const send = async (p: Extract<PromotionStep, { action: "promote" }>): Promise<{ status: number; restart: boolean; heavy: boolean; error: string; files: string[]; fileCount: number }> => {
    try {
      const r = await (source ? sc.requestPromote(p.tag, p.sha, !!p.ifNoRestart) : sc.requestPromote(p.sha, undefined, !!p.ifNoRestart));
      return { status: r.status, restart: (r.body as { restart?: unknown }).restart === true, heavy: (r.body as { heavy?: unknown }).heavy === true, error: JSON.stringify(r.body), ...refusedFiles(r.body) };
    } catch (e) {
      return { status: 0, restart: false, heavy: false, error: String((e as Error).message ?? e), files: [], fileCount: 0 };
    }
  };
  // A request that restarts: new starts are held from the count (no await between `decide` and here) until the restart, so
  // no turn begins in between; a request sb-rescue did not take puts back what was there.
  const askRestart = async (p: Extract<PromotionStep, { action: "promote" }>) => {
    const before = sc.promotionDrain;
    const mine = foreign ? null : nextDrain(before, p.tag, "asked", Date.now());
    if (mine) sc.setDrain(mine);
    let a: Awaited<ReturnType<typeof send>> | null = null;
    try {
      a = await send(p);
      return a;
    } finally {
      if (a?.status !== 202 && mine && sc.promotionDrain === mine) sc.setDrain(nextDrain(before, p.tag, "keep", Date.now()));
      if (sc.promotionDrain?.state === "asked") sc.watchAsked();
    }
  };
  // what this decision was is kept for the operator (promotion_decisions): it is not read by any decision, and a record that cannot be written changes nothing
  const keep = (kind: PromotionDecisionKind, tag: string, sha: string, reason: string, files: { files: string[]; fileCount: number } = { files: [], fileCount: 0 }) => {
    try {
      sc.db.recordPromotionDecision({ sha, tag, kind, tasks: sc.drainBusy(), reason: reason.slice(0, REASON_CHARS), ...files });
    } catch (e) {
      console.error(`[promotion] the ${kind} decision for ${tag} could not be recorded: ${String((e as Error)?.message ?? e)}`);
    }
  };
  let step = decide();
  let answer: Awaited<ReturnType<typeof send>> | null = null;
  let refused = false;
  if (step.action === "promote" && step.ifNoRestart) {
    answer = await send(step);
    if (answer.status === 202) keep("no-restart", step.tag, step.sha, `${step.tag} の昇格を依頼（Task を切らない切り替え）`);
    // asked as a switch that keeps the Tasks, and this release needs a restart: decided again — it waits for the Tasks, or goes in now when none is left
    if (answer.status === 409 && answer.restart) {
      refused = true;
      keep("refused", step.tag, step.sha, answer.error, answer);
      step = decide(true);
      answer = null;
    }
  }
  if (step.action === "promote" && !step.ifNoRestart) answer = await askRestart(step);
  const accepted = answer?.status === 202;
  // the check of the pressed tag ended without clearing it: the press is stopped, and only the dialog's button goes on from here
  // The check is read again here, after the awaits above: a press made meanwhile has started a new check, and the old
  // result must not stop it. A check that could not finish but waits to resume (a usage limit) has not ended yet.
  const ended = pressed && sc.updatePressed && !sc.updatePressed.stopped && step.action === "wait" && step.review && latest ? sc.releaseReviewFor(latest) : null;
  if (ended && sc.updatePressed && (ended.state === "concern" || (ended.state === "failed" && sc.db.getTask(ended.taskId)?.resumeAt == null))) sc.updatePressed = { ...sc.updatePressed, stopped: ended.state };
  if (accepted && pressed) sc.updatePressed = null;
  if (!refused && step.action === "wait" && step.drain) keep("waited", latest!.tag, latest!.sha, step.reason);
  // the drain after this decision (a restart that was asked for has set its own above); no await since the last count
  if (step.action === "pick") settle(null, "done");
  else if (step.action === "review") settle(latest!.tag, "off");
  else if (step.action === "wait") settle(latest!.tag, step.drain ? "drain" : step.failed ? "done" : step.review || step.ci || step.ciWait || step.bundle || step.diskShort ? "off" : "keep");
  else if (step.ifNoRestart) settle(latest!.tag, accepted ? "done" : "keep");
  let reviewNote: string | null = null;
  if (step.action === "review") {
    // from a source a start that failed (GitHub not answering, a moved tag) is tried again only after a while, as each
    // try spends GitHub's unauthenticated calls; the re-check on the screen is not held back
    const key = `${latest!.tag}@${latest!.sha}`;
    const failed = source ? sc.reviewStartFailed.get(key) : undefined;
    if (failed !== undefined && Date.now() - failed.at < sc.REVIEW_RETRY_MS) {
      // the first reason stays while it waits (it already names the tag)
      reviewNote = `${failed.reason}。${new Date(failed.at + sc.REVIEW_RETRY_MS).toLocaleTimeString("ja-JP")} ごろにまた試す`;
    } else {
      reviewNote = await sc.startReleaseReview(latest!.tag, latest!.sha, current!, source);
      if (source && reviewNote) sc.reviewStartFailed.set(key, { at: Date.now(), reason: reviewNote });
      else sc.reviewStartFailed.delete(key);
    }
  }
  const heldTag = step.action === "wait" ? (step.failed?.tag ?? latest!.tag) : step.action === "review" ? latest!.tag : null;
  if (heldTag === null) sc.heldSince = null;
  else if (sc.heldSince?.tag !== heldTag) sc.heldSince = { tag: heldTag, at: Date.now() };
  sc.promotionHold = step.action === "wait" ? { tag: heldTag!, failed: !!step.failed, tasks: !!step.drain, ...(step.ci ? { ci: true } : {}), ...(step.ciWait ? { ciWait: true } : {}), ...(step.diskShort ? { disk: true, ...(step.diskShort.retry ? {} : { diskManual: true }) } : {}), reason: step.reason, since: sc.heldSince!.at } : step.action === "review" ? { tag: heldTag!, failed: false, tasks: false, reason: reviewNote ?? `${latest!.tag} の差分を確認中`, since: sc.heldSince!.at } : null;
  if (step.action === "pick") return null;
  // a check started, running, or not ok is not a failure of the version: the backlog goes on while it holds (hold.reason shows it)
  // nor is a tag held for room on the disk: it is not a failed version (told by `diskNote`, which says whether the room coming back brings it in)
  // nor is a tag CI that failed or has no result yet: what runs is the version before it (the hold is told in 判断待ち: `tagCiNote`)
  if (step.action === "review" || (step.action === "wait" && (step.review || step.ci || step.ciWait || step.diskShort))) return null;
  if (step.action === "promote") {
    const asked = { tag: step.tag, sha: step.sha, at: Date.now(), by };
    if (accepted) { sc.promotionAsked = asked; return `${step.tag} の昇格を依頼${step.ifNoRestart ? "（Task を切らない切り替え）" : ""}`; }
    sc.promotionAsked = { ...asked, error: answer!.error };
    // asked under running Tasks, and sb-rescue builds only inside a heavy-process slot: none was free (the next check asks again)
    if (answer!.status === 409 && answer!.heavy) return `${step.tag} の昇格（Task を切らない切り替え）は、重い処理の枠が空くまでビルドしない: ${answer!.error}`;
    return `${step.tag} の昇格を依頼できない: ${answer!.error}`;
  }
  if (step.failed && !report) return step.reason; // the interval check does not write 判断待ち (an origin that is only followed takes no comments)
  if (step.failed) {
    const subject = await sc.git(["log", "-1", "--format=%s", step.failed.sha]).catch(() => "");
    const source = sc.db.getWorkspaceBacklogSource(meta.id);
    const pbi = source ? await reportPromoteFailure(sc.db, source, sc.opts.gh, meta.path, { ...step.failed, subject, rescueUrl: sc.cfg.rescuePageUrl }).catch(() => null) : null;
    if (pbi) sc.backlog.send(meta);
    return `${step.reason}${pbi ? `（判断待ち: #${pbi}）` : ""}`;
  }
  return step.reason;
};

export const askPromotion = (sc: Pick<ServerContext, "promotionAsking" | "promotionHold" | "askPromotion" | "metaWorkspace" | "promotionFirst">, by: "check" | "backlog-next" | "idle"): Promise<string | null> => {
  const report = by !== "check";
  if (sc.promotionAsking) {
    if (!report || sc.promotionAsking.report) return sc.promotionAsking.asking;
    return sc.promotionAsking.asking.then((why) => (sc.promotionHold?.failed ? sc.askPromotion(by) : why));
  }
  const meta = sc.metaWorkspace();
  if (!meta) return Promise.resolve(null);
  const asking = sc.promotionFirst(meta, { report, by }).finally(() => { if (sc.promotionAsking?.asking === asking) sc.promotionAsking = null; });
  sc.promotionAsking = { asking, report };
  return asking;
};

/**
 * A promotion held only by Tasks is asked for at the first moment no Task would be cut (no turn under way or stopped on
 * an approval, no background job), not at the next firing. When that ask could not decide (sb-rescue did not answer)
 * or was not taken while new starts are still held, it is tried again shortly: nothing runs and nothing may start, so
 * no later turn's end would come to try it.
 */
export const promoteWhenIdle = (sc: Pick<ServerContext, "promotionHold" | "promotionAsking" | "drainBusy" | "metaWorkspace" | "askPromotion" | "scheduler" | "promotionDrain" | "idleRetry" | "opts" | "stopped" | "promoteWhenIdle">) => {
  // a hold for room on the disk is not one a Task ending changes: the interval check asks once the room is back
  if (!sc.promotionHold || sc.promotionHold.failed || sc.promotionHold.disk || sc.drainBusy() > 0) return;
  if (!sc.metaWorkspace()) return;
  // the ask under way is already waited for from here: another Task ending meanwhile adds no second line and no second retry
  if (sc.promotionAsking?.whenIdle) return;
  const was = sc.promotionHold; // stays while the ask is under way: the screen and 判断待ち read it
  const after = () => {
    const d = sc.promotionDrain;
    // the same hold = nothing was decided; none = the promotion was asked for, and the drain says whether it was not taken; a new hold = decided to wait
    if (sc.stopped || (sc.promotionHold && sc.promotionHold !== was) || !(d?.state === "drain" && d.lifted === undefined) || sc.idleRetry) return;
    sc.promotionHold = was;
    sc.idleRetry = setTimeout(() => { sc.idleRetry = null; if (!sc.stopped) sc.promoteWhenIdle(); }, sc.opts.promotionIdleRetryMs ?? 10_000);
    sc.idleRetry.unref();
  };
  const asked = sc.askPromotion("idle");
  if (sc.promotionAsking) sc.promotionAsking.whenIdle = true;
  void asked.then((why) => { if (why) sc.scheduler.note(`バックログを進める: Task が空いたので ${why}`); }, () => undefined).then(after);
};

export const armPromotionCheck = (sc: Pick<ServerContext, "cfg" | "promotionTimer" | "opts" | "settings" | "nextPromotionCheckAt" | "armPromotionCheck" | "askPromotion" | "lastCheck" | "scheduler" | "updatePressed" | "stopped">) => {
  if (!sc.cfg.rescueUrl || isWorkMachine(sc.cfg)) return;
  if (sc.promotionTimer) clearTimeout(sc.promotionTimer);
  // `off` starts no interval check, but a pressed version that is still to go in keeps it: its retries come from this check
  const pressed = !!sc.updatePressed && !sc.updatePressed.stopped;
  if (sc.settings().release.auto === "off" && !pressed) { sc.promotionTimer = null; sc.nextPromotionCheckAt = null; return; }
  const ms = sc.opts.promotionCheckMs ?? sc.settings().release.checkMinutes * 60_000;
  sc.nextPromotionCheckAt = Date.now() + ms;
  sc.promotionTimer = setTimeout(() => {
    sc.armPromotionCheck();
    // set again once the check is done: the check may promote or clear the pressed version, and then `off` must end the timer
    void sc.askPromotion("check").then((why) => {
      if (why === sc.lastCheck) return;
      sc.lastCheck = why;
      if (why) sc.scheduler.note(`最新のタグの確認: ${why}`);
    }, () => undefined).finally(() => { if (!sc.stopped) sc.armPromotionCheck(); }); // not after a stop: the database is closed by then
  }, ms);
  sc.promotionTimer.unref();
};

// a schedule that waits for its runner's login is left out: its past time would keep the host up for as long as it waits
export const nextWakeAt = (sc: Pick<ServerContext, "db" | "savedAutoResume" | "scheduler">) => nextWakeFrom(sc.db.listTasksWithResume().map((t) => ({ resumeAt: t.resumeAt ?? null, auto: sc.savedAutoResume(t.runner) })), sc.db.listSchedules().filter((s) => !sc.scheduler.heldForLogin(s)));

export function setupPromotion(sc: Pick<ServerContextInit, "askedWatch" | "idleRetry" | "promotionHold" | "heldSince" | "promotionAsked" | "updatePressed" | "tasks" | "releaseReviewEnded" | "reviewStartFailed" | "REVIEW_RETRY_MS" | "sourceLatest" | "rechecking" | "releaseKnown" | "promotionAsking" | "promoteWhenIdle">): void {
  /**
   * Why the last promotionFirst held the newest tag: Tasks running (asked again once they end) or a tag that
   * failed. Memory only: a restart forgets it and the next firing makes it again. `GET /api/daemon/release` shows it.
   * That it waited is kept in `promotion_decisions`.
   * `since`: when it began to hold that tag, kept while the same tag is held (a promotion that was asked for and not
   * taken clears the hold until promoteWhenIdle puts it back, so the first sight is kept apart in `heldSince`).
   */
  sc.promotionHold = null;
  sc.heldSince = null;
  sc.askedWatch = null;
  sc.idleRetry = null;
  /**
   * The last promotion this daemon asked sb-rescue for — or why it could not ask. Memory only, like promotionHold (what was decided is also kept in `promotion_decisions`):
   * a promotion restarts the daemon, and sb-rescue's `history` has the result after that. `GET /api/daemon/release` shows it.
   */
  sc.promotionAsked = null;
  sc.updatePressed = null;
  sc.tasks.onTurnEnd(sc.releaseReviewEnded);
  sc.tasks.onTaskEnd(sc.releaseReviewEnded);
  /**
   * The newest release of an update source, from sb-rescue (`GET /api/latest-release`: one or two calls to GitHub's
   * unauthenticated API, 60 an hour). Kept 10 minutes (a failure 5 minutes) so the interval check, the firings and the
   * screen's polling together stay well under that. Null = could not be told.
   */
  /** From an update source: when a start of the check of `<tag>@<sha>` last failed and why, and how long until it is tried again. */
  sc.reviewStartFailed = new Map<string, { at: number; reason: string }>();
  sc.REVIEW_RETRY_MS = 10 * 60_000;
  sc.sourceLatest = null;
  sc.rechecking = false;
  /**
   * Whether a merge commit is in the release that runs, for the `（リリース）` prerequisites: only Switchboard's own
   * workspace (meta) under sb-rescue can tell — `git merge-base --is-ancestor <oid> <current>`, once per commit while
   * `current` stays; anything else answers null (cannot tell, so not met), a commit the checkout does not have too. The commits asked about are the ones the
   * stored prerequisites name.
   */
  sc.releaseKnown = null;
  /**
   * The one way to ask for the newest tag: the backlog-next firing, a Task ending and the interval check come
   * here, and while one asks, the others get its answer, so the same tag is not asked for twice. Only the check does not
   * report a failed tag as ## 判断待ち; a caller that reports and joined a check asks once more when that check found a
   * failed tag (a failed tag is never promoted, so asking again cannot ask /api/promote twice).
   */
  sc.promotionAsking = null;
  sc.tasks.onTurnEnd(sc.promoteWhenIdle);
  sc.tasks.onTaskEnd(sc.promoteWhenIdle);
  sc.tasks.onBackgroundEmpty(sc.promoteWhenIdle);
}

export function setupPromotionCheck(sc: Pick<ServerContextInit, "lastCheck" | "promotionTimer" | "nextPromotionCheckAt" | "armPromotionCheck">): void {
  // Under sb-rescue the newest tag is read on an interval (`settings.release.checkMinutes`) with no schedule registered.
  // The interval is read each time the timer is set, and a saved change sets it again. The result is
  // noted only when it differs from the last check's: a Task that runs for hours does not add the same line every time.
  sc.lastCheck = undefined;
  sc.promotionTimer = null;
  sc.nextPromotionCheckAt = null;
  sc.armPromotionCheck();
}
