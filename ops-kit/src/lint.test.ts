// test-reads: ops-kit/fixtures/
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "./cli.ts";
import { loadConfig } from "./config.ts";
import { fakeGh, GhError, type FakeCall } from "./gh.ts";
import { askProceed, bodyLoss, formatLint, lint, LintFetchError, LintScopeError, postMergeProblems, releasePrereqs, speakerOf } from "./lint.ts";
import type { StoredRecords } from "./backlog-client.ts";

const fixtures = join(import.meta.dir, "../fixtures");
const configPath = join(fixtures, "config-with-phase.json");
const cfg = loadConfig(configPath);
const page = (name: string) => () => JSON.parse(readFileSync(join(fixtures, "lint", `${name}.json`), "utf8"));
const noSleep = async () => undefined;

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.GH_REPO;
  process.env.GH_REPO = "example/repo";
});
afterEach(() => {
  if (saved === undefined) delete process.env.GH_REPO;
  else process.env.GH_REPO = saved;
});

async function lines(name: string) {
  const { violations, warnings } = await lint(fakeGh([page(name)]), cfg, { sleep: noSleep });
  return formatLint(violations, warnings);
}

describe("lint", () => {
  test("lint: ok — no violations, and one query reads the repository and the Project", async () => {
    const gh = fakeGh([page("ok")]);
    const r = await lint(gh, cfg, { sleep: noSleep });
    expect(r).toEqual({ violations: [], warnings: [], fetched: 3 });
    expect(gh.calls).toHaveLength(1);
    const call = gh.calls[0] as Extract<FakeCall, { kind: "graphql" }>;
    expect(call.vars).toEqual({ ro: "example", rn: "repo", after: null, o: "example", p: 1 });
    expect(call.query).toContain('labels:["type:pbi","type:task","type:request"], first:100');
    expect(call.query).toContain("repositoryOwner(login:$o){ ... on ProjectV2Owner{ projectV2(number:$p)");
    expect(formatLint(r.violations)).toEqual(["violations: 0  warnings: 0  (api errors: 0)"]);
  });

  test("lint: missing-section — each required section from the config, and the checkbox line", async () => {
    expect(await lines("missing-section")).toEqual([
      "warning: #10: PBI に「## スコープ外」が無い",
      "warning: #10: PBI の受け入れ条件にチェックボックス行が無い",
      "warning: #11: Task に「## 検証」が無い",
      "violations: 0  warnings: 3  (api errors: 0)",
    ]);
  });

  test("lint: origin-format — `なし` without a reason, a missing section (with its hint), a blank line before the value", async () => {
    expect(await lines("origin-format")).toEqual([
      // the form is read by core (a violation); the missing section is a warning
      "#10: PBI の「## 元要望」は `#N（要望のどの部分か）` か `なし（理由）`（今: なし）",
      "warning: #12: PBI に「## 元要望」が無い（要望 Issue の番号。無ければ「なし（理由）」）",
      "violations: 1  warnings: 1  (api errors: 0)",
    ]);
  });

  test("lint: sp-mismatch — body vs Project, unset, outside the set; a `### Story Points` heading counts", async () => {
    expect(await lines("sp-mismatch")).toEqual([
      "#10: Story Points が本文（3）と Project（5）で違う",
      '#12: Project の Story Points が未設定（set 12 "Story Points" 3）',
      "#13: Project の Story Points が 1 / 2 / 3 / 5 / 8 / 13 以外（4）",
      "violations: 3  warnings: 0  (api errors: 0)",
    ]);
  });

  test("lint: story points up to 13 — 13 passes in the body and the Project even under a config that still lists 1 to 8, 21 is only 'not one of the set'", async () => {
    const run = async (body: number, project: number) => {
      const raw = JSON.parse(readFileSync(join(fixtures, "lint", "sp-13.json"), "utf8"));
      const [a] = raw.repository.issues.nodes;
      a.body = a.body.replace("**Story Points**: 13", `**Story Points**: ${body}`);
      a.projectItems.nodes[0].fieldValues.nodes.find((f: { field: { name: string } }) => f.field.name === "Story Points").number = project;
      raw.repository.issues.nodes = [a];
      const { violations } = await lint(fakeGh([() => raw]), cfg, { sleep: noSleep });
      return formatLint(violations);
    };
    expect(await run(13, 13)).toEqual(["violations: 0  warnings: 0  (api errors: 0)"]);
    expect(await run(21, 21)).toEqual([
      "#10: Story Points は 1 / 2 / 3 / 5 / 8 / 13 のどれか（本文: 21）",
      "#10: Project の Story Points が 1 / 2 / 3 / 5 / 8 / 13 以外（21）",
      "violations: 2  warnings: 0  (api errors: 0)",
    ]);
  });

  test("lint: priority — a PBI without a Priority, or with one outside the config, is a violation with how to set it; a request or a Task without one is not", async () => {
    expect(await lines("priority")).toEqual([
      "#10: Project の Priority が未設定（backlog set 10 Priority <P0 / P1 / P2 / P3>）",
      "#12: Project の Priority が P0 / P1 / P2 / P3 以外（P9）",
      "violations: 2  warnings: 0  (api errors: 0)",
    ]);
  });

  test("lint: kernel marks — a value outside the config's choices on a PBI is a warning; one not set, or one of the choices (including 不明), is not", async () => {
    const withKernel = { ...cfg, fields: { ...cfg.fields, kernel: { Problem: ["明確", "曖昧", "不明"], Scale: ["小", "大", "不明"] } } };
    const run = async (marks: Array<[string, string]>, config: typeof cfg = withKernel) => {
      const json = JSON.parse(readFileSync(join(fixtures, "lint", "ok.json"), "utf8"));
      const pbi = json.repository.issues.nodes.find((n: { number: number }) => n.number === 10);
      pbi.projectItems.nodes[0].fieldValues.nodes.push(...marks.map(([field, name]) => ({ name, field: { name: field } })));
      const r = await lint(fakeGh([() => json]), config, { sleep: noSleep });
      return formatLint(r.violations, r.warnings);
    };
    expect(await run([])).toEqual(["violations: 0  warnings: 0  (api errors: 0)"]);
    expect(await run([["Problem", "曖昧"], ["Scale", "不明"]])).toEqual(["violations: 0  warnings: 0  (api errors: 0)"]);
    expect(await run([["Problem", "x"], ["Scale", "中"]])).toEqual([
      "warning: #10: Project の Problem が 明確 / 曖昧 / 不明 以外（x）",
      "warning: #10: Project の Scale が 小 / 大 / 不明 以外（中）",
      "violations: 0  warnings: 2  (api errors: 0)",
    ]);
    // a config without fields.kernel reads no mark
    expect(await run([["Problem", "x"]], cfg)).toEqual(["violations: 0  warnings: 0  (api errors: 0)"]);
  });

  test("lint: kernel marks on a request — a value outside the config's choices is a warning; a request not in the Project is not", async () => {
    const withKernel = { ...cfg, fields: { ...cfg.fields, kernel: { Problem: ["明確", "曖昧", "不明"] } } };
    const run = async (item: unknown) => {
      const json = JSON.parse(readFileSync(join(fixtures, "lint", "ok.json"), "utf8"));
      const request = json.repository.issues.nodes.find((n: { labels: { nodes: Array<{ name: string }> } }) => n.labels.nodes.some((l) => l.name === "type:request"));
      request.projectItems = { nodes: item ? [item] : [] };
      return { number: request.number as number, lines: await (async () => { const r = await lint(fakeGh([() => json]), withKernel, { sleep: noSleep }); return formatLint(r.violations, r.warnings); })() };
    };
    const bad = await run({ project: { number: 1 }, fieldValues: { nodes: [{ name: "x", field: { name: "Problem" } }] } });
    expect(bad.lines).toEqual([`warning: #${bad.number}: Project の Problem が 明確 / 曖昧 / 不明 以外（x）`, "violations: 0  warnings: 1  (api errors: 0)"]);
    expect((await run({ project: { number: 1 }, fieldValues: { nodes: [{ name: "曖昧", field: { name: "Problem" } }] } })).lines).toEqual(["violations: 0  warnings: 0  (api errors: 0)"]);
    expect((await run(null)).lines).toEqual(["violations: 0  warnings: 0  (api errors: 0)"]);
  });

  test("lint: sp-13 — a body / Project mismatch, not in the set, missing in the body", async () => {
    expect(await lines("sp-13")).toEqual([
      "#10: Story Points が本文（13）と Project（8）で違う",
      "#12: Story Points は 1 / 2 / 3 / 5 / 8 / 13 のどれか（本文: 4）",
      "#12: Project の Story Points が 1 / 2 / 3 / 5 / 8 / 13 以外（4）",
      "#13: PBI 本文に `**Story Points**: N` が無い",
      "violations: 4  warnings: 0  (api errors: 0)",
    ]);
  });

  test("lint: no-parent — a Task without a parent or with a non-PBI parent; a PBI with a parent", async () => {
    expect(await lines("no-parent")).toEqual([
      "#10: PBI に親 Issue（#2）が付いている。PBI は親なし（Backlog ビューに出すため）",
      "#11: Task に親 PBI（sub-issue の親）が付いていない",
      "#12: Task の親 #1 が type:pbi ではない",
      "violations: 3  warnings: 0  (api errors: 0)",
    ]);
  });

  test("lint: ready-without-tasks — Ready / In progress need a Task; a PBI outside the Project", async () => {
    expect(await lines("ready-without-tasks")).toEqual([
      "#10: Status=Ready なのに Task（sub-issue）が無い",
      "#12: Status=In progress なのに Task（sub-issue）が無い",
      "#14: Project に入っていない（triage で追加する）",
      "violations: 3  warnings: 0  (api errors: 0)",
    ]);
  });

  test("lint: request-missing-source — the request's sections, with their hints", async () => {
    expect(await lines("request-missing-source")).toEqual([
      "warning: #1: 要望に「## 出典」が無い（誰の言葉 / いつ / 経路）",
      "warning: #2: 要望に「## 要望」が無い（意図を変えずに整えた文を入れる）",
      "warning: #2: 要望に「## 出典」が無い（誰の言葉 / いつ / 経路）",
      "violations: 0  warnings: 3  (api errors: 0)",
    ]);
  });

  test("requests: a 出典 without 誰の言葉, or with another value, is a violation (誰の言葉)", async () => {
    const line = "要望の「## 出典」に「- 誰の言葉: 利用者 / エージェント / 定期の検査」の行が無い";
    // `#3` the old 誰から, `#4` values other than the three, `#5` the line outside 出典; `#6` passes (a note may follow the value)
    expect(await lines("request-speaker")).toEqual([`#3: ${line}`, `#4: ${line}`, `#5: ${line}`, "violations: 3  warnings: 0  (api errors: 0)"]);
    expect(speakerOf("## 出典\n- 誰の言葉: エージェント\n")).toBe("エージェント");
    expect(speakerOf("## 要望\nx\n")).toBeNull();
    // the Issue form writes ### headings: 出典 ends at the next heading of its level, not at the next ##
    expect(speakerOf("### 出典\n\n- いつ: y\n\n### 解釈メモ\n\n- 誰の言葉: 利用者\n")).toBeNull();
    expect(speakerOf("### 出典\n\n- 誰の言葉: 利用者\n\n### 添付\n")).toBe("利用者");
  });

  test("lint: bad-shape — no nodes, or no fieldValues, is a fetch error (exit 2), never a pass", async () => {
    await expect(lint(fakeGh([page("bad-shape")]), cfg, { sleep: noSleep })).rejects.toBeInstanceOf(LintFetchError);
    await expect(lint(fakeGh([page("bad-shape-field-values")]), cfg, { sleep: noSleep })).rejects.toThrow(/Project のフィールドが無い/);
    await expect(lint(fakeGh([() => ({ repositoryOwner: { projectV2: null }, repository: {} })]), cfg, { sleep: noSleep })).rejects.toThrow(/Project example\/1 が見つかりません/);
  });

  test("lint: pages — the second page is read with the cursor, and every Issue is checked", async () => {
    const gh = fakeGh([page("page-1"), page("page-2")]);
    const r = await lint(gh, cfg, { sleep: noSleep });
    expect(r.fetched).toBe(4);
    expect((gh.calls[1] as Extract<FakeCall, { kind: "graphql" }>).vars.after).toBe("CURSOR1");
    expect(formatLint(r.violations)).toEqual(["#20: Story Points が本文（3）と Project（5）で違う", "violations: 1  warnings: 0  (api errors: 0)"]);
  });

  test("lint: retries — a failing query is tried 3 times, then it is a fetch error", async () => {
    const waits: number[] = [];
    const fail = () => {
      throw new Error("secondary rate limit");
    };
    const ok = await lint(fakeGh([fail, page("ok")]), cfg, { sleep: async (ms) => void waits.push(ms) });
    expect(ok.violations).toEqual([]);
    await expect(lint(fakeGh([fail, fail, fail]), cfg, { sleep: async (ms) => void waits.push(ms) })).rejects.toThrow(/open の Issue の取得に失敗: secondary rate limit/);
    expect(waits).toEqual([2000, 2000, 4000]);
    // a limit or an auth failure the client classified is not asked again
    for (const kind of ["secondary", "auth"] as const) {
      const gh = fakeGh([() => { throw new GhError(kind, kind); }]);
      await expect(lint(gh, cfg, { sleep: async (ms) => void waits.push(ms) })).rejects.toThrow(LintFetchError);
      expect(gh.calls).toHaveLength(1);
    }
    expect(waits).toEqual([2000, 2000, 4000]);
  });

  test("lint: --no-project — no Project in the query, no Project checks", async () => {
    const gh = fakeGh([page("sp-mismatch")]);
    const r = await lint(gh, cfg, { withProject: false, sleep: noSleep });
    expect(r.violations).toEqual([]);
    const call = gh.calls[0] as Extract<FakeCall, { kind: "graphql" }>;
    expect(call.query).not.toContain("projectItems");
    expect(call.vars).toEqual({ ro: "example", rn: "repo", after: null });
  });

  test("lint: CRLF bodies read like LF ones", async () => {
    const crlf = () => {
      const d = page("ok")();
      for (const n of d.repository.issues.nodes) n.body = n.body.replace(/\n/g, "\r\n");
      return d;
    };
    expect((await lint(fakeGh([crlf]), cfg, { sleep: noSleep })).violations).toEqual([]);
  });

  test("lint: a missing origin section comes after the checkbox line, and is required even when sections.pbi does not list it", async () => {
    const body = "## ユーザーストーリー\nx\n\n## 到達点 / 受け入れ条件\n条件\n\n## スコープ外\n- なし\n\n**Story Points**: 3\n";
    const one = () => ({ ...page("ok")(), repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [{ ...page("ok")().repository.issues.nodes[0], body }] } } });
    const first = await lint(fakeGh([one]), cfg, { sleep: noSleep });
    expect(formatLint(first.violations, first.warnings)).toEqual([
      "warning: #10: PBI の受け入れ条件にチェックボックス行が無い",
      "warning: #10: PBI に「## 元要望」が無い（要望 Issue の番号。無ければ「なし（理由）」）",
      "violations: 0  warnings: 2  (api errors: 0)",
    ]);
    const unlisted = { ...cfg, sections: { ...cfg.sections, pbi: cfg.sections.pbi.filter((s) => typeof s === "string") } };
    const second = await lint(fakeGh([one]), unlisted, { sleep: noSleep });
    expect(formatLint(second.violations, second.warnings)).toContain("warning: #10: PBI に「## 元要望」が無い");
  });

  test("lint: the origin format comes from the config", async () => {
    const other = { ...cfg, sections: { ...cfg.sections, origin: { name: "元要望", pattern: "^Request #[0-9]+$", hint: "`Request #N`" } } };
    const r = await lint(fakeGh([page("ok")]), other, { sleep: noSleep });
    expect(formatLint(r.violations, r.warnings)).toEqual([
      "#10: PBI の「## 元要望」は `Request #N`（今: #1（要望の一文））",
      "violations: 1  warnings: 0  (api errors: 0)",
    ]);
  });

  test("lint: the @me owner reads the viewer's Project; a config without an origin section does not check one", async () => {
    const gh = fakeGh([() => ({ ...page("ok")(), repositoryOwner: undefined, viewer: { projectV2: { id: "P1" } } })]);
    expect((await lint(gh, { ...cfg, owner: "@me" }, { sleep: noSleep })).violations).toEqual([]);
    const call = gh.calls[0] as Extract<FakeCall, { kind: "graphql" }>;
    expect(call.query).toContain("viewer{ projectV2(number:$p)");
    expect(call.query).not.toContain("$o:");
    expect(call.vars).toEqual({ ro: "example", rn: "repo", after: null, p: 1 });
    const noPhase = loadConfig(join(fixtures, "config-no-phase.json"));
    const r = await lint(fakeGh([page("origin-format")]), noPhase, { withProject: false, sleep: noSleep });
    expect([...r.violations, ...r.warnings].some((v) => v.message.includes("元要望"))).toBe(false);
  });

  /** One page of open Issues: the ok page's PBI and Task bodies under other numbers and parents. */
  const pageOf = (nodes: unknown[]) => () => ({ ...page("ok")(), repository: { issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } });
  const [okPbi, okTask] = page("ok")().repository.issues.nodes;
  const pbiNode = (number: number, body = okPbi.body) => ({ ...okPbi, number, body });
  const taskNode = (number: number, parent: number, body = okTask.body) => ({ ...okTask, number, body, parent: { number: parent, labels: { nodes: [{ name: "type:pbi" }] } } });

  test("lint: free-text prerequisite warns — 前提: #n only in free text; not with a **前提**: line or only in a fence; a Task too", async () => {
    const log = (line: string) => `${okPbi.body}\n## 決定ログ\n\n- 2026-10-19: ${line}\n`;
    const free = pageOf([
      pbiNode(888),
      pbiNode(891),
      pbiNode(20, log("前提: #891 が Done")),
      pbiNode(21, log("前提： #888 → #891 に変更")),
      pbiNode(22, `${log("前提: #891 が Done")}\n**前提**: #891\n`),
      pbiNode(23, `${okPbi.body}\n\`\`\`\n前提: #891\n**前提**: #1\n\`\`\`\n`),
      taskNode(24, 10, `${okTask.body}\n前提: #891 が Done\n`),
    ]);
    const r = await lint(fakeGh([free]), cfg, { sleep: noSleep });
    expect(r.violations).toEqual([]);
    const warn = (n: number, named: string) => `warning: #${n}: 本文の自由文に先行（${named}）があるが **前提**: 行に無い。定期実行と並列ガードは **前提**: 行だけを読む`;
    expect(formatLint(r.violations, r.warnings)).toEqual([warn(20, "#891"), warn(21, "#888"), warn(24, "#891"), "violations: 0  warnings: 3  (api errors: 0)"]);
    const out: string[] = [];
    const code = await main(["lint", "--config", configPath], fakeGh([free]), (s) => out.push(s), () => undefined, noSleep, { ...process.env, BACKLOG_URL: undefined });
    expect({ code, last: out.at(-1) }).toEqual({ code: 0, last: "violations: 0  warnings: 3  (api errors: 0)" });
  });

  test("lint: free-text prerequisite phrasings and tasks warn", async () => {
    const step = (line: string) => `${okTask.body}\n## 手順\n1. ${line}\n`;
    // `#10` with Tasks `#11`-`#18`; `#30`, another PBI, with the open Tasks `#1413` and `#2096`
    const free = pageOf([
      pbiNode(10),
      taskNode(11, 10),
      pbiNode(30),
      taskNode(1413, 30),
      taskNode(2096, 30),
      taskNode(12, 10, step("#1413 の後に足す")), // (a) another PBI's open Task
      taskNode(13, 10, step("#11 の後に足す")), // (b) a sibling: the stack's order
      taskNode(14, 10, `${step("#1413 の後に足す")}\n**前提**: #1413\n`), // (c) on the line
      taskNode(15, 10, step("#999 の後に足す")), // (d) not open
      taskNode(16, 10, `${step("`#1413 の後` と ``#1413 の後`` と ``a`#1413 の後`b`` と ``a` #1413 の後 `b と書く")}\n\`\`\`\n#1413 の後\n\`\`\`\n`), // (e) inline code, fence
      pbiNode(17, `${okPbi.body}\n## Tasks\n順番: #2096 のマージ後\n`), // (f) a PBI's Tasks line
      taskNode(18, 10, step("#1413 の完了後、#30 を待つ。#2096 が先")),
      pbiNode(19, `${okPbi.body}\n## Tasks\n#31 の後に #10 の後、#17 を待つ\n`), // `#31` is its own Task; `#10` / `#17` are other PBIs
      taskNode(31, 19, step("#19 の後、#32 が先")), // its parent, and a sibling
      taskNode(32, 19),
    ]);
    const r = await lint(fakeGh([free]), cfg, { sleep: noSleep });
    expect(r.violations).toEqual([]);
    const warn = (n: number, named: string) => `warning: #${n}: 本文の自由文に先行（${named}）があるが **前提**: 行に無い。定期実行と並列ガードは **前提**: 行だけを読む`;
    expect(formatLint(r.violations, r.warnings)).toEqual([
      warn(17, "#2096"),
      warn(19, "#10, #17"),
      warn(12, "#1413"),
      warn(18, "#1413, #30, #2096"),
      "violations: 0  warnings: 4  (api errors: 0)",
    ]);
    const out: string[] = [];
    const code = await main(["lint", "--config", configPath], fakeGh([free]), (s) => out.push(s), () => undefined, noSleep, { ...process.env, BACKLOG_URL: undefined });
    expect({ code, last: out.at(-1) }).toEqual({ code: 0, last: "violations: 0  warnings: 4  (api errors: 0)" });
  });

  test("lint: the CLI prints the lines and exits 0 / 1 / 2", async () => {
    const run = async (responses: Parameters<typeof fakeGh>[0], extra: string[] = []) => {
      const out: string[] = [];
      const err: string[] = [];
      const code = await main(["lint", "--config", configPath, ...extra], fakeGh(responses), (s) => out.push(s), (s) => err.push(s), noSleep, { ...process.env, BACKLOG_URL: undefined });
      return { code, out, err };
    };
    expect(await run([page("ok")])).toEqual({ code: 0, out: ["violations: 0  warnings: 0  (api errors: 0)"], err: [] });
    expect((await run([page("no-parent")])).code).toBe(1);
    expect((await run([page("bad-shape")])).code).toBe(2);
    expect((await run([], ["--bogus"])).code).toBe(2);
    const missing = await main(["lint", "--config", "/nonexistent/ops.config.json"], fakeGh([]), () => undefined, () => undefined, noSleep, { ...process.env, BACKLOG_URL: undefined });
    expect(missing).toBe(2);
  });

  /** The page GitHub answered, as the app would have stored it: parents not in the page are stored with their labels. */
  const recordsOf = (name: string): StoredRecords => {
    const nodes = page(name)().repository.issues.nodes as any[];
    const issue = (n: number, labels: string[], over: Partial<StoredRecords["issues"][number]> = {}): StoredRecords["issues"][number] => ({ number: n, title: "", url: "", state: "OPEN", stateReason: null, body: "", labels, parent: null, subIssues: [], createdAt: "", updatedAt: "", closedAt: null, fields: null, ...over });
    const issues = nodes.map((r) => {
      const item = r.projectItems.nodes.find((i: any) => i.project.number === 1);
      const fields = item ? Object.fromEntries(item.fieldValues.nodes.filter((v: any) => v.field).map((v: any) => [v.field.name, v.number ?? v.name])) : null;
      return issue(r.number, r.labels.nodes.map((l: any) => l.name), { body: r.body, parent: r.parent?.number ?? null, subIssues: Array.from({ length: r.subIssues.totalCount }, (_, k) => 1000 + k), fields });
    });
    const parents = nodes.flatMap((r) => (r.parent && !nodes.some((o) => o.number === r.parent.number) ? [issue(r.parent.number, r.parent.labels.nodes.map((l: any) => l.name), { state: "CLOSED" })] : []));
    return { workspaceId: "w", service: "github", repository: "example/repo", project: { owner: "example", number: 1 }, fetchedAt: 1, top: [], issues: [...issues, ...parents, issue(99, ["type:pbi"], { state: "CLOSED" })], unread: [], pulls: [], comments: [] };
  };

  test("lint from the app's stored records: the same violations as GitHub's answer, without asking GitHub", async () => {
    for (const name of ["ok", "no-parent", "sp-mismatch", "sp-13", "ready-without-tasks", "request-missing-source", "request-speaker", "missing-section", "priority"]) {
      const gh = fakeGh([]);
      const stored = await lint(gh, cfg, { records: recordsOf(name), sleep: noSleep });
      expect(stored, name).toEqual(await lint(fakeGh([page(name)]), cfg, { sleep: noSleep }));
      expect(gh.calls, name).toHaveLength(0);
    }
    expect((await lint(fakeGh([]), cfg, { records: recordsOf("ready-without-tasks"), withProject: false })).violations).toEqual((await lint(fakeGh([page("ready-without-tasks")]), cfg, { withProject: false, sleep: noSleep })).violations);
  });

  test("lint from stored records: a child kept in the app and not sent yet counts as the PBI's Task", async () => {
    const r = recordsOf("ready-without-tasks");
    const before = (await lint(fakeGh([]), cfg, { records: r })).violations.filter((v) => v.message.includes("Task（sub-issue）が無い")).map((v) => v.issue);
    expect(before).toContain(10);
    const waiting = { ...r, issues: r.issues.map((i) => (i.number === 10 ? { ...i, waitingSubIssues: [{ localId: "L9", number: 0, title: "子", state: "OPEN" }] } : i)) };
    const after = (await lint(fakeGh([]), cfg, { records: waiting })).violations.filter((v) => v.message.includes("Task（sub-issue）が無い")).map((v) => v.issue);
    expect(after).toEqual(before.filter((n) => n !== 10));
  });

  test("lint from stored records: an open Issue the last import did not read is a fetch error (exit 2), never a pass", async () => {
    const r = recordsOf("ok");
    await expect(lint(fakeGh([]), cfg, { records: { ...r, unread: [r.issues[0]!.number] } })).rejects.toThrow(LintFetchError);
    // a closed one is not checked, so it does not stop the check
    expect((await lint(fakeGh([]), cfg, { records: { ...r, unread: [99] } })).violations).toEqual([]);
  });

  test("the same from the app's stored records", async () => {
    const r = recordsOf("ok");
    const ask = (line: string) => `## 判断待ち\n**問い**: どちらか\n${line}\n**推奨**: A — 理由`;
    const after = "2026-11-14T00:00:00+09:00";
    r.comments = [{ issue: 11, body: ask(""), createdAt: after }, { issue: 11, body: ask("**進め方**: 推奨で進める（種類: implementation-choice）"), createdAt: after }, { issue: 11, body: "## 回答\nA", createdAt: after }];
    expect(formatLint((await lint(fakeGh([]), cfg, { records: r })).violations)).toEqual([`#11: ## 判断待ち（${after}）に「**進め方**: 推奨で進める（種類: <種類>） / 止めて待つ — 理由」の行が無い`, "violations: 1  warnings: 0  (api errors: 0)"]);
  });
});

