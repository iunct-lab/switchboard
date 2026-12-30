import type { AgentEvent, RunnerId } from "../events.ts";

/**
 * One API response a runner wrote into its own session record (Claude Code's `~/.claude/projects`, Codex's
 * `~/.codex/sessions`). Runner-neutral: the adapter that reads the record decides what a line means, the core only
 * sees this. Carries no account or organization id (the records have them; they are not read into this).
 */
export interface LoggedResponse {
  runner: RunnerId;
  /** The session the response belongs to: the parent's id for a subagent's response. A fork's copies of its parent's responses are not returned; they stay the parent's. */
  session: string;
  /** The runner's own id for the response (Claude's `message.id`, Codex's `response_id`). One per response. */
  responseId: string;
  /** When the response was written (epoch ms). */
  ts: number;
  model: string | null;
  cwd: string | null;
  /** The runner's own entry point name (Claude's `entrypoint`, Codex's `originator`); "" when the record has none. */
  entrypoint: string;
  /** Written by a person at a terminal, not by a host driving the runner. */
  interactive: boolean;
  /** Written by a subagent the runner started. */
  subagent: boolean;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    cacheWrite1hTokens: number;
  };
}

/** A running total a runner saved in its record (`UsageLogReader.read`). */
export interface SavedTotal {
  ts: number;
  usage: Array<Extract<AgentEvent, { t: "usage" }>>;
}

/**
 * Reads a runner's session records incrementally. `files(dir)` lists the record files under the directory the core
 * gives (one walk per scan). `read(path, from, state)` returns the responses in the complete lines from byte offset
 * `from` on, the offset after the last complete line read, and the state to pass the next time (an opaque string the
 * reader owns: it carries what a line needs from the lines before, such as the session metadata or the last message id).
 * `session` = the session the file's responses belong to, when its path alone says so (absent = it does not).
 * `saved` = the running total the runner itself saved in the lines read, the newest one: one cumulative usage per model, as
 * its turn's report gives, and the time up to which it counts (epoch ms). A resume goes on from it.
 * A file that cannot be read rejects; a line that does not parse is skipped.
 */
export interface UsageLogReader {
  files(dir: string): Array<{ path: string; size: number; mtimeMs: number; session?: string }>;
  read(path: string, from: number, state: string): { responses: LoggedResponse[]; offset: number; state: string; saved?: SavedTotal };
}
