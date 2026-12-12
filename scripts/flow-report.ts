/**
 * bun scripts/flow-report.ts [--days 30] [--repo <owner/name>] [--json <file>] — how long each PBI closed in the period took,
 * stage by stage (docs/design/flow-metrics.md), and the backlog's growth week by week. Reads the app's
 * stored values (the Issues, comments and Story Points, through BACKLOG_URL as `ops-kit lint` does; a PBI kept in the app
 * only counts too) and GitHub's merged PRs (one GraphQL query per 50 PRs, 100 points at most; it reads nothing when the
 * budget is under 500; none when no GitHub repository is known: the PR stages are unknown), and the Switchboard DB (SWITCHBOARD_HOME, read-only) for each PBI's Tasks.
 * `--repo` chooses the workspace whose stored values are read and the repository whose PRs are read; a repository the app
 * has not imported finds no workspace (exit 2). A backlog kept in the app only has no repository to name: leave it out.
 * With a repository it also reads the commits that say `This reverts commit` (GitHub's commit search, one read per report) to count the PRs a later PR reverted.
 * After the Story Points table comes the list of outliers (`flowOutliers`, the screen's judgement; `--days` 45 or more, with the share within
 * half to twice the median) and then the table by model pair (`pairTable`, `--json` `byModelPair`: the implementation Tasks by the model they ran on and the model they handed the implementation to), then the table by process (`byProcess`: the closed PBIs by the way they were worked; `--json` has it as `byProcess`), then the review-rounds table (scripts/review-rounds.ts) and its candidates for review; when it
 * cannot be read, one line says why and the exit code does not change. `--json` has it as `reviews: { rows, candidates }`.
 * Exit 0 = printed / 1 = stopped (FlowError: budget low, a read over 100 points, gh failed…) / 2 = bad arguments, or the stored values could
 * not be read (no BACKLOG_URL — outside the app's Task —, the app not reached, not imported, no workspace for `--repo`).
 */
import { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { FlowStage, type FlowEstimate, type FlowOutlier } from "../packages/protocol/src/index.ts";
import { runGh } from "../packages/core/src/backlog-gh.ts";
import { actualsByStoryPoints, backlogGrowth, byProcess, fetchFlow, fetchRevertedPrs, FlowError, launchShare, type SpActuals, type Spread, prRepoOf, summarize, weekStartOf, withSwitchboardTasks } from "../packages/core/src/flow.ts";
import { actualsOf, ESTIMATE_DAYS, spBaselines, type SpBaseline } from "../packages/core/src/backlog-estimate.ts";
import { flowOutliers } from "../packages/core/src/flow-outliers.ts";
import { implementTasksOf, implementTimes } from "../packages/core/src/db/issue-work.ts";
import { actualsByModelPair, pairDiffs, type PairPbi, type PairRow, type PairTask } from "../packages/core/src/model-pairs.ts";
import { bundleTasks, deferredTasksSince } from "../packages/core/src/db.ts";
import { readRecords, type StoredRecords } from "../ops-kit/src/backlog-client.ts";
import { extraReviewerOf } from "../ops-kit/src/config.ts";
import { formatSince, spawnRun } from "./merge-audit.ts";
import { format as formatRounds, formatCandidates, readTable, reviewCandidates, type Candidate, type TableRow } from "./review-rounds.ts";

const dur = (ms: number | null): string => {
  if (ms === null) return "不明";
  const m = Math.round(ms / 60_000);
  if (m < 1) return `${Math.round(ms / 1000)}s`;
  if (m < 120) return `${m}m`;
  return m < 2880 ? `${(m / 60).toFixed(1)}h` : `${(m / 1440).toFixed(1)}d`;
};

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
}

/** A spread as `p50 (p25〜p75)`, `-` when it is empty. */
const range = (s: Spread, f: (n: number) => string) => (s.p50 === null ? "-" : `${f(s.p50)} (${f(s.p25!)}〜${f(s.p75!)})`);

/**
 * The Story Points table: the closed PBIs' count, Task Issues and cost (`actualsByStoryPoints`), and their run time from the same
 * function the screen's estimate reads (`spBaselines` over `actualsOf`). A Story Points value with no baseline (no DB) shows `-`.
 */
export function spTable(actuals: SpActuals[], baselines: SpBaseline[]): string[] {
  const head = "SP\t件数\tTask の数 p50 (p25〜p75)\t実装 p50 (p25〜p75)\tTask 1 件あたり p50\tTask 分解 p50 (p25〜p75)\t費用 p50 (p25〜p75)";
  return [head, ...actuals.map((a) => {
    const b = baselines.find((x) => x.storyPoints === a.storyPoints);
    const perTask = b?.perTaskMs.p50;
    return [a.storyPoints, a.count, range(a.taskIssues, String), b ? range(b.implementMs, dur) : "-", perTask == null ? "-" : dur(perTask), b ? range(b.splitMs, dur) : "-", range(a.costUsd, (n) => `$${n.toFixed(2)}`)].join("\t");
  })];
}

