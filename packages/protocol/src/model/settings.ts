import { z } from "zod";
import { RunnerId } from "../events.ts";
import { SettingsPrice } from "./pricing.ts";
import { ModelOption } from "./runner.ts";

/** The range of the run slots (`Settings.maxRunners`). The backlog queue's concurrency uses the same range (`BacklogQueueConcurrency`). */
export const MAX_RUNNERS = { min: 1, max: 8 } as const;
export const MaxRunners = z.number().int().min(MAX_RUNNERS.min).max(MAX_RUNNERS.max);

/** The name of the Settings field of `quotaAndResume.flowLimit`: the screen's label and the log line that points at it are this one. */
export const FLOW_LIMIT_FIELD = "開発の流れの同時の上限";

/**
 * LLM routing suggestions. The runner is asked through its own adapter (Switchboard holds no API key), so the
 * choice of runner and model (`choices.routing`) decides whose subscription quota a task creation spends.
 */
export const LlmRoutingSettings = z
  .object({
    enabled: z.boolean().default(false),
    /**
     * How long a task creation waits for the suggestion before going with the rule table alone. The default is the
     * 5 s the design asks for, but a real `claude -p` turn (CLI start + extended thinking) measured ~12 s, so it is
     * a knob: raising it trades a slower Create button for actually getting a suggestion.
     */
    timeoutMs: z.number().int().min(1000).max(60_000).default(5000),
  })
  .prefault({});
export type LlmRoutingSettings = z.infer<typeof LlmRoutingSettings>;

export const RoutingSettings = z.object({ llm: LlmRoutingSettings }).prefault({});
export type RoutingSettings = z.infer<typeof RoutingSettings>;

/**
 * The automatic judgement at the end of a turn: one read-only turn of this runner reads the last reply and
 * says whether the task is done or waiting on the person. On by default with Codex (the person's choice,
 * 2026-09-28); when it cannot answer, Claude Haiku is asked once instead (`choices.judgeFallback`).
 */
export const JudgeSettings = z
  .object({
    enabled: z.boolean().default(true),
    /** The rubric judge's input caps in characters: the transcript, the person's later messages in all, and each of them. */
    recapChars: z.number().int().positive().default(12_000),
    laterChars: z.number().int().positive().default(4_000),
    laterEachChars: z.number().int().positive().default(600),
    /** For a stage Task: the PBI's story and out-of-scope (each), and the source request's `## 要望`, in characters. */
    pbiChars: z.number().int().positive().default(800),
    requestChars: z.number().int().positive().default(800),
    /** The skills the request names, all together, in characters. */
    skillChars: z.number().int().positive().default(20_000),
  })
  .prefault({});
export type JudgeSettings = z.infer<typeof JudgeSettings>;

/**
 * The summary of a Task's situation: one read-only turn of this runner reads the first request, the previous summary
 * and the record since, as lines. Claude Sonnet 5.5: on ten past Tasks it was the only candidate besides the top model whose
 * mistakes and misses were both at the top model's level, at about half its cost (docs/design/task-overview.md, "Choosing the
 * summary model"); its runner, model and effort are `choices.overview`.
 */
export const OverviewSettings = z
  .object({
    /** A new summary every this many tool calls while a turn runs; 0 = only at the end of a turn. */
    everyToolCalls: z.number().int().min(0).max(1000).default(40),
    /** The record lines one turn reads, in characters. */
    inputChars: z.number().int().positive().default(12_000),
    timeoutMs: z.number().int().min(1000).max(600_000).default(90_000),
  })
  .prefault({});
export type OverviewSettings = z.infer<typeof OverviewSettings>;

/**
 * The conductor: when a new session of it takes over and how much its turns are given (tasks/sessions.ts), and when it
 * looks around by itself (server/conductor-patrol.ts). The ranges are written once here, for the settings and for their PATCH. Why the rotation defaults are these: docs/design/conductor.md.
 */
const conductorFields = {
  /** A new session once the last API call's context is over this many tokens. */
  rotateTokens: z.number().int().min(1000).max(1_000_000),
  /** … or once the conversation has been quiet this long. */
  rotateIdleMs: z.number().int().min(60_000).max(30 * 86_400_000),
  /** The most the current state given with a turn takes, in bytes of UTF-8. */
  situationBytes: z.number().int().min(2000).max(100_000),
  /** How many of the last exchanges a new session is given as they were written. */
  recentExchanges: z.number().int().min(1).max(50),
  /** A patrol this long after the one before. */
  patrolEveryMs: z.number().int().min(30 * 60_000).max(86_400_000),
  /** The time of the day's first patrol, which sums up the night: `HH:MM` in Japan time. */
  morningAt: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  /** A nudge nothing moved on for this long is raised again at the next patrol. */
  quietMs: z.number().int().min(3_600_000).max(7 * 86_400_000),
};
export const ConductorSettings = z
  .object({
    rotateTokens: conductorFields.rotateTokens.default(60_000),
    rotateIdleMs: conductorFields.rotateIdleMs.default(3_600_000),
    situationBytes: conductorFields.situationBytes.default(20_000),
    recentExchanges: conductorFields.recentExchanges.default(6),
    patrolEveryMs: conductorFields.patrolEveryMs.default(3 * 3_600_000),
    morningAt: conductorFields.morningAt.default("07:00"),
    quietMs: conductorFields.quietMs.default(86_400_000),
  })
  .prefault({});
