import { z } from "zod";
import { BacklogItem, BacklogSyncInfo } from "./backlog.ts";
import { BacklogAction, TaskStatus } from "./shared.ts";
import { FlowJudgement } from "./flow.ts";

/**
 * Where a stored backlog record comes from: one repository of one service. The Issue number alone is not an id —
 * two repositories have a `#12` each. `repository` is `owner/name` as GitHub spells it (`gh repo view`'s nameWithOwner):
 * GitHub ignores case there, the key does not.
 */
/** `service`: `github`, `gitlab` (`repository` = the project's full path its `forge` names, so a GitHub `#12` and a GitLab `#12` are two records), or `switchboard` = a workspace whose backlog is kept here only (`repository` = the workspace id). */
export const BacklogRepositoryKey = z.object({ service: z.enum(["github", "gitlab", "switchboard"]), host: z.string(), repository: z.string() });
export type BacklogRepositoryKey = z.infer<typeof BacklogRepositoryKey>;

/**
 * What a stored record is: an Issue, one comment of one, an Issue's item in a Project, or a pull request a PBI
 * waits for.
 */
export const BacklogObjectKind = z.enum(["issue", "comment", "project-item", "pull-request"]);
export type BacklogObjectKind = z.infer<typeof BacklogObjectKind>;

/**
 * How the last import left a record: `fetched` = read in full; `unfetched` = needed but not read yet (an empty
 * answer is not this); `unavailable` = GitHub answered 404 (gone or hidden — not a proof of deletion); `forbidden` = 403.
 * A record that is not `fetched` keeps the `remote` it had.
 */
export const BacklogFetchState = z.enum(["fetched", "unfetched", "unavailable", "forbidden"]);
export type BacklogFetchState = z.infer<typeof BacklogFetchState>;

/**
 * A local change: what a pull request is on a workspace with no forge — a Task's branch to be merged into `base`.
 * Kept on the Issue record it is (numbered with the Issues, as GitHub numbers PRs). `head` / `base` = branch names; the
 * tips are not kept (they move): read from git when shown. `mergeCommit` / `mergedAt` = the tip `base` was moved to by
 * the merge, and when; null until then. `reviewedHead` = the head that was judged and merged (what the review and the local
 * CI saw): the merge rebases it, so `mergeCommit` is another sha; null until then, and for one merged before this was kept.
 */
export const BacklogChange = z.object({
  head: z.string(), base: z.string(), mergeCommit: z.string().nullable(), mergedAt: z.string().nullable(), reviewedHead: z.string().nullable(),
  /** The GitHub PR it stands in for while GitHub could not be used; null = none (a workspace without PRs, or no PR was made yet). */
  pr: z.number().nullable(),
  /** When its review and judgement were summed up on GitHub after it came back; null = not yet (or nothing to report to). */
  reportedAt: z.string().nullable(),
});
export type BacklogChange = z.infer<typeof BacklogChange>;

/** An Issue as stored: body (Markdown) and the standard fields; `parent` / `subIssues` are Issue numbers of the same repository. */
export const BacklogIssueData = z.object({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  state: z.enum(["OPEN", "CLOSED"]),
  /** How it was closed: COMPLETED is done; NOT_PLANNED / DUPLICATE are withdrawn. null = never read (made here). */
  stateReason: z.enum(["COMPLETED", "NOT_PLANNED", "DUPLICATE", "REOPENED"]).nullable(),
  body: z.string(),
  labels: z.array(z.string()),
  milestone: z.string().nullable(),
  parent: z.number().nullable(),
  subIssues: z.array(z.number()),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** When it was closed; null = open, never read, or stored before this was kept (the next import fills it). */
  closedAt: z.string().nullable(),
  /** Set when it is a local change, not an Issue. */
  change: BacklogChange.optional(),
});
export type BacklogIssueData = z.infer<typeof BacklogIssueData>;

/** `authorAssociation`: the commenter's relation to the repository as GitHub says it (OWNER, MEMBER, COLLABORATOR, …); absent for a comment stored before it was kept, and for one made here. */
export const BacklogCommentData = z.object({ issue: z.number(), body: z.string(), createdAt: z.string(), authorAssociation: z.string().optional() });
export type BacklogCommentData = z.infer<typeof BacklogCommentData>;

/**
 * An Issue's item in a Project: the field values by field name (Status, Priority, Story Points, …). A Project
 * number is unique per owner only, so `owner` (its login) comes with it.
 */
export const BacklogProjectItemData = z.object({ issue: z.number(), owner: z.string(), project: z.number(), fields: z.record(z.string(), z.union([z.string(), z.number(), z.null()])) });
export type BacklogProjectItemData = z.infer<typeof BacklogProjectItemData>;

