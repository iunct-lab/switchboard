// test-reads: scripts/ ops-kit/ packages/ aws/ rescue/ container/ docs/ .github/workflows/ .claude/
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildDetails } from "./outline-details.ts";
import { startsOf, type RouteCall } from "./outline-starts.ts";

const root = mkdtempSync(join(tmpdir(), "outline-starts."));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Puts a tree of its own for one test and answers what starts each file of `of`, as `kind file:line` (and the file it goes through). */
let trees = 0;
function starts(files: Record<string, string[]>, of: string[], opts: { timers?: { file: string; line: number }[]; calls?: RouteCall[] } = {}): string[][] {
  const tree = join(root, String(trees++));
  for (const [file, lines] of Object.entries(files)) {
    mkdirSync(dirname(join(tree, file)), { recursive: true });
    writeFileSync(join(tree, file), `${lines.join("\n")}\n`);
  }
  const got = startsOf(tree, Object.keys(files), { of, timers: opts.timers ?? [], calls: opts.calls ?? [] });
  return got.map((s) => s.by.map((b) => `${b.kind} ${b.file}:${b.line}${b.via ? ` via ${b.via}` : ""}`));
}

test("this repository: the audit of merges is started by the procedures of documents, not by the file that imports it", () => {
  const repo = resolve(import.meta.dir, "..");
  const tracked = Bun.spawnSync(["git", "-C", repo, "ls-files", "-z"]).stdout.toString().split("\0").filter(Boolean);
  const [audit] = startsOf(repo, tracked, { of: ["scripts/merge-audit.ts"], timers: [], calls: [] });
  expect(audit!.by.map((b) => b.file)).not.toContain("packages/core/src/sources.ts");
  expect(audit!.by.filter((b) => b.kind === "doc").map((b) => b.file)).toContain("docs/design/merge-audit.md");
});

