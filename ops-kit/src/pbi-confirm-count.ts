/**
 * `ops-kit pbi-confirm count --since <ISO 8601 の日時> [--workspace <id>] [--json]`: counts what the confirmation did for the
 * PBIs closed since a time, from the records alone: the period's history of the app (each confirm job's `result.confirm`),
 * and the backlog's PBIs, Tasks and comments. It writes nothing and judges nothing. The counts say how many; the one count
 * a reader looks into (a PBI closed while a line was still unmet, or a Task made after it closed) lists its PBI numbers.
 * The history reads the jobs started since the time, so a confirm job started before it is not counted for a PBI closed
 * after it.
 */
import { readRecords, type StoredRecords } from "./backlog-client.ts";
import { mergeHistory } from "./merge-records.ts";
import type { PbiConfirmIo } from "./pbi-confirm.ts";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Env = Record<string, string | undefined>;

export const PBI_CONFIRM_COUNT_USAGE = "使い方: ops-kit pbi-confirm count --since <ISO 8601 の日時（時刻つき）> [--workspace <id>] [--json]";

/** A job as the count reads it: a history job (`MergeHistoryJob`) carries these and more. */
export interface CountJob {
  kind: string;
  as: string | null;
  pr: number;
  startedAt: number;
  result: unknown;
}

/** One acceptance line as a confirm job's record keeps it (`result.confirm.lines`). */
interface ConfirmLine {
  n: number;
  verdict: string;
  where: string;
}

/** The lines of a job's record of the confirm; null when the job has no record of lines. */
export function confirmLinesOf(result: unknown): ConfirmLine[] | null {
  const lines = (result as { confirm?: { lines?: unknown } } | null | undefined)?.confirm?.lines;
  return Array.isArray(lines) ? (lines as ConfirmLine[]) : null;
}

export interface ConfirmCount {
  /** The PBIs closed at or after the time. */
  closed: number;
  /** Of them, the ones with a confirm job whose record has lines. */
  recorded: number;
  /** The lines a confirm checked itself (met or unmet) in any of the PBI's records, each line once: no trace of a check was there to cite. */
  filled: number;
  /** The PBIs with an unmet line in any of their confirm records: a PBI closes only after a later record has none, so the newest alone would never show one. */
  unmet: number[];
  /** The lines the newest record could not check here (cannot): what was left when the PBI went on. */
  cannot: number;
  /** The PBIs with a Task or a `## 確認の結果` comment made after they closed: checked as confirmed, yet not met later. */
  late: number[];
}

/**
 * The counts for the PBIs closed at or after `sinceMs`. `jobs` are the period's jobs of one repository (the history answer),
 * `issues` and `comments` the stored records of that repository. A PBI is an Issue labelled `type:pbi`; one with no
 * `closedAt` is not counted. Pure.
 */
export function countConfirm(jobs: CountJob[], issues: StoredRecords["issues"], comments: StoredRecords["comments"], sinceMs: number): ConfirmCount {
  const pbis = issues.filter((i) => i.labels.includes("type:pbi") && i.state === "CLOSED" && i.closedAt !== null && Date.parse(i.closedAt) >= sinceMs);
  let recorded = 0;
  let filled = 0;
  let cannot = 0;
  const unmet: number[] = [];
  const late: number[] = [];
  for (const p of pbis) {
    const closedMs = Date.parse(p.closedAt!);
    const records = jobs.filter((j) => j.kind === "review" && j.as === "confirm" && j.pr === p.number && confirmLinesOf(j.result) !== null).sort((a, b) => a.startedAt - b.startedAt);
    const newest = records[records.length - 1];
    if (newest) {
      recorded += 1;
      const every = records.flatMap((r) => confirmLinesOf(r.result)!);
      filled += new Set(every.filter((l) => l.verdict === "met" || l.verdict === "unmet").map((l) => l.n)).size;
      cannot += confirmLinesOf(newest.result)!.filter((l) => l.verdict === "cannot").length;
      if (every.some((l) => l.verdict === "unmet")) unmet.push(p.number);
    }
    const taskLater = issues.some((c) => c.parent === p.number && c.labels.includes("type:task") && Date.parse(c.createdAt) > closedMs);
    const commentLater = comments.some((c) => c.issue === p.number && c.body.includes("## 確認の結果") && Date.parse(c.createdAt) > closedMs);
    if (taskLater || commentLater) late.push(p.number);
  }
  return { closed: pbis.length, recorded, filled, unmet, cannot, late };
}

/** The five lines `count` prints for the counts (the numbers are PBI numbers, without the `#`). */
export function countLines(c: ConfirmCount): string[] {
  const numbers = (ns: number[]) => (ns.length ? `（番号 ${ns.join(", ")}）` : "（なし）");
  return [
    `閉じた PBI ${c.closed}（confirm の記録あり ${c.recorded}）`,
    `補った行（met・unmet） ${c.filled}`,
    `unmet のあった PBI ${c.unmet.length}${numbers(c.unmet)}`,
    `cannot の行 ${c.cannot}`,
    `閉じた後に未達が見つかった PBI ${c.late.length}${numbers(c.late)}`,
  ];
}

/** `count`: reads the period and the records of the workspace and prints the counts (see the file's header). */
export async function runPbiConfirmCount(argv: string[], env: Env, io: PbiConfirmIo, opts: { fetch?: Fetch; cwd?: string } = {}): Promise<number> {
  const rest = argv.filter((a) => a !== "--json");
  const json = rest.length !== argv.length;
  const take = (flag: string): string | null | undefined => {
    const at = rest.indexOf(flag);
    if (at < 0) return undefined;
    const v = rest[at + 1];
    if (!v || v.startsWith("--")) return null;
    rest.splice(at, 2);
    return v;
  };
  const since = take("--since");
  const workspace = take("--workspace");
  if (!since || workspace === null || rest.length > 0 || !/^\d{4}-\d{2}-\d{2}T\S+$/.test(since) || Number.isNaN(Date.parse(since))) {
    io.err(PBI_CONFIRM_COUNT_USAGE);
    return 1;
  }
  const sinceMs = Date.parse(since);
  const f: Fetch = opts.fetch ?? fetch;
  const e: Env = workspace ? { ...env, GH_REPO: undefined, BACKLOG_WORKSPACE: workspace } : env;
  try {
    const records = await readRecords(e, { fresh: false, cwd: opts.cwd, fetch: f });
    const history = await mergeHistory(e, { repo: records.repository, sinceMs }, f);
    const counts = countConfirm(history.jobs, records.issues, records.comments, sinceMs);
    if (json) io.out(JSON.stringify(counts));
    else for (const line of countLines(counts)) io.out(line);
    return 0;
  } catch (err) {
    io.err(`pbi-confirm count: 判定できない（${(err as Error).message}）`);
    return 2;
  }
}
