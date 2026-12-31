import { z } from "zod";
import { RunnerId } from "../events.ts";
import type { TaskLane } from "../person-wait.ts";
import { Artifact } from "./artifact.ts";
import { MaxRunners } from "./settings.ts";
import { BacklogAction, GrantHead, TaskOutcome, TaskStatus } from "./shared.ts";
import { StopSummary } from "./stop.ts";
import { WorkspaceMode } from "./workspace.ts";

/**
 * What each workspace got of the week's spend against its share (`GET /api/backlog/allocation`). `actual` is the part of
 * the spend (metered + billed, all runners) that went to the workspace, 0〜1; `shortfall` = share − actual (null with no share).
 * `flow` is the same for flow-improvement work against its limit; `windowStart` (ms) is where the week's window begins.
 */
export const BacklogAllocation = z.object({
  windowStart: z.number(),
  workspaces: z.array(z.object({ workspaceId: z.string(), share: z.number().nullable(), mode: WorkspaceMode, actual: z.number(), shortfall: z.number().nullable() })),
  flow: z.object({ limit: z.number(), actual: z.number() }),
  /**
   * The limit on flow-improvement PBIs in progress at once (`quotaAndResume.flowLimit`) and, per workspace that has any,
   * the PBIs counted against it now (`counted`) and the Ready ones it holds back (`held`), as the firing counts them.
   */
  flowLimit: z.object({ limit: z.number(), workspaces: z.array(z.object({ workspaceId: z.string(), counted: z.array(z.number()), held: z.array(z.number()) })) }),
});
export type BacklogAllocation = z.infer<typeof BacklogAllocation>;

/**
 * A `## 判断待ち` the work went on from with its recommendation, as the stored backlog has it: asked on `issue` (a PBI, or
 * one of its Tasks — then `pbi` is the parent), with the `## 回答` that confirmed or overturned it. `pbi.open` false =
 * the PBI closed (`closedAt`) with the recommendation standing.
 */
export const ProceedingQuestion = z.object({
  workspaceId: z.string(),
  workspaceName: z.string(),
  issue: z.object({ number: z.number(), url: z.string() }),
  pbi: z.object({ number: z.number(), title: z.string(), url: z.string(), open: z.boolean() }),
  body: z.string(),
  at: z.string(),
  answer: z.object({ at: z.string(), body: z.string() }).nullable(),
  /** Its writer took it back before an answer came (`## 判断待ちの取り下げ` on the app's record). */
  withdrawn: z.object({ at: z.string(), reason: z.string() }).nullable(),
  closedAt: z.string().nullable(),
  /** The app wrote the question (a `## 判断待ち` on its record), not a comment somebody put on the service. */
  recorded: z.boolean(),
});
export type ProceedingQuestion = z.infer<typeof ProceedingQuestion>;

/** The kinds of an acceptance criterion's `（マージの後: <kind> …）` mark: what only a look after the merge can check. */
export const POST_MERGE_KINDS = ["画面", "E2E", "実ランナー", "観測"] as const;

/**
 * Where an open request or PBI of the meta workspace's GitHub backlog stands. Read from GitHub on request, never
 * stored: `request` = a request with no derived PBI yet, `derived` = a request with a PBI in its `## 派生 PBI`, `needs-tasks` = a PBI not yet Ready (Project Status Backlog or
 * unset), `ready`, `in-progress` = In progress / In review, `needs-decision` = labelled `needs-decision` (wins over the rest).
 */
export const BacklogStage = z.enum(["request", "needs-tasks", "ready", "in-progress", "needs-decision", "derived"]);
export type BacklogStage = z.infer<typeof BacklogStage>;

/**
 * How one prerequisite or wait of a PBI stands, judged from the stored records each time they are read: `met` =
 * done (an Issue closed as completed, a PR merged, and for `need: "release"` its merge commit in the running release);
 * `pending` = not yet (open, Draft too, or merged but not released); `withdrawn` = closed without being done (NOT_PLANNED
 * / DUPLICATE, a PR closed unmerged); `missing` = not stored (404, or never read); `cycle` = it waits back on the PBI;
 * `unknown` = cannot be judged here (a release that cannot be checked). Only `met` lets the PBI go on.
 */
export const BacklogPrereqState = z.enum(["met", "pending", "withdrawn", "missing", "cycle", "unknown"]);
export type BacklogPrereqState = z.infer<typeof BacklogPrereqState>;

/**
 * How a stored Issue (or a workspace's whole backlog) stands against GitHub: `synced` = nothing waits to be sent
 * and the last read was complete; `pending` = an edit is stored here and not (known to be) sent; `conflict` = an edit is
 * held until chosen on; `error` = it cannot be told or sent (an import failed, GitHub no longer shows it, an edit was refused).
 */
