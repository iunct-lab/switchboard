/**
 * `ops-kit outline build` — one command that makes the overview page of a version: what was added since the page before, the
 * structure, and what the repository puts out. The ground is what git has: every file of the version (outline-place.ts) and every
 * commit since the version before (outline-summary.ts), so what nobody thought of is still on the page. Two calls of a runner sort
 * and name them; a file with no place, or an answer of another shape, stops the build before any page is written.
 *
 * The runner only reads: codex in its read-only sandbox, claude with no tools (with Read, Grep and Glob for the duplicates, which
 * are judged from the code). Every build is made from nothing: no answer of an earlier build is read.
 */
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { OutlineConfig } from "./config.ts";
import { withHeavySlot } from "./heavy.ts";
import { IDLE_KILLED_LINE, runIdle } from "./idle-run.ts";
import { OutlineDetails } from "./outline-details.ts";
import { judgeDups } from "./outline-dups-run.ts";
import { placeFiles, sortOut } from "./outline-place.ts";
import { renderOutline } from "./outline-render.ts";
import { changesOf, summarize } from "./outline-summary.ts";
import { type Ask, RUNNERS } from "./outline.ts";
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
 * no tools, or only Read, Grep and Glob when it is to read the checkout (`code`) (its answer is the `result` of its JSON standard output). The same isolation as a review (`REVIEWER_ISOLATION`):
 * not the checkout's own rules, not the user's memory, MCP servers or plugins. `model` is passed when it is given.
 * Codex prints its events as JSON lines (`--json`), which carry the usage of each call.
 */
