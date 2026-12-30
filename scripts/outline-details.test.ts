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
});
