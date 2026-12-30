import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { GhClient } from "./gh.ts";
import { z } from "zod";

/** The choice every `fields.kernel` field has: the value for "not known", apart from a field not set. */
export const KERNEL_UNKNOWN = "不明";
const KERNEL_RESERVED = ["Status", "Priority", "Phase", "Story Points"];

const Section = z.union([z.string().min(1), z.object({ name: z.string().min(1), hint: z.string().min(1) }).strict()]);
export type Section = z.infer<typeof Section>;
export const sectionName = (s: Section) => (typeof s === "string" ? s : s.name);

/** A path in the tree, relative to its top; `dir/` (a trailing slash) is the directory and everything under it. */
const TreePath = z.string().min(1).refine((p) => !p.startsWith("/") && !p.split("/").includes(".."), "ツリーの中の相対パス（先頭の / と .. は不可）");

/** Where the main tree is published (`ops-kit public-sync`): the public repository, what goes, the files left out, the files naming the repository. */
export const PublicSync = z
  .object({
    versioning: z.literal("independent").optional(),
    /** The public Release a sync makes is a prerelease (not Latest) until a check of the public repository promotes it (`gh release edit --latest`). Only for a repository that has such a check. */
    prerelease: z.boolean().optional(),
    target: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "target は <owner>/<name>"),
    /** What goes public. A top-level entry not named here, one added later too, stays private; a file added under a named directory goes. Omitted = the whole tree. */
    include: z.array(TreePath).min(1).optional(),
    /** Exceptions inside what goes. */
    exclude: z.array(TreePath).default([]),
    rewrite: z.array(z.string().min(1)).default([]),
    /** OS users that are no one's (a host template's service user, whose home the docs describe): the check for the syncing user's name in paths skips them. */
    serviceUsers: z.array(z.string().min(1)).optional(),
    /** Paths a document in the tree may name although `exclude` leaves them out (a reference meant for the reader's own tree): the check for such names skips them. */
    allowRefs: z.array(TreePath).optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    for (const p of c.allowRefs ?? []) {
      if (!c.exclude.some((e) => (e.endsWith("/") ? p.startsWith(e) : p === e))) ctx.addIssue({ code: "custom", path: ["allowRefs"], message: `${p} は exclude が外すパスではありません` });
    }
  });
export type PublicSync = z.infer<typeof PublicSync>;

/** `ops-kit word-check`: words that must not appear in the tree that goes public, counted against a baseline that only goes down. */
export const WordCheck = z
  .object({
    /** The list of words (path from the repository root; one per line, `#` starts a comment). Keep it outside the public tree: a repository without the file checks nothing. */
    wordsFile: TreePath,
    /** How many hits (a word in a path, or on a line) the tree already has. More fails; fewer asks for the baseline to be lowered. */
    baseline: z.number().int().min(0),
  })
  .strict();
export type WordCheck = z.infer<typeof WordCheck>;

/**
 * `ops-kit file-size`: the sizes of the files under `roots` with `extensions`. A source file has at most `sourceLimit` lines and
 * a test file at most `testLimit`. `stillOver` names the files over their limit with the ceiling each may keep: a ceiling only goes
 * down (the base's list is what it is compared with).
 */
export const FileSize = z
  .object({
    roots: z.array(z.string().min(1)),
    extensions: z.array(z.string().regex(/^\./, "拡張子は . で始める")),
    sourceLimit: z.number().int().positive(),
    testLimit: z.number().int().positive(),
    stillOver: z.record(z.string().min(1), z.number().int().positive()),
  })
  .strict();
export type FileSize = z.infer<typeof FileSize>;

/**
 * Where a repository lives: read by `forgeOf` / `forgeTargetOf` in `forge.ts`. Separate from a workspace's runner
 * settings. GitLab names its host and project (`group/name`, subgroups too): nothing finds them the way `gh`
 * finds GitHub's. Any other service names neither (they are its implementation's to find).
 */
