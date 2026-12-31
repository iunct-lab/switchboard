// test-reads: apps/web/src/ packages/core/src/ packages/protocol/src/model/ packages/adapters/ ops-kit/src/config.ts .github/workflows/ aws/
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildDetails, routeOf } from "./outline-details.ts";

const root = mkdtempSync(join(tmpdir(), "outline-details."));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function put(files: Record<string, string[]>): void {
  for (const [file, lines] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), `${lines.join("\n")}\n`);
  }
}

test("a small tree: each wording with the nearest code that makes it, a component with no heading, timers and settings", () => {
  put({
    "apps/web/src/App.tsx": ['import { Inbox } from "./components/Inbox.tsx";', 'import { Plain } from "./components/Plain.tsx";', "export function App() { return null; }"],
    "apps/web/src/i18n/box.ts": ["export const box = {", '  waiting: { ja: "返事を待っているもの", en: "Waiting" },', '  jobs: { ja: "動いている仕事", en: "Jobs" },', '  hint: { ja: "ここに出ます", en: "Here" },', "};"],
    "apps/web/src/api/jobs.ts": ["export const jobs = {", '  activeJobs: () => get("/api/jobs/active"),', '  stopJob: (id: string) => send(`/api/jobs/${id}`, { method: "POST" }),', "};"],
    "apps/web/src/waiting.ts": ["export function waitingOf(rows: string[]) {", "  return rows;", "}"],
    "apps/web/src/components/Inbox.tsx": [
      "/** The inbox. It lists what waits. */",
      'import { box as m } from "../i18n/box.ts";',
      'import { waitingOf } from "../waiting.ts";',
      "export function Inbox({ rows }: { rows: string[] }) {",
      "  const waiting = waitingOf(rows);",
      "  const [jobs, setJobs] = useState([]);",
      "",
      "",
      "  useEffect(() => { api.activeJobs().then((r) => setJobs(r)); }, []);",
      "  return <><h2>{t(m.waiting)} {waiting.length}</h2>{gap}",
      "    <h3>{t(m.jobs)} {jobs.length}</h3></>;",
      "}",
    ],
    "apps/web/src/components/Plain.tsx": ['import { box as m } from "../i18n/box.ts";', "export function Plain() { return <p>{t(m.hint)}</p>; }"],
    "apps/web/src/components/Unused.tsx": ["export function Unused() { return <h2>unused</h2>; }"],
    "packages/core/src/routes/jobs.ts": ["export const routes = {", '  "/api/jobs/:id": one,', '  "/api/jobs/active": active,', "};"],
    "packages/core/src/poll.ts": ["const every = setInterval(read, 1000);", "function again() {", "  setTimeout(() => again(), 5000);", "}", "function once() {", "  setTimeout(() => done(), 5000);", "}", "const dir = process.env.SWITCHBOARD_SAMPLE_DIR;"],
    "packages/protocol/src/model/settings.ts": ["export const taskSettings = z.object({", "  /** How many run at a time. */", "  limit: z.number().default(2),", "});"],
  });
  const d = buildDetails(root);
  expect(d.screens.map((s) => s.file)).toEqual(["apps/web/src/App.tsx", "apps/web/src/components/Inbox.tsx", "apps/web/src/components/Plain.tsx"]);
  expect(d.screens[1]).toEqual({
    file: "apps/web/src/components/Inbox.tsx",
    doc: "The inbox.",
    heads: [
      { line: 10, text: "返事を待っているもの", by: [{ name: "waitingOf", file: "apps/web/src/waiting.ts", line: 1 }], own: [] },
      { line: 11, text: "動いている仕事", by: [{ name: "/api/jobs/active", file: "packages/core/src/routes/jobs.ts", line: 3 }], own: [] },
    ],
    parts: [{ name: "Inbox", line: 4, end: 12, uses: [] }],
    actions: [],
  });
  expect(d.screens[2]!.heads).toEqual([{ line: 1, text: "（見出しの無い部品）ここに出ます", by: [], own: [] }]);
  expect(d.timers.map((t) => `${t.file}:${t.line}`)).toEqual(["packages/core/src/poll.ts:1", "packages/core/src/poll.ts:3"]);
  expect(d.settings.map(({ key, line, doc }) => ({ key, line, doc }))).toEqual([
    { key: "task.limit", line: 3, doc: "How many run at a time." },
    { key: "env:SWITCHBOARD_SAMPLE_DIR", line: 8, doc: "" },
  ]);
});

