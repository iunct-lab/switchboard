/**
 * `ops-kit outline build` — one command that makes the overview page of a release. It reads the skeleton of the named version
 * (the repository's own command prints it, run in a checkout of that version), asks a runner about each distinct unit of the
 * skeleton (one file and one question, outline-facts.ts), checks that every entry of the skeleton is covered (outline.ts), then
 * assembles each scope's outputs (outline-assemble.ts) and renders the page (outline-render.ts). A unit that failed, or an entry
 * no unit covers, stops the run before any page is written.
 *
 * The runner only reads: codex in its read-only sandbox, claude with only the tools Read, Grep and Glob. A build asks every unit,
 * group and duplicate again, and reads nothing of an earlier build, except when it resumes a stopped run (`--resume`): then the
 * answers of that run (the same sha, its `run.json`) are copied, and a unit whose answer is of its current instructions is not
 * asked again (the group, links and duplicate checks are asked again).
 *
 * A build of named units (`--unit`) asks only those and writes no page. A build of the page keeps what the page is drawn from in
 * `<state>/page.json`, so `outline render --state` draws the same page again without a runner.
 */
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { OutlineConfig } from "./config.ts";
import { withHeavySlot } from "./heavy.ts";
import { IDLE_KILLED_LINE, runIdle } from "./idle-run.ts";
import { assembleScope, coveredOf, resultKey } from "./outline-assemble.ts";
import { judgeDups } from "./outline-dups-run.ts";
import { addLinks } from "./outline-links.ts";
import { extractUnit, type UnitResult, type UnitRun } from "./outline-facts.ts";
import { renderOutline, type RunStats } from "./outline-render.ts";
import { type Ask, type MissingEntry, missingEntries, type OutlineCount, OutlineSkeleton, pool, RUNNERS } from "./outline.ts";
import { REVIEWER_ISOLATION, type Reviewer } from "./review-note.ts";

/** A runner that is silent this long is stopped (claude prints its answer only at the end, so this is most of a long unit). */
export const IDLE_SECONDS = 3600;

const processEnv = (): Record<string, string> => Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));

const isolationEnv = (runner: Reviewer): Record<string, string> =>
  Object.fromEntries(
    REVIEWER_ISOLATION[runner].env.map((kv) => {
      const i = kv.indexOf("=");
      return [kv.slice(0, i), kv.slice(i + 1)];
    }),
  );

/**
 * The command of a runner that only reads: codex in its read-only sandbox (the answer goes to `outFile` with `-o`), claude with
 * only the tools Read, Grep and Glob (its answer is the `result` of its JSON standard output). The same isolation as a review (`REVIEWER_ISOLATION`):
 * not the checkout's own rules, not the user's memory, MCP servers or plugins. `model` is passed when it is given.
 * Codex prints its events as JSON lines (`--json`), which carry the usage of each call.
 */
export function runnerCommand(runner: Reviewer, cwd: string, outFile: string, model?: string): { argv: string[]; env: Record<string, string> } {
  const iso = REVIEWER_ISOLATION[runner];
  if (runner === "codex") {
    return {
      argv: ["codex", "exec", "--skip-git-repo-check", ...iso.args, "--json", ...(model ? ["-m", model] : []), "-s", "read-only", "-C", cwd, "-o", outFile, "-"],
      env: isolationEnv(runner),
    };
  }
  // `--tools` is what the session has at all (not only what it may run without asking), and `dontAsk` refuses anything
  // else, so neither the user's nor the checkout's settings can widen it.
  // FORCE_PROMPT_CACHING_5M: the conversation is one turn, so it does not pay the price of a 1-hour cache write.
  return { argv: ["claude", "-p", "--output-format", "json", ...(model ? ["--model", model] : []), "--tools", "Read,Grep,Glob", "--permission-mode", "dontAsk", ...iso.args], env: { ...isolationEnv(runner), FORCE_PROMPT_CACHING_5M: "1" } };
}

