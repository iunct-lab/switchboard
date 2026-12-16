// The resources screen's one read (docs/design/ops-metrics.md): the host's free memory now, the machine's heavy-process
// slots and who waits for them (`ops-kit heavy`'s files), and the latest minute of the load sampler's task × kind RSS.
// Read when asked, nothing on a timer, and no walk of /proc's processes: the sampler already did that this minute.
// Each run is compared with the finished runs of its kind in `ops-kit heavy`'s history: the median time, whether
// this one is past twice of it, and when everything running and waiting would be done. A run with no finished runs
// of its own kind takes the median of its similar runs (the same command's first two words) for that estimate.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { LoadKind, OpsResources, RunVerdict } from "@switchboard/protocol";
import { type HeavyHistoryEntry, heavyConfigPath, heavyHistoryPath, readHeavyHistory, readHeavyState } from "../../../ops-kit/src/heavy.ts";
import type { Db } from "./db.ts";
import { JOBS_KEEP_MS } from "./jobs.ts";

/** /proc/meminfo in bytes; null where it cannot be read. */
export function readMemInfo(procRoot = "/proc"): { availableBytes: number; totalBytes: number; swapUsedBytes: number } | null {
  let text: string;
  try {
    text = readFileSync(join(procRoot, "meminfo"), "utf8");
  } catch {
    return null;
  }
  const kb = (key: string) => {
    const m = new RegExp(`^${key}:\\s+(\\d+)\\s+kB$`, "m").exec(text);
    return m ? Number(m[1]) * 1024 : undefined;
  };
  const available = kb("MemAvailable");
  const total = kb("MemTotal");
  if (available === undefined || total === undefined) return null;
  return { availableBytes: available, totalBytes: total, swapUsedBytes: (kb("SwapTotal") ?? 0) - (kb("SwapFree") ?? 0) };
}

const MB = 1024 * 1024;

/** The default of `taskMinFreeMb` in `~/.config/ops-kit/heavy.json`: below this much free memory a Task start is held back. */
export const TASK_MIN_FREE_MB_DEFAULT = 300;

/** The Task start's safety valve in MB (`taskMinFreeMb`); the default where the file or the value cannot be read. Read apart from `minFreeMb`: a wrong one does not spoil the other. */
export function readTaskMinFreeMb(home: string): number {
  try {
    const v = (JSON.parse(readFileSync(heavyConfigPath(home), "utf8")) as { taskMinFreeMb?: unknown }).taskMinFreeMb;
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  } catch {}
  return TASK_MIN_FREE_MB_DEFAULT;
}

/** A run is long past this many times its kind's median. Not a setting (the PBI's 決定ログ). */
export const LONG_RATIO = 2;
/** Fewer finished runs of a kind than this give no median: too few to call a run long. */
export const MIN_SAMPLES = 3;

/** The kind a run is compared within: its name with every number made `#` (`local-ci 3314` and `local-ci 3320` are one kind). */
export const runKind = (name: string) => name.replace(/\d+/g, "#");

/** A kind's finished runs: `samples` is how many ended with exit 0, `typicalMs` their median time (null below MIN_SAMPLES). */
export type Typical = { typicalMs: number | null; samples: number };

/** The similar runs of a run: its kind's first two words (`bun test ./x.test.ts` and `bun test ./y.test.ts` are both `bun test`). */
export const similarKind = (name: string) => runKind(name).split(" ").slice(0, 2).join(" ");

/** The median time of each kind's runs that ended with exit 0 (a failed run stops early or late, and says nothing of a usual one). */
export function typicalByKind(history: Pick<HeavyHistoryEntry, "name" | "startedAt" | "endedAt" | "exitCode">[]): Map<string, Typical> {
  return typicalBy(history, runKind);
}

/** The same count as `typicalByKind`, grouped by `similarKind`. */
export function typicalBySimilar(history: Pick<HeavyHistoryEntry, "name" | "startedAt" | "endedAt" | "exitCode">[]): Map<string, Typical> {
  return typicalBy(history, similarKind);
}

