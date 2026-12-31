/**
 * The lines of the sources that write, and where they write (`writes` of `OutlineDetails`). Read from the text alone: no runner,
 * no syntax tree. It knows these forms, and leaves out what it does not know:
 *
 * - in TypeScript and JavaScript: the file writes of `node:fs` and `Bun.write`; a command of `gh`, `git`, `aws` or `curl` written
 *   as an array or as the arguments of a call; a request whose method is written and is not GET; an AWS SDK command that is sent;
 *   a GraphQL mutation written in the call that sends it; a notification.
 * - in shell scripts and in the commands of YAML files: the same commands where they stand as a command.
 *
 * Comments, the words inside a string that is not a command, tests, fixtures and type declarations are no writes, and neither is
 * a command that only reads.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

export type Write = { file: string; line: number; to: string };

/** Tests, their tools, fixtures and type declarations. */
export const LEFT_OUT = /\.test\.|(^|\/)fixtures?\/|fixture\.|-e2e\.|(^|\/)e2e[-.]|(^|\/)(e2e|test|tests|__snapshots__)\/|harness\.ts$|\.d\.ts$/;
const SCRIPT = /\.(?:ts|tsx|js|mjs|cjs)$/;
const SHELL = /\.sh$/;
const YAML = /\.ya?ml$/;

const ISSUE = "GitHub の Issue";
const PR = "GitHub の PR";
const RELEASE = "GitHub の Release";
const GITHUB = "GitHub";
const REQUEST = "HTTP の要求";
const MACHINE = "マシンのファイル";
const NOTICE = "通知";

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const oneLine = (s: string) => clip(s.replace(/\s+/g, " ").trim(), 60);

/** One word of a command: `lit` when it is written as it is (a template keeps its `${…}`), else the expression or the variable. */
type Word = { v: string; lit: boolean; at: number };

/* ---------- commands: the same judgement for a shell line and for an array in code ---------- */

const WRITE_METHOD = /^(?:POST|PUT|PATCH|DELETE)$/;
const FIELD_FLAG = /^(?:-f|-F|--field|--raw-field|--input)(?:=|$)/;
/** The subcommands of `gh` that write to GitHub. One that is not here is no write: it reads, or it is not known. */
const GH_VERBS =
  /^(?:create|edit|close|reopen|merge|comment|delete|delete-asset|remove|upload|ready|review|revert|update-branch|set|lock|unlock|transfer|pin|unpin|develop|run|rerun|cancel|enable|disable|rename|archive|unarchive|sync|fork|copy|link|unlink|item-(?:add|archive|create|delete|edit)|field-(?:create|delete))$/;
/** The groups of `gh` that stay on the machine: the login, the extensions, the configuration. */
const GH_LOCAL = /^(?:auth|extension|config|alias)$/;
/** The flags of `gh api` that take the next word. */
const API_VALUE = /^(?:-X|--method|-H|--header|-q|--jq|-t|--template|-f|--raw-field|-F|--field|--input|--hostname|--cache|-p|--preview)$/;

/** Where a `gh api` call writes, from the text of its path. */
function apiTarget(path: string): string {
  if (/\/pulls\b|\/merges\b/.test(path)) return PR;
  if (/\/releases\b/.test(path)) return RELEASE;
  if (/\/issues\b/.test(path)) return ISSUE;
  return GITHUB;
}

/** The write method of `-X` / `--method`: the method when written, "" when the flag is not there, undefined when it cannot be read. */
function methodOf(args: Word[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const m = /^(?:-X|--method)(?:=?(.+))?$/.exec(args[i]!.v);
    if (!args[i]!.lit || !m) continue;
    const word = m[1] ? { v: m[1], lit: true } : args[i + 1];
    return word?.lit ? word.v.toUpperCase() : undefined;
  }
  return "";
}

