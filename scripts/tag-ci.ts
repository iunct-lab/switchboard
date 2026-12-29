/**
 * CI on the release tags: a tag is made without waiting for CI (scripts/release-tag.ts), and
 * `bun scripts/tag-ci.ts [--repo <owner/name>]` runs the same steps as local-ci (ci.yml's `run:` steps, `bun scripts/ci.ts`
 * as that checkout's scripts/ci.ts steps, the same environment) on the newest `vX.Y.Z` tag that has no result yet, and
 * adds the result to the end of that tag's GitHub Release: `[tag-ci] pass|fail <sha>`. A fail walks back to the tag
 * before it, until a pass or a tag that already has a result; the tags walked past are not run. Whether a tag has a result,
 * and which, is read from the app's own records of the tag CI jobs it ran (`TagResults`), never from the Release: the line
 * there is for the reader, and a run outside a job of the app leaves no record (the next run judges the tag again). When
 * the records cannot be read nothing is run and nothing is written (a `--sha` run judges its commit without reading them). Before the walk, the
 * Releases missing from the newest tags are created (release-tag.ts's repairReleases: a tag whose `gh release create`
 * failed after its push). A tag whose Release still cannot be read is not run and the walk stops there. The perf steps (`bun scripts/perf-bench.ts`, `bun scripts/perf-ratchet.ts`) do not count toward the result: a tag whose only failed steps are perf's is a `[tag-ci] pass`, and the perf-ratchet's lines (`over:` / `raised:` / `grew:` / `improved:`, or a note that it could not judge) stay in the Release's `## CI` as a warning. Only a step that is not perf's turns a tag into a fail.
 * Output: one line of JSON, the tags looked at, newest first. Exit 0 = the newest tag passed (now or before), 1 = it
 * failed, 2 = nothing judged (no tag, no Release, not run, recordings asked for and missing, or the build off the host could
 * not be started: sb-offload's own failure is not the tag's, so no mark is written and the walk stops there).
 * With SWITCHBOARD_FIXTURES given, a tag whose recordings are missing on this host is not run and gets no result: that
 * says what the host lacks, not how the tag is, and it stops the walk. Before that, Switchboard itself (no --repo) syncs
 * the recordings with their branch (`bun scripts/fixtures.ts sync`): the new ones go to it and the missing ones
 * come back from it; a failed sync is logged and the check above judges. At most MAX_TAG_RUNS tags run in one go.
 * For the newest tag (a fail before the walk and again after it, anything else after it; Switchboard itself, no --repo): a fail files a request (type:request, from a
 * scheduled check) unless one with the same title is open, which gets a comment naming the tag instead; a pass comments
 * on each open tag-CI request and closes the ones whose `## 派生 PBI` names no Issue (nobody is fixing it: it got well on its
 * own); one that names an Issue gets "<tag> で通った" once and stays open (the PBI that fixes it closes it). A comment or close
 * that fails is logged and the next request goes on. What an open request already says is not said again. With --repo (another repository, named to the filing) a request is filed in that repository only when the
 * newest tag's fail is at the same step and lines as the result before it (markedFailBefore: the results, the failed steps and their lines are the app's records): the first fail, a fail at
 * another step, or one after a pass only prints the request's text to stderr on every run (the scheduled Task reports it as its
 * stop). A request filed or commented prints `要望: <#N|localId>（分類: <class>）` on stderr (classifyCause).
 * The container's two E2E scripts (container/e2e-release.sh and container/e2e.sh, scripts/tag-ci-container.ts) count toward the result too: they start together with a CI build this run starts (not after it; they use neither its result nor its changes to the tree), one after the other between themselves, so a tag takes the longer of the two; when that CI build could not start, the running E2E is waited for and its result dropped; after a build an earlier run left, they start once its result is read (a record that cannot be read starts no build); the start and end of each print a timestamp on stderr. They are not steps of the CI (not measured under the rootless docker the ci build starts for the steps), but each runs in an `sb-offload --size medium '<command>'` build of the tag's tree (`deps.offload.exec`), and one that exits non-zero fails the tag (the Release's `## CI` names it and its `FAIL:` lines). Where the CI's steps run on the host because of `use: false`, `"containerE2E": "offload"` in the same file still runs them in their builds (`deps.e2eOffload`). Without `sb-offload` (or `--local`, or `use: false` with no `containerE2E`, or a tag with no container/e2e-release.sh) they are not run and one line says so; for another repository (--repo) they are not run at all; a build that ended without the command's exit line judges nothing (no mark, as a CI build that could not start) unless something else failed, and one that timed out counts as the script's failure.
 * Where it runs (the same choice as local-ci's): where `sb-offload` is on PATH (`deps.offload`) every step of the CI, perf included,
 * runs in one build off the host (`runCheckout`), so no heavy slot is held; the compared tag goes to that build as a tar of
 * `git archive` (`--base-tree`: the build has no history and no GitHub credentials), and perf is judged against the
 * `offload` ceilings. `--local`, a host without `sb-offload`, or a host whose `~/.config/switchboard/offload.json` says `{ "use": false }`, runs every step here inside the slot against the `local`
 * ceilings (the container's E2E then run only with `"containerE2E": "offload"`, see above). The fetch, the Releases, the requests and the records stay on the host either way (docs/design/releases-and-rescue.md).
 * A build's id is written to `~/.cache/switchboard.tag-ci-pending/<owner>_<name>-<tag>.json` once it has started and removed after the mark is written: a run
 * that is gone (the daemon restarted, the host stopped) leaves the result to the next run, which reads it before running the tag, writes the mark and starts no
 * CI build (the container's E2E keep no such record: they run again). A record of another commit (the tag moved) is not used and the build's own record replaces it; one whose build's log is gone (kept 7 days) is removed; either way the tag runs again. Nothing picks it up at the daemon's start.
 * A run here (not in a build off the host: its seconds are another machine's) whose steps all ran and whose `bun test` passed (a perf-only fail too) also compares the type check's and bun
 * test's seconds with the `local.durations` ceilings of scripts/perf-budget.json (scripts/local-ci-notes.ts's `durationOver`): the `over:`
 * lines stay in the Release's `## CI` under `所要時間が上限を超えた（結果は変えない）:`, and the result, the exit code and
 * the requests do not change (a budget that cannot be read compares nothing).
 * A red `bun test` also gets a `selection:` line in the Release: of the test files that failed, how many a PR's narrowed
 * local-ci would have run for the change since the tag before (docs/merge-gate.md).
 * `--sha <commit>` (the app's own job for the tag it is about to promote): only the tag at that commit is judged, run even when its
 * commit already has a result (the job's result must be of this run, never one read back), the walk does not go back to older tags,
 * and the commits this run judged are written to `$J/result.json` (`J` = the job's folder) for the app to record.
 * `--latest-pass [--contained-in <commit>]` runs nothing: it prints the newest tag whose last result in the app's
 * records is pass (a fail and no result are passed over), only from the tags in `<commit>`'s history when given (the
 * public sync gives the running release's commit). Exit 0 = printed, 1 = no tag passed (prints nothing), 2 = bad
 * arguments, an unknown commit, or the app's records could not be read.
 * How often the CI runs is the scheduled run's cron alone (the app holds it): a run whose newest tag has no result runs it,
 * and the script never waits for tags to pile up.
 * After its report, the scheduled run (Switchboard itself, no --repo) looks at the public sync
 * (scripts/public-stall.ts): a tag newer than the newest pass for more than 24 hours files a request with the reasons
 * (the tags this run did not judge give theirs, e.g. the missing recordings), or comments on the open one. A failure
 * there is written to stderr and leaves the exit code alone.
 * Then that run, and neither a --repo run nor the --sha job a promotion waits for, runs the check before publication
 * (`releaseCheckFollow`: scripts/release-check.ts with --record) on the newest prerelease of the public repository that
 * is newer than its Latest and has no `[release-check]` mark, one per run. A check that could not judge wrote no mark:
 * the run says `公開前の確認: 判定できなかった（<public tag>）` on stderr and, when the tag CI itself passed, exits 2
 * (`exitWithCheck`), and the next run takes the same prerelease again. A check whose result could not be recorded
 * ends the run the same way, with `公開前の確認: 結果を記録できなかった（<public tag>、exit <code>）`. A failure to read or to start it is written to
 * stderr and leaves the exit code alone.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { derivedPbisOf } from "../packages/core/src/backlog-item.ts";
import { forgeTargetOf, originOf } from "../ops-kit/src/forge.ts";
import { withHeavySlot } from "../ops-kit/src/heavy.ts";
import { findSecrets, hostAws, type HostAws } from "../ops-kit/src/secrets.ts";
import { FILE_DEPS, fileDepsFor, type Filed, type OpenRequest, closeRequest, commentRequest, filedLocalId, filedNumber, fileRequest, openRequests, requestText } from "./file-request.ts";
import { BYTES_RECORDS_PATH, COUNTS_RECORDS_PATH, envOf, RECORDS_BRANCH, RECORDS_PATH } from "./perf-ratchet.ts";
import { requireRecordings } from "./recordings.ts";
import { must, repairReleases, withReleaseLock } from "./release-tag.ts";
import { knownLines, readKnownFailures, subtractKnown, type Subtracted } from "./known-failures.ts";
import { workspaceSettingsOf } from "./workspace-settings.ts";
import { tagCiHistory, tagCiRecords } from "../ops-kit/src/merge-records.ts";
import { mergeRecordsEnv } from "./merge-records-env.ts";
import { imageRootFor, isPerfStep, remoteRepo, runCheckout, selectTests, step, stepEnv, TargetError, type Deps } from "./local-ci.ts";
import { BUILD_LOG_KEEP_MS, buildSpoke, containerE2EOffload, hostOffload, type Offload } from "./local-ci-offload.ts";
import { runContainerE2E } from "./tag-ci-container.ts";
import { durationOver, notStartedLines, stepSeconds } from "./local-ci-notes.ts";
import { reuseHours } from "./offload-record.ts";
import { recordBundle, recordBytes, recordCounts } from "./local-ci-records.ts";

/**
 * The tag CI's last result of each of `shas` (at most 100) of `repo`, from the app's own job records
 * (`tagCiRecords`, GET /api/merge-records/tag-ci): a commit no job of the app judged has no entry. It throws when the
 * app cannot answer. The line in a Release's body is written for people and decides nothing: whoever can edit a
 * Release could otherwise say which tag passed.
 */
export type TagResults = (repo: string, shas: string[]) => Promise<Map<string, "pass" | "fail">>;

/** The real read, from where the app is (a Task's variables, else the daemon's usual place). */
export const appTagResults: TagResults = (repo, shas) => tagCiRecords(mergeRecordsEnv(process.env), { repo, shas });

/** The last result of one commit and the one before it, from the same records (`tagCiHistory`). */
export type TagHistory = (repo: string, sha: string) => ReturnType<typeof tagCiHistory>;

