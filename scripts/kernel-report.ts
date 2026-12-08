/**
 * Kernel report (docs/design/process-kernel.md, K2 first step): the Tasks of a window grouped by their provenance — the
 * process candidate (with `--by-bundle`, also the skills bundle they were started with) — with, per group, how many, and the medians of their
 * duration, cost, the person's interventions and the instruction size. Observational: it shows n and leaves the judgement
 * to the reader; Tasks from before provenance was recorded are their own group.
 *
 *   bun scripts/kernel-report.ts [--days N] [--db <path>] [--json] [--by-bundle] [--baseline YYYY-MM-DD] [--repo-dir <git dir>]
 *   bun scripts/kernel-report.ts --backlog [--repository <owner/name>] [--repo-dir <dir>] [--json]
 *
 * `--backlog` is a different report: the marks (the `fields.kernel` fields of `ops.config.json`) on the open PBIs and requests
 * of the stored backlog — how many carry each choice, how many carry none — and the ones marked as fitting no candidate.
 * It reads the records the app shows (`readRecords`, stored values only: unsent edits laid over, the config's Project), not the
 * database, so `--db` does not apply to it. It needs the running app (`BACKLOG_URL`, as `ops-kit backlog` does) and exits 1 without it.
 *
 * Reads the Switchboard database read-only (`--db`, else `$SWITCHBOARD_HOME/switchboard.db`, else `~/.switchboard/switchboard.db`).
 */
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Provenance } from "../packages/protocol/src/index.ts";
import { readRecords, type StoredRecords } from "../ops-kit/src/backlog-client.ts";
import { findConfig, KERNEL_UNKNOWN, loadConfig } from "../ops-kit/src/config.ts";
import { currentRepo } from "./repo.ts";

export const NO_PROVENANCE = "記録なし";
/** Provenance recorded, but no process candidate named (a Task typed on Home): not the same as no record. */
export const NO_PROCESS = "候補なし";
export const SKILLS_PREFIX = 8;

export type ReasonKind = "button" | "auto" | "returned" | "other" | "none";

/** The words a button writes as its reason; `backlog stage <x>` (the stage buttons) is read by its prefix. */
const isButton = (reason: string) => reason === "direct button" || reason === "baseline button" || reason === "drive button" || reason === "bundle button" || reason.startsWith("backlog stage ");

/**
 * Who chose the process, from `processReason` (the words the choosers write): the button (`direct button`, `baseline button`, `drive button`,
 * `bundle button`, `backlog stage <action>`), the automatic choice (`auto direct: …` / `auto pipeline: …`), a direct Task sent back to the
 * pipeline (`direct returned`). No reason recorded (no provenance, or none named) is `none`; any other text is `other`.
 */
export function reasonKind(reason: string | null | undefined): ReasonKind {
  if (typeof reason !== "string" || !reason) return "none";
  if (isButton(reason)) return "button";
  if (reason.startsWith("auto ")) return "auto";
  if (reason === "direct returned") return "returned";
  return "other";
}

export type Stratum = {
  /** `<process id, 候補なし or 記録なし>`; with `byBundle`, `<that>@<skills hash prefix or ->` */
  key: string;
  process: string;
  skills: string;
  n: number;
  /** How many of the group's Tasks each kind of reason chose; sums to `n`. */
  reasons: Record<ReasonKind, number>;
  /** Done Tasks only (`status_at - created_at`); null when none is done. */
  durationMsMedian: number | null;
  /** Sum of the ledger's `cost_usd` per Task; null when no Task has a row. */
  costUsdMedian: number | null;
  /** `userInstructions + asks` of the Task's rules eval; null when no Task has one. */
  interventionsMedian: number | null;
  instructionBytesMedian: number | null;
};

/** One row of the "選び方の成績" table: how a kind of reason fared (see `reasonGroup`). */
export type ChoiceScore = { group: string; chosen: number; returned: number; merged: number };

export const DEFAULT_BASELINE = "2026-11-03";
export const OUTCOME_WINDOW_DAYS = 28;

/** The pull requests of one group (p0-pipeline or the rest) merged in a window, and how many of them were reworked (`reworkOf`). */
export type ReworkGroup = { n: number; reworked: number };
/**
 * One side (a 28-day window) of an outcome row: how many records it rests on, and their median (null when none). The rework
 * row has no median: `split` holds its two groups, and `n` is their sum (no `split` = git could not be read: no record).
 */
export type OutcomeSide = { n: number; value: number | null; split?: { p0: ReworkGroup; other: ReworkGroup } };
/**
 * One row of the "成果の条件" table: bytes = instruction size a Task starts with (median `instructionBytes`), closeDays = days
 * from a request's creation to its closing (median), rework = per group (p0-pipeline / the rest) the share of merged pull requests that were reworked.
 */
export type Outcome = { key: "bytes" | "closeDays" | "rework"; baseline: OutcomeSide; recent: OutcomeSide };

export type DriveRow = { process: string; pbis: number; costMedian: number | null; reviewRoundsMedian: number | null; reworked: number | null; merged: number; decisions: number; returned: number | null };

export type Report = { drive: DriveRow[]; days: number; since: number; tasks: number; byBundle: boolean; strata: Stratum[]; choices: ChoiceScore[]; baselineDate: string; outcomes: Outcome[];
  /** PR numbers merged in the window by a merge verdict that skipped the main review (the app's gate jobs); null when they could not be read. */
  directMerges: number[] | null;
  /**
   * The experiments registered in the window (`registered_at >= since`), and of those how many have a recorded decision
   * (`decided_at`) and how many of them changed the decision (`changed = 1`). `decided` and `changed` count only that subset, so
   * `registered - decided` (still waiting for the record) is never negative. `changedShare` is null when none is decided.
   * All zero when the database has no `experiments` table (an older daemon's).
   */
  experiments: { registered: number; decided: number; changed: number; changedShare: number | null } };

/**
 * The kind of reason, with the numbers a chooser writes into it left out so equal rules count together:
 * `direct button` / `baseline button` / `drive button` / `backlog stage <x>` → ボタン, `auto direct: <what> N 字 ≤ M` → `自動 direct: <what> ≤ M` (what was
 * measured — 本文 or 要望の文 — and the criterion's limit stay, the actual size goes), `auto pipeline: …` → 自動 pipeline, `direct returned` → 戻した.
 * Any other text is その他 (a schedule's reason), no reason at all is 理由なし.
 */
