import type { ShownHeads } from "./ask-grant-heads.ts";
import type { KeptWatch } from "../conductor-watch.ts";
import type { ReleaseReview } from "../release-review.ts";
import type { ReleaseOrigin } from "../release-origin.ts";
import type { ReleaseCheck } from "./promotion.ts";
import type { ModelReader } from "../model-id.ts";
import type { TaskModelUse } from "./start.ts";
import type { StageChoice, StageRequest, StageRequested } from "./stage-request.ts";
import type { FallbackFrom } from "../ratelimit.ts";
import type { ChosenUsage, LlmRouting } from "./routing.ts";
import type { SuggestionUsageHandler } from "../suggest-llm.ts";
import type { ServerWebSocket } from "bun";
import type { ChoiceId, DriveInput, DriveStarted, Job, AutoStartKind, FeedbackInput, LoginKind, RunnerId, Settings, AgentEvent, EventEnvelope, AnswerPolicy, Ask, AskAnswer, AskAnswerInput, AskAnswerResult, AskBatch, Backlog, BacklogAllocation, BacklogIssueRow, McpServerConfig, BacklogQueue, BacklogAction, BacklogItem, PolicyInput, PolicySubject, Task, TaskEvals, TeleportProgress, TerminalStatus, PricingTable, RoutingSuggestion, RunnerAdapter, RunnerInfo, ServerMessage, ScanCursors, Workspace, BacklogSyncInfo, BacklogSyncState, BacklogIssueData, CustomRunner, Artifact, BundleHold, CreatedIssue, CreatedIssueRow } from "@switchboard/protocol";
import type { CoreConfig, UplinkConfig } from "../config.ts";
import type { Db, ApiRequestRow } from "../db.ts";
import type { GhRunner } from "../backlog-gh.ts";
import type { GithubCallLog } from "../github-calls.ts";
import type { OpsLoadSampler } from "../ops-load.ts";
import type { JobDeps } from "../jobs.ts";
import type { CleanExit } from "../ops-stops.ts";
import type { ArtifactStore } from "../artifacts.ts";
import type { AttachmentStore } from "../attachments.ts";
import type { PtyClient, PtyManager } from "../pty.ts";
import type { WorkspaceMcp, McpPolicy } from "../mcp.ts";
import type { ApprovalRules } from "../approval.ts";
import type { rulesEvalOf } from "../evals.ts";
import type { CatalogRunner } from "../model-catalog.ts";
import type { SelfDev } from "../selfdev.ts";
import type { RateLimitResumer } from "../ratelimit.ts";
import type { BacklogNextResult, Scheduler } from "../scheduler.ts";
import type { BacklogSync, StoredBacklog } from "../backlog-sync.ts";
import type { S3Store } from "../s3.ts";
import type { PbiLeases } from "../lease.ts";
import type { Staging } from "../staging.ts";
import type { FlowCache, FlowWorkspace } from "../flow.ts";
import type { HeldViews } from "../sources.ts";
import type { KernelReportView, SourceView } from "@switchboard/protocol";
import type { WorkspaceClones } from "../workspace-clone.ts";
import type { CliUpdateRuntime } from "./cli-update.ts";
import type { CliRollbackResult, CliUpdateRunner, CliUpdateState } from "@switchboard/protocol";
import type { GrantHeads } from "../merge-grants.ts";
import type { DrainView, PromotionDrain, PromotionHold, ReleaseState, TagCiState } from "../promotion.ts";
import type { GithubBudgetCache } from "../backlog-gh.ts";
import type { Slot } from "../backlog-item.ts";
import type { AllocationHold, FlowLimit } from "../backlog-pick.ts";
import type { BatchAnswers } from "../approval-batch.ts";
import type { PolicyEnv, PrFacts } from "../asks.ts";
import type { KnowledgeStore } from "../knowledge.ts";
import type { RuleSuggester, RoutingContext, Suggester, RoutingTable } from "../routing.ts";
import type { NewTaskInput } from "../tasks/state.ts";
import type { TaskManager } from "../tasks/manager.ts";
import type { HistoryImporter } from "../history.ts";
import type { HostIdle, IdleInput } from "../hostidle.ts";
import type { RunnerLogins } from "../runnerlogin.ts";
import type { DeviceAuths } from "../deviceauth.ts";
import type { StartServerOptions } from "../server.ts";
import type { GithubGate } from "../github-gate.ts";
import type { ScanSummary } from "../secretscan.ts";
import type { DockerdIdle } from "../dockerd-idle.ts";