describe("lint --issue", () => {
  /** PBI 10 (clean) with Task 11 and request 1 (clean), plus request 2 without a speaker, PBI 20 (a free-text prerequisite: a warning) and Task 21 without a parent (an error). */
  const scoped = (taskBroken: boolean) => {
    const d = page("ok")();
    const nodes = d.repository.issues.nodes as any[];
    const bare = (number: number, label: string, body: string, parent: number | null) => ({ number, body, labels: { nodes: [{ name: label }] }, parent: parent === null ? null : { number: parent, labels: { nodes: [{ name: "type:pbi" }] } }, subIssues: { totalCount: 0 }, projectItems: { nodes: [] } });
    nodes.push(bare(2, "type:request", "## 要望\nx\n\n## 出典\n- いつ: 2026-01-01 / チャット\n", null));
    nodes.push({ ...nodes[0], number: 20, body: "## ユーザーストーリー\nとして…\n\n前提: #10 が Done\n", subIssues: { totalCount: 1 } });
    nodes.push(bare(21, "type:task", "## 親 PBI\n#20\n", null));
    if (taskBroken) nodes[1].body = nodes[1].body.replace("## 完了条件\n- [ ] …\n", "");
    return d;
  };
  const recordsOf = (d: any): StoredRecords => {
    const issues = (d.repository.issues.nodes as any[]).map((r) => ({ number: r.number, title: "", url: "", state: "OPEN", stateReason: null, body: r.body, labels: r.labels.nodes.map((l: any) => l.name), parent: r.parent?.number ?? null, subIssues: Array.from({ length: r.subIssues.totalCount }, (_, k) => 1000 + k), createdAt: "", updatedAt: "", closedAt: null, fields: r.projectItems.nodes.length ? { Priority: "P2", "Story Points": 3, Status: "Ready" } : null, comments: [] }));
    return { workspaceId: "w", service: "github", repository: "example/repo", project: { owner: "example", number: 1 }, fetchedAt: 1, top: [], issues: issues as any, unread: [], pulls: [], comments: [] };
  };
  const speaker = "要望の「## 出典」に「- 誰の言葉: 利用者 / エージェント / 定期の検査」の行が無い";

  test("lint --issue: a violation outside the PBI and its Tasks does not count", async () => {
    const all = await lint(fakeGh([() => scoped(false)]), cfg, { sleep: noSleep });
    expect(all.violations.map((v) => v.issue)).toEqual(expect.arrayContaining([2, 21]));
    expect(all.warnings.map((v) => v.issue)).toContain(20);
    const r = await lint(fakeGh([() => scoped(false)]), cfg, { sleep: noSleep, scope: 10 });
    expect(r.violations).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(formatLint(r.violations, r.warnings, 10)).toEqual(["violations: 0  warnings: 0  (api errors: 0)  （範囲: #10 と子の Task）"]);
  });

  test("lint --issue: a finding on a child Task counts", async () => {
    const r = await lint(fakeGh([() => scoped(true)]), cfg, { sleep: noSleep, scope: 10 });
    expect(r.violations).toEqual([]);
    expect(r.warnings).toEqual([{ issue: 11, message: "Task に「## 完了条件」が無い" }]);
  });

  test("lint --issue: a number that is not an open PBI cannot be checked", async () => {
    for (const n of [11, 1, 99]) await expect(lint(fakeGh([() => scoped(false)]), cfg, { sleep: noSleep, scope: n })).rejects.toBeInstanceOf(LintScopeError);
    const err: string[] = [];
    const code = await main(["lint", "--config", configPath, "--issue", "11"], fakeGh([() => scoped(false)]), () => undefined, (s) => err.push(s), noSleep, { ...process.env, BACKLOG_URL: undefined });
    expect({ code, err }).toEqual({ code: 2, err: [expect.stringContaining("#11 は開いた PBI でない")] });
  });

  test("lint --issue: the stored records and GitHub's answer give the same scope", async () => {
    const viaGh = await lint(fakeGh([() => scoped(true)]), cfg, { sleep: noSleep, scope: 10 });
    const viaRecords = await lint(fakeGh([]), cfg, { records: recordsOf(scoped(true)), scope: 10 });
    expect(viaRecords.warnings).toEqual(viaGh.warnings);
    expect(viaRecords.warnings.map((v) => v.issue)).toEqual([11]);
    expect((await lint(fakeGh([]), cfg, { records: recordsOf(scoped(true)) })).violations.some((v) => v.message === speaker)).toBe(true);
  });

  test("lint --issue: the CLI takes a positive integer and exits on the scope's violations only", async () => {
    const run = async (extra: string[], d: unknown) => {
      const out: string[] = [];
      const code = await main(["lint", "--config", configPath, ...extra], fakeGh([() => d]), (s) => out.push(s), () => undefined, noSleep, { ...process.env, BACKLOG_URL: undefined });
      return { code, last: out.at(-1) };
    };
    expect(await run(["--issue", "10"], scoped(false))).toEqual({ code: 0, last: "violations: 0  warnings: 0  (api errors: 0)  （範囲: #10 と子の Task）" });
    expect((await run([], scoped(false))).code).toBe(1);
    expect((await run(["--issue", "10"], scoped(true))).code).toBe(0);
    // a violation inside the scope still exits 1 (PBI 20's own)
    expect((await run(["--issue", "20"], scoped(false))).code).toBe(1);
    for (const bad of [["--issue"], ["--issue", "x"], ["--issue", "0"], ["--issue", "10", "--issue", "10"]]) expect((await run(bad, scoped(false))).code).toBe(2);
  });
});