export type ConductorSettings = z.infer<typeof ConductorSettings>;

/**
 * Evals: the rubric judge at the end of a `done` turn. On by default, like the two-way judge; the runner and
 * model are the `judge` setting's (one setting, one subscription), so this only switches it off.
 */
export const EvalsSettings = z.object({ judge: z.object({ enabled: z.boolean().default(true) }).prefault({}) }).prefault({});
export type EvalsSettings = z.infer<typeof EvalsSettings>;

/**
 * Naming a task after its first turn. On by default: it spends a runner's quota once per task. Codex `gpt-6-luna`
 * (the person's choice, 2026-09-28, the same answer as the judge's); when it cannot answer, the judge's fallback is asked.
 * Its runner, model and effort are `choices.titles`.
 */
export const TitlesSettings = z.object({ auto: z.boolean().default(true) }).prefault({});
export type TitlesSettings = z.infer<typeof TitlesSettings>;

/**
 * Start an investigation Task by itself when an error the daemon reads is new. Off by default. `since` = when it was switched
 * on (an error before it is not picked up); `seenAt` = the last error the daemon has handled. Only `enabled` is sent by PATCH.
 */
export const AutoInvestigate = z.object({ enabled: z.boolean().default(false), since: z.number().nullable().default(null), seenAt: z.number().nullable().default(null) }).prefault({});
export type AutoInvestigate = z.infer<typeof AutoInvestigate>;

/**
 * The kinds of Task that start by themselves: the feedback modes (`FeedbackInput.mode`) and the backlog stages
 * (`BacklogAction`), under their own names.
 */
export const AutoStartKind = z.enum(["fix", "request", "to-pbi", "to-tasks", "complete", "check", "close", "direct", "new-repo", "upstream-sync", "adopt-repo", "baseline", "bundle", "work-machine-add", "work-machine-remove", "investigate"]);
export type AutoStartKind = z.infer<typeof AutoStartKind>;

/**
 * One kind's own permission mode, budget and 並走 (its runner / model / effort are `choices["kind:<kind>"]`; no row there = the kind
 * follows the common runner). `permissionMode` absent = the runner's default. `budgetUsd` absent = the settings' default; `shadow` absent = the
 * common 並走, "off" = none, a runner = mirror to it.
 */
export const AutoStartChoice = z.object({ permissionMode: z.string().optional(), budgetUsd: z.number().positive().optional(), shadow: z.union([z.literal("off"), RunnerId]).optional() });
export type AutoStartChoice = z.infer<typeof AutoStartChoice>;

/**
 * What a Task that starts by itself runs on: the backlog stage buttons and the feedback button. The runner / model / effort
 * are `choices.autoStart` (a kind's own: `choices["kind:<kind>"]`). `byKind`: a kind's permission mode, budget and 並走.
 */
export const AutoStartSettings = z
  .object({
    byKind: z
      .object({
        fix: AutoStartChoice.optional(),
        request: AutoStartChoice.optional(),
        "to-pbi": AutoStartChoice.optional(),
        "to-tasks": AutoStartChoice.optional(),
        complete: AutoStartChoice.optional(),
        check: AutoStartChoice.optional(),
        close: AutoStartChoice.optional(),
        direct: AutoStartChoice.optional(),
        "new-repo": AutoStartChoice.optional(),
        "upstream-sync": AutoStartChoice.optional(),
        "adopt-repo": AutoStartChoice.optional(),
        baseline: AutoStartChoice.optional(),
        "work-machine-add": AutoStartChoice.optional(),
        "work-machine-remove": AutoStartChoice.optional(),
        bundle: AutoStartChoice.optional(),
        investigate: AutoStartChoice.optional(),
      })
      .prefault({}),
    /**
     * 上限のときの代わり: while the decided runner is at `usageLimit`, the next usable runner of this order starts
     * the Task instead, on its CLI default model. Empty = no switch.
     */
    fallback: z.array(RunnerId).default([]),
    /**
     * 自動で使う上限（使用率）: nothing starts by itself on a runner that has a usage window at this value or more that has
     * not reset. The order's next usable runner starts it; with none, it waits for the window's reset.
     */
    usageLimit: z.number().min(0.5).max(1).default(0.9),
  })
  .prefault({});