test("this repository: the details name what starts each file that writes", () => {
  const repo = resolve(import.meta.dir, "..");
  const details = buildDetails(repo);
  const line = (b: { file: string; line: number }) => readFileSync(join(repo, b.file), "utf8").split("\n")[b.line - 1]!;
  expect(new Set(details.starts!.map((s) => s.file))).toEqual(new Set(details.writes.map((w) => w.file)));
  // what only `ops-kit backlog` reaches, though the `if` of that command names others too
  const queue = details.starts!.find((s) => s.file === "ops-kit/src/backlog-github.ts")!;
  expect(queue.by.filter((b) => b.via === "ops-kit/src/cli.ts" && /ops-kit backlog\b/.test(line(b))).length).toBeGreaterThan(0);
  // a function of the web API that writes is started by the lines of the screens that call it
  const feedback = details.starts!.find((s) => s.file === "apps/web/src/api/feedback.ts")!;
  expect(feedback.by.length).toBeGreaterThan(0);
  expect(feedback.by.filter((b) => !/\.(?:feedback|investigate)\(/.test(line(b)))).toEqual([]);
  // `typeof api.updateSettings` is a type, not a call
  const settings = details.starts!.find((s) => s.file === "apps/web/src/api/settings.ts")!;
  expect(settings.by.filter((b) => /typeof api\./.test(line(b)))).toEqual([]);
}, 30_000);

test("an import, a comment, the file's own line, a test, private/, an entry of a list and a message run nothing", () => {
  const run = "bun scripts/a.ts";
  const got = starts(
    {
      "scripts/a.ts": [`// ${run}`, `const again = "${run} --retry";`, 'export const a = "scripts/a.ts";'],
      "src/b.ts": [
        'import { a } from "../scripts/a.ts";',
        'const later = await import("../scripts/a.ts");',
        `// ${run}`,
        "/*",
        ` ${run}`,
        "*/",
        `throw new Error("${run} で直す");`,
        'const shared = ["scripts/a.ts", "scripts/c.ts"];',
        "const kept = [",
        '  "scripts/a.ts",',
        "];",
        'const table = { "scripts/a.ts": 1 };',
        'if (existsSync("scripts/a.ts")) log(a, later, shared, kept, table);',
        // it runs programs, so a path alone in it would count if nothing left it out
        "spawn(other);",
      ],
      "src/b.test.ts": [`const c = "${run}";`],
      "private/notes.md": [`\`${run}\``],
      "c.sh": [`# ${run}`, 'echo "run bun scripts/a.ts by hand"', "cp scripts/a.ts /backup/"],
      ".github/workflows/d.yml": ["on:", "  push:", "    paths:", '      - "scripts/a.ts"', "      - scripts/a.ts", "      - 'scripts/a.ts'"],
      "ops.config.json": ["{", '  "sharedFiles": [', '    "scripts/a.ts"', "  ]", "}"],
      "scripts/c.ts": [],
    },
    ["scripts/a.ts"],
  );
  expect(got).toEqual([[]]);
});

test("a run in a command, a string of code, an array, a document and a unit, each with the kind of its place", () => {
  const got = starts(
    {
      "scripts/a.ts": [],
      "aws/host/save.sh": [],
      "aws/host/boot.sh": ['install -m 755 "$HERE/save.sh" /usr/local/bin/sb-save'],
      "aws/host/save.service": ["[Service]", "ExecStart=/usr/local/bin/sb-save"],
      "aws/host/save.timer": ["[Timer]", "OnCalendar=daily"],
      ".github/workflows/w.yml": ["    - run: bun scripts/a.ts"],
      "docs/design/schedule-samples.md": ["Run `bun scripts/a.ts` once."],
      "docs/how.md": ["`bun scripts/a.ts --dry-run`"],
      "src/name.ts": ['const names = { a: join(root, "scripts/a.ts") };'],
      "src/run.ts": ['await run(["bun", "scripts/a.ts"]);', 'const gate = join(root, "scripts/a.ts");', 'export const ci = { run: "bun scripts/a.ts" };'],
      "package.json": ["{", '  "main": "scripts/a.ts",', '  "scripts": { "a": "bun run scripts/a.ts" }', "}"],
    },
    ["scripts/a.ts", "aws/host/save.sh"],
  );
  expect(got).toEqual([
    [
      "ci .github/workflows/w.yml:1",
      "schedule docs/design/schedule-samples.md:1",
      "doc docs/how.md:1",
      "code package.json:3",
      "code src/run.ts:1",
      "code src/run.ts:2",
      "code src/run.ts:3",
    ],
    ["schedule aws/host/save.service:2"],
  ]);
});

test("a file nothing runs is followed up through what imports it, to a run, a command of the CLI, a subcommand, a route or a timer", () => {
  const got = starts(
    {
      "ops-kit/src/cli.ts": [
        'import { save } from "./save.ts";',
        'import { show } from "./show.ts";',
        'import { post } from "./post.ts";',
        'import { view } from "./view.ts";',
        "export function main(command: string) {",
        '  if (command === "save" || (command === "other" && process.env.X)) save();',
        '  if (command === "show") show(shown());',
        '  if (command === "send") return send();',
        "}",
        "function send() {",
        "  return post();",
        "}",
        "function shown() {",
        "  return view();",
        "}",
      ],
      "ops-kit/src/post.ts": ["export const post = () => {};"],
      "ops-kit/src/view.ts": ["export const view = () => {};"],
      "ops-kit/src/save.ts": ['import { write } from "./write.ts";', "export const save = () => write();"],
      "ops-kit/src/show.ts": ["export const show = () => {};"],
      "ops-kit/src/write.ts": ["export const write = () => {};"],
      "docs/how.md": ["`ops-kit save` then `ops-kit show`", "`ops-kit show`", "`ops-kit send`"],
      "src/routes/r.ts": ['import { keep } from "../keep.ts";', "export const routes = {", '  "/api/keep": () => keep(),', '  "/api/other": () => 1,', "};"],
      "src/keep.ts": [],
      "src/tick.ts": ['import { swept } from "./swept.ts";', "setInterval(swept, 1000);"],
      "src/sweep.ts": ['import { swept } from "./swept.ts";', "swept();"],
      "docs/sweep.md": ["`bun src/sweep.ts`"],
      "src/swept.ts": [],
      "src/typed.ts": ['import type { Kept } from "./alone.ts";'],
      "src/alone.ts": [],
      "src/user.sh": ["bun src/typed.ts", "bun src/entry.ts export", "bun src/entry.ts"],
      "src/entry.ts": ['import { pack } from "./pack.ts";', "const [cmd] = process.argv.slice(2);", 'if (cmd === "export") {', "  pack();", '  await import("./late.ts");', "}", "serve();"],
      "src/pack.ts": [],
      "src/late.ts": [],
      "src/routes/hook.ts": ['import { hooked } from "../hooked.ts";', "export const routes = {", '  "/api/seen": () => 1,', '  "/api/hook": () => hooked(),', "};"],
      "src/hooked.ts": [],
    },
    ["ops-kit/src/write.ts", "src/keep.ts", "src/swept.ts", "src/alone.ts", "src/pack.ts", "src/late.ts", "src/hooked.ts", "ops-kit/src/post.ts", "ops-kit/src/view.ts"],
    {
      timers: [{ file: "src/tick.ts", line: 2 }],
      calls: [
        { file: "src/routes/r.ts", line: 3, from: { file: "web/api.ts", line: 7 } },
        { file: "src/routes/r.ts", line: 4, from: { file: "web/api.ts", line: 9 } },
        // the screen asks the route above the one that uses the file, which no screen asks
        { file: "src/routes/hook.ts", line: 3, from: { file: "web/api.ts", line: 11 } },
      ],
    },
  );
  expect(got).toEqual([["doc docs/how.md:1 via ops-kit/src/cli.ts"], ["code web/api.ts:7 via src/routes/r.ts"], ["doc docs/sweep.md:1 via src/sweep.ts", "schedule src/tick.ts:2 via src/tick.ts"], [], ["code src/user.sh:2 via src/entry.ts"], ["code src/user.sh:2 via src/entry.ts"], [], ["doc docs/how.md:3 via ops-kit/src/cli.ts"], ["doc docs/how.md:1 via ops-kit/src/cli.ts", "doc docs/how.md:2 via ops-kit/src/cli.ts"]]);
});
