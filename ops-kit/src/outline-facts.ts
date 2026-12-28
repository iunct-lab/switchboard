/**
 * The facts of one unit (one entry file of a repository): what it leaves outside the process (writes), the sections a screen
 * part draws, or the values its owner can change (settings). Each fact carries the line and the quote it was read from, and
 * a quote that is not in the file is dropped (quoteAt). Runners are asked `passes` times; a fact that only some of the
 * answers give is checked again by a question about that one fact, and a fact that all of them give is taken as it is.
 *
 * Every build asks every unit again: no answer of an earlier build is read, and no fact of one is given to the runner. The answer
 * is written to the state folder of the build (`<state>/units/`), where `outline file-dups` and `outline compare` read it. The
 * answers are read-only (`runPrompt`: claude with only the tools Read, Grep and Glob; codex in its read-only sandbox). A section's
 * title is checked against the unit's file and texts (`titleIsReal`), so an untitled section can be told apart from a titled one.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { ASKS, type Ask, canonicalJson, jsonObjectOf, PROMPT_DIR, RUNNERS } from "./outline.ts";
import type { Reviewer } from "./review-note.ts";

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const norm = (s: string): string => s.replace(/\s+/g, "");

/** The three kinds of unit: a screen part's sections, an entry's writes, and the values its owner can change. */
export const SINKS = ["file", "git", "service", "cloud", "app", "notify"] as const;

const WriteBody = z.object({
  sink: z.enum(SINKS),
  target: z.string(),
  line: z.number().int().positive(),
  quote: z.string(),
  via: z.string().nullish(),
  when: z.string().nullish(),
  what: z.string(),
});
const SectionBody = z.object({
  title: z.string(),
  line: z.number().int().positive(),
  quote: z.string(),
  shownWhen: z.string().nullish(),
  what: z.string(),
  data: z.array(z.string()).nullish(),
  actions: z.array(z.string()).nullish(),
  unsure: z.string().nullish(),
  /** The exported names of the parts that draw this (the file's own parts, or the ones it draws through). */
  exports: z.array(z.string()).nullish(),
});
const SettingBody = z.object({
  key: z.string(),
  label: z.string(),
  what: z.string(),
  line: z.number().int().positive(),
  quote: z.string(),
});

/** A section: `titled` is false when its title's words are in no file of the unit (the title is then not the screen's wording). */
const SectionFactBody = SectionBody.extend({ kind: z.literal("section"), titled: z.boolean().default(true) });
const NoticeFactBody = SectionBody.extend({ kind: z.literal("notice") });

export const Fact = z.discriminatedUnion("kind", [
  WriteBody.extend({ kind: z.literal("write") }),
  SectionFactBody,
  NoticeFactBody,
  SettingBody.extend({ kind: z.literal("setting") }),
]);
export type Fact = z.infer<typeof Fact>;
type SectionFact = Extract<Fact, { kind: "section" | "notice" }>;
const isSection = (f: Fact): f is SectionFact => f.kind === "section" || f.kind === "notice";

/** A unit as the facts take it: the file and the question (the covers belong to the scope and are only recorded). */
export type UnitRef = { file: string; ask: Ask; covers?: string[]; texts?: string[] };

/** One pass's answer, after the parse: the facts, the role and the reason when there are none. */
type PassAnswer = { role: string; none: string | null; facts: Fact[] };

const ANSWER: Record<Ask, z.ZodType<PassAnswer>> = {
  writes: z
    .object({ role: z.string().nullish(), none: z.string().nullish(), writes: z.array(WriteBody) })
    .transform((a): PassAnswer => ({ role: a.role ?? "", none: a.none ?? null, facts: a.writes.map((w): Fact => ({ kind: "write", ...w })) })),
  sections: z
    .object({
      role: z.string().nullish(),
      none: z.string().nullish(),
      items: z.array(z.discriminatedUnion("kind", [SectionFactBody, NoticeFactBody])),
    })
    .transform((a): PassAnswer => ({ role: a.role ?? "", none: a.none ?? null, facts: a.items })),
  settings: z
    .object({ role: z.string().nullish(), none: z.string().nullish(), items: z.array(SettingBody) })
    .transform((a): PassAnswer => ({ role: a.role ?? "", none: a.none ?? null, facts: a.items.map((i): Fact => ({ kind: "setting", ...i })) })),
};

