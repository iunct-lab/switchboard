/**
 * `ops-kit outline render` — one HTML page that shows what a repository puts out: the scopes (the screens, the routes the
 * outside calls, the scripts, the settings), what each output is for, where it is kept, and what can be done with it. The page
 * is made from two JSON files the caller writes, and nothing here asks a runner: the skeleton is the list of the entries
 * (the screen routes, the daemon routes that no screen calls, the scripts) and each scope's units say which entries their
 * facts cover (`covered`, named `<scope>:<entry>`).
 *
 * The check is the point of the command: an entry of the skeleton that no unit of its own scope covers fails the run. Then no
 * page is written, and each missing entry is named on its own line (exit 1), so a route that was left out cannot pass as a
 * complete picture. `outline build` runs the same check before it asks anything about the outputs.
 *
 * The rendering (`renderOutline`) is in outline-render.ts and holds no name of any product: what it shows is what the two
 * files say. The contract of the skeleton is one shape for every repository; only the command that prints it differs.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { renderOutline } from "./outline-render.ts";

/** The places an output can be shown in (a fixed vocabulary: the page groups the outputs by it). */
export const PLACES = ["画面", "リポジトリ", "外のサービス", "通知", "マシンのファイル", "動いている版", "クラウド"] as const;
export const SCOPE_KINDS = ["screen", "outside", "settings"] as const;
/** Who makes an output (the links step): a person, an agent run for a unit of work, a reaction to an event, a timer, or a helper model call. */
export const MAKERS = ["person", "task", "event", "timer", "llm"] as const;
/** The fixed instructions the kit ships (the unit prompts, the check prompts, the group prompt). */
export const PROMPT_DIR = join(import.meta.dir, "../outline/prompts");
/** The runners a count can be made by: only the ones the kit can read as the reviews are. */
export const RUNNERS = ["claude", "codex"] as const;

/** JSON with the keys sorted at every level, so the same value always gives the same text (and the same key). */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

/** The JSON object in a runner's answer: the text from its first `{` to its last `}` (a stray line of words around it is cut). */
export function jsonObjectOf(text: string): unknown {
  const t = text.trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("答えに JSON が無い");
  return JSON.parse(t.slice(start, end + 1));
}
/** Runs `f` over `items`, `n` at a time. */
export async function pool<T>(items: T[], n: number, f: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) await f(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, items.length)) }, worker));
}

/** The three kinds of unit: a screen part's sections, an entry's writes, and the values its owner can change. */
export const ASKS = ["sections", "writes", "settings"] as const;
export type Ask = (typeof ASKS)[number];

const Entry = z.object({ kind: z.string().min(1), name: z.string().min(1), where: z.string() });

/** A unit: one file, asked one kind of question; `covers` are the entries (of its scope) the unit's facts cover. */
export const Unit = z.object({
  file: z.string().min(1),
  ask: z.enum(ASKS),
  covers: z.array(z.string().min(1)).default([]),
  /** The files that carry the wording of the titles (the i18n dictionaries): a title is real when its words are in one of them. */
  texts: z.array(z.string().min(1)).optional(),
  /** The names this screen takes from the file (its importers' named imports): a section that draws none of them is not its output. */
  only: z.array(z.string().min(1)).optional(),
});
export type Unit = z.infer<typeof Unit>;

/** The skeleton: the entries that must be covered, per scope. `architecture` is the path of a diagram fragment the repository keeps (relative to the skeleton's file). */
export const OutlineSkeleton = z.object({
  title: z.string().optional(),
  architecture: z.string().optional(),
  scopes: z.array(
    z.object({
      id: z.string().min(1),
      title: z.string(),
      kind: z.enum(SCOPE_KINDS),
      files: z.array(z.string()),
      entries: z.array(Entry),
      units: z.array(Unit).default([]),
    }),
  ),
});
export type OutlineSkeleton = z.infer<typeof OutlineSkeleton>;
export type Scope = OutlineSkeleton["scopes"][number];

const Member = z.object({ file: z.string(), line: z.number().int().positive(), target: z.string(), when: z.string(), what: z.string() });
const Notice = z.object({ title: z.string(), line: z.number().int().positive(), shownWhen: z.string().nullish() });

/** One output: a screen section, or one name over the writes that go to the same place (its `members`). */
const Output = z.object({
  name: z.string().min(1),
  place: z.enum(PLACES),
  what: z.string(),
  shownWhen: z.string().optional(),
  where: z.string().optional(),
  data: z.array(z.string()).default([]),
  actions: z.array(z.string()).default([]),
  unsure: z.string().optional(),
  /** Who makes the output and the settings that decide it (the links step); absent when no answer passed its checks (the page says so). */
  links: z.object({ makers: z.array(z.enum(MAKERS)), settings: z.array(z.string()), unsure: z.string().nullish() }).optional(),
  notices: z.array(Notice).default([]),
  /** The file the output is drawn or written in, and what that file does (a screen part); outputs of one part are shown together. */
  part: z.string().optional(),
  partRole: z.string().optional(),
  /** An output that only carries the notices of a part with no titled section; it is shown, but not counted. */
  bare: z.boolean().default(false),
  /** The sections of the part that have no title (their wording is not on the screen), counted by no output and shown folded. */
  untitled: z.array(z.object({ title: z.string(), line: z.number().int().positive(), what: z.string() })).default([]),
  members: z.array(Member).default([]),
  entries: z.array(z.string()).default([]),
});
const Setting = z.object({
  name: z.string().min(1),
  what: z.string().default(""),
  key: z.string().optional(),
  where: z.string().optional(),
  entries: z.array(z.string()).default([]),
});
const Action = z.object({ name: z.string().min(1), entries: z.array(z.string()).default([]) });

