import { CloudSession, cloudChildEnv } from "./cloud.ts";
import { closeSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AgentEvent, Attachment, ModelOption, ModelReading, PermissionDecision, PermissionModeOption, RunnerAdapter, RunnerDetection, LoginKind, RunnerLogin, RunnerSession, StartOptions } from "@switchboard/protocol";
import { QUESTION_DEFERRED_REPLY } from "@switchboard/protocol";
import { listClaudeCommands } from "./commands.ts";
import { claudeUsageLog } from "./usage-log.ts";
import { createClaudeParser, initializeLine, interruptLine, permissionResponseLine, setPermissionModeLine, userMessageLine } from "./parse.ts";

export * from "./parse.ts";
export * from "./history.ts";
export { claudeFolderTrust, cloudTrustGuidance } from "./cloud.ts";

/**
 * Permission modes of Claude Code 2.1.x as `--permission-mode` / `set_permission_mode` accept them. `manual`
 * is the CLI's alias for `default`; the config value is what goes on the wire.
 */
export const CLAUDE_PERMISSION_MODES: PermissionModeOption[] = [
  { value: "auto", label: "自動（Terminal の既定）", description: "Claude Code の分類器が安全な操作を自動承認し、判断できないものだけここで確認" },
  { value: "acceptEdits", label: "編集は自動", description: "ファイル編集は自動承認、コマンド実行などは確認" },
  { value: "default", label: "都度確認", description: "ツール実行のたびに確認（Manual）" },
  { value: "plan", label: "計画のみ", description: "読み取りだけ。編集・実行はしない" },
  { value: "dontAsk", label: "確認なし・拒否", description: "確認が要る操作はすべて拒否（無人実行向け）" },
  { value: "bypassPermissions", label: "すべて許可（危険）", description: "確認なしで何でも実行する。隔離された環境以外では使わない", danger: true },
];

/**
 * What an interactive `claude` starts in on Pro / Max / Team. `claude -p` alone would start in `default` and ignore
 * `permissions.defaultMode`, which is why the flag is always passed (docs: permission-modes.md, built-in defaults).
 */
export const CLAUDE_DEFAULT_PERMISSION_MODE = "auto";

/** Models offered in the UI. `--model` takes any id or alias, so one that is missing here can still be typed. */
export const CLAUDE_MODELS: ModelOption[] = [
  { value: "claude-fable-5-1", label: "Fable 5.1" },
  { value: "claude-opus-5-5", label: "Opus 5.5" },
  { value: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { value: "claude-haiku-5-5", label: "Haiku 5.5" },
  { value: "claude-haiku-4-5", label: "Haiku 4.5" },
];

/**
 * A model by its Amazon Bedrock id: the global inference profile (`global.` + the id the CLI's own Bedrock table has
 * as `anthropic.<id>`); an id that already is one is kept. Offered only while the runner is on Bedrock; which models
 * the account can call is up to IAM.
 */
// Haiku 4.5 is the one id Bedrock spells with a version (the CLI's own table has `anthropic.claude-haiku-4-5-20251001-v1:0`).
const BEDROCK_SPELLING: Record<string, string> = { "claude-haiku-4-5": "claude-haiku-4-5-20251001-v1:0" };
/** A Claude model id: the name without its region / `anthropic.` prefix and trailing mark (`[1m]`), and whether it was in its Bedrock form. */
export function readClaudeModel(id: string): ModelReading {
  const m = /^(?:[a-z-]+\.)?anthropic\./.exec(id);
  const name = id.slice(m?.[0].length ?? 0).replace(/\[[^\]]*\]$/, "");
  return { name, bedrock: m !== null };
}
export const claudeBedrockModel = (m: ModelOption): ModelOption => ({ value: readClaudeModel(m.value).bedrock ? m.value : `global.anthropic.${BEDROCK_SPELLING[m.value] ?? m.value}`, label: m.label });

/** Thinking efforts offered in the UI: the values `claude --effort` takes. */
export const CLAUDE_EFFORTS: ModelOption[] = ["low", "medium", "high", "xhigh", "max"].map((value) => ({ value, label: value }));