export function reasonGroup(reason: string | null | undefined): string {
  if (typeof reason !== "string" || !reason) return "理由なし";
  if (isButton(reason)) return "ボタン";
  if (reason.startsWith("auto direct")) {
    const m = /^auto direct:\s*(\S+)\s+\d+\s*字\s*≤\s*(\d+)/.exec(reason);
    return m ? `自動 direct: ${m[1]} ≤ ${m[2]}` : "自動 direct";
  }
  if (reason.startsWith("auto pipeline")) return "自動 pipeline";
  if (reason === "direct returned") return "戻した";
  return "その他";
}

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

type Row = { id: string; status: string; created_at: number; status_at: number; provenance: string | null };

/** The repository of each workspace's backlog (`workspaces.backlog_source`); a workspace without a readable one is left out. */
function workspaceRepos(db: Database): Map<string, string> {
  const repoOf = new Map<string, string>();
  for (const w of db.query("SELECT id, backlog_source FROM workspaces WHERE backlog_source IS NOT NULL").all() as Array<{ id: string; backlog_source: string }>) {
    try {
      const repo = (JSON.parse(w.backlog_source) as { repository?: string }).repository;
      if (repo) repoOf.set(w.id, repo);
    } catch {
      /* an unreadable source has no repository */
    }
  }
  return repoOf;
}

/** A merged pull request as the stored PR record holds it (`mergedAt` is null on records from before it was stored). */
/** `files` is null when the record has no file list (an older record or one past the importer's limit): unknown, not empty. */
type MergedPr = { repository: string; number: number; closes: number[]; mergedAt: string | null; files: string[] | null; mergeCommit: string | null };

/** The stored PR records with `state = MERGED`. An unreadable record is left out. */
function mergedPullRequests(db: Database): MergedPr[] {
  const prs: MergedPr[] = [];
  for (const r of db.query("SELECT repository, remote FROM backlog_records WHERE object_kind = 'pull-request' AND remote IS NOT NULL").all() as Array<{ repository: string; remote: string }>) {
    try {
      const pr = JSON.parse(r.remote) as { number?: unknown; state?: string; closes?: unknown; mergedAt?: unknown; files?: unknown; mergeCommit?: unknown };
      if (pr.state !== "MERGED" || !Array.isArray(pr.closes)) continue;
      prs.push({
        repository: r.repository,
        number: typeof pr.number === "number" ? pr.number : -1,
        closes: pr.closes.filter((n): n is number => typeof n === "number"),
        mergedAt: typeof pr.mergedAt === "string" ? pr.mergedAt : null,
        files: Array.isArray(pr.files) ? pr.files.filter((f): f is string => typeof f === "string") : null,
        mergeCommit: typeof pr.mergeCommit === "string" ? pr.mergeCommit : null,
      });
    } catch {
      /* an unreadable record closes nothing */
    }
  }
  return prs;
}

/** Per repository, the parent of each issue (`parent` of the issue record): one level up, a PBI from its Task. */
function issueParents(db: Database): Map<string, Map<number, number>> {
  const parents = new Map<string, Map<number, number>>();
  for (const r of db.query("SELECT repository, remote FROM backlog_records WHERE object_kind = 'issue' AND remote IS NOT NULL").all() as Array<{ repository: string; remote: string }>) {
    try {
      const issue = JSON.parse(r.remote) as { number?: unknown; parent?: unknown };
      if (typeof issue.number !== "number" || typeof issue.parent !== "number") continue;
      const m = parents.get(r.repository) ?? new Map<number, number>();
      m.set(issue.number, issue.parent);
      parents.set(r.repository, m);
    } catch {
      /* an unreadable record has no parent */
    }
  }
  return parents;
}

/** A rework is a fix or a revert (a `git revert` subject starts with a capital R). */
const REWORK_SUBJECT = /^(fix|revert)\b/i;
/** Part of the definition, not a setting: a pull request is reworked by a fix/revert landing within this many days of its merge. */
export const REWORK_DAYS = 7;

export type GitCommit = { sha?: string; at: string; subject: string; files: string[] };

/**
 * The numbers of the pull requests that were reworked: a commit whose subject starts with `fix` or `revert`, committed from the
 * PR's merge to 7 days after it, touching at least one of the PR's files. The PR's own commits are not its rework: a rebase merge
 * gives every commit of the PR the merge's committer date, so the commits with the date of `mergeCommit` (itself included) are the
 * PR's. A stack merged in one go can give other PRs' commits the same second, and those are left out too (rework is counted low, not
 * high). A PR whose `mergeCommit` is not among `commits` has only that one commit left out, as before (the stored record holds no commit list).
 */
export function reworkOf(prs: Array<{ number: number; mergedAt: string; files: string[]; mergeCommit?: string | null }>, commits: GitCommit[]): Set<number> {
  const out = new Set<number>();
  const fixes = commits.filter((c) => REWORK_SUBJECT.test(c.subject)).map((c) => ({ ...c, t: Date.parse(c.at) }));
  for (const pr of prs) {
    const from = Date.parse(pr.mergedAt);
    if (!Number.isFinite(from)) continue;
    const files = new Set(pr.files);
    const merge = pr.mergeCommit ? commits.find((c) => c.sha === pr.mergeCommit) : undefined;
    const ownAt = merge ? Date.parse(merge.at) : NaN;
    const own = (c: { sha?: string; t: number }) => (c.sha && c.sha === pr.mergeCommit) || c.t === ownAt;
    if (fixes.some((c) => c.t >= from && c.t <= from + REWORK_DAYS * 86_400_000 && !own(c) && c.files.some((f) => files.has(f)))) out.add(pr.number);
  }
  return out;
}

/** What `readGit` found: the repository (`owner/name` of `origin`) the commits are of, and its main's commits since a time. */
/** `since`: the time (ms) the history starts at; a PR merged before it cannot be judged on it. Absent = the whole history. */
export type GitHistory = { repository: string; commits: GitCommit[]; since?: number };

/** `origin/main`'s commits since `sinceMs` with their files, of the repository at `dir`; null when git cannot be read there. */
export function readGit(dir: string, sinceMs: number): GitHistory | null {
  const git = (args: string[]) => spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const remote = git(["remote", "get-url", "origin"]);
  const repository = remote.status === 0 ? /([^/:]+\/[^/]+?)(?:\.git)?\s*$/.exec(remote.stdout)?.[1] : undefined;
  if (!repository) return null;
  const log = git(["-c", "core.quotePath=false", "log", `--since=${new Date(sinceMs).toISOString()}`, "--name-only", "--format=%x01%H%x09%cI%x09%s", "origin/main"]);
  if (log.status !== 0) return null;
  const commits: GitCommit[] = [];
  for (const block of log.stdout.split("\x01").slice(1)) {
    const [head = "", ...files] = block.split("\n");
    const [sha, at, ...subject] = head.split("\t");
    if (sha && at) commits.push({ sha, at, subject: subject.join("\t"), files: files.filter(Boolean) });
  }
  return { repository, commits, since: sinceMs };
}

