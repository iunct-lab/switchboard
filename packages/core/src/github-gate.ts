/**
 * The one place the daemon's GitHub waits live. A limit or an outage GitHub answered with (the reason and the time it
 * ends) is kept here, and the daemon's `gh` — the runner `startServer` was given, wrapped once by `wrap` — refuses every
 * call with the reason and the time while it stands, so nothing the daemon asks (the import, a send, a pull request's
 * facts, the flow, a title suggestion, the budget's read) reaches GitHub meanwhile, whoever asks. A caller does not check
 * the wait itself; it reads it (`waiting`) only to know when to try again.
 *
 * The wait a repository stored (`retryAt`) survives a restart and is part of the gate's wait. It is kept apart from the
 * host's in memory: the gate never writes it, the backlog's import and send do (docs/design/backlog-sync.md).
 */
import type { GithubBudget } from "@switchboard/protocol";
import { githubHost, GithubRetryState, parseIncluded, responseOf, retryAtFromResponse, waitMessage, type GithubFailure, type GithubResponse } from "../../../ops-kit/src/gh.ts";
import type { GhRunner } from "./backlog-gh.ts";
import type { Db } from "./db.ts";

/** The longest a reported time is held to: GitHub's primary limit window. */
export const GITHUB_WAIT_CAP_MS = 3_600_000;

/**
 * The share of GitHub's GraphQL limit kept for what a person or a Task asks for: a write, the merge judgement, a Task's
 * read, an owner's action. A background read (the scheduled import, the flow's own refresh, the budget's read) is not
 * made once the remaining count is at or below this share of the limit, until the window's end. The share is a value
 * decided once, not a setting.
 */
export const FOREGROUND_RESERVE_SHARE = 0.2;

/** What a background read held back by the foreground's share says: no limit was met, so it does not read as one. */
export const holdMessage = (until: number) => `GitHub の残りを書き込みと利用者の操作に残すため、定期の読みを ${new Date(until).toISOString()} まで控えます`;

export type GithubWait = { until: number; reason: GithubFailure | null };

export class GithubGate {
  private readonly state: GithubRetryState;
  /** The answers `wrap` refused, and for which reason: a measure of them says "waited", not a call that reached GitHub. */
  private readonly refusals = new WeakMap<object, GithubFailure>();
  /** The GraphQL limit the last successful answer with headers carried (resetAt in ms); null until one came. In memory only. */
  private graphql: { remaining: number; limit: number; resetAt: number } | null = null;

  constructor(private readonly db: Pick<Db, "listWorkspaces" | "getWorkspaceBacklogSource" | "getBacklogRepository">, private readonly clock: () => number = () => Date.now()) {
    this.state = new GithubRetryState(clock);
  }

  /**
   * What `host` is waited for and until when; null = calls go. The reason is null for a wait only a repository stored
   * (its kind was not kept). The repositories' stored waits count for the host as a whole: GitHub's limits are per token.
   */
  waiting(host = githubHost()): GithubWait | null {
    const held = this.state.waiting(host);
    const now = this.clock();
    let until = 0;
    for (const ws of this.db.listWorkspaces()) {
      const source = this.db.getWorkspaceBacklogSource(ws.id);
      if (source && source.host === host) until = Math.max(until, this.db.getBacklogRepository(source)?.retryAt ?? 0);
    }
    if (held && held.until >= until) return held;
    return until > now ? { until, reason: held?.reason ?? null } : null;
  }

  /** Records a failed answer; returns its kind and the time it is waited until (null = a usual error or an auth failure, nothing waited for). */
  failed(r: GithubResponse, host = githubHost()) {
    return this.state.failed(host, r);
  }

  /**
   * A limit or an outage a Task's `gh` met, reported through `POST /api/github/wait`. It only adds to the wait or extends
   * it; the time is cut to an hour from now (GitHub's primary window), so a report cannot hold the reads longer. Returns the wait.
   */
  reported(kind: "primary" | "secondary" | "transient", until: number | null, host = githubHost()): GithubWait {
    const now = this.clock();
    const w = this.state.extend(host, kind, until === null ? null : Math.min(until, now + GITHUB_WAIT_CAP_MS));
    return { until: w.until, reason: kind };
  }

  /** The GraphQL budget as last seen while the remaining count is at or below the foreground's share of the limit and the window has not ended; null = background reads go. */
  heldBudget(): GithubBudget | null {
    const g = this.graphql;
    if (!g || g.resetAt <= this.clock() || g.remaining > g.limit * FOREGROUND_RESERVE_SHARE) return null;
    return { remaining: g.remaining, limit: g.limit, resetsAt: Math.floor(g.resetAt / 1000) };
  }

  /** When a background read may go again (ms) while the foreground's share is held; null = it may go now. No answer seen yet = null: nothing is asked to find out. */
  backgroundHold(): number | null {
    const held = this.heldBudget();
    return held ? held.resetsAt * 1000 : null;
  }

  /** Keeps the GraphQL limit a successful answer's `--include` headers carry. */
  private remember(args: string[], stdout: string): void {
    if (!args.includes("--include")) return;
    const { headers } = parseIncluded(stdout);
    if (headers["x-ratelimit-resource"] !== "graphql") return;
    const remaining = Number(headers["x-ratelimit-remaining"]);
    const limit = Number(headers["x-ratelimit-limit"]);
    const reset = Number(headers["x-ratelimit-reset"]);
    if (headers["x-ratelimit-remaining"] === undefined || !Number.isFinite(remaining) || !(limit > 0) || !Number.isFinite(reset)) return;
    this.graphql = { remaining, limit, resetAt: reset * 1000 };
  }

  /** `startedAt`: when the call that succeeded began (from `now`). */
  succeeded(startedAt: number, host = githubHost()): void {
    this.state.succeeded(host, startedAt);
  }

  /** The reason an answer was refused for by `wrap`; null = it was not refused by the gate. */
  refusalOf(r: object): GithubFailure | null {
    return this.refusals.get(r) ?? null;
  }

  /** The runner that stands in front of `gh`: refuses while the wait stands, and records the limits it is answered with, the GraphQL count left and the successes it sees. */
  wrap(gh: GhRunner): GhRunner {
    return async (args, cwd) => {
      const wait = this.waiting();
      if (wait) {
        const reason = wait.reason ?? "primary";
        const refused = { code: 1, stdout: "", stderr: waitMessage({ until: wait.until, reason }) };
        this.refusals.set(refused, reason);
        return refused;
      }
      const startedAt = this.clock();
      const r = await gh(args, cwd);
      if (r.code === 0) (this.succeeded(startedAt), this.remember(args, r.stdout));
      else {
        // a limit is the token's, so every caller waits for it. A 5xx or a dropped connection met here is not
        // recorded: only the import records an outage it met (`failed`), and so does a Task's report (`reported`); either
        // wait then holds every caller too
        const response = responseOf(r.stdout, r.stderr);
        const kind = retryAtFromResponse(response, this.clock())?.kind;
        if (kind === "primary" || kind === "secondary") this.failed(response);
      }
      return r;
    };
  }
}