/**
 * A pull request as stored: what a PBI's wait reads and, for an open one, what it changes: `updatedAt` and `files` (the changed paths; null = more than the 100 read, i.e. not fully known, never "no files"). `closes` = the Issues it closes, read
 * from its body's `Closes #n` and its branch `sb/<n>-` (no duplicates, ascending); the body and branch are not stored. `head` = the sha of its head commit when last read (null = a record from before it was kept). `headRefName` / `baseRefName` / `baseRefOid` / `mergeStateStatus` (GitHub's string as is) / `headCommittedAt` (the last commit's committedDate) / `fileChanges` (`files` with the counts and change type; null when cut at 100, like `files`) are what the merge judgment reads; null = not kept (a record from before they were: the next import fills it), and a reader then asks the service. Its comments are stored as `comment` records whose `issue` is the PR's number (a PR and an Issue share one numbering).
 */
export const BacklogPullRequestData = z.object({ number: z.number(), state: z.enum(["OPEN", "CLOSED", "MERGED"]), isDraft: z.boolean(), labels: z.array(z.string()), closes: z.array(z.number()), mergeCommit: z.string().nullable(), updatedAt: z.string(), files: z.array(z.string()).nullable(), closedAt: z.string().nullable(), mergedAt: z.string().nullable(), head: z.string().nullable(),
  headRefName: z.string().nullable().default(null), baseRefName: z.string().nullable().default(null), baseRefOid: z.string().nullable().default(null), mergeStateStatus: z.string().nullable().default(null), headCommittedAt: z.string().nullable().default(null),
  fileChanges: z.array(z.object({ path: z.string(), additions: z.number(), deletions: z.number(), changeType: z.string() })).nullable().default(null),
  // the body has a line `Backlog-Task: n` (a Task of a backlog kept in the app; merge-gate reads such a PR as having no GitHub Task)
  backlogTask: z.boolean().nullable().default(null),
});
export type BacklogPullRequestData = z.infer<typeof BacklogPullRequestData>;

/**
 * One stored record. `externalId` = the service's id of the object (a node id). `remote` = what the service last
 * answered, `base` = the value both sides agreed on at the last sync, `local` = an edit not sent yet (null = none);
 * null `remote` / `base` = never read. `fetchedAt` = when `remote` was read (ms).
 * `firstId` = the id it had first, of one made here whose id the service then changed: the same object whatever its number.
 */
const record = <K extends BacklogObjectKind, D extends z.ZodTypeAny>(kind: K, data: D) =>
  BacklogRepositoryKey.extend({
    objectKind: z.literal(kind),
    externalId: z.string(),
    remote: data.nullable(),
    base: data.nullable(),
    local: data.nullable(),
    fetchedAt: z.number().nullable(),
    fetchState: BacklogFetchState,
    firstId: z.string().optional(),
  });
export const BacklogRecord = z.discriminatedUnion("objectKind", [record("issue", BacklogIssueData), record("comment", BacklogCommentData), record("project-item", BacklogProjectItemData), record("pull-request", BacklogPullRequestData)]);
export type BacklogRecord = z.infer<typeof BacklogRecord>;

/**
 * A repository's sync state: `cursor` = where the next incremental read starts, `lastSuccessfulSync` = when the
 * last complete import was stored (ms), `retryAt` = not before this (a limit or an outage); null = never / none.
 */
export const BacklogRepositorySync = BacklogRepositoryKey.extend({ cursor: z.string().nullable(), lastSuccessfulSync: z.number().nullable(), retryAt: z.number().nullable() });
export type BacklogRepositorySync = z.infer<typeof BacklogRepositorySync>;

/**
 * One field of the workspace's Project a value can be written to: its name, its type (the four `fieldValue`
 * sends; ITERATION, TITLE, LABELS … are not here) and, for a single select, its choices in the Project's order.
 */
export const BacklogProjectField = z.object({
  name: z.string(),
  dataType: z.enum(["SINGLE_SELECT", "NUMBER", "TEXT", "DATE"]),
  options: z.array(z.string()),
});
export type BacklogProjectField = z.infer<typeof BacklogProjectField>;

/**
 * Where a workspace's backlog comes from: its repository and the Project it reads (`projectVar` /
 * SWITCHBOARD_PROJECT_URL; a Project number is unique per owner only). Written by each import, so the stored backlog is
 * read without asking GitHub which repository the checkout is. `disabled`: the workspace's GitHub sync is off —
 * its records stay under this key and nothing reads or writes GitHub's Issues or Project until it is on again.
 * `enabling` / `numbers`: turning it on (backlog-enable.ts).
 */