/** The answer to a check of one disputed fact: yes or no, with the line and quote that show it (the field of the kind's question). */
const Verdict = z.object({
  writes: z.boolean().optional(),
  shown: z.boolean().optional(),
  holds: z.boolean().optional(),
  line: z.number().int().positive().nullish(),
  quote: z.string().nullish(),
});
const VERDICT_FIELD: Record<Ask, "writes" | "shown" | "holds"> = { writes: "writes", sections: "shown", settings: "holds" };
/** The fixed instructions of the checks, and the placeholder that names the disputed fact in each. */
const VERIFY: Record<Ask, { prompt: string; name: string }> = {
  writes: { prompt: "verify-write.md", name: "{SINK}" },
  sections: { prompt: "verify-section.md", name: "{TITLE}" },
  settings: { prompt: "verify-setting.md", name: "{KEY}" },
};
/** The fixed instructions that a kind of unit reads: its unit prompt and its check prompt (the version of that kind's key). */
const FACT_PROMPTS: Record<Ask, string[]> = {
  writes: ["unit-writes.md", "verify-write.md"],
  sections: ["unit-sections.md", "verify-section.md"],
  settings: ["unit-settings.md", "verify-setting.md"],
};

export const UnitResult = z.object({
  file: z.string(),
  ask: z.enum(ASKS),
  covers: z.array(z.string()),
  role: z.string(),
  none: z.string().nullable(),
  facts: z.array(Fact),
  record: z.object({
    passes: z.number().int().positive(),
    disputed: z.array(z.string()),
    rejectedQuotes: z.array(z.string()),
    verifiedNo: z.array(z.string()),
    runner: z.enum(RUNNERS),
    at: z.string(),
  }),
});
export type UnitResult = z.infer<typeof UnitResult>;

/**
 * The position of a quote in the text: the line it is on (`line` when the quote is within two lines of it, else the line where
 * its first match in the whole text starts, however many lines it spans), or null when the quote is not in the text. Spaces
 * are not compared. A quote under 8 characters is never found.
 */
export function quoteAt(text: string, line: number | null | undefined, quote: string | null | undefined): number | null {
  const q = norm(quote ?? "");
  if (q.length < 8) return null;
  const lines = text.split("\n");
  const near = (n: number): boolean => norm(lines.slice(Math.max(0, n - 3), n + 2).join("")).includes(q);
  if (typeof line === "number" && line >= 1 && near(line)) return line;
  const parts = lines.map(norm);
  const at = parts.join("").indexOf(q);
  if (at < 0) return null;
  let end = 0;
  for (let i = 0; i < parts.length; i++) {
    end += parts[i]!.length;
    if (at < end) return i + 1;
  }
  return null;
}

/**
 * The key of a fact that is matched by key: `<file>#<sink>` for a write, `<file>#<key>` for a setting. A section or a notice has
 * no key that is matched; its key is its title, and `reconcile` matches it by the title or by the line.
 */
export function factKey(file: string, fact: Fact): string {
  switch (fact.kind) {
    case "write":
      return `${file}#${fact.sink}`;
    case "setting":
      return `${file}#${fact.key}`;
    case "section":
    case "notice":
      return `${file}#${fact.kind}:${norm(fact.title)}`;
  }
}

/** Two sections (or two notices) are the same one when the titles are the same (no spaces) or the lines are within 3. */
const sameSection = (a: SectionFact, b: Fact): boolean =>
  isSection(b) && a.kind === b.kind && (norm(a.title) === norm(b.title) || Math.abs(a.line - b.line) <= 3);

export type Disputed = { key: string; facts: Fact[] };

/**
 * Matches the facts of the passes. A fact that every pass gives is agreed: a write or setting by its key (a write is agreed by its
 * sink, with every fact of that sink from the first pass that has it), a section by its title or line. The rest is disputed; a
 * disputed group gives the facts of the first pass that has it.
 */