export const ForgeConfig = z
  .object({
    service: z.string().min(1),
    host: z.string().regex(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i, "host は名前だけ（https:// やポート・パスを付けない）").optional(),
    project: z.string().regex(/^[^/\s]+(\/[^/\s]+)+$/, "project は group/name").optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    const gitlab = f.service === "gitlab";
    for (const k of ["host", "project"] as const) {
      if (gitlab && !f[k]) ctx.addIssue({ code: "custom", path: [k], message: `gitlab には ${k} が要ります` });
      if (!gitlab && f[k]) ctx.addIssue({ code: "custom", path: [k], message: `${f.service} では ${k} を書けません` });
    }
  });
export type ForgeConfig = z.infer<typeof ForgeConfig>;

/**
 * The local CI's steps of a repository that keeps no CI on GitHub: `bun scripts/local-ci.ts` runs them in
 * place of `.github/workflows/ci.yml`'s. A step's `name` defaults to the first line of its `run`.
 */
export const CiConfig = z
  .object({ steps: z.array(z.object({ name: z.string().min(1).optional(), run: z.string().min(1) }).strict()).min(1) })
  .strict();
export type CiConfig = z.infer<typeof CiConfig>;

/**
 * The name a set of CI steps goes by: the first 12 hex digits of the sha256 of the steps' scripts, in order. A local CI
 * result names the steps it ran by it, and the merge gate compares it with the steps of the settings in force.
 */
export const ciStepsHash = (steps: ReadonlyArray<{ run: string }>): string => new Bun.CryptoHasher("sha256").update(JSON.stringify(steps.map((s) => s.run))).digest("hex").slice(0, 12);

const isPattern = (s: string): boolean => {
  try {
    return Boolean(new RegExp(s));
  } catch {
    return false;
  }
};

/**
 * `outline` (`ops-kit outline build`), read from the version being built. `leaveOut`: the files that are no source of an output
 * (tests, documents, pictures), as named patterns of their paths; every other file must get a place, and the page says how many each
 * rule left out. `details`: the command that prints `OutlineDetails` (argv, run in that checkout). `architecture`: the diagram
 * fragment (a path from its root). `model`: the runner's model (`--model` wins).
 */
export const OutlineConfig = z
  .object({
    leaveOut: z.array(z.object({ name: z.string().min(1), pattern: z.string().min(1).refine(isPattern, "正規表現として読めない") }).strict()).optional(),
    details: z.array(z.string().min(1)).min(1).optional(),
    architecture: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
  })
  .strict();
export type OutlineConfig = z.infer<typeof OutlineConfig>;

/**
 * A repository's backlog settings (`ops.config.json`). The kit itself holds no value of any one repository: the
 * Project, the choices of each field and the required sections all come from here. The Story Points scale is the kit's
 * (`STORY_POINTS`), not a repository's.
 */