export const BacklogSyncState = z.enum(["synced", "pending", "conflict", "error"]);
export type BacklogSyncState = z.infer<typeof BacklogSyncState>;

/**
 * Why a state is not `synced` and not just "waiting to send": `failed` = an edit GitHub refused, `unknown` = a post whose
 * answer was lost (looked for before it is sent again), `unavailable` / `forbidden` = GitHub answered 404 / 403 for it,
 * `unfetched` = never read in full, `import` = the last import of the workspace failed or is held back until `retryAt`.
 */
export const BacklogSyncReason = z.enum(["failed", "unknown", "unavailable", "forbidden", "unfetched", "import"]);
export type BacklogSyncReason = z.infer<typeof BacklogSyncReason>;

/** A held conflict as the list shows it: the three values of `BacklogHeldEdit.conflict`, with the field and the revision a choice names. */
export const BacklogSyncConflict = z.object({ field: z.string().nullable(), base: z.unknown().optional(), local: z.unknown().optional(), remote: z.unknown().optional(), remoteRead: z.boolean(), revision: z.string() });
export type BacklogSyncConflict = z.infer<typeof BacklogSyncConflict>;

/**
 * The sync of one Issue or one workspace. `lastSuccessfulSync` = when it was last read in full (ms; null = never —
 * a failed read never moves it); `retryAt` = GitHub is not asked before this (ms); `pendingCount` = edits stored here, not
 * done; `guarantee` = what a send promises: "A" = checked against GitHub just before and after each write.
 */
export const BacklogSyncInfo = z.object({
  state: BacklogSyncState,
  reason: BacklogSyncReason.nullable(),
  lastSuccessfulSync: z.number().nullable(),
  retryAt: z.number().nullable(),
  pendingCount: z.number(),
  conflicts: z.array(BacklogSyncConflict),
  guarantee: z.literal("A"),
  /** On a work machine: the records are a copy of the instance's, taken at `takenAt` (`lastSuccessfulSync` is then the instance's own last import). Absent = read from the service here. */
  replica: z.object({ takenAt: z.number() }).optional(),
});
export type BacklogSyncInfo = z.infer<typeof BacklogSyncInfo>;

/**
 * A prerequisite a PBI or one of its open Tasks names on its `**前提**:` line. `kind` null = not stored; `need` =
 * what makes it met (`done` an Issue, `merged` a PR, `release` with `（リリース）`). A number is listed once: `via` =
 * the open Tasks that name it, ascending; `[]` = only the PBI's own body names it.
 */
export const BacklogPrereq = z.object({ number: z.number(), kind: z.enum(["issue", "pr"]).nullable(), need: z.enum(["done", "merged", "release"]), state: BacklogPrereqState, via: z.array(z.number()), /** `met` because the PBI is left with only the user's checks. */ confirming: z.boolean() });
export type BacklogPrereq = z.infer<typeof BacklogPrereq>;

/** A thing that happened once to an Issue: `key` is `<kind>` or `<kind>:<what>`, `at` when (ms). */
export const BacklogEvent = z.object({ key: z.string(), at: z.number() });
export type BacklogEvent = z.infer<typeof BacklogEvent>;

/**
 * The time an open PBI is expected to take to implement, read each time from the closed PBIs of the same workspace with the same
 * Story Points (never stored). `kind` "range" = p25 / p50 / p75 in ms: from the Task Issue count times the median per Task Issue
 * (`basis` "tasks", `perTaskP50`), or from the closed PBIs' run time (`basis` "points", no Task Issue). `kind` "none" = no estimate:
 * `reason` "no-points" or "few" (fewer closed PBIs than the minimum; `count` of them). `days` = the window those are read from.
 * `elapsed` = the implementation's run time so far (`runMs`: the turns it ran, not the wait) and when its running turn began
 * (`openSince`, ms); null = no implementation Task ran yet.
 */
const EstimateElapsed = z.object({ runMs: z.number(), openSince: z.number().nullable() }).nullable();
export const BacklogEstimate = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("range"), p25: z.number(), p50: z.number(), p75: z.number(), basis: z.enum(["tasks", "points"]), taskCount: z.number(), perTaskP50: z.number().nullable(), count: z.number(), days: z.number(), elapsed: EstimateElapsed }),
  z.object({ kind: z.literal("none"), reason: z.enum(["no-points", "few"]), count: z.number(), days: z.number(), elapsed: EstimateElapsed }),
]);
export type BacklogEstimate = z.infer<typeof BacklogEstimate>;

