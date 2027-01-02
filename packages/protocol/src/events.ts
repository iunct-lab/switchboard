import { z } from "zod";
import { ConductOp } from "./model/conductor.ts";
import { BacklogAction } from "./model/shared.ts";

/** A proposal of a patrol, by the record that holds it: the event number of its `conduct.patrol` on the conductor's Task, and its place in `proposals`. */
export const ConductProposalRef = z.object({ seq: z.number().int().nonnegative(), index: z.number().int().nonnegative() });
export type ConductProposalRef = z.infer<typeof ConductProposalRef>;

/** The id of a connection the person added in Settings (an ADK server): `custom:<name>`. */
export const CustomRunnerId = z.templateLiteral(["custom:", z.string()]).refine((id) => /^custom:[a-z0-9][a-z0-9-]{0,31}$/.test(id), "custom:<name> with a-z, 0-9 and -");
/** Which runner produced a session. Adapters are plugins; any subset may be installed. */
export const RunnerId = z.union([z.enum(["claude", "codex"]), CustomRunnerId]);
export type RunnerId = z.infer<typeof RunnerId>;

export const PermissionKind = z.enum(["exec", "write", "network", "other"]);
export type PermissionKind = z.infer<typeof PermissionKind>;

export const PermissionDecision = z.enum(["allow", "deny"]);
export type PermissionDecision = z.infer<typeof PermissionDecision>;


/** Which Knowledge approval rule matched a permission.ask. */
export const ApprovalRuleMatch = z.object({
  /** Knowledge path of the document, e.g. rules/sample.md */
  source: z.string(),
  pattern: z.string(),
  mode: z.enum(["confirm", "allow"]),
  /** The path or command the pattern matched. */
  subject: z.string(),
});
export type ApprovalRuleMatch = z.infer<typeof ApprovalRuleMatch>;

/**
 * Why work stopped, as a code — never read from free text. `transient` = a network drop / timeout / HTTP 502·503·504;
 * `auth` / `permission` / `input` are never retried; `decision` = waiting on the person's answer; `depends` = waiting on
 * another Issue / PR; `disk-full` = waiting for space, never retried; `unknown` = nothing said why (never joined with a stop whose evidence differs).
 */
export const StopReasonCode = z.enum(["usage-limit", "github-limit", "transient", "auth", "permission", "input", "decision", "depends", "disk-full", "unknown"]);
export type StopReasonCode = z.infer<typeof StopReasonCode>;

/** waiting = for a condition to change; retrying = a bounded retry is planned / running; exhausted = retries used up; resolved = went on. */
export const StopState = z.enum(["waiting", "retrying", "exhausted", "resolved"]);
export type StopState = z.infer<typeof StopState>;

const clip = (n: number) => z.string().transform((s) => s.slice(0, n));

/** One thing a stop waits on: `key` names it (`pr#12`, `resetsAt`), `value` is how it stands, `met` = it no longer holds the work back. */
export const StopCondition = z.object({ key: clip(200), value: clip(200), met: z.boolean() });
export type StopCondition = z.infer<typeof StopCondition>;

/**
 * One stop of a piece of work, recorded by the daemon as `stop.record`. Same work + op + target + reason = the same
 * series. `work`: the Issue it is for (workspace + number) or, with none, the task. `evidence` is a short reason in words
 * — never a credential or a command's raw output. `answer` = the person's answer this stop took (`seq:<n>` of
 * a permission.resolved / send, or an Issue comment URL): a stop reported again keeps its own (read as an answer only to the grant it said
 * then); only a new stop takes the newest answer of the same place, from a stop of the Task that it marked and that said
 * the same grant. `actions` = what was done about it (retries, with their result).
 * Over-long text and lists are cut rather than refused, so a stop is never lost to its own length.
 */
export const StopRecord = z.object({
  /** Never cut: it tells an update of a stop from a new one. */
  id: z.string().max(200),
  work: z.object({ workspaceId: z.string().nullable(), issue: z.number().int().positive().nullable(), taskId: z.string(), scheduleId: z.string().nullable().optional() }),
  op: clip(100),
  target: clip(200).default(""),
  reason: StopReasonCode.catch("unknown").default("unknown"),
  evidence: clip(300).default(""),
  /** Whether running it again is known to be harmless: read-only, or it failed before it did anything. unknown = never retried by itself. */
  safety: z.enum(["read-only", "before-effect", "unknown"]).catch("unknown").default("unknown"),
  conditions: z.array(StopCondition).transform((a) => a.slice(-20)).default([]),
  answer: z.object({ ref: clip(300), at: z.number() }).nullable().default(null),
  actions: z.array(z.object({ attempt: z.number().int(), at: z.number().default(0), what: clip(200), ok: z.boolean().nullable() })).transform((a) => a.slice(-20)).default([]),
  state: StopState.catch("waiting").default("waiting"),
  /**
   * A permission stop's grant: one or more sentences, one to a line (a list of strings is read as the lines of one), each allowing only a refused operation — every grant
   * the same work needs (each PR of a stack), listed in full. Sent as the person's reply, as one message, when they choose to. Never a secret.
   */
  grant: z.preprocess((v) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? v.join("\n") : v), clip(2000).nullable().optional()),
  at: z.number(),
});
export type StopRecord = z.infer<typeof StopRecord>;

