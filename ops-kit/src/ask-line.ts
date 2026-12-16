// Reading of a `## 判断待ち` comment's 進め方 line, and of the lines outside code fences, shared by the lint and the app.
// Nothing here decides whether work goes on: a question that says 推奨で進める is shown as one the work went on from,
// and every other question waits for the person.

/** Each line outside fences (``` / ~~~) with its index among the body's lines: the same reading as core's prereqsOf. */
export function* unfencedAt(body: string): Generator<[number, string]> {
  let fence: string | null = null;
  for (const [i, line] of body.replace(/\r\n/g, "\n").split("\n").entries()) {
    const before = fence;
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    fence = fence ? (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker ? null : fence) : (marker ?? null);
    if (!before && !fence) yield [i, line];
  }
}

/** Each line outside fences. */
export function* unfenced(body: string): Generator<string> {
  for (const [, line] of unfencedAt(body)) yield line;
}

/**
 * The 進め方 line of a `## 判断待ち` body (outside fences) as written: `**進め方**: 推奨で進める` or `**進め方**: 止めて待つ`,
 * either followed by `（種類: …）` (an older form, ignored) and `— <理由>` or nothing. null = no such line.
 */
export function proceedLine(body: string): { said: "recommended" | "wait" } | null {
  for (const line of unfenced(body)) {
    const m = /^\*\*進め方\*\*:\s*(推奨で進める|止めて待つ)\s*(?:[（(]\s*種類\s*[:：]\s*[^）)\s]+\s*[）)])?(?:\s|$)/.exec(line.trim());
    if (m) return { said: m[1] === "推奨で進める" ? "recommended" : "wait" };
  }
  return null;
}

/**
 * The words `ops-kit backlog view` puts on a `## 回答` the app has its own record of writing (the screen's, a saved
 * policy's, one a Task recorded from its conversation), and a stage's first instruction names: the answers to go on
 * from. A `## 回答` without them is a comment on the service — material to read, never what decides.
 */
export const ANSWER_ON_RECORD = "アプリの記録にある回答";

/**
 * The words `ops-kit backlog view` puts on a `## 判断待ち` the app has its own record of writing: a question whose 推奨で進める
 * recommendation a stage reads as the decision to go on from until the person confirms or overturns it (the prompts say so).
 */
export const DECISION_ON_RECORD = "アプリの記録にある問い";
