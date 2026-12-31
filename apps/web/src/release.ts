import { t } from "./i18n.ts";
import { settings } from "./i18n/settings.ts";
import { jstClock, jstDateTime } from "./time.ts";

/** Releases: what `GET /api/daemon/release` returns under sb-rescue, and one line of its history in words. */
export interface ReleaseHistoryEntry {
  ts: number;
  action: "install" | "promote" | "rejected" | "auto-rollback" | "rollback" | "restart" | "restore-db" | "rebuild" | "promote-web";
  from: string | null;
  to: string | null;
  ok: boolean;
  reason: string;
}
/** One pinned tool of the host against the pin of the version that runs. `unreadable` = the tool gave no version, or the pin's line is not one. */
export interface HostToolRow {
  name: string;
  label: string;
  pinned: string | null;
  installed: string | null;
  state: "same" | "differs" | "unreadable";
}
/** A version's name: its release tag, or the nearest `v*` tag and how many commits past it (what `GET /api/daemon/release` names a commit with). */
export type VersionName = { tag: string } | { base: string; ahead: number };
/** Where the running version's update comes from (`releaseOrigin` in core): `repo` is the update source or the clone's origin (null = none), `via` what it is built from, `check` what is checked before a newer version goes up. */
export interface ReleaseOrigin {
  repo: string | null;
  via: "checkout" | "release";
  check: "tag-ci" | "diff-review";
}
export interface ReleaseStatus {
  managed: boolean;
  /** Where the update comes from; absent only in an answer that is not the daemon's (the not-managed fallback). */
  origin?: ReleaseOrigin;
  /** The name of the running version (`current`); null = no name. */
  currentName?: VersionName | null;
  /** The names of the commits shown (sha → name), a commit without a name left out. */
  names?: Record<string, VersionName>;
  /** The host's pinned tools; null/absent = no 作り直す here, not under sb-rescue, or not compared yet. */
  hostTools?: HostToolRow[] | null;
  /** The daemon is still comparing the host's tools: `hostTools` is null for now, and a later read has the rows. */
  hostToolsPending?: boolean;
  /** When the host's root volume last came up new (ms); null = not in sb-rescue's history. */
  lastRebuild?: number | null;
  error?: string;
  head?: string;
  /** The subject line of HEAD's commit. */
  headSubject?: string;
  /** Commits from the running version to HEAD. 0 = there is no newer version, null = it cannot be counted. */
  ahead?: number | null;
  /** Commits in the running version that HEAD lacks. > 0 with `ahead` 0 = HEAD is behind what runs (the checkout does not follow the tag). Absent/null = not counted. */
  behind?: number | null;
  /** Tasks running or waiting: a promotion restarts the daemon under them. */
  busyTasks?: number;
  dirty?: boolean;
  current?: string | null;
  /** The version the daemon was started from. Differs from `current` after a promotion that switched without a restart. */
  running?: string | null;
  previous?: string | null;
  state?: string;
  busy?: string | null;
  /** An operation that failed outside the history (the snapshot could not be taken, …). */
  lastError?: string | null;
  history?: ReleaseHistoryEntry[];
  /** The rescue page a person opens: the host's `/rescue/` on the cloud, sb-rescue's own address on a Mac. */
  rescuePage?: string;
  /** Why the newest tag is not promoted yet: it is a tag that failed (`failed`), Tasks a restart would cut (`tasks` not false; `busyTasks` of them now), or something else that `reason` says (`tasks: false`: its diff's check, the tag CI, sb-rescue busy). */
  hold?: { tag: string; failed: boolean; reason: string; busyTasks: number; tasks?: boolean } | null;
  /** The wait before a promotion with a restart, as in the health (`PromotionDrain`). */
  drain?: PromotionDrain;
  /** The last promotion the daemon asked for, or why it could not (`error`). Memory only: gone after a restart, when `history` has the result. */
  asked?: { tag: string; sha: string; at: number; by: "check" | "backlog-next" | "idle"; error?: string } | null;
  /** The update a person pressed (確かめて更新する) for `tag`: it goes up once the check of that tag clears it. `stopped`: the check found a concern or could not be made, and the press ended. Memory only. */
  pressed?: { tag: string; sha: string; at: number; stopped?: "concern" | "failed" } | null;
  /**
   * The newest release of a public copy's clone. `newer`: it is newer than what runs. `ahead`: the commits counted
   * from what runs (from HEAD outside sb-rescue), null when they cannot be counted (a version installed from a Release has
   * no git). Null on a development origin.
   */
  latestRelease?: { tag: string; sha: string; ahead: number | null; newer: boolean } | null;
  /** The check of the newest version (`check` in core): read from the records, never asked for by a GET. Null with no newer version. */
  check?: ReleaseCheck | null;
}
/**
 * The wait before a promotion with a restart (`promotionDrain` of the health). While `tag` waits for the `tasks` Tasks a
 * restart would cut (running, stopped on an approval or a question, with background jobs), new turns and Tasks queue
 * (`queued` of them so far) until `since + limitMs`. `asked` = the restart was asked for at that time, and nothing starts
 * until it comes. `expired` = the wait went past its limit at `at`: new turns start again, no Task was cut, and the
 * promotion still waits for the `tasks` Tasks. Null = no wait.
 */