describe("判断待ちの進め方の行", () => {
  const ask = (line: string) => `## 判断待ち\n**問い**: どちらか\n${line}\n**推奨**: A — 理由`;
  const after = "2026-11-14T00:00:00+09:00";
  const before = "2026-11-13T23:59:59+09:00";
  const run = async (comments: Array<{ body: string; createdAt: string }>, top?: Array<{ name: string; dir: boolean }>) => {
    const d = page("ok")();
    d.repository.issues.nodes.find((n: any) => n.number === 11).comments = { nodes: comments };
    return formatLint((await lint(fakeGh([() => d]), cfg, { sleep: noSleep, ...(top ? { top } : {}) })).violations);
  };

  test("askProceed reads 推奨で進める / 止めて待つ outside fences, and null when there is no line", () => {
    // (where the question stands — a Task that names a file, in a checkout whose top is known — is what lets its kind be checked)
    const place = { issue: { number: 11, body: "1. `src/a.ts`: 直す", labels: ["type:task"] }, pbi: { number: 10, tasks: [11] }, top: [{ name: "src", dir: true }] };
    expect(askProceed(ask("**進め方**: 推奨で進める（種類: implementation-choice）\n`src/a.ts` の書き方"), place)).toBe("recommended");
    expect(askProceed(ask("**進め方**: 推奨で進める（種類: implementation-choice）"))).toBe("wait");
    expect(askProceed(ask("**進め方**: 止めて待つ — お金が動く"))).toBe("wait");
    expect(askProceed(ask(""))).toBeNull();
    expect(askProceed(ask("```\n**進め方**: 推奨で進める（種類: implementation-choice）\n```"))).toBeNull();
    expect(askProceed(ask("**進め方**: 推奨で進める（種類: implementation-choice） — 戻せる変更\n`src/a.ts` の書き方"), place)).toBe("recommended");
    expect(askProceed(ask("  **進め方**: 止めて待つ — 公開\r"))).toBe("wait");
    expect(askProceed(ask("**進め方**: 推奨で進めるかは未定"))).toBeNull();
  });

  test("a new 判断待ち with either line passes; one without a line is a violation; an old one without a line is not; a line only inside a fence does not count", async () => {
    expect(await run([{ body: ask("**進め方**: 推奨で進める（種類: implementation-choice）"), createdAt: after }, { body: ask("**進め方**: 止めて待つ — 公開する"), createdAt: after }])).toEqual(["violations: 0  warnings: 0  (api errors: 0)"]);
    expect(await run([{ body: ask(""), createdAt: after }])).toEqual([`#11: ## 判断待ち（${after}）に「**進め方**: 推奨で進める（種類: <種類>） / 止めて待つ — 理由」の行が無い`, "violations: 1  warnings: 0  (api errors: 0)"]);
    expect(await run([{ body: ask(""), createdAt: before }])).toEqual(["violations: 0  warnings: 0  (api errors: 0)"]);
    expect((await run([{ body: ask("```\n**進め方**: 推奨で進める（種類: implementation-choice）\n```"), createdAt: after }]))[0]).toContain("#11: ## 判断待ち");
  });

  test("only the heading `## 判断待ち` itself is an ask: another heading that starts with it is not read", async () => {
    expect(await run([{ body: "## 判断待ちの取り下げ（2026-11-25）\n前の問いは取り下げる", createdAt: after }])).toEqual(["violations: 0  warnings: 0  (api errors: 0)"]);
    expect((await run([{ body: "## 判断待ち \n**問い**: どちらか", createdAt: after }]))[0]).toContain("#11: ## 判断待ち");
    expect((await run([{ body: "## 判断待ち", createdAt: after }]))[0]).toContain("#11: ## 判断待ち");
  });

  test("a new 判断待ち that says 推奨で進める without the table's leave (no kind, a kind not in the table, a safety word) is a violation that says to stop and wait; one from before the rule, or replaced by a newer ask, is not reported", async () => {
    const since = "2026-11-18T00:00:00+09:00";
    const later = "2026-11-18T01:00:00+09:00";
    const stop = (why: string) => [expect.stringContaining(`#11: ## 判断待ち（${since}）は「推奨で進める」では進められない: ${why}`), "violations: 1  warnings: 0  (api errors: 0)"];
    expect(await run([{ body: ask("**進め方**: 推奨で進める — 戻せる"), createdAt: since }])).toEqual(stop("種類が書かれていない"));
    expect(await run([{ body: ask("**進め方**: 推奨で進める（種類: publish-now）"), createdAt: since }])).toEqual(stop("種類 publish-now が戻せるかの表に無い"));
    expect(await run([{ body: ask("**進め方**: 推奨で進める（種類: wording）\n公開の文言をどうするか"), createdAt: since }])).toEqual(stop("問いに安全の確認に当たる語（公開）がある"));
    expect(await run([{ body: ask("**進め方**: 推奨で進める — 戻せる"), createdAt: after }])).toEqual(["violations: 0  warnings: 0  (api errors: 0)"]);
    expect(await run([{ body: ask("**進め方**: 推奨で進める — 戻せる"), createdAt: since }, { body: ask("**進め方**: 止めて待つ — 表に種類が無い"), createdAt: later }])).toEqual(["violations: 0  warnings: 0  (api errors: 0)"]);
    // with the repository's top level known, the kind is checked against where the question stands: a path the Issue does not name is a violation
    const out = (await run([{ body: ask("**進め方**: 推奨で進める（種類: implementation-choice）\n`zz-other/x.ts` も直す"), createdAt: since }], [{ name: "zz-other", dir: true }]))[0]!;
    expect(out).toContain("は「推奨で進める」では進められない");
    // a stop word inside a code fence counts
    expect(await run([{ body: ask("**進め方**: 推奨で進める（種類: wording）\n```\ngit push --force\n```"), createdAt: since }])).toEqual(stop("問いに安全の確認に当たる語（--force）がある"));
  });

  test("an ask re-posted with the line makes the older ones without it not count; a lineless ask after one with a line is a violation", async () => {
    const t1 = "2026-11-14T01:00:00+09:00";
    const t2 = "2026-11-14T02:00:00+09:00";
    expect(await run([{ body: ask(""), createdAt: t1 }, { body: ask("**進め方**: 推奨で進める（種類: implementation-choice）"), createdAt: t2 }])).toEqual(["violations: 0  warnings: 0  (api errors: 0)"]);
    expect(await run([{ body: ask("**進め方**: 推奨で進める（種類: implementation-choice）"), createdAt: t1 }, { body: ask(""), createdAt: t2 }])).toEqual([`#11: ## 判断待ち（${t2}）に「**進め方**: 推奨で進める（種類: <種類>） / 止めて待つ — 理由」の行が無い`, "violations: 1  warnings: 0  (api errors: 0)"]);
  });
});