const OUTLIER_HEAD = "PBI\tSP\t閉じた日\t実装\t同じ SP の p50\t倍率\t違い（Task / PR / レビュー / 実装の起動 / 返事待ち）";
const DIFF_LABEL: Record<FlowOutlier["diffs"][number]["key"], string> = { taskIssues: "Task", prs: "PR", reviews: "レビュー", implementLaunches: "実装の起動", userWaits: "返事待ち" };

/**
 * The outliers of the flow (`flowOutliers`) as lines: the share of judged PBIs from half to twice the median, then the table
 * (newest first) with each PBI's ratio and its five differences from the median of its Story Points (`-` where there is no median).
 */
export function outlierTable(view: Pick<FlowEstimate, "within" | "judged">, outliers: FlowOutlier[]): string[] {
  const top = [`範囲に入った割合: ${view.within}/${view.judged}（中央値の 0.5〜2 倍）`, OUTLIER_HEAD];
  if (!outliers.length) return [...top, "外れた PBI は 0 件"];
  return [...top, ...outliers.map((o) => {
    const j = o.judgement;
    const ratio = j.kind === "judged" ? j.ratio.toFixed(2) : "-";
    const implement = j.kind === "judged" ? dur(j.implementMs) : "-";
    const median = j.kind === "judged" ? dur(j.p50) : "-";
    const diffs = (Object.keys(DIFF_LABEL) as FlowOutlier["diffs"][number]["key"][]).map((key) => {
      const d = o.diffs.find((x) => x.key === key);
      return d ? `${d.value}（${d.median ?? "-"}）` : "-";
    }).join(" / ");
    return [`#${o.number}`, o.storyPoints, o.closedAt.slice(0, 10), implement, median, ratio, diffs].join("\t");
  })];
}

/**
 * The model-pair table (`model-pairs.ts`): one row per Story Points and pair, with the same spreads as the Story Points table and
 * the review rounds per PR, the implementation launches, the reverted PRs (`不明` when the reverts were not read) and the judged results.
 */
export function pairTable(rows: PairRow[]): string[] {
  const head = "SP\t組（指揮 / 任せた先）\t件数\t実装 p50 (p25〜p75)\t費用 p50 (p25〜p75)\tレビュー/PR p50\t起動 p50\t戻した PR\t判定";
  const judged = (j: Record<string, number>) => Object.entries(j).sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0)).map(([k, v]) => `${k} ${v}`).join(" · ");
  // a median of counts is a whole number or ends in .5; a mean of PBIs' review rounds is cut to one decimal
  const count = (n: number | null) => (n === null ? "-" : Number.isInteger(n) ? String(n) : n.toFixed(1));
  return [head, ...rows.map((r) => [
    r.storyPoints, r.pair, r.count, range(r.implementMs, dur), range(r.costUsd, (n) => `$${n.toFixed(2)}`),
    count(r.reviewsPerPr.p50), count(r.launches.p50), r.revertedPrs === null ? "不明" : `${r.revertedPrs}（${r.prs}）`, judged(r.judged),
  ].join("\t"))];
}

/**
 * The workspaces in the flow that have the repository of the workspace read (`flowView` groups the screen's the same way), so
 * the report and the screen count one PBI's Tasks from the same workspaces. One never imported has no repository: itself alone.
 */
export function repoWorkspaces(db: Database, workspaceId: string): string[] {
  const rows = db.query("SELECT id, backlog_source FROM workspaces WHERE dev_flow != 0").all() as Array<{ id: string; backlog_source: string | null }>;
  const repoOf = (r: { backlog_source: string | null }): string | null => (r.backlog_source ? (JSON.parse(r.backlog_source) as { repository?: string }).repository?.toLowerCase() ?? null : null);
  const own = rows.find((r) => r.id === workspaceId);
  const repo = own ? repoOf(own) : null;
  return repo ? rows.filter((r) => repoOf(r) === repo).map((r) => r.id) : [workspaceId];
}

