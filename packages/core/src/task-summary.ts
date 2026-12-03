import type { AgentEvent, EventEnvelope, OverviewBacklog, OverviewSettings, RunnerAdapter, RunnerId, OverviewSummary } from "@switchboard/protocol";
import { transcriptLines } from "./recap.ts";
import { jsonCandidates, oneLine, readOnlyMode, runSuggestionTurn } from "./suggest-llm.ts";

/** Each sentence of the answer is cut to this; the prompt asks for much less, a model that ignores it must not fill the screen. */
const SENTENCE_CHARS = 200;
const MAX_DONE = 5;
const MAX_CHANGES = 20;
/** How much of the Backlog's aim and children goes into the prompt, in characters. */
const BACKLOG_CHARS = 1000;
/** The first request, in characters. */
const REQUEST_CHARS = 1200;
/** The Task's title, in characters. */
const TITLE_CHARS = 200;

export interface SummaryInput {
  title: string;
  firstRequest: string;
  /** The aim and child Tasks of the Issue the Task runs; null = none is stored. */
  backlog: Pick<OverviewBacklog, "aim" | "children"> | null;
  /** The summary this one continues from; null = the first. */
  previous: OverviewSummary | null;
  /** The record since the previous summary, as `summaryLines` made it. */
  lines: string;
}

function backlogText(b: SummaryInput["backlog"]): string {
  if (!b) return "";
  const children = b.children.map((c) => `- #${c.number} ${oneLine(c.title)}（${c.closed ? "閉じた" : "開いている"}）`).join("\n");
  const text = [`ねらい: ${oneLine(b.aim)}`, ...(children ? ["子 Task:", children] : [])].join("\n");
  return text.slice(0, BACKLOG_CHARS);
}

/**
 * The prompt: instructions, the request, the Backlog's aim, the previous summary, then the record since it. The
 * record is `chars` at most (`summaryLines` keeps the newest part); everything else is capped, so one turn's input does not
 * grow with the Task.
 */
export function buildSummaryPrompt(input: SummaryInput, chars: number): string {
  const backlog = backlogText(input.backlog);
  return [
    "あなたはエージェントのタスクの記録を読み、いまの状況を要約します。JSON だけを返してください。",
    "ほかの文章・コードブロック・前置きは書かないこと。記録に無いことは書かない。",
    `形式: {"now": "<いま何をしている途中か。1 文>", "next": "<次にすること。1 文>", "done": ["<これまでに済ませたこと>", …（5 つまで）], "changes": [{"at": "HH:MM（記録の時刻。分からなければ空）", "text": "<方針を切り替えた・想定外が起きたこと>"}]}`,
    "- changes は、案をやめて別の案にした・失敗して進め方を変えた・利用者の指示で向きが変わった、といった切り替えだけ。無ければ空の配列",
    "- changes は新しい 20 まで",
    "- 各文は日本語で 100 字以内",
    ...(input.previous ? ["- 「前の要約」に、その後の記録を反映して書き直す（前の要約にある done と changes は、記録で覆らない限り残す）"] : []),
    "",
    "## 依頼",
    `title: ${oneLine(input.title).slice(0, TITLE_CHARS)}`,
    `最初の依頼: ${oneLine(input.firstRequest).slice(0, REQUEST_CHARS)}`,
    ...(backlog ? ["", "## Backlog", backlog] : []),
    ...(input.previous ? ["", "## 前の要約", JSON.stringify(input.previous)] : []),
    "",
    input.previous ? "## 前の要約より後の記録" : "## 記録",
    input.lines.slice(-chars),
  ].join("\n");
}

const hhmm = (ts: number) => new Date(ts).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "Asia/Tokyo" });

/**
 * The record after `afterSeq` as lines (`transcriptLines`), each turn headed by its start time so the model can date a
 * change. The newest part is kept when it is longer than `maxChars`; the turn the cut lands in keeps its time line.
 */
