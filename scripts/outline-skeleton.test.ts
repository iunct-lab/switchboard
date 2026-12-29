// test-reads: apps/web/src/App.tsx apps/web/src/components/ apps/web/src/api/ packages/core/src/routes/ scripts/ ops-kit/src/outline.ts ops.config.json scripts/outline-gold.json
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { checkGold, Gold } from "../ops-kit/src/outline-compare.ts";
import { missingEntries, OutlineSkeleton } from "../ops-kit/src/outline.ts";
import { buildSkeleton, namesTakenFrom, routeOf } from "./outline-skeleton.ts";

const root = resolve(import.meta.dir, "..");
const skeleton = buildSkeleton(root);

test("the printed skeleton reads through the kit's OutlineSkeleton contract", () => {
  const proc = Bun.spawnSync(["bun", join(root, "scripts/outline-skeleton.ts")], { cwd: root, stdout: "pipe", stderr: "pipe" });
  expect(proc.exitCode).toBe(0);
  const printed = OutlineSkeleton.parse(JSON.parse(proc.stdout.toString()));
  expect(printed.scopes.map((s) => s.id)).toEqual(skeleton.scopes.map((s) => s.id));
});

test("every scope has a unique id and no entry names twice in one scope", () => {
  const ids = skeleton.scopes.map((s) => s.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const s of skeleton.scopes) {
    const names = s.entries.map((e) => `${e.kind} ${e.name}`);
    expect(new Set(names).size).toBe(names.length);
  }
});

test("every file a scope names exists in this repository", () => {
  const missing = skeleton.scopes.flatMap((s) => s.files.filter((f) => !existsSync(join(root, f))).map((f) => `${s.id}: ${f}`));
  expect(missing).toEqual([]);
});

test("every component App.tsx imports is in a screen's files, and no screen is unassigned", () => {
  const app = readFileSync(join(root, "apps/web/src/App.tsx"), "utf8");
  const imported = [...app.matchAll(/from\s+"\.\/components\/(\w+)\.tsx"/g)].map((m) => `apps/web/src/components/${m[1]}.tsx`);
  expect(imported.length).toBeGreaterThan(0);
  const screenFiles = new Set(skeleton.scopes.filter((s) => s.kind === "screen").flatMap((s) => s.files));
  expect(imported.filter((f) => !screenFiles.has(f))).toEqual([]);
  expect(skeleton.scopes.map((s) => s.id)).not.toContain("unassigned");
});

test("every top-level script (not a test, not an E2E) is a script entry and a unit", () => {
  const all = readdirSync(join(root, "scripts")).filter((f) => f.endsWith(".ts") && !f.includes(".test."));
  expect(all.some((f) => f.endsWith("-e2e.ts"))).toBe(true);
  const expected = all
    .filter((f) => !f.endsWith("-e2e.ts"))
    .map((f) => `scripts/${f}`)
    .sort();
  const scripts = skeleton.scopes.find((s) => s.id === "scripts");
  expect(scripts?.entries.filter((e) => e.kind === "script").map((e) => e.name).sort()).toEqual(expected);
  expect(scripts?.units.map((u) => u.file).sort()).toEqual(expected);
});

test("a web call resolves to the daemon route it reaches, the most literal match first in any order", () => {
  const routes = [
    { path: "/api/jobs/:id", where: "a.ts:1" },
    { path: "/api/jobs/active", where: "a.ts:2" },
  ];
  expect(routeOf(routes, "/api/jobs/active")?.where).toBe("a.ts:2");
  expect(routeOf(routes, "/api/jobs/:x")?.where).toBe("a.ts:1");
  expect(routeOf(routes, "/api/other")).toBeUndefined();
  // every screen's web call lands on a route of the daemon, not on the web file it was found in
  const unresolved = skeleton.scopes.flatMap((s) => s.entries.filter((e) => e.kind === "screen-route" && !e.where.startsWith("packages/core/src/routes/")).map((e) => `${s.id}: ${e.name}`));
  expect(unresolved).toEqual([]);
});

test("every entry of a scope is covered by a unit of that scope (the check outline build runs)", () => {
  const counts = skeleton.scopes.map((s) => ({ scope: s.id, covered: s.units.flatMap((u) => u.covers.map((c) => `${s.id}:${c}`)) }));
  expect(missingEntries(skeleton, counts)).toEqual([]);
  for (const s of skeleton.scopes) {
    for (const u of s.units) expect(existsSync(join(root, u.file))).toBe(true);
  }
});

test("a screen's units are its components, each asked once as sections", () => {
  for (const s of skeleton.scopes.filter((x) => x.kind === "screen")) {
    const files = s.units.map((u) => u.file);
    expect(files.every((f) => f.endsWith(".tsx"))).toBe(true);
    expect(s.units.every((u) => u.ask === "sections")).toBe(true);
    expect(new Set(files).size).toBe(files.length);
  }
});