function ghApi(args: Word[]): string | null {
  const method = methodOf(args);
  if (method === undefined || (method && !WRITE_METHOD.test(method))) return null;
  const path = args.find((a, i) => !a.v.startsWith("-") && !API_VALUE.test(args[i - 1]?.v ?? ""));
  if (!path) return null;
  // a GraphQL call is a write only when the text of a mutation is on the line
  if (/graphql$/.test(path.v)) return args.some((a) => a.lit && /^query=\s*mutation\b/.test(a.v)) ? GITHUB : null;
  return method || args.some((a) => a.lit && FIELD_FLAG.test(a.v)) ? apiTarget(path.v) : null;
}

function ghTarget(args: Word[]): string | null {
  let i = 0;
  while (args[i] && args[i]!.v.startsWith("-")) i += args[i]!.v === "-R" || args[i]!.v === "--repo" ? 2 : 1;
  const group = args[i];
  if (!group?.lit || args.some((a) => a.v === "--help")) return null;
  const rest = args.slice(i + 1);
  if (group.v === "api") return ghApi(rest);
  // `issue artifact` is a group of its own: its verb comes next
  const verb = rest.find((a, j) => !a.v.startsWith("-") && a.v !== "artifact" && !/^(?:-R|--repo)$/.test(rest[j - 1]?.v ?? ""));
  // a subcommand that cannot be read is not guessed at
  if (!verb?.lit) return null;
  if (group.v === "stack") return /^(?:push|submit|merge)$/.test(verb.v) ? PR : null;
  if (GH_LOCAL.test(group.v) || !GH_VERBS.test(verb.v) || (verb.v === "develop" && rest.some((a) => /^(?:-l|--list)$/.test(a.v)))) return null;
  return group.v === "issue" ? ISSUE : group.v === "pr" ? PR : group.v === "release" ? RELEASE : GITHUB;
}

function gitTarget(args: Word[]): string | null {
  let i = 0;
  while (args[i] && args[i]!.v.startsWith("-")) i += /^-[cC]$/.test(args[i]!.v) ? 2 : 1;
  const sub = args[i];
  if (!sub?.lit) return null;
  const rest = args.slice(i + 1);
  if (rest.some((a) => a.v === "--dry-run" || a.v === "--help")) return null;
  if (sub.v === "push") return "git の push";
  if (sub.v === "commit") return "git のコミット";
  if (sub.v !== "tag" || rest.some((a) => /^(?:-l|-n\d*|--list|--points-at|--merged|--no-merged|--contains|--sort|--format|-v)(?:=|$)/.test(a.v))) return null;
  return rest.some((a) => !a.v.startsWith("-")) ? "git のタグ" : null;
}

const AWS_SERVICES = /^(?:s3|s3api|cloudformation|ssm|iam|codebuild|scheduler|ec2|ecr|sso|logs|lambda|cloudfront|dynamodb|sns|sqs|secretsmanager)$/;
const AWS_READS = /^(?:describe|get|list|head|wait|ls|help|lookup|batch-get|filter|search|scan|query|validate|test|simulate|decode|estimate|preview|tail|download|detect|login|logout)(?:-|$)/;

function awsTarget(args: Word[]): string | null {
  let i = 0;
  while (args[i] && args[i]!.v.startsWith("--")) i += 2;
  const [service, verb, ...rest] = args.slice(i);
  if (!service?.lit || !verb?.lit || !AWS_SERVICES.test(service.v) || !/^[a-z][a-z0-9-]*$/.test(verb.v) || AWS_READS.test(verb.v)) return null;
  const name = `AWS: ${service.v === "s3api" ? "s3" : service.v}`;
  if (service.v === "s3" && (verb.v === "cp" || verb.v === "sync")) {
    // it writes to AWS when the destination is a bucket, or the source is the standard input; a copy from a bucket is a read
    const [from, to] = rest.filter((a) => a.v === "-" || !a.v.startsWith("-"));
    return from?.v === "-" || to?.v.startsWith("s3://") ? name : null;
  }
  return name;
}

