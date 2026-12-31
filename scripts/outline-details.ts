#!/usr/bin/env bun
/**
 * The details of this repository's outline (`OutlineDetails`, read by `ops-kit outline build`), printed on stdout. Everything is
 * found by reading the text of the sources: no runner, no syntax tree.
 *
 * - screens: every component `apps/web/src/App.tsx` reaches by imports, with its headings, banners and labels (the words are the
 *   i18n dictionaries'). A heading names the nearest functions, or the daemon routes, that make what it shows. A component with no
 *   heading stands for itself. Each file also gives its components (`parts`, with the lines where one places another) and the words
 *   of its buttons (`actions`).
 * - timers: `setInterval`, a `setTimeout` that arms itself again, the schedule samples, the workflows' crons, systemd timers.
 * - settings: the keys of the settings models and of `ops.config.json`, and the environment variables the daemon reads.
 * - writes: the lines of the files git has that write, and where to (outline-writes.ts).
 * - starts: for each of those files, the lines that run it (outline-starts.ts).
 *
 * It finds the forms it knows. A source written in another form is still on the page: `outline build` places every file by itself.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, posix, resolve } from "node:path";
import { OutlineDetails } from "../ops-kit/src/outline-details.ts";
import { type RouteCall, startsOf } from "./outline-starts.ts";
import { writesOf } from "./outline-writes.ts";

const WEB = "apps/web/src";
const CORE = "packages/core/src";
/** What draws a title, a banner, a label or a badge: a heading element, one of these classes, or a `label` / `title` taken from a dictionary. */
const HEADING =
  /<(h[1-6]|summary|legend)\b|className=(?:"|\{`|\{")[^"`]*\b(?:banner|grp|queue-title|ov-head|preset-head|q-head|needs-title|rail-approvals|label|lbl|badge)\b|\blabel:\s*t\(|\btitle=\{t\(/;
/** A library function with such a name makes a line that is shown as it is, also outside a heading. */
const MAKES_WORDS = /Line|Banner|Link|Notice|Heading|Text|Summary|Words|Label$/;
/** How many steps a name in a heading is followed back through the component's own constants. */
const STEPS = 4;

type By = { name: string; file: string; line: number };
type Head = { line: number; text: string; by: By[]; own: string[]; when?: string };
type LibFn = By & { texts: string[] };
type Route = { path: string; file: string; line: number };

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];
const lineAt = (s: string, i: number) => s.slice(0, i).split("\n").length;
const sentence = (s: string, n: number) => clip(/^.*?[.。](?=\s|$)/.exec(s)?.[0] ?? s, n);
const isLower = (name: string) => /^[a-z]/.test(name);

/** A top-level declaration that makes a component: `function Name`, or `const Name =` an arrow, a function, `memo` or `forwardRef`. */
const COMPONENT = /^(?:export )?(?:default )?(?:(?:async )?function ([A-Z]\w*)|const ([A-Z]\w*)\b[^=]*=\s*(?:(?:React\.)?(?:memo|forwardRef)\b|(?:async )?(?:function\b|\(|\w+ =>)))/;
const COMMENT_LINE = /^\s*(\/\/|\/?\*|\{\/\*)/;

/** The components of a file, each from its line to the line that closes it at the margin (a declaration of one line ends there). */
function partsOf(lines: string[]): { name: string; line: number; end: number }[] {
  return lines.flatMap((l, i) => {
    const m = COMPONENT.exec(l);
    if (!m) return [];
    const closing = /[;}]\s*$/.test(l) ? i : lines.findIndex((x, j) => j > i && /^(?:\}[)\]]*|\));?\s*$/.test(x));
    return [{ name: m[1] ?? m[2]!, line: i + 1, end: (closing < 0 ? lines.length - 1 : closing) + 1 }];
  });
}