export function reconcile(file: string, passes: Fact[][]): { agreed: Fact[]; disputed: Disputed[] } {
  type Group = { key: string; kind: Fact["kind"]; first: Fact; byPass: Map<number, Fact[]> };
  const groups: Group[] = [];
  passes.forEach((facts, i) => {
    for (const f of facts) {
      const fixed = f.kind === "write" || f.kind === "setting";
      const key = factKey(file, f);
      const g = fixed
        ? groups.find((x) => x.kind === f.kind && x.key === key)
        : groups.find((x) => !x.byPass.has(i) && isSection(x.first) && sameSection(x.first, f));
      if (g) g.byPass.set(i, [...(g.byPass.get(i) ?? []), f]);
      else groups.push({ key, kind: f.kind, first: f, byPass: new Map([[i, [f]]]) });
    }
  });
  const agreed: Fact[] = [];
  const disputed: Disputed[] = [];
  for (const g of groups) {
    const facts = g.byPass.get(Math.min(...g.byPass.keys()))!;
    if (g.byPass.size === passes.length) agreed.push(...facts);
    else disputed.push({ key: g.key, facts });
  }
  return { agreed, disputed };
}

/** The name a disputed group is recorded by: the title of a section, else the key. */
const nameOf = (d: Disputed): string => (isSection(d.facts[0]!) ? (d.facts[0] as SectionFact).title : d.key);

/** The text a fact is reported by (its sink and target, its key, or its title) when its quote is dropped. */
const labelOf = (f: Fact): string => (f.kind === "write" ? `${f.sink} ${f.target}` : f.kind === "setting" ? f.key : f.title);

/** The facts whose quote is in the text (moved to the line it is on), and the labels of the ones that are dropped. */
function checkQuotes(text: string, facts: Fact[]): { kept: Fact[]; rejected: string[] } {
  const kept: Fact[] = [];
  const rejected: string[] = [];
  for (const f of facts) {
    const line = quoteAt(text, f.line, f.quote);
    if (line === null) rejected.push(`${f.line} ${labelOf(f)}`);
    else kept.push({ ...f, line } as Fact);
  }
  return { kept, rejected };
}

/** Asks and reads the answer as the schema says; a reply that does not read is asked once more, and then it is an error. */
async function askJson<T>(run: UnitRun, prompt: string, schema: z.ZodType<T>, what: string): Promise<T> {
  let why = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const text = await run(prompt);
    try {
      const r = schema.safeParse(jsonObjectOf(text));
      if (r.success) return r.data;
      why = r.error.message;
    } catch (e) {
      why = (e as Error).message;
    }
  }
  throw new Error(`${what}: 答えが読めない（2 回聞いた）: ${why.slice(0, 300)}`);
}

/** One pass: asked, with its quotes checked; a pass that dropped a quote is asked once more, and the last answer is kept (with the quotes every attempt dropped). */
async function askPass(run: UnitRun, prompt: string, unit: UnitRef, text: string): Promise<PassAnswer & { rejected: string[] }> {
  let last: PassAnswer & { rejected: string[] } | undefined;
  const rejected: string[] = [];
  for (let attempt = 1; attempt <= 2; attempt++) {
    const answer = await askJson(run, prompt, ANSWER[unit.ask], `${unit.file} の答え`);
    const checked = checkQuotes(text, answer.facts);
    for (const q of checked.rejected) if (!rejected.includes(q)) rejected.push(q);
    last = { role: answer.role, none: answer.none, facts: checked.kept, rejected };
    if (checked.rejected.length === 0) break;
  }
  return last!;
}

/** The text with each line's number and a tab at its head, the lines as `quoteAt` counts them. */
export function numbered(text: string): string {
  return text.replace(/\n$/, "").split("\n").map((line, i) => `${i + 1}\t${line}`).join("\n");
}

