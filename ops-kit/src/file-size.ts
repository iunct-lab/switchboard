/**
 * `ops-kit file-size` — a file of the code stays small enough that one feature's change touches that feature's file. The
 * limits, the roots and the files over their limit (`fileSize` of the settings, see `fileSizeOf` in config.ts): a source file
 * has at most `sourceLimit` lines and a test file at most `testLimit`. One `warning: file-size: ` line per finding, and exit 0:
 * the findings are shown, they do not stop the work. Exit 1 only when the base cannot be read (below).
 *
 * `fileSize.stillOver` names the files that were over the limit when the check was added, each with its line count as its
 * ceiling. A ceiling only goes down, and the check holds that, not the reader of a diff:
 * - a listed file must have exactly its ceiling's lines: more is warned about, and so is fewer until the ceiling is lowered to
 *   the new count (so the room a file gave back cannot be used again);
 * - the list is compared with the base's: `FILE_SIZE_BASE_LIST` (the same shape, as JSON: what a build off the host gets, which
 *   has no base ref), else the base ref's `ops.config.json` (`FILE_SIZE_BASE_REF`, else `origin/HEAD`, else `origin/main`). A
 *   base without `ops.config.json`, or without `fileSize`, is compared with an empty list. An entry the base does not have, or a
 *   ceiling above the base's, is warned about. Nothing is added to the list, and no ceiling is raised;
 * - an entry of a file that is within the limit, or gone, is warned about, so the list does not outlive the files.
 * Where the base cannot be read (no such ref, a base's settings that is not JSON or has no valid list, a `FILE_SIZE_BASE_LIST`
 * that is not such a JSON), the run says why in one line and exits 1: a check that could not be made is not a finding, and the
 * comparison is never skipped. The settings that come from `OPS_KIT_CONFIG` (not the checkout's file) are not compared at all:
 * the checkout's history holds no list of them, and the run says so in one line and exits 0.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { FileSize } from "./config.ts";

/** The mark of each finding line: the lines a step's output is read for (local CI picks them by it, and so tells them from any other program's warnings). */
export const FILE_SIZE_WARNING = "warning: file-size: ";

export type Measured = Array<{ path: string; lines: number }>;

/** A test file: its name has `.test.` or `.spec.`, ends in `_test.<extension>`, or starts with `test_`. */
export const isTest = (path: string): boolean => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.includes(".test.") || name.includes(".spec.") || /_test\.[^./]+$/.test(name) || name.startsWith("test_");
};
export const limitOf = (path: string, fileSize: Pick<FileSize, "sourceLimit" | "testLimit">): number =>
  isTest(path) ? fileSize.testLimit : fileSize.sourceLimit;
/** Lines as `wc -l` counts them. */
export const lineCount = (text: string): number => text.split("\n").length - 1;

/** One line per finding: a file over its limit, a listed file that has not exactly its ceiling's lines, and an entry of `stillOver` whose file is within the limit or not there. */
export function check(files: Measured, fileSize: Pick<FileSize, "sourceLimit" | "testLimit" | "stillOver">): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const over = fileSize.stillOver;
  for (const { path, lines } of files) {
    const limit = limitOf(path, fileSize);
    const ceiling = over[path];
    if (ceiling !== undefined) {
      seen.add(path);
      if (lines <= limit) out.push(`${path}: ${lines} lines is within the limit of ${limit}: remove its entry from fileSize.stillOver (ops.config.json)`);
      else if (lines > ceiling) out.push(`${path}: ${lines} lines > its ceiling ${ceiling} (the limit is ${limit}; the ceiling only goes down)`);
      else if (lines < ceiling) out.push(`${path}: ${lines} lines is under its ceiling ${ceiling}: lower the ceiling to ${lines} in fileSize.stillOver (ops.config.json)`);
    } else if (lines > limit) out.push(`${path}: ${lines} lines > ${limit} (${isTest(path) ? "a test file" : "a source file"}): split it by feature`);
  }
  for (const path of Object.keys(over)) if (!seen.has(path)) out.push(`${path}: not there any more: remove its entry from fileSize.stillOver (ops.config.json)`);
  return out;
}

/** The `stillOver` a base's settings text holds: `{}` when it has no `fileSize`, null when it is not JSON or its list is not one. */
export function stillOverIn(configText: string): Record<string, number> | null {
  let json: unknown;
  try {
    json = JSON.parse(configText);
  } catch {
    return null;
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) return null;
  const fs = (json as { fileSize?: unknown }).fileSize;
  if (fs === undefined) return {};
  if (fs === null || typeof fs !== "object") return null;
  const r = FileSize.shape.stillOver.safeParse((fs as { stillOver?: unknown }).stillOver);
  return r.success ? r.data : null;
}

