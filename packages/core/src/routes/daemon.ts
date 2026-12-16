import { isSupervised, restartArgv } from "../selfdev.ts";
import { latestTag, type ReleaseState } from "../promotion.ts";
import type { Routes, ServerContext } from "../server/context.ts";
import { hostToolsOf } from "../server/host-tools.ts";
import { beginRestart } from "../server/helpers.ts";
import { releaseOrigin, versionNamesOf, type ReleaseOrigin } from "../release-origin.ts";

/**
 * The check by hand of a development origin: the newest tag's CI is asked for, as the promotion asks it (the app's own tag CI
 * job). `promote` (この版に更新) presses the tag: it goes in once its CI passes, and a failed CI stops the press.
 */
async function checkByTagCi(sc: Pick<ServerContext, "releaseCheckOf" | "rechecking" | "tagCi" | "updatePressed" | "askPromotion" | "armPromotionCheck" | "bad" | "json">, origin: ReleaseOrigin, latest: { tag: string; sha: string; newer: boolean } | null, promote: boolean): Promise<Response> {
  // nothing newer to check: the answer names the newest tag it read, and asks for nothing
  if (!latest || !latest.newer) return sc.json({ started: null, tag: latest?.tag ?? null });
  const check = sc.releaseCheckOf(origin, latest);
  if (check.state === "ok") return promote ? sc.bad("この版は確認済みです。「この版に更新」から", 409) : sc.json({ started: null, tag: latest.tag });
  if (check.state === "running" || sc.rechecking) return sc.bad(`${latest.tag} のタグの CI を確認中です`, 409);
  if (check.state === "failed") return sc.bad(`${latest.tag} のタグの CI が失敗しています。上げるのは「この版に更新」で理由を読んでから`, 409);
  sc.rechecking = true;
  try {
    const r = await sc.tagCi(latest.tag, latest.sha);
    // a result instead of a job: the commit was judged meanwhile, or this daemon asks for no job (a candidate, or no meta workspace)
    if (typeof r === "string") return sc.bad(r === "none" ? `${latest.tag} のタグの CI の仕事をこのデーモンからは頼めない` : `${latest.tag} のタグの CI は判定済みです（${r === "pass" ? "通った" : "失敗"}）`, 409);
    if (promote) { sc.updatePressed = { tag: latest.tag, sha: latest.sha, at: Date.now() }; sc.armPromotionCheck(); } // under `off` a pressed version keeps the interval check going
    await sc.askPromotion("idle").catch(() => undefined); // the hold now says the CI is running
    return sc.json({ started: "tag-ci", tag: latest.tag }, 202);
  } finally {
    sc.rechecking = false;
  }
}

