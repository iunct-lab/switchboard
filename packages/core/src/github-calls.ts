/**
 * What the daemon asked of GitHub, one row per call (github_calls): when, which operation, on which repository, what
 * asked for it (the trigger), and what GitHub said about its limit. Never the arguments, the query, a body or a
 * credential: the row is built from `GithubCallMetric`, whose fields hold none of them. Written like api_requests:
 * buffered, then saved together once a minute with the rows past their period dropped in the same transaction.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { GithubCall, GithubCallsSummary, GithubCallsTotal } from "@switchboard/protocol";
import { callMetric, noCall, type GithubCallMetric, type GithubFailure, type MetricSink } from "../../../ops-kit/src/gh.ts";
import { type GhRunner } from "./backlog-gh.ts";
import type { Db } from "./db.ts";
import type { ServerContextInit } from "./server/context.ts";

/** How often the buffered calls are saved. */
export const GITHUB_CALLS_FLUSH_MS = 60_000;
const DAY_MS = 24 * 3600 * 1000;
const KEEP_DAYS = 7;

/** What asked for the calls made inside `withTrigger`; carried by the async context, so imports that run at the same time do not mix. */
export const githubTrigger = new AsyncLocalStorage<string>();
export const withTrigger = <T>(name: string, fn: () => T): T => githubTrigger.run(name, fn);
/** Runs what leaves BacklogSync's own import and send work (a listener, and the calls and timers it starts) outside the trigger, so its calls are not named by the import that woke it. */
export const outsideTrigger = <T>(fn: () => T): T => githubTrigger.exit(fn);

/** How long the rows are kept: 7 days, or `SWITCHBOARD_GITHUB_CALLS_KEEP_DAYS` when it is a positive number. */
export const githubCallsKeepMs = (env: Record<string, string | undefined> = process.env): number => {
  const days = Number(env.SWITCHBOARD_GITHUB_CALLS_KEEP_DAYS);
  return (Number.isFinite(days) && days > 0 ? days : KEEP_DAYS) * DAY_MS;
};

/** The row of a measure: its trigger is the one given, else the async context's, else `other`. Fields are copied one by one, so nothing else rides along. */
export const callOf = (m: GithubCallMetric): GithubCall => ({
  at: m.at, op: m.op, kind: m.kind, host: m.host, repo: m.repo, trigger: m.trigger ?? githubTrigger.getStore() ?? "other", taskId: m.taskId,
  ok: m.ok, failure: m.failure, cost: m.cost, remaining: m.remaining, resource: m.resource, resetAt: m.resetAt,
});

/** `gh`, measuring each call into `sink` (a runner that throws is a failed call too). Give BacklogSync the runner without this and the sink: it measures its own. `refusalOf`: the reason a call was refused for while a wait stands (the gate's), measured as one that did not reach GitHub. */
export const recordingGh = (gh: GhRunner, sink: MetricSink, clock = () => Date.now(), refusalOf: (r: object) => GithubFailure | null = () => null): GhRunner => async (args, cwd) => {
  const r = await Promise.resolve().then(() => gh(args, cwd)).catch((e: unknown) => {
    sink(callMetric(args, "", String((e as Error)?.message ?? e), 1, clock()));
    throw e;
  });
  const refused = refusalOf(r);
  sink(refused ? noCall(callMetric(args, "", "", 1, clock()).op, "waited", clock(), refused) : callMetric(args, r.stdout, r.stderr, r.code, clock()));
  return r;
};

/** The calls waiting to be saved. `save` throwing drops the batch (a record is not worth the daemon) and says so once. */
export class GithubCallLog {
  private rows: GithubCall[] = [];
  private failed = false;
  private timer: NodeJS.Timeout | null = null;
  constructor(private readonly save: (rows: GithubCall[], keepMs: number) => void, private readonly env: Record<string, string | undefined> = process.env, private readonly flushMs = GITHUB_CALLS_FLUSH_MS) {}

  readonly sink: MetricSink = (m) => void this.rows.push(callOf(m));

