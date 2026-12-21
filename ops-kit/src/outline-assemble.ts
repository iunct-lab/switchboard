/**
 * The overview of one scope, made from its units' facts (`outline build`'s assembly step; the facts come from outline-facts.ts).
 * Nothing here adds or drops a fact; it only shapes them into outputs:
 * - a screen's sections: one section is one output (its title, the place is the screen, its line is the file's line);
 *   a notice (a line with no title) goes on the first section of its file, or into one output of its own when the file has none.
 * - the writes of a scope: one row per file and sink (`<file>#<sink>`). The rows are named as outputs by one runner call (the
 *   group prompt). Its answer is checked by the machine: every row once, no unknown row, no output of two places, unique names.
 *   A check that fails is asked again with the problems, twice at most; then each row is an output of its own (not kept, so
 *   the next run asks again). The place of an output comes from its sink, not from the answer.
 * - a scope's settings: one setting per fact, with its key and place. No runner.
 * The names of the groups are kept in `<stateDir>/groups/<scope>.json`: when the set of rows is the same, the kept names are used
 * without a call; when it differs, the kept grouping is given to the runner to keep, add the new rows to, and drop the gone ones.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { Fact, UnitResult, UnitRun } from "./outline-facts.ts";
import { jsonObjectOf, PROMPT_DIR, type Ask, type OutlineCount, type Scope, type Unit } from "./outline.ts";

type Output = OutlineCount["outputs"][number];
type Member = Output["members"][number];
export type Group = NonNullable<OutlineCount["groups"]>;
type Sink = Extract<Fact, { kind: "write" }>["sink"];
type Place = Output["place"];
type Section = Extract<Fact, { kind: "section" }>;
type Notice = Extract<Fact, { kind: "notice" }>;

export type AssembleOptions = { run: UnitRun; stateDir: string; log?: (line: string) => void };

/** The key of a unit's result in a map: its file and its question. */
export const resultKey = (file: string, ask: string): string => `${file}\n${ask}`;

/** The entries a scope's units with a result cover, named `<scope>:<entry>` (the covers are the skeleton's, not the kept result's). */
export function coveredOf(scope: Scope, results: Map<string, UnitResult>): string[] {
  const names = new Set<string>();
  for (const u of scope.units) if (results.has(resultKey(u.file, u.ask))) for (const c of u.covers) names.add(`${scope.id}:${c}`);
  return [...names];
}

const SINK_PLACE: Record<Sink, Place> = { file: "マシンのファイル", git: "リポジトリ", service: "外のサービス", app: "動いている版", cloud: "クラウド", notify: "通知" };
const ALWAYS = new Set(["常に", "always"]);

const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];

/** The units of a scope, one per file and question (a unit listed twice in one scope keeps the union of its entries and texts). */
function unitsOf(scope: Scope): Unit[] {
  const byKey = new Map<string, Unit>();
  for (const u of scope.units) {
    const k = resultKey(u.file, u.ask);
    const prev = byKey.get(k);
    if (!prev) {
      byKey.set(k, { ...u, covers: [...u.covers] });
      continue;
    }
    const texts = prev.texts || u.texts ? uniq([...(prev.texts ?? []), ...(u.texts ?? [])]) : undefined;
    // A name list is only kept when both listings have one: a listing with no names does not narrow the unit.
    const only = prev.only && u.only ? uniq([...prev.only, ...u.only]) : undefined;
    byKey.set(k, { ...prev, covers: uniq([...prev.covers, ...u.covers]), texts, only });
  }
  return [...byKey.values()];
}

type Item = { unit: Unit; result: UnitResult };
const itemsOf = (units: Unit[], results: Map<string, UnitResult>, ask: Ask): Item[] =>
  units.filter((u) => u.ask === ask).flatMap((unit) => {
    const result = results.get(resultKey(unit.file, unit.ask));
    return result ? [{ unit, result }] : [];
  });