/** The index right after the `}` that closes the `{` at `from` (or the `>` that closes the tag, when `from` is its `<`). */
function closeOf(s: string, from: number): number {
  const tag = s[from] === "<";
  let depth = 0;
  for (let i = from; i < s.length; i++) {
    const c = s[i]!;
    if (s.startsWith("/*", i)) i = s.indexOf("*/", i + 2) + 1 || s.length;
    else if (s.startsWith("//", i)) i = s.indexOf("\n", i) >>> 0;
    else if (c === '"' || c === "'" || c === "`") for (i++; i < s.length && s[i] !== c; i++) s[i] === "\\" && i++;
    else if (c === "{") depth++;
    else if (c === "}") {
      if (!--depth && !tag) return i + 1;
    } else if (c === ">" && tag && !depth) return i + 1;
  }
  return s.length;
}

/** The text written between the tags, without the expressions. */
function literalOf(inner: string): string {
  let text = inner;
  for (let before = ""; before !== text; ) [before, text] = [text, text.replace(/\{[^{}]*\}/g, " ")];
  return text.replace(/<[^<>]*>/g, " ").replace(/\s+/g, " ").trim();
}

/** The value of the attribute `name` of an opening tag, as written: a quoted text, or an expression in braces. */
function attributeOf(tag: string, name: string): { text?: string; code?: string } {
  const m = new RegExp(`\\s${name}=(["{])`).exec(tag);
  if (!m) return {};
  const at = m.index + m[0].length - 1;
  return m[1] === "{" ? { code: tag.slice(at, closeOf(tag, at)) } : { text: tag.slice(at + 1, tag.indexOf('"', at + 1)) };
}