/**
 * One question of a runner's question tool (Claude's AskUserQuestion, Codex's requestUserInput). `options` empty =
 * the question takes free text; `multiSelect` = more than one option may be chosen.
 */
export const AskQuestion = z.object({
  header: z.string().nullable(),
  question: z.string(),
  options: z.array(z.object({ label: z.string(), description: z.string().nullable() })),
  multiSelect: z.boolean(),
});
export type AskQuestion = z.infer<typeof AskQuestion>;

/**
 * AgentEvent — the one event vocabulary every adapter normalizes into.
 * Everything above the adapter layer (store, ledger, UI) only knows this.
 */
export const AgentEvent = z.discriminatedUnion("t", [
  z.object({ t: z.literal("cloud.session.created"), id: z.string(), url: z.string() }),
  z.object({
    t: z.literal("session.start"),
    runner: RunnerId,
    runnerSessionId: z.string().optional(),
    cwd: z.string(),
    model: z.string().optional(),
    permissionMode: z.string().optional(),
    /** core が付ける、そのプロセスを起動した思考の深さ。"" = CLI 既定 */
    effort: z.string().optional(),
    runnerVersion: z.string().optional(),
  }),
  z.object({ t: z.literal("status"), text: z.string() }),
  /**
   * What became of one operation the conductor asked for (model/conductor.ts), recorded by the daemon on the conductor's
   * Task and never emitted by an adapter. `op` null = its fence could not be read. `taskId` / `askId` / `workspaceId` are
   * what the screen links to.
   */
  z.object({
    t: z.literal("conduct.result"),
    op: z.enum(["answer", "request", "stage", "start", "send", "notify", "show"]).nullable(),
    ok: z.boolean(),
    text: z.string(),
    workspaceId: z.string().optional(),
    taskId: z.string().optional(),
    askId: z.string().optional(),
    /** The questions the screen draws under this result, each with the choice to show as chosen (its whole line). Records no answer. */
    shows: z.array(z.object({ askId: z.string(), choice: z.string().optional() })).optional(),
    /** Set on the result of a proposal the person pressed: which one. */
    proposal: ConductProposalRef.optional(),
    /** A refused stage of a proposal that another stage of the same Issue can start: the proposal that replaces it, pressed as `{ seq: this event, index: 0 }`. */
    next: ConductOp.optional(),
    /** What the person can do next, when the refused proposal has no `next`: a sentence the app wrote. */
    todo: z.string().optional(),
    /** A pressed proposal the judgement passed before the press and the start still refused: the Issue's or Task's change after this counts. */
    atStart: z.boolean().optional(),
  }),
  /**
   * The conductor's conversation was parted here: a new session took over (`by: "app"`), or the person started a new topic
   * (`by: "person"`). `exchanges` is how many of the last exchanges the new session was actually handed (`person`: none).
   * Recorded by the daemon on the conductor's Task; never emitted by an adapter, and no turn is started for it.
   */
  z.object({ t: z.literal("conduct.cut"), by: z.enum(["app", "person"]), exchanges: z.number() }),
  /**
   * A PBI came to its end (closed, or built and only checked after the merge), put together by the daemon from the stored
   * records and recorded on the conductor's Task; never emitted by an adapter, and no turn is started for it. What the
   * records do not hold is left empty, never guessed. Every text is as an Issue wrote it: drawn as plain text.
   */
  z.object({
    t: z.literal("conduct.report"),
    workspaceId: z.string(),
    workspaceName: z.string(),
    /** `id`: its record's first id (`BacklogRecord.firstId`), the same whatever number it has later. */
    pbi: z.object({ id: z.string(), number: z.number(), title: z.string(), url: z.string() }),
    state: z.enum(["closed", "checking"]),
    /** When the PBI closed, or for one being checked its last Task (epoch ms). */
    endedAt: z.number(),
    /** The ids (as `pbi.id`) of its Tasks closed by then: the PBI is reported again only once another one is closed. */
    tasks: z.array(z.string()),
    /**
     * The Switchboard Tasks that worked on it (not `tasks`, which are Issues): first those that asked for the local CI or
     * the merge verdict of a merged pull request (`pull`, the newest one), then the newest stage Task of each stage (`action`).
     */
    workedBy: z.array(z.object({ taskId: z.string(), pull: z.number().nullable(), action: BacklogAction.nullable() })),
    /** Its Tasks, each with the merged pull requests and the merged local changes that closed it. */
    changed: z.array(z.object({ title: z.string(), pulls: z.array(z.number()), changes: z.array(z.number()) })),
    /** The acceptance criteria: how many are checked, and their sentences. */
    checked: z.object({ done: z.number(), total: z.number(), items: z.array(z.object({ text: z.string(), ok: z.boolean() })) }),
    /** What is left for the person to look at: the unchecked criteria by kind, and what the result says was left. */
    look: z.array(z.object({ kind: z.enum(["confirm", "after-merge", "unchecked", "left"]), text: z.string() })),
    /** `url`: of one that is a URL, opened as it is; null = one the app shows. */
    artifacts: z.array(z.object({ id: z.string(), taskId: z.string(), title: z.string(), url: z.string().nullable() })),
    /** The PBI has its `## 結果` section. */
    hasResult: z.boolean(),
  }),
  /**
   * A Task the conductor started or told came to its end, recorded by the daemon on the conductor's Task; never emitted by an
   * adapter, and no turn is started for it. `taskId` is a Switchboard Task's id (as in `conduct.result`). `text` is the head of
   * that Task's last reply (may be empty), written by another Task: drawn as plain text, never read for an operation or a permission.
   */
  z.object({
    t: z.literal("conduct.return"),
    taskId: z.string(),
    title: z.string(),
    workspaceId: z.string().optional(),
    status: z.enum(["ok", "error", "aborted"]),
    /** It stopped waiting for the person's answer. */
    asks: z.boolean(),
    text: z.string(),
    /** There is more of the reply in the Task. */
    cut: z.boolean(),
    /** When that turn ended (epoch ms). */
    endedAt: z.number(),
  }),
  /**
   * What the conductor wrote at a patrol, a turn the app started by the clock: recorded by the daemon on the conductor's
   * Task, never emitted by an adapter. `proposals` are only kept: nothing runs one by being recorded, and one runs when the person presses its button.
   */
  z.object({
    t: z.literal("conduct.patrol"),
    morning: z.boolean(),
    text: z.string(),
    proposals: z.array(ConductOp),
    /** What the patrol could not offer: an operation that cannot start, what holds it, what the person does, and the questions of theirs that answer it. Absent when none. */
    blocked: z.array(z.object({ op: ConductOp, why: z.string(), todo: z.string(), askIds: z.array(z.string()) })).optional(),
  }),
  z.object({
    t: z.literal("message.delta"),
    role: z.enum(["assistant", "user"]),
    text: z.string(),
    messageId: z.string().optional(),
  }),
  z.object({
    t: z.literal("tool.call"),
    id: z.string(),
    name: z.string(),
    input: z.unknown().optional(),
    summary: z.string(),
  }),
  z.object({
    t: z.literal("tool.result"),
    id: z.string(),
    ok: z.boolean(),
    summary: z.string(),
  }),
  z.object({
    t: z.literal("permission.ask"),
    id: z.string(),
    kind: PermissionKind,
    tool: z.string(),
    input: z.unknown().optional(),
    detail: z.string(),
    toolUseId: z.string().optional(),
    /** Claude Code's auto-mode classifier stopped the call and asks the user, as at its denial limit; an ordinary block does not ask (docs/design/claude-otel.md). */
    reason: z.literal("classifier").optional(),
    /** Set by the daemon when a Knowledge approval rule matched (confirm → still asked, with the reason shown). */
    rule: ApprovalRuleMatch.optional(),
    /**
     * An MCP tool call's own declaration (Codex): `readOnlyHint` true → "read-only", `destructiveHint` true → "destructive",
     * both false → "write", anything else → "unknown". It is the server's claim, not a guarantee: never a reason to skip the approval.
     */
    mcpHint: z.enum(["read-only", "destructive", "write", "unknown"]).optional(),
  }),
  /**
   * The runner's question tool asked the person. The adapter declines the call at once (QUESTION_DEFERRED_REPLY),
   * so the turn ends; the daemon marks the Task as needing action and the answers come back as one reply (docs/design/asks.md).
   */
  z.object({ t: z.literal("question.ask"), id: z.string(), questions: z.array(AskQuestion) }),
  z.object({
    t: z.literal("permission.resolved"),
    id: z.string(),
    decision: PermissionDecision,
    by: z.enum(["user", "rule", "timeout"]),
    /** The rule that decided, when by = rule. */
    rule: ApprovalRuleMatch.optional(),
  }),
  z.object({
    t: z.literal("usage"),
    /** reported = the runner itself reported cost; turn = per-API-call counters; estimated = we priced it */
    source: z.enum(["reported", "turn", "estimated"]),
    model: z.string().optional(),
    inputTokens: z.number(),
    outputTokens: z.number(),
    cacheReadTokens: z.number(),
    cacheWriteTokens: z.number(),
    /** The part of cacheWriteTokens written to the 1-hour cache (Claude; priced at 2x input, the rest at 1.25x). */
    cacheWrite1hTokens: z.number().optional(),
    costUsd: z.number().optional(),
    /**
     * true = the tokens and costUsd are this runner session's running total for `model` (Claude's `result`),
     * not this turn's: the daemon books the difference from the session's previous total.
     */
    cumulative: z.boolean().optional(),
  }),
  z.object({
    t: z.literal("quota"),
    runner: RunnerId,
    /** e.g. { five_hour: {utilization: 0.16, resetsAt: 1788624600}, seven_day: {...} } */
    windows: z.record(z.string(), z.object({ utilization: z.number(), resetsAt: z.number() })),
    /** The runner's own verdict, as reported (Claude `rate_limit_info.status`: allowed | allowed_warning | rejected …). */
    status: z.string().optional(),
    /** The window the runner names as the binding one (Claude `rateLimitType`, e.g. five_hour) — which reset to wait for. */
    limitType: z.string().optional(),
    /**
     * Which account the report is about, as the adapter names it from what its runner reports about the login: a
     * 16-character hash, never the provider's id ("" = the runner is logged in to no account). A pseudonym: the hash
     * has no salt, so whoever can guess what it was made from can confirm the guess. Absent = the adapter could not
     * tell; the report then counts for the account last named for the runner.
     */
    account: z.string().optional(),
  }),
  z.object({
    t: z.literal("artifact"),
    kind: z.enum(["diff", "file", "doc"]),
    path: z.string(),
    stat: z.string().optional(),
  }),
  /**
   * A file of the task's: one the person attached to the turn that follows, or one the runner made
   * (an ADK runner's artifacts — recorded after the runner's `artifact(file)`). Always recorded by the daemon, never emitted by an
   * adapter. Bytes: GET /api/attachments/:id.
   */
  z.object({
    t: z.literal("attachment"),
    id: z.string(),
    name: z.string(),
    mime: z.string(),
    size: z.number(),
  }),
  /** A stop of the task's work. Always recorded by the daemon, never emitted by an adapter. */
  z.object({ t: z.literal("stop.record"), stop: StopRecord }),
  /** The artifact an agent's `switchboard-artifact` fence registered. Recorded by the daemon, never emitted by an adapter. */
  z.object({ t: z.literal("artifact.saved"), id: z.string(), title: z.string() }),
  /**
   * A heartbeat Claude Code sends every 30 s while a hook runs long: `hook` is the hook event's name (Stop, …), `startedAt` the
   * hook's start in epoch ms when the line says so (the 2.1.332 line only carries the elapsed seconds, so null). Liveness only,
   * not a conversation record.
   */
  z.object({ t: z.literal("hook.progress"), hook: z.string(), startedAt: z.number().nullable() }),
  /**
   * How many background jobs the runner still has (Claude `system/background_tasks_changed`: run_in_background shells,
   * Monitors). A job's notification starts a turn on the runner's own, so the process is not released while any is left.
   */
  z.object({ t: z.literal("background"), count: z.number().int().nonnegative(), jobs: z.array(z.string()).optional() }),
  /**
   * Claude Code's auto-mode classifier decided a tool call without asking: its OpenTelemetry `tool_decision`,
   * received on the daemon's loopback `/otel/:id/v1/logs` (docs/design/claude-otel.md). Recorded by the daemon, never
   * emitted by an adapter. Only these values are kept; the account, the tool's parameters and every other event are dropped.
   */
  z.object({
    t: z.literal("classifier.decision"),
    verdict: z.enum(["allow", "block"]),
    /** The built-in rule a block matched (`classifier_category`); null on allow or when Claude Code left it out. */
    category: z.string().nullable(),
    mode: z.string().nullable(),
    tool: z.string(),
    /** The tool call's id (`tool_use_id`), the same as `tool.call.id`. */
    callId: z.string().nullable(),
  }),
  z.object({
    t: z.literal("session.end"),
    status: z.enum(["ok", "error", "aborted"]),
    summary: z.string().optional(),
    durationMs: z.number().optional(),
    /** The runner's own pointer to this turn, where a fork can start: Claude's transcript uuid, Codex's turn id. */
    turn: z.string().optional(),
  }),
  z.object({ t: z.literal("error"), message: z.string() }),
]);
export type AgentEvent = z.infer<typeof AgentEvent>;

/** Persisted / broadcast wrapper: every event belongs to a task and has a monotonic seq. */
export const EventEnvelope = z.object({
  taskId: z.string(),
  seq: z.number(),
  ts: z.number(),
  ev: AgentEvent,
});
export type EventEnvelope = z.infer<typeof EventEnvelope>;