export function runnerCommand(runner: Reviewer, cwd: string, outFile: string, model?: string, code = false): { argv: string[]; env: Record<string, string> } {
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
  return { argv: ["claude", "-p", "--output-format", "json", ...(model ? ["--model", model] : []), "--tools", code ? "Read,Grep,Glob" : "", "--permission-mode", "dontAsk", ...iso.args], env: { ...isolationEnv(runner), FORCE_PROMPT_CACHING_5M: "1" } };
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
export async function runPrompt(runner: Reviewer, prompt: string, cwd: string, outFile: string, model?: string, usageFile?: string, code = false): Promise<string> {
  const promptFile = `${outFile}.prompt`;
  writeFileSync(promptFile, prompt);
  const { argv, env } = runnerCommand(runner, cwd, outFile, model, code);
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
export function runnerRun(runner: Reviewer, cwd: string, model?: string, usage?: string): Ask {
  return async (prompt, opts) => {
    const work = mkdtempSync(join(tmpdir(), "outline.answer."));
    try {
      return await runPrompt(runner, prompt, cwd, join(work, "answer.out"), model, usage, opts?.code);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };
}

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

/** The `outline` settings of a version, read from its own `ops.config.json`. */
function outlineConfigOf(checkout: string): OutlineConfig {
  const file = join(checkout, "ops.config.json");
  if (!existsSync(file)) throw new Error("この版に ops.config.json が無い");
  const json = JSON.parse(readFileSync(file, "utf8"));
  if (!json || typeof json !== "object" || !("outline" in json)) throw new Error("ops.config.json に outline の鍵が無い");
  return OutlineConfig.parse(json.outline);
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

/** The newest `v*` tag of the local repository, by version (the default of `--ref`; nothing is fetched). */
function latestTag(repo: string): string {
  const tag = git(repo, "tag", "-l", "v*", "--sort=-v:refname").split("\n")[0]!;
  if (!tag) throw new Error("`v*` のタグが無い（--ref でタグか sha を指定する）");
  return tag;
}

/** The `v*` tag before a commit, nearest in its history (the default of `--since`); undefined when there is none. */
function tagBefore(repo: string, sha: string): string | undefined {
  try {
    return git(repo, "describe", "--tags", "--abbrev=0", "--match", "v*", `${sha}^`);
  } catch {
    return undefined; // no tag before it, or the first commit
  }
}

/** The web address of `origin` (`https://<host>/<path>`), without a user or a password in it; undefined when it has none. */
export function webOf(origin: string): string | undefined {
  const m = /^(?:https?:\/\/(?:[^@/]*@)?|ssh:\/\/(?:[^@/]*@)?|[^@/:]+@)([^/:]+)(?::\d+)?[/:](.+?)(?:\.git)?\/?$/.exec(origin.trim());
  return m ? `https://${m[1]}/${m[2]}` : undefined;
}

/** A build that is refused as a misuse: options that do not go together with the version. */
export class BuildRefused extends Error {}

export type BuildOptions = {
  repo: string;
  ref: string;
  /** The version the changes are counted from, before `ref` in its history; omitted, the nearest `v*` tag before it. */
  since?: string;
  runner: Reviewer;
  /** The model of the runner (`--model`); omitted, the repository's `outline.model`, else the runner's own default. */
  model?: string;
  /** The folder the build writes its answers to: empty when the build starts (the command checks it). */
  stateDir: string;
  out: string;
  /** Where each runner call's usage is added (`appendRunnerUsage`); omitted, nothing is written (a run from a terminal). */
  usage?: string;
  attach?: boolean;
  /** Where the version (`{"name", "sha"}`: the tag, else the first 12 letters of the sha; the whole sha) goes once the page is written whole. */
  result?: string;
  /** Judges the duplicates into `<stateDir>/dups/latest.json` after the page is written. */
  dups?: boolean;
  ask?: Ask;
  now?: () => Date;
  log?: (line: string) => void;
};

export type BuildResult = { files: number; outputs: number; unknown: number; changes: number; features: number; unsorted: number; tag?: string; dups?: { judged: number; failed: number } };

/** Makes the page of the version `ref` of `repo`. It throws, and writes no page, when a file has no place or an answer does not hold. */
export async function buildOutline(o: BuildOptions): Promise<BuildResult> {
  const at = (o.now ?? (() => new Date()))().toISOString();
  const log = o.log ?? (() => {});
  const commitOf = (ref: string) => git(o.repo, "rev-parse", "--verify", `${ref}^{commit}`);
  const sha = commitOf(o.ref);
  const tag = git(o.repo, "tag", "--list", o.ref).split("\n").includes(o.ref) ? o.ref : undefined;
  if (o.attach && !tag) throw new BuildRefused("--attach は Release のタグ（--ref にタグ名）の版にだけ使える");
  const since = o.since ?? tagBefore(o.repo, sha);
  const sinceSha = since === undefined ? undefined : commitOf(since);
  if (sinceSha === sha || (sinceSha && git(o.repo, "merge-base", sinceSha, sha) !== sinceSha)) throw new BuildRefused(`--since: ${since} は ${o.ref} より前の版ではない`);
  const name = tag ?? sha.slice(0, 12);
  // a version named by its commit is shown by its tag, else short
  const sinceName = since && sinceSha?.startsWith(since) ? git(o.repo, "tag", "--points-at", sinceSha).split("\n")[0] || since.slice(0, 12) : since;
  mkdirSync(o.stateDir, { recursive: true });
  const keep = (file: string, value: unknown) => writeFileSync(join(o.stateDir, file), JSON.stringify(value, null, 1));

  return withCheckout(o.repo, sha, async (checkout) => {
    const cfg = outlineConfigOf(checkout);
    const ask = o.ask ?? runnerRun(o.runner, checkout, o.model ?? cfg.model, o.usage);
    // `core.quotePath`: a name with letters outside ASCII is printed as it is
    const names = (...args: string[]) => git(checkout, "-c", "core.quotePath=false", ...args);
    const linesOf = (text: string) => text.split("\n").filter(Boolean);

    const leaveOut = cfg.leaveOut ?? [];
    const version = sortOut(linesOf(names("ls-files")), leaveOut);
    const placement = await placeFiles(checkout, version.files, ask);
    keep("place.json", placement);
    log(`placed ${version.files.length} files: ${placement.outputs.length} outputs, ${placement.unknown.length} unknown`);

    const details = OutlineDetails.parse(cfg.details ? JSON.parse(await runIn(checkout, cfg.details)) : {});
    const range = sinceSha && `${sinceSha}..${sha}`;
    const changes = range ? changesOf(names("log", "--no-merges", "--name-only", "--format=%x01%H%x02%s", range), placement, leaveOut) : [];
    const added = new Set(range ? linesOf(names("diff", "--find-renames", "--diff-filter=A", "--name-only", sinceSha, sha)) : []);
    const summary = await summarize(placement, changes, details, ask);
    keep("summary.json", { ...summary, settings: [...summary.settings] });
    log(`sorted ${changes.length} changes: ${summary.features.length} features, ${summary.unsorted.length} not sorted`);

    const diagram = cfg.architecture && join(checkout, cfg.architecture);
    const page = renderOutline({
      title: details.title ?? `${basename(o.repo)} の全体像`,
      at,
      name,
      sha,
      since: sinceName,
      web: originOf(o.repo),
      version,
      placement,
      changes,
      added,
      timers: details.timers,
      screens: details.screens,
      writes: details.writes,
      starts: details.starts,
      summary,
      architectureHtml: diagram && existsSync(diagram) ? readFileSync(diagram, "utf8") : undefined,
    });
    writeFileSync(o.out, page);
    // after the page is whole, before what may still fail: its presence says the page can be read
    if (o.result) writeFileSync(o.result, JSON.stringify({ name, sha }));
    if (o.attach && tag) {
      const work = mkdtempSync(join(tmpdir(), "outline.attach."));
      try {
        const named = join(work, `outline-${tag}.html`);
        writeFileSync(named, page);
        await runIn(o.repo, ["gh", "release", "upload", tag, named, "--clobber"]);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    }
    // after the page and its attachment: the duplicates stop neither
    const dups = o.dups ? await judgeDups({ summary, ask, stateDir: o.stateDir, ref: o.ref, sha: sha.slice(0, 12), at, log }) : undefined;
    return { files: version.files.length, outputs: placement.outputs.length, unknown: placement.unknown.length, changes: changes.length, features: summary.features.length, unsorted: summary.unsorted.length, tag, dups };
  });
}

function originOf(repo: string): string | undefined {
  try {
    return webOf(git(repo, "remote", "get-url", "origin"));
  } catch {
    return undefined; // no origin: the page has names and no links
  }
}

const BUILD_USAGE =
  "outline build [--repo <dir>] [--ref <tag|sha>] [--since <tag|sha>] --out <file.html> [--runner claude|codex] [--model <name>] [--state <dir>] [--usage <file.jsonl>] [--result <file.json>] [--attach] [--dups]";
const VALUE_FLAGS = new Set(["--repo", "--ref", "--since", "--out", "--runner", "--model", "--state", "--usage", "--result"]);
const SWITCH_FLAGS = new Set(["--attach", "--dups"]);

/**
 * `ops-kit outline build`. Exit 0 = the page was written; 1 = no page (a file has no place, an answer does not hold, a run
 * failed), or the attachment failed; 2 = a misuse. `ask` is the runner (the test gives a fake).
 */
export async function runOutlineBuild(args: string[], io: { out: (s: string) => void; err: (s: string) => void }, ask?: Ask): Promise<number> {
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
  if (!out || !(RUNNERS as readonly string[]).includes(runner)) {
    io.err(`usage: ${BUILD_USAGE}`);
    return 2;
  }
  const repo = resolve(flags.get("--repo") ?? process.cwd());
  const outPath = resolve(out);
  const stateDir = resolve(flags.get("--state") ?? join(dirname(outPath), "outline-state"));
  try {
    // the duplicates of another build must not be read as this one's
    if (existsSync(stateDir) && readdirSync(stateDir).length > 0) throw new BuildRefused(`${stateDir} に前の回の答えが残っている。空のフォルダか、無いフォルダを --state で渡す`);
    const r = await buildOutline({
      repo,
      ref: flags.get("--ref") ?? latestTag(repo),
      since: flags.get("--since"),
      runner,
      model: flags.get("--model"),
      stateDir,
      out: outPath,
      usage: flags.get("--usage"),
      result: flags.get("--result"),
      attach: switches.has("--attach"),
      dups: switches.has("--dups"),
      ask,
      log: (line) => io.err(line),
    });
    io.out(`outline: wrote ${outPath}${switches.has("--attach") ? `, attached to ${r.tag}` : ""}`);
    io.out(`outline: files ${r.files}, outputs ${r.outputs}, unknown ${r.unknown}, changes ${r.changes}, features ${r.features}, not sorted ${r.unsorted}`);
    if (r.dups) io.out(`outline: duplicates judged ${r.dups.judged}, failed ${r.dups.failed}`);
    return 0;
  } catch (e) {
    io.err(`outline build: ${(e as Error).message}`);
    return e instanceof BuildRefused ? 2 : 1;
  }
}