export function summaryLines(events: EventEnvelope[], afterSeq: number, maxChars: number): string {
  const parts: Array<{ head: string; body: string }> = [];
  let turn: AgentEvent[] = [];
  let turnTs = 0;
  const flush = () => {
    const body = transcriptLines(turn, maxChars);
    if (body) parts.push({ head: `[${hhmm(turnTs)}]`, body });
    turn = [];
  };
  for (const env of events) {
    if (env.seq <= afterSeq) continue;
    if (env.ev.t === "message.delta" && env.ev.role === "user" && turn.some((e) => e.t !== "message.delta" || e.role !== "user")) flush();
    if (turn.length === 0) turnTs = env.ts;
    turn.push(env.ev);
  }
  flush();
  // newest turn first, while it fits; the turn that does not fit keeps its time line and the tail of its lines
  let out = "";
  for (let i = parts.length - 1; i >= 0; i--) {
    const { head, body } = parts[i]!;
    const room = maxChars - out.length - (out ? 1 : 0) - head.length - 1;
    if (room <= 0) break;
    const text = `${head}\n${body.length > room ? body.slice(body.length - room) : body}`;
    out = out ? `${text}\n${out}` : text;
    if (body.length > room) break;
  }
  return out;
}

const sentence = (v: unknown): string => (typeof v === "string" ? oneLine(v).slice(0, SENTENCE_CHARS) : "");

/** The first JSON object with a non-empty `now` (same scan as `parseJudgement`, which also skips the echoed format line). Missing fields come in empty; over the caps, the newest `done` and `changes` are kept (the prompt asks to append to the previous ones). */
export function parseSummary(text: string): OverviewSummary {
  for (const candidate of jsonCandidates(text)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const o = parsed as { now?: unknown; next?: unknown; done?: unknown; changes?: unknown };
    if (!o || typeof o !== "object" || typeof o.now !== "string") continue;
    const done = Array.isArray(o.done) ? o.done.map(sentence).filter(Boolean).slice(-MAX_DONE) : [];
    const changes = Array.isArray(o.changes)
      ? o.changes
          .map((c: { at?: unknown; text?: unknown }) => ({ at: typeof c?.at === "string" && /^\d{1,2}:\d{2}$/.test(c.at.trim()) ? c.at.trim() : "", text: sentence(c?.text) }))
          .filter((c) => c.text)
          .slice(-MAX_CHANGES)
      : [];
    const now = sentence(o.now);
    if (!now) continue;
    return { now, next: sentence(o.next), done, changes };
  }
  throw new Error(`no summary in the answer: ${oneLine(text).slice(0, 200)}`);
}

export interface SummarizeOptions {
  adapters: Map<RunnerId, RunnerAdapter>;
  settings: OverviewSettings;
  /** Directory the turn runs in: the daemon's data dir, never a repository the agent could edit. */
  cwd: string;
  onUsage?: (runner: RunnerId, ev: Extract<AgentEvent, { t: "usage" }>) => void;
  signal?: AbortSignal;
  log?: (msg: string) => void;
}

/** One read-only turn of the configured runner. There is no stand-in: without a summary the screen still shows the record's part. Throws when it cannot answer. */
export async function summarizeTask(input: SummaryInput, opts: SummarizeOptions): Promise<OverviewSummary & { runner: RunnerId; model: string }> {
  const { runner, model, effort, inputChars, timeoutMs } = opts.settings;
  const adapter = opts.adapters.get(runner);
  if (!adapter) throw new Error(`${runner} is not installed`);
  const ro = readOnlyMode(adapter);
  if (ro.unconstrained && adapter.permissionModes?.length) throw new Error(`${runner} has no read-only permission mode`);
  const signal = opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  const text = await runSuggestionTurn({ adapter, cwd: opts.cwd, model, effort, permissionMode: ro.mode, onUsage: (ev) => opts.onUsage?.(runner, ev), log: opts.log }, buildSummaryPrompt(input, inputChars), signal);
  return { ...parseSummary(text), runner, model };
}
