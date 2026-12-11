import { spawnRun, type Run } from "./public-sync.ts";
import { readRecords, type StoredRecords } from "./backlog-client.ts";
import { pathsIn } from "./task-paths.ts";

export type Kind = "code" | "test" | "doc";
export type HotspotRow = { path: string; kind: Kind; commits: number; lines: number; medianLines: number };
export type MarkedRow = HotspotRow & { shared: boolean };

/** The condition of a candidate: a file in the top rows of the code section, not in sharedFiles, changed by this many lines per commit or fewer (median). */
export const CANDIDATE_MEDIAN_LINES = 5;

const TEST_DIRS = new Set(["test", "tests", "__tests__"]);

/** Test files: `*.test.*` or under a test directory. Docs: `*.md` or under `docs/`. Everything else is code. */
export function kindOf(path: string): Kind {
  const segs = path.split("/");
  const name = segs[segs.length - 1]!;
  const dirs = segs.slice(0, -1);
  if (/\.test\.[^/]*$/.test(name) || dirs.some((d) => TEST_DIRS.has(d))) return "test";
  if (name.endsWith(".md") || dirs.includes("docs")) return "doc";
  return "code";
}

/** The path a `--numstat` line names after a rename: `a => b`, or `dir/{a => b}/x` (the new name). */
export function newPathOf(p: string): string {
  const braces = p.match(/^(.*)\{(.*) => (.*)\}(.*)$/);
  if (braces) return (braces[1]! + braces[3]! + braces[4]!).replace(/\/\//g, "/");
  const arrow = p.indexOf(" => ");
  return arrow >= 0 ? p.slice(arrow + 4) : p;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

/** The default branch as git names it (`origin/HEAD` when it is set), else HEAD. */
function defaultRef(root: string, run: Run): string {
  const r = run(["git", "-C", root, "symbolic-ref", "-q", "refs/remotes/origin/HEAD"]);
  return r.code === 0 && r.out ? r.out : "HEAD";
}

/**
 * Per file, the commits of the default branch in the last `days` days (merges left out) that touched it, and how many
 * lines each changed (added + deleted; a binary file counts 0 lines). The commit that renames a file counts under the new name; earlier commits stay under the old one.
 * Throws when git cannot read the history.
 */
export function gitHotspots(root: string, opts: { days: number; run?: Run }): HotspotRow[] {
  const run = opts.run ?? spawnRun;
  const ref = defaultRef(root, run);
  const log = run(["git", "-C", root, "-c", "core.quotePath=false", "log", "--no-merges", `--since=${opts.days}.days`, "--numstat", "--format=%H", ref]);
  if (log.code !== 0) throw new Error(`git log: ${log.err ?? "failed"}`);
  const perFile = new Map<string, number[]>();
  for (const line of log.out.split("\n")) {
    const m = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (!m) continue; // the commit hash lines and the blank lines between them
    const changed = m[1] === "-" ? 0 : Number(m[1]) + Number(m[2]);
    const path = newPathOf(m[3]!);
    perFile.set(path, [...(perFile.get(path) ?? []), changed]);
  }
  return [...perFile].map(([path, perCommit]) => ({
    path,
    kind: kindOf(path),
    commits: perCommit.length,
    lines: perCommit.reduce((a, b) => a + b, 0),
    medianLines: median(perCommit),
  })).sort((a, b) => b.commits - a.commits || b.lines - a.lines || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/** The rows with `shared: true` for the paths listed in `sharedFiles`. */
export function sharedMarks(rows: HotspotRow[], shared: string[]): MarkedRow[] {
  const listed = new Set(shared);
  return rows.map((r) => ({ ...r, shared: listed.has(r.path) }));
}

/** Code rows among the top `top` code rows that are not in `shared` and change a median of at most CANDIDATE_MEDIAN_LINES lines per commit. */
export function sharedCandidates(rows: HotspotRow[], shared: string[], top: number): HotspotRow[] {
  const listed = new Set(shared);
  return rows
    .filter((r) => r.kind === "code")
    .slice(0, top)
    .filter((r) => !listed.has(r.path) && r.medianLines <= CANDIDATE_MEDIAN_LINES);
}

/** The rows the table shows: the top `top` rows of each kind, in the order code / test / doc. */
export function tableRows(rows: MarkedRow[], top: number): Array<{ kind: Kind; rows: MarkedRow[] }> {
  return (["code", "test", "doc"] as const).map((kind) => ({ kind, rows: rows.filter((r) => r.kind === kind).slice(0, top) }));
}

export const HOTSPOTS_CONDITION = (top: number) =>
  `候補の条件: コードの上位 ${top} 行のうち sharedFiles に無く、1 コミットあたりの変更行（追加 + 削除）の中央値が ${CANDIDATE_MEDIAN_LINES} 行以下。数えるだけで、何も止めない`;

const KIND_TITLE: Record<Kind, string> = { code: "コード", test: "テスト", doc: "文書" };

/** The Tasks named per path (`namedBy`), or the reason the stored records were not read (the table then has no such columns). */
export type NamedStatus = Map<string, Named> | { reason: string };
export type Named = { tasks: number; concurrent: boolean };

const overlaps = (spans: Array<[number, number]>) => {
  for (let i = 0; i < spans.length; i++)
    for (let j = i + 1; j < spans.length; j++) if (spans[i]![0] < spans[j]![1] && spans[j]![0] < spans[i]![1]) return true;
  return false;
};

/**
 * Per path, the Tasks (`type:task` Issues created at or after `since`, ms) whose body names it, read with `pathsIn` as the parallel
 * guard reads them, and whether two of those Tasks were open at once: each one's open interval is [createdAt, closedAt, or `now`
 * while it is open), and two intervals that share a moment overlap. Reads only the stored records; GitHub is not called.
 */
export function namedBy(records: Pick<StoredRecords, "issues" | "top">, since: number, now: number): Map<string, Named> {
  const spans = new Map<string, Array<[number, number]>>();
  for (const issue of records.issues) {
    if (!issue.labels.includes("type:task")) continue;
    const start = Date.parse(issue.createdAt);
    if (!(start >= since)) continue;
    const end = issue.closedAt ? Date.parse(issue.closedAt) : now;
    for (const path of pathsIn(issue.body, records.top)) spans.set(path, [...(spans.get(path) ?? []), [start, end]]);
  }
  return new Map([...spans].map(([path, list]) => [path, { tasks: list.length, concurrent: overlaps(list) }]));
}

/**
 * `namedBy` over the app's stored records (`readRecords`, not fresh: GitHub is not called). Without the app, or when the app
 * cannot tell the repository, the reason, and the table goes on without the Task columns.
 */
export async function storedNamed(env: Record<string, string | undefined>, o: { root: string; workspace?: string; since: number; now: number }): Promise<NamedStatus> {
  if (!env.BACKLOG_URL) return { reason: "BACKLOG_URL が無い。アプリの Task の外で実行している" };
  try {
    const wsEnv = o.workspace ? { ...env, GH_REPO: undefined, BACKLOG_WORKSPACE: o.workspace } : env;
    return namedBy(await readRecords(wsEnv, { fresh: false, cwd: o.root }), o.since, o.now);
  } catch (e) {
    return { reason: (e as Error).message };
  }
}

/** The table for a terminal: a section per kind, then the candidates and the one-line condition. */
export function formatHotspots(rows: MarkedRow[], o: { top: number; candidates: HotspotRow[]; days: number; named: NamedStatus }): string {
  const out: string[] = [`過去 ${o.days} 日の既定の枝のコミット（マージを除く）。ファイルごとに触ったコミット数と変更行`];
  const stored = o.named instanceof Map ? o.named : null;
  if (!stored) out.push(`Task の名指し: 保存が無い（${(o.named as { reason: string }).reason}）`);
  const named = (path: string): Named | null => (stored ? stored.get(path) ?? { tasks: 0, concurrent: false } : null);
  const line = (r: MarkedRow) => {
    const n = named(r.path);
    const cols = n ? ` ${String(n.tasks).padStart(5)} ${(n.concurrent ? "*" : "").padEnd(4)}` : "";
    return `${String(r.commits).padStart(7)} ${String(r.lines).padStart(7)}${cols}  ${r.path}${r.shared ? "  [shared]" : ""}`;
  };
  const head = stored ? "commits   lines Tasks 並列  path" : "commits   lines  path";
  for (const t of tableRows(rows, o.top)) {
    const total = rows.filter((r) => r.kind === t.kind).length;
    out.push("", `== ${KIND_TITLE[t.kind]}（上位 ${t.rows.length} / 全 ${total}）`, head);
    out.push(...(t.rows.length ? t.rows.map(line) : ["  （無し）"]));
  }
  out.push("", "== 候補（sharedFiles に無く、行数の少ない変更を何度も受けているコード）", head);
  out.push(...(o.candidates.length ? o.candidates.map((r) => line({ ...r, shared: false })) : ["  （無し）"]));
  out.push("", HOTSPOTS_CONDITION(o.top));
  return out.join("\n");
}

/** The `--json` document: the same rows as the table (`candidate` marks the ones in the candidate list). */
export function hotspotsJson(rows: MarkedRow[], o: { top: number; candidates: HotspotRow[]; days: number; named: NamedStatus }) {
  const cand = new Set(o.candidates.map((r) => r.path));
  const named = (path: string): Named | null => (o.named instanceof Map ? o.named.get(path) ?? { tasks: 0, concurrent: false } : null);
  return {
    days: o.days,
    condition: HOTSPOTS_CONDITION(o.top),
    namedReason: o.named instanceof Map ? null : o.named.reason,
    rows: tableRows(rows, o.top).flatMap((t) => t.rows.map((r) => ({ path: r.path, kind: r.kind, commits: r.commits, lines: r.lines, medianLines: r.medianLines, shared: r.shared, candidate: cand.has(r.path), tasks: named(r.path)?.tasks ?? null, concurrent: named(r.path)?.concurrent ?? null }))),
    candidates: o.candidates.map((r) => r.path),
  };
}