export type PromotionDrain =
  | { tag: string; since: number; limitMs: number; tasks: number; queued: number }
  | { tag: string; since: number; asked: number; queued: number }
  | { expired: { tag: string; at: number; since: number; tasks: number } }
  | null;

/**
 * The version and the state of a promotion's wait, read from the drain: `waiting` for Tasks, `asked` for the restart, or
 * `lifted` (the hold on new starts ended at its limit); null = none. The band and the backlog's line both read it here.
 */
export function drainState(d: PromotionDrain | undefined) {
  if (!d) return null;
  if ("expired" in d) return { state: "lifted" as const, ...d.expired };
  if ("asked" in d) return { state: "asked" as const, ...d };
  return { state: "waiting" as const, ...d };
}

/**
 * The band of Home and the Task screen while a promotion holds new turns back, or after that hold ended at its limit; null =
 * no band. `line` is the one row the band shows (the tag and when new turns start), short enough for a phone held upright;
 * `detail` (the Tasks it waits for, the minutes, the way to act) is the band's title and what it opens to.
 */
export function drainBanner(d: PromotionDrain | undefined, now: number): { line: string; detail: string } | null {
  const s = drainState(d);
  if (!s) return null;
  if (s.state === "lifted") return { line: t(settings.drainExpired, { tag: s.tag }), detail: t(settings.drainExpiredDetail, { n: s.tasks, minutes: Math.max(0, Math.floor((now - s.since) / 60_000)) }) };
  if (s.state === "asked") return { line: t(settings.drainAsked, { tag: s.tag }), detail: t(settings.drainAskedDetail, { tag: s.tag }) };
  return { line: t(settings.drainWaiting, { tag: s.tag }), detail: t(settings.drainWaitingDetail, { n: s.tasks, minutes: Math.max(0, Math.ceil((s.since + s.limitMs - now) / 60_000)) }) };
}

/** What `GET /api/daemon/release` says of the check of the newest version (`ReleaseCheck` in core). `kind` is what `origin.check` names; `none` = not checked yet. */
export interface ReleaseCheck {
  kind: "tag-ci" | "diff-review";
  state: "none" | "running" | "ok" | "concern" | "failed";
  reason: string | null;
  findings: Array<{ path: string; why: string }>;
  link: string | null;
  at: number | null;
}

/** The link at the top of every screen: only under sb-rescue, and only when the daemon names the page. */
export function rescueLink(r: ReleaseStatus | null): string | null {
  return r?.managed && r.rescuePage ? r.rescuePage : null;
}

export const shortSha = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : t(settings.shaNone));

/** The name without its commit: `v2.104.2`, or `v2.104.1 の 3 つ先` (a commit past a tag). */
const versionName = (name: VersionName): string => ("tag" in name ? name.tag : t(settings.versionAhead, { base: name.base, n: name.ahead }));

/** A version in words: its name and the short commit in brackets (`v2.104.2（56aa9b2）`, `v2.104.1 の 3 つ先（220c292）`); without a name, the short commit alone. */
export function versionLabel(name: VersionName | null | undefined, sha: string | null | undefined): string {
  return name ? t(settings.versionNamed, { name: versionName(name), sha: shortSha(sha) }) : shortSha(sha);
}

