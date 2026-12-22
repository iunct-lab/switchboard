import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { LoggedResponse, UsageLogReader } from "@switchboard/protocol";

/**
 * Reads Codex's rollout records for the API responses they hold (docs/design/codex-app-server.md, "Reading the
 * runner's records"). The folder is `<codexHome>/sessions/YYYY/MM/DD/rollout-*.jsonl` (the core passes `sessions/`).
 *
 * A response is a `token_usage_record` (`response_id` and its own `usage`). The `token_count` events repeat the
 * session's running totals and are not read. A record without `usage` (the one version that wrote only
 * `turn_token_usage`, a running total per turn) is the difference from the turn's previous total in the same file.
 * `session_meta` gives the session; a guardian review is a subagent thread whose record names the parent session.
 */

/** The most one `read` takes (bytes). A longer line is skipped whole. */
export const MAX_READ_BYTES = 16 * 1024 * 1024;

type Counts = { input_tokens?: unknown; cached_input_tokens?: unknown; cache_write_input_tokens?: unknown; output_tokens?: unknown };

interface CodexLogState {
  /** The session the records of this file belong to: `session_meta.session_id` (the parent, for a subagent), else its id. */
  session?: string;
  cwd?: string | null;
  originator?: string;
  subagent?: boolean;
  /** The model of the last `turn_context`, and of each turn's (a record without its own model takes its turn's). */
  model?: string | null;
  turnModels: Record<string, string>;
  /** The last running total of `turn_token_usage` per turn (only for the version that writes no `usage`). */
  turnTotals: Record<string, Counts>;
}

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Every rollout file under `dir` (a `YYYY/MM/DD` tree; the folder names are not checked). */
function walk(dir: string, out: string[], depth: number): void {
  for (const name of listDir(dir)) {
    const p = join(dir, name);
    if (name.startsWith("rollout-") && name.endsWith(".jsonl")) out.push(p);
    else if (depth < 3) walk(p, out, depth + 1);
  }
}

export const codexUsageLog: UsageLogReader = {
  files(dir) {
    const paths: string[] = [];
    walk(dir, paths, 0);
    const out: Array<{ path: string; size: number; mtimeMs: number }> = [];
    for (const path of paths) {
      try {
        const st = statSync(path);
        if (st.isFile()) out.push({ path, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // removed between the walk and the stat
      }
    }
    return out;
  },

  read(path, from, stateJson) {
    const state = parseState(stateJson);
    const { text, offset } = readCompleteLines(path, from);
    const responses: LoggedResponse[] = [];
    for (const line of text.split("\n")) {
      const r = responseOf(line, state);
      if (r) responses.push(r);
    }
    return { responses, offset, state: JSON.stringify(state) };
  },
};

function parseState(json: string): CodexLogState {
  const fresh: CodexLogState = { turnModels: {}, turnTotals: {} };
  if (!json) return fresh;
  const j = JSON.parse(json) as Partial<CodexLogState> | null;
  if (!j || typeof j !== "object") throw new Error("codex usage-log state is not an object");
  return { ...fresh, ...j, turnModels: j.turnModels ?? {}, turnTotals: j.turnTotals ?? {} };
}

/** One rollout line → the response it holds, or nothing. */
function responseOf(line: string, state: CodexLogState): LoggedResponse | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let rec: any;
  try {
    rec = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  const p = rec?.payload;
  if (!p || typeof p !== "object") return undefined;
  if (rec.type === "session_meta") {
    const id = typeof p.session_id === "string" ? p.session_id : typeof p.id === "string" ? p.id : undefined;
    if (id) state.session = id;
    state.cwd = typeof p.cwd === "string" ? p.cwd : state.cwd;
    state.originator = typeof p.originator === "string" ? p.originator : state.originator;
    // A subagent's source is an object (`{"subagent": {...}}`); a root session's is a string (`"vscode"`, `"exec"`).
    state.subagent = JSON.stringify(p.source ?? null).includes('"subagent"');
    return undefined;
  }
  if (rec.type === "turn_context") {
    if (typeof p.model === "string") {
      state.model = p.model;
      // only the latest turn is kept: a rollout's turns follow one another, so the saved state stays small however long the session
      if (typeof p.turn_id === "string") state.turnModels = { [p.turn_id]: p.model };
    }
    return undefined;
  }
  if (rec.type !== "token_usage_record") return undefined;

  const responseId = typeof p.response_id === "string" ? p.response_id : undefined;
  const session = typeof p.session_id === "string" ? p.session_id : state.session;
  const ts = Date.parse(rec.timestamp);
  if (!responseId || !session || !Number.isFinite(ts)) return undefined;
  const turn = typeof p.turn_id === "string" ? p.turn_id : undefined;

  let counts: Counts | undefined;
  if (p.usage && typeof p.usage === "object") {
    counts = p.usage as Counts;
  } else if (p.turn_token_usage && typeof p.turn_token_usage === "object" && turn) {
    // The running total of the turn: this response is its growth since the previous record of the turn.
    const total = p.turn_token_usage as Counts;
    const before = state.turnTotals[turn];
    state.turnTotals = { [turn]: total };
    counts = before ? diffCounts(total, before) : total;
  }
  if (!counts) return undefined;

  const cached = num(counts.cached_input_tokens);
  const written = num(counts.cache_write_input_tokens);
  const usage = {
    // input_tokens holds every input token (total_tokens = input + output), the cached and written ones included.
    inputTokens: Math.max(0, num(counts.input_tokens) - cached - written),
    outputTokens: num(counts.output_tokens),
    cacheReadTokens: cached,
    cacheWriteTokens: written,
    cacheWrite1hTokens: 0,
  };
  if (usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens === 0) return undefined;
  const model = typeof p.model === "string" ? p.model : (turn && state.turnModels[turn]) ?? state.model ?? null;
  return {
    runner: "codex",
    session,
    responseId,
    ts,
    model,
    cwd: state.cwd ?? null,
    entrypoint: state.originator ?? "",
    // `codex exec` and Switchboard's own app-server are not a person at a terminal.
    interactive: !!state.originator && state.originator !== "codex_exec" && !state.originator.startsWith("switchboard"),
    subagent: state.subagent === true,
    usage,
  };
}

function diffCounts(total: Counts, before: Counts): Counts {
  const d = (k: keyof Counts) => Math.max(0, num(total[k]) - num(before[k]));
  return { input_tokens: d("input_tokens"), cached_input_tokens: d("cached_input_tokens"), cache_write_input_tokens: d("cache_write_input_tokens"), output_tokens: d("output_tokens") };
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** The complete lines from byte `from` on (see the Claude reader: the same window and the same rules). */
function readCompleteLines(path: string, from: number): { text: string; offset: number } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const start = size < from ? 0 : from;
    const want = Math.min(size - start, MAX_READ_BYTES);
    if (want <= 0) return { text: "", offset: start };
    const buf = Buffer.alloc(want);
    const got = readSync(fd, buf, 0, want, start);
    const nl = buf.subarray(0, got).lastIndexOf(0x0a);
    if (nl < 0) return size - start > MAX_READ_BYTES ? { text: "", offset: start + MAX_READ_BYTES } : { text: "", offset: start };
    return { text: buf.toString("utf8", 0, nl + 1), offset: start + nl + 1 };
  } finally {
    closeSync(fd);
  }
}
