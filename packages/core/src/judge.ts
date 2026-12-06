import type { AgentEvent, JudgeSettings, RunnerAdapter, RunnerId, TaskJudgement } from "@switchboard/protocol";
import { jsonCandidates, oneLine, readOnlyMode, runSuggestionTurn } from "./suggest-llm.ts";

/**
 * Who judges when the configured runner cannot: not installed, no read-only mode, its limit, an error, no
 * answer in time, or an answer that does not read. The person chose Haiku as the stand-in (2026-09-28); it is the
 * default of the setting `judgeAndChoice`, which the daemon passes as `JudgeOptions.fallback`.
 */
export const JUDGE_FALLBACK = { runner: "claude", model: "claude-haiku-4-5" } as const satisfies { runner: RunnerId; model: string };

/** How long one judging turn may take: a real Haiku turn measured 6.6 s, and nothing waits on it. The default of `judgeAndChoice.judgeTimeoutMs`. */
export const JUDGE_TIMEOUT_MS = 60_000;

/** The prompt asks for 60 characters; a model that ignores it still gets one line of this length on the task screen. */
const REASON_CHARS = 200;
/** The question and each choice taken from the answer: how many choices, and how long each of them and the question may be. */
const ASK_CHOICES = 4;
const ASK_CHARS = 200;

export interface JudgeInput {
  title: string;
  /** The request that started the task. */
  prompt: string;
  /** The last reply of the turn (`turn.end.summary`). */
  lastReply: string;
  /** What the person sent to start the last turn, when the task had a turn before it (`Db.judgeContext`). */
  lastRequest?: string;
  /** The reply that ended the turn before the last one: what a short `lastRequest` ("A で") answers. */
  previousReply?: string;
}

/** How much of each part goes into the judging prompt (characters). */
export const JUDGE_CHARS = { prompt: 1200, previousReply: 1000, lastRequest: 1200, lastReply: 2000 } as const;

export interface JudgeOptions {
  adapters: Map<RunnerId, RunnerAdapter>;
  settings: JudgeSettings;
  /** Directory the turn runs in — the daemon's data dir, never a repository the agent could edit. */
  cwd: string;
  /** Each turn's reported usage, with the runner that spent it, so the caller can put it in the ledger. */
  onUsage?: (runner: RunnerId, ev: Extract<AgentEvent, { t: "usage" }>) => void;
  log?: (msg: string) => void;
  /** Gives up at once (the daemon is stopping): the turn's session is closed and nothing more is tried. */
  signal?: AbortSignal;
  /** Asked once when the configured runner fails. Absent = `JUDGE_FALLBACK`. */
  fallback?: { runner: RunnerId; model: string; effort?: string };
  /** How long one turn may take. Absent = `JUDGE_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/**
 * Judges a finished turn as finished / needs action: one read-only turn of the configured runner, and when that
 * fails for any reason, one turn of the fallback (`JUDGE_FALLBACK` unless set). Throws the last error when neither answers; the caller then
 * leaves the task unjudged.
 */
export async function judgeTurn(input: JudgeInput, opts: JudgeOptions): Promise<TaskJudgement & { runner: RunnerId; model: string }> {
  const prompt = buildJudgePrompt(input);
  const tries: Array<{ runner: RunnerId; model: string; effort?: string }> = [{ runner: opts.settings.runner, model: opts.settings.model, effort: opts.settings.effort }];
  const fallback: { runner: RunnerId; model: string; effort?: string } = opts.fallback ?? JUDGE_FALLBACK;
  if (opts.settings.runner !== fallback.runner || opts.settings.model !== fallback.model || (opts.settings.effort || "") !== (fallback.effort || "")) tries.push(fallback);
  const timeoutMs = opts.timeoutMs ?? JUDGE_TIMEOUT_MS;
  let last: unknown;
  for (const t of tries) {
    if (opts.signal?.aborted) break;
    try {
      const adapter = opts.adapters.get(t.runner);
      if (!adapter) throw new Error(`${t.runner} is not installed`);
      // A runner with modes but none known to be read-only would run in its default (writing) mode; a judgement is not worth that.
      const ro = readOnlyMode(adapter);
      if (ro.unconstrained && adapter.permissionModes?.length) throw new Error(`${t.runner} has no read-only permission mode`);
      const text = await runSuggestionTurn({ adapter, cwd: opts.cwd, model: t.model, effort: t.effort, permissionMode: ro.mode, onUsage: (ev) => opts.onUsage?.(t.runner, ev), log: opts.log }, prompt, opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs));
      return { ...parseJudgement(text), runner: t.runner, model: t.model };
    } catch (e) {
      last = e;
      opts.log?.(`judge: ${t.runner}:${t.model} could not judge (${String((e as Error).message ?? e)})`);
    }
  }
  throw last ?? new Error("the daemon is stopping");
}