export const OpsConfig = z
  .object({
    /** `https://github.com/users/<login>/projects/<n>` or `https://github.com/orgs/<org>/projects/<n>`. */
    projectUrl: z.string().regex(/^https:\/\/github\.com\/(users|orgs)\/[^/]+\/projects\/\d+$/, "projectUrl は https://github.com/(users|orgs)/<owner>/projects/<n>").optional(),
    /** The Project's owner; default: the one in `projectUrl`. `@me` is the signed-in user. */
    owner: z.string().min(1).optional(),
    /** `<envPrefix>_PROJECT_URL` in the environment overrides `projectUrl`. */
    envPrefix: z.string().regex(/^[A-Z][A-Z0-9_]*$/, "envPrefix は大文字・数字・_"),
    /**
     * The choices of the single-select fields Priority, and Phase if the Project has one; `kernel` is a table of
     * more single-select fields (field name → choices) that mark the nature and origin of a piece of work. Every
     * field of it has the choice `不明` (unknown), so that "not known" is a value and differs from "not marked yet".
     */
    fields: z.object({
      priority: z.array(z.string().min(1)).min(1),
      phase: z.array(z.string().min(1)).min(1).optional(),
      kernel: z
        .record(z.string().min(1), z.array(z.string().min(1)).min(1))
        .superRefine((k, ctx) => {
          for (const [name, options] of Object.entries(k)) {
            if (!options.includes(KERNEL_UNKNOWN)) ctx.addIssue({ code: "custom", path: [name], message: `${name} の選択肢に ${KERNEL_UNKNOWN} がありません` });
            // the fields the kit already owns keep their own choices
            if (KERNEL_RESERVED.includes(name)) ctx.addIssue({ code: "custom", path: [name], message: `${name} は印のフィールドに使えません（${KERNEL_RESERVED.join(" / ")} は既にあるフィールド）` });
          }
        })
        .optional(),
    }),
    /** A Phase's Milestone title matches this (a RegExp source). */
    milestone: z.object({ pattern: z.string().min(1) }).optional(),
    /**
     * Headings each kind of Issue must have (the name without `##`; `hint` is added to the violation), and the PBI
     * section that points back at the request: required, and its first non-empty line matches `pattern` (`hint` says
     * the expected form in the violation).
     */
    sections: z
      .object({
        pbi: z.array(Section),
        task: z.array(Section),
        request: z.array(Section),
        origin: z.object({ name: z.string().min(1), pattern: z.string().min(1), hint: z.string().min(1) }).strict().optional(),
      })
      .strict(),
    /** Accepted and not used: the kit owns the scale (`STORY_POINTS`). Kept so a config that still has it (in any shape) does not fail `.strict()`. */
    storyPoints: z.unknown().optional(),
    publicSync: PublicSync.optional(),
    wordCheck: WordCheck.optional(),
    /** `ops-kit file-size`: the size limits and the files over them (`fileSize`, read by `fileSizeOf`). */
    fileSize: FileSize.optional(),
    /** The service the repository lives on (`forge.ts`); omitted = GitHub. */
    forge: ForgeConfig.optional(),
    /** The local CI's steps; omitted = `.github/workflows/ci.yml`'s. */
    ci: CiConfig.optional(),
    /** The command a Task runs before its PR for the tests the change touches (the shell runs it at the checkout's root). The `test-changed` job runs it; omitted = that job cannot be asked. */
    changedTests: z.string().min(1).optional(),
    /** The script that judges a merge (path from the repository root). Set: a Task's `gh` merge stops in front of it unless the script made it or the person allowed it (`ops-kit/bin/gh`). */
    mergeGate: z.string().min(1).optional(),
    /** The name of the extra reviewer (the prefix of its review comments). Set: the skills a Task reads carry the extra reviewer's steps; how to call it stays in CLAUDE.md. */
    extraReviewer: z.string().min(1).optional(),
    /** The command `ops-kit review-prep` runs in the review's clone to prepare dependencies (no install scripts). Omitted = none is run. Read from the caller's settings, never from the PR's checkout. */
    reviewInstall: z.string().min(1).optional(),
    /**
     * Files many PBIs touch (paths from the repository root): two pieces of work that overlap only on these go on side by
     * side and are brought together before the merge (the parallel guard does not hold one back; the merge gate asks for a
     * local CI on the base once one of them moved there). Omitted = none: every overlap holds, as before.
     */
    sharedFiles: z.array(z.string().min(1)).optional(),
    /** `ops-kit outline build`. Omitted = the command is not run. */
    outline: OutlineConfig.optional(),
    /** `ops-kit deps-check`: what this repository adds to the tool's own `## 更新の条件`, a line each. */
    depsCheck: z.object({ extraConditions: z.array(z.string().min(1)) }).strict().optional(),
  })
  .strict();
export type OpsConfig = z.infer<typeof OpsConfig>;

export const CONFIG_FILE = "ops.config.json";

/**
 * The environment variable that names the settings file of a repository that keeps none of its own (the same shape as
 * `ops.config.json`, kept wherever the one who runs the kit keeps it). The kit is given the file's place and nothing else.
 */
export const CONFIG_ENV = "OPS_KIT_CONFIG";

