// test-reads: scripts/flow-report.ts
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { outlierTable, pairTable, repoWorkspaces, spTable } from "./flow-report.ts";
import { actualsByModelPair, MIXED, type PairPbi } from "../packages/core/src/model-pairs.ts";

const home = mkdtempSync(join(tmpdir(), "flow-report-test."));
afterAll(() => rmSync(home, { recursive: true, force: true }));

const report = async (args: string[], env: Record<string, string | undefined> = {}) => {
  const clean = { ...process.env, SWITCHBOARD_HOME: home, BACKLOG_URL: undefined, BACKLOG_WORKSPACE: undefined, GH_REPO: undefined, ...env };
  const p = Bun.spawn(["bun", join(import.meta.dir, "flow-report.ts"), ...args], { env: clean, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, stdout, stderr };
};

describe("flow-report's entry exits 2", () => {
  test("on bad arguments, with the usage", async () => {
    const r = await report(["--days", "0"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage: bun scripts/flow-report.ts");
    expect(r.stderr).toContain("--repo はアプリに取り込まれたリポジトリだけ");
  });

  test("without BACKLOG_URL: the stored values cannot be read", async () => {
    const r = await report(["--days", "7"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("アプリの保存値を読めません");
    expect(r.stderr).toContain("BACKLOG_URL がありません");
  });

  test("--repo on a backlog kept in the app only: no workspace has that repository", async () => {
    using app = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ syncs: [{ workspaceId: "ws_local", repository: null, syncedAt: "2026-10-30T00:00:00.000Z", sync: { state: "ok" } }] }) });
    const r = await report(["--days", "7", "--repo", "acme/widgets"], { BACKLOG_URL: `http://127.0.0.1:${app.port}/api/backlog`, BACKLOG_WORKSPACE: "ws_local" });
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("acme/widgets のバックログはアプリに取り込まれていません");
  });
});

describe("flow-report's Story Points table", () => {
  const MIN = 60_000;
  const none = { p25: null, p50: null, p75: null };
  const actuals = [
    { storyPoints: 3, count: 5, taskIssues: { p25: 1, p50: 2, p75: 3 }, costUsd: { p25: 1, p50: 2, p75: 3 } },
    { storyPoints: 5, count: 1, taskIssues: none, costUsd: none },
  ];
  const baselines = [{ storyPoints: 3, count: 5, withTasks: 3, implementMs: { p25: 30 * MIN, p50: 44 * MIN, p75: 60 * MIN }, perTaskMs: { p25: 10 * MIN, p50: 20 * MIN, p75: 30 * MIN }, splitMs: { p25: 2 * MIN, p50: 3 * MIN, p75: 4 * MIN } }];

  test("the header has the implementation, the per-Task and the split columns, and no wall-clock 稼働時間", () => {
    const [head] = spTable(actuals as never, baselines as never);
    expect(head).toBe("SP\t件数\tTask の数 p50 (p25〜p75)\t実装 p50 (p25〜p75)\tTask 1 件あたり p50\tTask 分解 p50 (p25〜p75)\t費用 p50 (p25〜p75)");
    expect(head).not.toContain("稼働時間");
  });

  test("a Story Points value with a baseline shows its run times; one without shows - for them", () => {
    const rows = spTable(actuals as never, baselines as never).slice(1);
    expect(rows[0]).toBe("3\t5\t2 (1〜3)\t44m (30m〜60m)\t20m\t3m (2m〜4m)\t$2.00 ($1.00〜$3.00)");
    expect(rows[1]).toBe("5\t1\t-\t-\t-\t-\t-");
  });

  test("with no DB (no baselines) the run-time columns are -", () => {
    expect(spTable(actuals as never, []).slice(1)[0]).toBe("3\t5\t2 (1〜3)\t-\t-\t-\t$2.00 ($1.00〜$3.00)");
  });
});

describe("flow-report's model-pair table", () => {
  const MIN = 60_000;
  const task = (model: string | null, delegated: string | null, judged: string | null, costUsd: number) => ({ model, delegated, judged, costUsd });
  const pbi = (number: number, tasks: ReturnType<typeof task>[], minutes: number, prs: Array<{ number: number; reviews: number }>): PairPbi => ({ number, storyPoints: 3, tasks, implementMs: minutes * MIN, prs });
  const rows = actualsByModelPair(
    [
      pbi(1, [task("model-a", null, "finished", 1)], 10, [{ number: 101, reviews: 2 }]),
      pbi(2, [task("model-b", "model-c", null, 2)], 20, [{ number: 102, reviews: 1 }]),
      pbi(3, [task("model-a", null, "finished", 1), task("model-b", "model-c", "finished", 2)], 30, []),
    ],
    new Set([102]),
  );

  test("the header names the pair, the reverted PRs and the judged result, and each pair and the mixed row follow it", () => {
    const [head, ...body] = pairTable(rows);
    expect(head).toBe("SP\t組（指揮 / 任せた先）\t件数\t実装 p50 (p25〜p75)\t費用 p50 (p25〜p75)\tレビュー/PR p50\t起動 p50\t戻した PR\t判定");
    expect(body).toEqual([
      "3\tmodel-a / 任せない\t1\t10m (10m〜10m)\t$1.00 ($1.00〜$1.00)\t2\t1\t0（1）\tfinished 1",
      "3\tmodel-b / model-c\t1\t20m (20m〜20m)\t$2.00 ($2.00〜$2.00)\t1\t1\t1（1）\t未判定 1",
      `3\t${MIXED}\t1\t30m (30m〜30m)\t$3.00 ($3.00〜$3.00)\t-\t2\t0（0）\tfinished 2`,
    ]);
  });

  test("with the reverted PRs not read the column is 不明, and no row gives the header alone", () => {
    expect(pairTable(actualsByModelPair([pbi(1, [task(null, null, null, 0)], 5, [])], null)).slice(1)).toEqual(["3\t既定 / 任せない\t1\t5m (5m〜5m)\t$0.00 ($0.00〜$0.00)\t-\t1\t不明\t未判定 1"]);
    expect(pairTable([])).toHaveLength(1);
    // a mean of review rounds (1, 2 and 2 over one PBI's PRs: 5/3) is cut to one decimal, not printed as a float
    expect(pairTable(actualsByModelPair([pbi(1, [task("model-a", null, "finished", 1)], 5, [{ number: 1, reviews: 1 }, { number: 2, reviews: 2 }, { number: 3, reviews: 2 }])], null))[1]).toBe("3\tmodel-a / 任せない\t1\t5m (5m〜5m)\t$1.00 ($1.00〜$1.00)\t1.7\t1\t不明\tfinished 1");
  });
});

describe("flow-report's review-rounds table", () => {
  const fixture = join(import.meta.dir, "review-rounds.fixture.json");
  /** The records of PR 5845 again as PRs 9001 and 9002 (the fixture's two PRs and these two: the review and the size recheck go 3 PRs). */
  const history = () => {
    const fx = JSON.parse(readFileSync(fixture, "utf8")) as { jobs: { id: number; pr: number }[]; comments: { issue: number }[] };
    const copies = <T extends { pr?: number; issue?: number }>(xs: T[], key: "pr" | "issue") => [...xs, ...xs.filter((x) => x[key] === 5845).flatMap((x, i) => [9001, 9002].map((pr) => ({ ...x, [key]: pr, ...(key === "pr" ? { id: 1000 * pr + i } : {}) })))];
    return { jobs: copies(fx.jobs, "pr"), grants: [], pulls: [], comments: copies(fx.comments, "issue"), since: Date.parse("2026-11-01T00:00:00Z") };
  };
  /** A `gh` first on PATH that answers only main's commits of another repository (`--repo o/r`: this clone has no such history; none) and the commit search for reverts (none), and fails on any other call: the table is read from the app's records. */
  const bin = join(home, "bin");
  const noGh = () => {
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "gh"), "#!/bin/sh\ncase \"$*\" in *repos/o/r/commits*) exit 0 ;; *search/commits*) echo '{\"total_count\":0,\"items\":[]}'; exit 0 ;; esac\necho \"gh was called: $*\" >&2\nexit 1\n");
    chmodSync(join(bin, "gh"), 0o755);
  };

  /** The app as flow-report asks it: one imported workspace for `o/r` with no PBI closed (so the PR stages read nothing). */
  const app = (broken = false) => Bun.serve({
    port: 0, hostname: "127.0.0.1",
    // the merge history the review-rounds table reads from the app's records
    fetch: (req) => new URL(req.url).pathname.endsWith("/merge-records/history") ? (broken ? new Response("down", { status: 502 }) : Response.json(history()))
      : new URL(req.url).pathname.endsWith("/syncs")
      ? Response.json({ syncs: [{ workspaceId: "ws_1", repository: "o/r", syncedAt: "2026-11-20T00:00:00.000Z", sync: { state: "ok" } }] })
      : Response.json({ workspaceId: "ws_1", service: "github", repository: "o/r", project: { owner: "o", number: 1 }, fetchedAt: 0, top: [], issues: [], comments: [], unread: [], pulls: [] }),
  });
  const keyFile = join(home, "key");
  writeFileSync(keyFile, "k\n");
  const run = (server: { port: number | undefined }, extra: string[] = []) =>
    report(["--days", "3650", "--repo", "o/r", ...extra], { BACKLOG_URL: `http://127.0.0.1:${server.port}/api/backlog`, BACKLOG_TOKEN_FILE: keyFile, PATH: `${bin}:${process.env.PATH}` });

  test("prints the table and the candidates after the Story Points table, and --json keeps its keys and adds reviews", async () => {
    noGh();
    using server = app();
    const out = join(home, "flow.json");
    const r = await run(server, ["--json", out]);
    expect(r.code).toBe(0);
    const lines = r.stdout.split("\n");
    const table = lines.findIndex((l) => l.startsWith("決まり\t"));
    expect(lines[table - 2]).toBe("記録は 2026-11-01 から");
    expect(lines.findIndex((l) => l.startsWith("SP\t"))).toBeLessThan(table);
    expect(lines.slice(table + 1).filter((l) => l.startsWith("review\t") || l.startsWith("size\t") || l.startsWith("responsibility\t"))).toHaveLength(3);
    // PR 5845's rounds three times over: the review and the size recheck went 3+ PRs, 2+ rounds, fixing under 1 a round
    expect(lines.filter((l) => l.startsWith("見直しの候補:")).map((l) => l.split("（")[0])).toEqual(["見直しの候補: size", "見直しの候補: review"]);
    expect(lines.find((l) => l.startsWith("見直しの候補: size"))).toContain("PR 3 件、往復の中央値 6、18 回で指摘 237 件・修正 0 件");
    const json = JSON.parse(readFileSync(out, "utf8"));
    expect(Object.keys(json)).toEqual(expect.arrayContaining(["bottleneck", "closed", "stages", "pbis", "reviews"]));
    expect(json.reviews.candidates.map((c: { rule: string }) => c.rule)).toEqual(["size", "review"]);
    expect(json.reviews.rows.map((x: { rule: string }) => x.rule)).toEqual(expect.arrayContaining(["review", "size", "responsibility", "direct"]));
  });

  test("a table that cannot be read is one line, and the exit code stays 0 (null in --json)", async () => {
    noGh();
    using server = app(true);
    const out = join(home, "flow-broken.json");
    const r = await run(server, ["--json", out]);
    expect(r.code).toBe(0);
    // the error stays on one line
    expect(r.stdout.split("\n").filter((l) => l.startsWith("レビューと再チェック: 読めなかった（")).every((l) => l.endsWith("）"))).toBe(true);
    expect(r.stdout).toContain("レビューと再チェック: 読めなかった（");
    expect(r.stdout).not.toContain("見直しの候補");
    expect(JSON.parse(readFileSync(out, "utf8")).reviews).toBeNull();
  });
});