/**
 * Whether a section or a notice is the scope's to show: a unit with `only` drops a fact whose exports (the parts that draw it) are
 * all outside its names. A fact with no exports is kept.
 */
const shownIn = (unit: Unit, f: Section | Notice): boolean => !unit.only?.length || !f.exports?.length || f.exports.some((e) => unit.only!.includes(e));

/**
 * The screen outputs: a titled section is one output; a notice goes on the first section of its file, or on an output of its own.
 * A section with no title (its words are in no text of the unit) is not an output: it goes on the first output of its file, folded
 * as the part's untitled sections, or on an output of its own when the part has no titled section and something to show.
 */
function screenOutputs(items: Item[]): Output[] {
  const out: Output[] = [];
  for (const { unit, result } of items) {
    const shown = result.facts.filter((f): f is Section | Notice => (f.kind === "section" || f.kind === "notice") && shownIn(unit, f));
    const sections = shown.filter((f): f is Section => f.kind === "section");
    const untitled = sections.filter((f) => !f.titled).map((f) => ({ title: f.title, line: f.line, what: f.what }));
    const notices = shown.filter((f): f is Notice => f.kind === "notice").map((n) => ({ title: n.title, line: n.line, shownWhen: n.shownWhen }));
    const made: Output[] = sections.filter((f) => f.titled).map((f) => ({
      name: f.title,
      place: "画面",
      what: f.what,
      shownWhen: f.shownWhen ?? undefined,
      where: `${result.file}:${f.line}`,
      data: f.data ?? [],
      actions: f.actions ?? [],
      unsure: f.unsure ?? undefined,
      notices: [],
      untitled: [],
      members: [],
      entries: unit.covers,
      part: result.file,
      partRole: result.role || undefined,
      bare: false,
    }));
    if (made.length && notices.length) made[0]!.notices = notices;
    if (made.length && untitled.length) made[0]!.untitled = untitled;
    if (!made.length && (notices.length || untitled.length)) {
      made.push({
        name: `${basename(result.file).replace(/\.[^.]+$/, "")} の案内と警告`,
        place: "画面",
        what: "この部品が題の無い案内・警告として出す文",
        data: [],
        actions: [],
        notices,
        untitled,
        members: [],
        entries: unit.covers,
        part: result.file,
        partRole: result.role || undefined,
        bare: true,
      });
    }
    out.push(...made);
  }
  return out;
}

/** A row: the writes of one file to one sink, as one line (its members are the facts). */
type Row = { id: string; file: string; sink: Sink; place: Place; role: string; targets: string[]; what: string[]; when: string[]; members: Member[]; entries: string[] };