export const BacklogItem = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  type: z.enum(["request", "pbi"]),
  /**
   * Whether the app created it (the Issue has a create operation of this app's record: the screen's feedback, the screen's new Issue,
   * a Task's `ops-kit backlog create`); false for an Issue that came in from GitHub. Read from the app's record, not from the Issue.
   */
  createdInApp: z.boolean().default(false),
  /** The Task that asked for the create (the create operation's `task_id`, a proof of the Task's); null when none, or the person made it on the screen. */
  createdBy: z.string().nullable(),
  /**
   * `createdBy` while that Task is running / waiting (IN_FLIGHT); null otherwise. An automatic start leaves the item while it is set
   * (the Task's turn may still add to it); `withActive` sets it.
   */
  creatorTaskId: z.string().nullable(),
  stage: BacklogStage,
  /** Project fields; null when the Issue is not in the Project or the field is unset. */
  priority: z.string().nullable(),
  storyPoints: z.number().nullable(),
  createdAt: z.string(),
  /** The newest written time (ISO) of the Issue's own comments; null when it has none. The "nothing since the last Task" judgments read this, not `updatedAt`. */
  commentedAt: z.string().nullable(),
  /**
   * Sub-issues (Tasks) of a PBI; null for a request. `doneAt` = the newest closed time (`closedAt`) of the closed sub-issues (ISO), null
   * when none is closed.
   */
  tasks: z.object({ total: z.number(), done: z.number(), doneAt: z.string().nullable() }).nullable(),
  /**
   * The PBIs of a request that names one in its `## 派生 PBI` (`done` = closed); null for any other item. `answerLeft` = the
   * person's answer on the screen that no stage Task has worked after and no `## 結果` follows (`withStageTask` sets it).
   */
  pbis: z.object({ total: z.number(), done: z.number(), answerLeft: z.boolean() }).nullable(),
  /** The estimate of an open PBI (`BacklogEstimate`); null for a request. */
  estimate: BacklogEstimate.nullable(),
  /**
   * The open question of a needs-decision item; always null until then. `issue` = the Issue it is asked on: the item
   * itself, or an open Task of an in-progress PBI — the answer is written there. `mockups`: the screen mockups of the
   * Task the question's `**画面イメージ**:` names, as a question's `mockups` on the asks list; absent until the daemon adds them.
   */
  decision: z.object({ body: z.string(), at: z.string(), issue: z.number(), mockups: z.array(Artifact).optional() }).nullable(),
  /** The newest `## 回答` on an in-progress PBI or its Tasks, or on a Ready PBI itself; on a `derived` request the screen answer left to carry out (`answerToCarry`). null for the other stages or when there is none. */
  answeredAt: z.string().nullable(),
  /** The `## 保留` newer than the item's `## 判断待ち`, on the Issue asked on; null when none (or not needs-decision). */
  heldAt: z.string().nullable(),
  /**
   * The Issue numbers of the unanswered 推奨で進める questions that keep this item's implementation from starting on its own
   * (the PBI's own, its Tasks', and the request's when the PBI came from it); [] = none. Read from the stored comments, so a
   * question the app has no record of counts. A row's start button is not held by it.
   */
  unconfirmed: z.array(z.number()),
  /** The part of `unconfirmed` whose question the app has on record (it wrote the `## 判断待ち` itself); [] = none. */
  unconfirmedRecorded: z.array(z.number()),
  /** A running / waiting stage Task started for this Issue (its title starts with "#<number> "); null when none. */
  activeTaskId: z.string().nullable(),
  /** The Project's Status by name (In progress / In review / …); null when the Issue is not in the Project or it is unset. */
  projectStatus: z.string().nullable(),
  /** When the Issue was last updated on GitHub (ISO string). */
  updatedAt: z.string(),
  /**
   * The newest-created stage Task of this Issue in any state; a finished one's `updatedAt` is when it finished.
   * `action` = the stage named in its title; null when the title names none.
   * `outcome` / `reviewedAt` and `resumeAt` (a usage-limit stop's planned resume) are the Task's own, so backlog-next
   * can leave an item whose Task ended asking the person or could not run. `lane` = the Task's `taskLane` at this read,
   * the word the screens put beside it as an owner.
   */
  lastTask: z.object({ id: z.string(), status: TaskStatus, statusAt: z.number(), createdAt: z.number(), updatedAt: z.number(), action: BacklogAction.nullable(), outcome: TaskOutcome, reviewedAt: z.number().nullable(), resumeAt: z.number().nullable(), started: z.boolean(), lane: z.enum(["needs", "active", "waits", "ended"] satisfies TaskLane[]) }).nullable(),
  /**
   * Its last stage Task waits for the person's reply: `awaitingReply`, or that Task's newest stop series
   * is `next = "decide"`. The daemon adds it (withActive), not stored.
   */
  replyWaiting: z.boolean(),
  /** The newest `## 状況` comment of an in-progress item; always null for the other stages. */
  report: z.object({ body: z.string(), at: z.string() }).nullable(),
  /**
   * The acceptance criteria of an In progress / In review PBI still waiting on the user's own check: unchecked lines
   * of `## 到達点 / 受け入れ条件` outside fences with `（利用者確認: …）`. `n` = the line's number among all the section's
   * checkbox lines (checked ones too, from 1); `text` = the line after `- [ ] `. Empty for the other items. A line naming
   * decisions (`（利用者確認: 回答で確かめる #n — …）`) is not here once every named Issue is stored: their cards ask. Empty while a Task of the PBI is open: what is not built
   * cannot be checked (`asked` of `packages/core/src/pbi-progress.ts`).
   * `after` = the time (ISO 8601 with a zone) a line says `期日 … 以降`: not asked before it; still counted for `closable`.
   */
  confirmations: z.array(z.object({ n: z.number(), text: z.string(), after: z.string().nullable() })),
  /**
   * The unchecked user-check lines of a PBI's body, asked now or not (`confirmations` is empty while a Task is open): of
   * each, the decisions it names, [] = none. A line whose decisions are all made is not here. Absent = none.
   */
  userChecks: z.array(z.array(z.number())).optional(),
  /**
   * The confirmations the person answered "違う" to whose line of the body is still unchecked with the same condition, one per
   * `n` (the newest such answer, with no 確認しました after it): waiting to be fixed, or, `reworded` (how to check it was
   * rewritten since), only told when it is asked again. Absent = none. Read from the app's recorded answers, only for an
   * in-progress PBI (`rejectionsOf` of `packages/core/src/asks-rejected.ts`).
   */
  rejected: z.array(z.object({ n: z.number(), text: z.string(), reason: z.string(), at: z.string(), reworded: z.boolean().optional() })).optional(),
  /**
   * The acceptance criteria that can only be checked after the merge: unchecked lines with `（マージの後: <kind>）`
   * (`POST_MERGE_KINDS`), numbered as `confirmations` are; `after` = the time of an 観測 line's `期日 … 以降`, null = none.
   * Empty for a request. A PBI with any left is not `closable` (`packages/core/src/pbi-progress.ts`).
   */
  postMerge: z.array(z.object({ n: z.number(), text: z.string(), kind: z.enum(POST_MERGE_KINDS), after: z.string().nullable() })),
  /**
   * An in-progress PBI whose Tasks are all closed and with no confirmation left: its row offers 閉じる. Not while a
   * decision a confirmation line names is still labelled `needs-decision`. The answer of `packages/core/src/pbi-progress.ts`.
   */
  closable: z.boolean(),
  /**
   * Whether an automatic start of the stage this item would start next is held (packages/core/src/stage-start-gate.ts): the
   * previous automatic Task and the stage it was held for. null = may start, or the gate does not look at the item. A
   * request can start two ways (direct or to-pbi, by the process definitions): it is held only when both are, and its start
   * asks the gate again for the way it takes.
   */
  autoHeld: z.object({ previousTaskId: z.string(), action: BacklogAction }).nullable(),
  /**
   * When the newest 実装 or 閉じる stage Task of the item was created (ms), read only for an item with waits (`waitsAt`);
   * null = none, or no waits. One created after the waits means the work went on since: the waits no longer lift it.
   */
  lastWorkAt: z.number().nullable(),
  /**
   * The other answers of `packages/core/src/pbi-progress.ts` (docs/design/pbi-progress.md): `closableByApi` = the API
   * takes 閉じる (Tasks all closed, confirmations left or not); `closesOnAnswer` = the one confirmation line whose answer
   * closes the PBI, null = none does; `checking` = built, every Task closed and only `postMerge` lines unchecked.
   */
  progress: z.object({ closableByApi: z.boolean(), closesOnAnswer: z.number().nullable(), checking: z.boolean() }),
  /** Labelled `on-hold`: backlog-next leaves it in every slot and stage; only that firing looks at this, its row's buttons do not. */
  onHold: z.boolean(),
  /**
   * A Task holds the Issue with a claim no release ended (the parallel guard's `holder`) and is still at work or waits for the
   * person, so the automatic stages leave it: `taskId` = the Task that wrote the claim, null when that is not known (written
   * outside the app, or before operations kept their Task). null = no claim that counts.
   */
  claim: z.object({ taskId: z.string().nullable() }).nullable(),
  /** Carries the `flow-improvement` label. */
  flow: z.boolean(),
  /** The Project's Kind field (feature / bug / deps …) by name; null when unset or not in the Project. */
  kind: z.string().nullable(),
  /** Who said a request's words: the `- 誰の言葉:` line of its `## 出典` (fences left out); null = no such line, or none of the three values. */
  requestFrom: z.enum(["利用者", "エージェント", "定期の検査"]).nullable(),
  /** The Issue a PBI's `## 元要望` section names first; null = a request, or a PBI naming none. */
  origin: z.number().int().nullable(),
  /** The Issue's label names: what a process definition's `auto.excludeLabels` and `direct-returned` read. */
  labels: z.array(z.string()),
  /**
   * What a Ready / in-progress PBI stopped to wait for: the PRs / Issues of the same repository named by its newest
   * /pbi-complete release, with whether each is still open. Deferred PRs and explicitly recorded overlap waits on decision Tasks are excluded. Empty when there is no such record, a later one cleared it,
   * or the item is not a Ready / in-progress PBI. An 実装 started after the waits were written does not empty it; `autoHeld` says the one automatic start they allow has been made.
   * `open` null = its state could not be read (not stored; `kind` is then "issue"), neither open nor closed, and it
   * still holds the PBI. `reason` = why the release named it: "overlap" (`--overlap-waits`, the files overlap) or
   * "prerequisite" (`--waits`, a Task it builds on is not done; a `waits=` written before `--overlap-waits` existed may
   * have been an overlap too — held until closed either way). `pbi` = the PBI that moves the wait forward: an
   * Issue's own number when it is a PBI, else its parent; a PR's from the Issues it closes (`closes`), the first that
   * gives one. `title` null = that PBI is not stored; `pbi` null = none found (不明). Its stage Task is read from that
   * PBI's own item in the same answer (`activeTaskId` / `lastTask`), not copied here.
   * `state` = how it stands (BacklogPrereqState): an overlap is met once closed, a prerequisite once done (a PR
   * closed unmerged or an Issue closed as not planned is `withdrawn`, and holds). `open` follows it: false = met, true =
   * pending, null = anything else.
   */
  waits: z.array(z.object({ number: z.number(), kind: z.enum(["issue", "pr"]), open: z.boolean().nullable(), state: BacklogPrereqState, reason: z.enum(["overlap", "prerequisite"]), pbi: z.object({ number: z.number(), title: z.string().nullable() }).nullable() })),
  /**
   * What a Ready / in-progress PBI's open Tasks touch that other work touches too, judged from the stored records
   * (an open PR's files, an In progress Task's body) by the rule of scripts/parallel-guard.ts. `hits` = the other side's
   * `ref` (`PR #n` / `Task #m`) and its `path`; `unknown` = why it cannot be judged (a PR's files are not all stored).
   * null = not judged (not such a PBI, no path named) or no overlap. A hit with `turn` is not work under way: the path is
   * kept for the PBI `turn`, which yielded on an overlap earlier and starts first (`ref` = its Task that names the path).
   * `pbi` = the PBI that moves the other side forward: a PR's is the parent of the first Issue it closes (`closes`) that
   * has one, a Task's is its parent. null = none found, or a hit with `turn` (a place waited for, not work under way).
   * `uncounted` = the other side this PBI would have hit, left out of `hits` because its PBI waits for the person's reply
   * (`withOverlap`'s `resting`). Read only: it does not hold the PBI back. Same fields as a hit's `ref` / `path` / `pbi`.
   */
  overlap: z.object({ hits: z.array(z.object({ ref: z.string(), path: z.string(), pbi: z.number().int().nullable(), turn: z.number().int().optional() })), unknown: z.string().nullable(), uncounted: z.array(z.object({ ref: z.string(), path: z.string(), pbi: z.number().int().nullable() })).default([]) }).nullable(),
  /**
   * The Tasks of the PBI the app judged free of overlaps and able to start now (not in review, no open PR of their own):
   * the 実装 prompt names them, so the session starts from one the guard in the Task lets go too. Absent = not judged, or
   * the PBI overlaps.
   */
  freeTasks: z.array(z.number()).optional(),
  /** When that release was written (ISO string); retained when deferred waits are filtered out so the item can resume, null when no release applies. Compared with an 実装 stage Task's creation time. */
  waitsAt: z.string().nullable(),
  /** A date the PBI waits for (the release mark's `after=`): `at` as written, `met` = it has passed when the backlog was built. null = no date. */
  waitsUntil: z.object({ at: z.string(), met: z.boolean() }).nullable(),
  /**
   * The prerequisites of a Ready / in-progress PBI: those its body names, and those its open Tasks name outside
   * the PBI when every open Task has one not met (one Task free to go lets the PBI go on). Empty for the other items.
   */
  prereqs: z.array(BacklogPrereq),
  /**
   * The things that happened once to the Issue, as `eventsOf` (core/stage-start-gate.ts) reads them, and the person's check of the last
   * stage Task (`reviewed:<Task id>`, from the Task's row). A stage Task cannot make one, and none goes back.
   */
  events: z.array(BacklogEvent).default([]),
  /** The stops of the Issue's stage Tasks, one per series; empty until the daemon adds them. */
  stopSummary: z.array(StopSummary),
  /** The Task a PBI's body names on its `**画面イメージ**:` line outside fences, the first id in it; null for a request or no line. */
  mockupTask: z.string().nullable(),
  /** That Task's screen mockups: its HTML artifacts, not removed, as a question's `mockups`; empty until the daemon adds them. */
  mockups: z.array(Artifact),
  /** How this Issue stands against GitHub; what a start is judged on, not only shown. */
  sync: BacklogSyncInfo,
  /** The registered workspace whose repository the Issue is in. */
  workspaceId: z.string(),
  workspaceName: z.string(),
});
export type BacklogItem = z.infer<typeof BacklogItem>;