/**
 * What `claude` without `--model` runs on: the `model` of the user's ~/.claude/settings.json (written by `/model`).
 * Best effort — a project's own settings or ANTHROPIC_MODEL can still override it for one directory.
 */
export function cliDefaultModelFromSettings(claudeHome = join(homedir(), ".claude")): string | undefined {
  try {
    const model = (JSON.parse(readFileSync(join(claudeHome, "settings.json"), "utf8")) as { model?: unknown }).model;
    return typeof model === "string" && model ? model : undefined;
  } catch {
    return undefined;
  }
}

export interface ClaudeAdapterOptions {
  /** Executable name or absolute path. Default: "claude" resolved from PATH. */
  bin?: string;
  /** Extra CLI args appended to every spawn (e.g. ["--setting-sources","user,project"]). */
  extraArgs?: string[];
  /** Where to look for the user's settings.json (model default). Default ~/.claude. */
  claudeHome?: string;
  /** How old the last read of the login may be before a session reads it again (`rereadAccount`). Default `ACCOUNT_REREAD_MS`. */
  accountRereadMs?: number;
}

/**
 * Environment for the child: inherit everything except the parent's own Claude Code session markers and OpenTelemetry
 * settings (a collector the user's shell points at must not get the Task's events; `otelEnv` adds the daemon's own).
 */
export function childEnv(base: NodeJS.ProcessEnv = process.env, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v === undefined) continue;
    if (k === "CLAUDECODE" || k.startsWith("CLAUDE_CODE_") || k === "CLAUDE_PID" || k === "CLAUDE_EFFORT" || k.startsWith("OTEL_")) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

/**
 * What makes the child run on Amazon Bedrock: only when the user chose it (`opts.bedrock`). Without it nothing
 * is added, and `childEnv` has already dropped the parent's `CLAUDE_CODE_USE_BEDROCK`, so a lapsed Claude login never
 * turns into Bedrock by itself. No AWS key is passed or read: the CLI takes credentials from the usual AWS places.
 */
export function bedrockEnv(opts: Pick<StartOptions, "bedrock">): Record<string, string> {
  return opts.bedrock ? { CLAUDE_CODE_USE_BEDROCK: "1", AWS_REGION: opts.bedrock.region } : {};
}

/**
 * Stops the CLI's own non-essential sending unless the user allowed it (`opts.runnerTelemetry`, Settings
 * `outbound.runnerTelemetry`): telemetry, error reports, the auto-updater. Auto mode's classifier is a model call, not
 * telemetry, so it still works (checked against the real CLI).
 */