export const BacklogSource = BacklogRepositoryKey.extend({
  project: z.object({ owner: z.string(), number: z.number() }),
  disabled: z.literal(true).optional(),
  /**
   * Its GitHub sync being turned on: since when; the Issues made here only are being made on GitHub. `queued`:
   * all are, and their bodies, parents and comments (with `#N` rewritten to GitHub's numbers) are being sent.
   */
  enabling: z.object({ since: z.number(), queued: z.literal(true).optional() }).optional(),
  /** The Issues made on GitHub by turning it on: their number here (`from`) and GitHub's (`to`). */
  numbers: z.array(z.object({ from: z.number(), to: z.number() })).optional(),
  /**
   * Whether GitHub says the repository is private, written by each import. The host's rebuild checks a clone against it
   * and `repository`: a renamed repository's old name may now be a public one.
   */
  private: z.boolean().optional(),
  /**
   * The Project's writable fields, in its order, written by each import. Absent on a backlog kept here (its
   * choices are `ops.config.json`'s) and, until its next import, on a source stored before.
   */
  projectFields: z.array(BacklogProjectField).optional(),
});
export type BacklogSource = z.infer<typeof BacklogSource>;

/**
 * An edit of an Issue held, not sent: a `conflict` (GitHub's value moved off the one it was made on), `failed`
 * (refused: a permission, an input) or `unknown` (a post whose answer was lost). `reason` = why, as the last check
 * said; `updatedAt` = when (ms). A conflict carries the three values: `base` = the value the edit was made on, `local`
 * = the edit's, `remote` = GitHub's as last imported (`remoteRead` false: not read, then `remote` is null), and the
 * `revision` a choice on it names (PATCH `resolve`).
 */
export const BacklogHeldEdit = z.object({
  operation: z.string(),
  kind: z.enum(["create", "set", "comment", "artifact"]),
  field: z.string().nullable(),
  status: z.enum(["conflict", "failed", "unknown"]),
  reason: z.string().nullable(),
  updatedAt: z.number(),
  conflict: z.object({ base: z.unknown().optional(), local: z.unknown().optional(), remote: z.unknown().optional(), remoteRead: z.boolean(), revision: z.string() }).nullable(),
});
export type BacklogHeldEdit = z.infer<typeof BacklogHeldEdit>;

/** A child Task kept here that its parent's sub-issue list from GitHub does not hold yet (not numbered, or numbered and not listed). */
export const BacklogWaitingSubIssue = z.object({ localId: z.string().nullable(), number: z.number(), title: z.string(), state: z.enum(["OPEN", "CLOSED"]) });
export type BacklogWaitingSubIssue = z.infer<typeof BacklogWaitingSubIssue>;

/**
 * What a PBI's page reads besides the Issue (`GET /api/backlog/:number?page=1`), all from what is stored: the stage Tasks that ran
 * on it (newest first, archived ones too), its child Issues as stored (one not stored is left out; a numbered child Task its parent's
 * sub-issue list does not hold yet is in, as the row counts it) and the PRs that close it. Its row as the list shows
 * it is in `BacklogIssueDetail.row` (`row=1`), not here.
 */
/**
 * A local change's diff (`GET /api/backlog/:number?change=1&diff=1`): the files its branch changes against the base, with
 * each file's patch. `folded` = more than 500 changed lines (the screen folds it). `error` = why no diff is read (the branch
 * or the merge record is gone); then `files` is empty.
 */
export const ChangeDiff = z.object({
  files: z.array(z.object({ path: z.string(), oldPath: z.string().nullable(), additions: z.number(), deletions: z.number(), patch: z.string(), folded: z.boolean() })),
  error: z.string().nullable(),
});
export type ChangeDiff = z.infer<typeof ChangeDiff>;

/** The local changes that close a Task, as the Task's page and the PBI's child rows show them: `merged` = its merge is recorded. */
export const ChangeLink = z.object({ number: z.number(), state: z.enum(["OPEN", "CLOSED"]), merged: z.boolean() });
export type ChangeLink = z.infer<typeof ChangeLink>;

export const BacklogIssuePage = z.object({
  /** `runMs`: the Task's run time (its turns, the wait between them left out); `openSince`: when its running turn began (ms), null when none runs. */
  stageTasks: z.array(z.object({ id: z.string(), title: z.string(), status: TaskStatus, action: BacklogAction.nullable(), createdAt: z.number(), runMs: z.number(), openSince: z.number().nullable() })),
  children: z.array(z.object({ number: z.number(), title: z.string(), state: z.enum(["OPEN", "CLOSED"]), status: z.string().nullable(), pulls: z.array(z.object({ number: z.number(), state: z.enum(["OPEN", "CLOSED", "MERGED"]) })), changes: z.array(ChangeLink) })),
  /** The local changes that close this Issue (`shownChangeTasks`): the open ones first, then by number, newest first; [] for one none closes. */
  changes: z.array(ChangeLink),
  /** The PRs that close this Issue as stored (number and state, by number), the same as a child's `pulls`. */
  pulls: z.array(z.object({ number: z.number(), state: z.enum(["OPEN", "CLOSED", "MERGED"]) })),
  /** A closed PBI's implementation time against its Story Points' closed PBIs (the same judgement as the flow's outliers); null for any other Issue. */
  judgement: FlowJudgement.nullable(),
});
export type BacklogIssuePage = z.infer<typeof BacklogIssuePage>;

