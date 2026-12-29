import { z } from "zod";

/** What a Task can ask the daemon to run for it: the kinds are fixed and the daemon builds their argv — no command is taken. */
/** `recheck` is no longer asked for (the command recheck job is gone); it stays here so that the rows already recorded with it still read. */
export const JobKind = z.enum(["local-ci", "review", "recheck", "tag-ci", "gate", "outline", "test-changed"]);
export type JobKind = z.infer<typeof JobKind>;
/** `aborted`: the job's process went away without leaving its exit code (the host stopped, it was killed). */
export const JobStatus = z.enum(["running", "pass", "fail", "aborted"]);
export type JobStatus = z.infer<typeof JobStatus>;
/** The severity words of a finding line, the same four as the review's instructions (`ops-kit/src/review-note.ts`). */
export const FindingSeverity = z.enum(["blocker", "should-fix", "nit", "question"]);
export type FindingSeverity = z.infer<typeof FindingSeverity>;
/** What a local CI run records: `outcome` of the head merged into the base (the `[local-ci]` comment's first word), and the hash of the steps when they came from the workspace's settings. `tests`: on a pass, the test files its test step ran (paths from the repository's root); `null` = every test. Absent = no record (a fail, a run whose test step is not known to have run them, a pass with known failures taken off, or a record from before this was kept). */
export const JobCi = z.object({ outcome: z.enum(["pass", "fail"]), stepsHash: z.string().optional(), tests: z.array(z.string()).nullable().optional() });
export type JobCi = z.infer<typeof JobCi>;
/** What failed in a tag CI run: the failed step's name and the lines it kept. */
export const TagCiFailed = z.object({ step: z.string(), fails: z.array(z.string()) });
export type TagCiFailed = z.infer<typeof TagCiFailed>;
/** What a job's end records of its output. `review`: the findings of a review's output (one per line of its `### Findings` section) and the output's first line. `ci`: a local CI run's outcome; its head and base are the job's own. */
export const JobResult = z.object({
  ci: JobCi.optional(),
  /** What a merge verdict the app ran records (`scripts/merge-gate.ts` in the daemon's own checkout): the verdict at `head` (the PR's head it judged; a stack's verdict is the stack's), the ask and recheck kinds and the reasons that stopped it, whether `--allow-large` was given, whether the main review was skipped (a direct PR), and whether it merged. */
  gate: z.object({
    verdict: z.enum(["merge", "stop"]),
    head: z.string().nullable(),
    ask: z.array(z.string()),
    recheck: z.array(z.string()),
    /** Every recheck kind the change asked for, those already recorded for the head too (`recheck` holds only the kinds with no record yet). A record from before this was kept has none. */
    required: z.array(z.string()).optional(),
    /** A stack's verdict: each PR's own head and kinds, and whether its main review was skipped (absent in a record from before it was kept) (the lists above are the stack's union, its `reasons` carry `#<n>:`). Absent for a single PR. */
    stack: z.array(z.object({ pr: z.number(), head: z.string().nullable(), ask: z.array(z.string()), recheck: z.array(z.string()), required: z.array(z.string()), merged: z.boolean(), reviewSkipped: z.boolean().optional() })).optional(),
    reasons: z.array(z.string()),
    allowLarge: z.boolean(),
    reviewSkipped: z.boolean(),
    merged: z.boolean(),
  }).optional(),
  /** What a tag CI run records: whether the tag's commit (the job's `head`) passed. Only a run that judged it leaves this; a run that was cut, or did not judge the commit, leaves none. */
  tagCi: z.object({ ok: z.boolean() }).optional(),
  /** Every commit a tag CI run judged, the tags it walked back to as well (`tagCi` is the job's own `head` alone): what a later read of a tag's result goes by. A record from before this was kept has none. `failed` = a fail's step and its lines (at most 20, without host paths); absent for a pass, for lines with a value usable for auth, and in a record from before it was kept. */
  tagCiJudged: z.array(z.object({ sha: z.string(), ok: z.boolean(), failed: TagCiFailed.optional() })).optional(),
  /** A confirm's output (`as: "confirm"`, the `### Lines` section): one line per acceptance line the PBI was asked about. `confirmed` = the check was run (`where` says where its trace is), `met` / `unmet` = the line was checked by the confirm itself and holds / does not hold, `cannot` = it could not be checked here (`where` says what was tried and why). `unreadable`: lines the record could not keep (off the line shape, or an empty section). Absent = no `### Lines` section. */
  confirm: z.object({
    lines: z.array(z.object({ n: z.number().int().positive(), verdict: z.enum(["confirmed", "met", "unmet", "cannot"]), where: z.string() })),
    unreadable: z.number().optional(),
  }).optional(),
  review: z.object({
    /** `disputed`: the output's line ends with `Disputes: <path:line>` (a finding the implementer's answer and the reviewer split on; the supervisor rules on it). `notFixed`: it ends with `Not fixed: <path:line>` (the implementer says it fixed the earlier finding and the code still has it; no one rules on it while the implementer fixes it as any finding; the supervisor rules on it when the implementer closes it without a commit). Neither = an ordinary finding. */
    findings: z.array(z.object({ severity: FindingSeverity, path: z.string(), line: z.number(), disputed: z.boolean().optional(), notFixed: z.boolean().optional() })),
    /** How many blocker or should-fix lines the output has that the record could not keep as findings: off the line shape (any line of the Findings section naming a blocking weight), after the section with a bracketed weight, or past the cap; 1 also for a Findings section with neither a finding nor `- none`. Absent = 0. Meant for the merge verdict to stop on a round with any (`openFindingsOf`). */
    unreadable: z.number().optional(),
    firstLine: z.string(),
    /** An arbiter's output (`as: "arbiter"`): the reviewer-side rulings (`reviewer`, or `in` with a rule that is not `none`), the places of the findings it closed (`closed`: `path:line`; the implementer's side, out of scope; absent = none closed), the viewpoints no round looked at, and the lines that could not be read. The merge verdict reads the arbiter's ruling here and nowhere else. */
    rulings: z.object({ reviewerSide: z.array(z.string()), closed: z.array(z.string()).optional(), missing: z.array(z.string()), unreadable: z.array(z.string()) }).optional(),
  }).optional(),
});
export type JobResult = z.infer<typeof JobResult>;
/** Why a review is not the plain main review (`JobRequest`'s `as`): another runner for `fallback` / `audit`; `recheck` is read by the runner the recheck setting names; `attack` is a second review, by the runner `attackReviewer` names or by the other one when that one is at its usage limit; `arbiter` is the single ruling on findings the implementer disputed, read by the runner the recheck setting names, like a recheck; `exhaust` is the round after a finding's second `Not fixed:`, which lists the rest of the cases that break at the places of that one point (asked once per point): the main reviewer reads it, and its findings stand as the main review's without replacing an earlier round; `confirm` checks the acceptance lines of a PBI before it closes (its `pr` is the PBI's number), read by the main reviewer unless the runner is named, its output kept as `result.confirm`. */
export const ReviewAs = z.enum(["fallback", "recheck", "audit", "attack", "arbiter", "exhaust", "confirm"]);
export type ReviewAs = z.infer<typeof ReviewAs>;