describe("（リリース）on an Issue", () => {
  const msg = (n: number) => `#11: **前提**: の #${n} は Issue なので（リリース）は付けられない。（リリース）は PR の番号にだけ付く。#${n} を閉じた PR の番号に直す`;
  /** The `ok` page with `prefix` put on top of Task `#11`'s body. */
  const pageWith = (prefix: string) => () => {
    const d = page("ok")();
    const t = d.repository.issues.nodes.find((n: any) => n.number === 11);
    t.body = `${prefix}\n${t.body}`;
    return d;
  };
  const notFound = () => { throw new GhError("gh api failed (exit 1): gh: Not Found (HTTP 404)"); };
  /** One REST answer per number the script names: an Issue, a PR, or a 404. */
  const answers = (kinds: Record<number, "issue" | "pr" | "404">) =>
    Array.from({ length: 6 }, () => (c: FakeCall) => {
      const n = Number((c as { path: string }).path.split("/").pop());
      if (kinds[n] === "404") return notFound();
      return kinds[n] === "pr" ? { number: n, pull_request: {} } : { number: n };
    });
  const paths = (g: { calls: FakeCall[] }) => g.calls.flatMap((c) => (c.kind === "api" ? [c.path] : []));

  test("releasePrereqs reads only the first **前提**: line outside fences", () => {
    expect(releasePrereqs("**前提**: #1（リリース）, #2, #3 （リリース）\n**前提**: #9（リリース）")).toEqual([1, 3]);
    expect(releasePrereqs("```\n**前提**: #5（リリース）\n```\n**前提**: #6")).toEqual([]);
  });

  test("an Issue with （リリース） is a violation; a PR, an Issue without it, and a 404 are not; a number is asked once", async () => {
    const g = fakeGh([pageWith("**前提**: #20（リリース）, #21（リリース）, #22, #23（リリース）, #24（リリース）, #20（リリース）"), ...answers({ 20: "issue", 21: "pr", 22: "issue", 23: "404", 24: "issue" })]);
    const r = await lint(g, cfg, { sleep: noSleep });
    expect(formatLint(r.violations)).toEqual([msg(20), msg(24), "violations: 2  warnings: 0  (api errors: 0)"]);
    expect(paths(g)).toEqual(["repos/example/repo/issues/20", "repos/example/repo/issues/21", "repos/example/repo/issues/23", "repos/example/repo/issues/24"]);
  });

  test("a fenced **前提**: line is not read, and nothing is asked", async () => {
    const g = fakeGh([pageWith("```\n**前提**: #20（リリース）\n```"), ...answers({ 20: "issue" })]);
    expect((await lint(g, cfg, { sleep: noSleep })).violations).toEqual([]);
    expect(paths(g)).toEqual([]);
  });

  test("from the app's stored records the stored repository is asked; a backlog kept in the app only asks nothing", async () => {
    const d = pageWith("**前提**: #20（リリース）")();
    const issue = (n: any): StoredRecords["issues"][number] => ({ number: n.number, title: "", url: "", state: "OPEN", stateReason: null, body: n.body, labels: n.labels.nodes.map((l: any) => l.name), parent: n.parent?.number ?? null, subIssues: [], createdAt: "", updatedAt: "", closedAt: null, fields: null });
    const nodes = d.repository.issues.nodes as any[];
    const records: StoredRecords = { workspaceId: "w", service: "github", repository: "stored/repo", project: { owner: "example", number: 1 }, fetchedAt: 1, top: [], issues: [...nodes.map(issue), issue({ number: 10, body: "", labels: { nodes: [{ name: "type:pbi" }] }, parent: null })].filter((x, i, a) => a.findIndex((y) => y.number === x.number) === i), unread: [], pulls: [], comments: [] };
    const g = fakeGh(answers({ 20: "issue" }));
    const r = await lint(g, cfg, { records, withProject: false, sleep: noSleep });
    expect(formatLint(r.violations)).toContain(msg(20));
    expect(paths(g)).toEqual(["repos/stored/repo/issues/20"]);
    const local = fakeGh([]);
    expect((await lint(local, cfg, { records: { ...records, service: "app" }, withProject: false, sleep: noSleep })).violations.some((v) => v.message.includes("リリース"))).toBe(false);
    expect(local.calls).toHaveLength(0);
  });

  test("a failure other than 404 is a fetch error (exit 2), never a pass", async () => {
    const g = fakeGh([pageWith("**前提**: #20（リリース）"), () => { throw new GhError("gh api failed (exit 1): HTTP 500"); }]);
    await expect(lint(g, cfg, { sleep: noSleep })).rejects.toBeInstanceOf(LintFetchError);
  });
});