/**
 * Which settings a directory is run with, one rule for every reader: the repository's own `ops.config.json` when it
 * has one, else the file `fallback` names (`OPS_KIT_CONFIG`), else none. A file as a whole: the two are never mixed key by key,
 * so a key the repository's file leaves out is not taken from the other.
 */
const fallbackConfig = (fallback: string | undefined): string | null => (fallback && existsSync(fallback) ? resolve(fallback) : null);

/** The rule for the checkout `dir` itself (no directory above it is read): `<dir>/ops.config.json`, else `fallback`, else null. */
export function configFileOf(dir: string, fallback: string | undefined = process.env[CONFIG_ENV]): string | null {
  const own = join(dir, CONFIG_FILE);
  return existsSync(own) ? own : fallbackConfig(fallback);
}

/** `path`, or the nearest `ops.config.json` from `cwd` up, or the file `OPS_KIT_CONFIG` names when there is none. */
export function findConfig(path: string | undefined, cwd = process.cwd(), fallback: string | undefined = process.env[CONFIG_ENV]): string {
  if (path) return resolve(cwd, path);
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, CONFIG_FILE))) return join(dir, CONFIG_FILE);
    if (dirname(dir) === dir) break;
  }
  const other = fallbackConfig(fallback);
  if (other) return other;
  throw new Error(`${CONFIG_FILE} が ${cwd} から上に見つかりません（--config か環境変数 ${CONFIG_ENV} でファイルを指定できます）`);
}

export function parseConfig(json: unknown, where = CONFIG_FILE): OpsConfig {
  const r = OpsConfig.safeParse(json);
  if (!r.success) throw new Error(`${where} が不正です:\n${r.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n")}`);
  for (const [path, source] of [["milestone.pattern", r.data.milestone?.pattern], ["sections.origin.pattern", r.data.sections.origin?.pattern]] as const) {
    if (source === undefined) continue;
    try {
      new RegExp(source);
    } catch {
      throw new Error(`${where} が不正です:\n  ${path}: 正規表現として読めません`);
    }
  }
  return r.data;
}

/**
 * Why `json` is not a settings file, in one line, or null: every key it has must be in its shape and no key may be unknown.
 * Keys may be left out (a file that holds only the CI's steps is one): each reader asks for the keys it needs (`loadConfig`
 * for the backlog's, `ci` for the CI's). For whoever keeps a settings file outside a repository and checks it before saving.
 */
export function configShapeError(json: unknown): string | null {
  if (json === null || typeof json !== "object" || Array.isArray(json)) return "設定は JSON のオブジェクトで書く";
  const r = OpsConfig.partial().safeParse(json);
  if (!r.success) return r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join(" / ");
  for (const [path, source] of [["milestone.pattern", r.data.milestone?.pattern], ["sections.origin.pattern", r.data.sections?.origin?.pattern]] as const) {
    if (source === undefined) continue;
    try {
      new RegExp(source);
    } catch {
      return `${path}: 正規表現として読めません`;
    }
  }
  return null;
}

/**
 * The Story Points scale, owned by the kit (not by a repository's config): the Fibonacci numbers, with no ceiling.
 * The list ends where integers stop being exact, which is not a limit of the work.
 */
export const STORY_POINTS: readonly number[] = (() => {
  const points = [1, 2];
  for (let next = 3; next <= Number.MAX_SAFE_INTEGER; next = points.at(-1)! + points.at(-2)!) points.push(next);
  return points;
})();

/** The scale as a message writes it (the list itself is too long to print). */
export const STORY_POINTS_TEXT = "1 / 2 / 3 / 5 / 8 / 13 / 21 …（フィボナッチ数。上限なし）";

/** The kit's template of `ops.config.json`: the choices a workspace kept in the app without its own file is checked with. */
export const TEMPLATE_CONFIG = join(import.meta.dir, "../template/ops.config.json");

/**
 * The settings of a repository with no `ops.config.json` whose backlog the app keeps (no GitHub): the template
 * with its placeholders filled, so no Phase and no Milestone. Copy the template to change them.
 */