export type AutoStartSettings = z.infer<typeof AutoStartSettings>;

/** The kernel's own tunables (the part of the Tasks that picks by evidence). */
const kernelFields = {
  /** The share of Tasks (a ratio of counts, 0 to 1) spent on exploring instead of the best-known choice. A count, not a cost: a cost is known only as an estimate, and a count can be compared with the strata's n as it is. */
  explorationShare: z.number().min(0).max(1),
};

/**
 * Values the person may want to tune while running, one group per section of the settings screen. The ranges
 * are written once here (no defaults) and used by both `Settings` (with the defaults) and `SettingsPatch` (partial).
 * The defaults are the constants core used before; those constants stay in core as the source of the defaults.
 */
const quotaAndResumeFields = {
  /** Wait before resuming a usage-limit stop whose reset time is unknown; doubles per attempt up to `retryMaxDelayMs`. */
  retryDelayMs: z.number().int().min(60_000).max(86_400_000),
  retryMaxDelayMs: z.number().int().min(60_000).max(86_400_000),
  /** Give up resuming after this many usage-limit stops in a row (`MAX_CONSECUTIVE_STOPS`). */
  maxLimitStops: z.number().int().min(1).max(100),
  /** The text sent on a usage-limit resume. The daemon puts `[Switchboard 自動再開] ` before it, so it is still told apart. */
  resumePrompt: z.string().trim().min(1).max(2000),
  /** How many times a Task stopped by a daemon stop is resumed (`MAX_STOP_RESUMES`). */
  maxStopResumes: z.number().int().min(1).max(10),
  /** A Task in a turn, or on its runner's background jobs, with no event for this long is shown as 応答なし (`WAIT_BOUNDS.silentMs`). */
  silentAfterMs: z.number().int().min(60_000).max(86_400_000),
  /** The longest a wait for something this machine does itself may last before the person is told: a job, a run slot, a resume that is due (`WAIT_BOUNDS.ownMs`). */
  waitLimitMs: z.number().int().min(60_000).max(30 * 86_400_000),
  /** How long the backlog queue may start nothing (enabled, none of its 実装 Tasks running, not for the usage limit) before the person is told. */
  queueStallMs: z.number().int().min(60_000).max(86_400_000),
  /** The longest a wait for someone else's work may last before the person is told: a PR or an Issue of another Task, a stop with no end of its own (`WAIT_BOUNDS.othersMs`). */
  dependsLimitMs: z.number().int().min(60_000).max(30 * 86_400_000),
  /** The runner comparison marks a row with fewer Tasks than this as a thin sample (`THIN_SAMPLE` in web). */
  thinSample: z.number().int().min(1).max(1000),
  /** At most this many flow-improvement PBIs are in progress at once; backlog-next starts no more (P0 excepted). */
  flowLimit: z.number().int().min(0).max(100),
  /** The most the `flow-improvement` work may take of the week's usage (0〜1); backlog-next starts no more of it above this (P0 excepted). */
  flowShareLimit: z.number().min(0).max(1),
  /** The budget (USD) of a Task made without one (a request, a schedule with none). null = no budget. Cost caps live in this group: this and `fableBudgetUsd`. */
  defaultBudgetUsd: z.number().positive().max(10_000).nullable(),
  /** Fable の Task に、予算が無ければ付ける既定の予算。Fable の Task では `defaultBudgetUsd` より先に使う。null = 付けない */
  fableBudgetUsd: z.number().positive().max(10_000).nullable(),
};
const judgeAndChoiceFields = {
  /** How long one judge turn may take (`JUDGE_TIMEOUT_MS`). */
  judgeTimeoutMs: z.number().int().min(1000).max(600_000),
  /**
   * How long the automatic Workspace choice of a task creation may take before the creation is refused (409). Kept
   * apart from the suggestion's `timeoutMs`: that one is a soft deadline (go with the rule table), this one is a hang
   * guard and must not be shortened by tuning the suggestion.
   */
  workspaceChoiceTimeoutMs: z.number().int().min(1000).max(600_000),
};
const newDefaultsFields = {
  /** The cron a new schedule starts with. Checked with core's `parseCron` on PATCH. */
  scheduleCron: z.string().trim().min(1).max(100),
};

