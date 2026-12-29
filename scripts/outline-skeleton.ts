#!/usr/bin/env bun
/**
 * The skeleton of this repository's outputs: the entries that a count must cover, per scope, and the units (one file and one
 * question) that cover them. It prints an `OutlineSkeleton` (ops-kit's contract, read by `ops-kit outline render` and
 * `outline build`) on stdout. Nothing here asks a runner: the entries are found by reading the code.
 *
 * - screens: `apps/web/src/App.tsx` imports the screen components; each group below names some of them (the grouping is
 *   a constant of this file, not a setting). A component no group names lands in the `unassigned` scope, so a new screen
 *   shows up in the check instead of passing unseen. A screen's files are its import closure: a screen reaches the
 *   components it imports, so a child's sections are shown on the parent screen too. A file that six or more screens
 *   reach is placed in one scope only (the shell when it reaches it, else the first screen that does), so its facts are
 *   asked once and its calls are counted once. The entries of a screen are the web API calls its files make (`screen-route`).
 * - outside: the daemon routes that no web API function reaches (`daemon-route`), the scripts in `scripts/` (`script`;
 *   an E2E script, `*-e2e.ts`, is a test, so it is left out), and the kit (`ops-kit/`), which has no entries of its own:
 *   its units are its entry files.
 * - settings: the settings model and the files that the owner changes (no entries; each file is a unit).
 *
 * Each screen unit is a `*.tsx` file (`sections`). A web call made by a `*.ts` file goes to the `*.tsx` unit that imports it
 * (directly first, then through the import closure); a call no `*.tsx` unit reaches goes to the scope's root component.
 * Each screen unit also lists the i18n dictionaries as its `texts` (a title is checked against them), and a part that another
 * file of the screen imports by name lists those names as its `only` (`namesTakenFrom`).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, posix, resolve } from "node:path";
import { OutlineSkeleton, type Unit } from "../ops-kit/src/outline.ts";

const WEB = "apps/web/src";
const CORE = "packages/core/src";
const APP = `${WEB}/App.tsx`;
/** A file that this many screens reach is shared: it is placed in one scope only (see the header). Below this, a child shows on each screen that reaches it. */
const SHARED_AT = 6;

/** The screens (the groups of the components App.tsx imports). A name that App.tsx no longer imports fails the build. */
const SCREEN_GROUPS: { id: string; title: string; roots: string[] }[] = [
  { id: "shell", title: "常に出る帯と入口（ヘッダー・左の一覧・バナー・フッター・要望ボタン・作業機の承認）", roots: ["App", "Rail", "ScopeBand", "RunnerLogin", "ErrorRemedy", "InvestigateButton", "RecentCheck", "Feedback", "WorkMachinePair"] },
  { id: "home", title: "Home", roots: ["Home"] },
  { id: "task", title: "Task の画面（会話・いま・状況・差分・成果物・ターミナル・横の枠）", roots: ["TaskView", "Brief", "Attachments", "Terminal"] },
  { id: "backlog", title: "Backlog（一覧・キュー・Issue のページ・変更のページ）", roots: ["Backlog", "IssuePage", "ChangePage"] },
  { id: "asks", title: "判断待ちと Schedules", roots: ["Approvals", "Schedules"] },
  { id: "numbers", title: "Insights・Ledger・Resources", roots: ["Insights", "Ledger", "Resources"] },
  { id: "settings", title: "Settings と Workspace のカード", roots: ["Settings", "WorkspaceCard"] },
];

const SETTINGS_SCOPES: { id: string; title: string; files: string[] }[] = [
  {
    id: "set-app",
    title: "アプリの設定（Settings・Task の作成欄・リポジトリごと・キュー・予定）",
    files: [
      "packages/protocol/src/model/settings.ts",
      "packages/protocol/src/model/workspace.ts",
      "packages/protocol/src/model/schedule.ts",
      "packages/protocol/src/model/backlog.ts",
      "packages/protocol/src/model/task.ts",
      `${WEB}/components/Settings.tsx`,
    ],
  },
  {
    id: "set-files",
    title: "ファイルと環境変数の設定",
    files: ["ops.config.json", "ops-kit/src/config.ts", "scripts/perf-budget.json", "known-failures.json", "packages/core/config/pricing.json"],
  },
];

type Api = { method: string; path: string; file: string };
export type Route = { path: string; where: string };
type Entry = { kind: string; name: string; where: string };
type Scope = { id: string; title: string; kind: "screen" | "outside" | "settings"; files: string[]; entries: Entry[]; units: Unit[] };