  start(): void {
    this.timer = setInterval(() => this.flush(), this.flushMs);
    this.timer.unref();
  }

  /** Stops the timer and saves what is left. */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.flush();
  }

  flush(): void {
    if (this.rows.length === 0) return;
    const rows = this.rows;
    this.rows = [];
    try {
      this.save(rows, githubCallsKeepMs(this.env));
    } catch (e) {
      if (!this.failed) console.warn(`github_calls: write failed (${String((e as Error).message ?? e)})`);
      this.failed = true;
    }
  }
}

/** Makes the log and the measuring runner: `ghRaw` is the runner as given (BacklogSync measures through the sink itself), `opts.gh` the one every other path uses. */
export function setupGithubCalls(sc: Pick<ServerContextInit, "db" | "opts" | "ghRaw" | "githubCalls" | "githubGate">): void {
  sc.ghRaw = sc.opts.gh;
  sc.githubCalls = new GithubCallLog((rows, keepMs) => sc.db.insertGithubCalls(rows, keepMs));
  sc.githubCalls.start();
  sc.opts = { ...sc.opts, gh: recordingGh(sc.ghRaw, sc.githubCalls.sink, undefined, (r) => sc.githubGate.refusalOf(r)) };
}

const HOUR_MS = 3600 * 1000;
const emptyTotal = (): GithubCallsTotal => ({ calls: 0, waited: 0, shared: 0, failed: 0, cost: 0, costUnknown: 0 });
const addTo = (t: GithubCallsTotal, c: GithubCall): void => {
  if (c.kind === "call") {
    t.calls++;
    if (c.cost === null) t.costUnknown++;
  } else t[c.kind]++;
  if (!c.ok) t.failed++;
  t.cost += c.cost ?? 0;
};

/**
 * The calls of the last `hours` added up when read (nothing is summed in advance). A call without `cost` is counted in `costUnknown`, never estimated.
 * `observed` is what GitHub's own counter fell by: per `resetAt` window of the graphql rows, the largest `remaining` minus the smallest (answers of calls that ran together can come back out of order, so the order of `at` is not the order GitHub counted in; the call that saw the largest `remaining` has its own cost not in it).
 */
export function githubCallsSummary(db: Db, hours: number, now = Date.now()): GithubCallsSummary {
  const rows = db.listGithubCalls(now - hours * HOUR_MS);
  const groups = <K>(key: (c: GithubCall) => K) => {
    const m = new Map<string, { key: K; total: GithubCallsTotal }>();
    for (const c of rows) {
      const k = key(c);
      const id = JSON.stringify(k);
      const g = m.get(id) ?? { key: k, total: emptyTotal() };
      addTo(g.total, c);
      m.set(id, g);
    }
    return [...m.values()];
  };
  const alone = <K>(key: (c: GithubCall) => K) => groups(key).map((g) => ({ key: g.key, ...g.total })).sort((a, b) => b.calls - a.calls);
  const windows = new Map<number, { max: number; min: number }>();
  for (const c of rows) {
    if (c.resource !== "graphql" || c.remaining === null || c.resetAt === null) continue;
    const w = windows.get(c.resetAt);
    if (w) (w.max = Math.max(w.max, c.remaining), w.min = Math.min(w.min, c.remaining));
    else windows.set(c.resetAt, { max: c.remaining, min: c.remaining });
  }
  return {
    hours,
    byHour: groups((c) => ({ hour: Math.floor(c.at / HOUR_MS) * HOUR_MS, trigger: c.trigger, repo: c.repo, taskId: c.taskId })).map((g) => ({ ...g.key, ...g.total })).sort((a, b) => b.hour - a.hour || b.calls - a.calls),
    byTrigger: alone((c) => c.trigger),
    byRepo: alone((c) => c.repo),
    byTask: alone((c) => c.taskId),
    observed: [...windows].map(([resetAt, w]) => ({ resetAt, used: w.max - w.min })).sort((a, b) => a.resetAt - b.resetAt),
    attributed: rows.reduce((n, c) => n + (c.cost ?? 0), 0),
  };
}