test("routeOf: the route with the most segments as written wins, whatever the order", () => {
  const at = (path: string) => ({ path, file: "r.ts", line: 1 });
  expect(routeOf([at("/api/jobs/:id"), at("/api/jobs/active")], "/api/jobs/active")?.path).toBe("/api/jobs/active");
  expect(routeOf([at("/api/jobs/:id")], "/api/jobs/:x")?.path).toBe("/api/jobs/:id");
  expect(routeOf([at("/api/jobs/:id")], "/api/jobs")).toBeUndefined();
});

test("this repository: every component App.tsx imports is a screen, each with at least one wording", () => {
  const repo = resolve(import.meta.dir, "..");
  const d = buildDetails(repo);
  const screens = new Map(d.screens.map((s) => [s.file, s]));
  const imported = [...readFileSync(join(repo, "apps/web/src/App.tsx"), "utf8").matchAll(/^import \{.*from "\.\/(components\/[^"]+\.tsx)"/gm)].map((m) => `apps/web/src/${m[1]}`);
  expect(imported.length).toBeGreaterThan(0);
  expect(imported.filter((f) => !screens.has(f))).toEqual([]);
  expect(d.screens.filter((s) => !s.heads.length)).toEqual([]);
  expect(d.timers.length).toBeGreaterThan(0);
  expect(d.settings.length).toBeGreaterThan(0);
}, 30_000);

test("parts: the component that places another, the buttons and the conditions", () => {
  put({
    "apps/web/src/App.tsx": ['import { Panel } from "./components/Panel.tsx";', "export function App() {", "  return <Panel />;", "}"],
    "apps/web/src/i18n/act.ts": ["export const act = {", '  save: { ja: "保存する", en: "Save" },', '  close: { ja: "閉じる", en: "Close" },', '  list: { ja: "一覧", en: "List" },', '  help: { ja: "ヘルプ", en: "Help" },', '  again: { ja: "再評価", en: "Again" },', '  againTitle: { ja: "採点をやり直します", en: "Again" },', "};"],
    "apps/web/src/components/Item.tsx": ["export function Item() {", "  return <li />;", "}", "export function Other() {", "  return <li />;", "}"],
    "apps/web/src/components/Panel.tsx": [
      'import { act as m } from "../i18n/act.ts";',
      'import { Item as Entry } from "./Item.tsx";',
      "export function Panel({ open }: {",
      "  open: boolean;",
      "}) {",
      "  return (",
      "    <div>",
      "      {open && (",
      "        <h2>{t(m.list)}</h2>",
      "      )}",
      "      <Row />",
      "      <Row />",
      "      <Entry />",
      "      <Other />",
      "      {/* <Spare /> */}",
      "      <button",
      "        onClick={() => save(1 > 0)}",
      "      >",
      "        {t(m.save)}",
      "      </button>",
      "      <button>Retry</button>",
      "      <button aria-label={t(m.close)}>×</button>",
      '      <button title="Next">{open ? <Icon /> : null}</button>',
      "      <button>▲</button>",
      "      <button title={t(m.help)}>?</button>",
      "      <hr />",
      "      <hr />",
      "      <hr />",
      "      <button title={t(m.againTitle)}>{t(m.again)}</button>",
      "      <button",
      "        // the panel's own way out",
      "        onClick={leave}",
      "      >",
      "        Leave",
      "      </button>",
      "    </div>",
      "  );",
      "}",
      "const Row = () => <p />;",
      "const Spare = memo(function Spare() {",
      "  return <p />;",
      "});",
      'const LIMITS: Record<string, number> = { a: 1 };',
    ],
  });
  const panel = buildDetails(root).screens.find((s) => s.file === "apps/web/src/components/Panel.tsx")!;
  expect(panel.parts).toEqual([
    {
      name: "Panel",
      line: 3,
      end: 38,
      uses: [
        { file: "apps/web/src/components/Panel.tsx", name: "Row", line: 11 },
        { file: "apps/web/src/components/Item.tsx", name: "Item", line: 13 },
      ],
    },
    { name: "Row", line: 39, end: 39, uses: [] },
    { name: "Spare", line: 40, end: 42, uses: [] },
  ]);
  expect(panel.actions).toEqual([
    { line: 16, text: "保存する" },
    { line: 21, text: "Retry" },
    { line: 22, text: "閉じる" },
    { line: 23, text: "Next" },
    // its heading begins with the title, and a figure may cut the words after it
    { line: 29, text: "再評価" },
    { line: 30, text: "Leave" },
  ]);
  // the title of a button that already is a heading is not listed again as a button
  expect(panel.heads.map((h) => h.text)).toEqual(["一覧", "ヘルプ", "採点をやり直します / 再評価"]);
  expect(panel.heads[0]!.when).toBe("open");
});

test("this repository: the parts follow the component, not the file, and no wording is out of App's reach", () => {
  const repo = resolve(import.meta.dir, "..");
  const d = buildDetails(repo);
  const screens = new Map(d.screens.map((s) => [s.file, s]));
  const partOf = (file: string, name: string) => screens.get(file)!.parts.find((p) => p.name === name)!;
  const under = (file: string, name: string, seen = new Set<string>()) => {
    const key = `${file}#${name}`;
    const part = screens.get(file)?.parts.find((p) => p.name === name);
    if (!part || seen.has(key)) return seen;
    seen.add(key);
    for (const u of part.uses) under(u.file, u.name, seen);
    return seen;
  };

  const home = "apps/web/src/components/Home.tsx";
  const cards = "apps/web/src/components/HomeCards.tsx";
  const needs = "apps/web/src/components/NeedsList.tsx";
  const lineOf = (file: string, element: RegExp) => readFileSync(join(repo, file), "utf8").split("\n").findIndex((l) => element.test(l)) + 1;
  expect(partOf(home, "Home").uses).toContainEqual({ file: cards, name: "HomeCards", line: lineOf(home, /<HomeCards\b/) });
  expect(partOf(cards, "HomeCards").uses).toContainEqual({ file: needs, name: "NeedsList", line: lineOf(cards, /<NeedsList\b/) });
  expect([...under(home, "Home")]).toContain(`${needs}#NeedsList`);

  const issue = under("apps/web/src/components/IssuePage.tsx", "IssuePage");
  const backlog = "apps/web/src/components/Backlog.tsx";
  // the Issue page takes one component of the Backlog's file, and not the rest of that screen with it
  expect([...issue]).toContain(`${backlog}#Decision`);
  expect([...issue]).not.toContain(`${backlog}#Backlog`);
  expect([...issue]).not.toContain(`${backlog}#ViewPicker`);

  // a part with a wording or a button: the smallest part that holds its line, else the first of the file (as the figures read it)
  const reached = under("apps/web/src/App.tsx", "App");
  const out = d.screens.flatMap((s) =>
    [...s.heads, ...s.actions].flatMap((w) => {
      const part = s.parts.filter((p) => p.line <= w.line && w.line <= p.end).sort((a, b) => a.end - a.line - (b.end - b.line))[0] ?? s.parts[0];
      return part && reached.has(`${s.file}#${part.name}`) ? [] : [`${s.file}:${w.line} ${w.text}`];
    }),
  );
  expect(out).toEqual([]);
}, 30_000);
