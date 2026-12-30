/**
 * The first step of `ops-kit outline build`: every file git has in the version gets a place. A runner sorts the files, by their
 * names and first comments, into the outputs they are for, the base under them, or unknown. The list comes from git and not from
 * a reading of the code, so a file written in a form nobody thought of is in it as well. A file with no place is an error: the
 * build stops with its name, and no page is written.
 */
import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import type { OutlineConfig } from "./config.ts";
import { type Ask, askChecked, promptOf } from "./outline.ts";

/** Where an output is mainly received (a fixed vocabulary: the page groups the outputs by it). */
export const PLACES = ["画面", "リポジトリ", "外のサービス", "通知", "マシンのファイル", "動いている版", "クラウド"] as const;
export const AUTO = ["auto", "manual", "both"] as const;
/** How much of a file is read for its first comment, and how much of the comment goes into the list. */
const HEAD_BYTES = 9000;
const COMMENT_CHARS = 130;

export type Output = { name: string; what: string; auto: (typeof AUTO)[number]; where: string[]; files: string[] };
export type Placement = { outputs: Output[]; base: { what: string; files: string[] }[]; unknown: string[] };
export type VersionFiles = { all: number; files: string[]; leftOut: { name: string; count: number }[] };
export type LeaveOut = NonNullable<OutlineConfig["leaveOut"]>;

/** The rule that leaves a file out (the first that matches), or undefined. */
export const ruleOf = (rules: LeaveOut, file: string): LeaveOut[number] | undefined => rules.find((r) => new RegExp(r.pattern).test(file));

/** The files of a version, without the ones a rule leaves out; each rule with the number of files it left out. */
export function sortOut(all: string[], rules: LeaveOut): VersionFiles {
  const count = new Map(rules.map((r) => [r, 0]));
  const files = all.filter((f) => {
    const rule = ruleOf(rules, f);
    if (rule) count.set(rule, count.get(rule)! + 1);
    return !rule;
  });
  return { all: all.length, files, leftOut: rules.map((r) => ({ name: r.name, count: count.get(r)! })) };
}

/** What a file says of itself in its first comment (a block, a front matter's `description`, or a line comment); "" when it says nothing, or is no text. */
export function firstCommentOf(checkout: string, file: string): string {
  let text: string;
  try {
    text = readFileSync(join(checkout, file), "utf8").slice(0, HEAD_BYTES);
  } catch {
    return ""; // a link to a folder, or to nothing
  }
  if (text.includes("\0")) return "";
  const comment = /\/\*\*([\s\S]*?)\*\//.exec(text)?.[1] ?? /^description:\s*(.*)/m.exec(text)?.[1] ?? /^(?:#|\/\/)(?!!)\s*(.+)$/m.exec(text)?.[1] ?? "";
  return comment.replace(/^\s*\* ?/gm, "").replace(/\s+/g, " ").trim().slice(0, COMMENT_CHARS);
}

/** Numbers written as `12` or `"12-18"`. */
function numbersOf(xs: (number | string)[]): number[] {
  return xs.flatMap((x) => {
    const range = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(String(x));
    if (!range) return [Number(x)];
    const [from, to] = [Number(range[1]), Number(range[2])];
    return Array.from({ length: Math.max(0, Math.min(to, from + 100_000) - from + 1) }, (_, i) => from + i);
  });
}

const Numbers = z.array(z.union([z.number(), z.string()])).default([]);
const Answer = z.object({
  outputs: z.array(z.object({ name: z.string().min(1), what: z.string(), auto: z.enum(AUTO), where: z.array(z.string()).default([]), files: Numbers })),
  base: z.array(z.object({ what: z.string().min(1), files: Numbers })).default([]),
  unknown: Numbers,
});

/** Reads the answer: each file goes to the first place that names it. A file no place names, or two outputs of one name, is an error. */
export function placementOf(files: string[], json: unknown): Placement {
  const a = Answer.parse(json);
  const placed = new Set<string>();
  const take = (xs: (number | string)[]): string[] =>
    numbersOf(xs).flatMap((n) => {
      const f = files[n - 1];
      if (f === undefined || placed.has(f)) return [];
      placed.add(f);
      return [f];
    });
  const outputs = a.outputs.map((o) => ({ ...o, files: take(o.files) }));
  const base = a.base.map((b) => ({ ...b, files: take(b.files) }));
  const unknown = take(a.unknown);
  const lost = files.filter((f) => !placed.has(f));
  if (lost.length) throw new Error(`置き場所の無いファイルが ${lost.length} 本ある: ${lost.join(", ")}`);
  const names = outputs.map((o) => o.name);
  const twice = names.filter((n, i) => names.indexOf(n) !== i);
  if (twice.length) throw new Error(`同じ名前のアウトプットがある: ${twice.join(", ")}`);
  // an output no file is for is not something the version puts out
  return { outputs: outputs.filter((o) => o.files.length), base: base.filter((b) => b.files.length), unknown };
}

/** Asks for the place of every file. */
export async function placeFiles(checkout: string, files: string[], ask: Ask): Promise<Placement> {
  if (!files.length) return { outputs: [], base: [], unknown: [] };
  let folder: string | undefined;
  const lines: string[] = [];
  files.forEach((f, i) => {
    if (dirname(f) !== folder) lines.push(`## ${(folder = dirname(f))}`);
    const comment = firstCommentOf(checkout, f);
    lines.push(`${i + 1} ${basename(f)}${comment ? ` — ${comment}` : ""}`);
  });
  return askChecked(ask, promptOf("place", { PLACES: PLACES.join(" / "), LIST: lines.join("\n") }), (json) => placementOf(files, json));
}