/** `workspaceId`: the registered workspace whose repository the Issue is in (#n is per repository). */
export const BacklogStartInput = z.object({ workspaceId: z.string(), action: BacklogAction, runner: RunnerId.optional(), model: z.string().optional(), effort: z.string().optional(), /** 進行型で始める（`action: "complete"` のときだけ。Task が 1 件の PBI だけ）。 */ process: z.literal("p4-drive").optional() });
export type BacklogStartInput = z.infer<typeof BacklogStartInput>;

/**
 * The user's answer to a needs-decision item: written on the Issue as `## 回答` + text. `issue`: the Issue of the
 * question on screen (`decision.issue`); the answer is refused when the item now asks on another one.
 * `confirm`: the answer to confirmation `n` of the item's `confirmations` instead — `ok` checks that line of the
 * PBI's body, otherwise `text` is the reason it is not right (required then).
 */
export const BacklogAnswerInput = z
  .object({
    workspaceId: z.string(),
    text: z.string().trim().max(20_000).default(""),
    issue: z.number().int().positive().optional(),
    /** The time of the question that was on screen (`decision.at`). 409 when that question can no longer be answered (a newer one came, or it was answered); without it the answer is to the newest question now. */
    at: z.string().datetime().optional(),
    confirm: z.object({ n: z.number().int().positive(), ok: z.boolean() }).optional(),
    /** The Task that sends the answer (as `SendTaskInput.from`): the answer is then that Task's, never the person's words or permission. */
    from: z.string().trim().min(1).max(200).regex(/^[\w.:-]+$/).optional(),
    /** The PRs and heads the screen showed for the answer's permission sentences: a screen answer with one is saved only for a head in them (409 with the heads now otherwise). */
    seenHeads: z.array(GrantHead).max(50).optional(),
  })
  .refine((a) => a.confirm?.ok || a.text.length > 0, { message: "text is required", path: ["text"] });