/** The line under 動いている版: the update source, what it is built from, and what is checked before a newer version goes up. */
export function originLine(o: ReleaseOrigin): string {
  return t(settings.origin, {
    repo: o.repo ?? t(settings.originUnknown),
    how: t(o.via === "release" ? settings.originRelease : settings.originCheckout),
    check: t(o.check === "tag-ci" ? settings.checkTagCi : settings.checkDiffReview),
  });
}

/** The line under 新しい版を見つけたとき: the check of this update source, and that the newest version shows whichever choice is saved. Without an origin (not under sb-rescue) the line stays as it was. */
export function releaseAutoHint(check: ReleaseOrigin["check"] | null | undefined): string {
  if (!check) return t(settings.releaseAutoHintNone);
  return t(settings.releaseAutoHint, { name: t(check === "tag-ci" ? settings.checkNameTagCi : settings.checkNameDiff) });
}

/** The line under the interval: under `off` the interval is not used (no check is set, unless a pressed version is still to go in); null = it is used. */
export function releaseCheckMinutesNote(auto: "promote" | "review" | "off"): string | null {
  return auto === "off" ? t(settings.releaseCheckMinutesOff) : null;
}

/** "昇格を却下: abc1234 — the candidate exited (1) …". The reason is shown as recorded: it is what the person needs to act on. */
export function describeRelease(h: ReleaseHistoryEntry, names?: Record<string, VersionName>): { text: string; ok: boolean } {
  const to = versionLabel(h.to ? names?.[h.to] : null, h.to);
  const from = versionLabel(h.from ? names?.[h.from] : null, h.from);
  const what: Record<ReleaseHistoryEntry["action"], string> = {
    install: t(settings.relInstall, { sha: to }),
    promote: h.ok ? t(settings.relPromoted, { sha: to }) : t(settings.relPromoteUnconfirmed, { sha: to }),
    rejected: t(settings.relRejected, { sha: to }),
    "auto-rollback": t(settings.relAutoRollback, { from, to }),
    rollback: t(settings.relRollback, { sha: to }),
    restart: t(settings.relRestart),
    "restore-db": t(settings.relRestoreDb),
    rebuild: t(settings.relRebuild),
    "promote-web": t(settings.relPromotedWeb, { sha: to }),
  };
  return { text: `${what[h.action] ?? h.action} — ${h.reason}`, ok: h.ok };
}

/** The core (what the daemon started from) and the Web UI with the defaults (`current`), only when they differ: a promotion that did not restart. */
export function runningParts(r: ReleaseStatus): { core: string; web: string } | null {
  return r.running && r.current && r.running !== r.current ? { core: versionLabel(r.names?.[r.running], r.running), web: versionLabel(r.currentName, r.current) } : null;
}

/**
 * The backlog screen's line. A restart that was asked for is said from the drain, as the band says it. Otherwise what is
 * not about Tasks (a failed tag, the tag CI, the disk, the diff's check, sb-rescue busy) is said from the hold, and the
 * wait for Tasks from the drain again; the hold's own count of Tasks only where there is no drain.
 */
export function promotionLine(r: ReleaseStatus | null): { text: string; link: string | null } | null {
  if (!r?.managed) return null;
  const { hold } = r;
  const drain = drainState(r.drain);
  if (drain?.state !== "asked") {
    if (hold?.failed) return { text: t(settings.holdFailed, { tag: hold.tag }), link: rescueLink(r) };
    // held by something that is not a Task: the daemon's own words say what
    if (hold?.tasks === false) return { text: hold.reason, link: null };
  }
  if (!drain) return hold ? { text: t(settings.holdWaiting, { tag: hold.tag, n: hold.busyTasks }), link: null } : null;
  // no count once no Task is left and the restart is yet to be asked for
  if (drain.state === "waiting" && drain.tasks > 0) return { text: t(settings.holdWaiting, { tag: drain.tag, n: drain.tasks }), link: null };
  return { text: drainBanner(r.drain, Date.now())!.line, link: null };
}

