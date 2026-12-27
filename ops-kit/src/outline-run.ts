/**
 * `ops-kit outline build` — one command that makes the overview page of a release. It reads the skeleton of the named version
 * (the repository's own command prints it, run in a checkout of that version), asks a runner about each distinct unit of the
 * skeleton (one file and one question, outline-facts.ts), checks that every entry of the skeleton is covered (outline.ts), then
 * assembles each scope's outputs (outline-assemble.ts) and renders the page (outline-render.ts). A unit that failed, or an entry
 * no unit covers, stops the run before any page is written.
 *
 * The runner only reads: codex in its read-only sandbox, claude with only the tools Read, Grep and Glob. A build asks every unit,
 * group and duplicate again, and reads nothing of an earlier build, except when it resumes a stopped run (`--resume`): then the
 * answers of that run (the same sha and fixed instructions, its `run.json`) are copied and its units are not asked again.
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
import { extractUnit, factsPromptVersion, promptFilesVersion, type UnitResult, type UnitRun } from "./outline-facts.ts";
import { renderOutline, type RunStats } from "./outline-render.ts";
import { type Ask, canonicalJson, type MissingEntry, missingEntries, type OutlineCount, OutlineSkeleton, PROMPT_DIR, pool, RUNNERS } from "./outline.ts";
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
  return { argv: ["claude", "-p", "--output-format", "json", ...(model ? ["--model", model] : []), "--tools", "Read,Grep,Glob", "--permission-mode", "dontAsk", ...iso.args], env: isolationEnv(runner) };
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

/**
 * What the answers of a run are for: the sha of the version and the versions of the fixed instructions that its units, groups and
 * duplicate checks read. A resumed run must have the same sha and prompts (its `run.json`), so no answer of another version or
 * instructions is used.
 */
export type RunKey = { sha: string; prompts: Record<string, string> };

export function runKeyOf(sha: string, dir = PROMPT_DIR): RunKey {
  return {
    sha,
    prompts: {
      writes: factsPromptVersion("writes", dir),
      sections: factsPromptVersion("sections", dir),
      settings: factsPromptVersion("settings", dir),
      group: promptFilesVersion(["group.md"], dir),
      links: promptFilesVersion(["links.md"], dir),
      dups: promptFilesVersion(["dup-group.md", "dup-output.md", "dup-setting.md"], dir),
    },
  };
}

/** `--resume` names a state folder that cannot be continued (no `run.json`, or another version or instructions). */
export class ResumeRefused extends Error {}

const RunFile = z.object({ ref: z.string(), sha: z.string(), prompts: z.record(z.string(), z.string()) });

/** The `run.json` of a state folder: the ref, sha and prompts its build ran with. */
export function readRunFile(stateDir: string): z.infer<typeof RunFile> {
  const file = join(stateDir, "run.json");
  let saved: z.infer<typeof RunFile> | undefined;
  try {
    saved = RunFile.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    throw new ResumeRefused(`--resume: ${file} が無い、または読めない（止まった回の state フォルダを渡す）`);
  }
  return saved;
}

/** A resumed build continues only a run with the same sha and prompts as this build (the answers of another are not used). */
function checkSameRun(saved: z.infer<typeof RunFile>, key: RunKey, stateDir: string): void {
  if (canonicalJson({ sha: saved.sha, prompts: saved.prompts }) !== canonicalJson(key)) {
    throw new ResumeRefused(`--resume: ${stateDir} の版か指示の版が今の回と違う（sha か prompts）。続けられない`);
  }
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
   * Continues a stopped run: the state folder of that run. Its `run.json` must have this build's sha and prompts; its contents are
   * copied into `stateDir` (the source is not changed), and a unit answered there is not asked again.
   */
  resumeFrom?: string;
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
  | { ok: true; page: string; units: number; resumed: number; groups: number; tag?: string; dups?: { judged: number; failed: number } }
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
  if (o.attach && !tag) throw new Error("--attach は Release のタグ（--ref にタグ名）の版にだけ使える");
  // the run's key is written before anything is asked: a resumed run is checked against it, a new one records it
  const key = runKeyOf(sha);
  const resume = o.resumeFrom !== undefined;
  if (o.resumeFrom !== undefined) checkSameRun(readRunFile(o.resumeFrom), key, o.resumeFrom);
  mkdirSync(o.stateDir, { recursive: true });
  if (o.resumeFrom !== undefined) cpSync(o.resumeFrom, o.stateDir, { recursive: true });
  writeFileSync(join(o.stateDir, "run.json"), JSON.stringify({ ref: o.ref, ...key }));
  const checkout = mkdtempSync(join(tmpdir(), "outline.checkout."));
  const work = mkdtempSync(join(tmpdir(), "outline.run."));
  try {
    git(o.repo, "worktree", "add", "--detach", checkout, sha);
    const cfg = outlineConfigOf(checkout);
    const skeleton = OutlineSkeleton.parse(JSON.parse(await runIn(checkout, cfg.skeleton)));
    const architecturePath = cfg.architecture ? resolve(checkout, cfg.architecture) : undefined;
    const architectureHtml = architecturePath && existsSync(architecturePath) ? readFileSync(architecturePath, "utf8") : undefined;
    const ask = o.run ?? runnerRun(o.runner, checkout, o.model ?? cfg.model, o.usage);

    const units = distinctUnits(skeleton);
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
    const page = renderOutline({ skeleton, counts, record: { at: now().toISOString(), sha: sha.slice(0, 12), stats }, architectureHtml });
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
  } finally {
    try {
      git(o.repo, "worktree", "remove", "--force", checkout);
    } catch {
      /* the checkout is removed below either way */
    }
    rmSync(checkout, { recursive: true, force: true });
    try {
      git(o.repo, "worktree", "prune");
    } catch {
      /* nothing to prune */
    }
    rmSync(work, { recursive: true, force: true });
  }
}

const BUILD_USAGE =
  "outline build [--repo <dir>] [--ref <tag|sha>] --out <file.html> [--runner claude|codex] [--model <name>] [--parallel <n>] [--passes <n>] [--state <dir>] [--usage <file.jsonl>] [--result <file.json>] [--attach] [--dups] [--resume <state dir>]";
const VALUE_FLAGS = new Set(["--repo", "--ref", "--out", "--runner", "--model", "--parallel", "--passes", "--state", "--usage", "--result", "--resume"]);
const SWITCH_FLAGS = new Set(["--attach", "--dups"]);

/**
 * `ops-kit outline build`. Exit 0 = the page was written; 1 = an entry is not covered or a unit failed (no page; each on its own
 * line), or a run failed; 2 = a misuse. `run` is the runner (the test gives a fake).
 */
export async function runOutlineBuild(args: string[], io: { out: (s: string) => void; err: (s: string) => void }, run?: UnitRun): Promise<number> {
  const flags = new Map<string, string>();
  const switches = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (SWITCH_FLAGS.has(a)) switches.add(a);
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
  const repo = resolve(flags.get("--repo") ?? process.cwd());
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
    io.out(`outline: wrote ${outPath}${r.tag ? `, attached to ${r.tag}` : ""}`);
    if (r.dups) io.out(`outline: duplicates judged ${r.dups.judged}, failed ${r.dups.failed}`);
    io.out(`groups ${r.groups}`);
    io.out(`units new ${r.units - r.resumed}, resumed ${r.resumed}`);
    return 0;
  } catch (e) {
    if (e instanceof ResumeRefused) {
      io.err(`outline build: ${e.message}`);
      return 2;
    }
    io.err(`outline build: ${(e as Error).message}`);
    return 1;
  }
}