async function main(): Promise<number> {
  const days = Number(arg("--days") ?? 30);
  if (!Number.isInteger(days) || days < 1) {
    console.error("usage: bun scripts/flow-report.ts [--days 30] [--repo <owner/name>] [--json <file>]\n--repo はアプリに取り込まれたリポジトリだけ（それ以外は exit 2）");
    return 2;
  }
  const cwd = process.cwd();
  let records: StoredRecords;
  try {
    // the workspace as `ops-kit lint` finds it (GH_REPO, else BACKLOG_WORKSPACE — a backlog kept in the app only —, else
    // origin); `--repo` takes GH_REPO's place, ahead of BACKLOG_WORKSPACE
    records = await readRecords(process.env, { fresh: false, repo: arg("--repo"), cwd });
  } catch (e) {
    console.error(`アプリの保存値を読めません: ${(e as Error).message}`);
    return 2;
  }
  // the PRs' repository: --repo, else as the screen reads it (flowView); none = no PR is read
  const repo = arg("--repo") ?? prRepoOf(records, cwd);
  if (!repo) console.error("GitHub のリポジトリが無いので PR は読みません（PR の段は不明）");
  const name = repo ?? records.repository;
  const dbPath = join(process.env.SWITCHBOARD_HOME ?? join(homedir(), ".switchboard"), "switchboard.db");
  const db = existsSync(dbPath) ? new Database(dbPath, { readonly: true }) : null;
  try {
    const { reads: read, prs: mergedPrs, spent, cutPbis, growth } = await fetchFlow(runGh, cwd, repo, days, records);
    // the workspaces of the repository whose stored values were read, as the screen groups them: Issue numbers repeat across
    // repositories, so a Task counts only from these
    const workspaces = db ? repoWorkspaces(db, records.workspaceId) : [records.workspaceId];
    const bundles = db ? bundleTasks(db, workspaces) : [];
    const pbis = read.map((r) => ({ ...withSwitchboardTasks(r, db, workspaces, bundles, repo), workspaceId: records.workspaceId }));
    const sum = summarize(pbis);
    console.log(`${name}: 直近 ${days} 日に閉じた PBI ${sum.closed} 件、Story Points 合計 ${sum.storyPoints}`);
    console.log("\n段\t中央値\tp90\t件数");
    for (const st of FlowStage.options) console.log(`${st}\t${dur(sum.stages[st].p50)}\t${dur(sum.stages[st].p90)}\t${sum.stages[st].count}`);
    console.error(`GraphQL の消費: ${spent} ポイント`);
    if (cutPbis.length) console.error(`PR のコメントの一覧が GitHub の 1 回の上限で切れた PBI（表で * を付けた。その行の数は少なく出る）: ${cutPbis.map((n) => `#${n}`).join(" ")}`);
    console.log(`一番時間を食った段（中央値）: ${sum.bottleneck ?? "不明"}`);
    console.log(`\nPBI\t${FlowStage.options.join("\t")}\t返事待ち\tレビュー回数\tTask\t費用`);
    for (const p of pbis) {
      const t = p.tasks ? `${p.tasks.count} 件 ${dur(p.tasks.runMs)}\t$${p.tasks.costUsd.toFixed(2)}` : "-\t-";
      console.log(`#${p.number}${cutPbis.includes(p.number) ? "*" : ""}\t${FlowStage.options.map((st) => dur(p.stages[st] ?? null)).join("\t")}\t${dur(p.userWaitMs)}\t${p.reviewRounds.join("/") || "-"}\t${t}`);
    }
    const share = launchShare(pbis);
    console.log(`\n実装を 3 回以上起動した PBI: ${share.known ? `${share.repeated}/${share.known}（${Math.round((share.repeated / share.known) * 100)}%）` : "不明"}`);
    console.log(`段 wait の中央値: ${dur(sum.stages.wait.p50)}`);
    // the backlog's growth: without the DB the deferred columns are not known
    const known = !!db;
    const now = Date.now();
    const weeks = backlogGrowth(growth, known ? deferredTasksSince(db!, workspaces, weekStartOf(now - days * 86_400_000)) : [], records.repository, days, now);
    console.log("\n週\tPBI 起票\tPBI 閉鎖\t要望 起票\t要望 閉鎖\t純増\t先送り Task\tそこからの起票");
    for (const w of weeks) console.log(`${w.weekStart}\t${w.pbiOpened}\t${w.pbiClosed}\t${w.requestOpened}\t${w.requestClosed}\t${w.net > 0 ? "+" : ""}${w.net}\t${known ? w.deferredTasks : "-"}\t${known ? w.deferredIssues : "-"}`);
    // the actuals by Story Points: how big a PBI of each size turned out to be, and how long it ran (the screen's estimate reads the same)
    const bySp = actualsByStoryPoints(pbis);
    const times = db ? implementTimes(db, workspaces, pbis.map((p) => p.number)) : new Map();
    const measured = actualsOf(pbis, times);
    const baselines = spBaselines(measured);
    // the PRs a later PR reverted, read from the earliest merge on (the PRs' own range); none without a repository
    const since = mergedPrs.map((p) => p.mergedAt).filter((m): m is string => !!m).sort()[0] ?? new Date(Date.now() - days * 86_400_000).toISOString();
    const reverted = repo ? await fetchRevertedPrs(runGh, cwd, repo, since) : null;
    console.log(`\n動いていた時間（ターンの合計。待ちを含まない）。実装の工程の Task がある PBI ${measured.length} 件`);
    for (const line of spTable(bySp, baselines)) console.log(line);
    // the outliers are the screen's own function over these PBIs; its judgement window is always ESTIMATE_DAYS, so a shorter
    // --days gives other PBIs than the screen's and no list
    let outliers: { estimate: FlowEstimate; outliers: FlowOutlier[] } | null = null;
    if (db && days < ESTIMATE_DAYS) console.log(`\n外れの一覧は --days ${ESTIMATE_DAYS} 以上で出す`);
    else if (db) outliers = flowOutliers(db, workspaces, records.workspaceId, records.repository, records, pbis, now);
    if (outliers) {
      console.log("");
      for (const line of outlierTable(outliers.estimate, outliers.outliers)) console.log(line);
    }
    // the same PBIs' implementation Tasks by the model pair they ran under (`model-pairs.ts`); the rows only count the PBIs with an implementation Task
    let byModelPair: { rows: PairRow[]; diffs: string[] } | null = null;
    if (db) {
      const tasksOf = new Map<number, PairTask[]>();
      for (const t of implementTasksOf(db, workspaces, pbis.map((p) => p.number))) tasksOf.set(t.pbi, [...(tasksOf.get(t.pbi) ?? []), t]);
      const pairPbis: PairPbi[] = pbis.flatMap((p) => tasksOf.has(p.number) ? [{ number: p.number, storyPoints: p.storyPoints, tasks: tasksOf.get(p.number)!, implementMs: times.get(p.number)?.implementMs ?? 0, prs: p.prs }] : []);
      const rows = actualsByModelPair(pairPbis, reverted);
      byModelPair = { rows, diffs: pairDiffs(rows) };
      console.log(`\n組ごと（指揮するモデル / Task ごとの実装を任せたモデル）。違いは同じ SP の組どうし`);
      for (const line of pairTable(rows)) console.log(line);
      for (const line of byModelPair.diffs) console.log(line);
    } else console.log("\n組ごとの表: DB が無いので読めない");
    // the same PBIs by the way they were worked: a bundle Task's cost and PRs count once however many PBIs it took
    const byProc = byProcess(pbis, mergedPrs, reverted);
    console.log("\n型\tPBI\tSP\t着手→main p50\t着手→閉じる p50\t額\t額/SP\tレビュー往復 p50\t後退（戻した PR / PR）");
    for (const r of byProc) {
      const perSp = r.costPerSp === null ? "不明" : `$${r.costPerSp.toFixed(2)}`;
      console.log(`${r.process ?? "不明"}${r.few ? "（少ない）" : ""}\t${r.pbis}\t${r.storyPoints}\t${dur(r.toMainP50)}\t${dur(r.toCloseP50)}\t${r.costUsd === null ? "不明" : `$${r.costUsd.toFixed(2)}`}\t${perSp}\t${r.reviewsP50 ?? "不明"}\t${r.revertedPrs === null ? "不明" : `${r.revertedPrs}（${r.prs}）`}`);
    }
    // the review rounds of the same period: a failure here is one line, never the exit code
    let reviews: { rows: TableRow[]; candidates: Candidate[] } | null = null;
    try {
      if (!repo) throw new Error("GitHub のリポジトリが無い");
      const { rows, since } = await readTable(days, repo, now, spawnRun, {}, arg("--repo") === undefined ? extraReviewerOf(cwd) : null);
      reviews = { rows, candidates: reviewCandidates(rows) };
      console.log(`\n${formatSince(since)}`);
      for (const line of formatRounds(rows)) console.log(line);
      for (const line of formatCandidates(reviews.candidates)) console.log(line);
    } catch (e) {
      console.log(`\nレビューと再チェック: 読めなかった（${(e as Error).message.split("\n")[0]}）`);
    }
    const json = arg("--json");
    if (json) writeFileSync(json, JSON.stringify({ repo: name, days, cutPbis, stages: sum.stages, bottleneck: sum.bottleneck, closed: sum.closed, storyPoints: sum.storyPoints, pbis, bySp, baselines, byProcess: byProc, byModelPair, weeks, reviews, within: outliers?.estimate.within ?? null, judged: outliers?.estimate.judged ?? null, outliers: outliers?.outliers ?? null }, null, 2));
    return 0;
  } catch (e) {
    if (!(e instanceof FlowError)) throw e;
    console.error(e.message);
    return 1;
  } finally {
    db?.close();
  }
}

if (import.meta.main) process.exit(await main());