/** A release of a public copy's clone waiting to be applied: the button's tag, the dialog before a version that was not cleared, and whether it can be checked again. */
export interface ReleaseTarget {
  tag: string;
  /** The check's state; null = not checked yet. */
  state: Exclude<ReleaseCheck["state"], "none"> | null;
  /** The text of the dialog before promoting a version with a concern or one that could not be checked; null when the check cleared it. */
  confirm: string | null;
  /** Not checked yet: the update button starts the check first (and goes up when it clears), with no dialog since nothing goes up yet. */
  pressNeedsCheck: boolean;
  /** When the check was judged (ms); null while none. A re-check with a new time is a new approval. */
  at: number | null;
}
export interface ReleasePanelView {
  lines: Array<{ text: string; warn: boolean }>;
  canPromote: boolean;
  /** The HEAD sha the promote button names when there is no newest version to name (no tag): null otherwise. */
  promoteSha: string | null;
  /** HEAD ahead of the newest tag (a development origin): its own button goes up HEAD, without the tag's check. Null otherwise. */
  head: { sha: string; ahead: number } | null;
  busyTasks: number;
  release: ReleaseTarget | null;
  /** True when any line is a warning (a concern, a failed check or operation, an error): the settings card opens for it. */
  warn: boolean;
}

/** The newest release when the daemon says it is newer than what runs; otherwise no line, no button. */
const newerRelease = (r: ReleaseStatus) => (r.latestRelease?.newer ? r.latestRelease : null);

/** The newest version's check; a daemon that sent none (an older answer) has not checked it yet. */
const checkOf = (r: ReleaseStatus): ReleaseCheck => r.check ?? { kind: r.origin?.check ?? "diff-review", state: "none", reason: null, findings: [], link: null, at: null };

/**
 * The newest version and its check in words: `更新元の最新: <版> — <確認の名前>: <状態>`, the same line in every environment.
 * The findings are listed in full: a concern is a safety matter, not folded.
 */
function releaseLines(r: ReleaseStatus, latest: NonNullable<ReleaseStatus["latestRelease"]>, check: ReleaseCheck): { lines: ReleasePanelView["lines"]; target: ReleaseTarget } {
  const name = t(check.kind === "tag-ci" ? settings.checkNameTagCi : settings.checkNameDiff);
  const time = check.at ? jstClock(check.at) : "";
  const found = check.findings.map((f) => `${f.path}: ${f.why}`);
  const state = check.state === "none" ? null : check.state;
  const stateText =
    check.state === "none" ? t(settings.checkStateNone)
    : check.state === "running" ? t(settings.checkStateRunning)
    : check.state === "ok" ? t(settings.checkStateOk, { time })
    : check.state === "concern" ? t(settings.checkStateConcern, { n: check.findings.length, time })
    : t(settings.checkStateFailed, { reason: check.reason ?? t(settings.reviewNoReason) });
  const lines: ReleasePanelView["lines"] = [{ text: t(settings.latestCheck, { tag: latest.tag, name, state: stateText }), warn: check.state === "concern" || check.state === "failed" }];
  let confirm: string | null = null;
  if (check.state === "running") lines.push({ text: t(settings.reviewWaitsFor), warn: false });
  else if (check.state === "concern") {
    lines.push(...found.map((text) => ({ text: `・${text}`, warn: true })), { text: t(settings.reviewNotAuto), warn: false });
    confirm = t(settings.confirmConcern, { tag: latest.tag, name, findings: found.map((f) => `・${f}`).join("\n") });
  } else if (check.state === "failed") {
    lines.push({ text: t(settings.reviewNotAuto), warn: false });
    confirm = t(settings.confirmFailed, { tag: latest.tag, name, reason: check.reason ?? t(settings.reviewNoReason) });
  }
  // the press belongs to this tag: its wait while the check is not in yet, and where it stopped
  const press = r.pressed && r.pressed.tag === latest.tag ? r.pressed : null;
  if (press) {
    const pressTime = jstClock(press.at);
    if (press.stopped) lines.push({ text: t(settings.pressedStopped, { time: pressTime, why: t(press.stopped === "concern" ? settings.pressedWhyConcern : settings.pressedWhyFailed) }), warn: true });
    else if (state !== "ok") lines.push({ text: t(settings.pressedWaits, { tag: latest.tag, time: pressTime }), warn: false });
  }
  return { lines, target: { tag: latest.tag, state, confirm, pressNeedsCheck: state === null && !(press && !press.stopped), at: check.at } };
}