/** The routes under /api/daemon. */
export function daemonRoutes(sc: Pick<ServerContext, "callingTask" | "strong" | "readJson" | "restarting" | "bad" | "db" | "selfdev" | "logOp" | "opts" | "json" | "broadcast" | "performRestart" | "releaseStatus" | "latestRelease" | "git" | "releaseReviewFor" | "releaseCheckOf" | "cfg" | "busyTasks" | "promotionAsked" | "updatePressed" | "promotionHold" | "drainBusy" | "drainView" | "nextPromotionCheckAt" | "rechecking" | "tasks" | "startReleaseReview" | "askPromotion" | "armPromotionCheck" | "latestOfSource" | "sourceLatest" | "tagCi" | "UPSTREAM_FAILED" | "clientOf" | "requestPromote" | "holdForRestart">): Routes {
  return {
    // Restart the daemon on the current code. Gate: no task running/waiting, no check in flight, and a *current*
    // passing check run for the task — `force: true` skips the gates. Under scripts/dev.ts the daemon exits with
    // RESTART_EXIT_CODE and the supervisor respawns it; standalone it spawns a detached replacement, waits for it
    // to serve /api/health, and comes back up on the old code if that never happens.
    "/api/daemon/restart": {
      POST: sc.strong(async (req, srv) => {
        const body = await sc.readJson(req, (x) => x as { taskId?: string; force?: boolean });
        if (sc.restarting) return sc.bad("already restarting", 409);
        const gate = () => {
          const busy = sc.db.listWorkingTasks("gate");
          if (busy.length) return `${busy.length} task(s) still running; wait or force`;
          if (sc.selfdev.isRunning()) return "checks are still running; wait or force";
          return null;
        };
        if (!body.force) {
          const why = gate();
          if (why) return sc.bad(why, 409);
          if (!body.taskId) return sc.bad("taskId required (the task whose checks vouch for this tree), or force", 400);
          const run = sc.selfdev.last(body.taskId);
          if (!run) return sc.bad("run the checks first", 409);
          if (!sc.selfdev.isCurrent(run)) return sc.bad("the tree changed since these checks ran; run them again", 409);
          if (!run.ok) return sc.bad(`checks failed (${run.results.filter((r) => !r.ok).map((r) => r.summary).join("; ")}); fix or force`, 409);
        }
        let argv: string[];
        try {
          argv = restartArgv();
        } catch (e) {
          return sc.bad(String((e as Error).message ?? e), 500);
        }
        const supervised = isSupervised();
        sc.logOp(req, srv, "daemon.restart", body.taskId ? { task: body.taskId } : {});
        if (sc.opts.dryRunRestart) return sc.json({ restarting: false, supervised, argv });
        beginRestart(sc, argv, supervised, !!body.force);
        return sc.json({ restarting: true, supervised, argv }, 202);
      }),
    },
    // Releases. Under sb-rescue the daemon runs from an immutable release, so new code arrives by promoting
    // a commit, and sb-rescue does all of it (candidate check, switch, automatic rollback). The daemon only relays:
    // it cannot be trusted to judge or survive its own replacement.
    "/api/daemon/release": async () => {
      const s = await sc.releaseStatus();
      if (!s.managed) return sc.json({ ...s, latestRelease: await sc.latestRelease(null).catch(() => null), origin: await releaseOrigin(sc, null) });
      try {
        // `ahead`: commits in HEAD that the running version lacks — 0 when HEAD is the running version or inside it;
        // null when it cannot be counted (the running version is not in this checkout, git failed).
        // `behind` is its pair: commits in the running version that HEAD lacks. > 0 with `ahead` 0 = HEAD is an ancestor of what
        // runs (the checkout does not follow the tag), so "up to date" and promoting HEAD would be wrong.
        // from an update source the running version is an unpacked tarball (no .git, maybe no git): there is no checkout, so
        // the running version stands for HEAD (nothing ahead or behind) and the panel shows no HEAD line beside a newer release
        const [head, dirty, headSubject, ahead, behind] = s.source ? [s.current, "", null, 0, 0] : await Promise.all([
          sc.git(["rev-parse", "HEAD"]), sc.git(["status", "--porcelain"]), sc.git(["log", "-1", "--format=%s", "HEAD"]),
          s.current ? sc.git(["rev-list", "--count", `${s.current}..HEAD`]).then(Number, () => null) : Promise.resolve(null),
          s.current ? sc.git(["rev-list", "--count", `HEAD..${s.current}`]).then(Number, () => null) : Promise.resolve(null),
        ]);
        // the newest version from the update source (on every origin), and the check of its diff (`review`, null unless the origin checks a diff)
        const latest = await sc.latestRelease(s.current, s.source).catch(() => null);
        const review = latest ? sc.releaseReviewFor(latest) : null;
        // where the update comes from (checkout or Release, and what is checked before a promotion); one answer, decided in release-origin.ts
        const origin = await releaseOrigin(sc, s.source ?? null);
        // the check of the newest version (the tag CI's record or the diff's check); read only, a GET asks for no job
        const check = latest ? sc.releaseCheckOf(origin, latest) : null;
        // the version names of the commits shown (the running one, the one before, HEAD and the history): sb-rescue's release tags first, then git for a checkout
        const tags = new Map((s.releases ?? []).flatMap((r) => (r.tag ? [[r.sha, r.tag] as const] : [])));
        const shown = [...new Set([s.current, s.running, s.previous, head, ...s.history.flatMap((h) => [h.from, h.to])].filter((x): x is string => !!x))];
        const names = await versionNamesOf(sc.git, shown, tags, origin.via);
        const currentName = s.current ? names[s.current] ?? null : null;
        return sc.json({ managed: true, origin, currentName, names, latestRelease: latest, review, check, rescuePage: sc.cfg.rescuePageUrl, head, headSubject, ahead, behind, busyTasks: sc.busyTasks(), dirty: dirty !== "", current: s.current, running: s.running ?? null, previous: s.previous, state: s.state, busy: s.busy, lastError: s.lastError ?? null, history: s.history.slice(0, 5), ...hostToolsOf(sc, s), lastRebuild: s.lastRebuild ?? null, asked: sc.promotionAsked, pressed: sc.updatePressed, hold: sc.promotionHold ? { ...sc.promotionHold, busyTasks: sc.drainBusy() } : null, drain: sc.drainView(), nextCheckAt: sc.nextPromotionCheckAt });
      } catch (e) {
        return sc.json({ managed: false, error: `sb-rescue did not answer at ${sc.cfg.rescueUrl}: ${String((e as Error).message ?? e)}` });
      }
    },
    // Check the newest release's diff again after it could not be checked or found a concern, or check a version never
    // checked. With `promote: true` (the person's 確かめて更新する) the tag is promoted once this check finds it ok, and only
    // then — the same callers as `/api/daemon/promote` may send it, and it never skips the check. Promoting a version whose
    // check found a concern or could not be made stays `/api/daemon/promote`, behind the dialog on the screen.
    "/api/daemon/release/review": {
      POST: sc.strong(async (req) => {
        // `promote`: the person's 確かめて更新する — the check, and the promotion of this tag once the check finds it ok
        const body = await sc.readJson(req, (x) => ({ promote: (x as { promote?: unknown } | null)?.promote === true }));
        const s = await sc.releaseStatus();
        if (!s.managed) return sc.bad("this daemon does not run from a release (start it with sb-rescue)", 409);
        // the newest version is read again first: an update source is asked again (not its cache), a checkout fetches its tags
        const origin = await releaseOrigin(sc, s.source ?? null);
        if (s.source) sc.sourceLatest = null;
        else await latestTag(sc.git).catch(() => null);
        const latest = await sc.latestRelease(s.current, s.source).catch(() => null);
        if (origin.check === "tag-ci") return checkByTagCi(sc, origin, latest, body.promote);
        if (!latest) return sc.bad("this clone has no public release to check", 409);
        const review = sc.releaseReviewFor(latest);
        if (body.promote && review?.state === "ok") return sc.bad("この版は確認済みです。「この版に更新」から", 409);
        if (review?.state === "running" || sc.rechecking) return sc.bad(`${latest.tag} の差分を確認中です`, 409);
        // never checked (the automatic check is switched off, or has not come yet), or checked and not cleared
        if (review ? review.state !== "failed" && review.state !== "concern" : !latest.newer) return sc.bad(`${latest.tag} は確かめ直す状態ではありません`, 409);
        sc.rechecking = true;
        try {
          // the old check waiting to resume (a usage limit) is superseded: it shares the folder, and its end would remove the new one's
          if (review?.state === "failed") { const old = sc.db.getTask(review.taskId); if (old?.resumeAt != null) sc.tasks.setResumeAt(old.id, null); }
          const why = await sc.startReleaseReview(latest.tag, latest.sha, s.current!, s.source);
          if (why) return sc.bad(why, 500);
          sc.promotionHold = null;
          sc.updatePressed = body.promote ? { tag: latest.tag, sha: latest.sha, at: Date.now() } : null;
          sc.armPromotionCheck(); // the pressed version keeps the interval check going under `off`; a check without a press drops it
          await sc.askPromotion("idle").catch(() => undefined); // the hold now says the check is running
          return sc.json({ started: "review", tag: latest.tag }, 202);
        } finally {
          sc.rechecking = false;
        }
      }),
    },
    "/api/daemon/promote": {
      POST: sc.strong(async (req, srv) => {
        if (!sc.cfg.rescueUrl) return sc.bad("this daemon does not run from a release (start it with sb-rescue)", 409);
        // The Task that asks (scripts/promote.ts) accepts being cut itself: it is left out of the count when the request
        // proves it is that Task's (`callingTask`), and every other Task still counts. A Task named in the body is not
        // left out: a request without the proof counts every Task.
        // `force`: the person's 待たずに昇格する, the one way a running or waiting Task is cut for a promotion.
        const body = await sc.readJson(req, (x) => x as { commit?: string; force?: boolean });
        const asking = sc.callingTask(req, srv);
        const busy = sc.db.listWorkingTasks("gate").filter((t) => t.id !== asking);
        if (busy.length && !body.force) return sc.json({ error: `${busy.length} task(s) still running or waiting; a promotion restarts the daemon — wait or force`, busy: busy.map((t) => ({ id: t.id, title: t.title, status: t.status })) }, 409);
        // counted and held with no await in between: nothing new starts from here until the restart, or until sb-rescue says no
        const held = sc.holdForRestart(body.commit?.slice(0, 12) ?? "HEAD");
        let taken = false;
        try {
          // an update source builds by tag: the newest release (named by its tag or its commit) is asked for with the commit that was seen
          const source = await sc.releaseStatus().then((s) => (s.managed ? (s as ReleaseState).source ?? null : null));
          const newest = source ? await sc.latestOfSource(source) : null;
          if (source && !newest) return sc.bad(`${source} の最新のリリースを確かめられない`, sc.UPSTREAM_FAILED);
          if (source && body.commit !== undefined && body.commit !== newest!.tag && body.commit !== newest!.sha) return sc.bad(`更新元から昇格できるのは最新のリリース ${newest!.tag} だけです`, 409);
          const commit = source ? newest!.sha : body.commit ?? (await sc.git(["rev-parse", "HEAD"]));
          const from = sc.clientOf(req, srv);
          const r = await (source ? sc.requestPromote(newest!.tag, newest!.sha) : sc.requestPromote(commit));
          taken = r.status >= 200 && r.status < 300;
          if (taken) sc.logOp(req, srv, "daemon.promote", { detail: { commit } }, from); // sb-rescue took it
          return sc.json({ ...r.body, commit }, r.status);
        } catch (e) {
          return sc.bad(`sb-rescue did not answer at ${sc.cfg.rescueUrl}: ${String((e as Error).message ?? e)}`, sc.UPSTREAM_FAILED);
        } finally {
          held(taken);
        }
      }),
    },
  };
}