export function defaultConfig(): OpsConfig {
  const text = readFileSync(TEMPLATE_CONFIG, "utf8").replaceAll("__PREFIX__", "BACKLOG");
  return parseConfig(JSON.parse(text), TEMPLATE_CONFIG);
}

export function loadConfig(path?: string, cwd = process.cwd()): OpsConfig {
  const file = findConfig(path, cwd);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${file} を読めません: ${(e as Error).message}`);
  }
  return parseConfig(json, file);
}

/**
 * The Project to operate on: owner login (or `@me`) and number. The environment's `<envPrefix>_PROJECT_URL` wins over
 * `projectUrl` and brings its own owner (`owner` belongs to `projectUrl`); `<envPrefix>_PROJECT_OWNER` wins over both.
 */
export function projectOf(cfg: OpsConfig, env: Record<string, string | undefined> = process.env): { owner: string; number: number } {
  const fromEnv = env[`${cfg.envPrefix}_PROJECT_URL`];
  const url = fromEnv || cfg.projectUrl || "";
  const m = /\/(users|orgs)\/([^/]+)\/projects\/(\d+)/.exec(url);
  if (!m) throw new Error(`Project の URL が読めません: ${url}`);
  return { owner: env[`${cfg.envPrefix}_PROJECT_OWNER`] || (fromEnv ? undefined : cfg.owner) || m[2]!, number: Number(m[3]) };
}

/**
 * The `publicSync` of the config file, and nothing else: a repository whose settings are not in the kit's shape yet can
 * still publish. Throws if there is none.
 */
/**
 * `at`: a commit to read the config from instead of the working tree (public-sync reads the one of the tree it sends, so a
 * working tree behind a new tag does not apply old rules to it). The file is the same path in that commit.
 */
export function loadPublicSync(path?: string, cwd = process.cwd(), at?: string): PublicSync {
  // the repository's own file only (it is read at the commit that is sent): never the settings kept outside it
  const file = findConfig(path, cwd, "");
  let json: { publicSync?: unknown };
  try {
    json = JSON.parse(at ? gitShow(file, at) : readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${file} を読めません: ${(e as Error).message}`);
  }
  if (json === null || typeof json !== "object" || json.publicSync === undefined) throw new Error(`${file} に publicSync がありません（公開先・外すファイル・書き換えるファイル）`);
  const r = PublicSync.safeParse(json.publicSync);
  if (!r.success) throw new Error(`${file} が不正です:\n${r.error.issues.map((i) => `  publicSync.${i.path.join(".") || "(root)"}: ${i.message}`).join("\n")}`);
  return r.data;
}

/**
 * The public copy this tree is published to (`publicSync.target` of the nearest `ops.config.json`), as `owner/name`;
 * null when there is no file, it does not read, or it names none. Only that string is read (not `parseConfig`), so a
 * mistake elsewhere in the file does not stop every write.
 */
export function publicCopyOf(cwd = process.cwd()): string | null {
  try {
    const json = JSON.parse(readFileSync(findConfig(undefined, cwd, ""), "utf8")) as { publicSync?: { target?: unknown } } | null;
    const target = json?.publicSync?.target;
    return typeof target === "string" && target !== "" ? target : null;
  } catch {
    return null;
  }
}

/**
 * `wordCheck` of the nearest `ops.config.json` (read through its own schema, so a mistake elsewhere in the file does not
 * stop it); null when no file is found going up from `cwd`, or the file has no such key. Throws when a file named with
 * `path` is missing, the file cannot be read or is not JSON, or the key is malformed: none of those is "nothing to check".
 */