/** undefined = the event socket (/ws); otherwise a terminal socket (/ws/pty) and the PtyManager key of the shell it shows (a Task id, or a Workspace id for a Workspace's shell). */
/** A terminal socket carries its task; either kind carries the login cookie it was let in by, to be checked again. */
export type WsData = { ptyKey: string; cwd: string; ofTask: boolean; teleport?: boolean; shell?: string; client?: PtyClient; session?: string } | { ptyKey?: undefined; session?: string; probe?: boolean } | undefined;
export type Routes = NonNullable<Parameters<typeof Bun.serve>[0]["routes"]>;
export type SuggestCtxInput = { workspaceId?: string; cwd?: string; title?: string; prompt: string; scope?: string[]; kind?: string };
/** What `summarizeNow` did: made and stored one (`ok`; also when there was nothing new to read), found one running (`busy`), or could not (`error`, after storing it). */
export type SummaryRun = { ok: true; unchanged?: true } | { ok: false; busy: true } | { ok: false; busy?: false; error: string };
// On the cloud host (the passkey login is on) a token counts only from this machine: the runners' /mcp calls and
// sb-rescue's probe. From anywhere else — CloudFront's VPC origin included — only the cookie. Judged by the connection's
// peer, never a header. A Mac (no public key) is unchanged.
export type Peer = { requestIP(r: Request): { address: string } | null } | undefined;
/** sb-rescue's view of the releases; `managed: false` when not under sb-rescue or when it does not answer. */
/** `rebuild`: the host has 作り直す (a Starter). `lastRebuild`: when the root volume last came up new (ms), null when the history has no such line. */
export type RescueStatus = ReleaseState & { previous: string | null; running?: string | null; state: string; busy: string | null; lastError: string | null; rebuild?: boolean; lastRebuild?: number | null };
// Every /api route except health goes through the token check when off-loopback.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyHandler = (req: any, srv: any) => any;

/**
 * What startServer's parts share: its arguments first, then every value and function it sets up, in the order it sets them up.
 * A field without `readonly` is reassigned while the daemon runs; everyone reads and writes it through this one value.
 * A part takes only the fields it uses (`Pick<ServerContext, …>`).
 */
