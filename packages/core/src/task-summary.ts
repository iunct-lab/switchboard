import { isRecommendedChoice, type AgentEvent, type EventEnvelope, type OverviewBacklog, type OverviewSettings, type RunnerAdapter, type RunnerId, type OverviewSummary } from "@switchboard/protocol";
import type { WithChoice } from "./settings-choice.ts";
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
const MAX_CHOICES = 4;

/** Records that say how the Task stands and are not its work: after a turn's `session.end` they do not begin another turn. */
const STATE_RECORDS: ReadonlySet<AgentEvent["t"]> = new Set(["status", "stop.record", "usage", "quota", "background", "artifact.saved", "hook.progress", "classifier.decision"]);

/**
 * Whether the record ends where a turn ended: its last `session.end` is followed by state records only (no message, tool call or
 * new session). The reader of a stored `ask` (`summaryAskOf`) takes the same last `session.end` as the end of the turn.
 */
export function endsAtTurnEnd(events: EventEnvelope[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const t = events[i]!.ev.t;
    if (t === "session.end") return true;
    if (!STATE_RECORDS.has(t)) return false;
  }
  return false;
}

export interface SummaryInput {
  title: string;
  firstRequest: string;
  /** The aim and child Tasks of the Issue the Task runs; null = none is stored. */
  backlog: Pick<OverviewBacklog, "aim" | "children"> | null;
  /** The summary this one continues from; null = the first. */
  previous: OverviewSummary | null;
  /** The record since the previous summary, as `summaryLines` made it. */
  lines: string;
  /** The record ends where a turn ended (`endsAtTurnEnd`): only then is the last reply read for a question. */
  turnEnded: boolean;
  /** `lines` is the newest part of the whole record, which the previous summary read too (a summary made again with nothing new to read). */
  reread?: boolean;
}

function backlogText(b: SummaryInput["backlog"]): string {
  if (!b) return "";
  const children = b.children.map((c) => `- #${c.number} ${oneLine(c.title)}（${c.closed ? "閉じた" : "開いている"}）`).join("\n");
  const text = [`ねらい: ${oneLine(b.aim)}`, ...(children ? ["子 Task:", children] : [])].join("\n");
  return text.slice(0, BACKLOG_CHARS);
}

/**
 * The `ask` instruction. The candidates are made from the shape of what is asked when the reply names none, so a question put
 * without options still gets answers to press; a reply that asks nothing gives null.
 */
