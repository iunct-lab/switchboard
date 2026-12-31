import { choiceKey, isRecommendedChoice, type Ask, type AskAnswer, type Task } from "@switchboard/protocol";
import { carriesGrant, choiceParts } from "./asks.ts";
import { firstInstruction, type Item } from "./transcript.ts";

// ui-strings: value "[Switchboard" "（Task " "からの返信）" "（指揮からの連絡" "一時障害で止まった操作「" "利用者が AWS に" "利用者がまとめて" "ほかの Task で SSO" "利用者が " "を承認しました。続けてください。" "（方針 " "を適用: " "（進行型 job#" — what another Task, the conductor or the app sent, matched as the daemon writes them: a row does not say who sent it
const NOT_THE_PERSONS = /^(\[Switchboard|（Task [^）]*からの返信）|（指揮からの連絡|一時障害で止まった操作「|利用者が AWS に|利用者がまとめて|ほかの Task で SSO|（方針 \S+ を適用: |利用者が .* を承認しました。続けてください。$)|（進行型 job#\d+）$/;

/** The Issue numbers a text names; `owner/name#N` is another repository's. */
const numbersIn = (text: string): number[] => [...text.matchAll(/(?<![\w.-]\/[\w.-]+)#(\d+)(?!\w)/g)].map((m) => Number(m[1]));

/** Full-width and half-width read alike. */
const plain = (text: string) => text.normalize("NFKC");

const numberedAs = (a: Ask, n: number) => a.pbi?.number === n || a.issue?.number === n;

/** The choices that have a symbol (`A: …`), each with its symbol and the words after it. */
function symbolsOf(a: Ask): Array<{ key: string; choice: string; words: string }> {
  return a.choices.flatMap((choice) => {
    const key = choiceKey(choice);
    if (key === choice) return [];
    return [{ key: plain(key), choice, words: plain(choiceParts(choice).head.slice(key.length + 1)).replace(/[*`\s]/g, "") }];
  });
}

/** The lines of a reply that list `key` as a choice: `A: …`, `A（…`, `| A |`, `- A …`, `**A** …`. */
function optionLines(reply: string, key: string): string[] {
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // after a list, table or bold mark a space is enough; a bare line needs a delimiter
  const marked = new RegExp(`^\\s*(?:[-*+]\\s+|\\|\\s*|\\*\\*\\s*)+(?:\\*\\*\\s*)?${k}(?=$|[\\s:|)(.、*\\]])`);
  const bare = new RegExp(`^\\s*(?:#{1,6}\\s+|\\d+\\.\\s+)?${k}\\s*(?=[:|)(.、]|[—–]|-\\s)`);
  return plain(reply).split("\n").filter((l) => marked.test(l) || bare.test(l));
}

/**
 * The questions a reply of the Task asks: it names the Issue and lists two or more of the choices' symbols. Of several,
 * only those whose own words it writes out (`written`), when there are any.
 */
function listedIn(reply: string, asks: Ask[]): Array<{ ask: Ask; written: boolean }> {
  const numbers = numbersIn(reply);
  const found = asks.flatMap((ask) => {
    if (!numbers.some((n) => numberedAs(ask, n))) return [];
    const lines = symbolsOf(ask).map((s) => ({ ...s, lines: optionLines(reply, s.key) }));
    if (new Set(lines.filter((s) => s.lines.length).map((s) => s.key)).size < 2) return [];
    const written = lines.some((s) => s.words && s.lines.some((l) => l.replace(/[*`\s]/g, "").includes(s.words)));
    return [{ ask, written }];
  });
  const written = found.filter((f) => f.written);
  return written.length ? written : found;
}

/**
 * The Issues' open decisions to draw under a Task's conversation: those a reply of the Task asked (`listedIn`), and those
 * a reply of the person named by `#N`, both after the question was written.
 * `fromStart` false = older rows are still unread, so the first row held is not the first instruction.
 */
export function unrecordedAsks(asks: Ask[], task: Pick<Task, "id" | "workspaceId">, items: Item[], fromStart = true): Ask[] {
  const instruction = fromStart ? firstInstruction(items) : undefined;
  const open = asks.filter(
    (a) =>
      // asked on an Issue: another Task's approval, stop or question tool is answered in that Task, and recorded on no Issue
      a.route === "backlog" &&
      a.kind === "decision" &&
      (a.state === "open" || a.state === "held") &&
      a.answers.length > 0 &&
      a.choices.length > 0 &&
      !a.deferred &&
      a.task?.id !== task.id &&
      (a.workspace?.id ?? null) === task.workspaceId,
  );
  const shown = new Set<Ask>();
  for (const it of items) {
    const at = it.at ?? 0;
    if (it.kind === "assistant") for (const a of listedIn(it.text, open.filter((a) => a.at < at))) shown.add(a.ask);
    if (it.kind !== "user" || it === instruction || !it.text || NOT_THE_PERSONS.test(it.text)) continue;
    const numbers = numbersIn(it.text);
    for (const a of open) if (a.at < at && numbers.some((n) => numberedAs(a, n))) shown.add(a);
  }
  return open.filter((a) => shown.has(a));
}

/** The rows the Task wrote since the person or the app last wrote to it: a tool call between them splits one reply in rows. */
function lastTurn(items: Item[]): string[] {
  const rows = items.filter((it) => it.kind === "assistant" || it.kind === "user");
  const from = rows.map((it) => it.kind).lastIndexOf("user") + 1;
  return rows.slice(from).flatMap((it) => (it.kind === "assistant" ? [it.text] : []));
}

/** Whether a text has `key` standing by itself, in a list or in a sentence. */
const speaksOf = (text: string, key: string): boolean => new RegExp(`(?<![A-Za-z0-9])${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`).test(plain(text));

// what a reply that is only a choice's symbol is made of
const BARE = /^([^\s:、,。#?!]{1,12}?)(?:\s*(?:です|でお願いします|で))?。?$/;
const NUMBERED = /^#(\d+)\s*は\s*([^\s:、,。#?!]{1,12}?)(?:\s*(?:です|でお願いします|で))?$/;

// ui-strings: value "利用者の発言（Task の会話）:" — written on the Issue with the answer
const SAID = "利用者の発言（Task の会話）:";

/**
 * The answers a reply typed in the conversation is, to the questions on screen as it was sent: the whole text is one
 * symbol (the one question shown), or `#N は A` for each. Empty when any part fits no single question, or its question
 * is one that words do not answer (a permission sentence, a blocker): then nothing is recorded.
 */
export function typedAnswers(shown: Ask[], text: string, items: Item[]): Array<{ ask: Ask; answer: AskAnswer }> {
  const said = plain(text).trim();
  const alone = BARE.exec(said);
  const parts = alone
    ? [{ symbol: alone[1]!, asks: shown }]
    : said
        .split(/[、,。\n]+/)
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => {
          const hit = NUMBERED.exec(p);
          return { symbol: hit?.[2] ?? "", asks: hit ? shown.filter((a) => numberedAs(a, Number(hit[1]))) : [] };
        });
  const out: Array<{ ask: Ask; answer: AskAnswer }> = [];
  for (const { symbol, asks } of parts) {
    const [ask, ...more] = asks;
    if (!ask || more.length || out.some((o) => o.ask === ask) || carriesGrant(ask) || ask.blockers.length) return [];
    const symbols = symbolsOf(ask);
    const hits = symbols.filter((s) => s.key.toLowerCase() === symbol.toLowerCase());
    if (hits.length !== 1) return [];
    // a symbol alone answers the Task's last turn, so the last row of it that speaks of the symbols has to ask this question,
    // in words of its choices: a later one may ask something else by the same symbols, also while it names this Issue
    if (alone) {
      const last = lastTurn(items).reverse().find((text) => symbols.some((s) => speaksOf(text, s.key)));
      if (last === undefined || !listedIn(last, shown).some((l) => l.ask === ask && l.written)) return [];
    }
    const choice = hits[0]!.choice;
    const kept = !!ask.proceeding && isRecommendedChoice(choice, ask.recommendation);
    // quoted: no grant is read from a quoted line
    const note = [SAID, ...text.trim().split(/\r\n|\r|\n/).map((l) => `> ${l}`)].join("\n");
    const answer: AskAnswer = kept ? { kind: "confirm", ok: true } : { kind: "choice", choice, note };
    if (!ask.answers.includes(answer.kind)) return [];
    out.push({ ask, answer });
  }
  return out;
}

/** Whether a reply is made of choice symbols of the questions shown (`A`, `1A 2C です`, `#12 は B`): when it recorded nothing, the screen says so. */
export function looksLikeAnswer(shown: Ask[], text: string): boolean {
  const symbols = new Set(shown.flatMap(symbolsOf).map((s) => s.key.toLowerCase()));
  const parts = plain(text).replace(/#\d+\s*は/g, " ").replace(/(です|でお願いします|で)(?=[\s、,。]|$)/g, " ").split(/[\s、,。]+/).filter(Boolean);
  return parts.length > 0 && parts.every((p) => symbols.has(p.toLowerCase()) || symbols.has(p.replace(/^\d{1,2}/, "").toLowerCase()));
}