/** How a new version is found and brought in under sb-rescue (the settings screen's 動いている版). */
const releaseFields = {
  /** How often the daemon reads the newest release tag. */
  checkMinutes: z.number().int().min(1).max(1440),
  /**
   * How far a new version found is taken by itself: `promote` = its diff is checked (a public copy) and it is promoted,
   * `review` = only the check starts and the person promotes it, `off` = neither (the screen shows the new version).
   * A promotion asked for by a Task or by the person is outside this.
   */
  auto: z.enum(["promote", "review", "off"]),
  /**
   * The longest a promotion waiting for the Tasks a restart would cut (running, stopped on an approval or a question,
   * with background jobs) keeps new turns from starting. Past it new turns start again and the person is told; no Task
   * is cut for it, and the promotion keeps waiting.
   */
  drainMinutes: z.number().int().min(5).max(1440),
  /**
   * What the tag CI must have said before a tag of a development origin is promoted by itself: `no-fail` (the default:
   * a promotion does not wait for the tag CI) = any tag without a recorded fail, `pass` = only a tag with a pass.
   * A tag that failed is never promoted by itself. A tag held by either is told in 判断待ち.
   */
  tagCi: z.enum(["pass", "no-fail"]),
};
export const ReleaseSettings = z
  .object({
    checkMinutes: releaseFields.checkMinutes.default(10),
    auto: releaseFields.auto.default("promote"),
    drainMinutes: releaseFields.drainMinutes.default(60),
    tagCi: releaseFields.tagCi.default("no-fail"),
  })
  .prefault({});
export type ReleaseSettings = z.infer<typeof ReleaseSettings>;

/** How the host's Claude Code and Codex CLIs are brought up to date (docs/design/cli-update.md): how often the distributor is read, how long a version is let age, what to do with one that has no checksum or signature, and how far it is tried. */
const cliUpdateFields = {
  /** How often the daemon reads the distributors' newest versions. */
  checkMinutes: z.number().int().min(1).max(1440),
  /** How many hours a version must have been out before it is taken (0 = at once). */
  waitHours: z.number().int().min(0).max(720),
  /** What to do with a version whose checksum or signature the distributor does not publish: `refuse` = keep it out, `allow` = take it after the other checks. A checksum or signature that does not match is always refused. */
  missingSignature: z.enum(["refuse", "allow"]),
  /** What a new version must pass before the link moves: `turn` = `--version` and one read-only turn, `version` = `--version` only. */
  smoke: z.enum(["turn", "version"]),
};
export const CliUpdateSettings = z
  .object({
    checkMinutes: cliUpdateFields.checkMinutes.default(60),
    waitHours: cliUpdateFields.waitHours.default(0),
    missingSignature: cliUpdateFields.missingSignature.default("refuse"),
    smoke: cliUpdateFields.smoke.default("turn"),
  })
  .prefault({});
export type CliUpdateSettings = z.infer<typeof CliUpdateSettings>;

export const QuotaAndResumeSettings = z
  .object({
    retryDelayMs: quotaAndResumeFields.retryDelayMs.default(15 * 60_000),
    retryMaxDelayMs: quotaAndResumeFields.retryMaxDelayMs.default(4 * 3600_000),
    maxLimitStops: quotaAndResumeFields.maxLimitStops.default(8),
    resumePrompt: quotaAndResumeFields.resumePrompt.default("使用上限がリセットされました。中断した箇所から作業を続けてください。"),
    maxStopResumes: quotaAndResumeFields.maxStopResumes.default(2),
    silentAfterMs: quotaAndResumeFields.silentAfterMs.default(10 * 60_000),
    waitLimitMs: quotaAndResumeFields.waitLimitMs.default(6 * 3600_000),
    queueStallMs: quotaAndResumeFields.queueStallMs.default(3_600_000),
    dependsLimitMs: quotaAndResumeFields.dependsLimitMs.default(3 * 86_400_000),
    thinSample: quotaAndResumeFields.thinSample.default(5),
    flowLimit: quotaAndResumeFields.flowLimit.default(1),
    flowShareLimit: quotaAndResumeFields.flowShareLimit.default(0.25),
    defaultBudgetUsd: quotaAndResumeFields.defaultBudgetUsd.default(null),
    fableBudgetUsd: quotaAndResumeFields.fableBudgetUsd.default(null),
  })
  .prefault({});
export type QuotaAndResumeSettings = z.infer<typeof QuotaAndResumeSettings>;

export const KernelSettings = z
  .object({
    explorationShare: kernelFields.explorationShare.default(0.1),
  })
  .prefault({});
export type KernelSettings = z.infer<typeof KernelSettings>;

export const JudgeAndChoiceSettings = z
  .object({
    judgeTimeoutMs: judgeAndChoiceFields.judgeTimeoutMs.default(60_000),
    workspaceChoiceTimeoutMs: judgeAndChoiceFields.workspaceChoiceTimeoutMs.default(60_000),
  })
  .prefault({});
export type JudgeAndChoiceSettings = z.infer<typeof JudgeAndChoiceSettings>;