/** The "動いている版" section, shared by the settings screen and a meta-workspace Task: what runs, what HEAD is, and whether promoting is possible. */
export function releasePanel(r: ReleaseStatus | null): ReleasePanelView | null {
  if (!r) return null;
  if (!r.managed) {
    const lines = [r.error ? { text: r.error, warn: true } : { text: t(settings.notManaged), warn: false }];
    // the daemon says where updates come from even outside sb-rescue: the line says which environment this is
    if (r.origin) lines.push({ text: originLine(r.origin), warn: false });
    const latest = newerRelease(r);
    // outside sb-rescue nothing is checked or applied from here: the new release and where to run it so it can be
    if (latest) lines.push({ text: t(settings.latestReleaseUnmanaged, { tag: latest.tag }), warn: false });
    return { lines, canPromote: false, promoteSha: null, head: null, busyTasks: 0, release: null, warn: lines.some((l) => l.warn) };
  }
  const parts = runningParts(r);
  const lines: ReleasePanelView["lines"] = parts
    ? [{ text: t(settings.runningCore, { sha: parts.core }), warn: false }, { text: t(r.busy ? settings.runningWebBusy : settings.runningWeb, { sha: parts.web }), warn: false }]
    : [{ text: t(settings.runningVersion, { sha: versionLabel(r.currentName, r.current) }), warn: false }];
  if (r.origin) lines.push({ text: originLine(r.origin), warn: false });
  const latest = newerRelease(r);
  const headBehind = r.ahead === 0 && (r.behind ?? 0) > 0;
  // HEAD past the newest tag (the difference of the two counts from what runs): the tag is what goes up, HEAD has its own button
  const head = latest && r.head && r.ahead != null && latest.ahead != null && r.ahead - latest.ahead > 0 ? { sha: r.head, ahead: r.ahead - latest.ahead } : null;
  const gap = headBehind ? t(settings.runningNewer) : r.ahead === 0 ? t(settings.upToDate) : r.ahead == null ? t(settings.cannotCount) : t(settings.commitsAhead, { n: r.ahead });
  // with a newest tag, HEAD is shown only when it is past the tag or behind what runs; without one, HEAD is what the screen is about
  if (!latest || head || headBehind) lines.push({ text: `HEAD: ${shortSha(r.head)}${r.headSubject ? ` ${r.headSubject}` : ""} — ${gap}`, warn: false });
  const shown = latest ? releaseLines(r, latest, checkOf(r)) : null;
  if (shown) lines.push(...shown.lines);
  if (r.dirty) lines.push({ text: t(settings.uncommitted), warn: false });
  if (r.busy) lines.push({ text: t(settings.inProgress, { what: r.busy }), warn: false });
  const last = r.history?.[0] ? describeRelease(r.history[0], r.names) : null;
  if (last) lines.push({ text: t(settings.latest, { text: last.text }), warn: !last.ok });
  const asked = r.asked && r.asked.sha !== r.current ? r.asked : null;
  if (asked) {
    const by = t({ check: settings.askedByCheck, "backlog-next": settings.askedByBacklogNext, idle: settings.askedByIdle }[asked.by]);
    const time = jstClock(asked.at);
    lines.push(asked.error ? { text: t(settings.askFailed, { tag: asked.tag, error: asked.error }), warn: true } : { text: t(settings.asked, { tag: asked.tag, time, by }), warn: false });
  }
  // the check's own lines say why a release waits (running, a concern, not checked); the hold line is for the Tasks it waits for, or a version that failed to start
  const hold = promotionLine(r);
  // — and for a check that could not be started at all (no state, and a hold that is not about Tasks): its reason is
  // the only line that says why nothing happens
  const notStarted = !!shown && shown.target.state === null && r.hold?.tasks === false;
  // a restart under way is no warning, whatever stopped the version before it was asked for
  const restarting = drainState(r.drain)?.state === "asked";
  if (hold && (!(shown && shown.target.state !== "ok") || notStarted)) lines.push({ text: hold.text, warn: !restarting && (!!r.hold?.failed || notStarted) });
  if (r.lastError) lines.push({ text: t(settings.failed, { error: r.lastError }), warn: true });
  // what is applied is the newest tag, once the check has not stopped it (a development origin's HEAD goes up by its own button)
  const canPromote = shown ? !r.busy && shown.target.state !== "running" && (shown.target.state !== null || shown.target.pressNeedsCheck) : !r.busy && (r.ahead ?? 0) > 0;
  return { lines, canPromote, promoteSha: !shown && canPromote && r.head ? r.head : null, head, busyTasks: r.busyTasks ?? 0, release: shown?.target ?? null, warn: lines.some((l) => l.warn) };
}