export function wordCheckOf(cwd = process.cwd(), path?: string): { wordCheck: WordCheck; root: string } | null {
  let file: string;
  try {
    file = findConfig(path, cwd, "");
  } catch {
    return null;
  }
  let json: { wordCheck?: unknown } | null;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${file} を読めません: ${(e as Error).message}`);
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) throw new Error(`${file} が不正です: オブジェクトではありません`);
  if (json.wordCheck === undefined) return null;
  const r = WordCheck.safeParse(json.wordCheck);
  if (!r.success) throw new Error(`${file} が不正です:\n${r.error.issues.map((i) => `  wordCheck.${i.path.join(".") || "(root)"}: ${i.message}`).join("\n")}`);
  return { wordCheck: r.data, root: dirname(file) };
}

/**
 * `fileSize` of the settings the checkout at `cwd` runs with: the nearest `ops.config.json`, else the file `OPS_KIT_CONFIG` names
 * (`fromCheckout` false: the checkout has none, so its history holds no list to compare with). Null when there is no such file or
 * it has no such key. Throws like `wordCheckOf` when the file cannot be read or the key is malformed.
 */
export function fileSizeOf(cwd = process.cwd(), path?: string): { fileSize: FileSize; root: string; fromCheckout: boolean } | null {
  let file: string;
  let fromCheckout = true;
  try {
    file = findConfig(path, cwd, "");
  } catch {
    const other = process.env[CONFIG_ENV];
    if (!other || !existsSync(other)) return null;
    file = resolve(other);
    fromCheckout = false;
  }
  let json: { fileSize?: unknown } | null;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${file} を読めません: ${(e as Error).message}`);
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) throw new Error(`${file} が不正です: オブジェクトではありません`);
  if (json.fileSize === undefined) return null;
  const r = FileSize.safeParse(json.fileSize);
  if (!r.success) throw new Error(`${file} が不正です:\n${r.error.issues.map((i) => `  fileSize.${i.path.join(".") || "(root)"}: ${i.message}`).join("\n")}`);
  return { fileSize: r.data, root: fromCheckout ? dirname(file) : checkoutRoot(cwd), fromCheckout };
}

/** The nearest folder at or above `cwd` that holds `.git` (the checkout's root), else `cwd`: roots are paths from the checkout's root. */
function checkoutRoot(cwd: string): string {
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    if (dirname(dir) === dir) return resolve(cwd);
  }
}

/** `mergeGate` of the nearest `ops.config.json` (only that string is read, as publicCopyOf does); null when there is none. */
export function mergeGateOf(cwd = process.cwd(), fallback?: string): string | null {
  try {
    const json = JSON.parse(readFileSync(findConfig(undefined, cwd, fallback), "utf8")) as { mergeGate?: unknown } | null;
    return typeof json?.mergeGate === "string" && json.mergeGate !== "" ? json.mergeGate : null;
  } catch {
    return null;
  }
}

/** `extraReviewer` of the nearest `ops.config.json` (read as `mergeGateOf` reads its string); null when there is none. */
export function extraReviewerOf(cwd = process.cwd(), fallback?: string): string | null {
  try {
    const json = JSON.parse(readFileSync(findConfig(undefined, cwd, fallback), "utf8")) as { extraReviewer?: unknown } | null;
    return typeof json?.extraReviewer === "string" && json.extraReviewer !== "" ? json.extraReviewer : null;
  } catch {
    return null;
  }
}

/** `reviewInstall` of the nearest `ops.config.json` (read as `mergeGateOf` reads its string); null when there is none. */
export function reviewInstallOf(cwd = process.cwd(), fallback?: string): string | null {
  try {
    const json = JSON.parse(readFileSync(findConfig(undefined, cwd, fallback), "utf8")) as { reviewInstall?: unknown } | null;
    return typeof json?.reviewInstall === "string" && json.reviewInstall !== "" ? json.reviewInstall : null;
  } catch {
    return null;
  }
}

/**
 * `sharedFiles` of the nearest `ops.config.json`, or of `path` (from `cwd`) when given: the app names its checkout's own
 * file, so a directory above it is never read. Only that list is read, as publicCopyOf does; none when there is no file or no list.
 */
export function sharedFilesOf(cwd = process.cwd(), path?: string): string[] {
  try {
    const json = JSON.parse(readFileSync(findConfig(path, cwd), "utf8")) as { sharedFiles?: unknown } | null;
    return Array.isArray(json?.sharedFiles) ? json.sharedFiles.filter((p): p is string => typeof p === "string" && p !== "") : [];
  } catch {
    return [];
  }
}

