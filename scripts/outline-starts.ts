/**
 * What starts each file (`starts` of `OutlineDetails`): the lines of the files git has that run it. Read from the text alone: no
 * runner, no syntax tree, no database (a schedule made on the screen is not seen).
 *
 * - a run: a command whose program is the file (bare, or after `bun` / `sh`), in a shell, YAML or unit file or in a document; in
 *   code, a string that begins with `bun` / `sh` and the path, a string that is the path and nothing else, and an array that begins
 *   with a program known by its name; `ops-kit <command>` for the kit's CLI; the name of a
 *   program of `ops-kit/bin` (not in YAML, which a machine of its own runs) or the name a script is installed under
 *   (`install … <file> <folder>/<name>`); the line of the web API that asks a route of the daemon, and the line of a screen that
 *   calls a function of the web API that writes.
 * - no run: comments, `import` / `from`, the file's own lines, tests, `private/`, the key of a table, and a path that stands alone
 *   on its line or next to another path (an entry of a list), or is only looked at (`existsSync`, `readFileSync`). Any other
 *   string of code is a message: a command named in one runs nothing, and so does a path alone in a source that runs no program. Nor is a row of a table in a document.
 *
 * A file with no run of its own is followed up through what imports it, until a file that has one, or a timer. Of a file
 * that picks its work by a command or a route, only the runs of the parts that use what was followed are taken.
 */
import { readFileSync } from "node:fs";
import { basename, posix, resolve } from "node:path";
import type { OutlineDetails } from "../ops-kit/src/outline-details.ts";
import { LEFT_OUT, maskScript, shellCommands } from "./outline-writes.ts";

export type Starter = NonNullable<OutlineDetails["starts"]>[number]["by"][number];
type At = { file: string; line: number };
/** A route of the daemon (`file`: the routes file, from `line`) and the line of the web API that asks it; or a function of the web API and the line of a screen that calls it. */
export type RouteCall = { file: string; line: number; from: At };

const CLI = "ops-kit/src/cli.ts";
const BIN = "ops-kit/bin/";
/** How many steps of imports are followed up from a file that nothing runs. */
const STEPS = 4;

const SCRIPT = /\.(?:ts|tsx|js|mjs|cjs)$/;
const DOC = /\.md$/;
const COMMANDS = /\.(?:sh|ya?ml|service|timer)$/;
/** Of the JSON files, only the two that hold commands. */
const JSON_WITH_COMMANDS = /(^|\/)(?:package|ops\.config)\.json$/;
const YAML = /\.ya?ml$/;
const DOCKERFILE = /(^|\/)Dockerfile[^/]*$/;

/** `known`: the files git has; a unit with a timer of its name runs on that timer. */
const kindOf = (file: string, known: Set<string>): Starter["kind"] =>
  file === "docs/design/schedule-samples.md" || file === "packages/core/src/scheduleSamples.ts" || file.endsWith(".timer") || (file.endsWith(".service") && known.has(file.replace(/\.service$/, ".timer")))
    ? "schedule"
    : file.startsWith(".github/workflows/")
      ? "ci"
      : DOC.test(file)
        ? "doc"
        : "code";

/** A string of code or a value of a JSON file that is a command: it begins with what runs a file, not with words about one. */
const COMMAND_STRING = /^(?:[A-Z_]\w*=\S*\s+)*(?:bun|bash|sh)\s/;

/** A line that runs `target`. `command`: the word after it (the subcommand it is given). */
type Ref = At & { target: string; command?: string };

