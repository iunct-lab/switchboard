/**
 * What the steps of `ops-kit outline build` share: the runner as they see it (one prompt in, one answer out), the reading of an
 * answer, and the fixed instructions. The steps are the place of every file (outline-place.ts), the summary of the changes and the
 * details (outline-summary.ts), the page (outline-render.ts) and, when asked for, the duplicates (outline-dups-run.ts).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

/** The fixed instructions the kit ships. They say how to sort and to name, and hold no name and no number of any repository. */
export const PROMPT_DIR = join(import.meta.dir, "../outline/prompts");
/** The runners a page can be made by: only the ones the kit can read as the reviews are. */
export const RUNNERS = ["claude", "codex"] as const;

/** One call of a runner. `code`: the runner may read the checkout; else it has only the prompt. */
export type Ask = (prompt: string, opts?: { code?: boolean }) => Promise<string>;

/** A fixed instruction with its `{NAME}` places filled. */
export function promptOf(name: string, values: Record<string, string>): string {
  // one pass, so a `{NAME}` inside a value is not filled in its turn
  return readFileSync(join(PROMPT_DIR, `${name}.md`), "utf8").replace(/\{([A-Z]+)\}/g, (all, key: string) => values[key] ?? all);
}

/** The JSON object in a runner's answer: the text from its first `{` to its last `}` (a stray line of words around it is cut). */
export function jsonObjectOf(text: string): unknown {
  const t = text.trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("答えに JSON が無い");
  return JSON.parse(t.slice(start, end + 1));
}

/** An answer that does not hold: `ask` is told why and answers once more. */
export class AnswerRefused extends Error {}

/** Asks, reads the answer with `read`, and asks once more when it does not hold (with the reason). A second answer that does not hold is an error. */
export async function askChecked<T>(ask: Ask, prompt: string, read: (json: unknown) => T): Promise<T> {
  const attempt = async (p: string): Promise<T> => {
    const text = await ask(p);
    try {
      return read(jsonObjectOf(text));
    } catch (e) {
      throw new AnswerRefused(e instanceof z.ZodError ? e.issues.slice(0, 5).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") : (e as Error).message);
    }
  };
  try {
    return await attempt(prompt);
  } catch (e) {
    if (!(e instanceof AnswerRefused)) throw e;
    return attempt(`${prompt}\n\n# 前の答えの問題\n前の答えは次の理由で使えなかった。同じ仕事を最初からやり直し、全部を答える。\n${e.message}\n`);
  }
}

/** Runs `f` over `items`, `n` at a time. */
export async function pool<T>(items: T[], n: number, f: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await f(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
}
