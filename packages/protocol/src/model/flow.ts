import { z } from "zod";

/**
 * The stages of a PBI's way from the request to its close, each cut by marks the skills always leave (Issue / PR
 * times, the Task's claim comment, the `[<name>] review` comment) — not by the Project's Status, whose changes
 * through the API leave no event. docs/design/flow-metrics.md.
 */
export const FlowStage = z.enum(["request", "split", "wait", "build", "review-wait", "review", "close"]);
export type FlowStage = z.infer<typeof FlowStage>;

/** One merged PR: how many review rounds it had. */
export const FlowPrRecord = z.object({ number: z.number(), reviews: z.number() });
export type FlowPrRecord = z.infer<typeof FlowPrRecord>;

/** One closed PBI's flow. A stage is ms, or null when a mark it needs is missing (never guessed). */
export const FlowPbi = z.object({
  repo: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  /** The workspace whose Backlog the PBI is in (the id of the workspace its repository was read from). */
  workspaceId: z.string(),
  storyPoints: z.number().nullable(),
  closedAt: z.string(),
  stages: z.partialRecord(FlowStage, z.number().nullable()),
  /** Sum of `## 判断待ち` → the next `## 回答` on the PBI and its Tasks (ms). */
  userWaitMs: z.number(),
  /** How many `## 判断待ち` comments the PBI and its Tasks have (each ask once; the wait itself is `userWaitMs`). */
  userWaits: z.number(),
  /** Per PR: how many `[<name>] review` comments it got. */
  reviewRounds: z.array(z.number()),
  /** How many Task Issues (sub-issues) the PBI has; fewer when the list was cut. */
  taskIssues: z.number(),
  /**
   * The Switchboard Tasks of the PBI or one of its Tasks (a stage Task, or a title starting with `#<number> `) and the bundle
   * Tasks that took the PBI, each once and in full (a bundle over three PBIs is in each one's count and cost); null when the DB was not read.
   * `implementLaunches`: the PBI's stage Tasks of 実装 (`stage.action` `complete`; a resume counts as one too).
   */
  tasks: z
    .object({
      count: z.number(),
      runMs: z.number(),
      costUsd: z.number(),
      implementLaunches: z.number(),
      /** Each of those Tasks (a bundle Task that took the PBI is among them once): its cost and run time. */
      items: z.array(z.object({ id: z.string(), costUsd: z.number(), runMs: z.number() })),
      /** When the earliest bundle Task that took this PBI was created (ms); null = none did. */
      bundleStartAt: z.number().nullable(),
      /** The pull requests those bundle Tasks opened, of the repository whose PRs the flow reads (the numbers). */
      bundlePrs: z.array(z.number()),
    })
    .nullable(),
  /** How the PBI was worked: a bundle Task took it (`p3-bundle`), else a Task under `p0-pipeline` worked on it; null = neither is recorded (a Task from before the provenance, or none). */
  process: z.enum(["p3-bundle", "p0-pipeline"]).nullable(),
  /** When work started (ms): the end of stage `wait` (the first claim mark, else the first PR's creation); null = neither is recorded. */
  startAt: z.number().nullable(),
  /** When the last of its merged PRs was merged (ms); null = none. */
  mainAt: z.number().nullable(),
  /** Its merged PRs: the review marks each has. */
  prs: z.array(FlowPrRecord),
});
export type FlowPbi = z.infer<typeof FlowPbi>;

/** A stage over the PBIs closed in a period: median / p90 of the known times (ms) and how many PBIs had one. */
export const FlowStageSummary = z.object({ p50: z.number().nullable(), p90: z.number().nullable(), count: z.number() });
export type FlowStageSummary = z.infer<typeof FlowStageSummary>;

export const FlowSummary = z.object({
  stages: z.object({ request: FlowStageSummary, split: FlowStageSummary, wait: FlowStageSummary, build: FlowStageSummary, "review-wait": FlowStageSummary, review: FlowStageSummary, close: FlowStageSummary }),
  /** The stage with the largest median; null when no stage is known. */
  bottleneck: FlowStage.nullable(),
  closed: z.number(),
  storyPoints: z.number(),
});
export type FlowSummary = z.infer<typeof FlowSummary>;

/**
 * One week of the backlog: from `weekStart` (YYYY-MM-DD, a Monday, 00:00 UTC) for 7 days, the PBIs and requests
 * opened and closed, `net` = opened − closed (both kinds), and the Tasks whose final report put something off that week
 * (`deferredTasks`) with the Issues of this repository they opened (`deferredIssues`).
 */
export const FlowWeek = z.object({
  weekStart: z.string(),
  pbiOpened: z.number(),
  pbiClosed: z.number(),
  requestOpened: z.number(),
  requestClosed: z.number(),
  net: z.number(),
  deferredTasks: z.number(),
  deferredIssues: z.number(),
});
export type FlowWeek = z.infer<typeof FlowWeek>;