/**
 * The prompt: instructions, then the task and its last reply. All of it comes from the runner / the person and is capped,
 * not trusted. A task of one turn gets the request and the last reply. One of several turns also gets what the person
 * sent to start the last turn and the reply before it, and is judged against that last request (the first request is
 * context): a task asked again, or answered with "A で", is not judged by its first request alone. Not the whole
 * conversation — the judgement stays one cheap turn however long the task is.
 */
export function buildJudgePrompt(input: JudgeInput): string {
  const lastRequest = input.lastRequest?.trim();
  const later = !!lastRequest && lastRequest !== input.prompt.trim();
  const previousReply = later ? input.previousReply?.trim() : "";
  return [
    "あなたはエージェントのタスクが「完了」か「要対応」かを、最後の返答から判定します。JSON だけを返してください。",
    'ほかの文章・コードブロック・前置きは書かないこと。形式: {"result": "finished|needs_action", "reason": "<日本語で 60 字以内の理由>", "question": "<最後の返答が利用者に答え・選択・確認・作業をはっきり求めている文があるときだけ、その問いを 1 文。待っている・判断は要らない・後で聞くと書いた返答では省く>", "choices": ["<最後の返答が挙げた選択肢を、そのまま返信として送れる文で 0〜4 個>"]}',
    "- finished（完了）: 依頼された作業を終えて、その結果を報告している",
    "- needs_action（要対応）: 利用者に質問・選択・確認・作業を求めて止まっている",
    ...(later ? ["- このタスクは何度かやり取りしている。最後の返答が「最後のターンの依頼」に応えたかで決める（「依頼」は最初の依頼で、文脈として読む。「前のターンの返答」は最後のターンの依頼が答えている相手）"] : []),
    "",
    "## 依頼",
    `title: ${oneLine(input.title)}`,
    `prompt: ${oneLine(input.prompt).slice(0, JUDGE_CHARS.prompt)}`,
    ...(previousReply ? ["", "## 前のターンの返答", previousReply.slice(0, JUDGE_CHARS.previousReply)] : []),
    ...(later ? ["", "## 最後のターンの依頼", lastRequest.slice(0, JUDGE_CHARS.lastRequest)] : []),
    "",
    "## 最後の返答",
    input.lastReply.trim().slice(0, JUDGE_CHARS.lastReply),
  ].join("\n");
}

/** The first JSON object whose `result` is finished / needs_action (same scan as `parseSuggestion`, which also skips the echoed format line). */
export function parseJudgement(text: string): TaskJudgement {
  for (const candidate of jsonCandidates(text)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const obj = parsed as { result?: unknown; reason?: unknown; question?: unknown; choices?: unknown };
    if (obj?.result !== "finished" && obj?.result !== "needs_action") continue;
    const reason = typeof obj.reason === "string" ? oneLine(obj.reason).slice(0, REASON_CHARS) : "";
    const question = obj.result === "needs_action" && typeof obj.question === "string" ? oneLine(obj.question).slice(0, ASK_CHARS) : "";
    const choices = obj.result === "needs_action" && Array.isArray(obj.choices) ? obj.choices.filter((c): c is string => typeof c === "string").map((c) => oneLine(c).slice(0, ASK_CHARS)).filter(Boolean).slice(0, ASK_CHOICES) : [];
    return { result: obj.result, reason: reason || "（理由なし）", ...(question ? { question } : {}), ...(choices.length ? { choices } : {}) };
  }
  throw new Error(`no judgement in the answer: ${oneLine(text).slice(0, 200)}`);
}