/**
 * What the update button sends now (a public copy's newest tag, else HEAD), and what the person approves with it: the
 * commit with the check they saw (its Task, state and findings). A re-check of the same tag is a new approval.
 */
export type PromoteTarget = { commit: string; key: string };
export function promoteTarget(r: ReleaseStatus | null, view: ReleasePanelView | null): PromoteTarget | null {
  const commit = view?.release?.tag ?? (r?.managed ? r.head : null) ?? null;
  if (!commit) return null;
  const c = view?.release;
  return { commit, key: JSON.stringify([commit, c?.state ?? null, c?.confirm ?? null, c?.at ?? null]) };
}

/** HEAD as its own button sends it (only past the newest tag on a development origin): its approval is bound to HEAD's sha. */
export function headTarget(view: ReleasePanelView | null): PromoteTarget | null {
  return view?.head ? { commit: view.head.sha, key: JSON.stringify(["head", view.head.sha]) } : null;
}

/**
 * The "promote without waiting" step is bound to what the person pressed for: when a poll has moved the target
 * or its check since (a newer tag, a new HEAD, a re-check with other findings), that step is gone and the button has to
 * be pressed again (with its own dialog).
 */
export function pendingForce(confirming: PromoteTarget | null, current: PromoteTarget | null): string | null {
  return confirming && current && confirming.key === current.key ? confirming.commit : null;
}

/** How long until the header reads the release status again (ms): only while the daemon is still comparing the host's tools, else null. */
export const releaseRereadMs = (r: ReleaseStatus | null): number | null => (r?.hostToolsPending ? 3000 : null);

/** The tools whose installed version is not the pin: they wait for the next 作り直す. An unreadable tool is not counted. */
const waitingTools = (r: ReleaseStatus | null) => (r?.hostTools ?? []).filter((x) => x.state === "differs");

/** The second mark at the top of every screen: only while a tool waits for a rebuild. `narrow` is the phone's shorter text. */
export function rebuildLink(r: ReleaseStatus | null): { wide: string; narrow: string } | null {
  const n = waitingTools(r).length;
  return n > 0 ? { wide: t(settings.rebuildMark, { n }), narrow: t(settings.rebuildMarkNarrow, { n }) } : null;
}

/**
 * The breakdown under 動いている版: the tools that wait and the ones that could not be read (never shown as the same), and the last
 * rebuild. null where the daemon returned no comparison.
 */
export function hostToolsView(r: ReleaseStatus | null): { title: string; rows: Array<{ label: string; installed: string; pinned: string; warn: boolean }>; note: string } | null {
  if (!r?.hostTools) return null;
  const waiting = waitingTools(r).length;
  const rows = r.hostTools.filter((x) => x.state !== "same").map((x) => ({ label: x.label, installed: x.installed ?? t(settings.hostToolUnreadable), pinned: x.pinned ?? t(settings.hostToolUnreadable), warn: x.state === "differs" }));
  const last = r.lastRebuild ? t(settings.hostToolsLast, { at: jstDateTime(r.lastRebuild).slice(0, 16) }) : t(settings.hostToolsLastNone);
  return {
    title: waiting > 0 ? t(settings.hostToolsWaiting, { n: waiting }) : t(settings.hostTools),
    rows,
    note: [rows.length === 0 ? t(settings.hostToolsSame) : null, last, waiting > 0 ? t(settings.hostToolsNext) : null].filter(Boolean).join(" "),
  };
}

/**
 * The mark at the top of every screen: only when HEAD (or a public copy's newest tag) is newer than what runs. `wide` and
 * `narrow` are the two texts the header picks from (the phone's narrow one has no arrow). The name shows only when it is a tag:
 * "v2.104.1 の 3 つ先" is too long for the band, so a commit past a tag shows its short commit.
 */
export function newVersionLink(r: ReleaseStatus | null): { wide: string; narrow: string } | null {
  if (!r) return null;
  const latest = newerRelease(r); // a public copy's clone: HEAD does not move, the tag does; the mark opens 動いている版 even outside sb-rescue, where it says how to update
  let sha: string;
  if (latest) sha = latest.tag;
  else if (r.managed && (r.ahead ?? 0) > 0) {
    const head = r.head ? r.names?.[r.head] : null;
    sha = head && "tag" in head ? head.tag : shortSha(r.head);
  } else return null;
  return { wide: t(settings.newVersion, { sha }), narrow: t(settings.newVersionNarrow, { sha }) };
}