export function startsOf(root: string, files: string[], opts: { of: string[]; timers: At[]; calls: RouteCall[] }): { file: string; by: Starter[] }[] {
  const known = new Set(files);
  const bins = new Map(files.filter((f) => f.startsWith(BIN) && f !== `${BIN}ops-kit`).map((f) => [basename(f), f]));
  const texts = new Map<string, string>();
  const read = (file: string): string => {
    let text = texts.get(file);
    if (text === undefined) {
      try {
        text = readFileSync(resolve(root, file), "utf8");
      } catch {
        text = ""; // a file git lists and the folder does not have
      }
      texts.set(file, text);
    }
    return text;
  };

  // the mask of a source is the slow part, and the walk asks for the same entry again and again
  const masks = new Map<string, ReturnType<typeof maskScript>>();
  const maskOf = (file: string) => {
    let mask = masks.get(file);
    if (!mask) masks.set(file, (mask = maskScript(read(file))));
    return mask;
  };

  /** The file a written path names: from the root, else (a relative one, or in a package.json) from the folder of the line. */
  const fileOf = (word: string, from: string): string | undefined => {
    // what stands before the path for the checkout: `$ROOT/`, `${repo}/`, `@REPO@/`, `<repo>/`
    const path = word.replace(/^(?:(?:\$\{[^}]*\}|\$\w+|@\w+@|<[^<>]*>)\/)+/, "");
    if (!/^\/?[\w.@-]+(?:\/[\w.@-]+)*$|^\.{1,2}\//.test(path)) return undefined;
    const near = posix.join(posix.dirname(from), path);
    const tried = path.startsWith(".") && /^\.{1,2}\//.test(path) ? [near, posix.normalize(path)] : JSON_WITH_COMMANDS.test(from) ? [near, path] : [path];
    // an absolute path into a copy of the checkout (`/opt/<folder>/…`): what follows the folders in front
    if (path.startsWith("/")) for (let at = path.indexOf("/"); at >= 0; at = path.indexOf("/", at + 1)) tried.push(path.slice(at + 1));
    return tried.find((f) => known.has(f) && (!path.startsWith("/") || f.includes("/")));
  };

  const refs: Ref[] = [];
  const add = (file: string, line: number, target: string | undefined, command?: string) => {
    if (target && target !== file) refs.push({ file, line, target, command });
  };

  // a script installed under a name is run by that name
  const installed = new Map<string, string>();
  for (const f of files.filter((x) => x.endsWith(".sh") && !LEFT_OUT.test(x)))
    for (const m of read(f).matchAll(/^\s*install\s[^\n]*?"?\$\{?\w+\}?\/([\w.-]+)"?\s+"?(?:\/[\w.-]+)+\/([\w-]+)"?\s*$/gm)) {
      const source = [posix.join(posix.dirname(f), m[1]!)].find((x) => known.has(x));
      if (source && basename(source) !== m[2]) installed.set(m[2]!, source);
    }

  /** The files a command runs: its program, or what `bun` or a shell is given. */
  const runs = (file: string, line: number, words: string[]) => {
    let i = 0;
    // what only runs the command that follows
    while (words[i] && /^(?:timeout|sudo|exec|command|as_user|(?:\/usr\/bin\/)?env|nohup|if|then|else|elif|do|while|until|!|\{|[A-Za-z_]\w*=.*)$/.test(words[i]!)) {
      if (words[i++] !== "timeout") continue;
      while (words[i]?.startsWith("-")) i += 2;
      i++; // the time
    }
    if (words[i] === "systemd-run") i = words.indexOf("--", i) + 1 || words.length;
    // `${NAME:-the program}`
    let program = (words[i] ?? "").replace(/^\$\{\w+:-(.*)\}$/, "$1");
    let args = words.slice(i + 1);
    if (/^(?:bun|node|bash|sh|source|\.|.*\$\{?(?:process\.execPath|BUN)\}?)$/.test(program)) {
      // the flags before the file, and `run`; `bun test` runs tests only
      let j = 0;
      while (args[j] && (args[j] === "run" || args[j]!.startsWith("-"))) j += /^(?:--cwd|--env-file|--preload)$/.test(args[j]!) ? 2 : 1;
      program = args[j] ?? "";
      args = args.slice(j + 1);
    }
    const name = basename(program);
    if (name === "ops-kit") add(file, line, known.has(CLI) ? CLI : undefined, args[0]);
    else if (bins.has(program)) add(file, line, YAML.test(file) ? undefined : bins.get(program));
    else if (installed.has(name) && (program === name || program.startsWith("/") || program.startsWith("$"))) add(file, line, installed.get(name));
    else if (program.includes("/")) {
      add(file, line, fileOf(program, file), args[0]);
    }
  };
  const commandsIn = (file: string, line: number, text: string) => {
    for (const words of shellCommands(text)) runs(file, line, words.map((w) => w.v));
  };

  /** Shell, YAML, unit files and the values of a JSON file, one line at a time. */
  const commandLines = (file: string) => {
    const json = JSON_WITH_COMMANDS.test(file);
    read(file)
      .split("\n")
      .forEach((l, i) => {
        if (json) {
          // a value that is a command, or an array that is one; a path alone on its line is an entry of a list
          for (const m of l.matchAll(/:\s*"((?:[^"\\]|\\.)*)"/g)) {
            if (COMMAND_STRING.test(m[1]!)) commandsIn(file, i + 1, m[1]!);
            // of package.json only the commands: its `main` and `exports` name what is imported
            if (file.endsWith("ops.config.json")) add(file, i + 1, fileOf(m[1]!, file));
          }
          for (const m of l.matchAll(/\[\s*"(?:bun|node|bash|sh)",\s*(?:"run",\s*)?"([^"]+)"/g)) add(file, i + 1, fileOf(m[1]!, file));
          return;
        }
        // a unit's command line, or a variable that names the command a program is to run
        let text = l.replace(/^\s*(?:-\s+)?(?:run:\s*)?(?:Exec\w+=[-+!]*|Environment=\w+_CMD=)?/, "");
        if (/^'.*'$/.test(text)) text = text.slice(1, -1).replaceAll("''", "'");
        // a quoted path alone is an entry of a list; in a workflow (the paths it watches) also one without quotes
        if (l.trimStart().startsWith("-") && (/^"[^"\s]+"$/.test(text) || (kindOf(file, known) === "ci" && /^\s*-\s+[^\s:]+\s*$/.test(l)))) return;
        commandsIn(file, i + 1, text);
      });
  };

  /** The strings of code (comments are gone with the mask). */
  const scriptLines = (file: string) => {
    const s = read(file);
    // the mask is the slow part: a source that holds none of what a run is written with needs none
    if (!/\bbun\b|\.(?:ts|tsx|js|mjs|cjs|sh)["'`]|["'`](?:gh|docker|device-auth|ops-kit|sb-[\w-]+)["'`]/.test(s)) return;
    const { code, strings } = maskOf(file);
    // in a source that runs no program, a path alone is a name it holds, not a run
    const running = /\bspawn\w*\b|\bexec\w*\(|\brun\w*\(/.test(code);
    const lines = s.split("\n");
    const ends = [...s.matchAll(/\n/g)].map((m) => m.index);
    /** The line of an offset: the newlines before it, found by halving. */
    const lineOf = (at: number) => {
      let [low, high] = [0, ends.length];
      while (low < high) {
        const mid = (low + high) >> 1;
        if (ends[mid]! < at) low = mid + 1;
        else high = mid;
      }
      return low + 1;
    };
    // in the order of the file, for the string that stands before one
    const order = [...strings.keys()].sort((a, b) => a - b);
    for (const [n, at] of order.entries()) {
      const { value } = strings.get(at)!;
      if (/(?:\bfrom|\bimport|\bimport\s*\(|\brequire\s*\()\s*$/.test(code.slice(Math.max(0, at - 40), at))) continue;
      const line = lineOf(at);
      if (/\s/.test(value)) {
        // words of a language are a message about a command, also when it begins with one
        if (COMMAND_STRING.test(value) && !/[\u3040-\u30ff\u4e00-\u9fff]/.test(value)) commandsIn(file, line, value);
        continue;
      }
      const target = running && value.includes("/") ? fileOf(value, file) : undefined;
      if (!target) {
        if (installed.has(value) && /(?:\bwhich\(|\[)\s*$/.test(code.slice(Math.max(0, at - 30), at))) add(file, line, installed.get(value));
        continue;
      }
      // a list: the path alone on its line, or with another path next to it
      if (/^\s*["'`][^"'`]*["'`],?\s*$/.test(lines[line - 1]!) && !/(?:\(|\b(?:bun|execPath)\b[^\n]*)\s*$/.test(lines[line - 2] ?? "")) continue;
      // what stands right before the quote, past the blanks and the comments (blanked by the mask)
      let back = at - 1;
      while (back >= 0 && /\s/.test(code[back]!)) back--;
      const after = code.slice(at + value.length + 2, at + value.length + 40);
      if (/^\s*:(?!:)/.test(after) && /[{,]/.test(code[back] ?? "")) continue; // a key of a table
      // after another path (nothing but the comma between them) it is an entry of a list
      const before = n ? strings.get(order[n - 1]!)! : undefined;
      if (code[back] === "," && before?.value.includes("/") && /^\s*$/.test(code.slice(before.end, back))) continue;
      // before another file name it is a list too, unless what runs it stands in front
      const next = /^\s*,\s*["'`]([^"'`\s]*(?:\/|\.(?:ts|js|json|md|sh|toml|ya?ml)(?=["'`]))[^"'`\s]*)["'`]/.test(s.slice(at + value.length + 2, at + value.length + 200));
      if (next && !/\b(?:bun|execPath)\b["'`]?\s*,?\s*$/.test(s.slice(Math.max(0, at - 30), at))) continue;
      // a path that is only looked at
      if (/\b(?:existsSync|readFileSync|read)\s*\((?:[^()]|\([^()]*\))*(?:\bjoin\s*\([^()]*)?$/.test(code.slice(Math.max(0, at - 80), at))) continue;
      add(file, line, target);
    }
    // the arrays that are a command with a program known by its name
    for (const m of s.matchAll(/\[\s*"(gh|docker|device-auth|ops-kit)",\s*"([^"\n]*)"/g)) {
      if (code[m.index] !== "[") continue;
      runs(file, lineOf(m.index), [m[1]!, m[2]!]);
    }
  };

  /** A document: its procedures are the commands written in it. */
  const docLines = (file: string) => {
    read(file)
      .split("\n")
      .forEach((l, i) => {
        // a row of a table lists what there is; it is no procedure
        if (/^\s*(?:\||<!--)/.test(l)) return;
        for (const m of l.matchAll(/(?<![\w/.-])bun\s+(?:run\s+)?(?:--?[\w-]+\s+)*"?((?:\$\{[^}]*\}|\$\w+|<[^<>]*>|[\w.@-])(?:\$\{[^}]*\}|[\w.@/$-])*)"?(?:\s+([a-z][\w-]*))?/g)) {
          add(file, i + 1, fileOf(m[1]!.replace(/\.+$/, ""), file), m[2]);
        }
        for (const m of l.matchAll(/(?<![\w/.-])ops-kit\s+([a-z][\w-]*)/g)) add(file, i + 1, known.has(CLI) ? CLI : undefined, m[1]);
        // a program named in code: at the start of a line of a block, or right after a backtick
        for (const m of l.matchAll(/(?:^\s*(?:\$ )?|`)([\w-]+)\s+[a-z<-]/g)) add(file, i + 1, bins.get(m[1]!) ?? installed.get(m[1]!));
      });
  };

  const looked = files.filter((f) => !LEFT_OUT.test(f) && !f.startsWith("private/"));
  for (const file of looked) {
    if (SCRIPT.test(file) || DOCKERFILE.test(file)) scriptLines(file);
    else if (DOC.test(file)) docLines(file);
    else if (COMMANDS.test(file) || JSON_WITH_COMMANDS.test(file)) commandLines(file);
    else if (!/\.\w+$/.test(file)) {
      const first = /^#!.*/.exec(read(file))?.[0] ?? "";
      if (/\b(?:bun|node)\b/.test(first)) scriptLines(file);
      else if (/\b(?:ba)?sh\b/.test(first)) commandLines(file);
    }
  }
  // the commands of the kit's CLI, as its own source names them
  const commands = new Set(known.has(CLI) ? [...read(CLI).matchAll(/\bcommand === "([\w-]+)"/g)].map((m) => m[1]!) : []);
  const byTarget = new Map<string, Ref[]>();
  for (const r of refs) {
    // `ops-kit` before a word that is no command is prose
    if (r.target === CLI && r.command !== undefined && !commands.has(r.command)) continue;
    const of = byTarget.get(r.target);
    if (of) of.push(r);
    else byTarget.set(r.target, [r]);
  }

  /* ---------- who imports whom ---------- */

  const packages = new Map(
    files.flatMap((f): [string, string][] => {
      if (!/(^|\/)package\.json$/.test(f)) return [];
      try {
        const { name, main, exports } = JSON.parse(read(f));
        const entry = [typeof exports === "string" ? exports : exports?.["."], main, "src/index.ts"].find((x): x is string => typeof x === "string")!;
        return name ? [[name, posix.join(posix.dirname(f), entry)]] : [];
      } catch {
        return [];
      }
    }),
  );
  /** file → the files that import it, each with the names it takes. */
  const importers = new Map<string, Map<string, { names: string[]; spec: string }>>();
  for (const file of looked) {
    if (!SCRIPT.test(file) && !(file.startsWith(BIN) && !/\.\w+$/.test(file))) continue;
    for (const m of read(file).matchAll(/^[ \t]*(?:import|export)\s+(type\s+)?([^;"']*?\s+from\s+)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm)) {
      const spec = m[3] ?? m[4]!;
      // an import of types takes nothing that runs
      if (m[1] || /^\{(?:\s*type\s+[^,}]+,?)+\s*\}\s*from\s+$/.test(m[2] ?? "")) continue;
      const path = spec.startsWith(".") ? posix.join(posix.dirname(file), spec) : packages.get(spec);
      const target = path && [path, `${path}.ts`, `${path}.tsx`, `${path}/index.ts`].find((f) => known.has(f));
      if (!target || target === file) continue;
      const names = (/\{([^}]*)\}/.exec(m[2] ?? "")?.[1] ?? "")
        .split(",")
        .map((x) => x.trim())
        .filter((x) => x && !x.startsWith("type "))
        .map((x) => x.split(/\s+as\s+/).at(-1)!);
      // nor does an import of constants alone
      if (names.length && names.every((n) => /^[A-Z][A-Z0-9_]*$/.test(n)) && /^\{[^}]*\}\s*from\s+$/.test(m[2]!)) continue;
      let of = importers.get(target);
      if (!of) importers.set(target, (of = new Map()));
      of.set(file, { names: [...(of.get(file)?.names ?? []), ...names], spec });
    }
  }

  /**
   * The parts of the CLI (a command each) or of a routes file (a route each) that use what `file` takes from a module, so a module
   * is started only by the commands and the screens that reach it. A part ends at the next one, or where the code is back at the
   * margin; what a function outside the parts uses counts for the parts that use that function. Undefined when no part does: all of them.
   */
  const partsUsing = (file: string, parts: { keys: string[]; line: number }[], taken: { names: string[]; spec: string }): Set<string> | undefined => {
    const lines = read(file).split("\n");
    const ends = lines.flatMap((l, i) => (/^[^\s/]/.test(l) ? [{ keys: [], line: i + 1 }] : []));
    const starts: { keys: string[]; line: number }[] = [...parts, ...ends].sort((a, b) => a.line - b.line);
    // the names are looked for in the code alone: a word of a string or a comment uses nothing
    const code = maskOf(file).code.split("\n");
    const names = new Set(taken.names);
    const uses = (p: { line: number }, i: number) => {
      const [from, to] = [p.line - 1, (starts[i + 1]?.line ?? lines.length + 1) - 1];
      const block = code.slice(from, to).join("\n");
      return lines.slice(from, to).join("\n").includes(`import("${taken.spec}")`) || [...names].some((n) => new RegExp(`(?<![\\w$.])${n}(?![\\w$])`).test(block));
    };
    for (let size = -1; size !== names.size; ) {
      size = names.size;
      starts.forEach((p, i) => {
        const helper = p.keys.length ? undefined : /^(?:export )?(?:async )?(?:function|const) (\w+)/.exec(lines[p.line - 1]!)?.[1];
        if (helper && !names.has(helper) && uses(p, i)) names.add(helper);
      });
    }
    const used = starts.filter((p, i) => p.keys.length && uses(p, i));
    return used.length ? new Set(used.flatMap((p) => p.keys)) : undefined;
  };

  /**
   * The lines among `refs` that reach what `taken` brings in, for a program that picks its work by its first word
   * (`if (cmd === "x") {` at the margin, closed at the margin; the rest is the run with no word). All of them when it has no such part.
   */
  const bySubcommand = (file: string, refs: Ref[], taken: { names: string[]; spec: string }): Ref[] => {
    const code = maskOf(file).code.split("\n");
    const lines = read(file).split("\n");
    const parts: string[][] = [];
    let open: string[] = [];
    const keys = new Set<string>();
    lines.forEach((l, i) => {
      const words = /^if \([^)]*\bcmd === "/.test(l) ? [...l.matchAll(/\bcmd === "([\w-]+)"/g)].map((m) => m[1]!) : [];
      if (words.length) open = words;
      for (const w of words) keys.add(w);
      parts[i] = open.length ? open : [""];
      if (l === "}") open = [];
    });
    if (!keys.size) return refs;
    const uses = (l: string, i: number) => lines[i]!.includes(`import("${taken.spec}")`) || taken.names.some((n) => new RegExp(`(?<![\\w$.])${n}(?![\\w$])`).test(l));
    const used = new Set(code.flatMap((l, i) => (!/^import\b/.test(lines[i]!) && uses(l, i) ? parts[i]! : [])));
    return used.size ? refs.filter((r) => used.has(r.command !== undefined && keys.has(r.command) ? r.command : "")) : refs;
  };

  /** The lines that run `file`. `taken`: what it takes from the module that is followed up to it. */
  const direct = (file: string, taken?: { names: string[]; spec: string }): At[] => {
    let own = byTarget.get(file) ?? [];
    if (file === CLI && taken) {
      // a command's part begins at its `if` or its `case`; `switch (command)` ends the part before it
      const blocks = read(file)
        .split("\n")
        .flatMap((l, i) => {
          // an `if` may name several commands
          const keys = [...l.matchAll(/^ {2}[^ ].*|^\s*case "[\w-]+":/g)].flatMap((m) => [...m[0].matchAll(/\b(?:command === |case )"([\w-]+)"/g)].map((x) => x[1]!));
          return keys.length || /^\s*switch \(command\)/.test(l) ? [{ keys, line: i + 1 }] : [];
        });
      const used = partsUsing(file, blocks, taken);
      if (used) own = own.filter((r) => r.command !== undefined && used.has(r.command));
    } else if (taken && SCRIPT.test(file)) own = bySubcommand(file, own, taken);
    let calls = opts.calls.filter((c) => c.file === file);
    if (calls.length && taken) {
      // every route of the file, also one that no screen asks
      const routes = read(file).split("\n").flatMap((l, i) => (/^\s*"\/[^"]*"\s*:/.test(l) ? [i + 1] : []));
      const used = partsUsing(file, [...new Set([...routes, ...calls.map((c) => c.line)])].map((line) => ({ keys: [String(line)], line })), taken);
      if (used) calls = calls.filter((c) => used.has(String(c.line)));
    }
    return [...own, ...calls.map((c) => c.from).filter((a) => a.file !== file)];
  };

  const starter = (at: At, kind: Starter["kind"], via?: string): Starter => ({ kind, file: at.file, line: at.line, ...(via ? { via } : {}) });
  const order = (by: Starter[]): Starter[] =>
    [...new Map(by.map((s) => [`${s.kind}:${s.file}:${s.line}`, s])).values()].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));

  const startersOf = (file: string): Starter[] => {
    const own = direct(file).map((a) => starter(a, kindOf(a.file, known)));
    // the kit counts a timer of the file itself
    if (own.length || opts.timers.some((t) => t.file === file)) return order(own);
    const seen = new Set([file]);
    let level = [file];
    for (let step = 0; step < STEPS && level.length; step++) {
      const next = new Map<string, { names: string[]; spec: string }>();
      for (const child of level)
        for (const [parent, taken] of importers.get(child) ?? []) {
          if (seen.has(parent)) continue;
          next.set(parent, { names: [...(next.get(parent)?.names ?? []), ...taken.names], spec: taken.spec });
        }
      level = [...next.keys()];
      for (const f of level) seen.add(f);
      const arrived = [...next].flatMap(([via, taken]) => direct(via, taken).map((a) => starter(a, kindOf(a.file, known), via)));
      // a program of `ops-kit/bin` is run by its name from every line that names `gh` or `docker`: what else was arrived at says more
      const others = arrived.filter((s) => !s.via!.startsWith(BIN));
      const by = others.length ? others : arrived;
      // a timer counts beside a run: a document that runs one importer does not say what starts another
      const found = [...by, ...opts.timers.filter((t) => next.has(t.file)).map((t) => starter(t, "schedule", t.file))];
      if (found.length) return order(found);
    }
    return [];
  };

  return opts.of.map((file) => ({ file, by: startersOf(file) }));
}
