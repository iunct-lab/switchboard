/**
 * The kernel report's tables, read by the core (docs/design/process-kernel.md): the strata (a window's Tasks grouped by their
 * provenance: process candidate, and with `byBundle` the skills bundle) and the choice scores (how each kind of reason fared), both
 * optionally of one Workspace. `scripts/kernel-report.ts` prints them with the rest of its report, and the API returns the same
 * functions' results, so the two never compute a value differently.
 */
import type { Database } from "bun:sqlite";
import type { ChoiceScore, Provenance, ReasonKind, Stratum } from "@switchboard/protocol";
import { median } from "./flow.ts";

export const NO_PROVENANCE = "記録なし";
/** Provenance recorded, but no process candidate named (a Task typed on Home): not the same as no record. */
export const NO_PROCESS = "候補なし";
export const SKILLS_PREFIX = 8;
/** How many keys (window × workspace) the API holds its kernel report for at once: the three windows times the workspaces the screen asks for. */
export const KERNEL_REPORT_KEYS = 12;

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

type Row = { id: string; status: string; created_at: number; status_at: number; provenance: string | null };

/** The repository of each workspace's backlog (`workspaces.backlog_source`); a workspace without a readable one is left out. */
export function workspaceRepos(db: Database): Map<string, string> {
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
export type MergedPr = { repository: string; number: number; closes: number[]; mergedAt: string | null; files: string[] | null; mergeCommit: string | null };

/** The stored PR records with `state = MERGED`. An unreadable record is left out. */
export function mergedPullRequests(db: Database): MergedPr[] {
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
export function issueParents(db: Database): Map<string, Map<number, number>> {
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
 * `workspaceId` (optional) keeps only that workspace's Tasks; the merges are read the same way.
 */
export function choiceScores(db: Database, since: number, workspaceId?: string): ChoiceScore[] {
  const rows = db.query(`SELECT workspace_id, stage_issue, stage_action, created_at, provenance FROM tasks WHERE created_at >= ? AND shadow_of IS NULL AND stage_issue IS NOT NULL${workspaceId === undefined ? "" : " AND workspace_id = ?"} ORDER BY created_at, rowid`).all(...(workspaceId === undefined ? [since] : [since, workspaceId])) as Array<{ workspace_id: string | null; stage_issue: number; stage_action: string | null; created_at: number; provenance: string | null }>;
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
/** Whether the tasks table has the provenance column (an older daemon's database has none, and a read-only report never migrates it). */
export function tasksHaveProvenance(db: Database): boolean {
  return (db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>).some((c) => c.name === "provenance");
}

export type StrataOptions = { days: number; now?: number; byBundle?: boolean; workspaceId?: string };

/**
 * The strata of a window: the Tasks created in the last `days` days (shadows left out, and only those of `workspaceId` when given)
 * grouped by process candidate (with `byBundle`, also by the skills hash), each with its count, the kinds of reason, and the medians
 * of its duration (done Tasks), cost, interventions and instruction size. A Task without provenance is 記録なし; one with provenance
 * and no candidate named is 候補なし.
 */
export function kernelStrata(db: Database, opts: StrataOptions): { since: number; tasks: number; strata: Stratum[] } {
  const now = opts.now ?? Date.now();
  const byBundle = opts.byBundle ?? false;
  const since = now - opts.days * 86_400_000;
  // a database an older daemon still owns has no provenance column yet: every Task is then 記録なし
  const hasProvenance = tasksHaveProvenance(db);
  const workspaceFilter = opts.workspaceId === undefined ? "" : " AND workspace_id = ?";
  const params = opts.workspaceId === undefined ? [since] : [since, opts.workspaceId];
  const rows = db.query(`SELECT id, status, created_at, status_at, ${hasProvenance ? "provenance" : "NULL AS provenance"} FROM tasks WHERE created_at >= ? AND shadow_of IS NULL${workspaceFilter}`).all(...params) as Row[];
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
  const strata = [...groups.entries()]
    .map(([key, g]) => ({ key, process: g.process, skills: g.skills, n: g.n, reasons: g.reasons, durationMsMedian: median(g.duration), costUsdMedian: median(g.cost), interventionsMedian: median(g.interventions), instructionBytesMedian: median(g.bytes) }))
    .sort((a, b) => b.n - a.n || a.key.localeCompare(b.key));
  return { since, tasks: rows.length, strata };
}