export const appTagHistory: TagHistory = (repo, sha) => tagCiHistory(mergeRecordsEnv(process.env), { repo, sha });

/**
 * Each tag's commit and recorded result, read as it is asked for: a tag not read yet is read with the 99 after it in
 * `tags` (newest first) in one call. It throws when the records cannot be read, so no caller takes that for "no result".
 */
export function recordedOf(tags: string[], repo: string, root: string, sh: (cmd: string[]) => Promise<string>, results: TagResults): (tag: string) => Promise<{ sha: string; result: "pass" | "fail" | null }> {
  const known = new Map<string, { sha: string; result: "pass" | "fail" | null }>();
  return async (tag) => {
    if (!known.has(tag)) {
      const at = tags.indexOf(tag);
      const batch = at < 0 ? [tag] : tags.slice(at, at + 100);
      const shas: string[] = [];
      for (const t of batch) shas.push((await sh(["git", "-C", root, "rev-parse", `${t}^{commit}`])).trim());
      const got = await results(repo, [...new Set(shas)]);
      batch.forEach((t, i) => known.set(t, { sha: shas[i]!, result: got.get(shas[i]!) ?? null }));
    }
    return known.get(tag)!;
  };
}

/**
 * The TMPDIR of a tag's run: made under the OS's temp dir itself, not under the caller's $TMPDIR. A run started from a
 * Task's shell would otherwise put the tests under the Task's own TMPDIR — on the disk and deep, where a Unix socket's
 * address goes over its 108 bytes and the tests that write many rows time out — and fail a tag the app's own run passes.
 * Where the OS's temp dir cannot be written (a sandbox that closes it), the caller's is used.
 */
export function runTmp(prefix: string, bases: string[] = ["/tmp", tmpdir()]): string {
  for (const base of bases.slice(0, -1)) {
    try {
      return mkdtempSync(join(base, prefix));
    } catch {
      // not writable here: the next one
    }
  }
  return mkdtempSync(join(bases.at(-1)!, prefix));
}

/** A line without host paths: the given roots (the worktree, its TMPDIR) by name, then any home directory as `~`. */
export function hidePaths(line: string, roots: Record<string, string> = {}, home = homedir()): string {
  let out = line;
  for (const [path, name] of Object.entries(roots)) out = out.replaceAll(path, name);
  return out.replaceAll(home, "~").replace(/\/(?:home|Users)\/[^/\s]+|\/root(?=\/|\s|$)/g, "~");
}

/** The heading of the perf warning in a Release's `## CI`; its lines follow, indented by 4 spaces. */
export const PERF_WARNING_HEADING = "perf の警告（合否には数えない）:";
/** The headings of the known failures (known-failures.json, read at the tag's commit): not `が落ちた:`, which failedIn reads. */
export const KNOWN_HEADING = "既知の失敗を差し引いた（known-failures.json、このタグのコミットの登録）:";
export const KNOWN_EXPIRED_HEADING = "期限切れで差し引かなかった:";
/** `unreadable` = the registry at the tag's commit could not be read: nothing taken off, the walk goes on. */
export interface KnownResult { subtracted: Subtracted[]; expired: Subtracted[]; unreadable?: string }
/** A known-failures section in the Release: its heading and the entries (the same lines as local-ci's comment, at most 20). */
const knownSection = (title: string, xs: Subtracted[] | undefined): string[] => knownLines(title, xs?.slice(0, 20)).slice(1);

/** The heading of the seconds over `local.durations` (not `が落ちた:`: failedIn reads that one). */
export const DURATIONS_HEADING = "所要時間が上限を超えた（結果は変えない）:";

/** The warning lines (without their indent) a Release's body carries under PERF_WARNING_HEADING; the last heading's, only while the 4-space indented lines follow it. */
export function warningsOf(body: string): string[] {
  const lines = body.split("\n");
  const at = lines.lastIndexOf(PERF_WARNING_HEADING);
  if (at < 0) return [];
  const out: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (!l.startsWith("    ")) break;
    out.push(l.slice(4));
  }
  return out;
}

/**
 * Whether a result measured perf, so that a key missing from its warning is "not over": a pass ran every step (the perf
 * steps do not count toward it), a fail only when its warning has a judged line (a step without keepGoing that fails
 * before the perf steps leaves no warning at all). The no-verdict line is never measured, nor is a result whose base
 * comparison did not run (its `grew:` keys, bundle and bytes, were not compared): a conservative rule for every key.
 */
export function perfMeasured(result: "pass" | "fail", lines: string[]): boolean {
  if (lines.some((l) => l.startsWith(PERF_NO_VERDICT) || l.startsWith(PERF_NOT_COMPARED))) return false;
  return result === "pass" || lines.some((l) => /^(?:over|grew|raised|improved): /.test(l));
}

const PERF_NO_VERDICT = "perf の判定ができなかった";
const PERF_NOT_COMPARED = "perf の bundle・bytes を比べられなかった";

/** Worsenings counted as streaking: the same key out this many runs in a row (docs/design/perf.md, "Wobble and worsening"). */
export const PERF_STREAK = 3;

/** One tag CI result's perf warning lines, as read back from its Release. */
export interface PerfRun { tag: string; sha: string; lines: string[] }

/** The keys of the `over:` / `grew:` warning lines (`over: launch.ms = 900 > 800` -> `launch.ms`); `raised:`, `improved:`, the `bytes:` note and a no-verdict line name none. */
export function perfKeys(lines: string[]): string[] {
  const keys: string[] = [];
  for (const l of lines) {
    const m = /^\s*(?:over|grew): (\S+)/.exec(l);
    if (m && !keys.includes(m[1]!)) keys.push(m[1]!);
  }
  return keys;
}

/** The keys of `now` that also stand in each of the first PERF_STREAK - 1 of `earlier` (the warning lines of the earlier results, newest first). Fewer earlier results than that: none. */
export function perfStreak(now: string[], earlier: string[][]): string[] {
  const before = earlier.slice(0, PERF_STREAK - 1);
  if (before.length < PERF_STREAK - 1) return [];
  const sets = before.map((l) => perfKeys(l));
  return perfKeys(now).filter((k) => sets.every((s) => s.includes(k)));
}

/**
 * What goes at the end of the Release's body: the mark, for a fail the step and what it named, and the perf warning
 * (the perf steps' lines; they do not count toward the result), each at most 20 lines, without host paths. When the
 * step's name or its lines have a value usable for auth (`findSecrets`), none of them is written: the mark stays, a note
 * says why the rest is missing.
 */
export function resultSection(r: { sha: string; ok: boolean; step?: string; fails?: string[]; warnings?: string[]; durations?: string[]; selection?: string; known?: KnownResult; cause?: Cause; note?: string }, host: HostAws = hostAws()): string {
  // the line is `[tag-ci] pass|fail <sha>` alone, for the reader of the Release: no code decides by it (the app's job record holds the result)
  const out = ["", "", "## CI", `[tag-ci] ${r.ok ? "pass" : "fail"} ${r.sha}`, "", "`bun scripts/tag-ci.ts` がこのタグのコミットで `.github/workflows/ci.yml` の手順（local-ci と同じ）を回した。"];
  // an unnamed step's name is its script's first line, which may hold a path or a value as much as its output
  const step = hidePaths(r.step ?? "");
  const detail = [
    ...(r.ok ? [] : [`\`${step}\` が落ちた:`]),
    ...(r.fails ?? []).slice(0, 20).map((l) => `    ${hidePaths(l)}`),
    // failedIn reads the lines under "が落ちた:" up to the first line that is not indented: this line and the headings end them.
    // The class is decided from the steps' commands, which the Release does not keep: a fail read back reads it here (causeIn)
    ...(!r.ok && r.cause ? [`${CAUSE_LINE}${r.cause}`] : []),
    ...knownSection(KNOWN_HEADING, r.known?.subtracted).map((l) => hidePaths(l)),
    ...knownSection(KNOWN_EXPIRED_HEADING, r.known?.expired).map((l) => hidePaths(l)),
    ...(r.known?.unreadable ? [`known-failures.json（このタグのコミットの登録）を読めなかったので差し引いていない: ${hidePaths(r.known.unreadable)}`] : []),
    ...(r.warnings?.length ? [PERF_WARNING_HEADING, ...r.warnings.slice(0, 20).map((l) => `    ${hidePaths(l)}`)] : []),
    // not the heading failedIn reads, and it ends the lines above it; the ceilings do not decide the result
    ...(r.durations?.length ? [DURATIONS_HEADING, ...r.durations.slice(0, 20).map((l) => `    ${hidePaths(l)}`)] : []),
    // one line, not indented: it ends the lines above it (failedIn)
    ...(r.note ? [r.note] : []),
  ];
  if (detail.length === 0) return `${out.join("\n")}\n`;
  const safe = findSecrets(detail.join("\n"), host).length === 0;
  // the line is numbers or a fixed text; failedIn reads the indented lines before it
  return `${[...out, "", ...(safe ? detail : ["（落ちた手順の名前か行に認証に使える値が含まれるので書かない。実行したホストの記録（~/.cache の下）を見る）"]), ...(r.selection ? ["", r.selection] : [])].join("\n")}\n`;
}

/** The test files bun's output names as failed: the file heading above a `(fail)` line or an error outside any test, up to the closing list of failures (it has no headings). */
export function failedTestFiles(output: string): string[] {
  const files = new Set<string>();
  let file: string | undefined;
  for (const line of output.split("\n")) {
    if (/^\d+ tests? failed:$/.test(line)) break;
    file = /^(\S+\.test\.tsx?):$/.exec(line)?.[1] ?? file;
    if (file && (line.startsWith("(fail)") || line.startsWith("# Unhandled error between tests"))) files.add(file);
  }
  return [...files];
}

/** `files` split by whether the selection had them; `selected: null` = it chose every test. */
export function classifyMiss(files: string[], selected: string[] | null): { missed: string[]; selected: string[] } {
  const chosen = (f: string) => selected === null || selected.includes(f);
  return { missed: files.filter((f) => !chosen(f)), selected: files.filter(chosen) };
}

/** The `selection:` line of a red `bun test`: the selection for what changed since the tag before, against what failed. */
async function selectionLine(output: string, before: string | undefined, dir: string, env: Record<string, string>, d: TagCiDeps): Promise<string> {
  const files = failedTestFiles(output);
  if (files.length === 0) return "selection: unclassified（落ちたテストファイルを読めない）";
  if (!before) return "selection: unclassified（前のタグが無い）";
  // the line is an extra: the tag's result must not go with it
  const s = await selectTests(dir, async () => before, env, d).catch(() => undefined);
  if (!s || s.unjudged) return "selection: unclassified（前のタグとの差分か選択を読めない）";
  const { missed, selected } = classifyMiss(files, s.files);
  return `selection: missed ${missed.length} / selected ${selected.length}（落ちたテストファイル ${files.length} 件）`;
}