export function telemetryEnv(opts: Pick<StartOptions, "runnerTelemetry">): Record<string, string> {
  return opts.runnerTelemetry ? {} : { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", DISABLE_AUTOUPDATER: "1" };
}

/** The subagents' thinking effort and model: only what the user chose (`opts.subagentEffort` / `opts.subagentModel`); `childEnv` drops the parent's same-named variables. */
export function subagentEnv(opts: Pick<StartOptions, "subagentEffort" | "subagentModel">): Record<string, string> {
  return { ...(opts.subagentEffort ? { CLAUDE_CODE_SUBAGENT_EFFORT: opts.subagentEffort } : {}), ...(opts.subagentModel ? { CLAUDE_CODE_SUBAGENT_MODEL: opts.subagentModel } : {}) };
}

/**
 * Where the child sends its OpenTelemetry logs (docs/design/claude-otel.md): only the daemon's loopback port for
 * this Task, with the Task's token. Metrics and traces are off; `classifier_category` needs `OTEL_LOG_TOOL_DETAILS`.
 */
export function otelEnv(opts: Pick<StartOptions, "otel">): Record<string, string> {
  if (!opts.otel) return {};
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: "1",
    OTEL_LOGS_EXPORTER: "otlp",
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: "http/json",
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: opts.otel.endpoint,
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${opts.otel.token}`,
    OTEL_LOG_TOOL_DETAILS: "1",
    OTEL_METRICS_EXPORTER: "none",
    OTEL_TRACES_EXPORTER: "none",
    OTEL_LOGS_EXPORT_INTERVAL: "5000",
  };
}

/**
 * `skillOverrides` that switch off the skills claude.ai synced to this machine (`<claudeHome>/skills/synced/<id>/manifest.json`,
 * listed as `anthropic-skills:<name>`): a Task does not use them and each one costs its description in every Task's skill
 * listing. The names are read at every start, since a sync adds and removes them. Nothing without a readable manifest.
 */
export function syncedSkillOverrides(claudeHome = join(homedir(), ".claude")): Record<string, "off"> | undefined {
  const root = join(claudeHome, "skills", "synced");
  const out: Record<string, "off"> = {};
  try {
    for (const id of readdirSync(root)) {
      try {
        const skills = (JSON.parse(readFileSync(join(root, id, "manifest.json"), "utf8")) as { skills?: unknown }).skills;
        if (!Array.isArray(skills)) continue;
        for (const s of skills) if (typeof s?.name === "string" && s.name) out[`anthropic-skills:${s.name}`] = "off";
      } catch {
        // no manifest in this folder, or one that cannot be read: it adds nothing
      }
    }
  } catch {
    return undefined;
  }
  return Object.keys(out).length ? out : undefined;
}

export function buildArgs(opts: StartOptions, extra: string[] = [], claudeHome?: string): string[] {
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--output-format", "stream-json",
    "--verbose",
    "--include-partial-messages",
    "--permission-prompt-tool", "stdio",
    "--permission-prompts", "host",
    "--permission-mode", opts.permissionMode ?? CLAUDE_DEFAULT_PERMISSION_MODE,
  ];
  if (opts.model) args.push("--model", opts.model);
  if (opts.effort) args.push("--effort", opts.effort); // the flag only: the parent's CLAUDE_EFFORT stays out (childEnv)
  // a definition with the full id, not an alias: an alias follows the parent's model of the same family and the `env` of a settings file.
  // Passed at a resume and a fork too, since the session does not keep it; no `tools` = all of them
  if (opts.taskAgent) {
    const { name, description, prompt, model } = opts.taskAgent;
    args.push("--agents", JSON.stringify({ [name]: { description, prompt, model } }));
  }
  if (opts.resumeSessionId) {
    args.push("--resume", opts.resumeSessionId);
    if (opts.fork) args.push("--fork-session", "--resume-session-at", opts.fork.turn);
  } else {
    if (opts.sessionId) args.push("--session-id", opts.sessionId);
    if (opts.persistSession === false) args.push("--no-session-persistence"); // a resume needs the session file
  }
  for (const dir of opts.scope) {
    if (dir && dir !== opts.cwd) args.push("--add-dir", dir);
  }
  // the guards as PreToolUse hooks for Bash and the skills' operations as allow rules, in one --settings;
  // Claude Code adds them to the repository's own hooks and rules. A guard that cannot run blocks the call
  // (onFailure, Claude Code 2.1.295) instead of letting the Bash through unchecked
  const hooks = opts.guards?.length
    ? { PreToolUse: [{ matcher: "Bash", hooks: opts.guards.map((command) => ({ type: "command", command, onFailure: "block" })) }] }
    : undefined;
  const permissions = opts.allow?.length ? { allow: opts.allow } : undefined;
  const skillOverrides = syncedSkillOverrides(claudeHome);
  // a one-off turn commits nothing, yet the CLI adds an instruction to sign commits as its own model, which a judge read as one given to the Task
  const attribution = opts.persistSession === false && !opts.resumeSessionId ? { commit: "", pr: "" } : undefined;
  if (hooks || permissions || skillOverrides || attribution) {
    args.push("--settings", JSON.stringify({ ...(hooks ? { hooks } : {}), ...(permissions ? { permissions } : {}), ...(skillOverrides ? { skillOverrides } : {}), ...(attribution ? { attribution } : {}) }));
  }
  // only the MCP servers Switchboard hands over: the user-wide ones would start per task, used or not
  args.push("--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: opts.mcpServers ?? {} }));
  args.push(...extra);
  return args;
}

/**
 * The account the last read of the login in this process found ("" = none), as `accountName`; undefined until one has
 * answered. It is what the sessions put on their usage-limit reports: the login as last read, not the login the
 * reporting process is using. `detect()` reads it, and so does `rereadAccount`.
 */
let loggedInAccount: string | undefined;
/** The CLI the last `detect()` found and when its login was last read; none until a `detect()` has found the CLI. */
let lastLoginRead: { exe: string; at: number; reading: boolean } | undefined;
/** A session reads the login again when the last read is older than this: the same minute as the daemon's own recheck. */
export const ACCOUNT_REREAD_MS = 60_000;

/**
 * Reads the login again when the last read is older than `maxAgeMs` (one read at a time, not waited for). A person can
 * log in to another account in a terminal at any time and nothing tells the daemon, so a session asks when it starts
 * and at each usage-limit report. What is left: a report that arrives before the answer, or within `maxAgeMs` of the
 * last read, still carries the earlier account's name.
 */
function rereadAccount(maxAgeMs: number): void {
  const r = lastLoginRead;
  if (!r || r.reading || Date.now() - r.at < maxAgeMs) return;
  r.reading = true;
  void loginStatus(r.exe).then(({ login, account }) => {
    if (lastLoginRead !== r) return; // a detect() ran meanwhile: its answer is the newer one
    if (login !== "unknown") loggedInAccount = account ?? "";
    r.at = Date.now();
    r.reading = false;
  });
}

/** What to type in a terminal tab when the login has run out. Prints a URL to open elsewhere, then takes the code. */
export const CLAUDE_LOGIN_HINT = "claude auth login";

/**
 * `claude auth status` (2.1.281): exit 0 = logged in, 1 = not. Of its stdout `authMethod` is read (`claude.ai` =
 * a Claude account, `api_key` = an Anthropic Console account) and `loginExpiresAt` (from 2.1.318), as `expiresAt` in
 * epoch ms. The organization and email it also names are used for one thing: `account`, a pseudonym of the account
 * (`accountName`) that the usage-limit reports are kept under. They are not returned, stored or logged, and the
 * credential files are never looked at. No answer within `timeoutMs`, or a CLI without the subcommand → unknown.
 */
export async function loginStatus(exe: string, timeoutMs = 10_000): Promise<{ login: RunnerLogin; kind?: LoginKind; bedrockFrom?: "cli"; expiresAt?: number; account?: string }> {
  try {
    const proc = Bun.spawn([exe, "auth", "status"], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: childEnv() });
    // Both pipes are collected as they arrive and awaited only briefly after the exit: a child the command left behind
    // can hold a pipe open, and what came before must still count. stdout is capped.
    let stdout = "";
    let stderr = "";
    const drain = async (stream: ReadableStream<Uint8Array>, add: (s: string) => void) => {
      const decoder = new TextDecoder(); // one per pipe: a character cut at the end of one pipe's chunk must not prefix the other's
      for await (const chunk of stream) add(decoder.decode(chunk, { stream: true }));
    };
    const drained = Promise.all([
      drain(proc.stdout, (s) => (stdout = (stdout + s).slice(0, 64 * 1024))),
      drain(proc.stderr, (s) => (stderr += s)),
    ]).catch(() => undefined);
    const timer = setTimeout(() => proc.kill("SIGKILL"), timeoutMs);
    const code = await proc.exited;
    clearTimeout(timer);
    if (proc.signalCode) return { login: "unknown" };
    await Promise.race([drained, Bun.sleep(500)]);
    if (code === 0) {
      const { kind, expiresAt, account } = loginFieldsOf(stdout);
      return { login: "ok", kind, ...(kind === "bedrock" ? { bedrockFrom: "cli" as const } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}), ...(account ? { account } : {}) };
    }
    return { login: /unknown (command|option)|unrecognized/i.test(stderr) ? "unknown" : "expired" };
  } catch {
    return { login: "unknown" };
  }
}

/**
 * The name an account's usage-limit reports are kept under: the first 16 hex characters of sha256("claude:<id>"),
 * `<id>` being "<organization id>:<email>". The same account gives the same name on every machine, so two machines'
 * reports for it meet in one row. It is a pseudonym, not an anonymous value: the hash has no salt, so whoever knows the
 * organization id can confirm a guessed email with one hash, and the 8 characters the ledger shows are enough to pick
 * one out of a small set of candidates. Without the organization id (a UUID) it cannot be guessed in practice.
 * `docs/design/ledger.md` lists what would change that.
 */
export function accountName(id: string): string {
  return new Bun.CryptoHasher("sha256").update(`claude:${id}`).digest("hex").slice(0, 16);
}

/** `authMethod` and `loginExpiresAt` are read as they are; the organization and email only pass through `accountName`. */
function loginFieldsOf(stdout: string): { kind?: LoginKind; expiresAt?: number; account?: string } {
  let parsed: { authMethod?: unknown; apiProvider?: unknown; loginExpiresAt?: unknown; orgId?: unknown; email?: unknown } | null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return {};
  }
  const method = parsed?.authMethod;
  // the CLI's own settings (CLAUDE_CODE_USE_BEDROCK) say `third_party` / `bedrock`: that wins over the method
  const kind = parsed?.apiProvider === "bedrock" ? "bedrock" : method === "claude.ai" ? "claude.ai" : method === "api_key" ? "console" : undefined;
  // the limits belong to the organization the login is in; the email tells two people of one organization apart
  const id = [parsed?.orgId, parsed?.email].filter((v): v is string => typeof v === "string" && v !== "").join(":");
  return { kind, expiresAt: expiresAtOf(parsed?.loginExpiresAt), ...(id ? { account: accountName(id) } : {}) };
}

/**
 * An ISO 8601 date-time with a zone (`2026-11-20T00:15:00Z`, `…+09:00`), or a number: seconds below 1e12, milliseconds
 * from it (the shape on 2.1.318 is not yet seen). Anything else, and a date that does not exist (Feb 30), is none.
 */
function expiresAtOf(v: unknown): number | undefined {
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? (v < 1e12 ? v * 1000 : v) : undefined;
  const m = typeof v === "string" ? /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.exec(v) : null;
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (new Date(Date.UTC(y, mo - 1, d)).getUTCDate() !== d || mo < 1 || mo > 12) return undefined;
  const ms = Date.parse(v as string);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/**
 * Whether `<claudeHome>/projects/<any project>/<id>.jsonl` — the transcript `--resume` reads — holds a conversation. Any
 * project folder counts: the folder name is derived from the cwd, and a wrong guess here must not start a new session
 * needlessly. The default home is the spawned claude's: CLAUDE_CONFIG_DIR (childEnv passes it on), else ~/.claude.
 */
export function claudeSessionExists(sessionId: string, claudeHome = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")): boolean {
  const projects = join(claudeHome, "projects");
  let dirs: string[];
  try {
    dirs = readdirSync(projects);
  } catch {
    return false;
  }
  return dirs.some((d) => holdsMessage(join(projects, d, `${sessionId}.jsonl`)));
}

/**
 * Whether a transcript has a `user` or `assistant` line. A process killed as it started can leave the file without one,
 * and `--resume` answers "No conversation found" for it (2.1.358). Read up to the first such line only.
 */
function holdsMessage(path: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return false;
  }
  try {
    const chunk = Buffer.alloc(64 * 1024);
    const decoder = new StringDecoder("utf8");
    let rest = "";
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) return isMessageLine(rest);
      const lines = (rest + decoder.write(chunk.subarray(0, n))).split("\n");
      rest = lines.pop()!;
      if (lines.some(isMessageLine)) return true;
    }
  } catch {
    return false;
  } finally {
    closeSync(fd);
  }
}

function isMessageLine(line: string): boolean {
  if (!line.includes('"user"') && !line.includes('"assistant"')) return false;
  try {
    const type = (JSON.parse(line) as { type?: unknown } | null)?.type;
    return type === "user" || type === "assistant";
  } catch {
    return false; // a line cut mid-write
  }
}

/** How long reading the "/" list may take: `SWITCHBOARD_RUNNER_COMMANDS_TIMEOUT_MS`, 15 s when unset or not a positive number (a name shared by the runners that read a list). */
export function commandsTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.SWITCHBOARD_RUNNER_COMMANDS_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 15_000;
}

export function createClaudeAdapter(options: ClaudeAdapterOptions = {}): RunnerAdapter {
  const bin = options.bin ?? "claude";
  return {
    id: "claude",
    takesSessionId: true,
    forks: true,
    forkMinVersion: "2.1.314",
    permissionModes: CLAUDE_PERMISSION_MODES,
    defaultPermissionMode: CLAUDE_DEFAULT_PERMISSION_MODE,
    models: CLAUDE_MODELS,
    bedrockModel: claudeBedrockModel,
    readModel: readClaudeModel,
    efforts: CLAUDE_EFFORTS,
    loginArgs: ["auth", "login"],
    loginApiArgs: ["auth", "login", "--console"],
    logoutArgs: ["auth", "logout"],
    loginHosts: ["claude.ai", "claude.com", "console.anthropic.com", "platform.claude.com"],
    cliDefaultModel: () => cliDefaultModelFromSettings(options.claudeHome),
    hasSession: (id) => claudeSessionExists(id, options.claudeHome),
    usageLog: claudeUsageLog,
    listCommands: (cwd) => listClaudeCommands(bin, cwd, commandsTimeoutMs(), childEnv(), options.extraArgs ?? []),
    async detect(): Promise<RunnerDetection> {
      try {
        const which = Bun.which(bin);
        if (!which) return { available: false, note: `"${bin}" not found on PATH. Install Claude Code from https://claude.com/claude-code` };
        const proc = Bun.spawn([which, "--version"], { stdout: "pipe", stderr: "pipe", env: childEnv() });
        const text = (await new Response(proc.stdout).text()).trim();
        await proc.exited;
        const version = text.match(/\d+\.\d+\.\d+/)?.[0] ?? text;
        if (proc.exitCode !== 0) return { available: false, version, path: which };
        const { login, kind, bedrockFrom, expiresAt, account } = await loginStatus(which);
        // what the sessions put on their usage-limit reports; a status that could not be read keeps the last one
        if (login !== "unknown") loggedInAccount = account ?? "";
        lastLoginRead = { exe: which, at: Date.now(), reading: false };
        return { available: true, version, path: which, login, ...(kind ? { loginKind: kind } : {}), ...(bedrockFrom ? { bedrockFrom } : {}), ...(expiresAt !== undefined ? { loginExpiresAt: expiresAt } : {}), loginHint: CLAUDE_LOGIN_HINT };
      } catch (e) {
        return { available: false, note: String(e) };
      }
    },
    start(opts, emit) {
      if (opts.executionMode === "cloud") return new CloudSession(bin, opts, emit, cloudChildEnv(childEnv(process.env, opts.env)));
      return new ClaudeSession(bin, opts, emit, options.extraArgs ?? [], options.accountRereadMs ?? ACCOUNT_REREAD_MS, options.claudeHome);
    },
  };
}