/** The relative paths of the files under `dir` (recursive), kept when `keep` says so. */
function walk(root: string, dir: string, keep: (file: string) => boolean): string[] {
  const abs = resolve(root, dir);
  if (!existsSync(abs)) return [];
  const out: string[] = [];
  for (const e of readdirSync(abs, { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...walk(root, rel, keep));
    else if (keep(rel)) out.push(rel);
  }
  return out.sort();
}

const isSource = (file: string) => /\.tsx?$/.test(file) && !file.includes(".test.") && !file.endsWith(".d.ts");
const isTsx = (file: string) => file.endsWith(".tsx");
const read = (root: string, file: string) => readFileSync(resolve(root, file), "utf8");
const byPath = (a: Unit, b: Unit) => (a.file === b.file ? (a.ask < b.ask ? -1 : a.ask > b.ask ? 1 : 0) : a.file < b.file ? -1 : 1);

/** The web API functions (`apps/web/src/api/*.ts`: an object of functions, each with its URL and method). */
function apiFunctions(root: string): Map<string, Api> {
  const api = new Map<string, Api>();
  for (const file of walk(root, `${WEB}/api`, (f) => /\.ts$/.test(f) && !f.includes(".test."))) {
    const text = read(root, file);
    const starts = [...text.matchAll(/^ {2}(\w+):\s/gm)];
    starts.forEach((m, i) => {
      const body = text.slice(m.index, starts[i + 1]?.index ?? text.length);
      const url = /[`"](\/(?:api|mcp|ws)[^`"]*)[`"]/.exec(body);
      if (!url) return;
      const path = url[1]!.replace(/\/\$\{[^}]*\}/g, "/:x").split(/\$\{|\?/)[0]!.replace(/\/+$/, "");
      const method = /method:\s*"(\w+)"/.exec(body)?.[1] ?? "GET";
      api.set(m[1]!, { method, path, file });
    });
  }
  return api;
}

/** The daemon's routes (`"/api/..."` keys in `packages/core/src/routes`). */
function coreRoutes(root: string): Route[] {
  const out: Route[] = [];
  for (const file of walk(root, `${CORE}/routes`, isSource)) {
    read(root, file)
      .split("\n")
      .forEach((line, i) => {
        const m = /^\s*"(\/(?:api|mcp)[^"]*)"\s*:/.exec(line);
        if (m) out.push({ path: m[1]!, where: `${file}:${i + 1}` });
      });
  }
  return out;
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

/** The web file a relative import `rel` of `file` names (`.ts` or `.tsx` when the path has no extension), or undefined when there is none. */
function resolveImport(root: string, file: string, rel: string): string | undefined {
  const q = posix.join(posix.dirname(file), rel);
  for (const c of [q, `${q}.ts`, `${q}.tsx`]) {
    if (existsSync(resolve(root, c)) && statSync(resolve(root, c)).isFile() && c.startsWith(`${WEB}/`) && !c.includes(".test.")) return c;
  }
  return undefined;
}

/** The files of this web tree that `file` imports (relative imports only; a test file is not an import). */
function importsOf(root: string, file: string): string[] {
  return [...read(root, file).matchAll(/from\s+"(\.{1,2}\/[^"]+)"/g)].flatMap((m) => resolveImport(root, file, m[1]!) ?? []);
}

