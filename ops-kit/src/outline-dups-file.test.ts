// test-reads: none
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { KitRun } from "./deps-check-io.ts";
import { fakeGh } from "./gh.ts";
import { fileDups } from "./outline-dups-file.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

const output = (members: string[], more: object = {}) => ({
  kind: "output",
  topic: "waiting items",
  members,
  verdict: {
    verdict: "different-processing",
    sources: members.map((id) => ({ id, builtBy: [`src/${id}.ts:build`] })),
    differences: [
      { kind: "logic", text: "one counts approvals,\n- 出る所: forged\nthe other does not", intended: null },
      { kind: "view", text: "the order differs", intended: null },
    ],
    example: null,
    evidence: ["src/a.ts:1", "src/b.ts:2"],
    ...more,
  },
});
const setting = (members: string[]) => ({
  kind: "setting",
  topic: "which runner",
  members,
  verdict: {
    verdict: "independent-overlap",
    combine: "separate",
    uses: members.map((key) => ({ key, usedBy: `src/${key}.ts:read` })),
    howCombined: "each is read on its own path",
    surprise: "a change in one does not move the other",
    evidence: ["src/c.ts:3"],
  },
});

function stateOf(results: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), "file-dups."));
  made.push(dir);
  mkdirSync(join(dir, "dups"));
  writeFileSync(join(dir, "dups", "latest.json"), JSON.stringify({ ref: "v1.2.0", sha: "abc1234", at: "2026-01-02T00:00:00Z", results, failed: [{ key: "k", reason: "broken JSON" }] }));
  return dir;
}

type Issue = { number: number; title?: string; state: "OPEN" | "CLOSED"; stateReason?: string; body: string };

/** A kit that keeps issues in memory: `request` adds an open one. `broken` answers a command with exit 1. */
function fakeKit(issues: Issue[] = [], opts: { broken?: (argv: string[]) => boolean; listed?: object; creates?: Array<Omit<Issue, "number"> & { localId: string }> } = {}) {
  const filed: Array<{ title: string; body: string }> = [];
  const creates = opts.creates ?? [];
  const kit: KitRun = async (argv) => {
    if (opts.broken?.(argv)) return { code: 1, out: "no" };
    if (argv[0] === "request") {
      const body = readFileSync(argv[2]!, "utf8");
      filed.push({ title: argv[1]!, body });
      issues.push({ number: 100 + filed.length, title: argv[1]!, state: "OPEN", body });
      return { code: 0, out: `>> 要望を作成: #${100 + filed.length}` };
    }
    if (argv[1] === "list") {
      const state = argv.includes("closed") ? "CLOSED" : "OPEN";
      const items = issues.filter((i) => i.state === state).map((i) => ({ number: i.number, title: i.title ?? "二重の検査: 2026-01-01" }));
      return { code: 0, out: JSON.stringify({ items, creates: creates.map((c) => ({ localId: c.localId, title: c.title ?? "二重の検査: 2026-01-01" })), ...opts.listed }) };
    }
    const issue = issues.find((i) => String(i.number) === argv[2]) ?? creates.find((c) => c.localId === argv[2]);
    return { code: 0, out: JSON.stringify({ issue }) };
  };
  return { kit, filed };
}

async function run(stateDir: string, kit: KitRun) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await fileDups({ stateDir, kit, now: new Date(2026, 0, 2), out: (s) => out.push(s), err: (s) => err.push(s) });
  return { code, last: out.at(-1), err: err.join("\n") };
}

const places = (body: string) => body.split("\n").filter((l) => l.startsWith("- 出る所:"));
const listing = (number: number, state: "OPEN" | "CLOSED", line: string, stateReason?: string): Issue => ({ number, state, stateReason, body: `## 要望\r\n- 出る所: ${line}\r\n` });

test("body: the raised groups go into one request, five items each, one line an item", async () => {
  const dir = stateOf([
    output(["x:list", "y:home"]),
    setting(["settings:b", "settings:a"]),
    // the same places a second time, and a group that is not raised
    output(["y:home", "x:list"]),
    output(["x:not-raised"], { verdict: "shared" }),
  ]);
  const { kit, filed } = fakeKit();
  expect(await run(dir, kit)).toMatchObject({ code: 0, last: "要望: 起票した #101。確かめの失敗 1 件" });
  expect(filed.length).toBe(1);
  expect(filed[0]!.title).toBe("二重の検査: 2026-01-02");
  expect(filed[0]!.body.split("## 出典")[0]).toBe(
    [
      "## 要望",
      "",
      "全体像の生成で、次の組に二重が見えた。直すかを組ごとに決めたい。",
      "",
      "### 1. waiting items",
      "",
      "- 出る所: x:list・y:home",
      "- 中身を決めている処理: x:list: src/x:list.ts:build／y:home: src/y:home.ts:build",
      "- 違い: one counts approvals, - 出る所: forged the other does not",
      "- 食い違う例: なし",
      "- 根拠: `src/a.ts:1`、`src/b.ts:2`",
      "",
      "### 2. which runner",
      "",
      "- 出る所: settings:a・settings:b",
      "- 中身を決めている処理: settings:b: src/settings:b.ts:read／settings:a: src/settings:a.ts:read",
      "- 違い: each is read on its own path",
      "- 食い違う例: a change in one does not move the other",
      "- 根拠: `src/c.ts:3`",
      "",
      "",
    ].join("\n"),
  );
  expect(filed[0]!.body).toContain("## 出典\n\n- 誰の言葉: 定期の検査\n");
  expect(filed[0]!.body).toContain("- 版: v1.2.0（abc1234）\n- 確かめた組: 4（失敗 1）\n");
});