/**
 * What a PBI's page reads of its list row (`GET /api/backlog/:number?row=1`), all from what is stored, the same values the list
 * answers: `item` = its row as `GET /api/backlog` has it, null when the list does not hold it (closed, a child Task, or a workspace not read);
 * `related` = the rows its waits and overlap name, as the page needs them (the PBIs its waits name and their waits, the PBIs its
 * overlap names; none of them is `item`); `queuePlace` = its place among the waiting queue entries (1 from the top, a running one
 * left out), null when it is not waiting in the queue.
 */
export const BacklogIssueRow = z.object({ item: BacklogItem.nullable(), related: z.array(BacklogItem), queuePlace: z.number().int().nullable() });
export type BacklogIssueRow = z.infer<typeof BacklogIssueRow>;

/**
 * One stored Issue (`GET /api/backlog/:number`): its body and fields, every stored comment (oldest first) and its
 * fields in the workspace's Project (null = not in it). `fetchedAt` = when it was last read; `fetchState` = how.
 */
export const BacklogIssueDetail = z.object({
  workspaceId: z.string(),
  issue: BacklogIssueData,
  /** The version of the body shown: sent back as `expectedBodyRevision`, a save is refused when the body has moved since. */
  bodyRevision: z.string(),
  /**
   * `id`: the stored record's id (GitHub's comment id, or `sb:<seq>` on a backlog kept here).
   * `seq`: the sequence number of the operation that wrote a comment here, the same before and after it is sent; null for
   * one only imported from GitHub. The order the parallel guard decides who came first by.
   * `screen`: true on a `## 回答` the person gave on the app's screen, as given (givenOnScreen); absent on any other.
   * `recorded`: true on a `## 回答` the app has its own record of writing (the screen's, a saved policy's, one a Task
   * recorded): the answers that count, with the words the app was given as `body` (not the service's copy, which
   * can be rewritten there). Absent on a `## 回答` that is only a comment on the service, and on any other comment.
   */
  comments: z.array(BacklogCommentData.extend({ id: z.string(), seq: z.number().nullable().default(null), screen: z.literal(true).optional(), recorded: z.literal(true).optional(), recordedQuestion: z.literal(true).optional() })),
  fields: z.record(z.string(), z.union([z.string(), z.number(), z.null()])).nullable(),
  /** The fields of the Project a value can be written to: what the edit form offers; `fields` is checked against them. */
  projectFields: z.array(BacklogProjectField).default([]),
  fetchedAt: z.number().nullable(),
  fetchState: BacklogFetchState,
  /** An Issue made here: the id it is read and edited by before GitHub gives it a number (0 until then), and after. */
  localId: z.string().nullable().default(null),
  /** Edits of it not sent to GitHub yet. */
  pending: z.number().default(0),
  /** Those of them held: not sent until chosen on (a conflict) or looked into. */
  held: z.array(BacklogHeldEdit).default([]),
  /** How this Issue stands against GitHub, as its row in the list tells. */
  sync: BacklogSyncInfo,
  /** What the check before and after a send can and cannot keep (初期方式 A). */
  limits: z.string(),
  /** A local change's branch tips now (40 hex; null = the branch is not there); null when it is not a change. */
  changeRefs: z.object({ head: z.string().nullable(), base: z.string().nullable() }).nullable().default(null),
  /** Its child Tasks kept here and not in GitHub's list of its sub-issues yet; they count in `tasks.total`. */
  waitingSubIssues: z.array(BacklogWaitingSubIssue).default([]),
  /** A local change's Tasks (`change=1`): the Issues it closes, with the parent PBI; [] for a change that names none. */
  changeTasks: z.array(z.object({ number: z.number(), title: z.string(), parent: z.number().nullable() })).default([]),
  /** A local change's diff (`change=1&diff=1`); null otherwise. */
  diff: ChangeDiff.nullable().default(null),
  /** What a PBI's page reads; only with `?page=1`, null otherwise. */
  page: BacklogIssuePage.nullable().default(null),
  /** The PBI's list row and what its page reads of it; only with `?row=1`, null otherwise. */
  row: BacklogIssueRow.nullable().default(null),
});
export type BacklogIssueDetail = z.infer<typeof BacklogIssueDetail>;