/** Fills the `{NAME}` placeholders of the instructions in one pass, so that what is put in is never read for placeholders or `$`. */
const fill = (template: string, values: Record<string, string>): string => template.replace(/\{[A-Z]+\}/g, (k) => values[k] ?? k);

/** The check of one disputed group: is the fact really in the file (the quote is in the text, at the line it names). */
async function verifyDisputed(run: UnitRun, unit: UnitRef, text: string, d: Disputed, promptDir: string): Promise<boolean> {
  const first = d.facts[0]!;
  const name = VERIFY[unit.ask].name;
  const value = first.kind === "write" ? first.sink : first.kind === "setting" ? first.key : isSection(first) ? first.title : "";
  const template = readFileSync(join(promptDir, VERIFY[unit.ask].prompt), "utf8");
  const prompt = fill(template, {
    "{FILE}": unit.file,
    "{KIND}": first.kind,
    [name]: value,
    "{CLAIM}": JSON.stringify(d.facts, null, 1),
    "{SOURCE}": numbered(text),
  });
  const v = await askJson(run, prompt, Verdict, `${unit.file} の確かめ（${nameOf(d)}）`);
  return v[VERDICT_FIELD[unit.ask]] === true && quoteAt(text, v.line, v.quote) !== null;
}

/** The key of a unit's answer: the version of the fixed instructions of its ask, the ask, and the hash of the file's text. */
export function unitKey(version: string, ask: Ask, fileText: string): string {
  return sha256(canonicalJson({ version, ask, text: sha256(fileText) }));
}

/** The version of the fixed instructions of one kind of unit: the hash of the prompt files that kind reads. */
export function factsPromptVersion(ask: Ask, dir = PROMPT_DIR): string {
  return promptFilesVersion(FACT_PROMPTS[ask], dir);
}

/** The version of a set of fixed instructions: the hash of their names and texts. */
export function promptFilesVersion(files: string[], dir = PROMPT_DIR): string {
  return sha256(canonicalJson(Object.fromEntries(files.map((f) => [f, readFileSync(join(dir, f), "utf8")])))).slice(0, 12);
}

/**
 * The words of a title that must be in the unit's text: the title without its `{…}` placeholders and its trailing `（…）`, cut at
 * the separators; the pieces of two characters or more (spaces aside). The title is real when every such piece is in one of
 * the texts (spaces aside). A title with no such piece is not real.
 */
export function titleIsReal(title: string, texts: string[]): boolean {
  const pieces = title
    .replace(/\{[^}]*\}/g, "")
    .replace(/（[^）]*）\s*$/, "")
    .split(/[\s·:：\/／—\-…「」（）()、。!！?？・]+/)
    .map(norm)
    .filter((w) => w.length >= 2);
  if (pieces.length === 0) return false;
  const all = texts.map(norm);
  return pieces.every((w) => all.some((t) => t.includes(w)));
}

/** The sections of a result, with `titled` set by the check of their titles against the texts. */
const withTitled = (facts: Fact[], texts: string[]): Fact[] => facts.map((f) => (f.kind === "section" ? { ...f, titled: titleIsReal(f.title, texts) } : f));

/** The file of a unit's answer: `<sha1 of the unit's ask and file, 16>.<key, 16>.json` under `<stateDir>/units`; the prefix is the unit's. */
function unitFile(stateDir: string, file: string, ask: Ask, key: string): { dir: string; prefix: string; name: string } {
  const prefix = createHash("sha1").update(`${ask}\0${file}`).digest("hex").slice(0, 16);
  return { dir: join(stateDir, "units"), prefix, name: `${prefix}.${key.slice(0, 16)}.json` };
}

/**
 * Writes a unit's answer to the state folder (`<state>/units/<name>`). The unit's answers under another key (those of other
 * instructions or another text) are removed first: a state folder keeps one answer per unit, and `outline compare` reads every file.
 */
function writeResult(stateDir: string, unit: UnitRef, key: string, result: UnitResult): void {
  const { dir, prefix, name } = unitFile(stateDir, unit.file, unit.ask, key);
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(dir)) if (f.startsWith(`${prefix}.`) && f !== name) rmSync(join(dir, f));
  writeFileSync(join(dir, name), JSON.stringify(result, null, 1));
}