/** One line per entry of `over` that the base's list does not allow: an entry the base lacks, or a ceiling above the base's. */
export function raisedAgainst(over: Record<string, number>, base: Record<string, number>): string[] {
  return Object.entries(over).flatMap(([path, ceiling]) =>
    base[path] === undefined
      ? [`${path}: added to fileSize.stillOver (the base's list does not have it): nothing is added to the list, split the file`]
      : ceiling > base[path]!
        ? [`${path}: its ceiling ${ceiling} > the base's ${base[path]}: a ceiling only goes down`]
        : [],
  );
}

export type BaseList =
  | { from: string; shown: string; list: Record<string, number> }
  | { from: string; shown: string; reason: string };

/**
 * The base's list, or why there is none to compare with. `from` is what the run says it compared with; `shown` names the
 * source in the failure line.
 */
export function baseList(root: string, env: NodeJS.ProcessEnv = process.env): BaseList {
  const given = env.FILE_SIZE_BASE_LIST;
  if (given) {
    let list: unknown;
    try {
      list = JSON.parse(given);
    } catch (e) {
      return { from: "FILE_SIZE_BASE_LIST", shown: "FILE_SIZE_BASE_LIST", reason: `not JSON (${e instanceof Error ? e.message : String(e)})` };
    }
    const ok = typeof list === "object" && list !== null && !Array.isArray(list) && Object.values(list).every((n) => Number.isInteger(n));
    return ok
      ? { from: "FILE_SIZE_BASE_LIST", shown: "FILE_SIZE_BASE_LIST", list: list as Record<string, number> }
      : { from: "FILE_SIZE_BASE_LIST", shown: "FILE_SIZE_BASE_LIST", reason: "not a JSON object of path → ceiling" };
  }
  const ref = env.FILE_SIZE_BASE_REF || (gitOk(root, "origin/HEAD") ? "origin/HEAD" : "origin/main");
  const shown = `${ref}:ops.config.json`;
  if (!gitOk(root, ref)) return { from: ref, shown, reason: `no such commit (${ref})` };
  const p = Bun.spawnSync(["git", "show", `${ref}:./ops.config.json`], { cwd: root, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) return { from: ref, shown, list: {} };
  const list = stillOverIn(p.stdout.toString());
  return list ? { from: ref, shown, list } : { from: ref, shown, reason: "its fileSize.stillOver is not a path → ceiling list" };
}

const gitOk = (root: string, rev: string): boolean =>
  Bun.spawnSync(["git", "rev-parse", "--verify", "-q", `${rev}^{commit}`], { cwd: root, stdout: "pipe", stderr: "pipe" }).exitCode === 0;

/** The `.ts` / `.tsx` … files (`extensions`) under `roots` of the checkout at `root`, with their line counts. */
export function measure(root: string, roots: string[], extensions: string[]): Measured {
  const out: Measured = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const path = `${dir}/${e.name}`;
      if (e.isDirectory()) { if (e.name !== "node_modules" && e.name !== "dist") walk(path); }
      else if (extensions.some((x) => e.name.endsWith(x))) out.push({ path, lines: lineCount(readFileSync(join(root, path), "utf8")) });
    }
  };
  for (const r of roots) walk(r.replace(/\/+$/, ""));
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The whole run for the settings `fileSizeOf` read: the output lines and the exit code. `fromCheckout` false = the settings
 * come from `OPS_KIT_CONFIG`, which is not compared with any base.
 */
export function runFileSize(
  root: string,
  fileSize: FileSize,
  opts: { fromCheckout?: boolean; env?: NodeJS.ProcessEnv } = {},
): { lines: string[]; code: number } {
  const env = opts.env ?? process.env;
  const files = measure(root, fileSize.roots, fileSize.extensions);
  const base = opts.fromCheckout === false ? null : baseList(root, env);
  const findings = [...check(files, fileSize), ...(base && "list" in base ? raisedAgainst(fileSize.stillOver, base.list) : [])];
  const lines = findings.map((f) => `${FILE_SIZE_WARNING}${f}`);
  let code = 0;
  if (!base) lines.push("the ceilings are not compared with a base: the settings come from OPS_KIT_CONFIG, and the checkout's history holds no list of them");
  else if ("reason" in base) {
    lines.push(`the ceilings cannot be compared with the base's (${base.shown}: ${base.reason})`);
    code = 1;
  } else lines.push(`the ceilings are compared with ${base.from}`);
  lines.push(`files: ${files.length} / over: ${findings.length} (warnings, not failures) / still over (listed): ${Object.keys(fileSize.stillOver).length}`);
  return { lines, code };
}