describe("bodyLoss", () => {
  const sections = ["ユーザーストーリー", "到達点 / 受け入れ条件", "スコープ外"];
  const before = "## ユーザーストーリー\nx\n## 到達点 / 受け入れ条件\n- [ ] 1\n## スコープ外\nなし\n\n**Story Points**: 3\n";
  test("a body that starts with null is refused, with or without text after it, for any kind of Issue", () => {
    expect(bodyLoss(before, "null\n", true, sections)).toContain("null");
    expect(bodyLoss(before, "\n  null  \n## 続き\n", false, sections)).toContain("null");
    expect(bodyLoss("", "null", false, [])).toContain("null");
    // null later in the text, or as a part of a word, is a body
    expect(bodyLoss("", "## 背景\nnull\n", false, [])).toBeNull();
    expect(bodyLoss("", "nullable な値\n", false, [])).toBeNull();
  });
  test("a PBI that loses a section or the Story Points line is refused, naming each; edits that keep them pass", () => {
    const noCriteria = before.replace("## 到達点 / 受け入れ条件\n- [ ] 1\n", "");
    expect(bodyLoss(before, noCriteria, true, sections)).toContain("到達点 / 受け入れ条件");
    expect(bodyLoss(before, noCriteria, true, sections)).not.toContain("スコープ外");
    const noPoints = before.replace("**Story Points**: 3\n", "");
    expect(bodyLoss(before, noPoints, true, sections)).toContain("Story Points");
    expect(bodyLoss(before, "## 何か別の本文\n", true, sections)).toMatch(/ユーザーストーリー.*到達点.*スコープ外.*Story Points/);
    expect(bodyLoss(before, `${before}\n## 決定ログ\n- 追記\n`, true, sections)).toBeNull();
    expect(bodyLoss(before, before.replace("x\n", "書き換えた\n"), true, sections)).toBeNull();
  });
  test("what the stored body already lacked is not asked for, and only a PBI is held to its sections", () => {
    const old = "## ユーザーストーリー\nx\n## 到達点 / 受け入れ条件\n- [ ] 1\n";
    expect(bodyLoss(old, `${old}## スコープ外\nなし\n`, true, sections)).toBeNull();
    expect(bodyLoss(old, old.replace("## 到達点 / 受け入れ条件\n- [ ] 1\n", ""), true, sections)).toContain("到達点");
    expect(bodyLoss(before, "## 全然違う\n", false, sections)).toBeNull();
    // the sections come from the configuration of the repository: another heading is the one that is held
    expect(bodyLoss("## 目的\nx\n", "## 経緯\nx\n", true, ["目的"])).toContain("「## 目的」");
    expect(bodyLoss("## 目的\nx\n", "## 目的\ny\n", true, ["目的"])).toBeNull();
  });
});