/** One import statement of a file: the web file it names, whether it is a type import, and the clause between `import` and `from`. */
export type Clause = { target: string; typeOnly: boolean; clause: string };
function clausesOf(root: string, file: string): Clause[] {
  return [...read(root, file).matchAll(/import\s+(type\s+)?([^;"']*?)\s*from\s+"(\.{1,2}\/[^"]+)"/g)].flatMap((m) => {
    const target = resolveImport(root, file, m[3]!);
    return target ? [{ target, typeOnly: Boolean(m[1]), clause: m[2]!.trim() }] : [];
  });
}

/**
 * The names the files of a screen take from `target` through named imports (`import { A, B as C }` takes A and B; a type import
 * takes nothing). Undefined when none is taken by name, or when one of the files takes it whole (`import * as`, or the default).
 */
export function namesTakenFrom(clauses: Map<string, Clause[]>, files: string[], target: string): string[] | undefined {
  const names = new Set<string>();
  for (const f of files) {
    if (f === target) continue;
    for (const c of clauses.get(f) ?? []) {
      if (c.target !== target || c.typeOnly) continue;
      const brace = /\{([^}]*)\}/.exec(c.clause);
      for (const part of (brace?.[1] ?? "").split(",")) {
        const t = part.trim();
        if (t && !t.startsWith("type ")) names.add(t.split(/\s+as\s+/)[0]!.trim());
      }
      if (c.clause.replace(/\{[^}]*\}/, "").replace(/,/g, "").trim()) return undefined;
    }
  }
  return names.size ? [...names].sort() : undefined;
}

/** The files reached from `start` through imports. With `stop`, the walk does not enter those files (the other screens' roots). */
function closure(root: string, start: string, stop: Set<string> | null): Set<string> {
  const seen = new Set<string>();
  const todo = [start];
  while (todo.length) {
    const x = todo.pop()!;
    if (seen.has(x) || (stop?.has(x) && x !== start)) continue;
    seen.add(x);
    todo.push(...importsOf(root, x));
  }
  return seen;
}

/** The API function names a file calls (`api.name`). */
const apiCalls = (root: string, file: string) => [...new Set([...read(root, file).matchAll(/\bapi\s*\.\s*(\w+)\b/g)].map((m) => m[1]!))];

/** A file is text when it has no NUL byte (the kit's `bin/` files are scripts, but a binary is not a unit). */
const isText = (root: string, file: string) => !readFileSync(resolve(root, file)).includes(0);

export function buildSkeleton(root: string): OutlineSkeleton {
  const api = apiFunctions(root);
  const routes = coreRoutes(root);
  const i18nTexts = walk(root, `${WEB}/i18n`, (f) => f.endsWith(".ts") && isSource(f));
  const tops = importsOf(root, APP).filter((f) => f.includes("/components/"));
  const topSet = new Set(tops);
  const byName = new Map(tops.map((f) => [basename(f).replace(/\.tsx?$/, ""), f]));
  const named = new Set(SCREEN_GROUPS.flatMap((g) => g.roots));
  for (const n of named) if (n !== "App" && !byName.has(n)) throw new Error(`outline-skeleton: ${n} は App.tsx が import する画面に無い（groups から外す）`);

  const unassigned = [...byName.keys()].filter((n) => !named.has(n)).sort();
  const groups = [...SCREEN_GROUPS, ...(unassigned.length ? [{ id: "unassigned", title: "未割り当ての画面（SCREEN_GROUPS に足す）", roots: unassigned }] : [])];
  const rootOf = (n: string) => (n === "App" ? APP : byName.get(n)!);
  const rootOwner = new Map<string, string>();
  for (const g of groups) for (const n of g.roots) rootOwner.set(rootOf(n), g.id);

  // The shell stops at the other screens' roots (App.tsx's own imports); every other screen walks its whole import closure.
  const reach = new Map<string, Set<string>>();
  for (const g of groups) {
    const set = new Set<string>();
    for (const n of g.roots) for (const f of closure(root, rootOf(n), g.id === "shell" ? topSet : null)) set.add(f);
    reach.set(g.id, set);
  }
  const groupsReaching = (f: string) => groups.filter((g) => reach.get(g.id)!.has(f));
  /** The one scope a shared file is placed in: its own root's screen, else the shell, else the first screen that reaches it. */
  const placedIn = (f: string): string => {
    const owner = rootOwner.get(f);
    if (owner) return owner;
    const gs = groupsReaching(f).map((g) => g.id);
    return gs.includes("shell") ? "shell" : gs[0]!;
  };
  const filesOf = (g: { id: string }): string[] =>
    [...reach.get(g.id)!].filter((f) => !f.includes("/api/") && (groupsReaching(f).length < SHARED_AT || placedIn(f) === g.id)).sort();

  const screens: Scope[] = groups.map((g) => {
    const files = filesOf(g);
    const tsxUnits = files.filter(isTsx);
    const rootTsx = rootOf(g.roots[0]!);
    const entries = new Map<string, Entry>();
    const covers = new Map<string, Set<string>>();
    const cover = (unit: string, fn: string) => {
      const name = endpointName(api, fn);
      if (!name) return;
      addEndpoint(entries, api, routes, fn);
      if (!covers.has(unit)) covers.set(unit, new Set());
      covers.get(unit)!.add(name);
    };
    for (const t of tsxUnits) for (const fn of apiCalls(root, t)) cover(t, fn);
    const closures = new Map(tsxUnits.map((t) => [t, closure(root, t, null)]));
    const clauses = new Map(files.map((f) => [f, clausesOf(root, f)]));
    for (const f of files.filter((x) => !isTsx(x))) {
      const calls = apiCalls(root, f);
      if (calls.length === 0) continue;
      const via = tsxUnits.find((t) => importsOf(root, t).includes(f)) ?? tsxUnits.find((t) => closures.get(t)!.has(f)) ?? rootTsx;
      for (const fn of calls) cover(via, fn);
    }
    // The screen's own files come first (in the order of its roots), then the parts they use, by path: a page reads top-down.
    const rootFiles = g.roots.map(rootOf);
    const rank = (f: string) => (rootFiles.includes(f) ? rootFiles.indexOf(f) : rootFiles.length);
    const ordered = [...tsxUnits].sort((x, y) => rank(x) - rank(y) || (x < y ? -1 : x > y ? 1 : 0));
    // A part that the scope's other files import by name shows only the sections of those names (Unit.only).
    const units = ordered.map((file) => {
      const only = rootFiles.includes(file) ? undefined : namesTakenFrom(clauses, files, file);
      return { file, ask: "sections" as const, covers: [...(covers.get(file) ?? [])].sort(), texts: i18nTexts, ...(only ? { only } : {}) };
    });
    return { id: g.id, title: g.title, kind: "screen", files, entries: [...entries.values()], units };
  });

  // The daemon routes that no web API function reaches, and the scripts (top level; a test or an E2E script is not one).
  const reached = new Set([...api.values()].map((a) => routeOf(routes, a.path)?.path).filter((p): p is string => p !== undefined));
  const daemon = new Map<string, Entry>();
  for (const r of routes) if (!reached.has(r.path) && !daemon.has(r.path)) daemon.set(r.path, { kind: "daemon-route", name: r.path, where: r.where });
  const daemonFiles = [...new Set([...daemon.values()].map((e) => e.where.replace(/:\d+$/, "")))].sort();
  const scripts = readdirSync(resolve(root, "scripts"))
    .filter((f) => f.endsWith(".ts") && !f.includes(".test.") && !f.endsWith("-e2e.ts"))
    .sort()
    .map((f) => `scripts/${f}`);
  const kitUnits = ["ops-kit/src/cli.ts", ...walk(root, "ops-kit/bin", () => true).filter((f) => isText(root, f))].sort();
  const outside: Scope[] = [
    {
      id: "core",
      title: "デーモン（画面から呼ばれない経路）",
      kind: "outside",
      files: walk(root, `${CORE}/routes`, isSource),
      entries: [...daemon.values()],
      units: daemonFiles.map((file) => ({ file, ask: "writes" as const, covers: [...daemon.values()].filter((e) => e.where.startsWith(`${file}:`)).map((e) => e.name) })),
    },
    {
      id: "kit",
      title: "共通キット（ops-kit の CLI・前段・スキルの手順）",
      kind: "outside",
      files: ["ops-kit/src", "ops-kit/bin", "ops-kit/skills", "ops-kit/processes"].flatMap((d) => walk(root, d, (f) => !f.includes(".test."))),
      entries: [],
      units: kitUnits.map((file) => ({ file, ask: "writes" as const, covers: [] })),
    },
    {
      id: "scripts",
      title: "scripts/*.ts（開発・運用の入口。E2E は除く）",
      kind: "outside",
      files: scripts,
      entries: scripts.map((s) => ({ kind: "script", name: s, where: s })),
      units: scripts.map((s) => ({ file: s, ask: "writes" as const, covers: [s] })),
    },
  ];
  const settings: Scope[] = SETTINGS_SCOPES.map((s) => ({
    id: s.id,
    title: s.title,
    kind: "settings",
    files: s.files,
    entries: [],
    units: s.files.map((file) => ({ file, ask: "settings" as const, covers: [] })),
  }));

  const scopes = [...screens, ...outside, ...settings].map((s) => ({ ...s, units: s.kind === "screen" ? s.units : [...s.units].sort(byPath) }));
  return OutlineSkeleton.parse({ title: "Switchboard の全体像", scopes });
}

/** The entry name of the web API function `fn` (`<METHOD> <path>`), or undefined when the API has no such function. */
function endpointName(api: Map<string, Api>, fn: string): string | undefined {
  const a = api.get(fn);
  return a ? `${a.method} ${a.path}` : undefined;
}

/** Adds the web API function `fn` as a `screen-route` entry (keyed by its method and path, so one route is one entry). */
function addEndpoint(into: Map<string, Entry>, api: Map<string, Api>, routes: Route[], fn: string): void {
  const a = api.get(fn);
  if (!a) return;
  const name = `${a.method} ${a.path}`;
  if (!into.has(name)) into.set(name, { kind: "screen-route", name, where: routeOf(routes, a.path)?.where ?? a.file });
}

if (import.meta.main) {
  process.stdout.write(`${JSON.stringify(buildSkeleton(resolve(import.meta.dir, "..")), null, 1)}\n`);
}
