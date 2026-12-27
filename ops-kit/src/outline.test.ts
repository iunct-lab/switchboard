// test-reads: ops-kit/src/fixtures/outline/
import { describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.ts";
import { renderOutline } from "./outline-render.ts";
import { missingEntries, OutlineCount, OutlineSkeleton, runOutline } from "./outline.ts";

const FIXTURES = join(import.meta.dir, "fixtures/outline");
const HEADINGS = ["1. 構成", "2. 受け取り場所ごとの数", "3. アウトプットの一覧", "4. 設定", "5. 生成の記録"];

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s) } };
}

describe("outline: the page", () => {
  test("render: a fixture from a repository with screens gives one page with the five chapters, the diagram, and the outputs, lines, and notices", () => {
    const dir = mkdtempSync(join(tmpdir(), "outline.render."));
    try {
      const out = join(dir, "overview.html");
      const cap = io();
      const code = runOutline(["render", "--skeleton", join(FIXTURES, "with-screen/skeleton.json"), "--counts", join(FIXTURES, "with-screen/counts"), "--out", out, "--at", "2026-02-02T00:00:00Z", "--sha", "abc1234"], cap.io);
      expect(code).toBe(0);
      const html = readFileSync(out, "utf8");
      for (const h of HEADINGS) expect(html).toContain(`<h2>${h}</h2>`);
      expect(html).not.toContain("二重");
      expect(html).not.toContain("考え方");
      expect(html).toContain("<svg viewBox=\"0 0 320 80\"");
      expect(html).toContain("sha abc1234");
      expect(html).toContain("<th>ランナー</th>");
      expect(html).toContain("<code>web/inbox.ts:21</code>");
      expect(html).toContain("保存しました");
      expect(html).not.toContain("出る条件: 常に");
      expect(cap.err).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("render: the command is reached through the kit's main, and --help prints its usage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "outline.main."));
    try {
      const out = join(dir, "page.html");
      expect(await main(["outline", "render", "--skeleton", join(FIXTURES, "cli-only/skeleton.json"), "--counts", join(FIXTURES, "cli-only/counts"), "--out", out])).toBe(0);
      expect(existsSync(out)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(await main(["outline", "--help"])).toBe(0);
  });

  test("other shape: a repository with no screen (a command line only) gives the same five chapters and says there is no diagram", () => {
    const dir = mkdtempSync(join(tmpdir(), "outline.shape."));
    try {
      const out = join(dir, "cli.html");
      const cap = io();
      const code = runOutline(["render", "--skeleton", join(FIXTURES, "cli-only/skeleton.json"), "--counts", join(FIXTURES, "cli-only/counts"), "--out", out, "--at", "2026-02-02T00:00:00Z"], cap.io);
      expect(code).toBe(0);
      const html = readFileSync(out, "utf8");
      for (const h of HEADINGS) expect(html).toContain(`<h2>${h}</h2>`);
      expect(html).toContain("構成図なし");
      expect(html).toContain("Totals table");
      expect(html).not.toContain("Web screens");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("escape: a value from the files is written as text, not as markup", () => {
    const dir = mkdtempSync(join(tmpdir(), "outline.escape."));
    try {
      const counts = join(dir, "counts");
      cpSync(join(FIXTURES, "cli-only/counts"), counts, { recursive: true });
      const path = join(counts, "cli.json");
      writeFileSync(path, readFileSync(path, "utf8").replace("The totals of the last period, as a table.", "<script>x</script>"));
      const out = join(dir, "page.html");
      expect(runOutline(["render", "--skeleton", join(FIXTURES, "cli-only/skeleton.json"), "--counts", counts, "--out", out], io().io)).toBe(0);
      const html = readFileSync(out, "utf8");
      expect(html).toContain("&lt;script&gt;x&lt;/script&gt;");
      expect(html).not.toContain("<script>x</script>");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("outline: parts shared by screens", () => {
  test("count: a part drawn on two screens is shown on both under its file and counted once; a part with only notices is shown and not counted", () => {
    const skeleton = OutlineSkeleton.parse({
      scopes: [
        { id: "a", title: "Screen A", kind: "screen", files: [], entries: [] },
        { id: "b", title: "Screen B", kind: "screen", files: [], entries: [] },
      ],
    });
    const card = { name: "Shared card", place: "画面", what: "w", where: "src/Card.tsx:10", part: "src/Card.tsx", partRole: "draws the card" };
    const bare = { name: "Hint の案内と警告", place: "画面", what: "w", part: "src/Hint.tsx", bare: true, notices: [{ title: "a hint", line: 3 }] };
    const count = (scope: string, outputs: unknown[]) => OutlineCount.parse({ scope, outputs, settings: [], actions: [], covered: [] });
    const page = renderOutline({ skeleton, counts: [count("a", [card, bare]), count("b", [card])], record: { at: "t", sha: "s" } });
    expect(page.match(/<b>Shared card<\/b>/g)).toHaveLength(2);
    expect(page).toContain("<h4><code>src/Card.tsx</code> — draws the card</h4>");
    expect(page).toContain(`<td>画面</td><td class="num">1</td><td>Shared card</td>`);
    expect(page).toContain("a hint");
  });
});

describe("outline: the coverage check", () => {
  test("missing: an entry left out of the counts fails with exit 1, writes no page, and names the entry on its own line", () => {
    const dir = mkdtempSync(join(tmpdir(), "outline.missing."));
    try {
      const counts = join(dir, "counts");
      cpSync(join(FIXTURES, "with-screen/counts"), counts, { recursive: true });
      const path = join(counts, "web.json");
      const web = JSON.parse(readFileSync(path, "utf8"));
      web.covered = web.covered.filter((c: string) => c !== "web:/settings");
      writeFileSync(path, JSON.stringify(web));
      const out = join(dir, "page.html");
      const cap = io();
      const code = runOutline(["render", "--skeleton", join(FIXTURES, "with-screen/skeleton.json"), "--counts", counts, "--out", out], cap.io);
      expect(code).toBe(1);
      expect(existsSync(out)).toBe(false);
      expect(cap.err).toContain("outline: missing web: screen-route /settings (web/settings.ts) is covered by no unit of its scope that has a result");
      expect(cap.err.filter((l) => l.startsWith("outline: missing"))).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("missing: a scope with no count file misses every entry of that scope", () => {
    const skeleton = OutlineSkeleton.parse(JSON.parse(readFileSync(join(FIXTURES, "with-screen/skeleton.json"), "utf8")));
    const missing = missingEntries(skeleton, []);
    expect(missing.map((m) => m.name)).toEqual(["/inbox", "/settings", "GET /api/items", "nightly.sh"]);
  });

  test("missing: an entry covered by a unit of its own scope is covered, one of another scope is not", () => {
    const skeleton = OutlineSkeleton.parse({ scopes: [{ id: "a", title: "A", kind: "outside", files: [], entries: [{ kind: "script", name: "go", where: "x" }] }] });
    const elsewhere = OutlineCount.parse({ scope: "b", covered: ["b:go"] });
    expect(missingEntries(skeleton, [elsewhere]).map((m) => m.name)).toEqual(["go"]);
    expect(missingEntries(skeleton, [OutlineCount.parse({ scope: "a", covered: ["a:go"] })])).toEqual([]);
    // A name of scope a written into scope b's count does not cover it.
    expect(missingEntries(skeleton, [OutlineCount.parse({ scope: "b", covered: ["a:go"] })]).map((m) => m.name)).toEqual(["go"]);
  });

  test("other shape: the check holds for a repository with no screen too", () => {
    const skeleton = OutlineSkeleton.parse(JSON.parse(readFileSync(join(FIXTURES, "cli-only/skeleton.json"), "utf8")));
    const counts = [OutlineCount.parse(JSON.parse(readFileSync(join(FIXTURES, "cli-only/counts/cli.json"), "utf8")))];
    expect(missingEntries(skeleton, counts)).toEqual([]);
    expect(missingEntries(skeleton, [{ ...counts[0]!, covered: [] }]).map((m) => m.name)).toEqual(["report", "export"]);
  });
});

describe("outline: the makers and the settings of each output", () => {
  test("links: each output's card shows 作る者 (the Japanese names of the makers) and 関わる設定 (the setting names, なし when none); an output with no answer says 確かめられなかった", () => {
    const skeleton = OutlineSkeleton.parse({ scopes: [{ id: "a", title: "A", kind: "screen", files: [], entries: [] }] });
    const linked = { name: "受信箱", place: "画面", what: "w", links: { makers: ["person", "timer"], settings: ["上限", "保存先"] } };
    const none = { name: "報告", place: "マシンのファイル", what: "w", links: { makers: ["llm"], settings: [] } };
    const unknown = { name: "空の出力", place: "画面", what: "w" };
    const count = OutlineCount.parse({ scope: "a", outputs: [linked, none, unknown], settings: [], actions: [], covered: [] });
    const page = renderOutline({ skeleton, counts: [count], record: { at: "t", sha: "s" } });
    expect(page).toContain("作る者: 人の操作、定期");
    expect(page).toContain("関わる設定: 上限、保存先");
    expect(page).toContain("作る者: 補助の LLM");
    expect(page).toContain("関わる設定: なし");
    expect(page.match(/確かめられなかった/g)).toHaveLength(2);
  });
});