/**
 * A closed PBI's implementation time against the closed PBIs of its Story Points (`Judgement` in backlog-estimate.ts): `judged`
 * with the median and p25–p75 of those, the ratio to the median, and whether it is an outlier (more than twice); `none` with the reason.
 */
export const FlowJudgement = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("judged"), implementMs: z.number(), p25: z.number(), p50: z.number(), p75: z.number(), ratio: z.number(), outlier: z.boolean(), count: z.number(), days: z.number() }),
  z.object({ kind: z.literal("none"), reason: z.enum(["bundle", "no-points", "no-actual", "few"]), count: z.number(), days: z.number() }),
]);
export type FlowJudgement = z.infer<typeof FlowJudgement>;

/** p25 / p50 / p75 of a set of numbers (ms, counts or dollars); each null when the set is empty. */
export const FlowSpread = z.object({ p25: z.number().nullable(), p50: z.number().nullable(), p75: z.number().nullable() });
export type FlowSpread = z.infer<typeof FlowSpread>;

/** One Story Points value of the closed PBIs of the window: how many, the spreads, and how many of them are outliers. */
export const FlowSpRow = z.object({
  storyPoints: z.number(),
  count: z.number(),
  implementMs: FlowSpread,
  perTaskMs: FlowSpread,
  splitMs: FlowSpread,
  costUsd: FlowSpread,
  outliers: z.number(),
});
export type FlowSpRow = z.infer<typeof FlowSpRow>;

/** One repository's table over the judgement window (`days`): its Story Points rows, and how many judged PBIs were from half to twice the median. */
export const FlowEstimate = z.object({
  repo: z.string(),
  workspaceId: z.string(),
  days: z.number(),
  rows: z.array(FlowSpRow),
  within: z.number(),
  judged: z.number(),
});
export type FlowEstimate = z.infer<typeof FlowEstimate>;

/**
 * One outlier: a closed PBI whose implementation took more than twice its Story Points' median. `diffs`: each count of its work with the
 * median of the same count over the judged PBIs of its Story Points (`median` null when there is none).
 */
export const FlowOutlier = z.object({
  repo: z.string(),
  workspaceId: z.string(),
  number: z.number(),
  title: z.string(),
  storyPoints: z.number(),
  closedAt: z.string(),
  judgement: FlowJudgement,
  diffs: z.array(z.object({ key: z.enum(["taskIssues", "prs", "reviews", "implementLaunches", "userWaits"]), value: z.number(), median: z.number().nullable() })),
});
export type FlowOutlier = z.infer<typeof FlowOutlier>;

/**
 * `GET /api/flow`: the last `days` days and the `days` before, over every registered workspace's repository, and
 * the five PBIs of the period that took longest (the sum of their known stages). A workspace GitHub could not be read for
 * is in `errors`; the others are still answered. A workspace with no imported repository is named in `unread`. Held in memory for an hour (`fetchedAt`), never stored.
 */
export const FlowView = z.object({
  days: z.number(),
  fetchedAt: z.number(),
  current: FlowSummary,
  previous: FlowSummary,
  slowest: z.array(FlowPbi),
  errors: z.array(z.object({ workspace: z.string(), message: z.string() })),
  /** Workspaces with no imported repository (never imported, or no GitHub one): their PBIs are not in the numbers. */
  unread: z.array(z.string()),
  /** The weeks of the last `days` days, every repository read summed; not shown on the screen. */
  weeks: z.array(FlowWeek),
  /** One per repository read with a database: the Story Points table of its PBIs closed in the judgement window (`days` of FlowEstimate). */
  estimates: z.array(FlowEstimate),
  /** The outliers of those repositories, newest first. */
  outliers: z.array(FlowOutlier),
});
export type FlowView = z.infer<typeof FlowView>;

/** The closed PBIs of one way of working (`process`; null = not recorded), pooled: a bundle Task's cost and PRs count once however many PBIs it took. */
export const FlowProcessRow = z.object({
  process: z.enum(["p3-bundle", "p0-pipeline"]).nullable(),
  pbis: z.number(),
  storyPoints: z.number(),
  /** Median from the start (the earlier of the first claim and the bundle Task's creation) to the last merge; ms. */
  toMainP50: z.number().nullable(),
  /** Median from the start to the PBI's close; ms. */
  toCloseP50: z.number().nullable(),
  /** null = no PBI of the way had its Tasks read (no DB). */
  costUsd: z.number().nullable(),
  /** The cost of the PBIs with Story Points / their Story Points; null when none has them (or no cost was read). */
  costPerSp: z.number().nullable(),
  /** Median review rounds over the PRs. */
  reviewsP50: z.number().nullable(),
  /** How many of the way's PRs a later PR reverted; null = the reverts were not read (no repository). */
  revertedPrs: z.number().nullable(),
  prs: z.number(),
  /** Fewer than 3 PBIs: too few to read a median from. */
  few: z.boolean(),
});
export type FlowProcessRow = z.infer<typeof FlowProcessRow>;