export const NewDefaultsSettings = z
  .object({
    scheduleCron: newDefaultsFields.scheduleCron.default("0 3 * * *"),
  })
  .prefault({});
export type NewDefaultsSettings = z.infer<typeof NewDefaultsSettings>;

/**
 * Who reviews a PR: the runner other than the one that implemented it, or a new session of the same runner. It reaches a
 * Task as text (the skills placed at its start are rendered for it; the stage prompts name the reviewer by it) and decides
 * the runner of a review job when the job is asked for.
 */
export const ReviewRunnerChoice = z.enum(["other", "same"]);
export type ReviewRunnerChoice = z.infer<typeof ReviewRunnerChoice>;

/** One job's runner / model / effort. No `runner` = it follows its parent row; an empty `model` / `effort` = the runner's default. */
export const RunnerChoice = z.object({ runner: RunnerId.optional(), model: z.string().default(""), effort: z.string().default("") });
export type RunnerChoice = z.infer<typeof RunnerChoice>;

/**
 * Which job a RunnerChoice belongs to: the screen's job rows (`review:<runner>` is a review job's), a runner's default
 * (`default:<runner>`), its subagents (`subagent:<runner>`) and the model each Task of an 実装 is handed to (`completeTask`).
 */
export type ChoiceId = "manual" | "autoStart" | `kind:${AutoStartKind}` | `review:${string}` | "judge" | "judgeFallback" | "routing" | "titles" | "overview" | "conductor" | `default:${string}` | `subagent:${string}` | "completeTask";

const SINGLE_CHOICE_IDS = new Set<string>(["manual", "autoStart", "judge", "judgeFallback", "routing", "titles", "overview", "conductor", "completeTask"]);
/** Reads a string as a ChoiceId: a name of a job, or a prefix with a runner after the colon. */
export const ChoiceIdSchema = z.custom<ChoiceId>((v) => {
  if (typeof v !== "string") return false;
  if (SINGLE_CHOICE_IDS.has(v)) return true;
  const colon = v.indexOf(":");
  if (colon < 0) return false;
  const head = v.slice(0, colon);
  const rest = v.slice(colon + 1);
  return head === "kind" ? AutoStartKind.safeParse(rest).success : (head === "review" || head === "default" || head === "subagent") && rest !== "";
});

/** A change of one job's choice: the fields sent. */
export const RunnerChoicePatch = z.object({ runner: RunnerId, model: z.string(), effort: z.string() }).partial();

/** The runner a `review:` / `default:` / `subagent:` id names. */
export const runnerOfChoice = (id: ChoiceId): RunnerId => id.slice(id.indexOf(":") + 1) as RunnerId;

/**
 * The fixed operations an error's remedy can be (`Settings.remedies`). Removing a value from this list is a
 * breaking change for stored settings: a saved value that no longer parses fails `Settings.safeParse` and the whole
 * settings object falls back to its defaults, so a PR that removes one must also add a migration that clears the stored value.
 */
export const RemedyOp = z.enum(["daemon-restart", "rescue-restart", "rescue-rollback", "rescue-tmp-clean"]);
export type RemedyOp = z.infer<typeof RemedyOp>;
/** An error's key (the screen's `errorKey`); the server only checks its length, not its shape. */
export const RemedyKey = z.string().min(1).max(500);