function rowsOf(items: Item[]): Row[] {
  const rows = new Map<string, Row>();
  for (const { unit, result } of items) {
    for (const f of result.facts) {
      if (f.kind !== "write") continue;
      const id = `${result.file}#${f.sink}`;
      const row =
        rows.get(id) ??
        ({ id, file: result.file, sink: f.sink, place: SINK_PLACE[f.sink], role: result.role, targets: [], what: [], when: [], members: [], entries: [] } as Row);
      rows.set(id, row);
      row.targets = uniq([...row.targets, f.target]);
      row.what = uniq([...row.what, f.what]);
      row.when = uniq([...row.when, f.when ?? ""]);
      row.members.push({ file: result.file, line: f.line, target: f.target, when: f.when ?? "", what: f.what });
      row.entries = uniq([...row.entries, ...unit.covers]);
    }
  }
  return [...rows.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

const Answer = z.object({
  outputs: z.array(z.object({ name: z.string().min(1), what: z.string().default(""), rows: z.array(z.string()) })),
});
type Answer = z.infer<typeof Answer>;
const Saved = z.object({ rows: z.record(z.string(), z.string()), outputs: z.array(z.object({ name: z.string(), what: z.string() })) });
type Saved = z.infer<typeof Saved>;

/** The machine's checks of a grouping: every row once, no unknown row, one place per output, unique names, no empty output. */
function problemsOf(rows: Row[], answer: Answer): Record<string, string[]> | undefined {
  const sinkOf = new Map(rows.map((r) => [r.id, r.sink]));
  const seen = new Map<string, number>();
  for (const o of answer.outputs) for (const id of o.rows) seen.set(id, (seen.get(id) ?? 0) + 1);
  const names = answer.outputs.map((o) => o.name);
  const problems: Record<string, string[]> = {
    missing: rows.map((r) => r.id).filter((id) => !seen.has(id)),
    unknown: [...seen.keys()].filter((id) => !sinkOf.has(id)),
    twice: [...seen].filter(([, n]) => n > 1).map(([id]) => id),
    mixed_place: answer.outputs.filter((o) => uniq(o.rows.map((id) => sinkOf.get(id)).filter((s) => s !== undefined)).length > 1).map((o) => o.name),
    same_name: names.filter((n, i) => names.indexOf(n) !== i),
    empty_output: answer.outputs.filter((o) => o.rows.length === 0).map((o) => o.name),
  };
  const bad = Object.fromEntries(Object.entries(problems).filter(([, v]) => v.length > 0));
  return Object.keys(bad).length ? bad : undefined;
}

const groupPromptFile = join(PROMPT_DIR, "group.md");

/** The group prompt: the fixed instructions with the previous grouping and the rows put in. */
function groupPrompt(rows: Row[], previous: string): string {
  const table = rows.map((r) => ({ id: r.id, place: r.place, role: r.role, targets: r.targets, what: r.what, when: r.when }));
  return readFileSync(groupPromptFile, "utf8")
    .replace("{PREVIOUS}", () => previous)
    .replace("{ROWS}", () => JSON.stringify(table, null, 1));
}

/** The kept grouping of a scope, or undefined when there is none or it cannot be read (then the rows are asked again). */
function readSaved(file: string): Saved | undefined {
  try {
    const r = Saved.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

/** A kept grouping in the shape of an answer, so that it goes through the same checks before it is used again. */
function savedAnswer(saved: Saved): Answer {
  return { outputs: saved.outputs.map((x) => ({ name: x.name, what: x.what, rows: Object.keys(saved.rows).filter((id) => saved.rows[id] === x.name) })) };
}

/** The names of the rows of a grouping: each row's output name and that output's what. */
function namesOf(rows: Row[], assign: (id: string) => { name: string; what: string }): Map<string, { name: string; what: string }> {
  return new Map(rows.map((r) => [r.id, assign(r.id)]));
}

/**
 * The names of the rows of a scope (one call at most per try; the kept grouping is used when the rows are the same).
 * A grouping that fails the checks three times is not kept: each row becomes an output of its own.
 */
async function groupRows(scope: Scope, rows: Row[], o: AssembleOptions): Promise<{ names: Map<string, { name: string; what: string }>; groups: Group }> {
  // The scope id comes from the repository's skeleton: encoded, it cannot name a folder outside the state folder.
  const file = join(o.stateDir, "groups", `${encodeURIComponent(scope.id)}.json`);
  const saved = readSaved(file);
  const ids = rows.map((r) => r.id);
  if (saved && ids.length === Object.keys(saved.rows).length && ids.every((id) => id in saved.rows) && !problemsOf(rows, savedAnswer(saved))) {
    const what = new Map(saved.outputs.map((x) => [x.name, x.what]));
    const names = namesOf(rows, (id) => ({ name: saved.rows[id]!, what: what.get(saved.rows[id]!) ?? "" }));
    return { names, groups: { carried: true, asks: 0, fallback: false } };
  }
  const previous = saved
    ? "前回のまとめ（名前と行の組みを保つ。新しい行は入れ、無くなった行は外す）:\n" +
      JSON.stringify({ outputs: saved.outputs.map((x) => ({ name: x.name, what: x.what, rows: Object.keys(saved.rows).filter((id) => saved.rows[id] === x.name) })) }, null, 1)
    : "（前回のまとめは無い）";
  const base = groupPrompt(rows, previous);
  let prompt = base;
  let answer: Answer | undefined;
  let asks = 0;
  while (!answer && asks < 3) {
    asks++;
    const text = await o.run(prompt);
    let problems: Record<string, string[]> | undefined;
    try {
      const parsed = Answer.parse(jsonObjectOf(text));
      problems = problemsOf(rows, parsed);
      if (!problems) answer = parsed;
    } catch (e) {
      problems = { unreadable: [(e as Error).message.slice(0, 200)] };
    }
    if (!answer) prompt = `${base}\n\n前の答えは機械の確かめに落ちた。直して全部を返す: ${JSON.stringify(problems)}`;
  }
  if (!answer) {
    o.log?.(`${scope.id}: まとめが 3 回とも確かめに落ちたので、行ごとに 1 つのアウトプットで出す`);
    const used = new Set<string>();
    const names = namesOf(rows, (id) => {
      const row = rows.find((r) => r.id === id)!;
      let name = row.targets[0] ?? row.id;
      if (used.has(name)) name = `${name}（${row.id}）`;
      used.add(name);
      return { name, what: row.what.join("；") };
    });
    return { names, groups: { carried: false, asks, fallback: true } };
  }
  const outputs = answer.outputs.map((x) => ({ name: x.name, what: x.what }));
  const assigned: Record<string, string> = {};
  for (const x of answer.outputs) for (const id of x.rows) assigned[id] = x.name;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ rows: assigned, outputs } satisfies Saved, null, 1));
  const what = new Map(outputs.map((x) => [x.name, x.what]));
  o.log?.(`${scope.id}: まとめを ${asks} 回聞いた（行 ${rows.length}、アウトプット ${outputs.length}）`);
  return { names: namesOf(rows, (id) => ({ name: assigned[id]!, what: what.get(assigned[id]!) ?? "" })), groups: { carried: false, asks, fallback: false } };
}

/** The outputs of the rows, grouped by their names (in the order of the rows). */
function outputsOf(rows: Row[], names: Map<string, { name: string; what: string }>): Output[] {
  const byName = new Map<string, Row[]>();
  for (const r of rows) byName.set(names.get(r.id)!.name, [...(byName.get(names.get(r.id)!.name) ?? []), r]);
  return [...byName].map(([name, rs]) => {
    const whens = uniq(rs.flatMap((r) => r.when)).filter((w) => w !== "");
    const always = whens.length === 0 || whens.some((w) => ALWAYS.has(w));
    return {
      name,
      place: rs[0]!.place,
      what: names.get(rs[0]!.id)!.what,
      shownWhen: always ? undefined : whens.join("；"),
      data: [],
      actions: [],
      notices: [],
      bare: false,
      untitled: [],
      members: rs.flatMap((r) => r.members),
      entries: uniq(rs.flatMap((r) => r.entries)),
    };
  });
}

/**
 * The count of one scope from the results of its units. `results` is keyed by `resultKey` (every unit of the scope that has a
 * result is in it; a unit with no result is not covered). The run record (`run`) is set by the caller.
 */
export async function assembleScope(scope: Scope, results: Map<string, UnitResult>, o: AssembleOptions): Promise<OutlineCount> {
  const units = unitsOf(scope);
  const screen = screenOutputs(itemsOf(units, results, "sections"));
  const rows = rowsOf(itemsOf(units, results, "writes"));
  let grouped: Output[] = [];
  let groups: Group | undefined;
  if (rows.length) {
    const g = await groupRows(scope, rows, o);
    grouped = outputsOf(rows, g.names);
    groups = g.groups;
  }
  const settings = itemsOf(units, results, "settings").flatMap(({ unit, result }) =>
    result.facts.flatMap((f) => (f.kind === "setting" ? [{ name: f.label, what: f.what, key: f.key, where: `${result.file}:${f.line}`, entries: unit.covers }] : [])),
  );
  return { scope: scope.id, covered: coveredOf(scope, results), groups, outputs: [...screen, ...grouped], settings, actions: [] };
}