describe("lint: registry of known failures", () => {
  const entry = (issue: number) => ({ test: "a.test.ts > flaky", issue, until: "2026-12-01" });
  // ok.json: request 1, its PBI 10 (whose 元要望 line names it, Priority P2), Task 11
  const run = async (knownFailures: ReturnType<typeof entry>[], edit: (nodes: any[]) => void = () => undefined) => {
    const raw = JSON.parse(readFileSync(join(fixtures, "lint", "ok.json"), "utf8"));
    edit(raw.repository.issues.nodes);
    const { violations } = await lint(fakeGh([() => raw]), cfg, { sleep: noSleep, knownFailures });
    return formatLint(violations);
  };
  const ok = ["violations: 0  warnings: 0  (api errors: 0)"];

  test("an entry pointing at a request with an open PBI that has a Priority, or at that PBI, is no violation; no registry is not checked", async () => {
    expect(await run([entry(1)])).toEqual(ok);
    expect(await run([entry(10)])).toEqual(ok);
    expect(await run([])).toEqual(ok);
  });

  test("an entry pointing at an Issue that is not open (closed) is a violation naming the entry and the fix", async () => {
    const [line] = await run([entry(99)]);
    expect(line).toContain("#99: known-failures.json の登録（a.test.ts > flaky、期限 2026-12-01）が指す #99 は open の要望・PBI に無い（閉じているか、要望・PBI でない）");
    expect(line).toContain("登録を消す PR を出すか");
  });

  test("a request whose PBI is closed (not among the open rows) or has no Priority is a violation", async () => {
    const closed = await run([entry(1)], (nodes) => nodes.splice(0, 1));
    expect(closed[0]).toMatch(/^#1: .*Priority の付いた open の PBI が無い（PBI が無いか、閉じている）/);
    const noPriority = await run([entry(1)], (nodes) => {
      nodes[0].projectItems.nodes[0].fieldValues.nodes = nodes[0].projectItems.nodes[0].fieldValues.nodes.filter((v: any) => v.field.name !== "Priority");
    });
    expect(noPriority.find((l) => l.startsWith("#1: "))).toContain("（Priority が未設定）");
  });
});

describe("マージの後の印", () => {
  const pbi = (...rows: string[]) => `## ユーザーストーリー\nx\n\n## 到達点 / 受け入れ条件\n${rows.join("\n")}\n\n## スコープ外\n- なし\n`;
  const due = "期日 2026-12-01T00:00:00+09:00 以降";

  test("a kind outside 画面 / E2E / 実ランナー / 観測 is a problem that names the kind", () => {
    const p = postMergeProblems(pbi("- [ ] 1. 見る（マージの後: 手動 確認する）"));
    expect(p).toHaveLength(1);
    expect(p[0]).toContain("種類は 画面 / E2E / 実ランナー / 観測 のどれか（今: 手動");
  });

  test("an 観測 without 期日 and a time zone is a problem; a date without an offset does not count", () => {
    expect(postMergeProblems(pbi("- [ ] 1. 待つ（マージの後: 観測 7 日）"))).toHaveLength(1);
    expect(postMergeProblems(pbi("- [ ] 1. 待つ（マージの後: 観測 期日 2026-12-01 以降）"))).toHaveLength(1);
    expect(postMergeProblems(pbi("- [ ] 1. 待つ（マージの後: 観測 期日 2026-12-01T00:00:00 以降）"))).toHaveLength(1);
  });

  test("a mark and （利用者確認: on the same line is a problem", () => {
    const p = postMergeProblems(pbi("- [ ] 1. 見る（マージの後: 画面 撮る）（利用者確認: 見た目）"));
    expect(p).toHaveLength(1);
    expect(p[0]).toContain("同じ行");
  });

  test("the four kinds, with a due for 観測 (Z and an offset), are not problems; nor is a checked line", () => {
    expect(
      postMergeProblems(
        pbi(
          "- [ ] 1. a（マージの後: 画面 撮る）",
          "- [ ] 2. b（マージの後: E2E 回す）",
          "- [ ] 3. c（マージの後: 実ランナー 1 回）",
          `- [ ] 4. d（マージの後: 観測 ${due}）`,
          "- [x] 5. e（マージの後: 観測 期日 2026-12-01T00:00:00Z 以降）",
          "- [ ] 6. f（利用者確認: 見た目）",
          "- [ ] 7. g 印なし",
        ),
      ),
    ).toEqual([]);
  });

  test("a mark inside inline code, inside a fence, or outside 受け入れ条件 is not read", () => {
    expect(postMergeProblems(pbi("- [ ] 1. 書き方は `（マージの後: 手動）` と書く"))).toEqual([]);
    expect(postMergeProblems(pbi("```", "- [ ] 1. a（マージの後: 手動）", "```"))).toEqual([]);
    expect(postMergeProblems(`## 背景\n- [ ] 1. a（マージの後: 手動）\n\n${pbi("- [ ] 1. ok")}`)).toEqual([]);
  });

  test("a span of two backticks hides its mark, every mark on a line is read, and a #-line without a space does not end the section", () => {
    expect(postMergeProblems(pbi("- [ ] 1. 書き方は `` 例 `x` （マージの後: 手動） `` と書く"))).toEqual([]);
    expect(postMergeProblems(pbi("- [ ] 1. a（マージの後: 画面 撮る）（マージの後: 手動）"))).toHaveLength(1);
    expect(postMergeProblems(pbi("#5629 で足す", "- [ ] 2. b（マージの後: 手動）"))).toHaveLength(1);
  });

  test("lint reports the problem as a violation of the PBI", async () => {
    const d = page("ok")();
    const pbiNode = d.repository.issues.nodes[0];
    pbiNode.body = `${pbiNode.body}\n`.replace(/(## 到達点 \/ 受け入れ条件\n)/, "$1- [ ] 9. a（マージの後: 手動）\n");
    const out = formatLint((await lint(fakeGh([() => d]), cfg, { sleep: noSleep })).violations);
    expect(out.some((l) => l.startsWith("#10: 受け入れ条件の「マージの後」の種類は"))).toBe(true);
  });
});