function typicalBy(history: Pick<HeavyHistoryEntry, "name" | "startedAt" | "endedAt" | "exitCode">[], keyOf: (name: string) => string): Map<string, Typical> {
  const times = new Map<string, number[]>();
  for (const e of history) {
    if (e.exitCode !== 0) continue;
    const ms = Date.parse(e.endedAt) - Date.parse(e.startedAt);
    if (!Number.isFinite(ms) || ms < 0) continue;
    const kind = keyOf(e.name);
    times.set(kind, [...(times.get(kind) ?? []), ms]);
  }
  const out = new Map<string, Typical>();
  for (const [kind, ms] of times) {
    ms.sort((a, b) => a - b);
    const mid = Math.floor(ms.length / 2);
    const median = ms.length % 2 ? ms[mid]! : (ms[mid - 1]! + ms[mid]!) / 2;
    out.set(kind, { typicalMs: ms.length >= MIN_SAMPLES ? median : null, samples: ms.length });
  }
  return out;
}

/** `none`: too few finished runs to say; `long`: past LONG_RATIO times the median; else `normal`. */
export function verdict(elapsedMs: number, typical: Typical | undefined): RunVerdict {
  if (!typical || typical.typicalMs === null) return "none";
  return elapsedMs > typical.typicalMs * LONG_RATIO ? "long" : "normal";
}

/**
 * A run's median for the screen and the estimate: its own kind's, else the median of its similar runs (`similar` true).
 * Only the own kind's value decides the verdict, so a similar run's median never makes a run `long`.
 */
export function typicalFor(kinds: Map<string, Typical>, similarKinds: Map<string, Typical>, name: string): Typical & { similar: boolean } {
  const own = kinds.get(runKind(name));
  if (own && own.typicalMs !== null) return { ...own, similar: false };
  const sim = similarKinds.get(similarKind(name));
  if (sim && sim.typicalMs !== null) return { typicalMs: sim.typicalMs, samples: sim.samples, similar: true };
  return { typicalMs: null, samples: own?.samples ?? 0, similar: false };
}

/**
 * When everything running and waiting for a slot would be done (a wait of a job that takes no slot, `memoryOnly`, is left out), in ms from `now`: each slot is free when its running run has had its
 * median (0 once past it), and the waiting runs, oldest first, each take the slot free earliest for their kind's median.
 * A run with no median of its own kind uses its similar runs' (counted in `similar`). Runs with neither are counted in `unknown` and left out.
 * Nothing running or waiting gives `etaMs` null. The free memory's return is not in it: when it rises depends on other Tasks.
 */
export function estimateDone(
  running: Array<{ name: string; startedAt: string }>,
  allWaiting: Array<{ name: string; queuedAt: string; memoryOnly?: boolean }>,
  max: number,
  typical: Map<string, Typical>,
  now: number,
  similarTypical: Map<string, Typical> = new Map(),
): { etaMs: number | null; unknown: number; similar: number } {
  // a job that takes no slot (`memoryOnly`) does not use the slots' time: it is not waited for here
  const waiting = allWaiting.filter((w) => !w.memoryOnly);
  if (!running.length && !waiting.length) return { etaMs: null, unknown: 0, similar: 0 };
  let unknown = 0;
  let similar = 0;
  const median = (name: string) => {
    const t = typicalFor(typical, similarTypical, name);
    if (t.typicalMs === null) unknown++;
    else if (t.similar) similar++;
    return t.typicalMs;
  };
  const free = running.map((r) => Math.max((median(r.name) ?? 0) - (now - Date.parse(r.startedAt)), 0));
  while (free.length < max) free.push(0);
  for (const w of [...waiting].sort((a, b) => a.queuedAt.localeCompare(b.queuedAt))) {
    const t = median(w.name);
    if (t === null) continue;
    const i = free.indexOf(Math.min(...free));
    free[i] = free[i]! + t;
  }
  return { etaMs: Math.max(...free), unknown, similar };
}