const STRICT = /^v\d+\.\d+\.\d+$/;

/** The `vX.Y.Z` tags of the clone at `root`, newest first; with `merged`, only those in that commit's history. */
async function listTags(root: string, sh: (cmd: string[]) => Promise<string>, merged?: string): Promise<string[]> {
  const cmd = ["git", "-C", root, "tag", "-l", "v*", "--sort=-v:refname", ...(merged ? ["--merged", merged] : [])];
  return (await sh(cmd)).split("\n").map((t) => t.trim()).filter((t) => STRICT.test(t));
}

/**
 * Whether what a run judged is the newest tag's business: always, except for `--sha` of a commit that is not the newest tag's
 * (the app's job judged an older tag): its follow-up (the request for a failed newest tag, "通った" on the open ones) would
 * then say about the newest tag what a run of another commit found.
 */
export async function judgesNewest(sha: string | undefined, root: string, sh: (cmd: string[]) => Promise<string>): Promise<boolean> {
  if (!sha) return true;
  const newest = (await listTags(root, sh))[0];
  return newest !== undefined && (await sh(["git", "-C", root, "rev-parse", `${newest}^{commit}`])).trim() === sha;
}

export interface TagCiDeps extends Omit<Deps, "sh" | "slot"> {
  /** Today (UTC, YYYY-MM-DD) for the registry's `until`; tests give theirs. */
  today?: string;
  /** Runs a command; throws on a non-zero exit. `input` goes to its stdin. */
  sh: (cmd: string[], cwd?: string, input?: string) => Promise<string>;
  /** The results the app has on record (`TagResults`): which tags were judged already, and how. */
  results: TagResults;
  /** Called when the newest tag has failed, before the walk: what it reports stays if the walk is cut. followUp runs again after the walk. */
  onNewest?: (entries: TagCiEntry[]) => Promise<void>;
  /** Called after each tag the run judged, with the entries so far: what a job has judged is kept even when the walk is cut or throws on an older tag. */
  onJudged?: (entries: TagCiEntry[]) => void;
  /** Given for Switchboard itself only: called for each run that wrote a mark when the two results before it can be read (PERF_STREAK results in all), whether or not it has a warning. `keys` = those that stood in the warning of the two results before it too (PERF_STREAK in a row; may be none); `lines` = this run's warning lines; `earlier` = those results, newest first; `newest` = this run is the newest tag's (only its window closes a request) and all PERF_STREAK results measured perf (`perfMeasured`). */
  onPerfStreak?: (tag: string, sha: string, keys: string[], lines: string[], earlier: PerfRun[], newest: boolean) => Promise<void>;
  /** Called for a tag not judged because of missing recordings: the public sync's watch names them. */
  onSkip?: (tag: string, missing: string[]) => void;
  /** Given for Switchboard itself only: run the container's E2E (scripts/tag-ci-container.ts). */
  containerE2E?: true;
  /** The build the container's E2E run in instead of `offload` (offload.json's `containerE2E`); absent = the same as the CI's steps. */
  e2eOffload?: Offload;
  /** With SWITCHBOARD_FIXTURES given, run first: syncs the recordings folder with its branch (Switchboard itself only). Throws on a failure. */
  sync?: () => Promise<void>;
  /** Creates the Releases missing from the newest tags and returns their names (release-tag.ts's repairReleases). */
  repair?: () => Promise<string[]>;
  /** The current time in ms (default Date.now()). */
  now?: () => number;
  /** The tree whose container/Dockerfile is the ci image's when the tags are another repository's (local-ci's `imageRootFor`); none = the tag's own checkout. */
  imageRoot?: string;
  /** Whether what the run judged is the newest tag's business (`judgesNewest`), asked after the fetch of the tags: false = no follow-up of the newest tag (`onNewest`). Absent = yes. */
  follows?: () => Promise<boolean>;
  /** `--sha`: only the tag at this commit is judged, even when its Release already has a result (the app's job needs a result of its own run), and the walk does not go back to older tags. */
  sha?: string;
  /** The heavy slot the run holds (`withHeavySlot`); `exit` gives the exit the run's history line records (`tagCiHeavyExit`). */
  slot: <T>(name: string, fn: () => Promise<T>, exit?: (result: unknown) => number | null) => Promise<T>;
}

/** The tags run in one go: a step of the walk takes minutes, and a run that is cut leaves no result. */
export const MAX_TAG_RUNS = 3;

/** `step` / `fails`: a fail run now, the failed step and its lines (without host paths). */
/** `cause` = a fail run now, classed from each failed step's command (classifyCause); a result read back has only the written step. */
export interface TagCiEntry { tag: string; sha: string; result: "pass" | "fail"; ran: boolean; step?: string; fails?: string[]; cause?: Cause }

/**
 * main's bundle and bytes as this tag's run measured them (perf-base.json in `dir`) and the tag's own counts
 * (perf-result.json), pass or fail, on the records branch (docs/design/perf.md "Bundle history"). A failure is logged and changes nothing; a GitLab target is not recorded.
 */
export async function recordMeasures(repo: string, root: string, dir: string, tag: string, sha: string, d: Pick<TagCiDeps, "sh" | "log" | "offload">): Promise<void> {
  const at = new Date().toISOString();
  await recordOne(root, d, "bundle", RECORDS_PATH, (r, dr, t, sh) => recordBundle(r, dr, t, sh), repo, dir, at);
  await recordOne(root, d, "bytes", BYTES_RECORDS_PATH, (r, dr, t, sh) => recordBytes(r, dr, t, sh), repo, dir, at);
  await recordCountsOf(repo, root, dir, tag, sha, d, at);
}

/** The counts of `dir`'s perf-result.json as `tag`'s row on the records branch. */
async function recordCountsOf(repo: string, root: string, dir: string, tag: string, sha: string, d: Pick<TagCiDeps, "sh" | "log" | "offload">, at = new Date().toISOString()): Promise<void> {
  // the counts were measured in the build's environment when the build ran them; here, in the one PERF_ENV / Actions / `local` says
  await recordOne(root, d, "counts", COUNTS_RECORDS_PATH, (r, dr, t, sh) => recordCounts(r, dr, t, envOf(d.offload ? "offload" : undefined), tag, sha, sh), repo, dir, at);
}

async function recordOne(
  root: string,
  d: Pick<TagCiDeps, "sh" | "log">,
  what: string,
  path: string,
  record: (repo: string, dir: string, at: string, sh: TagCiDeps["sh"]) => Promise<"recorded" | "none">,
  repo: string,
  dir: string,
  at: string,
): Promise<void> {
  await (async () => (forgeTargetOf(root, originOf(root)).service === "gitlab" ? "none" : record(repo, dir, at, d.sh)))().then(
    (r) => r === "recorded" && d.log(`${what}の記録: GitHub の枝 ${RECORDS_BRANCH} の ${path} に足した（作業ツリーは変えていない）`),
    (e: unknown) => d.log(`GitHub の枝 ${RECORDS_BRANCH} への${what}の記録に失敗（結果は変えない）: ${e instanceof Error ? e.message : String(e)}`),
  );
}

/**
 * The tree of `ref` (the tag before, or origin/main's tip for the first tag) as a tar at `out`, without node_modules, with
 * its commit on one line in `.sb-sha` (`perf-ratchet.ts base --tree` reads it): what `sb-offload --base-tree` hands the build.
 */
export async function baseTreeTar(ref: string, root: string, out: string, sh: TagCiDeps["sh"]): Promise<string> {
  const sha = (await sh(["git", "-C", root, "rev-parse", "--verify", `${ref}^{commit}`])).trim();
  await sh(["git", "-C", root, "archive", "--format=tar", "-o", out, sha]);
  const extra = mkdtempSync(`${out}.sha.`);
  try {
    writeFileSync(join(extra, ".sb-sha"), `${sha}\n`);
    await sh(["tar", "-rf", out, "-C", extra, ".sb-sha"]);
  } finally {
    rmSync(extra, { recursive: true, force: true });
  }
  return out;
}

/**
 * The part of a tag CI build's input key the tag's work tree does not hold: the tag's commit (two tags of one tree are two
 * builds: each one's measures are its own), the commit the perf steps compare with (`baseSha`, resolved once by the caller
 * and packed from the same id; none when no tar goes) and, for another repository, the Dockerfile of the ci image
 * (`imageRoot`). Commits and content, never the packed tar: its bytes change with every packing.
 */
export function reuseInput(sha: string, baseSha: string | undefined, imageRoot: string | undefined): string {
  const image = imageRoot ? createHash("sha256").update(readFileSync(join(imageRoot, "container/Dockerfile"))).digest("hex") : "own";
  return `tag-ci\0${sha}\0base\0${baseSha ?? "none"}\0image\0${image}`;
}

/**
 * A build started for a tag and not yet written to its Release: what the result needs, no more (no token, no AWS name: the build's id names the build).
 * One file per tag under `tagPendingDirOf`, written when the build has started and removed once the mark is written, so a run that is gone (the daemon
 * restarted, the host stopped) leaves the result to the next run, which writes the mark from it and starts no build (the way local-ci's pending records go).
 */
export interface TagPending { repo: string; tag: string; sha: string; before: string | null; build: string; /** When the build started (ms): its log is kept 7 days. */ at: number }

export const tagPendingDirOf = (cache: string): string => join(cache, "switchboard.tag-ci-pending");
const tagPendingFile = (cache: string, repo: string, tag: string): string => join(tagPendingDirOf(cache), `${repo.replaceAll("/", "_")}-${tag}.json`);

