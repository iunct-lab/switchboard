/**
 * The makers and the settings of each output (`outline build`'s links step, after every scope is counted). One runner call per
 * scope that has a non-bare output: it reads the lines an output is made from and names who makes it (`MAKERS`) and which
 * settings decide it. The settings are the settings of all scopes, given ids in the prompt (`s1`, …); the outputs of a scope are
 * `o1`, … over its non-bare outputs.
 *
 * The answer is checked by the machine: every output once, no unknown output id, one or more makers of the vocabulary, and only
 * the ids of the list. A check that fails is asked again with the problems, three times at most; then the scope's outputs stay
 * without the field, and the page says so. A runner error is not a failed answer: it propagates, as it does in the group step.
 * Nothing of an earlier build is read, and no name, fact or count of an output or setting is changed.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { UnitRun } from "./outline-facts.ts";
import { jsonObjectOf, MAKERS, type OutlineCount, PROMPT_DIR, pool } from "./outline.ts";

type Output = OutlineCount["outputs"][number];
type Setting = OutlineCount["settings"][number];
type Maker = (typeof MAKERS)[number];

const Answer = z.object({
  outputs: z.array(
    z.object({ id: z.string(), makers: z.array(z.string()), settings: z.array(z.string()).default([]), unsure: z.string().nullish() }),
  ),
});
type Answer = z.infer<typeof Answer>;

/** The most settings an output names: the ones that decide it directly (the prompt says the same number, most direct first; the rest are cut). */
const MAX_SETTINGS = 5;

const linksPromptFile = join(PROMPT_DIR, "links.md");

/** The lines an output is made from: its own `where`, else the `file:line` of each of its members. */
const linesOf = (o: Output): string[] => (o.where ? [o.where] : o.members.map((m) => `${m.file}:${m.line}`));

/** The links prompt: the fixed instructions with the outputs of one scope and the settings of all scopes put in. */
function linksPrompt(outputs: { id: string; o: Output }[], settings: { id: string; s: Setting }[]): string {
  const table = outputs.map(({ id, o }) => ({
    id,
    name: o.name,
    place: o.place,
    what: o.what,
    shownWhen: o.shownWhen ?? null,
    writtenWhen: [...new Set(o.members.map((m) => m.when).filter((w) => w !== ""))],
    lines: linesOf(o),
    data: o.data,
    actions: o.actions,
  }));
  const list = settings.map(({ id, s }) => ({ id, name: s.name, what: s.what, key: s.key ?? null, where: s.where ?? null }));
  return readFileSync(linksPromptFile, "utf8")
    .replace("{SETTINGS}", () => JSON.stringify(list, null, 1))
    .replace("{OUTPUTS}", () => JSON.stringify(table, null, 1));
}

/** The machine's checks of an answer: every output once, no unknown id, makers from the vocabulary (at least one), settings from the list. */
function problemsOf(outputIds: string[], settingIds: Set<string>, answer: Answer): Record<string, string[]> | undefined {
  const seen = new Map<string, number>();
  for (const x of answer.outputs) seen.set(x.id, (seen.get(x.id) ?? 0) + 1);
  const known = new Set(outputIds);
  const vocabulary = MAKERS as readonly string[];
  const problems: Record<string, string[]> = {
    missing: outputIds.filter((id) => !seen.has(id)),
    duplicate: [...seen].filter(([, n]) => n > 1).map(([id]) => id),
    unknown_output: [...seen.keys()].filter((id) => !known.has(id)),
    unknown_maker: answer.outputs.filter((x) => x.makers.some((m) => !vocabulary.includes(m))).map((x) => x.id),
    no_maker: answer.outputs.filter((x) => x.makers.length === 0).map((x) => x.id),
    unknown_setting: answer.outputs.filter((x) => x.settings.some((s) => !settingIds.has(s))).map((x) => x.id),
  };
  const bad = Object.fromEntries(Object.entries(problems).filter(([, v]) => v.length > 0));
  return Object.keys(bad).length ? bad : undefined;
}

/**
 * The outputs of one scope with their links. A scope with no non-bare output asks no runner. After three failed answers the
 * outputs come back as they were (no `links`).
 */
async function linksOfScope(
  count: OutlineCount,
  settings: { id: string; s: Setting }[],
  run: UnitRun,
  log?: (line: string) => void,
): Promise<Output[]> {
  const asked = count.outputs.filter((o) => !o.bare);
  if (!asked.length) return count.outputs;
  const outputs = asked.map((o, i) => ({ id: `o${i + 1}`, o }));
  const outputIds = outputs.map((x) => x.id);
  const settingIds = new Set(settings.map((x) => x.id));
  const base = linksPrompt(outputs, settings);
  let prompt = base;
  let answer: Answer | undefined;
  let asks = 0;
  while (!answer && asks < 3) {
    asks++;
    // a runner error is not an answer: it is not caught here
    const text = await run(prompt);
    let problems: Record<string, string[]> | undefined;
    try {
      const parsed = Answer.parse(jsonObjectOf(text));
      problems = problemsOf(outputIds, settingIds, parsed);
      if (!problems) answer = parsed;
    } catch (e) {
      problems = { unreadable: [(e as Error).message.slice(0, 200)] };
    }
    if (!answer) prompt = `${base}\n\n前の答えは機械の確かめに落ちた。直して全部を返す: ${JSON.stringify(problems)}`;
  }
  if (!answer) {
    log?.(`${count.scope}: 作る者と設定が 3 回とも確かめに落ちたので、空のまま出す`);
    return count.outputs;
  }
  log?.(`${count.scope}: 作る者と設定を ${asks} 回聞いた（アウトプット ${outputs.length}）`);
  const idOf = new Map(outputs.map((x) => [x.o, x.id]));
  const byId = new Map(answer.outputs.map((x) => [x.id, x]));
  // a name that two settings share is shown with its key, so the reader can find the one meant
  const nameOf = new Map(settings.map(({ id, s }) => [id, s.key && settings.some((x) => x.id !== id && x.s.name === s.name) ? `${s.name}（${s.key}）` : s.name]));
  return count.outputs.map((o) => {
    const id = idOf.get(o);
    if (!id) return o;
    const x = byId.get(id)!;
    return {
      ...o,
      links: { makers: [...new Set(x.makers)] as Maker[], settings: [...new Set(x.settings.map((s) => nameOf.get(s)!))].slice(0, MAX_SETTINGS), unsure: x.unsure ?? null },
    };
  });
}

/**
 * Adds the links to the counts of every scope. The scopes are asked `parallel` at a time; the counts come back in the same order,
 * with the same names, facts and counts, and each non-bare output with an answer has `links`.
 */
export async function addLinks(
  counts: OutlineCount[],
  run: UnitRun,
  o: { parallel: number; log?: (line: string) => void },
): Promise<OutlineCount[]> {
  const settings = counts.flatMap((c) => c.settings).map((s, i) => ({ id: `s${i + 1}`, s }));
  const outputs: Output[][] = counts.map((c) => c.outputs);
  const asking = counts.map((_, i) => i).filter((i) => counts[i]!.outputs.some((x) => !x.bare));
  // after an error no scope is started, and the calls under way are waited for: none is left running, and each adds its usage
  const errors: unknown[] = [];
  await pool(asking, o.parallel, async (i) => {
    if (errors.length) return;
    try {
      outputs[i] = await linksOfScope(counts[i]!, settings, run, o.log);
    } catch (e) {
      errors.push(e);
    }
  });
  if (errors.length) throw errors[0];
  return counts.map((c, i) => ({ ...c, outputs: outputs[i]! }));
}