// the history's medians, read again only when the file changes (it changes once per finished run; the screen asks every 5 s)
type Medians = { kinds: Map<string, Typical>; similar: Map<string, Typical> };
let cached: { path: string; mtimeMs: number; size: number; typical: Medians } | undefined;
function typicalFromHistory(home: string): Medians {
  const path = heavyHistoryPath(home);
  let st: { mtimeMs: number; size: number };
  try {
    st = statSync(path);
  } catch {
    return { kinds: new Map(), similar: new Map() };
  }
  if (cached && cached.path === path && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.typical;
  const history = readHeavyHistory(home);
  const typical = { kinds: typicalByKind(history), similar: typicalBySimilar(history) };
  cached = { path, mtimeMs: st.mtimeMs, size: st.size, typical };
  return typical;
}

/**
 * A run's verdict against the finished runs of its own kind in the history of `home` (the one rule of `verdict`), at `now`.
 * The history's medians are read through the same memo as the resources screen, so a call per run costs one `stat` when unchanged.
 */
export function runVerdict(home: string, run: { name: string; startedAt: string }, now: number): RunVerdict {
  // the verdict compares with the run's own kind only (`typicalFor` may give a similar run's median)
  return verdict(now - Date.parse(run.startedAt), typicalFromHistory(home).kinds.get(runKind(run.name)));
}

export function opsResources(db: Db, opts: { home: string; procRoot?: string; now?: number; queueWait?: () => "slot" | "memory" | "promotion" | null }): OpsResources {
  const heavy = readHeavyState(opts.home);
  const { kinds, similar } = typicalFromHistory(opts.home);
  const now = opts.now ?? Date.now();
  const of = (name: string) => typicalFor(kinds, similar, name);
  const ownVerdict = (r: { name: string; startedAt: string }) => runVerdict(opts.home, r, now);
  const mem = readMemInfo(opts.procRoot);
  const latest = db.sqlite.query("SELECT MAX(ts) AS ts FROM ops_load_groups").get() as { ts: number | null } | null;
  const rows = latest?.ts
    ? (db.sqlite.query("SELECT task_id, owner, kind, rss, procs FROM ops_load_groups WHERE ts = ? ORDER BY rss DESC").all(latest.ts) as Array<{
        task_id: string | null;
        owner: "task" | "daemon" | "other";
        kind: LoadKind;
        rss: number;
        procs: number;
      }>)
    : [];
  // the names of the Tasks that appear, each looked up once
  const titles = new Map<string, string | null>();
  const title = (id: string | null) => {
    if (id === null) return null;
    if (!titles.has(id)) titles.set(id, db.getTask(id)?.title ?? null);
    return titles.get(id)!;
  };
  return {
    memory: mem && { ...mem, floorBytes: heavy.config.minFreeMb * MB, safetyBytes: readTaskMinFreeMb(opts.home) * MB },
    slots: {
      max: heavy.config.max,
      running: heavy.running.map((r) => ({ ...r, taskTitle: title(r.taskId), ...of(r.name), verdict: ownVerdict(r) })),
      beside: heavy.beside.map((r) => ({ ...r, taskTitle: title(r.taskId), ...of(r.name), verdict: ownVerdict(r) })),
      waiting: heavy.waiting.map((w) => ({ ...w, memoryOnly: w.memoryOnly === true, taskTitle: title(w.taskId), ...of(w.name) })),
    },
    eta: estimateDone(heavy.running, heavy.waiting, heavy.config.max, kinds, now, similar),
    // the Tasks the start holds back for memory: the reason is TaskManager's own (`slotBlock`), not compared again here
    taskWaits:
      opts.queueWait?.() === "memory" ? db.listQueuedTasks().map((t) => ({ taskId: t.id, taskTitle: title(t.id), queuedAt: new Date(t.queuedAt ?? t.createdAt).toISOString(), reason: "memory" as const })) : [],
    consumers: latest?.ts
      ? { at: latest.ts, groups: rows.map((g) => ({ taskId: g.task_id, taskTitle: title(g.task_id), owner: g.owner, kind: g.kind, rssBytes: g.rss, procs: g.procs })) }
      : null,
    jobs: db.listJobs(now - JOBS_KEEP_MS).map(({ summary: _s, cwd: _c, repo: _r, head: _h, base: _b, kinds: _k, result: _x, ...j }) => ({ ...j, taskTitle: title(j.taskId) })),
  };
}