export type BacklogAnswerInput = z.infer<typeof BacklogAnswerInput>;

/**
 * A plain comment on a stored Issue, kept here and sent later like an answer — without an answer's label change.
 * Whose question a `## 判断待ち` in the comment is (the Task stopped at a question the work may not go on from) is not
 * said here: the request's headers prove the Task it comes from (`callingTask`; `ops-kit backlog comment` sends them).
 */
export const BacklogCommentInput = z.object({ workspaceId: z.string(), text: z.string().trim().min(1).max(20_000) }).strict();
export type BacklogCommentInput = z.infer<typeof BacklogCommentInput>;

/** `POST /api/backlog/sync`: the workspace whose stored backlog is brought up to date. */
export const BacklogSyncInput = z.object({ workspaceId: z.string() }).strict();

/**
 * One PBI in the backlog queue: the order the person chose to implement in, one list across the workspaces. `number`
 * null = an Issue made here that GitHub has not numbered yet; it then names itself by `localId` and keeps its row
 * (and its place) when the number comes. `auto` = the queue took it in by itself (an Issue made in the app).
 */
export const BacklogQueueEntry = z
  .object({ workspaceId: z.string(), number: z.number().int().positive().nullable(), localId: z.string().optional(), auto: z.literal(true).optional() })
  .strict()
  .refine((e) => e.number !== null || e.localId !== undefined, { message: "an entry without a number needs its localId" });