/** The condition that the two lines before line `i` open around it (`x && (`, `x ? (`), else undefined. */
function conditionOf(lines: string[], i: number): string | undefined {
  const indent = (l: string) => l.length - l.trimStart().length;
  const open = lines.slice(Math.max(0, i - 2), i).reverse().find((x) => /(?:&&|\?) \($/.test(x) && indent(x) < indent(lines[i]!));
  if (!open) return undefined;
  const code = open.trim().replace(/\s*(?:&&|\?) \($/, "");
  // what is left of the `{` that is still open, and of the branch before, is not part of the condition
  return code.replace(/^.*\{(?![^{}]*\})/, "").replace(/^(?:\)\s*)?:\s*|^return\s+\(?/, "").trim() || undefined;
}

/** The words of a comment, without its marks. */
const wordsOf = (comment: string) =>
  comment
    .replace(/^\/\*\*?|\*\/$/g, "")
    .replace(/^\s*(?:\* ?|\/\/ ?)/gm, "")
    .replace(/\s+/g, " ")
    .trim();

/** The comment that ends right before `i` (a block, or `//` lines), else "". */
function commentBefore(s: string, i: number): string {
  const before = s.slice(0, Math.max(i, 0)).trimEnd();
  const block = /\/\*\*?(?:(?!\*\/)[\s\S])*\*\/$/.exec(before.slice(-3000));
  if (block) return wordsOf(block[0]);
  const lines = /(?:^[ \t]*\/\/.*\n?)+$/m.exec(before.slice(-1200));
  return lines && before.endsWith(lines[0].trimEnd()) ? wordsOf(lines[0]) : "";
}

/** The first comment of a file, before or after its imports. */
function headerOf(s: string): string {
  const m = /^(?:#!.*\n)?(?:\s*import[\s\S]*?;\n)*\s*(\/\*\*?[\s\S]*?\*\/|(?:\/\/.*\n)+)/.exec(s);
  return m ? wordsOf(m[1]!) : "";
}

export function buildDetails(root: string): OutlineDetails {
  const cache = new Map<string, string>();
  const read = (file: string): string => {
    let text = cache.get(file);
    if (text === undefined) cache.set(file, (text = readFileSync(resolve(root, file), "utf8")));
    return text;
  };
  const walk = (dir: string, match: RegExp): string[] =>
    !existsSync(resolve(root, dir))
      ? []
      : readdirSync(resolve(root, dir), { withFileTypes: true, recursive: true })
          .filter((e) => e.isFile())
          .map((e) => posix.join(dir, posix.relative(resolve(root, dir), join(e.parentPath, e.name))))
          .filter((f) => match.test(f) && !/\.test\.|\.d\.ts$|fixtures/.test(f))
          .sort();

  const files = tracked();
  const writes = writesOf(root, files);
  const timers = timersOf();
  const starts = startsOf(root, files, { of: [...new Set(writes.map((w) => w.file))], timers, calls: callsOf() });
  return OutlineDetails.parse({ title: "Switchboard の全体像", screens: screensOf(), timers, settings: settingsOf(), writes, starts });

  /** The files git has; none for a folder that is not a checkout. */
  function tracked(): string[] {
    const r = Bun.spawnSync(["git", "-C", root, "ls-files", "-z"], { stdout: "pipe", stderr: "ignore" });
    return r.exitCode === 0 ? r.stdout.toString().split("\0").filter(Boolean) : [];
  }

  function screensOf() {
    const web = new Set(walk(WEB, /\.tsx?$/));
    const texts = new Map<string, string>();
    for (const f of walk(`${WEB}/i18n`, /\.ts$/)) for (const m of read(f).matchAll(/^\s{2}(\w+):\s*\{\s*ja:\s*"((?:[^"\\]|\\.)*)"/gm)) texts.set(`${basename(f, ".ts")}.${m[1]}`, m[2]!);

    /** The dictionaries a file imports: the name it uses → the dictionary's file name. */
    const dictsOf = (s: string) =>
      new Map(
        [...s.matchAll(/import\s*\{([^}]*)\}\s*from\s*"[^"]*i18n\/(\w+)\.ts"/g)].flatMap((m) =>
          m[1]!
            .split(",")
            .map((p) => p.trim().split(/\s+as\s+/))
            .filter((p) => p[0])
            .map((p) => [p[1] ?? p[0]!, m[2]!] as const),
        ),
      );
    const wordsIn = (code: string, dicts: Map<string, string>) => uniq([...code.matchAll(/\b(\w+)\.(\w+)\b/g)].flatMap((m) => texts.get(`${dicts.get(m[1]!)}.${m[2]}`) ?? []));

    /** The value imports of a file from this web tree, with the names taken (`[name, alias?]`). */
    const importsOf = (file: string): { file: string; names: string[][] }[] =>
      [...read(file).matchAll(/import\s+(type\s+)?([^;"']*?)\s*from\s+"(\.{1,2}\/[^"]+)"/g)].flatMap((m) => {
        const target = posix.join(posix.dirname(file), m[3]!);
        const hit = [target, `${target}.ts`, `${target}.tsx`].find((x) => web.has(x));
        if (!hit || m[1]) return [];
        const names = (/\{([^}]*)\}/.exec(m[2]!)?.[1] ?? "").split(",").map((x) => x.trim()).filter((x) => x && !x.startsWith("type "));
        return [{ file: hit, names: names.map((x) => x.split(/\s+as\s+/)) }];
      });

    const reads = apiReads();
    const reached = new Set<string>();
    for (const todo = [`${WEB}/App.tsx`]; todo.length; ) {
      const f = todo.pop()!;
      if (reached.has(f) || !web.has(f)) continue;
      reached.add(f);
      todo.push(...importsOf(f).map((i) => i.file));
    }

    const libFn = (file: string, name: string): LibFn | null => {
      const s = read(file);
      const m = new RegExp(`export (?:async )?(?:function|const) ${name}\\b`).exec(s);
      if (!m) return null;
      const end = s.slice(m.index).search(/\n(?:\}|\);|\]\);)|;\n(?=\n|export|\/)/);
      const body = s.slice(m.index, end < 0 ? m.index + 1500 : m.index + end);
      return { name, file, line: lineAt(s, m.index), texts: wordsIn(body, dictsOf(s)).slice(0, 3).map((x) => clip(x, 60)) };
    };

    /** The components of a file, each with what its `<Name` lines place: a component of the file, or a name it imports (renamed or not). */
    const placesOf = (file: string, lines: string[]) => {
      const own = partsOf(lines);
      const names = new Map(own.map((p) => [p.name, { file, name: p.name }]));
      for (const i of importsOf(file)) for (const [name, alias] of i.names) names.set(alias ?? name!, { file: i.file, name: name! });
      return own.map((p) => {
        const uses = new Map<string, { file: string; name: string; line: number }>();
        lines.slice(p.line - 1, p.end).forEach((l, i) => {
          if (COMMENT_LINE.test(l)) return;
          // `<` right after a word is a type argument, not an element
          for (const m of l.matchAll(/(?<![\w$.])<([A-Z]\w*)(?=[\s/>]|$)/g)) {
            const to = names.get(m[1]!);
            if (to && !uses.has(`${to.file}#${to.name}`)) uses.set(`${to.file}#${to.name}`, { ...to, line: p.line + i });
          }
        });
        return { ...p, uses: [...uses.values()] };
      });
    };

    /** The words of each button: the dictionaries', else the text inside, else its `title` or `aria-label`. A button with none is left out. */
    const actionsOf = (s: string, lines: string[], dicts: Map<string, string>, heads: { line: number; text: string }[]) =>
      [...s.matchAll(/<button(?=[\s/>])/g)].flatMap((m) => {
        const line = lineAt(s, m.index);
        if (COMMENT_LINE.test(lines[line - 1]!)) return [];
        const open = closeOf(s, m.index);
        const tag = s.slice(m.index, open);
        const close = tag.endsWith("/>") ? open : Math.max(s.indexOf("</button>", open), open);
        const inner = s.slice(open, close);
        const attribute = (name: string) => {
          const a = attributeOf(tag, name);
          return a.code ? wordsIn(a.code, dicts) : a.text ? [a.text] : [];
        };
        let words = wordsIn(inner, dicts);
        if (!words.length) words = [literalOf(inner)].filter((x) => /[\p{L}\p{N}]/u.test(x));
        if (!words.length) words = attribute("title");
        if (!words.length) words = attribute("aria-label");
        // a heading here that begins with these words would draw them twice (inside the button, or one that reads on into it); when
        // they come later in its text, a figure may cut them, so the button is listed
        const end = lineAt(s, close);
        const here = (h: { line: number }) => (h.line >= line && h.line <= end) || (h.line < line && line <= h.line + 3 && />\s*$/.test(lines[h.line - 1]!));
        const shown = heads.some((h) => here(h) && `${h.text} / `.startsWith(`${words.join(" / ")} / `));
        return words.length && !shown ? [{ line, text: words.slice(0, 3).map((x) => clip(x, 60)).join(" / ") }] : [];
      });

    const screenOf = (file: string) => {
      const s = read(file);
      const dicts = dictsOf(s);
      const lines = s.split("\n");
      const libs = new Map<string, LibFn>();
      for (const i of importsOf(file)) {
        if (!i.file.endsWith(".ts") || /\/(i18n|api)\b|\/time\.ts/.test(i.file)) continue;
        for (const [name, alias] of i.names) {
          const fn = libFn(i.file, name!);
          if (fn) libs.set(alias ?? name!, fn);
        }
      }

      /** The component's own constants: name → the code that gives its value (for a state, also the code around its setter). */
      const consts = new Map<string, string>();
      for (const m of s.matchAll(/^\s*const\s+(\w+|\{[^}]*\}|\[[^\]]*\])\s*(?::[^=\n]+)?=\s*([^\n]*(?:\n(?!\s*(?:const|return|if|\/\/|function|useEffect)\b)[^\n]*){0,6})/gm))
        for (const n of m[1]!.matchAll(/\w+/g)) if (!consts.has(n[0])) consts.set(n[0], m[2]!);
      for (const m of s.matchAll(/\bset([A-Z]\w*)\(([^\n]*)/g)) {
        const name = m[1]![0]!.toLowerCase() + m[1]!.slice(1);
        const at = lineAt(s, m.index);
        if (consts.has(name)) consts.set(name, `${consts.get(name)} ${m[2]} ${lines.slice(Math.max(0, at - 4), at).join(" ")}`);
      }

      /** What makes the value of an expression: the names are followed step by step, and the walk ends at the first step that has a function or a read. */
      const madeBy = (code: string): { fns: string[]; routes: By[]; own: string[] } => {
        const fns: string[] = [];
        const routes: By[] = [];
        const own: string[] = [];
        const seen = new Set<string>();
        let step = [code];
        for (let depth = 0; depth < STEPS && step.length && !fns.length && !routes.length; depth++) {
          const next: string[] = [];
          for (const c of step) {
            for (const m of c.matchAll(/\bapi\.(\w+)/g)) if (reads.has(m[1]!)) routes.push(reads.get(m[1]!)!);
            // the words in quotes and the handlers of clicks are not what is shown
            for (const m of c.replace(/"[^"]*"|\bon[A-Z]\w*=\{[^\n]*?\}(?=[ >\n])/g, "").matchAll(/(?<![.\w])([a-zA-Z_]\w*)/g)) {
              const name = m[1]!;
              if (seen.has(name) || name.length < 2) continue;
              seen.add(name);
              if (libs.has(name)) {
                if (isLower(name)) fns.push(name);
              } else if (consts.has(name)) {
                const value = consts.get(name)!;
                next.push(value);
                const first = value.split("\n")[0]!.trim();
                if (depth < 2 && /\.(filter|reduce)\(/.test(first)) own.push(`${name} = ${clip(first, 150)}`);
              }
            }
          }
          step = next;
        }
        return { fns: uniq(fns), routes: uniq(routes), own: uniq(own) };
      };

      const heads: { line: number; text: string; fns: string[]; routes: By[]; own: string[] }[] = [];
      lines.forEach((l, i) => {
        if (!HEADING.test(l) || /^\s*(\/\/|\*)/.test(l)) return;
        const code = l + (/>\s*$/.test(l) ? `\n${lines.slice(i + 1, i + 4).join("\n")}` : "");
        const shownWhen = lines.slice(Math.max(0, i - 2), i).filter((x) => /&& \($|\? \($/.test(x)).join(" ");
        const made = madeBy(`${shownWhen} ${code}`);
        const words = wordsIn(code, dicts);
        for (const n of made.fns) if (!words.length || /banner/.test(l)) words.push(...libs.get(n)!.texts);
        if (!words.length) for (const m of code.matchAll(/>([^<>{}]*[^\s<>{}][^<>{}]*)</g)) words.push(m[1]!.trim());
        const text = clip(words.slice(0, 3).join(" / "), 110);
        if (text && !heads.some((h) => h.text === text)) heads.push({ line: i + 1, text, ...made, own: made.own.slice(0, 2) });
      });
      // a function that nearly every heading goes back to says nothing about one of them
      if (heads.length > 3) {
        const uses = new Map<string, number>();
        for (const h of heads) for (const n of h.fns) uses.set(n, (uses.get(n) ?? 0) + 1);
        for (const h of heads) h.fns = h.fns.filter((n) => uses.get(n)! <= Math.max(2, heads.length * 0.4));
      }
      for (const [name, fn] of libs) {
        if (!fn.texts.length || !isLower(name) || !MAKES_WORDS.test(name) || heads.some((h) => h.fns.includes(name))) continue;
        const at = new RegExp(`\\b${name}\\(`).exec(s);
        if (at) heads.push({ line: lineAt(s, at.index), text: fn.texts.join(" / "), fns: [name], routes: [], own: [] });
      }
      if (!heads.length) {
        const words = wordsIn(s, dicts).filter((x) => x.length > 3).slice(0, 3).map((x) => clip(x, 40));
        heads.push({ line: 1, text: `（見出しの無い部品）${words.join(" / ")}`, fns: [...libs.keys()].filter(isLower).slice(0, 3), routes: [], own: [] });
      }
      return {
        file,
        doc: sentence(headerOf(s) || commentBefore(s, s.search(/export function [A-Z]/)), 260),
        heads: heads.map(({ line, text, fns, routes, own }): Head => ({ line, text, own, by: [...fns.map((n) => ({ name: n, file: libs.get(n)!.file, line: libs.get(n)!.line })), ...routes], when: conditionOf(lines, line - 1) })),
        parts: placesOf(file, lines),
        actions: actionsOf(s, lines, dicts, heads),
      };
    };
    return [...reached].filter((f) => f.endsWith(".tsx")).sort().map(screenOf);
  }

  /** The requests of the web API functions (`api.<name>`): the function's line (`at`), the line of the path, the path as asked, and the daemon route when one has it. */
  function webCalls(): { name: string; file: string; at: number; line: number; path: string; method: string; route?: Route }[] {
    const routes: Route[] = walk(`${CORE}/routes`, /\.ts$/).flatMap((file) =>
      read(file)
        .split("\n")
        .flatMap((l, i) => {
          const m = /^\s*"(\/(?:api|mcp)[^"]*)"\s*:/.exec(l);
          return m ? [{ path: m[1]!, file, line: i + 1 }] : [];
        }),
    );
    return walk(`${WEB}/api`, /\.ts$/).flatMap((file) => {
      const s = read(file);
      const starts = [...s.matchAll(/^ {2}(\w+):\s/gm)];
      return starts.flatMap((m, i) => {
        const body = s.slice(m.index, starts[i + 1]?.index ?? s.length);
        const url = /[`"](\/(?:api|mcp|ws)[^`"]*)[`"]/.exec(body);
        if (!url) return [];
        const path = url[1]!.replace(/\/\$\{[^}]*\}/g, "/:x").split(/\$\{|\?/)[0]!.replace(/\/+$/, "");
        return [{ name: m[1]!, file, at: lineAt(s, m.index), line: lineAt(s, m.index + url.index), path, method: /method:\s*"(\w+)"/.exec(body)?.[1] ?? "GET", route: routeOf(routes, path) }];
      });
    });
  }

  /** Who asks a route of the daemon (the line of the web API), and who calls a function of the web API that writes (the line of a screen). */
  function callsOf(): RouteCall[] {
    const asked = webCalls();
    const writing = new Map(asked.filter((c) => c.method !== "GET").map((c) => [c.name, c]));
    const screens = walk(WEB, /\.tsx?$/).filter((f) => !f.startsWith(`${WEB}/api/`));
    return [
      ...asked.flatMap((c) => (c.route ? [{ file: c.route.file, line: c.route.line, from: { file: c.file, line: c.line } }] : [])),
      ...screens.flatMap((file) => {
        const s = read(file);
        const lines = s.split("\n");
        // a call may be cut before its dot
        return [...s.matchAll(/(?<!\btypeof )\bapi\s*\.(\w+)/g)].flatMap((m) => {
          const c = writing.get(m[1]!);
          const line = lineAt(s, m.index + m[0].length);
          return c && !COMMENT_LINE.test(lines[line - 1]!) ? [{ file: c.file, line: c.line, from: { file, line } }] : [];
        });
      }),
    ];
  }

  /** The web API functions that read (`api.<name>`), each as the daemon route it asks (its handler's line, or the function's file when no route has the path). */
  function apiReads(): Map<string, By> {
    return new Map(webCalls().filter((c) => c.method === "GET").map((c) => [c.name, { name: c.path, file: c.route?.file ?? c.file, line: c.route?.line ?? c.at }]));
  }

  function timersOf() {
    const out: { file: string; line: number; name: string }[] = [];
    const lineOf = (s: string, i: number) => clip(s.split("\n")[lineAt(s, i) - 1]!.trim(), 90);
    for (const file of [...walk(CORE, /\.ts$/), ...walk("packages/adapters", /src\/.*\.ts$/)]) {
      const s = read(file);
      for (const m of s.matchAll(/(?<!typeof )\bsetInterval\(/g)) out.push({ file, line: lineAt(s, m.index), name: lineOf(s, m.index) });
    }
    for (const file of walk(CORE, /\.ts$/)) {
      if (file.includes("test-harness")) continue;
      const s = read(file);
      // a function whose `setTimeout` calls the function itself again
      for (const m of s.matchAll(/(?:const |function |^  (?:private )?)(\w+)(?: = (?:async )?\(|\()[^\n]*\{\n(?:(?!^\}|^  \}).*\n)*?.*setTimeout\((?:(?!^\}|^  \}).*\n)*/gm)) {
        const from = m[0].indexOf("setTimeout(");
        const body = m[0].slice(from);
        if (body.includes(`${m[1]}(`) || /this\.sync\([^)]*poll: true/.test(body)) out.push({ file, line: lineAt(s, m.index + from), name: lineOf(s, m.index + from) });
      }
    }
    const samples = `${CORE}/scheduleSamples.ts`;
    if (existsSync(resolve(root, samples))) {
      const s = read(samples);
      for (const m of s.matchAll(/(?:fromDoc\("[\w-]+", "([^"]+)", "([^"]+)"|id: "[\w-]+", title: "([^"]+)", cron: "([^"]+)")/g)) out.push({ file: samples, line: lineAt(s, m.index), name: `${m[1] ?? m[3]}（${m[2] ?? m[4]}）` });
    }
    for (const file of walk(".github/workflows", /\.ya?ml$/)) for (const m of read(file).matchAll(/cron:\s*"([^"]+)"/g)) out.push({ file, line: lineAt(read(file), m.index), name: `${basename(file)}（${m[1]}）` });
    for (const file of walk("aws", /\.timer$/)) out.push({ file, line: 1, name: basename(file) });
    return out;
  }

  function settingsOf() {
    const out = new Map<string, { key: string; file: string; line: number; doc: string }>();
    const models: [file: string, prefix: string][] = [
      ["packages/protocol/src/model/settings.ts", ""],
      ["packages/protocol/src/model/schedule.ts", "schedule:"],
      ["ops-kit/src/config.ts", "ops.config:"],
    ];
    for (const [file, prefix] of models) {
      if (!existsSync(resolve(root, file))) continue;
      const lines = read(file).split("\n");
      let group = "";
      lines.forEach((l, i) => {
        const g = /^(?:export )?const (\w+?)(?:Settings|Fields)?\s*=/.exec(l);
        if (g) group = g[1]![0]!.toLowerCase() + g[1]!.slice(1);
        const m = /^\s{2,8}(\w+):\s*(?:z\.|\w+Fields\.|TreePath|Section|\w+Settings\b|\w+Choice\b|RunnerId|\w+\.(?:optional|default|prefault))/.exec(l);
        if (!m || /Patch|Entry|Snapshot/i.test(group)) return;
        const key = `${prefix}${group}.${m[1]}`;
        const doc = sentence(commentBefore(read(file), lines.slice(0, i).join("\n").length + 1), 150);
        const known = out.get(key);
        if (known) known.doc ||= doc;
        else out.set(key, { key, file, line: i + 1, doc });
      });
    }
    // a section's own key (`settings.<section>`) is not a value of its own, and a schedule's row is data
    for (const key of [...out.keys()]) {
      const section = /^settings\.(\w+)$/.exec(key)?.[1];
      if (/^schedule:(schedule|scheduleSampleInfo)\./.test(key) || (section && [...out.keys()].some((k) => k.startsWith(`${section}.`)))) out.delete(key);
    }
    for (const file of walk(CORE, /\.ts$/))
      for (const m of read(file).matchAll(/\b(?:process\.env|env)\.((?:SWITCHBOARD|OPS_KIT|BACKLOG)_\w+)/g)) {
        const key = `env:${m[1]}`;
        if (!out.has(key)) out.set(key, { key, file, line: lineAt(read(file), m.index), doc: "" });
      }
    return [...out.values()];
  }
}

/**
 * The route a web path reaches: the same segments, where `:name` on either side matches anything. When several match,
 * the one with the most segments equal as written wins (`/api/jobs/active` before `/api/jobs/:id`), whatever the order.
 */
export function routeOf(routes: Route[], path: string): Route | undefined {
  const segs = path.replace(/^\/+|\/+$/g, "").split("/");
  let best: Route | undefined;
  let bestExact = -1;
  for (const r of routes) {
    const rs = r.path.replace(/^\/+|\/+$/g, "").split("/");
    if (rs.length !== segs.length || !rs.every((a, i) => a === segs[i] || a.startsWith(":") || segs[i]!.startsWith(":"))) continue;
    const exact = rs.filter((a, i) => a === segs[i]).length;
    if (exact > bestExact) [best, bestExact] = [r, exact];
  }
  return best;
}

if (import.meta.main) process.stdout.write(`${JSON.stringify(buildDetails(resolve(import.meta.dir, "..")), null, 1)}\n`);