function curlTarget(args: Word[]): string | null {
  const method = methodOf(args);
  const sends = args.some((a) => a.lit && /^(?:-d|--data(?:-\w+)?|-F|--form(?:-string)?|-T|--upload-file)$/.test(a.v));
  // `-G` puts the data in the address of a GET
  const get = args.some((a) => a.lit && /^(?:--get|-[fsSLkvi]*G[fsSLkvi]*)$/.test(a.v));
  if (method === undefined || !(method ? WRITE_METHOD.test(method) : sends && !get)) return null;
  return REQUEST;
}

/** Where a command writes, else null. `words[0]` is the program. */
function commandTarget(words: Word[]): string | null {
  let i = 0;
  // what only runs the command that follows
  while (words[i] && /^(?:timeout|sudo|exec|command|env|if|then|else|elif|do|while|until|!|\{|[A-Za-z_]\w*=.*)$/.test(words[i]!.v)) {
    i += words[i]!.v === "timeout" ? 2 : 1;
  }
  const [program, ...args] = words.slice(i);
  if (!program?.lit) return null;
  if (program.v === "gh") return ghTarget(args);
  if (program.v === "git") return gitTarget(args);
  if (program.v === "aws") return awsTarget(args);
  if (program.v === "curl") return curlTarget(args);
  return program.v === "notify-send" ? NOTICE : null;
}

/** Where an array of code writes: a command with its program, or the arguments of `gh`, `aws` or `gh api` without it. */
function arrayTarget(words: Word[]): string | null {
  const [first, second, third] = words;
  if (!first) return null;
  const program = commandTarget(words);
  if (program) return program;
  // a list of plain names (an enum, a table of kinds) is no command: the arguments of one hold a flag or a value
  if (words.every((w) => w.lit && !w.v.startsWith("-"))) return null;
  if (first.lit && first.v === "api") return ghApi(words.slice(1));
  if (first.lit && /^(?:issue|pr|release|label|variable|secret)$/.test(first.v)) {
    const verb = second?.v === "artifact" ? third : second;
    return verb?.lit && GH_VERBS.test(verb.v) ? ghTarget(words) : null;
  }
  if (first.lit && AWS_SERVICES.test(first.v)) return awsTarget(words);
  // the arguments of `gh api` that begin with the path, the method written out
  const method = methodOf(words);
  if (method && WRITE_METHOD.test(method) && !first.v.startsWith("-") && !words.some((w) => w.lit && /^(?:curl|gh|glab)$/.test(w.v))) return apiTarget(first.v);
  return null;
}

/* ---------- TypeScript and JavaScript ---------- */

type Str = { end: number; value: string };

/**
 * The source with its comments, its regular expressions and the insides of its strings blanked (the lines and the offsets stay),
 * and each string by the offset of its opening quote.
 */
export function maskScript(s: string): { code: string; strings: Map<number, Str> } {
  const out = s.split("");
  const strings = new Map<number, Str>();
  const blank = (from: number, to: number) => {
    for (let i = from; i < to; i++) if (out[i] !== "\n") out[i] = " ";
  };
  /** The offset after the closing quote on the same line, else -1. */
  const quoteEnd = (i: number): number => {
    for (let j = i + 1; j < s.length && s[j] !== "\n"; j++) {
      if (s[j] === "\\") j++;
      else if (s[j] === s[i]) return j + 1;
    }
    return -1;
  };
  const regexEnd = (i: number): number => {
    const before = s.slice(Math.max(0, i - 12), i).trimEnd();
    if (s[i + 1] === ">" || !(before === "" || /(?:[(,=:[!&|?{;+*%~^-]|=>|\b(?:return|typeof|case))$/.test(before))) return -1;
    let set = false;
    for (let j = i + 1; j < s.length && s[j] !== "\n"; j++) {
      if (s[j] === "\\") j++;
      else if (s[j] === "[") set = true;
      else if (s[j] === "]") set = false;
      else if (s[j] === "/" && !set) return j + 1;
    }
    return -1;
  };
  /** Reads code from `i` up to the `}` that closes the `${` it is in (or the end). */
  const scan = (i: number): number => {
    let depth = 0;
    while (i < s.length) {
      const c = s[i]!;
      if (s.startsWith("//", i)) {
        const end = s.indexOf("\n", i);
        blank(i, end < 0 ? s.length : end);
        i = end < 0 ? s.length : end;
      } else if (s.startsWith("/*", i)) {
        const end = s.indexOf("*/", i + 2);
        blank(i, end < 0 ? s.length : end + 2);
        i = end < 0 ? s.length : end + 2;
      } else if (c === '"' || c === "'") {
        const end = quoteEnd(i);
        if (end < 0) i++;
        else {
          strings.set(i, { end, value: s.slice(i + 1, end - 1) });
          blank(i + 1, end - 1);
          i = end;
        }
      } else if (c === "`") {
        let j = i + 1;
        let text = j;
        while (j < s.length && s[j] !== "`") {
          if (s[j] === "\\") j += 2;
          else if (s.startsWith("${", j)) {
            blank(text, j);
            j = scan(j + 2) + 1;
            text = j;
          } else j++;
        }
        blank(text, j);
        strings.set(i, { end: j + 1, value: s.slice(i + 1, j) });
        i = j + 1;
      } else if (c === "/" && regexEnd(i) > 0) {
        const end = regexEnd(i);
        blank(i, end);
        i = end;
      } else if (c === "{") {
        depth++;
        i++;
      } else if (c === "}") {
        if (!depth--) return i;
        i++;
      } else i++;
    }
    return i;
  };
  for (let i = 0; i < s.length; i = scan(i) + 1);
  return { code: out.join(""), strings };
}

/** The items between the bracket at `open` and the one that closes it, split at its own commas: `[from, to]` offsets, trimmed. */
function itemsOf(code: string, open: number): [number, number][] {
  const items: [number, number][] = [];
  let depth = 0;
  let from = open + 1;
  const add = (to: number) => {
    const text = code.slice(from, to);
    const a = from + text.length - text.trimStart().length;
    if (a < to) items.push([a, from + text.trimEnd().length]);
    from = to + 1;
  };
  for (let i = open + 1; i < code.length; i++) {
    const c = code[i]!;
    if (c === "(" || c === "[" || c === "{") depth++;
    else if (c === ")" || c === "]" || c === "}") {
      if (!depth--) {
        add(i);
        break;
      }
    } else if (c === "," && !depth) add(i);
  }
  return items;
}

/** The nearest bracket before `i` that is still open there, else -1. */
function openBefore(code: string, i: number): number {
  let depth = 0;
  for (let j = i - 1; j >= 0 && i - j < 2000; j--) {
    const c = code[j]!;
    if (c === ")" || c === "]" || c === "}") depth++;
    else if ((c === "(" || c === "[" || c === "{") && !depth--) return j;
  }
  return -1;
}

const FS_WRITE = /(?<![\w$])(?:(\w+)\.)?(writeFileSync|writeFile|appendFileSync|appendFile|renameSync|rename|copyFileSync|copyFile)(?=\s*\()|\bBun\.write(?=\s*\()/g;
const SDK_SEND = /(?:\b(\w+)\.)?\bsend\(\s*new (?:Put|Delete|Update|Create|Start|Stop|Publish|Copy|Attach|Detach|Terminate|Reboot|Modify|Execute)\w*Command\b/g;
const NOTIFICATION = /\bnew Notification\(|\b(?:showNotification|sendNotification)\(/g;

function scriptWrites(s: string): { at: number; to: string }[] {
  const { code, strings } = maskScript(s);
  const out: { at: number; to: string }[] = [];
  const word = ([a, b]: [number, number]): Word => {
    const str = strings.get(a);
    return str?.end === b ? { v: str.value, lit: true, at: a } : { v: s.slice(a, b), lit: false, at: a };
  };
  const wordsAt = (open: number) => itemsOf(code, open).map(word);

  const readsFs = /["'](?:node:)?fs(?:\/promises)?["']/.test(s);
  for (const m of code.matchAll(FS_WRITE)) {
    const [, object, name] = m;
    const open = code.indexOf("(", m.index + m[0].length);
    if (name) {
      if (object ? !/^(?:fs|fsp|fsPromises|promises)$/.test(object) : !readsFs || code[m.index - 1] === ".") continue;
      // a declaration of a function or a method with that name writes nothing
      if (/(?:function|async)\s+$/.test(code.slice(Math.max(0, m.index - 12), m.index)) || /^\(\s*\w+\??\s*:/.test(code.slice(open, open + 60))) continue;
    }
    // the second argument of a rename or a copy is what is written
    const target = itemsOf(code, open)[name && /^(?:rename|copy)/.test(name) ? 1 : 0];
    const path = target ? s.slice(...target) : "";
    if (/^(?:(?:Bun|process)\.std(?:out|err)|[12])$/.test(path)) continue;
    out.push({ at: m.index, to: path && path.length <= 60 && !path.includes("\n") ? `${MACHINE}: ${path}` : MACHINE });
  }

  for (let i = code.indexOf("["); i >= 0; i = code.indexOf("[", i + 1)) {
    const words = wordsAt(i);
    // the array a function named `git` (or `raw`, its unchecked form) is given holds the arguments of git
    const git = /(?<![\w$.])(?:git|raw)\(\s*$/.test(code.slice(Math.max(0, i - 12), i));
    // likewise the array a function named `gh` is given (`gh.run`, too) holds the arguments of gh
    const gh = /(?<![\w$])gh(?:\.run)?\(\s*$/.test(code.slice(Math.max(0, i - 12), i));
    const to = git ? gitTarget(words) : gh ? ghTarget(words) : arrayTarget(words);
    if (to) out.push({ at: words[0]!.at, to });
  }
  // the arguments of git written one by one, after the folder when it is given first
  for (const m of code.matchAll(/(?<![\w$.])(?<!function )git\(/g)) {
    const words = wordsAt(m.index + m[0].length - 1);
    const from = words.findIndex((w) => w.lit);
    const to = from < 0 || words[0]!.v.startsWith("[") ? null : gitTarget(words.slice(from));
    if (to) out.push({ at: words[from]!.at, to });
  }

  /** A request: to GitHub when `gh.api` sends it, else named by the argument of the call that reads as where it goes. */
  const request = (at: number, call: number) => {
    const args = wordsAt(call);
    const where = args.find((w) => w.lit && w.v.includes("/")) ?? args.find((w) => !w.lit && /url|path|base/i.test(w.v) && !/^[{[]/.test(w.v));
    const path = where ? oneLine(where.v) : "";
    if (/\bgh\.api$/.test(code.slice(Math.max(0, call - 12), call))) out.push({ at, to: apiTarget(path) });
    else out.push({ at, to: path ? `${REQUEST}: ${path}` : REQUEST });
  };
  for (const m of code.matchAll(/(?<![\w$.])method\s*:/g)) {
    // the value, to the next comma or the end of the object: the method written out, or a choice that holds one
    const from = m.index + m[0].length;
    const length = code.slice(from).search(/[,;}\n]/);
    const value = s.slice(from, length < 0 ? s.length : from + length).trim();
    // a union of methods is a type, not a request
    if (!/(?:^|\?|:|\?\?)\s*["'](?:POST|PUT|PATCH|DELETE)["']/.test(value) || /["']\s*\|\s*["']/.test(value)) continue;
    const object = openBefore(code, m.index);
    const call = object < 0 ? -1 : openBefore(code, object);
    if (call >= 0 && code[call] === "(") request(m.index, call);
    else out.push({ at: m.index, to: REQUEST });
  }
  for (const m of code.matchAll(/(?<![\w$])(?<!function )(?:api|call)\(/g)) {
    const words = wordsAt(m.index + m[0].length - 1);
    // the arguments of `gh api` written one by one
    if (words[0]?.lit && /^(?:-X|--method)$/.test(words[0].v)) {
      const to = ghApi(words);
      if (to) out.push({ at: m.index, to });
      continue;
    }
    // the method comes first, or after what the call is made with
    const at = words.slice(0, 2).findIndex((w) => w.lit && WRITE_METHOD.test(w.v));
    if (at < 0) continue;
    const path = words[at + 1];
    out.push({ at: m.index, to: path?.lit && path.v ? `${REQUEST}: ${oneLine(path.v)}` : REQUEST });
  }

  // a GraphQL mutation whose text is written in the call
  for (const m of code.matchAll(/\bgraphql\(/g)) {
    if (wordsAt(m.index + m[0].length - 1).some((w) => w.lit && /^\s*mutation\b/.test(w.v))) out.push({ at: m.index, to: GITHUB });
  }

  for (const m of code.matchAll(SDK_SEND)) out.push({ at: m.index, to: m[1] && AWS_SERVICES.test(m[1]) ? `AWS: ${m[1]}` : "AWS" });
  for (const m of code.matchAll(NOTIFICATION)) if (!/function\s+$/.test(code.slice(Math.max(0, m.index - 10), m.index))) out.push({ at: m.index, to: NOTICE });
  return out;
}

/* ---------- shell and YAML ---------- */

/** The commands of a shell text, each as its words with the quotes taken off; a `$(…)` is a command of its own. */
export function shellCommands(s: string): Word[][] {
  const commands: Word[][] = [];
  const heredocs: string[] = [];
  /** The offset after the `))` that closes the arithmetic whose `((` is at `i`, else -1 (a subshell in a `$(…)`). */
  const arithmeticEnd = (i: number): number => {
    let depth = 0;
    for (let j = i; j < s.length && s.startsWith("((", i); j++) {
      if (s[j] === "(") depth++;
      else if (s[j] === ")" && --depth === 1) return s[j + 1] === ")" ? j + 2 : -1;
    }
    return -1;
  };
  /** Reads commands from `i` up to the `)` that closes a `$(` (when `nested`), else to the end. */
  const scan = (i: number, nested: boolean): number => {
    let words: Word[] = [];
    let word: Word | undefined;
    let depth = 0;
    const put = (text: string, lit = true) => {
      word ??= { v: "", lit: true, at: i };
      word.v += text;
      word.lit &&= lit;
    };
    const endWord = () => {
      if (word) words.push(word);
      word = undefined;
    };
    const endCommand = () => {
      endWord();
      if (words.length) commands.push(words);
      words = [];
    };
    /** A `$…` at `i`, in quotes or not. */
    const dollar = () => {
      const sum = s.startsWith("$((", i) ? arithmeticEnd(i + 1) : -1;
      if (sum > 0) {
        put(s.slice(i, sum), false);
        i = sum;
      } else if (s.startsWith("$(", i)) {
        const end = scan(i + 2, true);
        put(s.slice(i, end + 1), false);
        i = end + 1;
      } else {
        const name = /^\$(?:\{[^}]*\}|\w+|[^'"\s()])?/.exec(s.slice(i, i + 200))![0];
        // a variable is kept as written: the text around it (`s3://$BUCKET/x`) still says where
        put(name);
        i += name.length;
      }
    };
    while (i < s.length) {
      const c = s[i]!;
      if (c === "#" && !word) {
        const end = s.indexOf("\n", i);
        i = end < 0 ? s.length : end;
      } else if (c === "\\") {
        if (s[i + 1] !== "\n") put(s[i + 1] ?? "");
        i += 2;
      } else if (c === "'") {
        const end = s.indexOf("'", i + 1);
        put(s.slice(i + 1, end < 0 ? s.length : end));
        i = end < 0 ? s.length : end + 1;
      } else if (c === '"') {
        put("");
        for (i++; i < s.length && s[i] !== '"'; ) {
          if (s[i] === "\\") {
            put(s[i + 1] ?? "");
            i += 2;
          } else if (s[i] === "$") dollar();
          else put(s[i++]!);
        }
        i++;
      } else if (c === "$") dollar();
      else if (s.startsWith("<<<", i)) {
        // a here-string: its text is the next word
        put("<<<");
        i += 3;
      } else if (s.startsWith("<<", i) && /^<<-?\s*["']?[A-Za-z_]/.test(s.slice(i, i + 40))) {
        const m = /^<<-?\s*["']?(\w+)["']?/.exec(s.slice(i, i + 80))!;
        heredocs.push(m[1]!);
        endWord();
        i += m[0].length;
      } else if (c === "\n") {
        endCommand();
        i++;
        // the body of a here-document is data, not commands
        for (let mark = heredocs.shift(); mark !== undefined; mark = heredocs.shift()) {
          const end = new RegExp(`^[ \\t]*${mark}[ \\t]*$`, "m").exec(s.slice(i));
          if (end) i += end.index + end[0].length;
        }
      } else if (c === " " || c === "\t") {
        endWord();
        i++;
      } else if (c === "&" && (s[i - 1] === ">" || s[i + 1] === ">")) {
        put(c);
        i++;
      } else if (c === ";" || c === "|" || c === "&") {
        endCommand();
        i++;
      } else if (c === "(" && !word && arithmeticEnd(i) > 0) {
        endCommand();
        i = arithmeticEnd(i);
      } else if (c === "(") {
        endCommand();
        depth++;
        i++;
      } else if (c === ")") {
        endCommand();
        if (nested && !depth) return i;
        depth--;
        i++;
      } else {
        put(c);
        i++;
      }
    }
    endCommand();
    return i;
  };
  scan(0, false);
  return commands;
}

function shellWrites(s: string): { at: number; to: string }[] {
  return shellCommands(s).flatMap((words) => {
    const to = commandTarget(words);
    return to ? [{ at: words.find((w) => /^(?:gh|git|aws|curl|notify-send)$/.test(w.v))!.at, to }] : [];
  });
}

/** Each line of a YAML file on its own: what a `run:` or a quoted list item holds is read as a shell line. */
function yamlWrites(s: string): { at: number; to: string }[] {
  let offset = 0;
  return s.split("\n").flatMap((line) => {
    const start = offset;
    offset += line.length + 1;
    const lead = /^\s*(?:-\s+)?(?:run:\s*)?/.exec(line)![0].length;
    let text = line.slice(lead);
    if (/^'.*'$/.test(text)) text = text.slice(1, -1).replaceAll("''", "'");
    else if (/^".*"$/.test(text)) text = text.slice(1, -1).replaceAll('\\"', '"');
    return shellWrites(text).map((w) => ({ at: start, to: w.to }));
  });
}

/** How a file is read, from its name, else from the first line of a program without an extension. */
function readerOf(file: string, text: () => string): ((s: string) => { at: number; to: string }[]) | undefined {
  if (SCRIPT.test(file)) return scriptWrites;
  if (SHELL.test(file)) return shellWrites;
  if (YAML.test(file)) return yamlWrites;
  if (/\.\w+$/.test(file)) return undefined;
  const first = /^#!.*/.exec(text())?.[0] ?? "";
  return /\b(?:bun|node)\b/.test(first) ? scriptWrites : /\b(?:ba)?sh\b/.test(first) ? shellWrites : undefined;
}

/** The lines that write in `files` (paths under `root`), each line and place once. */
export function writesOf(root: string, files: string[]): Write[] {
  return files.flatMap((file) => {
    if (LEFT_OUT.test(file)) return [];
    let text: string | undefined;
    const read = () => {
      if (text === undefined)
        try {
          text = readFileSync(resolve(root, file), "utf8");
        } catch {
          text = ""; // a file git lists and the folder does not have
        }
      return text;
    };
    const reader = readerOf(file, read);
    if (!reader) return [];
    const source = read();
    const writes = reader(source).map(({ at, to }) => ({ file, line: source.slice(0, at).split("\n").length, to }));
    return [...new Map(writes.map((w) => [`${w.line} ${w.to}`, w])).values()].sort((a, b) => a.line - b.line);
  });
}
