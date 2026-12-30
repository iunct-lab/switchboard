import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { LoggedResponse, SavedTotal, UsageLogReader } from "@switchboard/protocol";
import { isTerminalRecord } from "./history.ts";
import { cacheWrite1h, modelTotals } from "./parse.ts";

/**
 * Reads Claude Code's session records for the API responses they hold (docs/design/claude-stream-json.md, "Reading
 * the runner's records"). The folder is `<projects>/<project>/<session>.jsonl`, and a subagent writes
 * `<projects>/<project>/<session>/subagents/agent-*.jsonl` with the parent's session id.
 *
 * One response is one `message.id`: its content blocks are logged as one record each, all with the same `usage`.
 * A fork copies the parent's records into the new session file with the same `message.id`; such a record has a
 * `requestSessionId` that differs from its `sessionId`, and it is dropped (the response is counted in the source session).
 */

/** The most one `read` takes (bytes). A longer line is skipped whole. */
export const MAX_READ_BYTES = 16 * 1024 * 1024;

interface ClaudeLogState {
  /** The `message.id` of the last response line read: a later line of the same message is not a new response. */
  lastMessageId?: string;
  /** The newest record's time so far (epoch ms): a `cost-state` record has none of its own. */
  lastTs?: number;
}

/** A file under a session's `subagents` folder, at any depth (a subagent's line does not always carry `isSidechain`, so the path marks it too). */
const SUBAGENT_FILE = /[\\/]subagents[\\/](?:.*[\\/])?agent-[^\\/]*\.jsonl$/;

function listDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

export const claudeUsageLog: UsageLogReader = {
  files(dir) {
    const out: ReturnType<UsageLogReader["files"]> = [];
    const add = (path: string, session: string) => {
      try {
        const st = statSync(path);
        if (st.isFile()) out.push({ path, size: st.size, mtimeMs: st.mtimeMs, session });
      } catch {
        // removed between the listing and the stat: gone from the next scan
      }
    };
    // a subagent's file may sit in a folder of its own under `subagents` (a workflow's agents): every depth is read
    const addSubagents = (sub: string, session: string): void => {
      for (const f of listDir(sub)) {
        const path = join(sub, f);
        if (/^agent-.*\.jsonl$/.test(f)) add(path, session);
        else if (!f.includes(".")) addSubagents(path, session);
      }
    };
    for (const project of listDir(dir)) {
      const pdir = join(dir, project);
      for (const name of listDir(pdir)) {
        if (name.endsWith(".jsonl")) {
          add(join(pdir, name), name.slice(0, -".jsonl".length));
          continue;
        }
        addSubagents(join(pdir, name, "subagents"), name);
      }
    }
    return out;
  },

  read(path, from, stateJson) {
    const state = parseState(stateJson);
    const { text, offset } = readCompleteLines(path, from);
    const subagentFile = SUBAGENT_FILE.test(path);
    const responses: LoggedResponse[] = [];
    let saved: SavedTotal | undefined;
    for (const line of text.split("\n")) {
      const r = recordOf(line, subagentFile, state);
      if (r && "responseId" in r) responses.push(r);
      else if (r) saved = r;
    }
    return { responses, offset, state: JSON.stringify(state), saved };
  },
};

function parseState(json: string): ClaudeLogState {
  if (!json) return {};
  const j = JSON.parse(json) as unknown;
  if (!j || typeof j !== "object") throw new Error("claude usage-log state is not an object");
  const { lastMessageId, lastTs } = j as Record<keyof ClaudeLogState, unknown>;
  return {
    ...(typeof lastMessageId === "string" ? { lastMessageId } : {}),
    ...(typeof lastTs === "number" ? { lastTs } : {}),
  };
}

/** One record line → its response, the running total a `cost-state` record saves, or nothing (not an assistant record, a repeat of the same message, a fork copy, a synthetic message, no usage). */
function recordOf(line: string, subagentFile: boolean, state: ClaudeLogState): LoggedResponse | SavedTotal | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  let rec: any;
  try {
    rec = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!rec || typeof rec !== "object") return undefined;
  // Written when the CLI exits by itself (not when it is killed): `--resume` goes on from this running total
  if (rec.type === "cost-state") {
    const usage = modelTotals(rec.modelUsage);
    return usage.length > 0 && state.lastTs !== undefined ? { ts: state.lastTs, usage } : undefined;
  }
  const time = Date.parse(rec.timestamp);
  if (Number.isFinite(time)) state.lastTs = Math.max(state.lastTs ?? time, time);
  if (rec.type !== "assistant") return undefined;
  const msg = rec.message;
  const id = typeof msg?.id === "string" ? msg.id : undefined;
  const u = msg?.usage;
  if (!id || !u || typeof u !== "object") return undefined;
  if (id === state.lastMessageId) return undefined;
  state.lastMessageId = id;
  const model = typeof msg.model === "string" ? msg.model : null;
  // "<synthetic>" is Claude Code's own text (a limit banner), and a record with no model is not an answer: no usage, as in history.ts.
  if (!model || model === "<synthetic>") return undefined;
  // A fork copied this response from its source session (Claude Code names the source in requestSessionId).
  if (typeof rec.requestSessionId === "string" && rec.requestSessionId !== rec.sessionId) return undefined;
  const session = typeof rec.sessionId === "string" ? rec.sessionId : undefined;
  const ts = Date.parse(rec.timestamp);
  if (!session || !Number.isFinite(ts)) return undefined;
  const usage = {
    inputTokens: num(u.input_tokens),
    outputTokens: num(u.output_tokens),
    cacheReadTokens: num(u.cache_read_input_tokens),
    cacheWriteTokens: num(u.cache_creation_input_tokens),
    cacheWrite1hTokens: cacheWrite1h(u) ?? 0,
  };
  if (usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens === 0) return undefined;
  return {
    runner: "claude",
    session,
    responseId: id,
    ts,
    model,
    cwd: typeof rec.cwd === "string" ? rec.cwd : null,
    entrypoint: typeof rec.entrypoint === "string" ? rec.entrypoint : "",
    interactive: isTerminalRecord(rec),
    subagent: rec.isSidechain === true || subagentFile,
    usage,
  };
}

/**
 * The complete lines from byte `from` on, at most MAX_READ_BYTES, and the offset after them. A line still being
 * written (no newline yet) is left for the next read. A file shorter than `from` (replaced) is read from 0 again.
 */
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
    if (nl < 0) {
      // No newline in a full window: one line longer than the window. Skip the window; its tail parses as nothing.
      return size - start > MAX_READ_BYTES ? { text: "", offset: start + MAX_READ_BYTES } : { text: "", offset: start };
    }
    return { text: buf.toString("utf8", 0, nl + 1), offset: start + nl + 1 };
  } finally {
    closeSync(fd);
  }
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}