export type BacklogQueueEntry = z.infer<typeof BacklogQueueEntry>;

/** An item (PBI or request) that left the queue: closed on GitHub, taken out by the person, or a request that gave its place to the PBIs made from it ("derived"). The newest 20 are kept. */
/** A row that left the queue. `number` 0 = it left before GitHub numbered it; `localId` then names it until the number comes (`numbered`). */
export const BacklogQueueEnded = z.object({ workspaceId: z.string(), number: z.number(), localId: z.string().optional(), title: z.string(), at: z.number(), reason: z.enum(["closed", "removed", "derived"]) });
export type BacklogQueueEnded = z.infer<typeof BacklogQueueEnded>;

/** How many of the queue's implementation Tasks may run at once: the same range as the run slots (`Settings.maxRunners`, `MaxRunners`). */
export const BacklogQueueConcurrency = MaxRunners;

/**
 * Per workspace (its id → the most of its queued PBIs' implementation Tasks that may run at once): 0 = nothing of it starts
 * from the queue. A workspace with no key has no limit. The upper end is `Settings.maxRunners`'s.
 */
export const BacklogQueueLimits = z.record(z.string(), z.number().int().min(0).max(8));
export type BacklogQueueLimits = z.infer<typeof BacklogQueueLimits>;

/**
 * Other work that holds queued PBIs back (an overlap, or a PR / Issue waited for), as the queue's stall keeps it: `ref` =
 * `Task #N` / `PR #N` / `Issue #N`, or `#N の順番` for the place of PBI N that yielded earlier (then `pbi` = N). `held` = the
 * queued PBIs it holds; `pbi` = the PBI of the work (null = none found). `working` says nothing and is always null: the
 * release before it went requires the key, and reads a queue without it as empty when a person goes back to that release.
 */