describe("flow-report's outlier table", () => {
  const MIN = 60_000;
  const head = "PBI\tSP\t閉じた日\t実装\t同じ SP の p50\t倍率\t違い（Task / PR / レビュー / 実装の起動 / 返事待ち）";
  const outlier = {
    repo: "o/r", workspaceId: "ws-a", number: 42, title: "t", storyPoints: 5, closedAt: "2026-12-01T10:00:00.000Z",
    judgement: { kind: "judged", implementMs: 120 * MIN, p25: 30 * MIN, p50: 50 * MIN, p75: 70 * MIN, ratio: 2.4, outlier: true, count: 12, days: 45 },
    diffs: [
      { key: "taskIssues", value: 9, median: 3 },
      { key: "prs", value: 4, median: 2 },
      { key: "reviews", value: 7, median: null },
      { key: "implementLaunches", value: 3, median: 1 },
      { key: "userWaits", value: 2, median: 1 },
    ],
  };

  test("the share line, the header, and a row with the ratio and the five differences (a missing median is -)", () => {
    expect(outlierTable({ within: 3, judged: 4 }, [outlier] as never)).toEqual([
      "範囲に入った割合: 3/4（中央値の 0.5〜2 倍）",
      head,
      "#42\t5\t2026-12-01\t2.0h\t50m\t2.40\t9（3） / 4（2） / 7（-） / 3（1） / 2（1）",
    ]);
  });

  test("no outlier: the share line and the header, then one line that says there are none", () => {
    expect(outlierTable({ within: 4, judged: 4 }, [])).toEqual([
      "範囲に入った割合: 4/4（中央値の 0.5〜2 倍）",
      head,
      "外れた PBI は 0 件",
    ]);
  });
});

describe("flow-report's workspaces", () => {
  test("the workspaces of the read workspace's repository, as the screen groups them: not another repository's, not one out of the flow", () => {
    const db = new Database(":memory:");
    db.run("CREATE TABLE workspaces (id TEXT PRIMARY KEY, backlog_source TEXT, dev_flow INTEGER NOT NULL DEFAULT 1)");
    const add = (id: string, repository: string | null, devFlow = 1) => db.run("INSERT INTO workspaces VALUES (?, ?, ?)", [id, repository ? JSON.stringify({ repository }) : null, devFlow]);
    add("ws_read", "acme/app");
    add("ws_same", "Acme/App");
    add("ws_other", "acme/other");
    add("ws_off", "acme/app", 0);
    add("ws_none", null);
    expect(repoWorkspaces(db, "ws_read").sort()).toEqual(["ws_read", "ws_same"]);
    // a workspace never imported has no repository to group by: itself alone
    expect(repoWorkspaces(db, "ws_none")).toEqual(["ws_none"]);
    db.close();
  });
});