/** A job the daemon runs as its own child, not the Task's. Times are epoch ms. `summary`: status, exit code, the log's last lines and its path. */
export const Job = z.object({
  id: z.number(),
  kind: JobKind,
  taskId: z.string(),
  /** The PR a job was asked for; 0 for a tag CI run (it is for a tag's commit, in `head`), for an outline (it is for a version, not a PR), and for a test-changed run (it is for the checkout's working tree, not a PR). */
  pr: z.number(),
  runner: z.enum(["codex", "claude"]).nullable(),
  cwd: z.string(),
  status: JobStatus,
  exitCode: z.number().nullable(),
  startedAt: z.number(),
  endedAt: z.number().nullable(),
  summary: z.string().nullable(),
  /** The repository the PR is in: `owner/name` in lower case; a GitLab project is its path in lower case; the app's own change is `local:<workspaceId>` with the id in lower case; `""` when it was not read (and for a job from before this was recorded). */
  repo: z.string(),
  /** The checkout's head a review was asked to read, or a recheck runs on (`git rev-parse HEAD` when it was requested); null for local CI and for a job from before this was recorded. */
  head: z.string().nullable(),
  /** The base the job's result was measured against, when its end records one; null otherwise. */
  base: z.string().nullable(),
  /** Why a review is not the plain main review (`JobRequest`'s `as`); null for the main review and for local CI. */
  as: ReviewAs.nullable(),
  /** The kinds of a recheck: a review's `as: "recheck"` kinds (empty when the request named none: that record satisfies no recheck), or the one kind of a `recheck` job; empty otherwise. */
  kinds: z.array(z.string()),
  /** What the job's end recorded about its output; null until it ends, and when its output could not be read. */
  result: JobResult.nullable(),
  /** The model a review ran with: the one the app passed to the runner, or, for a Claude review on the CLI's own, the one its events named at the end. Null: the CLI's own and not known (a Codex review), not a review, or a job from before this was recorded. */
  model: z.string().nullable(),
  /** The thinking effort the app passed to a review's runner; null: the CLI's own, not a review, or a job from before this was recorded. */
  effort: z.string().nullable(),
});
export type Job = z.infer<typeof Job>;