export const QueueStallHolder = z.object({ workspaceId: z.string(), ref: z.string(), pbi: z.number().int().nullable(), held: z.array(z.number().int()), working: z.null().catch(null) });
export type QueueStallHolder = z.infer<typeof QueueStallHolder>;

/**
 * The backlog queue: the PBIs to implement, in order, kept in the daemon (`GET /api/backlog/queue`). `enabled`
 * off (the default) starts nothing from it.
 */
export const BacklogQueue = z.object({
  enabled: z.boolean(),
  concurrency: BacklogQueueConcurrency,
  items: z.array(BacklogQueueEntry),
  limits: BacklogQueueLimits.default({}),
  ended: z.array(BacklogQueueEnded),
  /** What the queue's last start decided: what it started, what it left and why, or that it is empty; one line each. null = never ran. */
  lastNote: z.string().nullable(),
  /** When `lastNote` was written (ms). null = never. */
  lastNoteAt: z.number().nullable(),
  /**
   * The queue could start nothing: enabled, fewer of its stage Tasks running than its concurrency, and a firing that started
   * nothing, left a queued PBI not running, and left nothing for the usage limit or a workspace's limit. `since` = the first such firing (ms; kept while it lasts), `holders` = what holds
   * the PBIs back at the latest one, the most held first (at most 10). null = not stalled.
   */
  stall: z.object({ since: z.number(), holders: z.array(QueueStallHolder) }).nullable(),
  /**
   * What holds the queued PBIs back, as the latest firing that read the backlog counted it, stalled or not, and when (ms).
   * A firing that returns without reading (the places full, the usage limit) leaves both; an empty queue's sets none;
   * turning the queue on or off drops them. Absent = never counted.
   */
  holders: z.array(QueueStallHolder).optional(),
  holdersAt: z.number().optional(),
});
export type BacklogQueue = z.infer<typeof BacklogQueue>;

/**
 * `place`: the named PBIs go to the first or the last place of the queue, in the order named; the others keep their
 * order. A queued PBI whose stage Task (any stage) is running or waiting stays where it is; one not queued yet is added.
 */
export const BacklogQueuePlace = z.object({ entries: z.array(BacklogQueueEntry).min(1), at: z.enum(["first", "last"]) }).strict();
export type BacklogQueuePlace = z.infer<typeof BacklogQueuePlace>;

/** `PUT /api/backlog/queue`: what changes; the fields left out stay. `add` appends the entries not yet queued (nothing is removed), so it cannot go with `items`. `place` cannot go with `items` or `add`. */
export const BacklogQueueInput = z
  .object({ enabled: z.boolean().optional(), concurrency: BacklogQueueConcurrency.optional(), items: z.array(BacklogQueueEntry).optional(), limits: BacklogQueueLimits.optional(), add: z.array(BacklogQueueEntry).optional(), place: BacklogQueuePlace.optional() })
  .strict()
  .refine((v) => !(v.items && v.add), { message: "items and add cannot be sent together" })
  .refine((v) => !(v.place && (v.items || v.add)), { message: "place cannot be sent with items or add" });
export type BacklogQueueInput = z.infer<typeof BacklogQueueInput>;

