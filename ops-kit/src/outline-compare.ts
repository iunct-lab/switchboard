/**
 * `ops-kit outline compare <stateA> <stateB> [--gold <file>]`: how far two runs agree on the facts. Each state is a `--state`
 * folder of `outline build` (its `units/*.json`, the facts of each unit, outline-facts.ts). A write is named by its key
 * `<file>#<sink>`, a setting by `<file>#<key>`. A titled section has no key: in each file, a section of one run is paired with a
 * section of the other that has the same title (spaces aside) or a line within 3, one to one, the nearest first. A section with
 * no title and a notice are not counted. For each kind it prints how many each run has, how many both have, how many either has,
 * and the agreement (both / either).
 *
 * `--gold <file>` checks each run against a hand-made list (`{"<file>": {"req": [["<sink>", <line>]…], "opt": […]}}`): a `req`
 * sink that the file's writes do not have is a miss; a file with neither `req` nor `opt` that has a write is a false report.
 * It judges no run, it only counts and names; the exit code is 0 unless a folder cannot be read or the gold file is wrong (2).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { UnitResult } from "./outline-facts.ts";

const KINDS = ["write", "setting", "section"] as const;
type Kind = (typeof KINDS)[number];

const norm = (s: string): string => s.replace(/\s+/g, "");

/** The keys of the writes and the settings of a run's units. */
export function factKeys(results: UnitResult[]): Record<"write" | "setting", Set<string>> {
  const keys: Record<"write" | "setting", Set<string>> = { write: new Set(), setting: new Set() };
  for (const r of results) {
    for (const f of r.facts) {
      if (f.kind === "write") keys.write.add(`${r.file}#${f.sink}`);
      else if (f.kind === "setting") keys.setting.add(`${r.file}#${f.key}`);
    }
  }
  return keys;
}

/** The titled sections of a run's units (a section with no title is not an output, so it is not counted). */
function sectionsOf(results: UnitResult[]): { file: string; title: string; line: number }[] {
  return results.flatMap((r) => r.facts.flatMap((f) => (f.kind === "section" && f.titled !== false ? [{ file: r.file, title: f.title, line: f.line }] : [])));
}

/**
 * How many sections both runs draw: the largest pairing, in each file, of a section of `a` with a section of `b` that has the
 * same title (spaces aside) or a line within 3, each section used once. The largest pairing does not depend on the order of
 * the runs.
 */
export function pairedSections(a: { file: string; title: string; line: number }[], b: { file: string; title: string; line: number }[]): number {
  const match = (x: { file: string; title: string; line: number }, y: { file: string; title: string; line: number }): boolean =>
    x.file === y.file && (norm(x.title) === norm(y.title) || Math.abs(x.line - y.line) <= 3);
  const partner: (number | undefined)[] = new Array(b.length);
  const tryPair = (i: number, seen: Set<number>): boolean => {
    for (let k = 0; k < b.length; k++) {
      if (seen.has(k) || !match(a[i]!, b[k]!)) continue;
      seen.add(k);
      if (partner[k] === undefined || tryPair(partner[k]!, seen)) {
        partner[k] = i;
        return true;
      }
    }
    return false;
  };
  let both = 0;
  for (let i = 0; i < a.length; i++) if (tryPair(i, new Set())) both++;
  return both;
}

export type KindRow = { kind: Kind; a: number; b: number; both: number; either: number; pct: number };

/** Per kind: the count of each run, the count both have, the count either has, and the agreement (both over either; 100 when neither has any). */
export function compareStates(a: UnitResult[], b: UnitResult[]): KindRow[] {
  const ka = factKeys(a);
  const kb = factKeys(b);
  const sa = sectionsOf(a);
  const sb = sectionsOf(b);
  const sectionBoth = pairedSections(sa, sb);
  const row = (kind: Kind, na: number, nb: number, both: number): KindRow => {
    const either = na + nb - both;
    return { kind, a: na, b: nb, both, either, pct: either === 0 ? 100 : (both / either) * 100 };
  };
  return [
    row("write", ka.write.size, kb.write.size, [...ka.write].filter((k) => kb.write.has(k)).length),
    row("setting", ka.setting.size, kb.setting.size, [...ka.setting].filter((k) => kb.setting.has(k)).length),
    row("section", sa.length, sb.length, sectionBoth),
  ];
}

