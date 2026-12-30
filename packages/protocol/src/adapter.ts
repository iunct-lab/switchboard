import type { AgentEvent, PermissionDecision, RunnerId } from "./events.ts";
import type { ModelOption, PermissionModeOption, RunnerCommand, RunnerLogin, LoginKind } from "./model/runner.ts";
import type { ExecutionMode } from "./model/shared.ts";
import type { Attachment } from "./model/task.ts";
import type { UsageLogReader } from "./model/usage-log.ts";

/** One MCP server as Claude Code's `mcpServers` holds it (stdio: command/args/env; http / sse: url/headers). */
export interface McpServerConfig {
  type?: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

/** A model id read by its runner's adapter. */
export interface ModelReading {
  /** The id without its region / vendor prefix (`global.`, `jp.`, `anthropic.`, `openai.`) and trailing mark (`[1m]`). */
  name: string;
  /** The id was written in its Amazon Bedrock form (it had the vendor prefix). */
  bedrock: boolean;
}

export interface StartOptions {
  executionMode?: ExecutionMode;
  cwd: string;
  /** Directories the task is allowed to touch. cwd is always included. */
  scope: string[];
  prompt: string;
  model?: string;
  /** Run on Amazon Bedrock in this region. Set only when the user chose it in the settings; the adapter turns it into its CLI's own variables. */
  bedrock?: { region: string };
  /**
   * The daemon's loopback endpoint for this Task's OpenTelemetry logs and the token it checks
   * (docs/design/claude-otel.md). Claude Code sends its `tool_decision` events there; other runners ignore it.
   */
  otel?: { endpoint: string; token: string };
  /** true = do not stop the runner CLI's own telemetry (Settings `outbound.runnerTelemetry`). Unset = the adapter stops it. */
  runnerTelemetry?: boolean;
  /** Runner-native permission mode (one of RunnerAdapter.permissionModes). Unset = the adapter's default. */
  permissionMode?: string;
  /** Runner-native thinking effort (one of RunnerAdapter.efforts). Unset = the CLI's own default. */
  effort?: string;
  /** Thinking effort of the subagents the runner starts. Unset = same as the task. */
  subagentEffort?: string;
  /** Model of the subagents the runner starts. Unset = same as the task. */
  subagentModel?: string;
  /** One subagent definition usable in this session, which the prompt names; `model` is the full id as written. The adapter hands it to its CLI at every start and resume. Unset = nothing is added. */
  taskAgent?: { name: string; description: string; prompt: string; model: string };
  /** Resume a previous runner session (runner-native id). */
  resumeSessionId?: string;
  /**
   * The id a new session is to have, chosen by the daemon before the start, so that it knows whose the session is even
   * if it dies before the runner's first event. Not passed with `resumeSessionId` or `fork`, and only to an adapter with
   * `takesSessionId`.
   */
  sessionId?: string;
  /**
   * Fork instead of continuing: start a new session holding `resumeSessionId`'s conversation up to and including
   * `turn` (`session.end.turn`). The source session is left as it is. Only on adapters with `forks`.
   */
  fork?: { turn: string };
  /**
   * `false` = the runner keeps no record of the session on disk: a one-off turn that is never resumed, such as
   * the daemon's judge and suggestion turns. Claude Code gets `--no-session-persistence` (not with `resumeSessionId`,
   * which needs the session file) and also has its commit and PR attribution instruction switched off; other runners ignore it. Unset = saved as before.
   */
  persistSession?: boolean;
  /**
   * Sent to the runner ahead of the first prompt but not shown as the user's message: the daemon's recap of the
   * task when the session to resume is not on this machine.
   */
  preamble?: string;
  /**
   * The first prompt was not typed by the person (another task's or the daemon's text): the runner gets it marked as
   * synthetic (Claude's `isSynthetic`). Unset = as typed by the person. Other runners ignore it.
   */
  synthetic?: boolean;
  /**
   * Variables added to the runner's process, over the ones it inherits: the PATH that puts the check in front of
   * `gh` (docs/design/secret-guard.md).
   */
  env?: Record<string, string>;
  /**
   * Commands to run before each shell command (absolute paths, quoted for the shell). Each gets the runner's hook input
   * on its standard input; exit 2 stops the command (docs/design/shared-tmp-guard.md). Claude Code makes them
   * PreToolUse hooks for Bash. Codex has no hook it can trust without a record in ~/.codex, so it uses `privateTmp`.
   */
  guards?: string[];
  /**
   * Claude Code permission rules (`permissions.allow`) for the operations the skills ask for: the merge through the
   * merge gate, resolving a review thread, the merge gate's marks, editing the skills in the working tree. Claude Code puts
   * them in the same `--settings` as `guards`; Codex does not read them.
   */
  allow?: string[];
  /**
   * A directory only this task writes under: the task's own temp area. Codex (which cannot run `guards`) makes it
   * TMPDIR and a writable root and closes the rest of /tmp, so a fixed name there fails with a read-only error and
   * cannot meet another session's files. Claude Code makes it TMPDIR only (its `guards` stay). The daemon creates it
   * at each start and keeps it after the task ends (a reply continues the task with its files); its sweep at startup
   * removes those of tasks that ended days ago.
   */
  privateTmp?: string;
  /**
   * Files attached to the first prompt. Their paths are already in `prompt`; an adapter whose runner cannot
   * reach the paths (an ADK app in its container) sends the contents along. Others ignore it.
   */
  attachments?: Attachment[];
  /**
   * Where files the runner makes may be written: the task's attachment directory. An adapter whose runner
   * hands files back (an ADK app's artifacts) writes them here and emits `artifact(file)`; the daemon registers each as an
   * attachment. Unset = the daemon has no attachment store.
   */
  attachmentDir?: string;
  /**
   * The MCP servers Switchboard hands the task, and only those: Claude Code reads no other MCP configuration
   * (`--strict-mcp-config`), so the user-wide ones in ~/.claude.json are not started per task. Other runners
   * ignore it.
   */
  mcpServers?: Record<string, McpServerConfig>;
}

export interface RunnerSession {
  /**
   * Send a follow-up user turn. `attachments`: as in StartOptions, for this turn. `opts.synthetic`: the text is not
   * the person's (as StartOptions.synthetic), for this turn. Unset = as typed by the person.
   */
  send(text: string, attachments?: Attachment[], opts?: { synthetic?: boolean }): void;
  /** Answer a pending permission.ask. `by` says who decided (default user; the daemon passes "rule" for auto-allows). */
  respondPermission(id: string, decision: PermissionDecision, reason?: string, by?: "user" | "rule"): void;
  /**
   * Switch the permission mode of the live session. Claude applies it at once (`set_permission_mode`) and
   * resolves once the runner confirmed (rejects if it refused), Codex from the next turn (`turn/start` overrides).
   * Adapters that cannot switch a live process omit it; the daemon then releases the idle process so the next turn
   * resumes with the new mode.
   */
  setPermissionMode?(mode: string): void | Promise<void>;
  /** Interrupt and stop the runner process. Emits session.end(aborted) only if a turn was in flight. */
  abort(): Promise<void>;
  /**
   * Release an idle runner process without treating it as an abort: the task keeps its status and can be
   * continued later with `resumeSessionId`. Adapters end stdin and kill after `graceMs` (default a few seconds;
   * 0 = kill immediately, used at daemon shutdown).
   */
  close(opts?: { graceMs?: number }): Promise<void>;
  /** Resolves with the process exit code when the runner exits. */
  readonly exited: Promise<number | null>;
}

export interface RunnerDetection {
  available: boolean;
  version?: string;
  path?: string;
  note?: string;
  /**
   * Whether the runner's own login is usable, judged from the runner's own status command. Switchboard never
   * reads the credential files. Absent = the runner has no such login (a runner added in Settings, such as an ADK app).
   */
  login?: RunnerLogin;
  /** Which login it is while `login` is `ok`. */
  loginKind?: LoginKind;
  /** `cli` = the CLI's own settings put the runner on Amazon Bedrock (`loginKind` is then `bedrock`). */
  bedrockFrom?: "cli";
  /** When the login runs out, epoch ms; absent = not known. */
  loginExpiresAt?: number;
  /** What to type in a terminal tab to log in again. */
  loginHint?: string;
}

/**
 * A RunnerAdapter wraps one agent CLI/API and speaks AgentEvent.
 * Adapters must be optional: the daemon boots with any subset installed.
 */
export interface RunnerAdapter {
  readonly id: RunnerId;
  /** The name to show when it is not the id's own (a custom runner's label, docs/design/custom-adapter.md). */
  readonly label?: string;
  /** Permission modes this runner offers, in display order. Omit / empty when the runner has no such knob (a runner added in Settings, such as an ADK app). */
  readonly permissionModes?: PermissionModeOption[];
  /** Mode used when StartOptions.permissionMode is unset — the same one the runner's own terminal starts in. */
  readonly defaultPermissionMode?: string;
  /** Models this runner offers, in display order. Omit / empty when the runner picks its model itself (a runner added in Settings, such as an ADK app). */
  readonly models?: ModelOption[];
  /**
   * One model by its Amazon Bedrock id, or null when it has none there. Having this = the runner can be switched to
   * Bedrock. The daemon maps the model list it shows (saved, else `models`) through it while on Bedrock.
   */
  readonly bedrockModel?: (m: ModelOption) => ModelOption | null;
  /**
   * Reads a model id this runner takes: the one place that knows its spelling. A runner without it is read by the
   * daemon as the id itself (`bedrock: false`, no alias).
   */
  readonly readModel?: (id: string) => ModelReading;
  /** Thinking efforts this runner offers, in display order. Omit / empty when the runner decides itself (a runner added in Settings, such as an ADK app). */
  readonly efforts?: ModelOption[];
  /** A new session can be given its id by the one who starts it (`StartOptions.sessionId`). Omit when the runner chooses it itself. */
  readonly takesSessionId?: boolean;
  /** The runner can start from a past turn (`StartOptions.fork`). Omit when it cannot (a runner added in Settings, such as an ADK app). */
  readonly forks?: boolean;
  /** The oldest CLI version `forks` was recorded on: compare with `RunnerDetection.version`. */
  readonly forkMinVersion?: string;
  /**
   * The model the CLI uses when StartOptions.model is unset — the user's own CLI setting, read on every call so a
   * change there shows up without a restart. Undefined = not set / not readable.
   */
  cliDefaultModel?(): string | undefined;
  detect(): Promise<RunnerDetection>;
  start(opts: StartOptions, emit: (ev: AgentEvent) => void): RunnerSession;
  /**
   * Whether the runner's own record of a session is on this machine, so `resumeSessionId` can continue it. False =
   * the task came from another machine without it, or the session ended before the record held a conversation; the
   * daemon then starts a new session with a recap. Omit when
   * the runner keeps its sessions elsewhere (a runner added in Settings, such as an ADK app).
   */
  hasSession?(sessionId: string): boolean;
  /**
   * The commands and skills this runner offers in `cwd`, for the "/" list. Reading them does not call the model.
   * Omit when the runner has no such list (ADK, AG-UI). A failure (it does not start, not logged in, no answer in
   * time) rejects; the caller shows the reason and does not keep it.
   */
  listCommands?(cwd: string): Promise<RunnerCommand[]>;
  /**
   * The runner's own login command, after its executable: the daemon runs it and relays the URL / device code
   * it prints to the screen, so nobody opens a terminal. Omit when the runner has no login of its own (a runner added in Settings, such as an ADK app).
   */
  readonly loginArgs?: string[];
  /** The same login with an Anthropic Console account instead of a Claude account (claude: `--console`); the screen offers it as a second button. */
  readonly loginApiArgs?: string[];
  /** The runner's own logout command, after its executable: the screen logs out first, then picks a login again. */
  readonly logoutArgs?: string[];
  /** Hosts the login URL may be on: another URL the CLI prints first (an update notice) is not relayed. */
  readonly loginHosts?: string[];
  /**
   * Reads the runner's own session records for the API responses it wrote there, so the core can count a usage that
   * no Switchboard path wrote. Omit when the runner keeps no such record the core can read (a runner added in Settings).
   */
  readonly usageLog?: UsageLogReader;
}

/**
 * What an adapter answers its runner's question tool with at once: the questions are on the person's screen, so the
 * model ends the turn and the answers come as the next user message. Both runners ended cleanly on this (2026-10-29).
 */
export const QUESTION_DEFERRED_REPLY =
  "The questions have been recorded and shown to the user. Do not answer them yourself, and do not continue the work or call any more tools: end your turn now with one short line. The user's answers will arrive in the next user message.";