/** The answer of a unit with this key in the state folder; null when there is none (or only one of other instructions), or it does not read as one. */
function readResult(stateDir: string, unit: UnitRef, key: string): UnitResult | null {
  const { dir, name } = unitFile(stateDir, unit.file, unit.ask, key);
  const path = join(dir, name);
  if (!existsSync(path)) return null;
  try {
    const r = UnitResult.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return r.success && r.data.file === unit.file && r.data.ask === unit.ask ? r.data : null;
  } catch {
    return null;
  }
}

/** One runner call: the prompt is written to a folder of its own, read back, and the folder is removed. */
export type UnitRun = (prompt: string) => Promise<string>;

export type ExtractOptions = {
  unit: UnitRef;
  cwd: string;
  runner: Reviewer;
  /** How many times the unit is asked (the count of the answers that are matched). */
  passes?: number;
  run: UnitRun;
  stateDir: string;
  /** The folder of the fixed instructions (default: the kit's `PROMPT_DIR`). */
  promptDir?: string;
  /** A resumed build: a unit whose answer of the same key is in the state folder is taken from it and not asked. */
  resume?: boolean;
  /** Called when the unit's answer is taken from the state folder (`resume`), not asked. */
  onResumed?: () => void;
};

/**
 * The facts of one unit: the unit is asked `passes` times, the quotes are checked, the answers are matched (reconcile), and each
 * disputed fact is checked once. The sections get `titled` from the check of their titles against the unit's file and its `texts`.
 */
export async function extractUnit(o: ExtractOptions): Promise<UnitResult> {
  const passes = o.passes ?? 2;
  if (!Number.isInteger(passes) || passes < 1) throw new Error("passes は 1 以上の整数");
  const path = join(o.cwd, o.unit.file);
  if (!existsSync(path)) throw new Error(`${o.unit.file}: 単位のファイルが無い`);
  const text = readFileSync(path, "utf8");
  const dir = o.promptDir ?? PROMPT_DIR;
  const texts = [text, ...(o.unit.texts ?? []).flatMap((f) => (existsSync(join(o.cwd, f)) ? [readFileSync(join(o.cwd, f), "utf8")] : []))];
  const key = unitKey(factsPromptVersion(o.unit.ask, dir), o.unit.ask, text);
  if (o.resume) {
    const saved = readResult(o.stateDir, o.unit, key);
    if (saved) {
      o.onResumed?.();
      return saved;
    }
  }
  const template = readFileSync(join(dir, `unit-${o.unit.ask}.md`), "utf8");
  const prompt = fill(template, { "{FILE}": o.unit.file, "{SOURCE}": numbered(text) });
  const answers: (PassAnswer & { rejected: string[] })[] = [];
  for (let i = 0; i < passes; i++) answers.push(await askPass(o.run, prompt, o.unit, text));
  const first = answers[0]!;

  const verifiedNo: string[] = [];
  const disputedNames: string[] = [];
  let facts: Fact[] = first.facts;
  if (passes > 1) {
    const { agreed, disputed } = reconcile(o.unit.file, answers.map((a) => a.facts));
    facts = [...agreed];
    for (const d of disputed) {
      disputedNames.push(nameOf(d));
      if (await verifyDisputed(o.run, o.unit, text, d, dir)) facts.push(...d.facts);
      else verifiedNo.push(nameOf(d));
    }
  }
  facts.sort((a, b) => a.line - b.line);
  facts = withTitled(facts, texts);

  const result: UnitResult = {
    file: o.unit.file,
    ask: o.unit.ask,
    covers: o.unit.covers ?? [],
    role: first.role,
    none: facts.length ? null : first.none,
    facts,
    record: {
      passes,
      disputed: disputedNames,
      rejectedQuotes: answers.flatMap((a) => a.rejected),
      verifiedNo,
      runner: o.runner,
      at: new Date().toISOString(),
    },
  };
  writeResult(o.stateDir, o.unit, key, result);
  return result;
}