/** The `taskId` of a job the app starts itself (a tag CI run for a tag it is about to promote): no Task asked for it. */
export const APP_JOB_TASK = "app";

/** `POST /api/jobs`. `cwd`: a checkout of the Task's repository (its folder, a worktree, a clone). Review reads `promptFile` and writes `outFile`. */
export const JobRequest = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("local-ci"), taskId: z.string().min(1), pr: z.number().int().positive(), cwd: z.string().min(1),
    /** The recordings folder: it becomes `SWITCHBOARD_FIXTURES` in the job's environment, so a missing recording fails the run. */
    fixtures: z.string().min(1).optional(),
    /** `--local`: every step runs on this machine, not in the build off the host. */
    local: z.boolean().optional(),
    /** `pr` is the number of a change the app holds (the local change of a workspace), not a GitHub PR. */
    change: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("review"), taskId: z.string().min(1), pr: z.number().int().positive(), cwd: z.string().min(1), promptFile: z.string().min(1), outFile: z.string().min(1),
    /** Omitted: the app picks the main reviewer from the review setting and the Task's runner (for `as: "recheck"` and `as: "arbiter"`, the recheck reader from the recheck setting). Named: it must be that reviewer, unless `as` says why not (a recheck's must be the recheck reader). */
    runner: z.enum(["codex", "claude"]).optional(),
    /**
     * Why this is not the plain main review: it stands in for one at its usage limit (`fallback`), it is the second
     * reader of a recheck (`recheck`), it reads a merged PR again (`audit`), or it is the attacking-side review, by the runner `attackReviewer` names or the other one at that one's usage limit (`attack`), or it is the round that lists the rest of the cases at the places of one point (`exhaust`, the main reviewer's), or it checks a PBI's acceptance lines (`confirm`, with the PBI's number as `pr`). Without it, only the main reviewer runs.
     */
    as: ReviewAs.optional(),
    /** The kinds a recheck reads (`as: "recheck"`, each one a recheck kind). Without them the review is recorded with none, and satisfies no kind's recheck. */
    kinds: z.array(z.string().min(1)).optional(),
    /** `pr` is the number of a change the app holds, not a GitHub PR. */
    change: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("gate"), taskId: z.string().min(1), cwd: z.string().min(1),
    /** The PR to judge, or the number of a change the app holds when `change` is set. The daemon builds the command from these fields: no command and no environment is taken. */
    pr: z.number().int().positive(),
    /** Another repository's PR (`--repo owner/name`; the rules stay Switchboard's). */
    repo: z.string().regex(/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/).optional(),
    change: z.boolean().optional(),
    /** `--allow-large`: counts only for the Task's own consent record (the app reads it for `taskId`). */
    allowLarge: z.boolean().optional(),
    /** Merge at a merge verdict: one PR, the stack the PR tops, or the sync PR of the local main (a Merge commit; only a branch `sb/sync-main-<7>`). */
    merge: z.enum(["merge", "merge-stack", "merge-sync"]).optional(),
    /** `--scope`: the Task-scope material of the PR; no judgement. */
    scope: z.boolean().optional(),
    /** `--viewpoints`: the viewpoints of the recheck kinds the PR asks for, as review material; no judgement. */
    viewpoints: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("outline"), taskId: z.string().min(1), cwd: z.string().min(1),
    /** The version to build: a tag or a commit id. Omitted: the newest local `v*` tag. The pattern keeps a leading `-` (a flag to the command) out. */
    ref: z.string().regex(/^\w[\w./-]*$/).optional(),
    /** `--attach`: uploads the page to the release of `ref` (a tag). */
    attach: z.boolean().optional(),
    /** `--dups`: after the page is written, judges the groups of outputs and settings that may be duplicates. */
    dups: z.boolean().optional(),
    /** `--resume <job id>`: the failed (`fail` or `aborted`) outline job of the same workspace whose run continues. The daemon names its state folder; the kit takes the run's ref unless the request gives one, and checks the run's sha. */
    resume: z.number().int().positive().optional(),
  }).strict(),
  z.object({
    kind: z.literal("tag-ci"), taskId: z.string().min(1), cwd: z.string().min(1),
    /** The run is `scripts/tag-ci.ts` for one commit: `sha` when given (it must be a `v*` tag's commit in the clone the script lists tags in), else the newest tag's commit. It is the job's `head`. */
    sha: z.string().regex(/^[0-9a-f]{40}$/).optional(),
  }),
  // the command is the checkout's settings' `changedTests`, read by the daemon: a request carries no command (`.strict()` refuses one)
  z.object({
    kind: z.literal("test-changed"), taskId: z.string().min(1), cwd: z.string().min(1),
  }).strict(),
]);
export type JobRequest = z.infer<typeof JobRequest>;