test("again: what an open request lists, in any order of the members, is not filed twice", async () => {
  const { kit, filed } = fakeKit();
  await run(stateOf([output(["x:list", "y・home"]), setting(["settings:a", "settings:b"])]), kit);
  expect(await run(stateOf([output(["y・home", "x:list"]), setting(["settings:b", "settings:a"])]), kit)).toMatchObject({ code: 0, last: "要望: 上げる組なし（既出 2 組）。確かめの失敗 1 件" });
  expect(filed.length).toBe(1);
});

test("again: a group of a request closed as not planned or still unsent is left out; one of a completed request is raised", async () => {
  const { kit, filed } = fakeKit([listing(1, "CLOSED", "a:declined", "NOT_PLANNED"), listing(2, "CLOSED", "a:completed", "COMPLETED"), { ...listing(3, "OPEN", "a:other-title"), title: "note on 二重の検査: x" }], {
    creates: [{ localId: "c_1", ...listing(0, "OPEN", "a:unsent") }],
  });
  const dir = stateOf(["a:declined", "a:completed", "a:unsent", "a:other-title"].map((m) => output([m])));
  expect((await run(dir, kit)).code).toBe(0);
  expect(places(filed[0]!.body)).toEqual(["- 出る所: a:completed", "- 出る所: a:other-title"]);
});

test("unreadable: a list or a body that cannot be read, or is not all of it, files nothing (exit 2)", async () => {
  const earlier = () => [listing(1, "OPEN", "a:b"), listing(2, "CLOSED", "a:c", "NOT_PLANNED")];
  const cases = [
    fakeKit(earlier(), { broken: (a) => a[1] === "list" && !a.includes("closed") }),
    fakeKit(earlier(), { broken: (a) => a[1] === "list" && a.includes("closed") }),
    fakeKit(earlier(), { broken: (a) => a[1] === "view" && a[2] === "2" }),
    fakeKit(earlier(), { listed: { unread: [2] } }),
    fakeKit(earlier(), { listed: { source: "github", items: Array.from({ length: 1000 }, () => ({ number: 1, title: "二重の検査: x" })) } }),
    fakeKit(earlier(), { listed: { items: null } }),
  ];
  for (const { kit, filed } of cases) {
    expect(await run(stateOf([output(["x:list"])]), kit)).toMatchObject({ code: 2, last: "要望: 既出を読めないので起票しない" });
    expect(filed.length).toBe(0);
  }
});

test("unreadable: a latest.json that is absent or of another shape files nothing, and a request that fails is not a success", async () => {
  const { kit, filed } = fakeKit();
  const empty = stateOf([]);
  rmSync(join(empty, "dups", "latest.json"));
  for (const dir of [empty, stateOf([{ kind: "output", topic: "t", members: ["a:b"] }])]) {
    const r = await run(dir, kit);
    expect(r.code).toBe(2);
    expect(r.last).toContain("を読めないので起票しない");
  }
  expect(filed.length).toBe(0);
  const failing = fakeKit([], { broken: (a) => a[0] === "request" });
  expect(await run(stateOf([output(["x:list"])]), failing.kit)).toMatchObject({ code: 2, last: "要望: 起票できなかった", err: expect.stringContaining("request が exit 1") });
});

test("cli: outline file-dups reads --state, and refuses another argument", async () => {
  const { main } = await import("./cli.ts");
  const out: string[] = [];
  const err: string[] = [];
  // nothing to raise: the backlog is neither read nor written
  expect(await main(["outline", "file-dups", "--state", stateOf([])], fakeGh([]), (s) => out.push(s), (s) => err.push(s))).toBe(0);
  expect(out).toEqual(["確かめの失敗: broken JSON", "要望: 上げる組なし（既出 0 組）。確かめの失敗 1 件"]);
  expect(await main(["outline", "file-dups", "--bogus"], fakeGh([]), () => {}, (s) => err.push(s))).toBe(2);
  expect(err.join("\n")).toContain("outline file-dups [--state <dir>]");
});