export interface ServerContext {
  readonly cfg: CoreConfig;
  readonly adapters: RunnerAdapter[];
  readonly opts: StartServerOptions & { gh: GhRunner };
  readonly db: Db;
  readonly webhookOpen: boolean;
  readonly adapterMap: Map<RunnerId, RunnerAdapter>;
  readonly detected: Array<{ adapter: RunnerAdapter; info: RunnerInfo }>;
  loginCheckedAt: number;
  loginCheck: Promise<void> | null;
  readonly loginExpired: Set<RunnerId>;
  readonly refreshLogins: (force?: boolean) => Promise<void>;
  readonly runnerCliEnv: () => Record<string, string>;
  readonly runnerLogins: RunnerLogins<RunnerId>;
  readonly githubLogins: RunnerLogins<"gh">;
  /** The AWS login of a Bedrock runner (logins.ts `awsLoginTarget`): its own RunnerLogins, so it does not share the runner's key. */
  readonly awsLogins: RunnerLogins<RunnerId>;
  /** Called when an AWS login exits 0. Nothing sets it yet: the Task that resumes stopped Tasks types and fills it in. */
  onAwsLoginDone?: (runner: RunnerId) => void;
  readonly ghBin: () => string | null;
  readonly loginTarget: (id: string, api?: boolean) => { runner: "claude" | "codex" | `custom:${string}`; argv: string[]; hosts: string[]; } | null;
  readonly awsLoginTarget: (id: string) => { runner: RunnerId; argv: string[]; } | null;
  readonly logoutTarget: (id: string) => { runner: "claude" | "codex" | `custom:${string}`; argv: string[]; } | null;
  readonly NOTICES_KEY: "notices";
  readonly settings: () => Settings;
  readonly settingsDefaults: () => Omit<Settings, "hiddenModels"> & { hiddenModels: Record<CatalogRunner, string[]> };
  readonly savedDefaultMode: (runner: RunnerId) => string | undefined;
  readonly savedAutoResume: (runner: RunnerId) => boolean;
  readonly savedModels: (runner: RunnerId) => { value: string; label: string; }[] | undefined;
  readonly bedrockOf: (runner: RunnerId) => { region: string; } | undefined;
  readonly bedrockFromOf: (runner: RunnerId) => "settings" | "cli" | undefined;
  readonly bedrockTasks: Set<string>;
  readonly loginKindOf: (runner: RunnerId, taskId?: string) => LoginKind | undefined;
  readonly runnerInfo: () => RunnerInfo[];
  liveRoot: string;
  webDist: string;
  readonly shipped: (root: string, file: string) => string;
  readonly routing: { table: RoutingTable; source: string; problems: string[]; };
  readonly knowledge: KnowledgeStore;
  server: ReturnType<typeof Bun.serve>;
  readonly broadcast: (msg: ServerMessage) => number;
  readonly deviceAuths: DeviceAuths;
  readonly routingContext: (input: SuggestCtxInput) => RoutingContext;
  readonly suggestFor: (input: SuggestCtxInput) => RoutingSuggestion | null;
  readonly ruleSuggester: RuleSuggester;
  readonly suggestDir: string;
  readonly choiceOf: (id: ChoiceId, runner?: RunnerId) => { runner: RunnerId; model: string; effort: string; };
  readonly defaultLlmSuggester: (llmCfg: LlmRouting, onUsage: SuggestionUsageHandler, taskId: string) => Suggester | null;
  readonly adviceStop: AbortController;
  readonly adviceRunning: Set<Promise<void>>;
  readonly runRoutingAdvice: (taskId: string, ctx: RoutingContext) => void;
  readonly recordProvenance: (t: Task, input: { process?: string; processReason?: string; issues?: number[]; }) => void;
  readonly defaultBudgetFor: (model: string | null | undefined, runner: RunnerId) => number | null;
  readonly withDefaultBudget: <T extends { budgetUsd?: number | null; model?: string | null; runner: RunnerId; }>(given: T) => T;
  readonly createRouted: (given: NewTaskInput & SuggestCtxInput, afterInsert?: (task: Task) => void, deferUntil?: number) => Task;
  readonly pickYourself: (why: string) => Error;
  readonly chooseWorkspace: (input: { title?: string; prompt: string; }) => Promise<{ workspace: Workspace; reason: string; usage: ChosenUsage[]; runner: RunnerId; }>;
  readonly approval: ApprovalRules;
  readonly pricing: { table: PricingTable; source: string; problems: string[]; };
  readonly pricingTable: () => PricingTable;
  /** How a model id is read (name, Bedrock's form): one reader over every adapter. */
  readonly readModel: ModelReader;
  readonly attachments: AttachmentStore;
  readonly artifacts: ArtifactStore;
  readonly teleportCwds: Set<string>;
  readonly teleportCwd: (cwd: string) => string;
  readonly teleports: Map<string, TeleportProgress>;
  readonly setTeleport: (taskId: string, p: TeleportProgress) => void;
  readonly terminals: Map<string, TerminalStatus>;
  readonly setTerminal: (taskId: string, status: TerminalStatus | null) => void;
  readonly startTeleport: (taskId: string) => string | null;
  readonly dockerLogDir: string;
  mcpPolicy: McpPolicy;
  readonly taskMcpServers: (t: Task) => Record<string, McpServerConfig>;
  readonly bootCustomRunners: Map<string, CustomRunner>;
  readonly startMcpServers: (t: Task) => Record<string, McpServerConfig> | undefined;
  readonly localBacklogEnv: (id: string) => Record<string, string>;
  promotionDrain: PromotionDrain;
  readonly drainLimitMs: () => number;
  readonly setDrain: (next: PromotionDrain) => void;
  readonly drainHold: () => { wait: string; detail: string; } | null;
  readonly askedHoldMs: () => number;
  readonly holdForRestart: (label: string) => (taken: boolean) => void;
  readonly watchAsked: () => void;
  askedWatch: ReturnType<typeof setTimeout> | null;
  idleRetry: ReturnType<typeof setTimeout> | null;
  readonly tagCi: (tag: string, sha: string) => Promise<TagCiState>;
  readonly tasks: TaskManager;
  readonly history: HistoryImporter;
  readonly pty: PtyManager | null;
  readonly token: string;
  readonly authRequired: boolean;
  readonly allowedHosts: Set<string>;
  readonly hostOk: (req: Request) => boolean;
  readonly sessionCheck: (req: Request, fresh?: boolean) => Promise<string | undefined>;
  readonly peerOf: (req: Request, srv: Peer) => string | undefined;
  readonly tokenCounts: (req: Request, srv: Peer) => boolean;
  readonly callingTask: (req: Request, srv: Peer) => string | null;
  readonly authorize: (req: Request, srv: Peer, allowQuery?: boolean, fresh?: boolean) => Promise<{ ok: boolean; session?: string; }>;
  readonly authorized: (req: Request, srv: Peer, allowQuery?: boolean) => Promise<boolean>;
  readonly localHost: string;
  readonly localUrl: () => string;
  readonly publicUrl: () => string;
  readonly staging: Staging;
  readonly mcp: WorkspaceMcp;
  readonly checksOn: boolean;
  readonly selfdev: SelfDev;
  readonly backlog: BacklogSync;
  readonly uplink: UplinkConfig;
  readonly s3: S3Store | null;
  readonly leases: PbiLeases | null;
  readonly leaseRepository: (ws: Pick<Workspace, "id">) => string | null;
  readonly leasedElsewhere: (ws: Pick<Workspace, "id">, n: number) => { holder: string; until: number; } | null;
  readonly ranElsewhere: (id: string) => Response | null;
  readonly clones: WorkspaceClones;
  readonly githubBudget: GithubBudgetCache;
  readonly flowWorkspaces: () => FlowWorkspace[];
  readonly sources: HeldViews<SourceView>;
  readonly kernelReport: HeldViews<KernelReportView>;
  readonly flow: FlowCache;
  readonly storedBacklog: (ws: Workspace, released?: (oid: string) => boolean | null) => StoredBacklog;
  readonly lightBacklog: (ws: Workspace) => Pick<StoredBacklog, "fetchedAt" | "syncing" | "error">;
  readonly backlogReads: (ws: Pick<Workspace, "kind" | "devFlow">) => boolean;
  readonly workOf: (ws: Workspace) => { active: (pbi: number) => boolean; parked: (pbi: number) => boolean };
  readonly metaWorkspace: () => Workspace | undefined;
  readonly DEVELOP_SELF_OFF: "Switchboard 自体を開発しない設定です（設定画面で切り替え）";
  readonly countRules: (t: Task) => ReturnType<typeof rulesEvalOf>;
  readonly evalsFor: (t: Task) => TaskEvals;
  readonly decidedRunner: (kind: AutoStartKind, runner?: RunnerId) => RunnerId | null;
  readonly autoRunner: (decided: RunnerId) => { runner: RunnerId; note?: string; held?: FallbackFrom; deferUntil?: number; deferNote?: string; };
  readonly loginLapsed: (runner: RunnerId) => Promise<boolean>;
  readonly startMetaTask: (req: { kind: AutoStartKind; title: string; prompt: string | ((runner: RunnerId) => string); attachmentIds?: string[]; runner?: RunnerId; model?: string; effort?: string; scheduleId?: string; shadowRunner?: null; ws?: Workspace; cwd?: string; stage?: Task["stage"]; process?: string; processReason?: string; issues?: number[]; note?: string; }) => Promise<{ task: Task; } | { error: string; status: number; }>;
  readonly upstreamFor: (ws: Workspace, text: string) => { url: string | null; text: string; };
  readonly startRequestTask: (input: { text: string; screen?: string; attachmentIds?: string[]; workspaceId?: string; source?: FeedbackInput["source"]; auto?: boolean | { what: string }; }) => Promise<{ task: Task; } | { upstream: { url: string | null; text: string; }; } | { error: string; status: number; }>;
  readonly completeTaskModelFor: (runner?: RunnerId) => TaskModelUse;
  readonly activeStageTask: (workspaceId: string, n: number) => Task | null;
  /** The previous automatic Task a start of this item and stage is held for (stage-start-gate.ts), or null: backlog-next says it before it reads GitHub again. */
  readonly autoHeldOf: (ws: Workspace, item: BacklogItem, action: BacklogAction) => { previousTaskId: string } | null;
  /** `{ held }` comes back only to a start made with `auto`: the button's and the API's never get it. */
  readonly startStage: <A extends true | undefined = undefined>(input: { ws: Workspace; meta: Workspace; item: BacklogItem; action: BacklogAction; resume?: true; processReason?: string; auto?: A; words?: string; extra?: Pick<Parameters<ServerContext["startMetaTask"]>[0], "runner" | "model" | "effort" | "scheduleId" | "shadowRunner"> }) => Promise<{ task: Task } | { active: Task; awaits?: string[] } | { error: string; status: number; held?: true } | (A extends true ? { held: { previousTaskId: string } } : never)>;
  readonly requestStage: (input: StageRequest) => Promise<StageRequested>;
  /** The judgement of a stage start, without starting it (stage-request.ts). */
  readonly stageRefusal: (input: { ws: Workspace; item: BacklogItem; action: BacklogAction | "advance" }) => StageChoice;
  readonly workspaceRefusal: (ws: Workspace) => { error: string; status: number } | null;
  /** The one Task a start under p4-drive names, or why the PBI cannot be driven (start.ts): the start button and the `alternateDrive` alternation both ask it. */
  readonly driveTaskOf: (ws: Workspace, item: BacklogItem) => { task: number } | { why: string; status: 409 };
  readonly ghLoginRefused: (ws: Workspace) => boolean;
  readonly authStopHeld: (ws: Workspace) => string | null;
  readonly notSettled: (e: unknown) => string;
  readonly activeAs: (t: Task) => string;
  readonly mockupsOf: (id: string) => Artifact[];
  readonly withActive: (b: Backlog) => Backlog;
  /** The open requests and PBIs a Task opened, with their backlog items (created-rows.ts). */
  readonly createdRowsOf: (created: CreatedIssue[]) => CreatedIssueRow[];
  readonly readBacklog: (refresh: boolean) => Promise<Backlog>;
  readonly storedBacklogNow: () => Backlog;
  readonly syncEntry: (ws: Workspace, stored: Pick<StoredBacklog, "fetchedAt" | "syncing" | "error">) => { sync: BacklogSyncInfo; creates: Array<{ localId: string; title: string; state: BacklogSyncState; }>; issues: Array<{ number: number; title: string; url: string; closed: boolean; state: BacklogSyncState; pendingCount: number; conflictCount: number; }>; workspaceId: string; backlog: "switchboard" | "github"; enabling: { total: number; done: number; } | null; repository: string | null; syncing: boolean; syncedAt: number | null; unsent: { base: string; commits: number; local: string; origin: string | null; diverged: boolean; } | null; };
  readonly queuedIssues: () => (e: { workspaceId: string; number: number | null; }) => { state: BacklogIssueData["state"]; title: string; } | null;
  readonly prunedQueue: () => BacklogQueue;
  readonly onQueueSaved: (before: BacklogQueue, after: BacklogQueue) => void;
  readonly failed: (id: string) => { at: number; reason: string; } | null;
  readonly policyEnv: (b: Backlog) => PolicyEnv;
  readonly tieAnswers: (all: Ask[]) => void;
  readonly headMisses: Map<string, NonNullable<Ask["policy"]["previous"]>>;
  /** The heads read at an answer that were not the ones shown, for the permission questions to show (server/ask-grant-heads.ts). */
  readonly shownHeads: ShownHeads;
  readonly currentNotices: (now: number, batches: AskBatch[], asks: Ask[]) => Ask[];
  readonly currentAsks: () => Promise<{ backlog: Backlog; asks: Ask[]; batches: AskBatch[]; }>;
  readonly asksOf: (b: Backlog) => { backlog: Backlog; asks: Ask[]; batches: AskBatch[]; };
  /** The questions as they were last read, the backlog they were read from, and when; unset until something has read them. */
  lastAsks?: { at: number; asks: Ask[]; backlog: Backlog };
  /** What the conductor watches, as of the last look (server/conductor-watch.ts); unset until the first. */
  watch?: KeptWatch & { at: number };
  readonly batchAnswers: BatchAnswers;
  readonly approvalPendingOf: () => (i: BacklogItem) => boolean;
  readonly nowOf: (r: AskAnswerResult) => AskAnswerResult;
  readonly answering: Map<string, Promise<{ status: number; body: object; }>>;
  readonly leaseGate: (task: Task, by: "person" | "daemon") => Promise<void>;
  readonly answerAsk: (id: string, answer: AskAnswer, pre?: { pr: number; facts: PrFacts; } | null, by?: AnswerPolicy | null, batch?: boolean, via?: "screen" | "api", person?: boolean, words?: boolean, seen?: AskAnswerInput["seenHeads"]) => Promise<{ status: number; body: object; }>;
  readonly policyGone: (by: AnswerPolicy | null) => string | null;
  readonly basisLine: (p: AnswerPolicy, subject: PolicySubject | null) => string;
  readonly submitAnswer: (id: string, answer: AskAnswer, policy?: PolicyInput, by?: AnswerPolicy | null, pre?: { pr: number; facts: PrFacts; } | null, batch?: boolean, via?: "screen" | "api", words?: boolean, seen?: AskAnswerInput["seenHeads"]) => Promise<{ status: number; body: object; }>;
  readonly confirmProceeding: (workspaceId: string, shown: readonly string[]) => Promise<{ confirmed: string[]; }>;
  applying: Promise<void>;
  readonly applyPolicies: () => Promise<void>;
  readonly answerWithPolicy: (id: string, answer: AskAnswer, input: PolicyInput) => Promise<{ status: number; body: object; }>;
  readonly answerTask: (id: string, ask: Ask, answer: AskAnswer, by?: AnswerPolicy | null, via?: "screen" | "api", words?: boolean, seen?: AskAnswerInput["seenHeads"]) => Promise<{ status: number; body: object; }>;
  readonly releaseStatus: () => Promise<RescueStatus | { managed: false; error?: string; }>;
  readonly bundleHolds: () => BundleHold[];
  readonly bundlePromotionHold: () => BundleHold | null;
  readonly holdForBundle: (taskId: string, base: string | null, ws: Pick<Workspace, "id" | "kind">) => BundleHold;
  readonly releaseBundle: (taskId: string) => { released: boolean; restored: string[]; };
  readonly requestPromote: (commit: string, expectSha?: string, ifNoRestart?: boolean) => Promise<{ status: number; body: object; }>;
  readonly busyTasks: () => number;
  readonly drainBusy: () => number;
  readonly drainView: () => DrainView;
  promotionHold: PromotionHold | null;
  heldSince: { tag: string; at: number } | null;
  promotionAsked: { tag: string; sha: string; at: number; by: "check" | "backlog-next" | "idle"; error?: string } | null;
  /** The update the person pressed (`確かめて更新する`), in memory only: it carries the pressed tag through its check to the promotion, and says why it stopped (`stopped`: the check ended in a concern or could not be made). */
  updatePressed: { tag: string; sha: string; at: number; stopped?: "concern" | "failed" } | null;
  readonly startReleaseReview: (tag: string, sha: string, current: string, source?: string | null) => Promise<string | null>;
  readonly reviewedShaFile: (tag: string) => string;
  readonly reviewedSha: (tag: string) => string | null;
  readonly removeReviewTree: (tag: string) => Promise<void>;
  readonly releaseReviewEnded: (id: string, task: Task) => void;
  readonly latestRelease: (current: string | null, source?: string | null) => Promise<{ tag: string; sha: string; ahead: number | null; newer: boolean; } | null>;
  readonly reviewStartFailed: Map<string, { at: number; reason: string; }>;
  readonly REVIEW_RETRY_MS: number;
  sourceLatest: { source: string; at: number; value: { tag: string; sha: string; newer: boolean } | null } | null;
  readonly latestOfSource: (source: string) => Promise<{ tag: string; sha: string; newer: boolean; } | null>;
  readonly releaseReviewFor: (r: { tag: string; sha: string; }) => ReleaseReview | null;
  readonly releaseCheckOf: (origin: ReleaseOrigin, latest: { tag: string; sha: string; }) => ReleaseCheck;
  rechecking: boolean;
  readonly promotionFirst: (meta: Workspace, { report, by }: { report: boolean; by: "check" | "backlog-next" | "idle"; }) => Promise<string | null>;
  releaseKnown: { current: string; of: Map<string, boolean> } | null;
  readonly storedBacklogReleased: (ws: Workspace) => Promise<StoredBacklog>;
  /** One PBI's list row and what its page reads of it (`GET /api/backlog/:number?row=1`). */
  readonly issueRow: (ws: Workspace, number: number) => Promise<BacklogIssueRow>;
  /** Whether the running version contains a commit (null = cannot tell): what a promotion wait is judged by. */
  readonly releasedOf: (sha: string) => Promise<boolean | null>;
  /** Resume the stops whose wait is over without an import or a job saying so (a date that passed, a promotion the running version contains). */
  readonly resumeDueWaits: (now?: number) => Promise<string[]>;
  /** The ask of the newest tag under way. `whenIdle`: `promoteWhenIdle` already waits for it. */
  promotionAsking: { asking: Promise<string | null>; report: boolean; whenIdle?: boolean } | null;
  readonly askPromotion: (by: "check" | "backlog-next" | "idle") => Promise<string | null>;
  readonly promoteWhenIdle: () => void;
  readonly itemsToAdvance: (ws: Workspace, say: (line: string) => void) => Promise<BacklogItem[]>;
  readonly leftLines: (items: BacklogItem[], slot: Slot, flow?: FlowLimit, hold?: AllocationHold) => string[];
  readonly readAllocation: () => Omit<BacklogAllocation, "flowLimit">;
  readonly readFlowLimit: () => Promise<BacklogAllocation["flowLimit"]>;
  readonly startNext: (scheduleId: string, only?: { workspaceId: string; numbers: number[]; }) => Promise<BacklogNextResult>;
  readonly scanSecrets: (s: { id: string; title: string; }, cursors: ScanCursors) => Promise<{ lines: string[]; summary: ScanSummary; cursors: ScanCursors; } | { lines: string[]; summary: { repos: number; hits: number; failed: number; }; }>;
  readonly approvalWindow: () => Promise<string>;
  readonly scheduler: Scheduler;
  readonly QUEUE_ACTIONS: BacklogAction[];
  readonly resumeUnblocked: (wsId: string) => Promise<void>;
  queueRun: Promise<void> | null;
  queueAgain: boolean;
  readonly startFromQueue: (reason: "enabled" | "saved" | "task-end" | "judged" | "job-end" | "import" | "boot") => Promise<void>;
  readonly queueKey: (workspaceId: string, n: number) => string;
  readonly queueRunning: (queue: BacklogQueue) => number;
  readonly queueRunningIn: (queue: BacklogQueue, workspaceId: string) => number;
  readonly usageHeld: (action: BacklogAction) => string;
  readonly queueOnce: (reason: string) => Promise<void>;
  readonly queueTaskEnded: (_id: string, task: Task) => void;
  readonly queueTaskFreed: (taskId: string, reason: "judged" | "job-end") => void;
  readonly resumer: RateLimitResumer;
  readonly jobDeps: JobDeps;
  readonly startDrive: (input: DriveInput) => DriveStarted;
  readonly driveOf: (taskId: string) => boolean;
  readonly advanceDrive: (job: Job) => Promise<void>;
  wsCount: number;
  readonly cookieSockets: Set<ServerWebSocket<WsData>>;
  readonly recheckTimer: NodeJS.Timeout;
  uplinkBusy: boolean;
  readonly uplinkRound: () => Promise<void>;
  readonly uplinkTimer: NodeJS.Timeout | null;
  leaseBusy: boolean;
  leaseTicks: number;
  readonly leaseRound: () => Promise<void>;
  readonly stopForLostLease: (taskId: string, lost: { pbi: number; why: "taken" | "expired" }, turnEnded?: boolean) => Promise<void>;
  readonly leaseTurnEnded: (taskId: string) => Promise<void>;
  readonly leaseWanted: (workspaceId: string, pbi: number) => Task | null;
  readonly returnLease: (task: Task) => Promise<void>;
  readonly leaseTimer: NodeJS.Timeout | null;
  lastCheck: string | null | undefined;
  promotionTimer: ReturnType<typeof setTimeout> | null;
  nextPromotionCheckAt: number | null;
  readonly armPromotionCheck: () => void;
  cliUpdate: CliUpdateRuntime;
  readonly armCliUpdateCheck: () => void;
  readonly checkCliUpdates: () => Promise<void>;
  readonly swapWhenIdle: () => void;
  readonly cliUpdateState: () => CliUpdateState;
  readonly requestCliRollback: (runner: CliUpdateRunner) => Promise<{ status: number; body: CliRollbackResult }>;
  readonly nextWakeAt: () => number | null;
  readonly hostIdle: HostIdle | null;
  readonly idleInput: (now?: number) => IdleInput;
  readonly dockerdIdle: DockerdIdle | null;
  readonly afterTimer: NodeJS.Timeout | null;
  readonly autoInvestigateTimer: NodeJS.Timeout | null;
  /** The usage-log scan's timer (server/usage-log.ts); null where the daemon decides nothing. */
  readonly usageLogTimer: NodeJS.Timeout | null;
  waitsChecking: boolean;
  readonly waitTimer: NodeJS.Timeout;
  readonly stopWorktreeSweep: (() => void) | null;
  readonly stopSettleSweep: (() => void) | null;
  /** Stops the daily shrink of the sent backlog operations (backlog-read.ts startSentShrink). */
  readonly stopSentShrink: (() => void) | null;
  readonly isMeta: (t: { workspaceId: string | null; }) => boolean;
  readonly selfDevOn: (t: { workspaceId: string | null; }) => boolean;
  restarting: boolean;
  readonly judgeStop: AbortController;
  /** The Task whose summary is being made (at most one in the daemon). */
  summarizing: string | null;
  /** Tool calls seen per Task since its summary was last started: the count `overview.everyToolCalls` is measured against. */
  summaryCalls: Map<string, number>;
  /** Tasks whose entrance came while another summary ran: each is made once the running one ends. */
  summaryWaiting: Set<string>;
  readonly summarizeNow: (taskId: string, opts?: { force?: boolean }) => Promise<SummaryRun>;
  lastJudgingAt: number;
  readonly judgeReply: (taskId: string, t: Task, lastReply: string, at: number) => void;
  readonly titling: Set<string>;
  readonly rubric: { id: string; version: number; criteria: { id: string; title: string; anchors: { "1": string; "3": string; "5": string; }; }[]; };
  /** The kit's skills as read when the daemon started (`loadTrustedSkills`): what the rubric judge is shown of a skill a request names. */
  readonly trustedSkills: ReadonlyMap<string, string>;
  rubricSeqNext: number;
  readonly rubricSeq: Map<string, number>;
  readonly judgeEvals: (taskId: string, t: Task) => void;
  readonly catchUpWithShadow: (taskId: string) => void;
  readonly askRescue: (path: string, init?: RequestInit) => Promise<Response>;
  readonly git: (args: string[]) => Promise<string>;
  readonly json: (data: unknown, status?: number) => Response;
  readonly bad: (message: string, status?: number) => Response;
  readonly artifactResult: (f: () => Response) => Response;
  readonly issueRef: (p: string) => number | string;
  readonly UPSTREAM_FAILED: 424;
  readonly WEBHOOK_MAX_BYTES: number;
  readonly readCapped: (req: Request, max: number) => Promise<Uint8Array | null>;
  readonly runningTasksIn: (ws: Workspace) => number;
  readonly readJson: <T>(req: Request, parse: (x: unknown) => T) => Promise<T>;
  readonly recentRefusal: (req: Request, session: string | undefined) => Response | null;
  readonly recentCheck: (req: Request, srv: Peer) => Promise<Response | null>;
  readonly strong: (fn: AnyHandler) => AnyHandler;
  readonly humanCheck: (req: Request, srv: Peer) => Promise<Response | null>;
  readonly screenLook: (req: Request, srv: Peer) => Promise<boolean>;
  readonly dangerMode: (runner: string, mode: string | undefined) => boolean;
  readonly viaEdge: (req: Request, srv: Peer) => boolean;
  readonly notViaEdge: () => Response;
  readonly notAllowedHost: () => Response;
  readonly clientOf: (req: Request, srv: Peer) => string | undefined;
  readonly failures: { limited(key: string): boolean; failed(key: string): void; };
  readonly limitKeyOf: (req: Request, srv: Peer) => string | undefined;
  readonly refused: (req: Request, srv: Peer, res: Response) => Response;
  readonly limitedGuard: (h: AnyHandler | Record<string, AnyHandler>) => AnyHandler | Record<string, AnyHandler>;
  readonly logOp: (req: Request, srv: Peer, op: string, extra?: { task?: string; detail?: unknown; }, from?: string | undefined) => void;
  /** The runner for GitHub as given (`opts.gh`, which `startServer` fills with `noGh` when it is given none), without the measuring that `opts.gh` has from setupGithubCalls on: BacklogSync measures through `githubCalls.sink` itself. */
  readonly ghRaw: GhRunner;
  readonly githubCalls: GithubCallLog;
  /** The one place the daemon's GitHub waits (a limit, an outage) live; `opts.gh` and `ghRaw` are the runner it wrapped. */
  readonly githubGate: GithubGate;
  apiRequests: ApiRequestRow[];
  apiRequestsFailed: boolean;
  readonly flushApiRequests: () => void;
  readonly apiRequestsTimer: NodeJS.Timeout;
  stopped: boolean;
  readonly snapshotting: Set<string>;
  readonly snapshotAgain: Set<string>;
  /** The read of a person's free-form reply for a merge consent that is still running, by Task id (`noteConsent`); the check in front of `gh` waits for it. */
  readonly pendingConsent: Map<string, Promise<void>>;
  readonly snapshotEvents: Map<string, { seq: number; events: EventEnvelope[]; }>;
  readonly snapshotTaskDiff: (taskId: string) => Promise<void>;
  readonly snapshotTimer: NodeJS.Timeout;
  readonly logged: (route: string | null, h: AnyHandler | Record<string, AnyHandler>) => AnyHandler | Record<string, AnyHandler>;
  readonly entryGuard: (h: AnyHandler | Record<string, AnyHandler>) => AnyHandler | Record<string, AnyHandler>;
  readonly originRepoOf: (dir: string) => string | null;
  readonly grantHeadOf: (task: { workspaceId?: string | null; cwd: string }, repo: string, target: number) => Promise<string | null>;
  readonly grantSource: (req: Request, srv: Peer, sender?: string) => Promise<{ sender?: string; via: "screen" | "api" }>;
  readonly noteMergeGrant: (taskId: string, text: string, from?: { sender?: string; source?: string; via?: "screen" | "api"; taskWrote?: boolean; heads?: GrantHeads; read?: { said: string; asked: string; full?: string }; parts?: string[] }) => Promise<void>;
  readonly grantRecorder: (taskId: string, text: string, from: { sender?: string; source?: string; via?: "screen" | "api"; taskWrote?: boolean; heads: GrantHeads; shown?: GrantHeads; read?: { said: string; asked: string; full?: string }; parts?: string[] }) => () => void;
  readonly relayedGrants: (from: string, task: Task, text: string) => Promise<{ refused: string } | { record: () => void } | null>;
  readonly ownGrantRepos: (ws: { id: string } | null, cwd: string) => string[];
  readonly answerGrantHeads: (ws: { id: string; path: string }, text: string, checked?: GrantHeads, parts?: string[]) => Promise<GrantHeads>;
  readonly grantPrs: (at: { workspaceId?: string | null; cwd: string }, texts: string[]) => Map<string, { repo: string; target: number }>;
  readonly pendingGrantHeads: (ws: { id: string; path: string }, text: string, checked?: GrantHeads, parts?: string[]) => GrantHeads;
  readonly taskGrantHeads: (task: { workspaceId?: string | null; cwd: string }, text: string, parts?: string[]) => Promise<GrantHeads>;
  readonly guard: (h: AnyHandler | Record<string, AnyHandler>) => AnyHandler | Record<string, AnyHandler>;
  readonly opsLoadSampler: OpsLoadSampler | null;
  runId: number | null;
  firstPass: boolean;
  readonly guardAll: <T extends Routes>(routes: T) => T;
  readonly reloadRelease: () => string | null;
  readonly stopAll: (cleanExit?: CleanExit) => Promise<void>;
  readonly performRestart: (argv: string[], supervised: boolean, force: boolean) => Promise<void>;
}

/** The same value while startServer fills it in. */
export type ServerContextInit = { -readonly [K in keyof ServerContext]: ServerContext[K] };