test("Home's units include the Approvals component it renders (its 返事が要る rows come from Approvals.tsx)", () => {
  const home = skeleton.scopes.find((s) => s.id === "home");
  expect(home?.units.map((u) => u.file)).toContain("apps/web/src/components/Approvals.tsx");
});

test("the units are the same on every run; a screen lists its own files first and then its parts by path, the rest by path", () => {
  const again = buildSkeleton(root);
  expect(JSON.stringify(again)).toBe(JSON.stringify(skeleton));
  for (const s of skeleton.scopes.filter((x) => x.kind !== "screen")) {
    const paths = s.units.map((u) => u.file);
    expect(paths).toEqual([...paths].sort());
  }
  const home = skeleton.scopes.find((s) => s.id === "home")!.units.map((u) => u.file);
  expect(home[0]).toBe("apps/web/src/components/Home.tsx");
  expect(home.slice(1)).toEqual([...home.slice(1)].sort());
});

test("the gold list names scripts and files that exist, with req and opt lists of [sink, line] pairs", () => {
  const gold = JSON.parse(readFileSync(join(root, "scripts/outline-gold.json"), "utf8")) as Record<string, { req?: unknown[]; opt?: unknown[] }>;
  const missing = Object.keys(gold).filter((f) => !existsSync(join(root, f)));
  expect(missing).toEqual([]);
  // It reads as the compare command's gold list, and with no result every required write and the nine Home sections are missed.
  const report = checkGold(Gold.parse(gold), []);
  expect(report.hit).toBe(0);
  expect(report.missed.filter((m) => m.startsWith("apps/web/src/components/Home.tsx:") && m.endsWith(" section"))).toHaveLength(9);
});

test("every component App.tsx imports is a unit of some screen", () => {
  const app = readFileSync(join(root, "apps/web/src/App.tsx"), "utf8");
  const imported = [...app.matchAll(/from\s+"\.\/components\/(\w+)\.tsx"/g)].map((m) => `apps/web/src/components/${m[1]}.tsx`);
  const units = new Set(skeleton.scopes.filter((s) => s.kind === "screen").flatMap((s) => s.units.map((u) => u.file)));
  expect(imported.filter((f) => !units.has(f))).toEqual([]);
});

test("the diagram carries the styles of every class it uses (a shape with no rule is drawn solid black)", () => {
  const html = readFileSync(join(root, "scripts/outline-architecture.html"), "utf8");
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)?.[1] ?? "";
  const svg = html.slice(html.indexOf("<svg"));
  const used = new Set([...svg.matchAll(/class="([^"]+)"/g)].flatMap((m) => m[1]!.split(/\s+/)));
  expect([...used].filter((c) => !style.includes(`.${c}{`))).toEqual([]);
});

test("only: a part that another file of its screen imports by name shows the names taken (Approvals in Home: StallRows, and AnswerArea and AskQuestion through NeedsList); the root has none", () => {
  const home = skeleton.scopes.find((s) => s.id === "home")!;
  expect(home.units.find((u) => u.file === "apps/web/src/components/Approvals.tsx")?.only).toEqual(["AnswerArea", "AskQuestion", "StallRows"]);
  expect(home.units.find((u) => u.file === "apps/web/src/components/Home.tsx")?.only).toBeUndefined();
});

test("only: the names are the named imports (an alias by its own name; a type import takes nothing); a file that takes the whole module, or the default, gives no names", () => {
  const clauses = new Map([
    ["a.tsx", [{ target: "x.tsx", typeOnly: false, clause: "{ A, B as C, type T }" }]],
    ["b.tsx", [{ target: "x.tsx", typeOnly: false, clause: "{ D }" }]],
    ["c.tsx", [{ target: "x.tsx", typeOnly: true, clause: "{ E }" }]],
  ]);
  expect(namesTakenFrom(clauses, ["x.tsx", "a.tsx", "b.tsx", "c.tsx"], "x.tsx")).toEqual(["A", "B", "D"]);
  expect(namesTakenFrom(clauses, ["c.tsx"], "x.tsx")).toBeUndefined();
  expect(namesTakenFrom(new Map([["a.tsx", [{ target: "x.tsx", typeOnly: false, clause: "* as ns" }]]]), ["a.tsx"], "x.tsx")).toBeUndefined();
  expect(namesTakenFrom(new Map([["a.tsx", [{ target: "x.tsx", typeOnly: false, clause: "X, { A }" }]]]), ["a.tsx"], "x.tsx")).toBeUndefined();
});

test("texts: every screen unit carries the i18n dictionaries as its texts, in path order", () => {
  const dict = readdirSync(join(root, "apps/web/src/i18n"))
    .filter((f) => f.endsWith(".ts") && !f.includes(".test."))
    .map((f) => `apps/web/src/i18n/${f}`)
    .sort();
  expect(dict.length).toBeGreaterThan(0);
  for (const s of skeleton.scopes.filter((x) => x.kind === "screen")) for (const u of s.units) expect(u.texts).toEqual(dict);
});