/**
 * Adds the usage of one call to `usageFile`, as one write (calls that run together do not mix their lines): claude's `result`
 * line of its JSON output; codex's `turn.completed` lines, each with the `model` the call was given and the `session` (its thread)
 * of the call. Nothing readable adds nothing.
 */
export function appendRunnerUsage(runner: Reviewer, stdout: string, usageFile: string, model?: string): void {
  const lines: string[] = [];
  const events = runner === "claude" ? [parseJsonObject(stdout.trim())] : stdout.split("\n").map((l) => parseJsonObject(l.trim()));
  // codex's session is the thread its call started (`thread.started`); the turn's line carries it, as claude's result carries its `session_id`
  let thread: string | undefined;
  for (const e of events) {
    if (!e) continue;
    if (runner === "claude" && e.type === "result") lines.push(JSON.stringify(e));
    if (runner === "codex" && e.type === "thread.started" && typeof e.thread_id === "string") thread = e.thread_id;
    if (runner === "codex" && e.type === "turn.completed") lines.push(JSON.stringify({ ...e, ...(model ? { model } : {}), ...(thread ? { session: thread } : {}) }));
  }
  if (lines.length) appendFileSync(usageFile, lines.join("\n") + "\n");
}

/** Why a call failed, in the runner's own words (a usage limit with its reset time, say): claude's `result` text, codex's `turn.failed` message. As `: <one line>` clipped; "" when there is none. */
function failureLineOf(runner: Reviewer, stdout: string): string {
  let text: unknown;
  if (runner === "claude") text = parseJsonObject(stdout.trim())?.result;
  else
    for (const l of stdout.split("\n")) {
      const e = parseJsonObject(l.trim());
      if (e?.type === "turn.failed") text = (e.error as { message?: unknown } | undefined)?.message;
    }
  if (typeof text !== "string") return "";
  const line = text.replace(/\s+/g, " ").trim();
  return line ? `: ${line.length > 300 ? `${line.slice(0, 300)}…` : line}` : "";
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Asks a runner for one prompt and returns its answer. The run takes a memory-only heavy slot (`ops-kit heavy --memory-only`)
 * and is cut when it is silent (`ops-kit idle-run`). The call's usage is added to `usageFile` (if given) before the exit code is
 * read, so a call that failed keeps what it used. Exit non-zero, or a silence cut, is an error.
 */
export async function runPrompt(runner: Reviewer, prompt: string, cwd: string, outFile: string, model?: string, usageFile?: string): Promise<string> {
  const promptFile = `${outFile}.prompt`;
  writeFileSync(promptFile, prompt);
  const { argv, env } = runnerCommand(runner, cwd, outFile, model);
  const stdout: string[] = [];
  const r = await withHeavySlot(
    "outline",
    () => runIdle(argv, { idleSeconds: IDLE_SECONDS, cwd, env: { ...processEnv(), ...env }, stdin: { file: promptFile }, onData: (c, s) => { if (s === "stdout") stdout.push(c); } }),
    { memoryOnly: true },
  );
  if (usageFile) appendRunnerUsage(runner, stdout.join(""), usageFile, model);
  if (r.idleKilled) throw new Error(IDLE_KILLED_LINE(IDLE_SECONDS));
  if (r.code !== 0) throw new Error(`${argv[0]} が終了コード ${r.code} で終わった${failureLineOf(runner, stdout.join(""))}`);
  if (runner === "claude") {
    const answer = parseJsonObject(stdout.join("").trim());
    if (typeof answer?.result !== "string") throw new Error("claude の出力に答え（result）が無い");
    writeFileSync(outFile, answer.result);
  }
  if (!existsSync(outFile)) throw new Error(`${runner} の答えが ${outFile} に無い`);
  return readFileSync(outFile, "utf8");
}

/** The runner of a build: `runPrompt` with a folder for each answer (removed after it is read); each call's usage goes to `usage` when given. */
export function runnerRun(runner: Reviewer, cwd: string, model?: string, usage?: string): UnitRun {
  return async (prompt) => {
    const work = mkdtempSync(join(tmpdir(), "outline.answer."));
    try {
      return await runPrompt(runner, prompt, cwd, join(work, "answer.out"), model, usage);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };
}

/** A build that is refused as a misuse: a state folder that cannot be continued, or options that do not go together. */
export class BuildRefused extends Error {}

/** `units` is there only for a run of some units (`--unit`). */
const RunFile = z.object({ ref: z.string(), sha: z.string(), units: z.array(z.string()).optional() });

/** The `run.json` of a state folder: the ref and sha its build ran with, and the units it was limited to. */
export function readRunFile(stateDir: string): z.infer<typeof RunFile> {
  const file = join(stateDir, "run.json");
  let saved: z.infer<typeof RunFile> | undefined;
  try {
    saved = RunFile.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    throw new BuildRefused(`--resume: ${file} が無い、または読めない（止まった回の state フォルダを渡す）`);
  }
  return saved;
}

/** What the page of a finished build is drawn from, besides the sources of its version (`<state>/page.json`). */
const PageFile = z.object({
  at: z.string(),
  sha: z.string(),
  stats: z.object({ units: z.number(), disputed: z.number(), verifiedNo: z.number(), rejectedQuotes: z.number(), groups: z.array(z.string()) }),
  // the build's own counts, taken as they were written: a check stricter than the build's would refuse a page it drew
  counts: z.array(z.custom<OutlineCount>((v) => typeof v === "object" && v !== null)),
});
type PageFile = z.infer<typeof PageFile>;

/** A resumed build continues only a run of the same sha as this build (the answers of another version are not used). */
function checkSameRun(saved: z.infer<typeof RunFile>, sha: string, stateDir: string): void {
  if (saved.sha !== sha) throw new BuildRefused(`--resume: ${stateDir} の版（sha）が今の回と違う。続けられない`);
}

export type BuildOptions = {
  repo: string;
  ref: string;
  runner: Reviewer;
  /** How many units are asked at a time. */
  parallel: number;
  /** How many times each unit is asked (the answers that are matched). */
  passes?: number;
  /** The model of the runner (`--model`); omitted, the repository's `outline.model`, else the runner's own default. */
  model?: string;
  /** The folder the build writes its answers to: empty when the build starts (the command checks it). */
  stateDir: string;
  /**
   * Continues a stopped run: the state folder of that run. Its `run.json` must have this build's sha; its contents are copied into
   * `stateDir` (the source is not changed), and a unit answered there with its current instructions is not asked again.
   */
  resumeFrom?: string;
  /**
   * Asks only the units of these files (of the skeleton) and writes no page. A resumed build takes the files of the stopped run,
   * so it is not given with `resumeFrom`.
   */
  units?: string[];
  out: string;
  /** Where each runner call's usage is added (`appendRunnerUsage`); omitted, nothing is written (a run from a terminal). */
  usage?: string;
  attach: boolean;
  /** Where the version's name (`{"name": …}`: the tag, else the first 12 letters of the sha) goes once the page is written whole. */
  result?: string;
  /** Judges the duplicates of the counts into `<stateDir>/dups/latest.json` after the page is written. */
  dups?: boolean;
  run?: UnitRun;
  now?: () => Date;
  /** One line per unit (and per grouping) of progress, as the run goes. */
  log?: (line: string) => void;
};

export type BuildResult =
  | { ok: true; partial?: false; page: string; units: number; resumed: number; groups: number; tag?: string; dups?: { judged: number; failed: number } }
  | { ok: true; partial: true; units: number; resumed: number; dups?: undefined }
  | { ok: false; missing: MissingEntry[]; failed: string[] };

const git = (cwd: string, ...args: string[]): string => {
  const p = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${args[0]}: ${p.stderr.toString().trim()}`);
  return p.stdout.toString().trim();
};

/** Runs a command in `cwd` and returns its standard output; a non-zero exit is an error with its message. */
async function runIn(cwd: string, argv: string[]): Promise<string> {
  const proc = Bun.spawn(argv, { cwd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [out, errText, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`${argv[0]} が終了コード ${code}: ${errText.trim().slice(0, 300)}`);
  return out;
}

/** The repository's own skeleton command, read from the checkout of the version (its `ops.config.json`'s `outline`). */
function outlineConfigOf(checkout: string): OutlineConfig {
  const file = join(checkout, "ops.config.json");
  if (!existsSync(file)) throw new Error("この版に ops.config.json が無い");
  const json = JSON.parse(readFileSync(file, "utf8"));
  if (!json || typeof json !== "object" || !("outline" in json)) throw new Error("ops.config.json に outline の鍵が無い");
  return OutlineConfig.parse(json.outline);
}

type SkeletonRead = { cfg: OutlineConfig; skeleton: OutlineSkeleton; architectureHtml?: string };

/** The skeleton and the diagram fragment of a checkout of a version. */
async function readSkeleton(checkout: string): Promise<SkeletonRead> {
  const cfg = outlineConfigOf(checkout);
  const skeleton = OutlineSkeleton.parse(JSON.parse(await runIn(checkout, cfg.skeleton)));
  const architecturePath = cfg.architecture ? resolve(checkout, cfg.architecture) : undefined;
  const architectureHtml = architecturePath && existsSync(architecturePath) ? readFileSync(architecturePath, "utf8") : undefined;
  return { cfg, skeleton, architectureHtml };
}

/** Runs `fn` in a temporary worktree of `repo` at `sha`, and removes the worktree afterwards. */
async function withCheckout<T>(repo: string, sha: string, fn: (checkout: string) => Promise<T>): Promise<T> {
  const checkout = mkdtempSync(join(tmpdir(), "outline.checkout."));
  try {
    git(repo, "worktree", "add", "--detach", checkout, sha);
    return await fn(checkout);
  } finally {
    try {
      git(repo, "worktree", "remove", "--force", checkout);
    } catch {
      /* the checkout is removed below either way */
    }
    rmSync(checkout, { recursive: true, force: true });
    try {
      git(repo, "worktree", "prune");
    } catch {
      /* nothing to prune */
    }
  }
}

/** The page of a build's answers: the one way a page is drawn, by the build and by the redraw. */
function drawPage({ skeleton, architectureHtml }: SkeletonRead, page: PageFile): string {
  return renderOutline({ skeleton, counts: page.counts, record: { at: page.at, sha: page.sha.slice(0, 12), stats: page.stats }, architectureHtml });
}

/** The newest `v*` tag of the local repository, by version (the default of `--ref`; nothing is fetched). */
function latestTag(repo: string): string {
  const tag = git(repo, "tag", "-l", "v*", "--sort=-v:refname").split("\n")[0]!;
  if (!tag) throw new Error("`v*` のタグが無い（--ref でタグか sha を指定する）");
  return tag;
}

/**
 * Each distinct unit of the skeleton (one file and one question), once, however many scopes name it. Its texts are the texts of
 * every listing of it (a title is checked against them).
 */
export function distinctUnits(skeleton: OutlineSkeleton): { file: string; ask: Ask; covers: string[]; texts?: string[] }[] {
  const seen = new Map<string, { file: string; ask: Ask; covers: string[]; texts?: string[] }>();
  for (const scope of skeleton.scopes) {
    for (const u of scope.units) {
      const k = resultKey(u.file, u.ask);
      const prev = seen.get(k);
      if (!prev) seen.set(k, { file: u.file, ask: u.ask, covers: u.covers, texts: u.texts });
      else if (u.texts) prev.texts = [...new Set([...(prev.texts ?? []), ...u.texts])];
    }
  }
  return [...seen.values()];
}

const sumOf = (xs: UnitResult[], pick: (r: UnitResult) => number): number => xs.reduce((n, r) => n + pick(r), 0);

/**
 * Makes the page of the version `ref` of `repo`. Nothing is written when a unit failed (the failures are named) or an entry of the
 * skeleton is covered by no unit (the missing entries are named); the answers that were given are written to the state folder.
 */
export async function buildOutline(o: BuildOptions): Promise<BuildResult> {
  const now = o.now ?? (() => new Date());
  const log = o.log ?? (() => {});
  const sha = git(o.repo, "rev-parse", "--verify", `${o.ref}^{commit}`);
  const tags = git(o.repo, "tag", "--list", o.ref);
  const tag = tags.split("\n").includes(o.ref) ? o.ref : undefined;
  // the run's sha is written before anything is asked: a resumed run is checked against it, a new one records it
  const resume = o.resumeFrom !== undefined;
  const saved = o.resumeFrom !== undefined ? readRunFile(o.resumeFrom) : undefined;
  if (saved) checkSameRun(saved, sha, o.resumeFrom!);
  if (saved && o.units) throw new BuildRefused("--resume と --unit は一緒に使えない（続きは止まった回の単位を引き継ぐ）");
  const only = saved ? saved.units : o.units;
  if (only && (o.attach || o.dups)) throw new BuildRefused("一部の単位だけの回は文書を書かないので、--attach と --dups は使えない");
  if (o.attach && !tag) throw new Error("--attach は Release のタグ（--ref にタグ名）の版にだけ使える");
  mkdirSync(o.stateDir, { recursive: true });
  if (o.resumeFrom !== undefined) {
    cpSync(o.resumeFrom, o.stateDir, { recursive: true });
    // the stopped run's page material is not this run's
    rmSync(join(o.stateDir, "page.json"), { force: true });
  }
  const work = mkdtempSync(join(tmpdir(), "outline.run."));
  try {
    return await withCheckout(o.repo, sha, async (checkout): Promise<BuildResult> => {
      const read = await readSkeleton(checkout);
      const { cfg, skeleton } = read;
      const ask = o.run ?? runnerRun(o.runner, checkout, o.model ?? cfg.model, o.usage);

      let units = distinctUnits(skeleton);
      if (only) {
        const known = new Set(units.map((u) => u.file));
        const unknown = only.filter((f) => !known.has(f));
        if (unknown.length) throw new BuildRefused(`--unit: 骨組みの単位に無いファイル: ${unknown.join(", ")}`);
        units = units.filter((u) => only.includes(u.file));
      }
      writeFileSync(join(o.stateDir, "run.json"), JSON.stringify({ ref: o.ref, sha, units: only }));
      const results = new Map<string, UnitResult>();
      const failed: string[] = [];
      let done = 0;
      let resumed = 0;
      await pool(units, o.parallel, async (unit) => {
        let fromState = false;
        try {
          const r = await extractUnit({
            unit,
            cwd: checkout,
            runner: o.runner,
            passes: o.passes,
            run: ask,
            stateDir: o.stateDir,
            resume,
            onResumed: () => {
              fromState = true;
              resumed++;
            },
          });
          results.set(resultKey(unit.file, unit.ask), r);
          done++;
          log(`[${done}/${units.length}] ${fromState ? "resumed" : "new"} ${unit.file} ${unit.ask} ${r.facts.length}`);
        } catch (e) {
          failed.push(`${unit.file} (${unit.ask}): ${(e as Error).message}`);
          done++;
          log(`[${done}/${units.length}] failed ${unit.file} ${unit.ask}`);
        }
      });
      if (failed.length) return { ok: false, missing: [], failed };

      if (only) return { ok: true, partial: true, units: results.size, resumed };

      const missing = missingEntries(skeleton, skeleton.scopes.map((s) => ({ scope: s.id, covered: coveredOf(s, results) })));
      if (missing.length) return { ok: false, missing, failed: [] };

      const assembled: OutlineCount[] = [];
      for (const scope of skeleton.scopes) {
        const count = await assembleScope(scope, results, { run: ask, stateDir: o.stateDir, log });
        assembled.push({ ...count, run: { runner: o.runner, at: now().toISOString() } });
      }
      // after every scope is counted: who makes each output and which settings decide it (one call per scope)
      const counts = await addLinks(assembled, ask, { parallel: o.parallel, log });
      const all = [...results.values()];
      const title = (id: string): string => skeleton.scopes.find((s) => s.id === id)?.title ?? id;
      const stats: RunStats = {
        units: all.length,
        disputed: sumOf(all, (r) => r.record.disputed.length),
        verifiedNo: sumOf(all, (r) => r.record.verifiedNo.length),
        rejectedQuotes: sumOf(all, (r) => r.record.rejectedQuotes.length),
        groups: counts.filter((c) => c.groups).map((c) => title(c.scope)),
      };
      const material: PageFile = { at: now().toISOString(), sha, stats, counts };
      writeFileSync(join(o.stateDir, "page.json"), JSON.stringify(material));
      const page = drawPage(read, material);
      writeFileSync(o.out, page);
      // after the page is whole, before what may still fail: its presence says the page can be read
      if (o.result) writeFileSync(o.result, JSON.stringify({ name: tag ?? sha.slice(0, 12) }));
      if (o.attach && tag) {
        const named = join(work, `outline-${tag}.html`);
        writeFileSync(named, page);
        await runIn(o.repo, ["gh", "release", "upload", tag, named, "--clobber"]);
      }
      // after the page and its attachment: the duplicates stop neither
      const dups = o.dups
        ? await judgeDups({ counts, stateDir: o.stateDir, run: ask, parallel: o.parallel, log, ref: o.ref, sha: sha.slice(0, 12), at: now().toISOString() })
        : undefined;
      return { ok: true, page, units: stats.units, resumed, groups: stats.groups.length, tag, dups };
    });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const BUILD_USAGE =
  "outline build [--repo <dir>] [--ref <tag|sha>] --out <file.html> [--runner claude|codex] [--model <name>] [--parallel <n>] [--passes <n>] [--state <dir>] [--usage <file.jsonl>] [--result <file.json>] [--attach] [--dups] [--resume <state dir>] [--unit <file>]...";
const VALUE_FLAGS = new Set(["--repo", "--ref", "--out", "--runner", "--model", "--parallel", "--passes", "--state", "--usage", "--result", "--resume"]);
const SWITCH_FLAGS = new Set(["--attach", "--dups"]);

const repoOf = (flag: string | undefined): string => resolve(flag ?? process.cwd());

const REDRAW_USAGE = "outline render --state <dir> --out <file.html> [--repo <dir>]";

/**
 * `ops-kit outline render --state`: draws the page of a finished build again from its `page.json` and the sources of its
 * version, with no runner. Exit 0 = written; 2 = a misuse, or a state or version that cannot be read.
 */
export async function runOutlineRedraw(args: string[], io: { out: (s: string) => void; err: (s: string) => void }): Promise<number> {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const [name, value] = [args[i]!, args[i + 1]];
    if (!["--state", "--out", "--repo"].includes(name) || value === undefined || value.startsWith("--")) {
      io.err(`usage: ${REDRAW_USAGE}`);
      return 2;
    }
    flags.set(name, value);
  }
  const state = flags.get("--state");
  const out = flags.get("--out");
  if (!state || !out) {
    io.err(`usage: ${REDRAW_USAGE}`);
    return 2;
  }
  const file = join(state, "page.json");
  let page: PageFile;
  try {
    page = PageFile.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    io.err(`outline render: ${file} が無い、または読めない（描き直せるのは、文書を書くところまで進んだ回の state）`);
    return 2;
  }
  try {
    const repo = repoOf(flags.get("--repo"));
    const html = await withCheckout(repo, readRunFile(state).sha, async (checkout) => drawPage(await readSkeleton(checkout), page));
    writeFileSync(out, html);
  } catch (e) {
    io.err(`outline render: ${(e as Error).message}`);
    return 2;
  }
  io.out(`outline: wrote ${resolve(out)}`);
  return 0;
}

/**
 * `ops-kit outline build`. Exit 0 = the page was written (with `--unit`: the named units were answered); 1 = an entry is not covered or a unit failed (no page; each on its own
 * line), or a run failed; 2 = a misuse. `run` is the runner (the test gives a fake).
 */
export async function runOutlineBuild(args: string[], io: { out: (s: string) => void; err: (s: string) => void }, run?: UnitRun): Promise<number> {
  const flags = new Map<string, string>();
  const switches = new Set<string>();
  const unitFiles: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (SWITCH_FLAGS.has(a)) switches.add(a);
    else if (a === "--unit" && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--")) unitFiles.push(args[++i]!);
    else if (VALUE_FLAGS.has(a) && args[i + 1] !== undefined && !args[i + 1]!.startsWith("--")) flags.set(a, args[++i]!);
    else {
      io.err(`usage: ${BUILD_USAGE}`);
      return 2;
    }
  }
  const out = flags.get("--out");
  const runner = (flags.get("--runner") ?? "claude") as Reviewer;
  const parallel = Number(flags.get("--parallel") ?? 4);
  const passes = Number(flags.get("--passes") ?? 2);
  if (!out || !(RUNNERS as readonly string[]).includes(runner) || !Number.isInteger(parallel) || parallel < 1 || !Number.isInteger(passes) || passes < 1) {
    io.err(`usage: ${BUILD_USAGE}`);
    return 2;
  }
  const repo = repoOf(flags.get("--repo"));
  const outPath = resolve(out);
  // a build starts from nothing: the answers are written to a folder that is empty when the build starts (`--resume` copies the
  // answers of a stopped run into it, after its `run.json` is checked in `buildOutline`)
  const resumeFrom = flags.get("--resume") === undefined ? undefined : resolve(flags.get("--resume")!);
  const stateDir = flags.get("--state") ?? join(dirname(outPath), "outline-state");
  let busy: boolean;
  try {
    busy = existsSync(stateDir) && readdirSync(stateDir).length > 0;
  } catch (e) {
    io.err(`outline build: ${stateDir} を読めない: ${(e as Error).message}`);
    return 2;
  }
  if (busy) {
    io.err(`outline build: ${stateDir} に前の回の答えが残っています。空のフォルダか、無いフォルダを --state で渡す`);
    return 2;
  }
  try {
    // a resumed build takes the ref of the stopped run unless `--ref` is given
    const ref = flags.get("--ref") ?? (resumeFrom !== undefined ? readRunFile(resumeFrom).ref : latestTag(repo));
    const r = await buildOutline({
      repo,
      ref,
      runner,
      parallel,
      passes,
      model: flags.get("--model"),
      stateDir,
      resumeFrom,
      units: unitFiles.length ? unitFiles : undefined,
      out: outPath,
      usage: flags.get("--usage"),
      result: flags.get("--result"),
      attach: switches.has("--attach"),
      dups: switches.has("--dups"),
      run,
      log: (line) => io.err(line),
    });
    if (!r.ok) {
      for (const f of r.failed) io.err(`outline: failed ${f}`);
      for (const m of r.missing) io.err(`outline: missing ${m.scope}: ${m.kind} ${m.name} (${m.where}) is covered by no unit of its scope that has a result`);
      if (r.failed.length) io.err(`outline: ${r.failed.length} unit${r.failed.length === 1 ? "" : "s"} failed; no page written`);
      if (r.missing.length) io.err(`outline: ${r.missing.length} entr${r.missing.length === 1 ? "y" : "ies"} not covered; no page written`);
      return 1;
    }
    if (r.partial) io.out(`outline: units only ${r.units}; no page written`);
    else {
      io.out(`outline: wrote ${outPath}${r.tag ? `, attached to ${r.tag}` : ""}`);
      if (r.dups) io.out(`outline: duplicates judged ${r.dups.judged}, failed ${r.dups.failed}`);
      io.out(`groups ${r.groups}`);
    }
    io.out(`units new ${r.units - r.resumed}, resumed ${r.resumed}`);
    return 0;
  } catch (e) {
    if (e instanceof BuildRefused) {
      io.err(`outline build: ${e.message}`);
      return 2;
    }
    io.err(`outline build: ${(e as Error).message}`);
    return 1;
  }
}