export function writeTagPending(cache: string, p: TagPending): void {
  mkdirSync(tagPendingDirOf(cache), { recursive: true });
  const file = tagPendingFile(cache, p.repo, p.tag);
  writeFileSync(`${file}.tmp`, JSON.stringify(p), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

export const clearTagPending = (cache: string, repo: string, tag: string): void => rmSync(tagPendingFile(cache, repo, tag), { force: true });

function readTagPending(cache: string, repo: string, tag: string): TagPending | undefined {
  try {
    const p = JSON.parse(readFileSync(tagPendingFile(cache, repo, tag), "utf8")) as Partial<TagPending>;
    return p.repo === repo && p.tag === tag && typeof p.sha === "string" && typeof p.build === "string" && typeof p.at === "number" ? (p as TagPending) : undefined;
  } catch {
    return undefined;
  }
}

/** A build whose result cannot be read any more (its log is kept 7 days, or the build is not there). */
class BuildGone extends Error {}

/** `o` with a build already started: `start` hands back its id (nothing is started) and `collect` reads it, so the steps that follow are the ones of a build just started. */
const resumed = (o: Offload, build: string): Offload => ({
  ...o,
  start: async () => ({ build }),
  collect: async (b) => {
    const out = await o.collect(b);
    if (!buildSpoke(out.output)) throw new BuildGone();
    return out;
  },
});

/** One tag's CI in its own worktree; the result to record. */
async function runTag(tag: string, before: string | undefined, sha: string, repo: string, root: string, d: TagCiDeps, cache: string) {
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, `switchboard.tag-ci-${tag}.`));
  const tmp = runTmp(`switchboard.tag-ci-${tag}-tmp.`);
  let e2e: Promise<Awaited<ReturnType<typeof runContainerE2E>>> | undefined;
  try {
    await d.sh(["git", "-C", root, "worktree", "add", "-q", "--detach", dir, sha]);
    // the host's run compares with the tag before by ref; off the host the build gets no env from here (the compared tag goes as a tar, `baseTreeTar`).
    // The file sizes' ceilings too are compared with the tag before: by ref here, and off the host by the list `runCheckout` reads from that ref
    const env = { ...stepEnv(tmp), ...(before ? { FILE_SIZE_BASE_REF: before } : {}), ...(before && !d.offload ? { PERF_BASE_REF: before } : {}) };
    // a build of this tag left by a run that is gone: its result is read, no build starts (a tag that moved since is not the one it built)
    const prior = d.offload ? readTagPending(cache, repo, tag) : undefined;
    let run: Awaited<ReturnType<typeof runCheckout>> | undefined;
    // the container's E2E start with a CI build started here, not after it: they use neither its result nor its tree's changes (both read `dir` as it is
    // after the worktree is added; with the steps on the host, `dir` is packed while they run in it, without what git ignores), so a run takes the longer of the two. Started once; a result no early exit below reads is still awaited in `finally`.
    // A build left by an earlier run is read first (a record that cannot be read starts no build), so there the E2E start where their result is read
    const startE2E = () => {
      e2e ??= runContainerE2E(dir, { ...d, offload: d.e2eOffload ?? d.offload, self: d.containerE2E });
      // a rejection is read where the result is used; until then (or never, on an early exit) it must not be unhandled
      e2e.catch(() => undefined);
    };
    const timed = async (go: () => ReturnType<typeof runCheckout>) => {
      const at = () => new Date(d.now?.() ?? Date.now()).toISOString();
      d.log(`${tag}: CI のビルドを始める（${at()}）`);
      try {
        return await go();
      } finally {
        d.log(`${tag}: CI のビルドが終わった（${at()}）`);
      }
    };
    const workspace = d.workspace?.(root);
    const x = { ...(d.imageRoot ? { imageRoot: d.imageRoot } : {}), ...(workspace ? { workspace } : {}) };
    if (prior && prior.sha === sha) {
      d.log(`${tag}: 始まっているビルド ${prior.build} の結果を待つ（新しくは始めない）`);
      try {
        run = await timed(() => runCheckout(dir, env, `tag-ci-${repo.replaceAll("/", "_")}`, { ...d, offload: resumed(d.offload!, prior.build) }, cache, undefined, repo, true, false, undefined, undefined, workspace ? { workspace } : {}));
      } catch (e) {
        if (!(e instanceof BuildGone)) throw e;
        // a younger one may be a blip (the read failed, the build still runs): the record stays for the next run, which reads it again (as local-ci's pending records)
        if ((d.now?.() ?? Date.now()) - prior.at <= BUILD_LOG_KEEP_MS) {
          d.log(`${tag}: ビルド ${prior.build} の結果を読めない。記録を残し、次の実行で読む（新しくは始めない）`);
          return { held: prior.build };
        }
        d.log(`${tag}: ビルド ${prior.build} の結果を書けない（ログは 7 日で消える）。記録を消して回し直す`);
        clearTagPending(cache, repo, tag);
      }
    }
    if (!run) {
      // a checkout without the list (another repository) has no recordings to ask for; one that cannot say is not judged
      if (requireRecordings() && existsSync(join(dir, "scripts/fixtures.ts"))) {
        const vars = Object.entries(env).map(([k, v]) => `${k}=${v}`);
        const listed = await d.sh(["env", "-i", ...vars, process.execPath, "scripts/fixtures.ts", "list"], dir).catch(() => null);
        if (listed === null) return { missing: ["（録画の一覧を読めなかった）"] };
        const missing = listed.split("\n").filter((l) => l.startsWith("missing ")).map((l) => l.slice("missing ".length));
        if (missing.length > 0) return { missing };
      }
      // the host installs sb-offload at its boot and this code comes with a merge: an older one would take --base-tree for the command
      // (and every step would fail), so the tar goes only where sb-offload names the flag; the check stays for the next new flag
      const knows = d.offload ? (await d.offload.knows?.("--base-tree")) !== false : false;
      if (d.offload && !knows) d.log(`${tag}: sb-offload が --base-tree を知らない（ホストの次の起動で入る）。比べるタグを渡さずに回す`);
      // the compared commit is resolved once: the tar is packed from that id and the reuse key names the same id (a fetch in between moves neither)
      const baseSha = knows ? (await d.sh(["git", "-C", root, "rev-parse", "--verify", `${before ?? "origin/main"}^{commit}`])).trim() : undefined;
      const baseTree = baseSha ? await baseTreeTar(baseSha, root, join(tmp, "base.tar"), d.sh) : undefined;
      // the build's id is written down as soon as it has started: a run cut off then leaves its result to the next run
      const started = d.offload ? (build: string) => writeTagPending(cache, { repo, tag, sha, before: before ?? null, build, at: Date.now() }) : undefined;
      startE2E();
      // what this build takes besides the tag's tree: the commit itself, the commit it compares with and another repository's ci image.
      // One that cannot be named is not reused (and its build is no one's to reuse)
      const input = (() => {
        try {
          return reuseInput(sha, baseSha, d.imageRoot);
        } catch {
          return undefined;
        }
      })();
      run = await timed(() => runCheckout(dir, env, `tag-ci-${repo.replaceAll("/", "_")}`, d, cache, undefined, repo, true, false, started, baseTree, { ...x, ...(input !== undefined ? { reuse: { hours: reuseHours(process.env), input } } : {}) }));
    }
    // sb-offload could not start the build: no step ran, so there is nothing to record or to judge
    if (run.notStarted) {
      // a build whose setup failed has left its record: reading it again would end the same way, so the next run builds anew
      if (run.notStarted.setup) clearTagPending(cache, repo, tag);
      return { notStarted: run.notStarted };
    }
    await recordMeasures(repo, root, dir, tag, sha, d);
    // every failed step: a perf step's failure does not stop bun test
    const failed = run.results.filter((x) => x.code !== 0);
    // the perf steps do not count toward the result (runCheckout lets them all keep going): only the others' failures are the tag's, and the perf-ratchet's lines are a warning in the Release
    let counted = failed.filter((f) => !isPerfStep(f));
    // bun test alone failed with (fail) lines: what the registry at this tag's commit names, in date, is no failure (the same rule as local-ci's: subtractKnown)
    let known: KnownResult | undefined;
    const bunFail = counted.length === 1 && counted[0]!.name === "bun test" && (counted[0]!.fails ?? []).some((l) => l.startsWith("(fail) ")) ? counted[0]! : undefined;
    const bunOutput = run.outputs["bun test"];
    if (bunFail && bunOutput !== undefined) {
      // a registry that cannot be read takes nothing off and says so: it must not stop the walk at this tag
      const registry = await readKnownFailures(d.sh, root, sha).catch((e: unknown) => (e as Error).message.split("\n")[0]!);
      const s = typeof registry === "string" ? null : subtractKnown(bunOutput, bunFail.fails!, registry, d.today ?? new Date().toISOString().slice(0, 10));
      if (typeof registry === "string") known = { subtracted: [], expired: [], unreadable: registry };
      else if (s) {
        if (s.subtracted.length || s.expired.length) known = { subtracted: s.subtracted, expired: s.expired };
        counted = s.rest.length === 0 ? [] : [{ ...bunFail, fails: s.rest }];
      }
    }
    const perfFailed = failed.some((f) => isPerfStep(f));
    const p = run.perf;
    // the check's lines when it judged (even with the base step failed before it), the fixed line when the bench failed or the check stopped before judging; the base's reason after them
    const warnings = !perfFailed ? [] : [
      ...(p && !p.unknown ? [...p.raised, ...p.grew, ...p.improved, ...p.over] : [`${PERF_NO_VERDICT}（bench が落ちたか、check が判定の前に止まった）`]),
      ...(p?.reasons ?? []).map((r) => `${PERF_NOT_COMPARED}: ${hidePaths(r.replace(/^perf-base: /, ""))}`),
    ];
    // the container's E2E are not steps of scripts/ci.ts (not measured under the rootless docker the ci build starts for the steps): each is a build of its own, and one that fails counts toward the result like any step
    startE2E();
    const container = await e2e!;
    // a script not judged leaves the tag unmarked only when nothing else failed: a failure found is written (an unmarked tag can be promoted)
    if (container.notStarted && counted.length === 0 && container.fails.length === 0) return { notStarted: container.notStarted };
    counted = [...counted, ...container.fails.map((f) => ({ name: f.name, run: `bash ${f.name}`, code: 1, seconds: 0, tail: f.tail, fails: f.tail.split("\n") }))];
    // the Release keeps 20 lines: each failed step gets its share
    const fails = counted.flatMap((f) => (f.fails ?? []).slice(0, Math.floor(20 / counted.length)));
    const test = run.outputs["bun test"];
    const selection = test !== undefined ? await selectionLine(test, before, dir, env, d) : undefined;
    // every step ran and bun test passed: its seconds and the type check's against the ceilings; a CI without those steps is not compared
    const bunTest = run.results.find((x) => x.name === "bun test");
    // a build off the host is another machine: its seconds are not the host's `local` ceilings' (docs/design/local-ci-offload.md), as local-ci leaves them out too
    const compared = !d.offload && run.results.length === run.steps.length && bunTest?.code === 0 && existsSync(join(dir, "scripts/ci.ts"));
    // a CI without those steps (stepSeconds throws) or a budget that cannot be read compares nothing: the result stays
    const durations = compared ? await (async () => durationOver(dir, stepSeconds(run.results)))().catch(() => []) : [];
    const step = counted.length ? counted.map((f) => f.name).join(" / ") : undefined;
    // by each step's command, which the Release does not keep (a named step writes its name only): the code's when any step's is
    // (a container E2E that exited non-zero ran the tag's own scripts: the code's)
    const causes = counted.map((f) => (container.fails.some((c) => c.name === f.name) ? "コードの失敗" : classifyCause(f.run, f.fails ?? [])));
    const cause: Cause | undefined = causes.length ? (causes.includes("コードの失敗") ? "コードの失敗" : "ホストに足りないもの") : undefined;
    const hide = (l: string) => hidePaths(l, { [dir]: "<checkout>", [tmp]: "<tmp>" });
    return { sha, ok: counted.length === 0, step, note: container.note, fails: fails.map(hide), warnings: warnings.map(hide), durations: durations.map(hide), selection, ...(known ? { known } : {}), ...(cause ? { cause } : {}) };
  } finally {
    // an E2E build still running reads `dir`: it ends (its result is dropped) before the tree goes
    await e2e?.catch(() => undefined);
    await d.sh(["git", "-C", root, "worktree", "remove", "--force", dir]).catch(() => undefined);
    rmSync(dir, { recursive: true, force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Walks the tags of `repo` (its clone at `root`) newest first: see the file's comment. `cache`: the worktrees and failure logs (~/.cache; tests give their own). */
export async function tagCi(d: TagCiDeps, repo: string, root: string, cache = join(homedir(), ".cache"), host: HostAws = hostAws()): Promise<TagCiEntry[]> {
  return walkTags(d, repo, root, cache, host);
}

async function walkTags(d: TagCiDeps, repo: string, root: string, cache: string, host: HostAws): Promise<TagCiEntry[]> {
  // one heavy slot for the whole run (every tag it walks): the same as local-ci, whose steps it runs with every test; off the host the build holds the load, not this process
  const slot: TagCiDeps["slot"] = d.offload ? (_name, fn) => fn() : d.slot;
  return slot(`tag-ci ${repo}`, async () => {
    await d.sh(["git", "-C", root, "fetch", "-q", "origin", "--tags", "--force"]);
    // a recording made since the last run reaches the branch, and one this host lost comes back before the check reads the folder
    if (d.sync && requireRecordings()) {
      try {
        await d.sync();
      } catch (e) {
        d.log(`録画を枝と同期できなかった（${(e as Error).message}）`);
      }
    }
    // a tag left without a Release would stop every run here until someone made it by hand (v1.149.0, v1.166.0)
    if (d.repair) {
      try {
        for (const t of await d.repair()) d.log(`${t}: Release が無かったので作った（タグの push の後の作成が失敗していた）`);
      } catch (e) {
        d.log(`Release の欠けを作れなかった（${(e as Error).message}）`);
      }
    }
    const tags = await listTags(root, d.sh);
    const recorded = recordedOf(tags, repo, root, d.sh, d.results);
    const out: TagCiEntry[] = [];
    for (const [i, tag] of tags.entries()) {
      let sha: string;
      let known: "pass" | "fail" | null;
      try {
        // a run of one commit (`--sha`) judges it whatever is recorded, so it does not ask for the records: it judges also where they cannot be read
        ({ sha, result: known } = d.sha ? { sha: (await d.sh(["git", "-C", root, "rev-parse", `${tag}^{commit}`])).trim(), result: null } : await recorded(tag));
      } catch (e) {
        // no answer is not "no result": a tag the app judged would run again, and its Release would get a second result
        d.log(`${tag}: タグの CI の記録をアプリから読めない（${(e as Error).message}）。何も回さない`);
        break;
      }
      if (d.sha && sha !== d.sha) continue;
      const body = await d.sh(["gh", "release", "view", tag, "-R", `github.com/${repo}`, "--json", "body", "-q", ".body"]).catch(() => null);
      if (body === null) {
        d.log(`${tag}: release が無いか読めない（release-tag.ts で作る）。ここで止める`);
        break;
      }
      if (known && !d.sha) {
        d.log(`${tag}: 結果あり（${known}）`);
        out.push({ tag, sha, result: known, ran: false });
        break;
      }
      d.log(`${tag}（${sha.slice(0, 7)}）を回す`);
      const r = await runTag(tag, tags[i + 1], sha, repo, root, d, cache);
      if (r.missing) {
        d.log(`${tag}: 録画が足りないので判定しない（印は書かない）: ${r.missing.join(" ")}`);
        d.onSkip?.(tag, r.missing);
        break;
      }
      // a build of this tag whose result could not be read yet: no mark, the walk stops (the next run reads it)
      if (r.held !== undefined) break;
      // the build could not be started: what the host lacks, not how the tag is (as the missing recordings): no mark, no request, the walk stops
      if (r.notStarted) {
        d.log(`${tag}: ${notStartedLines(r.notStarted)}\n${tag}: 判定しない（印は書かない）`);
        break;
      }
      await d.sh(["gh", "release", "edit", tag, "-R", `github.com/${repo}`, "--notes-file", "-"], undefined, `${body.trimEnd()}${resultSection(r, host)}`.trimStart());
      // the result is the job's from here on: kept before the follow-ups below, which read older Releases and may be cut
      out.push({ tag, sha, result: r.ok ? "pass" : "fail", ran: true, ...(r.ok ? {} : { step: hidePaths(r.step ?? ""), fails: r.fails, ...(r.cause ? { cause: r.cause } : {}) }) });
      d.onJudged?.(out);
      clearTagPending(cache, repo, tag);
      d.log(`${tag}: ${r.ok ? "pass" : "fail"}${r.warnings.length ? `（perf の警告 ${r.warnings.length} 件）` : ""}`);
      // only the newest tag's window closes (i === 0: a --sha run of an older tag skips the newer ones and is not it)
      if (d.onPerfStreak) await perfStreakOf(d, tag, sha, r.ok, r.warnings, tags.slice(i + 1), repo, root, i === 0);
      if (r.ok) break;
      if (out.length === 1 && (!d.follows || (await d.follows()))) await d.onNewest?.(out);
      if (d.sha) break;
      if (out.filter((e) => e.ran).length >= MAX_TAG_RUNS) {
        d.log(`${MAX_TAG_RUNS} タグ回したので遡りをここで止める`);
        break;
      }
    }
    return out;
  }, (result) => tagCiHeavyExit(result as TagCiEntry[]));
}

/**
 * The warnings of the results of the PERF_STREAK - 1 tags after `tag` that the app has a result of, newest first; with all of them read,
 * d.onPerfStreak is told the keys that streak (none too: a run with no warning can close a request). Only every few tags gets a result (the tag CI runs the newest tag on each
 * scheduled run), so the tags without a result are passed over with no count of their own: the read stops at those results or at a
 * Release that cannot be read.
 */
async function perfStreakOf(d: TagCiDeps, tag: string, sha: string, ok: boolean, lines: string[], older: string[], repo: string, root: string, newest: boolean): Promise<void> {
  try {
    const earlier: PerfRun[] = [];
    let measured = perfMeasured(ok ? "pass" : "fail", lines);
    const recorded = recordedOf(older, repo, root, d.sh, d.results);
    for (const t of older) {
      if (earlier.length >= PERF_STREAK - 1) break;
      const { sha: s, result } = await recorded(t);
      const body = await d.sh(["gh", "release", "view", t, "-R", `github.com/${repo}`, "--json", "body", "-q", ".body"]).catch(() => null);
      if (body === null) break;
      // the result is the app's record; the Release gives only the warning lines written with it
      if (result) {
        earlier.push({ tag: t, sha: s, lines: warningsOf(body) });
        measured &&= perfMeasured(result, earlier.at(-1)!.lines);
      }
    }
    if (earlier.length < PERF_STREAK - 1) return;
    await d.onPerfStreak!(tag, sha, perfStreak(lines, earlier.map((e) => e.lines)), lines, earlier, newest && measured);
  } catch (e) {
    d.log(`${tag}: perf の悪化が続いたかを読めなかった（${(e as Error).message}）`);
  }
}

/** The first tag of `tags` (newest first) whose result is pass, or null. Stops reading at it. */
export async function latestPass(tags: string[], resultOf: (tag: string) => Promise<"pass" | "fail" | null>): Promise<string | null> {
  for (const tag of tags) if ((await resultOf(tag)) === "pass") return tag;
  return null;
}

/** `--latest-pass`: see the file's comment. Reads the app's records of `repo`'s tag CI jobs (it throws when they cannot be read); runs and edits nothing. */
export async function latestPassTag(sh: TagCiDeps["sh"], repo: string, root: string, containedIn: string | undefined, results: TagResults): Promise<string | null> {
  await sh(["git", "-C", root, "fetch", "-q", "origin", "--tags", "--force"]);
  const tags = await listTags(root, sh, containedIn);
  const recorded = recordedOf(tags, repo, root, sh, results);
  return latestPass(tags, async (tag) => (await recorded(tag)).result);
}

/** `--latest-pass`, `--contained-in <commit>` and `--local` (every step here, not in the build off the host) taken off the arguments; the rest is for resolveRepo. */
export function parseArgs(args: string[]): { latestPass: boolean; containedIn: string | undefined; local: boolean; sha: string | undefined; rest: string[] } {
  const at = args.indexOf("--contained-in");
  const containedIn = at < 0 ? undefined : args[at + 1];
  if (at >= 0 && (!containedIn || containedIn.startsWith("--"))) throw new TargetError("--contained-in の後にコミットを書く");
  const shaAt = args.indexOf("--sha");
  const sha = shaAt < 0 ? undefined : args[shaAt + 1];
  if (shaAt >= 0 && !/^[0-9a-f]{40}$/.test(sha ?? "")) throw new TargetError("--sha の後に 40 桁のコミットを書く");
  const latestPass = args.includes("--latest-pass");
  if (at >= 0 && !latestPass) throw new TargetError("--contained-in は --latest-pass と一緒に使う");
  return { latestPass, containedIn, local: args.includes("--local"), sha, rest: args.filter((a, i) => a !== "--latest-pass" && a !== "--local" && (at < 0 || (i !== at && i !== at + 1)) && (shaAt < 0 || (i !== shaAt && i !== shaAt + 1))) };
}

/** The builds off the host to run in: none with `--local`, else the host's (none where `sb-offload` is not on PATH), as local-ci chooses. */
export const offloadFor = (local: boolean, host: () => Offload | undefined = hostOffload): Offload | undefined => (local ? undefined : host());

/** What failed in a tag run now, as the app's record keeps it (at most 20 lines, as the Release); undefined for a pass and for lines with a value usable for auth. */
function failedOf(e: TagCiEntry): { step: string; fails: string[] } | undefined {
  if (e.result === "pass" || e.step === undefined) return undefined;
  const failed = { step: hidePaths(e.step), fails: (e.fails ?? []).slice(0, 20).map((l) => hidePaths(l)) };
  return findSecrets([failed.step, ...failed.fails].join("\n"), hostAws()).length === 0 ? failed : undefined;
}

/**
 * `$J/result.json`, when the run is the app's job (`J` names the job's folder): the commits this run judged — the ones it ran, not a mark
 * read back from a Release — for the app to record as the job's result, a fail with its step and lines (left out, as in the
 * Release, when they hold a value usable for auth). A run that judged none writes an empty list.
 * Written after each tag the run judges (`onJudged`) and once more at the end, so a walk cut on an older tag keeps the newer ones.
 */
export function writeJobResult(dir: string | undefined, entries: TagCiEntry[], log: (l: string) => void = console.error): void {
  if (!dir) return;
  try {
    const file = join(dir, "result.json");
    writeFileSync(`${file}.tmp`, JSON.stringify({ judged: entries.filter((e) => e.ran).map((e) => ({ sha: e.sha, ok: e.result === "pass", failed: failedOf(e) })) }));
    renameSync(`${file}.tmp`, file);
  } catch (e) {
    log(`仕事の結果を書けなかった（${(e as Error).message}）`);
  }
}

/** 0 = the newest tag passed, 1 = it failed, 2 = nothing judged. */
export const tagCiExit = (entries: TagCiEntry[]): number => (entries[0] === undefined ? 2 : entries[0].result === "pass" ? 0 : 1);

/** The exit the run's `ops-kit heavy` history line records: null when no tag was run here (a result already written is not a run), 0 when every tag run passed, else 1. */
export function tagCiHeavyExit(entries: TagCiEntry[]): number | null {
  const ran = entries.filter((e) => e.ran);
  if (ran.length === 0) return null;
  return ran.every((e) => e.result === "pass") ? 0 : 1;
}

/** What `releaseCheckFollow` did: nothing to check, one check that judged (pass or fail), or one that could not judge. */
export type CheckFollow = "none" | "checked" | "undecided";

/**
 * The check before publication (scripts/release-check.ts), once per public tag: the newest prerelease of the public
 * repository `target` that is newer than its Latest and has no `[release-check]` mark is checked with `--record`, one
 * per run. The check takes its own heavy slot. Exit 0 and 1 are a pass and a fail that were recorded. Any other exit is
 * `"undecided"` and the line says which prerelease: 2 = the check could not judge and wrote no mark, so the next run
 * takes the same prerelease again; another code (release-check's `RECORD_FAILED_EXIT`) = it judged but the result
 * could not be written everywhere (the mark, Latest, or the request of a fail), which the run must not pass over.
 */
export async function releaseCheckFollow(d: { sh: TagCiDeps["sh"]; log: (line: string) => void; run: (argv: string[]) => Promise<number> }, target: string | null): Promise<CheckFollow> {
  if (!target) return "none";
  // imported here: public-stall.ts imports this file
  const { checkMark, prereleasesAfterLatest } = await import("./public-stall.ts");
  for (const r of await prereleasesAfterLatest(target, d.sh)) {
    if ((await checkMark(target, r, d.sh)) !== null) continue;
    const code = await d.run([process.execPath, "scripts/release-check.ts", r.tag, "--record"]);
    if (code === 0 || code === 1) {
      d.log(`公開前の確認: ${r.tag} は ${code === 0 ? "pass" : "fail"}`);
      return "checked";
    }
    d.log(code === 2 ? `公開前の確認: 判定できなかった（${r.tag}）` : `公開前の確認: 結果を記録できなかった（${r.tag}、exit ${code}）`);
    return "undecided";
  }
  return "none";
}

/** Only the scheduled run of this repository itself: not a `--repo` run, and not the `--sha` job a promotion waits for. */
export const shouldFollowReleaseCheck = (argv: string[], sha: string | undefined): boolean => !argv.includes("--repo") && sha === undefined;

/** The run's exit code with the check's outcome: a tag CI that passed ends with 2 when the check could not judge; a fail (1) and a tag CI that judged nothing (2) stay. */
export const exitWithCheck = (tagCi: number, follow: CheckFollow): number => (follow === "undecided" && tagCi === 0 ? 2 : tagCi);

/** The start of every tag-CI request's title: a pass comments on the open ones. */
export const REQUEST_TITLE = "要望: タグの CI が ";

/**
 * The request for a failed newest tag. The title is the step and a hash of its lines, so the same failure (same step,
 * same `(fail)` / `over:` / `raised:` lines) gets the same title and fileRequest files it once. No host paths; when the
 * step, its lines or the commits hold a value usable for auth, they are left out and a note says so.
 */
/** A failed line without bun's elapsed time at its end (`(fail) a > b [0.12ms]` -> `(fail) a > b`). */
export const untimed = (line: string): string => line.replace(/ \[\d+(?:\.\d+)?m?s\]$/, "");

export function failureRequest(
  r: { tag: string; sha: string; step: string; fails: string[]; lastPass: string | null; commits: string[]; repo?: string },
  date = new Date().toISOString().slice(0, 10),
  host: HostAws = hostAws(),
): { title: string; body: string } {
  const step = hidePaths(r.step);
  const fails = r.fails.map((l) => hidePaths(l));
  const commits = r.commits.map((l) => hidePaths(l));
  // the lines a Release keeps (at most 20): a fail read back from it gets the same title. bun's elapsed time
  // (`(fail) a > b [0.12ms]`) differs from run to run for the same failure: it is not part of the title
  const hash = createHash("sha256").update(fails.slice(0, 20).map(untimed).join("\n")).digest("hex").slice(0, 8);
  const range = r.lastPass ? `${r.lastPass}..${r.tag}` : null;
  const detail = [
    `手順: ${step}`,
    "行:",
    ...(fails.length ? fails.slice(0, 20).map((l) => `  ${l}`) : ["  （行なし）"]),
    `最後に通ったタグ: ${r.lastPass ?? "不明（遡りで見つからない。前のタグの Release の [tag-ci] を見る）"}`,
    // one squash merge per commit and one tag per merge: the count is all of `commits` (only 50 are listed)
    r.lastPass
      ? `戻す先の候補: ${r.lastPass}（${r.tag} まで ${r.commits.length} 件のマージ。戻すなら bun scripts/rollback-pr.ts ${r.lastPass} --repo ${r.repo ?? "<owner/name>"}）`
      : "戻す先の候補: 不明（最後に通ったタグが見つからない。前のタグの Release の [tag-ci] を見て、通ったタグを探す）",
    ...(range ? [`その間のコミット（${range}）:`, ...(commits.length ? commits.slice(0, 50).map((l) => `  ${l}`) : ["  （なし）"])] : []),
  ];
  const safe = findSecrets([step, ...detail].join("\n"), host).length === 0;
  // the title is the failure's alone (the step and the lines a Release keeps, as resultSection checks them): the commits
  // differ from run to run for the same failure
  const named = findSecrets([step, ...fails.slice(0, 20)].join("\n"), host).length === 0;
  const title = `${REQUEST_TITLE}${named ? step.slice(0, 80) : "（名前を書けない手順）"} で落ちる（${hash}）`;
  const body = [
    "## 要望",
    `タグの CI で最新のタグ ${r.tag} が落ちた。直してほしい（派生 PBI が無いまま後のタグが通れば、タグの CI が閉じる。派生 PBI があればその PBI が閉じる）。`,
    "",
    "````text",
    `落ちたタグ: ${r.tag}（${r.sha.slice(0, 7)}）`,
    ...(safe ? detail : ["（手順の名前・行・コミットに認証に使える値が含まれるので書かない。実行したホストの記録（~/.cache の下）を見る）"]),
    "````",
    "",
    `結果の全文は落ちたタグの Release の \`## CI\`（\`gh release view ${r.tag} --json body -q .body\`）。`,
    "",
    "## 出典",
    "- 誰の言葉: 定期の検査",
    `- いつ: ${date}`,
    "- 経路: タグの CI（scripts/tag-ci.ts）",
    "",
    "## 添付",
    "なし",
    "",
    "## 派生 PBI",
    "",
    "## 解釈メモ",
    "- 同じ手順・同じ行の失敗は同じ題になる。次のタグも同じく落ちればこの要望にコメントが付き、あとのタグが通れば、`## 派生 PBI` に番号が無ければ「<タグ> で通った」とコメントして閉じる。番号があれば「<タグ> で通った」を最初の 1 回だけ付けて閉じない。閉じた後に同じ失敗が起きると新しい要望が立つ",
  ].join("\n");
  return { title, body };
}

export interface FollowDeps {
  sh: TagCiDeps["sh"];
  /** The results the app has on record (`TagResults`): the last tag that passed, the tags the public sync waits on. */
  results: TagResults;
  /** The app's records alone, without what this run judged (the run's job has not ended): the result before a commit's own. */
  history: TagHistory;
  log: (line: string) => void;
  file: (req: { title: string; body: string }) => Promise<Filed>;
  comment: (ref: string, body: string) => Promise<void>;
  /** Comments the body (null: already said), then closes the request (the public stall watch and a pass over a request with no derived PBI). */
  close: (ref: string, body: string | null) => Promise<void>;
  open: () => Promise<OpenRequest[]>;
  /** An open request's body and comments: a comment already there is not posted again. */
  text: (ref: string) => Promise<string>;
  /** With --repo: where the request's text goes instead of filing it. */
  print: (text: string) => void;
  /** Called from onNewest, before the walk has judged the older tags (markedFailBefore does not read past an unmarked one). */
  walking?: boolean;
}

/**
 * The run's file: a title filed earlier in the same run is not filed again, and the earlier request is returned as open.
 * The open list can lag behind a request just filed (GitHub's list), so the run remembers its own titles; across runs the
 * list is up to date and fileRequest's own check holds. A filing that throws after its output named the new request (it can
 * fail after creating it, setting the Project Status) is remembered too; one that throws before creating anything is not,
 * so the run's next call still files it.
 */
export function fileOncePerRun(file: (req: { title: string; body: string }, out: (o: string) => void) => Promise<Filed>): (req: { title: string; body: string }) => Promise<Filed> {
  const filed = new Map<string, string>();
  return async (req) => {
    const earlier = filed.get(req.title);
    if (earlier !== undefined) return { open: earlier };
    let out = "";
    let r: Filed;
    try {
      r = await file(req, (o) => void (out += o));
    } catch (e) {
      const n = filedNumber(out);
      const created = n !== null ? `#${n}` : filedLocalId(out);
      if (created !== null) filed.set(req.title, created);
      throw e;
    }
    filed.set(req.title, "open" in r ? r.open : r.filed !== null ? `#${r.filed}` : (r.localId ?? "番号不明"));
    return r;
  };
}

/** The `## CI` sections resultSection added to a Release's body, oldest first. */
const sectionsOf = (releaseBody: string): string[] => releaseBody.split(/^## CI$/m).slice(1);

/** The failed step and its lines as resultSection wrote them in a Release's body (the last ones), or null when it wrote none. */
export function failedIn(releaseBody: string): { step: string; fails: string[] } | null {
  const m = [...releaseBody.matchAll(/^`(.*)` が落ちた:\n((?: {4}.*(?:\n|$))*)/gm)].at(-1);
  return m ? { step: m[1]!, fails: m[2]!.split("\n").filter(Boolean).map((l) => l.slice(4)) } : null;
}

/**
 * The result before the newest tag's own, from the app's records: the one recorded for the same commit before it (a
 * commit judged twice), else the newest older tag's that has one, read as passBefore reads (at most 50). A run that judged the tag now is not in the record until its job ends, so the record's last result
 * is the one before; a result read from the record is that last one. A fail gives its step and lines from the same
 * record, or from `entries` for a tag this walk judged (its job has not ended, so the record does not hold it yet); a pass, a fail recorded without them (a record from before they were kept), or nothing found, null. `walking` = asked from onNewest, before the walk has judged the older tags: a tag with no result yet may
 * be judged by this same walk, so it is not read past then (the follow-up after the walk reads past what stayed
 * unjudged). Nothing is stored for it.
 */
async function markedFailBefore(entries: TagCiEntry[], repo: string, root: string, sh: TagCiDeps["sh"], walking: boolean, results: TagResults, history: TagHistory): Promise<{ step: string; fails: string[] } | null> {
  const newest = entries[0]!;
  const recordedHere = await history(repo, newest.sha);
  const same = newest.ran ? recordedHere.last : recordedHere.before;
  if (same === "pass") return null;
  if (same === "fail") return (newest.ran ? recordedHere.lastFailed : recordedHere.beforeFailed) ?? null;
  const tags = await listTags(root, sh);
  const older = tags.slice(tags.indexOf(newest.tag) + 1, tags.indexOf(newest.tag) + 51);
  const recorded = recordedOf(older, repo, root, sh, results);
  for (const t of older) {
    const { sha, result } = await recorded(t);
    if (result === "pass") return null;
    if (result === "fail") {
      const now = entries.find((e) => e.ran && e.sha === sha);
      return (now ? failedOf(now) : (await history(repo, sha)).lastFailed) ?? null;
    }
    if (walking) return null;
  }
  return null;
}

export type Cause = "コードの失敗" | "ホストに足りないもの";
/** The line of a fail's class in the Release's `## CI` (resultSection), after the failed lines. */
const CAUSE_LINE = "原因の分類: ";

/** The class written in the last `## CI` of a Release's body (resultSection), or null (a pass, or none written). */
export function causeIn(releaseBody: string): Cause | null {
  return (new RegExp(`^${CAUSE_LINE}(コードの失敗|ホストに足りないもの)$`, "m").exec(sectionsOf(releaseBody).at(-1) ?? "")?.[1] as Cause | undefined) ?? null;
}

/**
 * Whose fault a failed step is, from its command and the lines it kept (local-ci's failLines), with a fixed rule: a line
 * naming a failed test or measure, or a cut for making no progress, is the code's; an off-host build's end other than a
 * cut (`sb-offload: exit 1（ビルドの失敗）`: the build could not run) is the host's. A step that kept no line is read by
 * what it runs: the repository's own `bun` command (a type check, a check script, the install from the lockfile) is the
 * code's; another program (`sam validate …`: a command the host lacks keeps no line) is the host's. Classed when the steps
 * run (the Release keeps a named step's name only) and written with the result (`原因の分類:`), so a fail read back gets
 * the same class. The limit: such a program failing on the repository's own content reads as the host's too; the request
 * names the step for the reader.
 */
export function classifyCause(command: string, fails: string[]): Cause {
  const code = (l: string) => l.startsWith("(fail)") || l.includes("over:") || /^(?:raised|improved|grew): /.test(l) || l.startsWith("無進捗で打ち切り") || l.startsWith("sb-offload: exit 124");
  if (fails.some(code)) return "コードの失敗";
  if (fails.some((l) => l.startsWith("sb-offload: exit "))) return "ホストに足りないもの";
  return /^bunx?\s/.test(command.trim()) ? "コードの失敗" : "ホストに足りないもの";
}

/** The newest tag before `tag` that the app's records say passed, read without running (at most 50). */
async function passBefore(tag: string, repo: string, root: string, sh: TagCiDeps["sh"], results: TagResults): Promise<string | null> {
  const tags = await listTags(root, sh);
  const before = tags.slice(tags.indexOf(tag) + 1, tags.indexOf(tag) + 51);
  const recorded = recordedOf(before, repo, root, sh, results);
  for (const t of before) if ((await recorded(t)).result === "pass") return t;
  return null;
}

/** The newest tag before the walk's last one that passed (a pass the walk met first, else the app's records). */
async function lastPassBefore(entries: TagCiEntry[], repo: string, root: string, sh: TagCiDeps["sh"], results: TagResults): Promise<string | null> {
  return entries.find((e) => e.result === "pass")?.tag ?? passBefore(entries.at(-1)!.tag, repo, root, sh, results);
}

const PASS_CLOSE_REASON = "派生 PBI が無いのでタグの CI が閉じた（原因は PBI を経ずに直った）";

/**
 * See the file's comment. `self` = Switchboard itself (no --repo). It runs on every run, for the newest
 * tag whether it was run now or read from before, and says only what the open request does not say yet: a run whose
 * filing or comment failed is made up by the next one. A fail read from before is read back from its Release,
 * with --repo from the app's record.
 */
export async function followUp(entries: TagCiEntry[], repo: string, root: string, self: boolean, d: FollowDeps, date?: string, host?: HostAws): Promise<void> {
  const newest = entries[0];
  if (!newest) return;
  if (newest.result === "pass") {
    if (!self) return;
    const said = `${newest.tag} で通った`;
    for (const o of (await d.open()).filter((o) => o.title.startsWith(REQUEST_TITLE))) {
      // one request's failure does not stop the others: the next run reads the same text and makes it up
      try {
        const text = await d.text(o.ref);
        const lines = text.split("\n").map((l) => l.trim());
        if (derivedPbisOf(text).length === 0) {
          // the reason line, not the tag line: a newer tag may have passed since the comment whose close failed
          await d.close(o.ref, lines.includes(PASS_CLOSE_REASON) ? null : [said, PASS_CLOSE_REASON].join("\n"));
          d.log(`要望 ${o.ref}: ${said}。派生 PBI が無いので閉じた`);
        } else if (!lines.some((l) => l.endsWith(" で通った"))) {
          await d.comment(o.ref, said);
          d.log(`要望 ${o.ref}: ${said}とコメントした`);
        }
      } catch (e) {
        d.log(`要望 ${o.ref}: 閉じる・コメントができなかった（${e instanceof Error ? e.message : String(e)}）`);
      }
    }
    return;
  }
  const readBack = newest.ran ? null : await d.sh(["gh", "release", "view", newest.tag, "-R", `github.com/${repo}`, "--json", "body", "-q", ".body"]);
  // with --repo a fail read back is compared with the one before it: both come from the app's record, not from the Release
  const failed = readBack === null ? { step: newest.step ?? "", fails: newest.fails ?? [] } : self ? failedIn(readBack) : ((await d.history(repo, newest.sha)).lastFailed ?? null);
  if (failed === null) {
    d.log(`${newest.tag}: ${self ? "Release に落ちた手順が書かれていない（認証に使える値で省いた）" : "アプリの記録に落ちた手順が無い（認証に使える値で省いたか、残す前の記録）"}。要望は立てない`);
    return;
  }
  const lastPass = await lastPassBefore(entries, repo, root, d.sh, d.results);
  const commits = lastPass ? (await d.sh(["git", "-C", root, "log", "--format=%h %s", `${lastPass}..${newest.tag}`])).split("\n").filter(Boolean) : [];
  const req = failureRequest({ tag: newest.tag, sha: newest.sha, ...failed, lastPass, commits, repo }, date, host);
  if (!self) {
    // the same step as the result before (the request's title is the step and its lines' hash): the failure stays
    const before = await markedFailBefore(entries, repo, root, d.sh, d.walking ?? false, d.results, d.history);
    if (before === null || failureRequest({ tag: newest.tag, sha: newest.sha, ...before, lastPass: null, commits: [], repo }, date, host).title !== req.title) {
      d.print(`要望は立てない（--repo）。止まった理由として報告する:\n${req.title}\n\n${req.body}`);
      return;
    }
  }
  // run now: from the commands; read back: the class the run wrote, else (a Release written before the class was) the written step
  const cause = `（分類: ${newest.cause ?? (readBack === null ? null : causeIn(readBack)) ?? classifyCause(failed.step, failed.fails)}）`;
  const r = await d.file(req);
  if (!("open" in r)) {
    // a request the app stores before GitHub numbers it is named by its localId
    const ref = r.filed !== null ? `#${r.filed}` : (r.localId ?? "番号不明");
    d.log(`要望を立てた: ${ref}`);
    if (!self) d.log(`要望: ${ref}${cause}`);
    return;
  }
  // the request's body (filed for this tag) or an earlier comment names the tag and its commit
  const named = `${newest.tag}（${newest.sha.slice(0, 7)}）`;
  const said = await d.text(r.open);
  if (!said.includes(named)) {
    await d.comment(r.open, `${named}でも同じ失敗`);
    d.log(`要望: 既存 ${r.open} にコメントした（起票しない）`);
  }
  if (!self) d.log(`要望: ${r.open}${cause}`);
  // filed before the walk, or by a run cut after it: a nearer pass narrows the commits
  if (lastPass && !said.includes(`最後に通ったタグ: ${lastPass}`)) await d.comment(r.open, `最後に通ったタグ: ${lastPass}（間のコミット ${commits.length} 件）。戻す先の候補: ${lastPass}（間のマージ ${commits.length} 件。戻すなら bun scripts/rollback-pr.ts ${lastPass} --repo ${repo}）`);
}

/** The title of the request for a key that stayed out PERF_STREAK results in a row. */
export const perfStreakTitle = (key: string): string => `perf が悪化し続けている: ${key}`;

/**
 * One request per key (`type:request`, `誰の言葉: 定期の検査`); one already open with the same title gets no comment.
 * When `newest` (the first run of the walk, so the newest tag's window), each open request whose key stands in none of
 * the PERF_STREAK results' warnings (`lines` = the run's own, `earlier` the two before) is closed with the three tags
 * in what it says, derived PBI or not. A close that fails is logged and the next request goes on.
 */
export async function perfStreakFollow(tag: string, sha: string, keys: string[], lines: string[], d: FollowDeps, date = new Date().toISOString().slice(0, 10), earlier: PerfRun[] = [], newest = false): Promise<void> {
  const named = `${tag}（${sha.slice(0, 7)}）`;
  for (const key of keys) {
    const of = (ls: string[]) => ls.filter((l) => perfKeys([l])[0] === key).map((l) => `    ${hidePaths(l)}`);
    // each tag of the streak with its own line for the key, this run first
    const mine = [{ tag, sha, lines }, ...earlier].flatMap((r) => [`  ${r.tag}（${r.sha.slice(0, 7)}）:`, ...of(r.lines)]);
    const req = {
      title: perfStreakTitle(key),
      body: [
        "## 要望",
        `タグの CI の perf の警告で、\`${key}\` が ${PERF_STREAK} 回の実行続けて天井を超えた・増えた（\`over:\` / \`grew:\`）。揺れではなく悪化の形なので、原因を絞って直してほしい（perf を測った直近 ${PERF_STREAK} 回の結果の警告にこの数が出なくなれば、タグの CI が閉じる。派生 PBI があっても）。`,
        "",
        "````text",
        `続いたタグ: ${named}（この実行が ${PERF_STREAK} 回目）`,
        "行:",
        ...mine,
        "````",
        "",
        `各タグの行は Release の \`## CI\` の「${PERF_WARNING_HEADING}」（\`gh release view ${tag} --json body -q .body\`）。1 回や 2 回の外れは揺れとして要望にしない（docs/design/perf.md の「Wobble and worsening」）。`,
        "",
        "## 出典",
        "- 誰の言葉: 定期の検査",
        `- いつ: ${date}`,
        "- 経路: タグの CI（scripts/tag-ci.ts）",
        "",
        "## 添付",
        "なし",
        "",
        "## 派生 PBI",
        "",
        "## 解釈メモ",
        `- 起票の後はタグごとのコメントを付けない。直近 ${PERF_STREAK} 回の警告に出なくなれば、3 つのタグを書いて閉じる。閉じた後にまた 3 回続けば新しい要望が立つ`,
      ].join("\n"),
    };
    const r = await d.file(req);
    if (!("open" in r)) d.log(`要望を立てた（perf の悪化 ${key}）: ${r.filed === null ? "番号不明" : `#${r.filed}`}`);
  }
  if (!newest) return;
  const runs = [{ tag, sha, lines }, ...earlier];
  const tags = runs.map((r) => `${r.tag}（${r.sha.slice(0, 7)}）`);
  for (const o of (await d.open()).filter((o) => o.title.startsWith(perfStreakTitle("")))) {
    try {
      const key = o.title.slice(perfStreakTitle("").length);
      if (runs.some((r) => perfKeys(r.lines).includes(key))) continue;
      // the tail, not the tags: a close that failed after its comment is retried by a later run of a newer tag
      const tail = `\`${key}\` が over: / grew: で出ていない（${PERF_STREAK} 回続けて）。タグの CI が閉じた`;
      const said = (await d.text(o.ref)).split("\n").some((l) => l.trim().endsWith(tail));
      await d.close(o.ref, said ? null : `${tags.join("・")}の perf の警告に ${tail}`);
      d.log(`要望 ${o.ref}: ${key} が ${PERF_STREAK} 回続けて出ていないので閉じた`);
    } catch (e) {
      d.log(`要望 ${o.ref}: 閉じることができなかった（${e instanceof Error ? e.message : String(e)}）`);
    }
  }
}

/** The repository and its clone from `[--repo <owner/name>]`, as local-ci's resolveTarget reads them (GitHub only: the results go on GitHub Releases). */
export async function resolveRepo(args: string[], cwd: string, scriptRoot: string, run: Deps["sh"]): Promise<{ repo: string; root: string }> {
  const at = args.indexOf("--repo");
  const unknown = args.filter((_, i) => at < 0 || (i !== at && i !== at + 1));
  if (unknown.length > 0) throw new TargetError(`知らない引数: ${unknown.join(" ")}`);
  const originAt = async (root: string) => (await run(["git", "-C", root, "remote", "get-url", "origin"]).catch(() => "")).trim();
  if (at < 0) {
    const url = await originAt(scriptRoot);
    const repo = remoteRepo(url);
    if (!repo) throw new TargetError(`${scriptRoot} の origin（${url ? "GitHub の owner/name として読めない URL" : "無し"}）から対象が分からない（--repo <owner/name> を付ける）`);
    return { repo, root: scriptRoot };
  }
  const repo = args[at + 1] ?? "";
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new TargetError(`--repo は owner/name の形で: ${repo || "（空）"}`);
  const root = (await run(["git", "-C", cwd, "rev-parse", "--show-toplevel"]).catch(() => {
    throw new TargetError(`${cwd} は git の作業ツリーでない（${repo} の作業ツリーから実行する）`);
  })).trim();
  const url = await originAt(root);
  const origin = remoteRepo(url);
  if (origin?.toLowerCase() !== repo.toLowerCase()) {
    throw new TargetError(`${root} の origin（${origin ?? (url ? "GitHub の owner/name として読めない URL" : "無し")}）が --repo ${repo} と違う（${repo} の作業ツリーから実行する）`);
  }
  return { repo, root };
}

const sh: TagCiDeps["sh"] = async (cmd, cwd, input) => {
  const p = Bun.spawn(cmd, { cwd, stdin: input === undefined ? "ignore" : new Blob([input]), stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")} failed: ${err.trim()}`);
  return out;
};

if (import.meta.main) {
  let t: { repo: string; root: string };
  let a: ReturnType<typeof parseArgs>;
  try {
    a = parseArgs(process.argv.slice(2));
    t = await resolveRepo(a.rest, process.cwd(), join(import.meta.dir, ".."), sh);
  } catch (e) {
    if (!(e instanceof TargetError)) throw e;
    console.error(`${e.message}\nusage: bun scripts/tag-ci.ts [--repo <owner/name>] [--local] [--sha <commit>]\n       bun scripts/tag-ci.ts --latest-pass [--contained-in <commit>] [--repo <owner/name>]`);
    process.exit(2);
  }
  if (a.latestPass) {
    const tag = await latestPassTag(sh, t.repo, t.root, a.containedIn, appTagResults).catch((e: Error) => {
      console.error(e.message);
      process.exit(2);
    });
    if (tag) console.log(tag);
    process.exit(tag ? 0 : 1);
  }
  // stdout is the JSON only
  const log = (l: string) => console.error(l);
  // fileRequest's own output goes to stderr: stdout is the JSON only
  // with --repo the request goes to that repository (currentRepo reads GH_REPO)
  const fdeps = process.argv.includes("--repo") ? fileDepsFor(t.repo) : FILE_DEPS;
  const file = fileOncePerRun((req, out) => fileRequest(req, { ...fdeps, out: (o) => { out(o); process.stderr.write(o); } }));
  const report = async (entries: TagCiEntry[], walking = false) => {
    try {
      await followUp(entries, t.repo, t.root, !process.argv.includes("--repo"), { sh, results, history: appTagHistory, log, file, comment: (ref, body) => commentRequest(ref, body, fdeps), close: (ref, body) => closeRequest(ref, body, fdeps), open: () => openRequests(fdeps), text: (ref) => requestText(ref, fdeps), print: log, walking });
    } catch (e) {
      console.error(`要望: 起票かコメントができなかった（${(e as Error).message}）`);
    }
  };
  // what this run judged is in the app's record only once the job has ended: the reads after the walk (the last pass, the public stall watch) take it from the run itself
  const judgedNow = new Map<string, "pass" | "fail">();
  const results: TagResults = async (repo, shas) => new Map([...(await appTagResults(repo, shas)), ...[...judgedNow].filter(([sha]) => shas.includes(sha))]);
  const missingOf: Record<string, string[]> = {};
  const onSkip = (tag: string, missing: string[]) => void (missingOf[tag] = missing);
  const repair = async () => {
    const at = (cmd: string[], input?: string) => {
      const p = Bun.spawnSync(cmd, { cwd: t.root, stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stderr: "inherit" });
      return { ok: p.exitCode === 0, out: p.stdout.toString().trim() };
    };
    // the same lock as release-tag.ts on this clone: the two would otherwise both create the missing Release
    return withReleaseLock(must(at, ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"]), () => repairReleases(at, t.repo));
  };
  // fixtures.ts's own clone is t.root without --repo; its output goes to stderr: stdout is the JSON only
  const sync = async () => void log((await sh([process.execPath, join(import.meta.dir, "fixtures.ts"), "sync"], t.root)).trim());
  const self = !process.argv.includes("--repo");
  const onPerfStreak = (tag: string, sha: string, keys: string[], lines: string[], earlier: PerfRun[], newest: boolean) =>
    perfStreakFollow(tag, sha, keys, lines, { sh, results, history: appTagHistory, log, file, comment: commentRequest, close: closeRequest, open: openRequests, text: requestText, print: log }, undefined, earlier, newest);
  const offload = offloadFor(a.local);
  const e2eOffload = !a.local && self ? containerE2EOffload() : undefined;
  // asked after the walk's fetch of the tags (a tag made since the job was asked for is in the list by then), once
  let followed: Promise<boolean> | undefined;
  const follows = () => (followed ??= judgesNewest(a.sha, t.root, sh));
  const entries = await tagCi({ sh, results, step, log, ...(a.sha ? { sha: a.sha, follows } : {}), onNewest: (e) => report(e, true), onJudged: (e) => writeJobResult(process.env.J, e, log), onSkip, repair, ...(self ? { sync, onPerfStreak, containerE2E: true as const } : {}), ...(offload ? { offload } : {}), ...(e2eOffload ? { e2eOffload } : {}), ...imageRootFor(t.root, join(import.meta.dir, "..")), workspace: (root) => workspaceSettingsOf(root), slot: (name, fn, exit) => withHeavySlot(name, fn, { exitOf: exit }) }, t.repo, t.root);
  console.log(JSON.stringify(entries));
  writeJobResult(process.env.J, entries, log);
  for (const e of entries) if (e.ran) judgedNow.set(e.sha, e.result);
  if (await follows()) await report(entries);
  if (!process.argv.includes("--repo")) {
    try {
      // imported here: public-stall.ts imports this file
      const { publicTarget, skipReason, stallFollow } = await import("./public-stall.ts");
      const skipped = Object.fromEntries(Object.entries(missingOf).map(([tag, missing]) => [tag, skipReason(missing)]));
      await stallFollow(t.repo, t.root, { sh, results, history: appTagHistory, log, file, comment: commentRequest, close: closeRequest, open: openRequests, text: requestText, print: log }, { target: publicTarget(t.root), skipped });
    } catch (e) {
      console.error(`公開の同期の見張り: 判定か起票ができなかった（${(e as Error).message}）`);
    }
  }
  let check: CheckFollow = "none";
  if (shouldFollowReleaseCheck(process.argv, a.sha)) {
    try {
      const { publicTarget } = await import("./public-stall.ts");
      // the check's output goes to stderr: stdout is the JSON only
      const run = async (argv: string[]) => {
        const p = Bun.spawn(argv, { cwd: join(import.meta.dir, ".."), stdin: "ignore", stdout: "pipe", stderr: "inherit" });
        for await (const chunk of p.stdout) process.stderr.write(chunk);
        return p.exited;
      };
      check = await releaseCheckFollow({ sh, log, run }, publicTarget(t.root));
    } catch (e) {
      console.error(`公開前の確認: 読めないか呼べなかった（${(e as Error).message}）`);
    }
  }
  process.exit(exitWithCheck(tagCiExit(entries), check));
}