/** The environment of the `claude` process: the task's own temp directory is its TMPDIR (the sockets Claude Code makes there are short: the path is `<home>/tmp/<task id>`). */
export function sessionEnv(opts: StartOptions): Record<string, string> {
  return childEnv(process.env, { ...opts.env, ...(opts.privateTmp ? { TMPDIR: opts.privateTmp } : {}), ...bedrockEnv(opts), ...subagentEnv(opts), ...telemetryEnv(opts), ...otelEnv(opts) });
}

class ClaudeSession implements RunnerSession {
  readonly exited: Promise<number | null>;
  private proc: ReturnType<typeof Bun.spawn>;
  private parser = createClaudeParser();
  private pending = new Map<string, unknown>(); // request_id → tool input
  private closed = false;
  private aborting = false;
  private closing = false;
  /** True from the first user turn until the matching `result` line; abort() only reports an abort while a turn is in flight. */
  private turnActive = false;
  private resultSeen = false;
  private stderrTail = "";
  private stderrDone!: Promise<void>;
  private interruptCounter = 0;
  private modeCounter = 0;
  /** set_permission_mode requests waiting for their control_response (request_id → settle). */
  private modeRequests = new Map<string, { resolve: () => void; reject: (e: Error) => void }>();

  constructor(bin: string, private opts: StartOptions, private emit: (ev: AgentEvent) => void, extraArgs: string[], private accountRereadMs: number, claudeHome?: string) {
    const args = buildArgs(opts, extraArgs, claudeHome);
    // the login may have changed since it was last read: ask now, so the answer is there before the first report
    if (!opts.bedrock) rereadAccount(accountRereadMs);
    this.proc = Bun.spawn([bin, ...args], {
      cwd: opts.cwd,
      env: sessionEnv(opts),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    this.stderrDone = this.pumpStderr();
    const stdoutDone = this.pumpStdout();
    this.exited = this.proc.exited.then(async (code) => {
      // Drain both pipes so `resultSeen` / stderr are final before anyone reacts to the exit. Bounded: a child that
      // inherited our pipes (MCP servers) must not be able to hold the session open.
      await Promise.race([Promise.all([stdoutDone, this.stderrDone]), new Promise((r) => setTimeout(r, 1500))]);
      this.closed = true;
      this.killGroup("SIGKILL");
      for (const w of this.modeRequests.values()) w.reject(new Error("claude exited"));
      // A non-zero exit without a `result` line is the runner refusing to start (e.g. `--resume` of a
      // session that no longer exists). Surface stderr so the UI can show why instead of a bare exit code.
      if (code !== 0 && !this.resultSeen && !this.aborting && !this.closing) {
        this.emit({ t: "error", message: this.stderrTail.trim() || `claude exited with code ${code}` });
      }
      return code;
    });
    this.write(initializeLine());
    this.turnActive = true;
    this.write(userMessageLine(opts.preamble ? `${opts.preamble}\n\n${opts.prompt}` : opts.prompt, { synthetic: opts.synthetic }));
    this.emit({ t: "message.delta", role: "user", text: opts.prompt });
  }

  send(text: string, _attachments?: Attachment[], opts?: { synthetic?: boolean }): void {
    if (this.closed || this.closing) throw new Error("runner process has exited; resume the task instead");
    this.emit({ t: "message.delta", role: "user", text });
    this.turnActive = true;
    this.write(userMessageLine(text, { synthetic: opts?.synthetic }));
  }

  respondPermission(id: string, decision: PermissionDecision, reason?: string, by: "user" | "rule" = "user"): void {
    const input = this.pending.get(id);
    this.pending.delete(id);
    this.write(permissionResponseLine(id, decision, input, reason));
    this.emit({ t: "permission.resolved", id, decision, by });
  }

  /**
   * Live switch (verified on 2.1.263: `control_response` success + `system/status {permissionMode}`). Resolves on the
   * success response; a refusal (unknown mode, a policy such as disableBypassPermissionsMode) or no answer rejects, so
   * the daemon never records a mode the process is not actually in.
   */
  setPermissionMode(mode: string): Promise<void> {
    if (this.closed || this.closing) return Promise.reject(new Error("runner process has exited; the next turn starts with the new mode"));
    const id = `mode-${++this.modeCounter}`;
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => settle(new Error("no answer from claude within 10 s")), 10_000);
      const settle = (err?: Error) => {
        clearTimeout(timer);
        this.modeRequests.delete(id);
        err ? reject(err) : resolve();
      };
      this.modeRequests.set(id, { resolve: () => settle(), reject: settle });
      this.write(setPermissionModeLine(id, mode));
    });
  }

  /** SIGTERM to the group; a runner that ignores it is SIGKILLed after 2 s so a stop never leaves it behind. */
  private async terminate(): Promise<void> {
    this.killGroup("SIGTERM");
    await Promise.race([this.exited.then(() => undefined), new Promise<void>((r) => setTimeout(r, 2000))]);
    if (!this.closed) this.killGroup("SIGKILL");
  }

  /** The runner leads its own process group (`detached`), so a signal here reaches its shells and MCP servers too. */
  private killGroup(signal: NodeJS.Signals): void {
    try {
      process.kill(-this.proc.pid, signal);
    } catch {
      try {
        this.proc.kill(signal);
      } catch {
        /* already gone */
      }
    }
  }

  /** End stdin so an idle process exits on its own; kill after `graceMs`. No session.end is emitted. */
  async close(opts: { graceMs?: number } = {}): Promise<void> {
    if (this.closed) return;
    this.closing = true;
    try {
      this.proc.stdin && typeof this.proc.stdin !== "number" && this.proc.stdin.end();
    } catch {
      /* ignore */
    }
    const grace = opts.graceMs ?? 5000;
    if (grace > 0) await Promise.race([this.exited.then(() => undefined), new Promise<void>((r) => setTimeout(r, grace))]);
    if (!this.closed) await this.terminate();
    await this.exited;
  }

  async abort(): Promise<void> {
    if (this.closed) return;
    this.aborting = true;
    try {
      this.write(interruptLine(`int-${++this.interruptCounter}`));
    } catch {
      /* stdin may already be closed */
    }
    const timeout = new Promise<void>((r) => setTimeout(r, 4000));
    await Promise.race([this.exited.then(() => undefined), timeout]);
    if (!this.closed) await this.terminate();
    try {
      this.proc.stdin && typeof this.proc.stdin !== "number" && this.proc.stdin.end();
    } catch {
      /* ignore */
    }
    await this.exited;
    if (this.turnActive) this.emit({ t: "session.end", status: "aborted", summary: "aborted by user" });
  }

  private write(line: string) {
    const stdin = this.proc.stdin;
    if (!stdin || typeof stdin === "number") throw new Error("stdin not piped");
    try {
      stdin.write(line);
      stdin.flush();
    } catch (e) {
      // EPIPE: the runner died before reading (e.g. refused to start). The exit handler reports why; do not throw
      // out of the constructor or send().
      if (!this.closed) this.emit({ t: "status", text: `stdin write failed: ${String((e as Error).message ?? e)}` });
    }
  }

  private async pumpStdout() {
    const stdout = this.proc.stdout;
    if (!stdout || typeof stdout === "number") return;
    const reader = stdout.getReader();
    const dec = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          this.handleLine(line);
        }
      }
      if (buf.trim()) this.handleLine(buf);
    } catch (e) {
      this.emit({ t: "error", message: `stdout pump failed: ${String(e)}` });
    }
  }

  private handleLine(line: string) {
    // Track permission inputs so we can echo them back as updatedInput on allow.
    try {
      const m = JSON.parse(line);
      if (m?.type === "result") {
        this.resultSeen = true;
        this.turnActive = false;
      }
      if (m?.type === "control_request" && m.request?.subtype === "can_use_tool") {
        // the question tool is declined at once with the deferred reply: the turn ends, the answers come as the next message
        if (m.request.tool_name === "AskUserQuestion") this.write(permissionResponseLine(m.request_id, "deny", m.request.input, QUESTION_DEFERRED_REPLY));
        else this.pending.set(m.request_id, m.request.input);
      }
      // set_permission_mode answers are the only control_responses we act on; the parser ignores the rest.
      if (m?.type === "control_response" && m.response?.request_id) {
        const waiting = this.modeRequests.get(String(m.response.request_id));
        if (waiting) {
          if (m.response.subtype === "error") waiting.reject(new Error(String(m.response.error ?? "refused")));
          else waiting.resolve();
        }
      }
    } catch {
      /* parser will report */
    }
    for (const ev of this.parser.feed(line)) {
      this.emit(ev.t === "quota" && loggedInAccount !== undefined ? { ...ev, account: loggedInAccount } : ev);
      if (ev.t === "quota") rereadAccount(this.accountRereadMs); // a session can outlive a login: the next report carries what this read finds
    }
  }

  private async pumpStderr(): Promise<void> {
    const stderr = this.proc.stderr;
    if (!stderr || typeof stderr === "number") return;
    const text = await new Response(stderr).text();
    this.stderrTail = text.slice(-2000);
    const trimmed = text.trim();
    // Non-zero exits report stderr through the `error` event in the exit handler; keep the rest as a status note.
    if (trimmed && this.proc.exitCode === 0) this.emit({ t: "status", text: `stderr: ${trimmed.slice(0, 500)}` });
  }
}