/** Daemon settings the UI can change. Stored in sqlite; `~/.switchboard` files stay for the other knobs. */
export const Settings = z.object({
  /** runner → permission mode used when a task is created without one. Absent = the adapter's own default. */
  defaultPermissionMode: z.record(z.string(), z.string()).default({}),
  /**
   * Every job's runner / model / effort, in one table by `ChoiceId` (see `RunnerChoice`). A job without a row holds what it ships
   * with (`SHIPPED_CHOICES`), so saving some rows never takes the others' defaults away.
   */
  choices: z.partialRecord(ChoiceIdSchema, RunnerChoice).default({}),
  /** runner → resume a task stopped on the usage limit once it lifts. Absent = off. */
  autoResume: z.record(z.string(), z.boolean()).default({}),
  /** error key → the fixed operation it offers. The key is made by the screen's `errorKey`; absent = no remedy. */
  remedies: z.record(RemedyKey, RemedyOp).default({}),
  /** Shadow run: runner every new task is mirrored to unless the creation says otherwise; null = off. */
  shadowRunner: RunnerId.nullable().default(null),
  /**
   * Whether this instance develops Switchboard itself. false: the backlog does not read the meta workspace (no gh call,
   * no row). The key's absence = true, so a database and a test that never set it behave as before; a new HOME starts with false
   * (`seedNewHome`, written by main.ts).
   */
  developSelf: z.boolean().default(true),
  /** 待ちの記録が無く、続ける当てのないまま止まった Task を見回りで 1 回起こす（`wakeStalledTasks`）. false: such a Task stays stopped. */
  stalledResume: z.boolean().default(true),
  /** Start an investigation Task by itself on a new error (`autoInvestigate`). Off by default. */
  autoInvestigate: AutoInvestigate,
  /** Whether the implementation of a Ready PBI with one Task starts alternately under the drive process (p4-drive) and the pipeline (p0-pipeline), one each in turn. false: every start is the pipeline. Chosen in `startStage` only. */
  alternateDrive: z.boolean().default(false),
  /** LLM runner suggestions. Off by default: switching it on spends the runner's quota on every task creation. */
  routing: RoutingSettings.prefault({}),
  /** Judge each finished turn as done / needs action. On by default: it spends the runner's quota once per turn. */
  judge: JudgeSettings.prefault({}),
  /** The summary on a Task's situation tab. */
  overview: OverviewSettings.prefault({}),
  /** When the conductor's conversation goes on in a new session, and what its turns are given. */
  conductor: ConductorSettings,
  /** Runner and model of the Tasks that start by themselves. */
  autoStart: AutoStartSettings.prefault({}),
  /** Main reviewer of a PR (`ReviewRunnerChoice` says where it takes effect). */
  reviewRunner: ReviewRunnerChoice.default("other"),
  /**
   * Who reads a recheck and a post-merge audit, relative to the main reviewer: `other` = the runner that is not the main
   * reviewer, `same` = a new session of the main reviewer's runner. Unset = the review setting's value (`recheckSetting`).
   */
  recheckRunner: ReviewRunnerChoice.optional(),
  /** How many local Tasks the daemon lets be running / waiting at once; the rest wait for a free slot. */
  maxRunners: MaxRunners.default(3),
  /** How many days a finished Task's conversation bodies stay in the database; the daily archive moves older ones out. Raising it does not bring back what was moved. */
  eventsArchiveDays: z.number().int().min(1).default(30),
  /** The rubric judge. */
  evals: EvalsSettings.prefault({}),
  /** Name a task after its first turn. */
  titles: TitlesSettings.prefault({}),
  /** Usage threshold and automatic resume. */
  quotaAndResume: QuotaAndResumeSettings.prefault({}),
  /** The kernel's exploration share. */
  kernel: KernelSettings.prefault({}),
  /** The judge's fallback and timeouts, the Workspace choice's timeout. */
  judgeAndChoice: JudgeAndChoiceSettings.prefault({}),
  /** What the creation forms start with. */
  newDefaults: NewDefaultsSettings.prefault({}),
  /** The interval of the check for a new version, how far it goes by itself, and the limit of the wait before a promotion. */
  release: ReleaseSettings.prefault({}),
  /** How the host's Claude Code and Codex CLIs are updated: the interval, the wait, and the two checks. */
  cliUpdate: CliUpdateSettings.prefault({}),
  /**
   * runner → region of Amazon Bedrock. Absent = the runner runs on its own login (the Claude account). Only
   * what the user chose is saved: no key, no profile; the CLI reads AWS credentials its own way (docs/design/bedrock.md).
   */
  bedrock: z.record(z.string(), z.object({ region: z.string() })).default({}),
  /**
   * runner → the AWS login command for its Bedrock, one line (the command and its arguments, e.g. with a `--profile <name>`), as the person wrote
   * it. The daemon splits it on whitespace and runs it with no shell, so only a plain command with arguments works. Absent =
   * no login button on the screen. No default command is shipped.
   */
  bedrockLogin: z.record(z.string(), z.string()).default({}),
  /** model → price (USD / 1M tokens) over pricing.json's row of the same model; read on every use, no restart. */
  prices: z.record(z.string(), SettingsPrice).default({}),
  /**
   * runner → the model choices, in the order shown. Absent = the adapter's bundled list. Replaces the list of
   * the runner's own login only: on Amazon Bedrock the ids are spelled differently and the adapter's Bedrock list stays.
   */
  models: z.record(z.string(), z.array(ModelOption)).default({}),
  /**
   * runner → the CLI's model ids left out of the list on purpose: not offered as candidates by 「CLI の表を読む」.
   * Absent = the ids the bundled list leaves out (the daemon's SHIPPED_HIDDEN_MODELS).
   */
  hiddenModels: z.record(z.string(), z.array(z.string())).default({}),
  /**
   * What leaves the machine (each off by default). classifierLog: Claude's OpenTelemetry `tool_decision` logs, sent to the
   * daemon's own loopback to keep the classifier's verdicts. runnerTelemetry: the runner CLIs' own telemetry and update checks.
   */
  outbound: z.object({ classifierLog: z.boolean().default(false), runnerTelemetry: z.boolean().default(false) }).prefault({}),
});
export type Settings = z.infer<typeof Settings>;