function askInstruction(turnEnded: boolean): string[] {
  if (!turnEnded) return ["- ask は null（ターンの途中の記録なので、問いは読まない）"];
  return [
    "- ask: 記録の最後の返答が、利用者に答え・選択・確認・作業をはっきり求めているときだけ、その問いを 1 文（question）と、そのまま返信として送れる答えの候補（choices）を 0〜4 個書く。そうでなければ null",
    "  - 返答が候補を挙げていれば、それを短い答えにして使う。挙げていなくても、聞かれている答えの形から候補を作る（はい／いいえ、どれか 1 つ、確認した／違う、など）。自由に書くしかない問いは、返答が名前を挙げた候補か「まだ」のような短い答えだけにする。作れなければ choices は空",
    "  - 何も求めていない・待っているだけ・後で聞くと書いた返答、作業の報告だけの返答は null。「許可します」の形の答えは作らない",
    "  - ask は最後の返答だけで決める。前の要約の問いは写さない",
    "  - background（何の話か・何が決まると進むか。200 字以内）と recommendation（choices の 1 つ choice と、その理由 why）は、返答に書いてあるときだけ足す。書いていなければ欄ごと省き、自分で考えて作らない",
    "  - 答える前に、利用者が画面の外で準備・操作・実物の確認をしないといけないときは hands を true にする（要らなければ欄ごと省く）。例: 「配備した版を実機で開いて、ボタンが出るか確認してください」→ {\"question\": \"実機でボタンが出るか\", \"choices\": [\"出る\", \"出ない\"], \"hands\": true}",
    "  - 例 1（候補を挙げた返答）: 「案 A（今のまま）と案 B（分ける）があります。どちらで進めますか」→ {\"question\": \"案 A と案 B のどちらで進めるか\", \"choices\": [\"案 A で進める\", \"案 B で進める\"]}",
    "  - 例 2（候補を挙げていない返答）: 「この機械で週次の同期を 1 回実行してよいですか」→ {\"question\": \"この機械で週次の同期を 1 回実行してよいか\", \"choices\": [\"はい\", \"いいえ\"]}",
    "  - 例 3（何も求めていない返答）: 「実装が終わり、PR を出しました。レビューを待っています」→ null",
  ];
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
    `形式: {"now": "<いま何をしている途中か。1 文>", "next": "<次にすること。1 文>", "done": ["<これまでに済ませたこと>", …（5 つまで）], "changes": [{"at": "HH:MM（記録の時刻。分からなければ空）", "text": "<方針を切り替えた・想定外が起きたこと>"}], "ask": {"question": "<利用者に求めていること。1 文>", "choices": ["<そのまま返信として送れる答え>", …（0〜4 個）], "background": "<返答に書いてあるときだけ>", "recommendation": {"choice": "<返答が推す choices の 1 つ>", "why": "<理由>"}（返答に書いてあるときだけ）} か null}`,
    "- changes は、案をやめて別の案にした・失敗して進め方を変えた・利用者の指示で向きが変わった、といった切り替えだけ。無ければ空の配列",
    "- changes は新しい 20 まで",
    "- 各文は日本語で 100 字以内",
    ...(input.previous ? ["- 「前の要約」に、その後の記録を反映して書き直す（前の要約にある done と changes は、記録で覆らない限り残す）"] : []),
    ...(input.reread ? ["- 下の記録は前の要約が読んだ分を含む。前の要約と重なる出来事を二重に書かない"] : []),
    ...askInstruction(input.turnEnded),
    "",
    "## 依頼",
    `title: ${oneLine(input.title).slice(0, TITLE_CHARS)}`,
    `最初の依頼: ${oneLine(input.firstRequest).slice(0, REQUEST_CHARS)}`,
    ...(backlog ? ["", "## Backlog", backlog] : []),
    // the question is read from the last reply alone: the previous one's is not copied
    ...(input.previous ? ["", "## 前の要約", JSON.stringify({ ...input.previous, ask: undefined })] : []),
    "",
    input.previous && !input.reread ? "## 前の要約より後の記録" : "## 記録",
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

/**
 * The answer's `ask`: a question of 200 characters, up to 4 choices of 200, a background of 200; a non-string or empty one is
 * dropped, an empty question is no ask. A recommendation that names none of the choices is dropped. `hands` is kept only when true.
 */
function parseAsk(v: unknown): OverviewSummary["ask"] {
  const o = v as { question?: unknown; choices?: unknown; background?: unknown; hands?: unknown; recommendation?: { choice?: unknown; why?: unknown } | null } | null;
  if (!o || typeof o !== "object") return null;
  const question = sentence(o.question);
  if (!question) return null;
  const choices = Array.isArray(o.choices) ? o.choices.map(sentence).filter(Boolean).slice(0, MAX_CHOICES) : [];
  const background = sentence(o.background);
  const named = sentence(o.recommendation?.choice);
  // kept as the choice's own text, however the answer named it
  const choice = named ? (choices.find((c) => c === named) ?? choices.find((c) => isRecommendedChoice(c, { choice: named }))) : undefined;
  return { question, choices, ...(background ? { background } : {}), ...(choice ? { recommendation: { choice, why: sentence(o.recommendation!.why) } } : {}), ...(o.hands === true ? { hands: true } : {}) };
}

/** The first JSON object with a non-empty `now` (same scan as `parseJudgement`, which also skips the echoed format line). Missing fields come in empty; over the caps, the newest `done` and `changes` are kept (the prompt asks to append to the previous ones). */
export function parseSummary(text: string, turnEnded = true): OverviewSummary {
  for (const candidate of jsonCandidates(text)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    const o = parsed as { now?: unknown; next?: unknown; done?: unknown; changes?: unknown; ask?: unknown };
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
    // `ask` is present only when the last reply was read for one (null = it asks nothing): mid-turn it is left out, as in an older summary
    return { now, next: sentence(o.next), done, changes, ...(turnEnded ? { ask: parseAsk(o.ask) } : {}) };
  }
  throw new Error(`no summary in the answer: ${oneLine(text).slice(0, 200)}`);
}

export interface SummarizeOptions {
  adapters: Map<RunnerId, RunnerAdapter>;
  settings: WithChoice<OverviewSettings>;
  /** Directory the turn runs in: the daemon's data dir, never a repository the agent could edit. */
  cwd: string;
  onUsage?: (runner: RunnerId, ev: Extract<AgentEvent, { t: "usage" }>, session: string | null) => void;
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
  const text = await runSuggestionTurn({ adapter, cwd: opts.cwd, model, effort, permissionMode: ro.mode, onUsage: (ev, session) => opts.onUsage?.(runner, ev, session), log: opts.log }, buildSummaryPrompt(input, inputChars), signal);
  return { ...parseSummary(text, input.turnEnded), runner, model };
}