export const Gold = z.record(
  z.string(),
  z.object({
    req: z.array(z.tuple([z.string(), z.number().int()])).default([]),
    opt: z.array(z.tuple([z.string(), z.number().int()])).default([]),
    // The lines of the sections a screen part must draw (`req`) or may draw (`opt`).
    sections: z.object({ req: z.array(z.number().int()).default([]), opt: z.array(z.number().int()).default([]) }).optional(),
  }),
);
export type GoldReport = { req: number; hit: number; missed: string[]; wrong: string[] };

/**
 * One run against the gold list: each `req` sink must be a write of its file; a file with no `req` and no `opt` must have no
 * write; each `sections.req` line must have a section of its file within 3 lines.
 */
export function checkGold(gold: z.infer<typeof Gold>, results: UnitResult[]): GoldReport {
  const report: GoldReport = { req: 0, hit: 0, missed: [], wrong: [] };
  for (const [file, g] of Object.entries(gold)) {
    const sinks = new Set<string>();
    for (const r of results) if (r.file === file) for (const f of r.facts) if (f.kind === "write") sinks.add(f.sink);
    for (const [sink, line] of g.req) {
      report.req++;
      if (sinks.has(sink)) report.hit++;
      else report.missed.push(`${file}:${line} ${sink}`);
    }
    if (g.req.length === 0 && g.opt.length === 0 && sinks.size > 0) report.wrong.push(`${file} (${[...sinks].join(", ")})`);
    const lines: number[] = [];
    for (const r of results) if (r.file === file) for (const f of r.facts) if (f.kind === "section") lines.push(f.line);
    for (const line of g.sections?.req ?? []) {
      report.req++;
      if (lines.some((l) => Math.abs(l - line) <= 3)) report.hit++;
      else report.missed.push(`${file}:${line} section`);
    }
  }
  return report;
}

/** The facts of a state: each `units/*.json` that reads as a unit result. A state with no units folder is refused. */
function readUnits(state: string): UnitResult[] {
  const dir = join(state, "units");
  if (!existsSync(dir)) throw new Error(`${state}: units の folder が無い（outline build の --state）`);
  return readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .sort()
    .map((n) => {
      try {
        return UnitResult.parse(JSON.parse(readFileSync(join(dir, n), "utf8")));
      } catch (e) {
        throw new Error(`${dir}/${n}: ${(e as Error).message.split("\n")[0]}`);
      }
    });
}

const USAGE = "outline compare <stateA> <stateB> [--gold <file>]";

/** Exit 0 = the table was printed; 2 = a misuse, or a folder or the gold file that cannot be read. */
export function runOutlineCompare(args: string[], io: { out: (s: string) => void; err: (s: string) => void }): number {
  const positional: string[] = [];
  let goldPath: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--gold" && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--")) goldPath = args[++i];
    else if (args[i]!.startsWith("--")) {
      io.err(`usage: ${USAGE}`);
      return 2;
    } else positional.push(args[i]!);
  }
  if (positional.length !== 2) {
    io.err(`usage: ${USAGE}`);
    return 2;
  }
  const [stateA, stateB] = positional as [string, string];
  let a: UnitResult[];
  let b: UnitResult[];
  let gold: z.infer<typeof Gold> | undefined;
  try {
    a = readUnits(stateA);
    b = readUnits(stateB);
    if (goldPath) gold = Gold.parse(JSON.parse(readFileSync(goldPath, "utf8")));
  } catch (e) {
    io.err(`outline compare: ${(e as Error).message}`);
    return 2;
  }
  io.out(`outline compare: ${stateA} (a) vs ${stateB} (b)`);
  io.out(`facts: agree = both / either (100% when neither has any)`);
  for (const r of compareStates(a, b)) {
    io.out(`  ${r.kind}\ta=${r.a}\tb=${r.b}\tboth=${r.both}\teither=${r.either}\tagree=${r.pct.toFixed(1)}%`);
  }
  if (gold) {
    for (const [label, results] of [
      ["a", a],
      ["b", b],
    ] as const) {
      const g = checkGold(gold, results);
      io.out(`gold ${label}: req ${g.hit}/${g.req} hit; 漏れ ${g.missed.length}${g.missed.length ? ` (${g.missed.join("; ")})` : ""}; 誤り ${g.wrong.length}${g.wrong.length ? ` (${g.wrong.join("; ")})` : ""}`);
    }
  }
  return 0;
}