/** The text under `## <name>` up to the next `## ` heading; headings and `#N` inside a ``` / ~~~ fence do not count (as `section` in the backlog code). */
function sectionOf(body: string, name: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  let inside = false;
  for (const line of body.split("\n")) {
    const before = fence;
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) fence = marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker ? null : fence;
    else fence = marker ?? null;
    if (!before && !fence && /^## /.test(line)) {
      if (inside) break;
      inside = line.trim() === `## ${name}`;
      continue;
    }
    if (inside) out.push(line);
  }
  return out.join("\n");
}

/**
 * Per repository, the request each PBI came from, read from the stored issue bodies both ways: a PBI's `## 元要望` (its first
 * `#N`, none when it says `なし`) and a request's `## 派生 PBI` (every `#N`). Only what the bodies say; the first reading of a PBI is kept.
 */
function issueLinks(db: Database): Map<string, Map<number, number>> {
  const links = new Map<string, Map<number, number>>();
  const link = (repository: string, pbi: number, request: number) => {
    if (pbi === request) return;
    const m = links.get(repository) ?? new Map<number, number>();
    if (!m.has(pbi)) m.set(pbi, request);
    links.set(repository, m);
  };
  for (const r of db.query("SELECT repository, remote FROM backlog_records WHERE object_kind = 'issue' AND remote IS NOT NULL").all() as Array<{ repository: string; remote: string }>) {
    try {
      const issue = JSON.parse(r.remote) as { number?: unknown; body?: unknown };
      if (typeof issue.number !== "number" || typeof issue.body !== "string") continue;
      // `なし（…）` names no request, whatever issue or PR its reason cites
      const originText = sectionOf(issue.body, "元要望").trim();
      const origin = originText.startsWith("なし") ? undefined : /#(\d+)/.exec(originText)?.[1];
      if (origin) link(r.repository, issue.number, Number(origin));
      for (const m of sectionOf(issue.body, "派生 PBI").matchAll(/^\s*[-*]\s*#(\d+)/gm)) link(r.repository, Number(m[1]), issue.number);
    } catch {
      /* an unreadable record links nothing */
    }
  }
  return links;
}

/**
 * Per request (a Task's `stage_issue` lifted to the request it came from through `issueLinks`, per workspace; an issue with no
 * link is its own request), over the window's Tasks that name an issue (shadows left out): how many requests were chosen, by the
 * kind of reason (`reasonGroup`) of the request's first Task in the window; how many of the direct ones were later sent back (a
 * Task with the reason `direct returned` on the same request, started after the first); how many have a merged pull request in
 * the workspace's repository closing the request, a PBI of it, or a Task of that PBI (the closed issue and its `parent` up two
 * levels, each lifted to its request), so a request whose derived PBI's Task merged counts as merged.
 */
function choiceScores(db: Database, since: number): ChoiceScore[] {
  const rows = db.query("SELECT workspace_id, stage_issue, stage_action, created_at, provenance FROM tasks WHERE created_at >= ? AND shadow_of IS NULL AND stage_issue IS NOT NULL ORDER BY created_at, rowid").all(since) as Array<{ workspace_id: string | null; stage_issue: number; stage_action: string | null; created_at: number; provenance: string | null }>;
  const reasonOf = (raw: string | null): string | null => {
    try {
      return raw ? ((JSON.parse(raw) as Provenance).processReason ?? null) : null;
    } catch {
      return null;
    }
  };
  const repoOf = workspaceRepos(db);
  const links = issueLinks(db);
  const rootOf = (repo: string | undefined, issue: number): number => (repo ? links.get(repo)?.get(issue) : undefined) ?? issue;
  // per repository, the issues a merged PR closes and their parents up two levels (a Task's PBI, then its request), lifted to requests
  const parents = issueParents(db);
  const merged = new Map<string, Set<number>>();
  for (const pr of mergedPullRequests(db)) {
    const up = parents.get(pr.repository);
    const set = merged.get(pr.repository) ?? new Set<number>();
    for (const n of pr.closes) {
      let at: number | undefined = n;
      for (let level = 0; at !== undefined && level <= 2; level++) {
        set.add(rootOf(pr.repository, at));
        at = up?.get(at);
      }
    }
    merged.set(pr.repository, set);
  }
  // one entry per workspace and request: its first Task decides the kind of reason; a later `direct returned` Task sends a direct first one back
  const requests = new Map<string, { group: string; direct: boolean; first: number; returned: boolean; merged: boolean }>();
  for (const t of rows) {
    const repo = t.workspace_id ? repoOf.get(t.workspace_id) : undefined;
    const root = rootOf(repo, t.stage_issue);
    const key = `${t.workspace_id}#${root}`;
    const found = requests.get(key);
    if (!found) {
      requests.set(key, { group: reasonGroup(reasonOf(t.provenance)), direct: t.stage_action === "direct", first: t.created_at, returned: false, merged: !!repo && !!merged.get(repo)?.has(root) });
    } else if (found.direct && reasonOf(t.provenance) === "direct returned" && t.created_at > found.first) found.returned = true;
  }
  const groups = new Map<string, ChoiceScore>();
  for (const q of requests.values()) {
    const g = groups.get(q.group) ?? { group: q.group, chosen: 0, returned: 0, merged: 0 };
    g.chosen++;
    if (q.returned) g.returned++;
    if (q.merged) g.merged++;
    groups.set(q.group, g);
  }
  return [...groups.values()].sort((a, b) => b.chosen - a.chosen || a.group.localeCompare(b.group));
}

/**
 * The "成果の条件" rows over two 28-day windows: the one before `baselineMs` and the one before `now`. bytes: the window's Tasks
 * (shadows left out) by `created_at`. closeDays: the requests (issue records labelled `type:request`, CLOSED) of the repositories
 * the workspaces' backlogs point at (as `choiceScores` reads them) that closed in the window. Nothing is judged here.
 */
const noOutcomes = (): Outcome[] => (["bytes", "closeDays", "rework"] as const).map((key) => ({ key, baseline: { n: 0, value: null }, recent: { n: 0, value: null } }));

function outcomes(db: Database, baselineMs: number, now: number, git: GitHistory | null): Outcome[] {
  const win = OUTCOME_WINDOW_DAYS * 86_400_000;
  const windows = { baseline: [baselineMs - win, baselineMs], recent: [now - win, now] } as const;
  const bytes = { baseline: [] as number[], recent: [] as number[] };
  for (const t of db.query("SELECT created_at, provenance FROM tasks WHERE shadow_of IS NULL AND provenance IS NOT NULL AND created_at >= ? AND created_at < ?").all(Math.min(windows.baseline[0], windows.recent[0]), Math.max(baselineMs, now)) as Array<{ created_at: number; provenance: string }>) {
    let b: unknown;
    try {
      b = (JSON.parse(t.provenance) as Provenance).instructionBytes;
    } catch {
      continue;
    }
    if (typeof b !== "number") continue;
    for (const k of ["baseline", "recent"] as const) if (t.created_at >= windows[k][0] && t.created_at < windows[k][1]) bytes[k].push(b);
  }
  const days = { baseline: [] as number[], recent: [] as number[] };
  const repos = new Set(workspaceRepos(db).values());
  for (const r of db.query("SELECT repository, remote FROM backlog_records WHERE object_kind = 'issue' AND remote IS NOT NULL").all() as Array<{ repository: string; remote: string }>) {
    if (!repos.has(r.repository)) continue;
    try {
      const i = JSON.parse(r.remote) as { state?: string; labels?: unknown; createdAt?: string; closedAt?: string | null };
      if (i.state !== "CLOSED" || !Array.isArray(i.labels) || !i.labels.includes("type:request")) continue;
      const created = Date.parse(i.createdAt ?? "");
      const closed = Date.parse(i.closedAt ?? "");
      if (!Number.isFinite(created) || !Number.isFinite(closed) || closed < created) continue;
      for (const k of ["baseline", "recent"] as const) if (closed >= windows[k][0] && closed < windows[k][1]) days[k].push((closed - created) / 86_400_000);
    } catch {
      /* an unreadable record is no request */
    }
  }
  const side = (xs: number[]): OutcomeSide => ({ n: xs.length, value: median(xs) });
  return [
    { key: "bytes", baseline: side(bytes.baseline), recent: side(bytes.recent) },
    { key: "closeDays", baseline: side(days.baseline), recent: side(days.recent) },
    { key: "rework", ...reworkSides(db, windows, git) },
  ];
}

/**
 * The rework row: the pull requests merged in each window (stored `mergedAt`; a record without it cannot be dated and is left
 * out) in the repository `git` is of, split by who did the work: a PR belongs to p0-pipeline when a Task of that process names
 * (`stage_issue`) an issue the PR closes or the parent of one (as `choiceScores` reads merges), else to the rest when such a Task
 * has some other recorded process (or none named); a PR no Task names, or only a Task with no provenance, is in neither.
 * No git history: no record (no `split`).
 */
function reworkSides(db: Database, windows: Record<"baseline" | "recent", readonly [number, number]>, git: GitHistory | null): { baseline: OutcomeSide; recent: OutcomeSide } {
  if (!git) return { baseline: { n: 0, value: null }, recent: { n: 0, value: null } };
  const repoOf = workspaceRepos(db);
  const taskGroup = new Map<number, "p0" | "other">();
  for (const t of db.query("SELECT workspace_id, stage_issue, provenance FROM tasks WHERE shadow_of IS NULL AND stage_issue IS NOT NULL AND provenance IS NOT NULL").all() as Array<{ workspace_id: string | null; stage_issue: number; provenance: string }>) {
    if (!t.workspace_id || repoOf.get(t.workspace_id) !== git.repository) continue;
    let p: Provenance;
    try {
      p = JSON.parse(t.provenance) as Provenance;
    } catch {
      continue;
    }
    if (!p || typeof p !== "object" || !p.bundle || typeof p.bundle !== "object") continue;
    if (p.process?.id === "p0-pipeline" || !taskGroup.has(t.stage_issue)) taskGroup.set(t.stage_issue, p.process?.id === "p0-pipeline" ? "p0" : "other");
  }
  const parents = issueParents(db).get(git.repository) ?? new Map<number, number>();
  const prs = mergedPullRequests(db).flatMap((pr) => {
    if (pr.repository !== git.repository || pr.mergedAt === null || pr.files === null) return []; // without a date or a file list it cannot be judged
    const groups = pr.closes.flatMap((n) => [taskGroup.get(n), taskGroup.get(parents.get(n) ?? -1)]);
    const group: "p0" | "other" | null = groups.includes("p0") ? "p0" : groups.includes("other") ? "other" : null;
    const { mergedAt, files } = pr;
    return group ? [{ number: pr.number, mergedAt, files, mergeCommit: pr.mergeCommit, group }] : [];
  });
  const reworked = reworkOf(prs, git.commits);
  const side = (k: "baseline" | "recent"): OutcomeSide => {
    const split: Record<"p0" | "other", ReworkGroup> = { p0: { n: 0, reworked: 0 }, other: { n: 0, reworked: 0 } };
    for (const pr of prs) {
      const at = Date.parse(pr.mergedAt);
      if (!(at >= windows[k][0] && at < windows[k][1])) continue;
      split[pr.group].n++;
      if (reworked.has(pr.number)) split[pr.group].reworked++;
    }
    return { n: split.p0.n + split.other.n, value: null, split };
  };
  return { baseline: side("baseline"), recent: side("recent") };
}

/** The baseline date is the end of that day (UTC): the window is the 28 days up to and including it. */
export const baselineEndMs = (date: string | undefined): number => Date.parse(`${date ?? DEFAULT_BASELINE}T00:00:00Z`) + 86_400_000;

/** The experiments row (see `Report.experiments`); the table is looked up in `sqlite_master` because a read-only report never migrates an older daemon's database. */
function experimentStats(db: Database, since: number): Report["experiments"] {
  const has = db.query("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'experiments'").get();
  if (!has) return { registered: 0, decided: 0, changed: 0, changedShare: null };
  const r = db.query("SELECT COUNT(*) AS registered, COUNT(decided_at) AS decided, COALESCE(SUM(CASE WHEN decided_at IS NOT NULL AND changed = 1 THEN 1 ELSE 0 END), 0) AS changed FROM experiments WHERE registered_at >= ?").get(since) as { registered: number; decided: number; changed: number };
  return { ...r, changedShare: r.decided === 0 ? null : r.changed / r.decided };
}

/** The two processes the comparison puts side by side. */
const DRIVE_PROCESSES = ["p4-drive", "p0-pipeline"] as const;
/**
 * How the daemon's message that takes a drive Task back to the current process begins (`offPath` in server/pr-drive.ts: with the
 * pipeline's entry, or without one when the PBI or workspace cannot be found). Both are counted: either way the drive left its path.
 * The message is recorded as a user `message.delta` of the Task, so the count is those events of the `p4-drive` Task.
 */
const DRIVE_RETURNED_HEADS = ["進行型から今の工程に戻しました。理由:", "進行型から外れました。理由:"];

type DrivePbi = { process: string; cost: number; rounds: number; decisions: number; returned: number; reworked: boolean | null };

function driveRows(pbis: DrivePbi[]): DriveRow[] {
  return DRIVE_PROCESSES.map((process) => {
    const mine = pbis.filter((p) => p.process === process);
    const judged = mine.filter((p) => p.reworked !== null);
    return {
      process,
      pbis: mine.length,
      costMedian: median(mine.map((p) => p.cost)),
      reviewRoundsMedian: median(mine.map((p) => p.rounds)),
      reworked: judged.length === 0 ? null : judged.filter((p) => p.reworked).length,
      merged: judged.length,
      decisions: mine.reduce((a, p) => a + p.decisions, 0),
      returned: process === "p4-drive" ? mine.reduce((a, p) => a + p.returned, 0) : null,
    };
  });
}

/**
 * The drive process and `p0-pipeline` per closed PBI: PBIs closed in the window whose `complete` Task (a Task of the stage; shadows
 * left out) was started under one of the two, and that have one Task issue and one merged PR (the drive's own limit; the same limit
 * for both so the two are compared on the same work). A PBI whose Tasks ran under both is left out. Cost = the Tasks' ledger
 * (a job's usage under the Task's name included); rounds = their plain main reviews (`jobs.as_reason` empty); rework = `reworkOf` on
 * the PR (judged only with `git`, for a PR of its repository merged after its history starts; another PBI counts in every other column,
 * so the rework denominator can be smaller than the PBI count); decisions = distinct `decision` stops they recorded;
 * returned = the daemon's messages sending the drive Task back to the current process. Any table or column missing (an older database): no PBIs.
 */
function driveComparison(db: Database, since: number, now: number, git: GitHistory | null): DriveRow[] {
  try {
    const repoOf = workspaceRepos(db);
    const issues = new Map<string, { state?: string; closedAt?: string | null; parent?: unknown }>();
    const children = new Map<string, number>();
    for (const r of db.query("SELECT repository, remote FROM backlog_records WHERE object_kind = 'issue' AND remote IS NOT NULL").all() as Array<{ repository: string; remote: string }>) {
      try {
        const i = JSON.parse(r.remote) as { number?: unknown; state?: string; closedAt?: string | null; parent?: unknown };
        if (typeof i.number !== "number") continue;
        issues.set(`${r.repository}#${i.number}`, i);
        if (typeof i.parent === "number") children.set(`${r.repository}#${i.parent}`, (children.get(`${r.repository}#${i.parent}`) ?? 0) + 1);
      } catch {
        /* an unreadable record is no issue */
      }
    }
    const prs = mergedPullRequests(db);
    const groups = new Map<string, { repo: string; issue: number; ids: string[]; processes: Set<string> }>();
    for (const t of db.query("SELECT id, workspace_id, stage_issue, provenance FROM tasks WHERE shadow_of IS NULL AND stage_action = 'complete' AND stage_issue IS NOT NULL AND provenance IS NOT NULL").all() as Array<{ id: string; workspace_id: string | null; stage_issue: number; provenance: string }>) {
      const repo = t.workspace_id ? repoOf.get(t.workspace_id) : undefined;
      if (!repo) continue;
      let process: string | undefined;
      try {
        process = (JSON.parse(t.provenance) as Provenance).process?.id;
      } catch {
        continue;
      }
      if (!process) continue;
      const g = groups.get(`${repo}#${t.stage_issue}`) ?? { repo, issue: t.stage_issue, ids: [], processes: new Set<string>() };
      g.ids.push(t.id);
      g.processes.add(process);
      groups.set(`${repo}#${t.stage_issue}`, g);
    }
    const one = <T>(sql: string) => db.query(sql) as unknown as { get: (...a: unknown[]) => T };
    const costOf = one<{ c: number | null }>("SELECT SUM(cost_usd) AS c FROM ledger WHERE task_id = ?");
    const roundsOf = one<{ n: number }>("SELECT COUNT(*) AS n FROM jobs WHERE task_id = ? AND kind = 'review' AND (as_reason IS NULL OR as_reason = '')");
    const decisionsOf = one<{ n: number }>(`SELECT COUNT(DISTINCT json_extract(json, '$.stop.id')) AS n FROM events WHERE task_id = ? AND substr(json, 1, 19) = '{"t":"stop.record",' AND json_extract(json, '$.stop.reason') = 'decision'`);
    const returnedOf = one<{ n: number }>(`SELECT COUNT(*) AS n FROM events WHERE task_id = ? AND substr(json, 1, 34) = '{"t":"message.delta","role":"user"' AND (${DRIVE_RETURNED_HEADS.map(() => "substr(json_extract(json, '$.text'), 1, ?) = ?").join(" OR ")})`);
    const out: DrivePbi[] = [];
    for (const g of groups.values()) {
      const pbi = issues.get(`${g.repo}#${g.issue}`);
      const closed = Date.parse(pbi?.closedAt ?? "");
      if (g.processes.size !== 1 || pbi?.state !== "CLOSED" || !(closed >= since && closed <= now) || children.get(`${g.repo}#${g.issue}`) !== 1) continue;
      const own = prs.filter((pr) => pr.repository === g.repo && pr.closes.some((n) => n === g.issue || (issues.get(`${g.repo}#${n}`)?.parent === g.issue)));
      if (own.length !== 1) continue;
      const pr = own[0]!;
      // judged only on the history of the repository git reads, for a PR merged after that history starts (an older one is unknown, not "not reworked")
      const judged = git && g.repo === git.repository && pr.mergedAt !== null && pr.files !== null && !(git.since !== undefined && Date.parse(pr.mergedAt) < git.since) ? reworkOf([{ number: pr.number, mergedAt: pr.mergedAt, files: pr.files, mergeCommit: pr.mergeCommit }], git.commits).size > 0 : null;
      const heads = DRIVE_RETURNED_HEADS.flatMap((h) => [h.length, h]);
      out.push({
        process: [...g.processes][0]!,
        cost: g.ids.reduce((a, id) => a + (costOf.get(id)?.c ?? 0), 0),
        rounds: g.ids.reduce((a, id) => a + (roundsOf.get(id)?.n ?? 0), 0),
        decisions: g.ids.reduce((a, id) => a + (decisionsOf.get(id)?.n ?? 0), 0),
        returned: g.ids.reduce((a, id) => a + (returnedOf.get(id, ...heads)?.n ?? 0), 0),
        reworked: judged,
      });
    }
    return driveRows(out);
  } catch (e) {
    // a database from before the jobs or events tables (or their columns) has nothing to compare; any other failure is the report's, not a zero
    if (!/no such (table|column)/.test(String((e as Error)?.message ?? e))) throw e;
    return driveRows([]);
  }
}

/** `git`: the history the rework row reads (`readGit`); none given or null = that row has no record. */
export function kernelReport(db: Database, opts: { days: number; now?: number; byBundle?: boolean; baseline?: string; git?: GitHistory | null; directMerges?: number[] | null }): Report {
  const now = opts.now ?? Date.now();
  const byBundle = opts.byBundle ?? false;
  const since = now - opts.days * 86_400_000;
  // a database an older daemon still owns has no provenance column yet (the read-only report never migrates it): every Task is then 記録なし
  const hasProvenance = (db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).some((c) => c.name === "provenance");
  const rows = db.query(`SELECT id, status, created_at, status_at, ${hasProvenance ? "provenance" : "NULL AS provenance"} FROM tasks WHERE created_at >= ? AND shadow_of IS NULL`).all(since) as Row[];
  const cost = new Map((db.query("SELECT task_id, SUM(cost_usd) AS c FROM ledger GROUP BY task_id").all() as Array<{ task_id: string; c: number }>).map((r) => [r.task_id, r.c]));
  const evals = new Map<string, number>();
  for (const r of db.query("SELECT task_id, json FROM task_evals WHERE source = 'rules'").all() as Array<{ task_id: string; json: string }>) {
    try {
      const m = (JSON.parse(r.json) as { metrics?: { userInstructions?: number; asks?: number } }).metrics;
      if (m && typeof m.userInstructions === "number" && typeof m.asks === "number") evals.set(r.task_id, m.userInstructions + m.asks);
    } catch {
      /* an unreadable eval counts as none */
    }
  }
  const groups = new Map<string, { process: string; skills: string; duration: number[]; cost: number[]; interventions: number[]; bytes: number[]; n: number; reasons: Record<ReasonKind, number> }>();
  for (const r of rows) {
    let p: Provenance | null = null;
    if (r.provenance) {
      try {
        p = JSON.parse(r.provenance) as Provenance;
      } catch {
        p = null;
      }
    }
    // a record without its bundle (a hand-edited or future shape) is not a record this report can read: 記録なし, like an unreadable row
    if (p && (typeof p !== "object" || !p.bundle || typeof p.bundle !== "object")) p = null;
    const processId = p ? p.process?.id ?? NO_PROCESS : NO_PROVENANCE;
    const skills = byBundle && p?.bundle.skills ? p.bundle.skills.slice(0, SKILLS_PREFIX) : "-";
    const key = byBundle ? `${processId}@${skills}` : processId;
    const g = groups.get(key) ?? { process: processId, skills, duration: [], cost: [], interventions: [], bytes: [], n: 0, reasons: { button: 0, auto: 0, returned: 0, other: 0, none: 0 } };
    g.n++;
    g.reasons[reasonKind(p?.processReason)]++;
    if (r.status === "done") g.duration.push(r.status_at - r.created_at);
    const c = cost.get(r.id);
    if (c !== undefined) g.cost.push(c);
    const i = evals.get(r.id);
    if (i !== undefined) g.interventions.push(i);
    if (p && typeof p.instructionBytes === "number") g.bytes.push(p.instructionBytes);
    groups.set(key, g);
  }
  // the columns and tables the choices read are older than provenance; without provenance (an older daemon's database) there are no reasons to group
  const choices = hasProvenance ? choiceScores(db, since) : [];
  const strata = [...groups.entries()]
    .map(([key, g]) => ({ key, process: g.process, skills: g.skills, n: g.n, reasons: g.reasons, durationMsMedian: median(g.duration), costUsdMedian: median(g.cost), interventionsMedian: median(g.interventions), instructionBytesMedian: median(g.bytes) }))
    .sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
  const baselineDate = opts.baseline ?? DEFAULT_BASELINE;
  const baselineMs = baselineEndMs(baselineDate);
  if (!Number.isFinite(baselineMs)) throw new Error(`--baseline must be a date (YYYY-MM-DD): ${baselineDate}`);
  return { drive: hasProvenance ? driveComparison(db, since, now, opts.git ?? null) : driveRows([]), days: opts.days, since, tasks: rows.length, byBundle, strata, choices, baselineDate, outcomes: hasProvenance ? outcomes(db, baselineMs, now, opts.git ?? null) : noOutcomes(), directMerges: opts.directMerges ?? null, experiments: experimentStats(db, since) };
}

const fmtMs = (ms: number | null) => (ms === null ? "-" : `${(ms / 60_000).toFixed(1)} 分`);
const fmtUsd = (x: number | null) => (x === null ? "-" : `$${x.toFixed(2)}`);
const fmtNum = (x: number | null) => (x === null ? "-" : String(Math.round(x * 10) / 10));
const fmtBytes = (x: number | null) => (x === null ? "-" : `${Math.round(x / 1024)} KB`);

const fmtReasons = (x: Record<ReasonKind, number>) => `ボタン ${x.button} / 自動 ${x.auto} / 戻した ${x.returned}${x.other ? ` / その他 ${x.other}` : ""}`;

const OUTCOME_LABELS: Record<Outcome["key"], { label: string; fmt: (x: number) => string }> = {
  bytes: { label: "b. Task が読み始める命令の大きさ（中央値）", fmt: (x) => fmtBytes(x) },
  closeDays: { label: "c. 要望が閉じるまでの日数（中央値）", fmt: (x) => `${Math.round(x * 10) / 10} 日` },
  rework: { label: "a. 再作業（直した後にまた直す）", fmt: (x) => String(x) },
};

/** The rework cell: the two groups' shares side by side (a group with no pull request reads 記録なし); the whole cell when git could not be read. */
const fmtRework = (x: OutcomeSide): string => {
  if (!x.split || x.n === 0) return NO_PROVENANCE;
  const g = (label: string, v: ReworkGroup) => `${label} ${v.n === 0 ? NO_PROVENANCE : `${Math.round((100 * v.reworked) / v.n)}%`}`;
  return `${g("p0-pipeline", x.split.p0)} / ${g("それ以外", x.split.other)}`;
};
const fmtReworkN = (x: OutcomeSide): string => (x.split ? `${x.split.p0.n} + ${x.split.other.n}` : "0");

/**
 * The PRs merged in the last `days` days (by the verdict's end) by a merge verdict of the app that skipped the main review (a direct
 * Task's PR): the gate jobs of `repo` (as the jobs record it, lower case) whose `result.gate` says `merged` and `reviewSkipped`. A
 * stack's record names each PR's own `reviewSkipped` in `stack[]`; a record from before that was kept has it for the named PR only. Read from the database,
 * not from PR comments; nothing is asked of GitHub. null when the repository cannot be named or the database has no job records.
 */
export function directMerges(db: Database, days: number, now = Date.now(), repo: () => string = () => currentRepo()): number[] | null {
  let rows: Array<{ pr: number; result: string | null }>;
  try {
    rows = db.query("SELECT pr, result FROM jobs WHERE kind = 'gate' AND repo = ? AND COALESCE(ended_at, started_at) >= ? AND result IS NOT NULL").all(repo().toLowerCase(), now - days * 86_400_000) as Array<{ pr: number; result: string | null }>;
  } catch {
    return null;
  }
  const prs = new Set<number>();
  for (const r of rows) {
    try {
      const g = (JSON.parse(r.result!) as { gate?: { merged?: unknown; reviewSkipped?: unknown; stack?: Array<{ pr?: unknown; merged?: unknown; reviewSkipped?: unknown }> } }).gate;
      if (g?.merged === true && g.reviewSkipped === true && r.pr > 0) prs.add(r.pr);
      for (const e of Array.isArray(g?.stack) ? g!.stack! : []) if (e?.merged === true && e.reviewSkipped === true && typeof e.pr === "number" && e.pr > 0) prs.add(e.pr);
    } catch {
      // a result that is not JSON is no verdict
    }
  }
  return [...prs].sort((a, b) => a - b);
}

export function renderReport(r: Report): string {
  const lines = [`# カーネルの報告 — 直近 ${r.days} 日の Task ${r.tasks} 件（${new Date(r.since).toISOString().slice(0, 10)} 以降、shadow を除く）`, ""];
  const bundleHead = r.byBundle ? " スキルの束 |" : "";
  lines.push(`| プロセス |${bundleHead} n | 選んだ理由 | 所要時間の中央値（done） | 費用の中央値 | 介入の中央値 | 命令の大きさの中央値 |`, `|---|${r.byBundle ? "---|" : ""}---:|---|---:|---:|---:|---:|`);
  for (const s of r.strata) lines.push(`| ${s.process} |${r.byBundle ? ` ${s.skills} |` : ""} ${s.n} | ${fmtReasons(s.reasons)} | ${fmtMs(s.durationMsMedian)} | ${fmtUsd(s.costUsdMedian)} | ${fmtNum(s.interventionsMedian)} | ${fmtBytes(s.instructionBytesMedian)} |`);
  lines.push("", `層別は観察で、決着ではない（候補（プロセス）だけで分ける。スキルの束でも分けるには --by-bundle。n と幅を見る。費用は API 相当の見積、介入は rules の評価がある Task だけ。${NO_PROVENANCE} = 由来の記録が無い Task、${NO_PROCESS} = 記録はあるが候補を名指ししていない Task。選んだ理由は processReason の語で分け、理由が無い Task は ボタン・自動・戻した のどれにも入らない）。`);
  lines.push("", "## 選び方の成績", "", "| 選んだ理由 | 選ばれた数 | 直行から戻された数 | マージまで行った数 |", "|---|---:|---:|---:|");
  for (const c of r.choices) lines.push(`| ${c.group} | ${c.chosen} | ${c.returned} | ${c.merged} |`);
  lines.push("", "Issue に結びついた Task（stage_issue あり）だけを、要望ごとに 1 件として数える（Issue の本文の「元要望」と「派生 PBI」で、PBI・Task の Issue を要望に引き上げる。同じ要望の to-pbi・to-tasks・complete の Task は 1 件で、選んだ理由は窓内で最初の Task のもの）。戻された数は、最初の Task が直行（direct）の要望のうち、後から「戻した」Task があるもの。マージまでは、その workspace のリポジトリの PR 記録に、その要望・派生 PBI・PBI の Task（sub-issue）のどれかを閉じるマージ済みの PR があるもの（Task が出した PR とは限らない。つながりは要望 → 派生 PBI → Task の 2 段まで）。基準は仮の出発点。見直す材料であって決着ではない。");
  lines.push("", `## 成果の条件（基準日 ${r.baselineDate} までの ${OUTCOME_WINDOW_DAYS} 日と、直近 ${OUTCOME_WINDOW_DAYS} 日）`, "", `| 行 | ${r.baselineDate} まで | 直近 | n（基準日まで / 直近） |`, "|---|---:|---:|---:|");
  const cell = (x: OutcomeSide, fmt: (v: number) => string) => (x.n === 0 || x.value === null ? NO_PROVENANCE : fmt(x.value));
  for (const o of r.outcomes) {
    if (o.key === "rework") lines.push(`| ${OUTCOME_LABELS.rework.label} | ${fmtRework(o.baseline)} | ${fmtRework(o.recent)} | ${fmtReworkN(o.baseline)} / ${fmtReworkN(o.recent)} |`);
    else lines.push(`| ${OUTCOME_LABELS[o.key].label} | ${cell(o.baseline, OUTCOME_LABELS[o.key].fmt)} | ${cell(o.recent, OUTCOME_LABELS[o.key].fmt)} | ${o.baseline.n} / ${o.recent.n} |`);
  }
  lines.push("", "値を並べるだけで、良し悪しは書かない（利用者が決める）。b は窓内に始めた Task（shadow を除く）の由来の記録から、c は窓内に閉じた要望（type:request）のうち、workspace のバックログが指すリポジトリのものから。a は窓内にマージされた PR（PR 記録の mergedAt があるもの）のうち、p0-pipeline の Task が出した仕事とそれ以外の Task が出した仕事（PR が閉じた Issue かその親を、Task が stage_issue に持つもの。由来の記録が無い Task の PR は入れない）に分け、main のコミット（fix / revert で始まる題、PR のマージから 7 日以内、同じファイルを触る。PR 自身のコミット（rebase のマージでマージと同じ時刻で入ったもの。まとめてマージしたスタックでは同じ秒のほかの PR のコミットも除き、少なめに数える）は除く）で再作業になった割合。a の n は「p0-pipeline の PR 数 + それ以外の PR 数」。git が読めなければ記録なし。");
  lines.push("", `## PR の後の進行の比較（直近 ${r.days} 日）`, "", "| 候補 | PBI の数 | PBI あたりの費用（中央値） | レビューの往復（中央値） | 手戻りの数 / マージした PR | 判断待ちの数（合計） | 今の工程に戻した数（合計） |", "|---|---:|---:|---:|---:|---:|---:|");
  for (const d of r.drive) lines.push(`| ${d.process} | ${d.pbis} | ${fmtUsd(d.costMedian)} | ${fmtNum(d.reviewRoundsMedian)} | ${d.reworked === null ? "-" : `${d.reworked} / ${d.merged}`} | ${d.pbis === 0 ? "-" : d.decisions} | ${d.returned === null || d.pbis === 0 ? "-" : d.returned} |`);
  lines.push("", "閉じた PBI のうち、Task が 1 件・PR が 1 本のものだけを、complete の Task の候補で分けて数える（比べる対象を揃える。両方の候補が走った PBI は入れない）。費用はその Task の台帳（仕事の分を含む）、往復は主レビューの仕事の数、手戻りはマージから 7 日以内に同じファイルを触る fix / revert（git が読めなければ -）、判断待ちは decision の止まり、戻した数は進行型の Task に届いた「今の工程に戻しました」の文。判定はしない（n を見て利用者が決める）。");
  lines.push("", `レビューなしで出た PR（判定が主レビューを省いてマージ）: ${r.directMerges === null ? "数えられない（リポジトリか仕事の記録が読めない）" : `${r.directMerges.length} 件`}`);
  const e = r.experiments;
  lines.push("", e.changedShare === null ? (e.registered > 0 ? `実験の記録なし、記録待ち ${e.registered} 件` : "実験の記録なし") : `決定を変えた実験: ${e.changed}/${e.decided}（${Math.round(e.changedShare * 100)}%）、記録待ち ${e.registered - e.decided} 件`);
  return lines.join("\n");
}

/** The field and the choice of it that says no candidate process fits the work. */
export const FIT_FIELD = "Fit";
export const NO_FIT = "どの候補にも合わない";
/** A field the work has no value for, or one outside the choices the config lists. */
export const UNMARKED = "未印";

export type BacklogAxis = { field: string; counts: Record<string, number>; unmarked: number };
export type BacklogReport = {
  repository: string;
  total: number;
  byKind: { pbi: number; request: number };
  axes: BacklogAxis[];
  unfit: Array<{ number: number; title: string; kind: "pbi" | "request" }>;
  /** Open PBIs and requests the last import could not read: not counted (their stored values are not current). */
  unread: number;
};

/**
 * The marks on the open PBIs and requests (`type:pbi` / `type:request`) of the records the app shows. Tasks and closed
 * Issues are not counted. `kernel` is `fields.kernel` of the config: each field with its choices. A value outside the
 * choices, or an Issue not in the config's Project (`fields` null), counts as unmarked.
 */
export function backlogReport(stored: Pick<StoredRecords, "repository" | "issues" | "unread">, kernel: Record<string, string[]>): BacklogReport {
  const axes: BacklogAxis[] = Object.entries(kernel).map(([field, options]) => ({ field, counts: Object.fromEntries(options.map((o) => [o, 0])), unmarked: 0 }));
  const byKind = { pbi: 0, request: 0 };
  const unfit: BacklogReport["unfit"] = [];
  let unread = 0;
  for (const issue of stored.issues) {
    if (issue.state !== "OPEN") continue;
    const kind = issue.labels.includes("type:pbi") ? "pbi" : issue.labels.includes("type:request") ? "request" : null;
    if (!kind) continue;
    if (stored.unread.includes(issue.number)) {
      unread++;
      continue;
    }
    byKind[kind]++;
    for (const axis of axes) {
      const value = issue.fields?.[axis.field];
      if (typeof value === "string" && value in axis.counts) axis.counts[value]!++;
      else axis.unmarked++;
    }
    if (issue.fields?.[FIT_FIELD] === NO_FIT) unfit.push({ number: issue.number, title: issue.title, kind });
  }
  unfit.sort((a, b) => a.number - b.number);
  return { repository: stored.repository, total: byKind.pbi + byKind.request, byKind, axes, unfit, unread };
}

export function renderBacklogReport(r: BacklogReport): string {
  const lines = [`# バックログの印 — ${r.repository} の open の PBI ${r.byKind.pbi} 件・要望 ${r.byKind.request} 件（Task と closed は数えない）`, ""];
  for (const a of r.axes) {
    const choices = Object.keys(a.counts);
    lines.push(`## ${a.field}`, "", `| ${choices.join(" | ")} | ${UNMARKED} |`, `|${choices.map(() => "---:|").join("")}---:|`, `| ${choices.map((c) => a.counts[c]).join(" | ")} | ${a.unmarked} |`, "");
  }
  lines.push(`## ${NO_FIT}（${FIT_FIELD}）`, "");
  if (r.unfit.length === 0) lines.push("なし");
  else for (const u of r.unfit) lines.push(`- #${u.number} [${u.kind}] ${u.title}`);
  if (r.unread > 0) lines.push("", `最後の取込みで読めていない PBI・要望 ${r.unread} 件は数えていない（保存値は今の値ではない）。`);
  lines.push("", `${KERNEL_UNKNOWN} = 見たが決められなかった印、${UNMARKED} = まだ印を付けていない（値が無い、または選択肢に無い）。印は仮説の軸で、記録が溜まれば見直す。`);
  return lines.join("\n");
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

if (import.meta.main) {
  if (process.argv.includes("--backlog")) {
    for (const flag of ["--days", "--db"]) {
      if (process.argv.includes(flag)) {
        console.error(`--backlog は ${flag} と併用できません（アプリが見せる保存済みのバックログの今の印を数える）`);
        process.exit(1);
      }
    }
    const cwd = arg("--repo-dir") ?? process.cwd();
    try {
      const kernel = loadConfig(undefined, cwd).fields.kernel;
      if (!kernel) throw new Error(`${findConfig(undefined, cwd)} に fields.kernel がありません（印の軸と選択肢はそこから読む）`);
      const r = backlogReport(await readRecords(process.env, { fresh: false, repo: arg("--repository"), cwd }), kernel);
      console.log(process.argv.includes("--json") ? JSON.stringify(r, null, 2) : renderBacklogReport(r));
      process.exit(0);
    } catch (e) {
      console.error((e as Error).message);
      process.exit(1);
    }
  }
  const days = Number(arg("--days") ?? 30);
  if (!Number.isFinite(days) || days <= 0) {
    console.error("--days must be a positive number");
    process.exit(1);
  }
  const dbPath = arg("--db") ?? join(process.env.SWITCHBOARD_HOME ?? join(homedir(), ".switchboard"), "switchboard.db");
  if (!existsSync(dbPath)) {
    console.error(`no database at ${dbPath}`);
    process.exit(2);
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    const baseline = arg("--baseline");
    // the rework row reads main's commits from the oldest window's start on (`--repo-dir`, else the current directory)
    // (the report's window too: a PR merged before the baseline's window is judged on its own 7 days)
    const git = readGit(arg("--repo-dir") ?? process.cwd(), Math.min(baselineEndMs(baseline), Date.now() - days * 86_400_000) - OUTCOME_WINDOW_DAYS * 86_400_000);
    const report = kernelReport(db, { days, byBundle: process.argv.includes("--by-bundle"), baseline, git, directMerges: directMerges(db, days, Date.now(), () => currentRepo(arg("--repo-dir") ?? process.cwd())) });
    console.log(process.argv.includes("--json") ? JSON.stringify(report, null, 2) : renderReport(report));
  } finally {
    db.close();
  }
}