/** The recheck and post-merge audit setting in effect: the saved one, else the review setting's value. */
export const recheckSetting = (s: Pick<Settings, "recheckRunner" | "reviewRunner">): ReviewRunnerChoice => s.recheckRunner ?? s.reviewRunner;

/** What each job holds until a row is saved for it: a new instance's values. A job not named here has no runner of its own and takes the model default. */
export const SHIPPED_CHOICES: Partial<Record<ChoiceId, RunnerChoice>> = {
  manual: { runner: "claude", model: "", effort: "" },
  autoStart: { runner: "claude", model: "", effort: "" },
  judge: { runner: "codex", model: "gpt-6-luna", effort: "" },
  judgeFallback: { runner: "claude", model: "claude-haiku-4-5", effort: "" },
  routing: { runner: "claude", model: "", effort: "" },
  titles: { runner: "codex", model: "gpt-6-luna", effort: "" },
  overview: { runner: "claude", model: "claude-sonnet-5-5", effort: "" },
  conductor: { runner: "claude", model: "", effort: "" },
};

/** The choice of one job: its saved row, else what it ships with (a runner's `review:` / `default:` / `subagent:` row names its own runner). */
export function choiceFor(s: Pick<Settings, "choices">, id: ChoiceId): RunnerChoice {
  const saved = s.choices[id];
  if (saved) return saved;
  const shipped = SHIPPED_CHOICES[id];
  if (shipped) return shipped;
  const colon = id.indexOf(":");
  const head = colon < 0 ? id : id.slice(0, colon);
  return head === "review" || head === "default" || head === "subagent" ? { runner: id.slice(colon + 1) as RunnerId, model: "", effort: "" } : { model: "", effort: "" };
}

/** The PATCH that changes one job's choice (only the fields given are sent). null removes the job's row: it holds what it ships with again. */
export const choicePatch = (id: ChoiceId, p: Partial<RunnerChoice> | null): SettingsPatch => choicePatches({ [id]: p });

/** The PATCH that changes several jobs' choices at once, by id (as `choicePatch` does for one). */
export function choicePatches(rows: Partial<Record<ChoiceId, Partial<RunnerChoice> | null>>): SettingsPatch {
  const only = (p: Partial<RunnerChoice>) => Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined));
  return { choices: Object.fromEntries(Object.entries(rows).map(([id, p]) => [id, p === null ? null : only(p!)])) };
}

/**
 * GET /api/settings/model-candidates: per runner, the models of the installed CLI's table that are neither
 * listed nor hidden, or why the table could not be read.
 */
export const ModelCandidates = z.array(
  z.union([z.object({ runner: RunnerId, candidates: z.array(ModelOption) }), z.object({ runner: RunnerId, error: z.string() })]),
);
export type ModelCandidates = z.infer<typeof ModelCandidates>;

const autoStartChoicePatch = z.object({ permissionMode: z.string().nullable(), budgetUsd: z.number().positive().nullable(), shadow: z.union([z.literal("off"), RunnerId]).nullable() }).partial().nullable();

/** PATCH body: null removes the override (back to the adapter default / off). */
/**
 * PATCH /api/settings. Every key may be null: the whole key goes back to its default (`Settings.parse({})`), which is how
 * every card's 既定に戻す works. Inside a key, a value is put back by sending its default (GET's `defaults`).
 */