/** `owner/name` of a repository given as `owner/name`, `host/owner/name`, or a URL (with or without `.git`). */
export const ownerName = (repo: string) => repo.trim().replace(/^[a-z]+:\/\/[^/]+\//i, "").replace(/^git@[^:]+:/, "").replace(/\/+$/, "").replace(/\.git$/, "").split("/").slice(-2).join("/").toLowerCase();

/**
 * Why a write to `repo` is refused: it is this clone's public copy (`publicSync.target`), so the clone was taken from
 * the published tree and its default write target was never pointed at the developer's own repository. Null = go.
 * The kit holds no repository's name: the owner's development repository writes elsewhere by default and passes.
 */
export function publicCopyRefusal(repo: string, cwd = process.cwd()): string | null {
  const target = publicCopyOf(cwd);
  if (!target || ownerName(target) !== ownerName(repo)) return null;
  return `書き込み先 ${ownerName(repo)} は、この clone の ops.config.json の publicSync.target（公開側の写し）です。自分のリポジトリに向けてから実行してください: gh repo set-default <自分の owner/name>（remote に無ければ先に git remote add）、または GH_REPO=<自分の owner/name>（gh repo view の答えは変わらないので、-R "$(gh repo view …)" で書くなら gh repo set-default）。手順は ops-kit/README.md の「Starting development on a fork」`;
}

/** The repositories this clone marked as never written to (`git config ops-kit.noWrite`), as lower-case `owner/name`. */
export function noWriteMarks(cwd = process.cwd()): string[] {
  try {
    const p = Bun.spawnSync(["git", "-C", cwd, "config", "--get-all", "ops-kit.noWrite"], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
    return p.exitCode === 0 ? p.stdout.toString().split("\n").map((l) => l.trim()).filter(Boolean).map(ownerName) : [];
  } catch {
    return [];
  }
}

/** Everywhere a write from this clone may be refused: its public copy and its `ops-kit.noWrite` marks. Throws nothing. */
export function noWriteTargets(cwd = process.cwd()): string[] {
  const copy = publicCopyOf(cwd);
  return [...new Set([...(copy ? [ownerName(copy)] : []), ...noWriteMarks(cwd)])];
}

/**
 * Why a write to `repo` is refused by the clone's mark. Unlike the public copy, which its development
 * repository writes to by name, a marked repository is refused however the write names it.
 */
export function noWriteMarkRefusal(repo: string, cwd = process.cwd()): string | null {
  if (!noWriteMarks(cwd).includes(ownerName(repo))) return null;
  return `書き込み先 ${ownerName(repo)} は、この clone が書かないと決めた元のリポジトリです（他者のリポジトリから追加した workspace。git config ops-kit.noWrite）。Issue・PR はアプリのバックログか自分のリポジトリに書いてください`;
}

/** Why a write to `repo` stops: the clone's mark, or its public copy. Null = go. */
export function noWriteRefusal(repo: string, cwd = process.cwd()): string | null {
  return noWriteMarkRefusal(repo, cwd) ?? publicCopyRefusal(repo, cwd);
}

function gitShow(file: string, at: string): string {
  const p = Bun.spawnSync(["git", "-C", dirname(file), "show", `${at}:./${basename(file)}`], { stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`not in ${at}: ${p.stderr.toString().trim().split("\n")[0]}`);
  return p.stdout.toString();
}

/** Resolve only for commands that use the Project; gh chooses the repository. */
export async function resolveProject(cfg: OpsConfig, gh: GhClient, env: Record<string, string | undefined> = process.env): Promise<OpsConfig> {
  if (env[`${cfg.envPrefix}_PROJECT_URL`] || cfg.projectUrl) return cfg;
  const name = `${cfg.envPrefix}_PROJECT_URL`;
  const url = (await gh.run(["variable", "get", name])).trim();
  projectOf({ ...cfg, projectUrl: url, owner: undefined }, env);
  return { ...cfg, projectUrl: url, owner: undefined };
}