/**
 * What a backlog error asks of the owner, decided where gh was called (not read back from its wording):
 * `gh-login` = gh is not logged in or its login was refused, `project-var` = the repository variable holding the
 * Project URL is missing, `other` = anything else (a limit, no directory, …; its message says it).
 */
export const BacklogErrorKind = z.enum(["gh-login", "project-var", "other"]).default("other");
export type BacklogErrorKind = z.infer<typeof BacklogErrorKind>;

export const Backlog = z.object({
  /**
   * When the stored backlog was imported from GitHub (ms): the oldest of the GitHub-synced workspaces shown, now
   * when none ever was. A workspace kept only here (`backlog: "switchboard"`) is not counted: it is not read from GitHub.
   */
  fetchedAt: z.number(),
  items: z.array(BacklogItem),
  /**
   * Workspaces whose last import failed or that were never imported: the reason. What a workspace had
   * stored still comes; one never imported has no items — never an empty list as if read.
   */
  errors: z.array(z.object({ workspaceId: z.string(), workspaceName: z.string(), message: z.string(), kind: BacklogErrorKind })).default([]),
  /** The decisions the work went on from with their recommendation (not items: nothing waits on them), open PBIs' and those closed within the day. */
  proceeding: z.array(ProceedingQuestion).optional(),
  /** The local changes of the workspaces kept here: every open one, and each workspace's newest 10 closed. */
  changes: z.array(z.object({
    workspaceId: z.string(), number: z.number(), title: z.string(), state: z.enum(["OPEN", "CLOSED"]),
    head: z.string(), base: z.string(), mergeCommit: z.string().nullable(), mergedAt: z.string().nullable(), updatedAt: z.string(),
    pr: z.number().nullable(), reportedAt: z.string().nullable(),
    /** The Tasks it closes as the app links them (`shownChangeTasks`: stored `type:task` Issues, not changes); a change that names none is []. */
    tasks: z.array(z.number()),
  })).default([]),
  /** Each workspace's sync: an import under way, and when the last complete one was stored (null = never). */
  syncs: z.array(z.object({
    workspaceId: z.string(),
    /** Whether its backlog syncs with GitHub: the same values as `Workspace.backlog`. */
    backlog: z.enum(["github", "switchboard"]),
    /** Turning its GitHub sync on: the Issues made here only to make on GitHub, and those made; null = not under way. */
    enabling: z.object({ total: z.number(), done: z.number() }).nullable(),
    /** The repository its stored backlog is of (`owner/name`: the kit's `backlog` finds the workspace by it); null = never imported. */
    repository: z.string().nullable(),
    syncing: z.boolean(),
    syncedAt: z.number().nullable(),
    /** A workspace that keeps its changes in the app: the local main's commits origin's main lacks (what a send would send); null = the setting is off, no origin, or no main. */
    unsent: z.object({ base: z.string(), commits: z.number(), local: z.string(), origin: z.string().nullable(), diverged: z.boolean() }).nullable().default(null),
    /** The workspace as a whole: the worst of its Issues', or an import that failed / never ran. */
    sync: BacklogSyncInfo,
    /** Issues made here that GitHub has not numbered yet: no number to start a stage on. */
    creates: z.array(z.object({ localId: z.string(), title: z.string(), state: BacklogSyncState })).default([]),
    /** Numbered Issues that hold operations not sent, Closed ones too: opened from the sync line to be resolved. */
    issues: z.array(z.object({
      number: z.number(), title: z.string(), url: z.string(), closed: z.boolean(),
      state: BacklogSyncState, pendingCount: z.number(), conflictCount: z.number(),
    })).default([]),
  })).default([]),
});
export type Backlog = z.infer<typeof Backlog>;

/**
 * A closed request or PBI of a stored backlog (`GET /api/backlog/closed`). `dropped` = closed without doing it
 * (NOT_PLANNED or DUPLICATE). `closedAt` of one closed here and not sent yet is when it was closed here.
 */
export const ClosedBacklogRow = z.object({
  workspaceId: z.string(),
  workspaceName: z.string(),
  number: z.number(),
  type: z.enum(["request", "pbi"]),
  title: z.string(),
  dropped: z.boolean(),
  priority: z.string().nullable(),
  storyPoints: z.number().nullable(),
  createdAt: z.string(),
  closedAt: z.string(),
});
export type ClosedBacklogRow = z.infer<typeof ClosedBacklogRow>;

/** The answer of `GET /api/backlog/closed`: the newest closed first. */
export const ClosedBacklog = z.object({ items: z.array(ClosedBacklogRow) });
export type ClosedBacklog = z.infer<typeof ClosedBacklog>;