export const SettingsPatch = z.object({
  defaultPermissionMode: z.record(z.string(), z.string().nullable()).nullable().optional(),
  /** id → the fields of that job's choice to change; null removes the row (the job holds what it ships with). */
  choices: z.partialRecord(ChoiceIdSchema, RunnerChoicePatch.nullable()).nullable().optional(),
  autoResume: z.record(z.string(), z.boolean().nullable()).nullable().optional(),
  /** error key → operation; null removes that key's remedy. */
  remedies: z.record(RemedyKey, RemedyOp.nullable()).nullable().optional(),
  /** null = back to the runner's own login. */
  bedrock: z.record(z.string(), z.object({ region: z.string().regex(/^[a-z]{2}(-[a-z]+)+-\d$/) }).nullable()).nullable().optional(),
  /** runner → the one-line AWS login command (see `Settings.bedrockLogin`); null or blank = removed. */
  bedrockLogin: z.record(z.string(), z.string().max(500).regex(/^[^\r\n]*$/).nullable()).nullable().optional(),
  /** The whole list per runner; null = back to the adapter's bundled list. */
  models: z.record(z.string(), z.array(ModelOption).nullable()).nullable().optional(),
  /**
   * The whole 載せない list per runner, replacing the saved one — not added to SHIPPED_HIDDEN_MODELS: to hide
   * one more id, send the current list (the saved one, else GET /api/settings' `defaults.hiddenModels`) with it. [] hides
   * nothing; null = back to the bundled list's (SHIPPED_HIDDEN_MODELS).
   */
  hiddenModels: z.record(z.string(), z.array(z.string()).nullable()).nullable().optional(),
  shadowRunner: RunnerId.nullable().optional(),
  /** Partial: `{ conductor: { rotateTokens: 80000 } }` leaves the other values alone. */
  conductor: z.object(conductorFields).partial().nullable().optional(),
  developSelf: z.boolean().nullable().optional(),
  stalledResume: z.boolean().nullable().optional(),
  /** Only `enabled` can be sent: `since` and `seenAt` are set by the daemon. Turning it on sets `since` to now. */
  autoInvestigate: z.object({ enabled: z.boolean() }).strict().nullable().optional(),
  alternateDrive: z.boolean().nullable().optional(),
  /** Partial: `{ outbound: { classifierLog: true } }` leaves the other value alone. */
  outbound: z.object({ classifierLog: z.boolean(), runnerTelemetry: z.boolean() }).partial().nullable().optional(),
  /** Partial: `{ routing: { llm: { enabled: true } } }` leaves the other value alone. */
  routing: z.object({ llm: z.object({ enabled: z.boolean(), timeoutMs: z.number().int().min(1000).max(60_000) }).partial().optional() }).partial().nullable().optional(),
  /** Partial: `{ judge: { enabled: false } }` leaves the other values alone. */
  judge: z.object({ enabled: z.boolean(), recapChars: z.number().int().positive(), laterChars: z.number().int().positive(), laterEachChars: z.number().int().positive(), pbiChars: z.number().int().positive(), requestChars: z.number().int().positive(), skillChars: z.number().int().positive() }).partial().nullable().optional(),
  /**
   * Partial: `{ autoStart: { usageLimit: 0.8 } }` leaves the rest alone. `byKind`: a partial permission mode / budget / 並走
   * per kind over that kind's saved one; `null` = removed.
   */
  autoStart: z
    .object({
      byKind: z
        .object({
          fix: autoStartChoicePatch,
          request: autoStartChoicePatch,
          "to-pbi": autoStartChoicePatch,
          "to-tasks": autoStartChoicePatch,
          complete: autoStartChoicePatch,
          check: autoStartChoicePatch,
          close: autoStartChoicePatch,
          direct: autoStartChoicePatch,
          "new-repo": autoStartChoicePatch,
          "upstream-sync": autoStartChoicePatch,
          "adopt-repo": autoStartChoicePatch,
          baseline: autoStartChoicePatch,
          bundle: autoStartChoicePatch,
          investigate: autoStartChoicePatch,
          "work-machine-add": autoStartChoicePatch,
          "work-machine-remove": autoStartChoicePatch,
        })
        .partial(),
      /** Replaces the whole order. */
      fallback: z.array(RunnerId),
      usageLimit: z.number().min(0.5).max(1),
    })
    .partial()
    .nullable().optional(),
  reviewRunner: ReviewRunnerChoice.nullable().optional(),
  /** null = unset again (the review setting's value). */
  recheckRunner: ReviewRunnerChoice.nullable().optional(),
  maxRunners: MaxRunners.nullable().optional(),
  /** null = back to the default (30). */
  eventsArchiveDays: z.number().int().min(1).nullable().optional(),
  /** `{ evals: { judge: { enabled: false } } }` switches the rubric judge off. */
  evals: z.object({ judge: z.object({ enabled: z.boolean() }).partial().optional() }).partial().nullable().optional(),
  titles: z.object({ auto: z.boolean() }).partial().nullable().optional(),
  overview: z.object({ everyToolCalls: z.number().int().min(0).max(1000), inputChars: z.number().int().positive(), timeoutMs: z.number().int().min(1000).max(600_000) }).partial().nullable().optional(),
  /** Partial: `{ quotaAndResume: { maxLimitStops: 3 } }` leaves the rest alone; null puts the whole group back to the defaults. */
  quotaAndResume: z.object(quotaAndResumeFields).partial().nullable().optional(),
  kernel: z.object(kernelFields).partial().nullable().optional(),
  judgeAndChoice: z.object(judgeAndChoiceFields).partial().nullable().optional(),
  newDefaults: z.object(newDefaultsFields).partial().nullable().optional(),
  release: z.object(releaseFields).partial().nullable().optional(),
  cliUpdate: z.object(cliUpdateFields).partial().nullable().optional(),
  /** model → price row; null removes the row (back to pricing.json's row, if any). */
  prices: z.record(z.string(), SettingsPrice.nullable()).nullable().optional(),
});
export type SettingsPatch = z.infer<typeof SettingsPatch>;