/** The count of one scope. `covered` is `<scope>:<entry>` for each entry a unit of the scope with a result covers. */
export const OutlineCount = z.object({
  scope: z.string().min(1),
  run: z.object({ runner: z.string(), at: z.string() }).optional(),
  covered: z.array(z.string()).default([]),
  groups: z.object({ asks: z.number().int().nonnegative(), fallback: z.boolean() }).optional(),
  outputs: z.array(Output).default([]),
  settings: z.array(Setting).default([]),
  actions: z.array(Action).default([]),
});
export type OutlineCount = z.infer<typeof OutlineCount>;

export type MissingEntry = { scope: string; kind: string; name: string; where: string };

/**
 * The entries of the skeleton that no unit of their scope covers. A scope with no count (or no covered entry) misses every
 * entry it has. The covered names are scope-qualified, so an entry covered by another scope's unit does not count.
 */
export function missingEntries(skeleton: OutlineSkeleton, counts: { scope: string; covered?: string[] }[]): MissingEntry[] {
  // Only a scope's own count covers its entries: a name `<scope>:<entry>` written into another scope's count does not.
  const covered = new Set(counts.flatMap((c) => (c.covered ?? []).filter((n) => n.startsWith(`${c.scope}:`))));
  const missing: MissingEntry[] = [];
  for (const scope of skeleton.scopes) {
    for (const entry of scope.entries) {
      if (!covered.has(`${scope.id}:${entry.name}`)) missing.push({ scope: scope.id, kind: entry.kind, name: entry.name, where: entry.where });
    }
  }
  return missing;
}

export type OutlineIo = { out: (s: string) => void; err: (s: string) => void };

const RENDER_USAGE = "outline render --skeleton <file> --counts <dir> --out <file.html> [--sha <sha>] [--at <ISO 8601>]";

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Reads every `*.json` of the counts directory as one scope's count. A count for a scope the skeleton does not have is refused. */
function readCounts(dir: string, skeleton: OutlineSkeleton): OutlineCount[] {
  const ids = new Set(skeleton.scopes.map((s) => s.id));
  const counts: OutlineCount[] = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    const parsed = OutlineCount.parse(readJson(join(dir, name)));
    if (!ids.has(parsed.scope)) throw new Error(`${name}: the scope "${parsed.scope}" is not in the skeleton`);
    counts.push(parsed);
  }
  return counts;
}

/**
 * `ops-kit outline render`. Exit 0 = the page was written; 1 = an entry of the skeleton is not covered (no page is
 * written, each missing entry is one line on stderr); 2 = a misuse, or a file that cannot be read or does not have the shape.
 */
export function runOutline(args: string[], io: OutlineIo, now: () => Date = () => new Date()): number {
  const [sub, ...rest] = args;
  if (sub !== "render") {
    io.err(`usage: ${RENDER_USAGE}`);
    return 2;
  }
  // Flags come as pairs: a name from the list, then its value (a value never starts with `--`).
  const known = new Set(["--skeleton", "--counts", "--out", "--sha", "--at"]);
  const flags = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 2) {
    const name = rest[i] ?? "";
    const value = rest[i + 1];
    if (!known.has(name) || value === undefined || value.startsWith("--")) {
      io.err(`usage: ${RENDER_USAGE}`);
      return 2;
    }
    flags.set(name, value);
  }
  const skeletonPath = flags.get("--skeleton");
  const countsDir = flags.get("--counts");
  const outPath = flags.get("--out");
  if (!skeletonPath || !countsDir || !outPath) {
    io.err(`usage: ${RENDER_USAGE}`);
    return 2;
  }
  let skeleton: OutlineSkeleton;
  let counts: OutlineCount[];
  try {
    skeleton = OutlineSkeleton.parse(readJson(skeletonPath));
    counts = readCounts(countsDir, skeleton);
  } catch (e) {
    io.err(`outline: ${(e as Error).message}`);
    return 2;
  }
  const missing = missingEntries(skeleton, counts);
  if (missing.length) {
    for (const m of missing) io.err(`outline: missing ${m.scope}: ${m.kind} ${m.name} (${m.where}) is covered by no unit of its scope that has a result`);
    io.err(`outline: ${missing.length} entr${missing.length === 1 ? "y" : "ies"} not covered; no page written`);
    return 1;
  }
  // The fragment is the repository's own file, named by its own skeleton, so it is trusted and inlined as it is.
  const architecturePath = skeleton.architecture ? resolve(dirname(skeletonPath), skeleton.architecture) : undefined;
  const architectureHtml = architecturePath && existsSync(architecturePath) ? readFileSync(architecturePath, "utf8") : undefined;
  const html = renderOutline({
    skeleton,
    counts,
    record: { at: flags.get("--at") ?? now().toISOString(), sha: flags.get("--sha") },
    architectureHtml,
  });
  try {
    writeFileSync(outPath, html);
  } catch (e) {
    io.err(`outline: ${(e as Error).message}`);
    return 2;
  }
  io.out(`outline: wrote ${outPath} (${skeleton.scopes.length} scopes, ${counts.reduce((n, c) => n + c.outputs.length, 0)} outputs)`);
  return 0;
}
