/**
 * Merges a local change: `bun scripts/local-merge.ts <n> [--allow-large]`, in the checkout the change's branches
 * are in, with BACKLOG_URL and BACKLOG_WORKSPACE (the app's Task has them). The change is judged again here by
 * merge-gate's rules (`readChange` + `judge`: what moved since the judgement is caught), and only a merge verdict merges.
 * The merge is GitHub's Rebase and merge: the branch's commits rebased one by one onto the base's tip (no merge commit,
 * author dates kept) in a throwaway worktree under ~/.cache. Where it lands:
 * - a workspace that keeps its changes itself by design (no service behind its Issues): the base branch is
 *   fast-forwarded, in the worktree that has it checked out when there is one — that checkout is where its code lives;
 * - a workspace whose Issues are GitHub's (the change stands in for a pull request while GitHub cannot be used): on the
 *   base's landing ref (packages/core/src/landing.ts), never on the branch — no work tree is touched, so the main work tree
 *   a daemon may be running from does not move; it is updated by `ops-kit pull-main` after forge-resync, as after any
 *   merge. Such a change is merged only while the app still sees GitHub out of use (`GET /api/backlog/outage`): once
 *   GitHub answers, the work goes on as a pull request.
 * Then the branch is deleted (only at the judged head), the merge is recorded on the change (`[local-merge] merged <tip>
 * base=<base>`: forge-resync sends only commits such a record names) and the change closed with its merge commit. The
 * Tasks it closes (`Closes #n`, `Backlog-Task: n`, the branch `sb/<n>-`) are closed with their Status Done — at once
 * where the workspace keeps its changes itself; in a GitHub workspace by `forge-resync.ts --report`, once GitHub's main
 * has the commits (a Task is not Done on GitHub before its code is there).
 * A conflict, a stop, a dirty worktree of the base or a base that moved changes nothing (exit 1). Once the merge landed,
 * a failure of the app is said with what is left (exit 1); it is not taken back. No gh; the only fetch is of origin's base when
 * it moved on (the setting below), so a screen that reads the remote-tracking ref says so.
 * A change the workspace's setting `localChanges` keeps here (the setting is on: `changesInApp` in the app) is not merged
 * while origin's base is ahead of the base judged (`git ls-remote origin refs/heads/<base>`; an answer that is not an ancestor
 * of the judged base, a missing object included, stops it with both shas, nothing changed; no answer goes on). The outage is
 * not asked for it: GitHub is not in the way of a change kept here. Its Tasks are closed at once, not by forge-resync. After the
 * record, the base is sent to origin: `pushMain` runs `git push origin <tip>:refs/heads/<base>`, a fast-forward only, never a
 * force form. A rejected push says origin moved on (exit 1; the merge stays), another failure says what is unsent (exit 3).
 * On success the work branch is deleted from origin when it still has the judged head. `--push [--base main]` sends the local
 * merges that origin lacks (`landedTip`) the same way; nothing to send exits 0, a workspace without the setting exits 2.
 * Where a GitHub workspace's merge lands is as above (the landing ref): the setting only sends it.
 * `<n> --record <tip> --reviewed <head>` (both 40 hex) only writes that record again, for a merge that landed but whose record
 * the app refused: no judgement, no rebase, no base move, no branch deleted. It writes only while the change is still open
 * and `tip` is on the base (its landing ref where the merge lands there); otherwise it exits 1 and writes nothing.
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { appKey, client, readRecords, runBacklog, type Detail } from "../ops-kit/src/backlog-client.ts";
import { newestCiRecord, sh } from "./local-ci.ts";
import { isSha } from "./merge-gate-records.ts";
import { appJobs, appRecords, judge, readChange, readChangeDetail, readChangeRecords, requestGate } from "./merge-gate.ts";
import type { StoredRecords } from "../ops-kit/src/backlog-client.ts";
import { linkedIssues } from "./task-paths.ts";
import { landedTip, landingRef } from "../packages/core/src/landing.ts";

const USAGE = "usage: bun scripts/local-merge.ts <n> [--allow-large] | bun scripts/local-merge.ts <n> --record <tip> --reviewed <head> | bun scripts/local-merge.ts --push [--base main]";
const BACKLOG_TASK = /^Backlog-Task: (\d+)\s*$/gm;
/** The record local-merge leaves on a change it merged: the commits `base..tip` are that change's, as judged. */
export const LOCAL_MERGE = /^\[local-merge\] merged ([0-9a-f]{40}) base=([0-9a-f]{40})\b/;
export const localMergeMark = (tip: string, base: string) => `[local-merge] merged ${tip} base=${base}`;
/** The identity the rebase commits as (local-ci's): the clone's settings do not decide it; the author stays the commit's. */
const IDENTITY = ["-c", "user.name=local-merge", "-c", "user.email=local-merge@localhost", "-c", "commit.gpgSign=false"];

export interface MergeOpts {
  env: Record<string, string | undefined>;
  fetch?: (url: string, init?: RequestInit) => Promise<Response>;
  /** Where the throwaway worktree goes (~/.cache; tests give their own). */
  cache?: string;
  log?: (s: string) => void;
  err?: (s: string) => void;
  now?: () => Date;
}

/** The Issues a change closes: its body's `Closes #n` and `Backlog-Task: n`, and its branch `sb/<n>-`; not itself. */
export function closedBy(n: number, body: string, head: string): number[] {
  const all = [...linkedIssues({ body, headRefName: head }), ...[...body.matchAll(BACKLOG_TASK)].map((m) => Number(m[1]))];
  return [...new Set(all)].filter((x) => x !== n).sort((a, b) => a - b);
}

/** The worktree that has `branch` checked out, or undefined (`git worktree list --porcelain`). */
export async function worktreeOf(root: string, branch: string): Promise<string | undefined> {
  let path: string | undefined;
  for (const line of (await sh(["git", "-C", root, "worktree", "list", "--porcelain"])).split("\n")) {
    if (line.startsWith("worktree ")) path = line.slice("worktree ".length);
    else if (line === `branch refs/heads/${branch}`) return path;
  }
  return undefined;
}

/** git (or any command) in `cwd` with no prompt: no answer is a failure, nothing waits for a login. */
async function run(cwd: string, cmd: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const p = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe", env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, stdout, stderr };
}

/** Whether `a` is an ancestor of `b` (or the same). A commit git does not have counts as not one. */
async function isAncestor(root: string, a: string, b: string): Promise<boolean> {
  return (await run(root, ["git", "merge-base", "--is-ancestor", a, b])).code === 0;
}

/** The sha of `refs/heads/<branch>` on origin (`git ls-remote`, nothing fetched): null when origin gives no answer or no such branch. */
export async function remoteTip(root: string, branch: string): Promise<string | null> {
  const r = await run(root, ["git", "ls-remote", "origin", `refs/heads/${branch}`]);
  const sha = r.code === 0 ? (r.stdout.trim().split(/\s+/)[0] ?? "") : "";
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null;
}

/**
 * What `pushMain` did: `sent`, `same` (origin has it already, or is ahead of it: nothing to send), `moved` (origin's base is
 * not behind `tip`: `remote` is its sha, or null when unknown), `unjudged` (a commit origin lacks is no recorded local
 * merge's: nothing is pushed; `commits` are `<short> <subject>`), or `failed` with git's first line.
 */
export type PushMain = { result: "sent" } | { result: "same" } | { result: "moved"; remote: string | null } | { result: "unjudged"; commits: string[] } | { result: "failed"; reason: string };

/**
 * Marks reported the merged changes into `base` of the workspace that origin's `base` now has (`tip` and its ancestors): on the setting path
 * `reportedAt` says the merge is on origin. Until then the app's list keeps the change past its newest 10 closed, so the
 * record check of a later push still finds it. Returns what could not be written.
 */
async function markSent(root: string, api: ReturnType<typeof client>, workspace: string, base: string, tip: string): Promise<string[]> {
  const { listChanges } = await import("./forge-resync.ts");
  const left: string[] = [];
  try {
    for (const c of await listChanges(api, workspace)) {
      if (!c.mergeCommit || c.reportedAt !== null || c.base !== base || !(await isAncestor(root, c.mergeCommit, tip))) continue;
      await api("PATCH", `/${c.number}?change=1`, { workspaceId: workspace, change: { reportedAt: new Date().toISOString() } }).catch((e: Error) => left.push(`変更 #${c.number} を送った印（${e.message.split("\n")[0]}）`));
    }
  } catch (e) {
    left.push(`送った変更の印（${(e as Error).message.split("\n")[0]}）`);
  }
  return left;
}

/**
 * The commits between origin's `remote` and `tip` that no `[local-merge]` record covers (forge-resync's `verifyLocal` over
 * the app's records): a commit made on the base by hand, which no gate judged, is never sent. Null = every one is a recorded merge's.
 * Imported when it runs: forge-resync imports this file.
 */
async function unjudgedCommits(root: string, remote: string, tip: string, app: { env: Record<string, string | undefined>; fetch?: MergeOpts["fetch"] }): Promise<string[] | null> {
  const { mergedRanges, spawn, verifyLocal } = await import("./forge-resync.ts");
  const v = await verifyLocal(spawn, root, tip, remote, await mergedRanges(root, app.env, app.fetch));
  return v.ok ? null : v.commits;
}

/**
 * Sends `tip` to origin's `refs/heads/<base>`, a fast-forward only: origin's sha must be an ancestor of `tip` (else origin moved
 * on, and nothing is pushed), and the push has no force form, so git refuses one that is not a fast-forward too.
 */
export async function pushMain(root: string, base: string, tip: string, app: { env: Record<string, string | undefined>; fetch?: MergeOpts["fetch"] }): Promise<PushMain> {
  const remote = await remoteTip(root, base);
  if (remote === tip || (remote && (await isAncestor(root, tip, remote)))) return { result: "same" };
  if (remote && !(await isAncestor(root, remote, tip))) return moved(root, base, remote);
  // what is sent is only what a gate judged: origin's sha is needed to say which commits those are
  if (!remote) return { result: "failed", reason: `origin の ${base} を読めない（届かないか、枝が無い）` };
  let stray: string[] | null;
  try {
    stray = await unjudgedCommits(root, remote, tip, app);
  } catch (e) {
    return { result: "failed", reason: `マージの記録を読めない: ${(e as Error).message.split("\n")[0]}` };
  }
  if (stray) return { result: "unjudged", commits: stray };
  const pushed = await run(root, ["git", "push", "origin", `${tip}:refs/heads/${base}`]);
  if (pushed.code === 0) return { result: "sent" };
  // only git's own refusal of a push that is not a fast-forward; a hook's or a rule's `[remote rejected]` is a failure with its reason
  if (/\((non-fast-forward|fetch first)\)/.test(pushed.stderr)) return moved(root, base, await remoteTip(root, base));
  return { result: "failed", reason: pushed.stderr.trim().split("\n")[0] || `git push が exit ${pushed.code}` };
}

/**
 * Origin moved on: its `base` is fetched into `refs/remotes/origin/<base>` (best effort), so what reads that ref without asking
 * origin (the Backlog's unsent line) says it moved, not that the next merge will send.
 */
async function moved(root: string, base: string, remote: string | null): Promise<PushMain> {
  await fetchBase(root, base);
  return { result: "moved", remote };
}

/** Origin's `base` into `refs/remotes/origin/<base>`, best effort (a failure leaves the ref as it was). */
async function fetchBase(root: string, base: string): Promise<void> {
  await run(root, ["git", "fetch", "-q", "origin", `+refs/heads/${base}:refs/remotes/origin/${base}`]);
}

/** How many commits `tip` has that origin's `base` does not, for the message: origin's sha when it answers, else the last known one; `?` when neither is known. */
async function unsentCount(root: string, base: string, tip: string): Promise<string> {
  const from = (await remoteTip(root, base)) ?? (await run(root, ["git", "rev-parse", "-q", "--verify", `refs/remotes/origin/${base}`])).stdout.trim();
  if (!/^[0-9a-f]{40}$/.test(from)) return "?";
  const count = await run(root, ["git", "rev-list", "--count", tip, `^${from}`]);
  return count.code === 0 ? count.stdout.trim() : "?";
}

/**
 * Moves `branch` of the repository at `root` from `expected` to `to` (forge-resync moves main the same way). The
 * worktree that has it checked out, if any, is fast-forwarded only when it is clean and still at `expected`; with none, the
 * ref is updated only from `expected`. A branch that moved since is not overwritten: it throws, and nothing changed.
 */
export async function advanceBranch(root: string, branch: string, to: string, expected: string): Promise<void> {
  const tree = await worktreeOf(root, branch);
  if (!tree) {
    await sh(["git", "-C", root, "update-ref", `refs/heads/${branch}`, to, expected]);
    return;
  }
  if ((await sh(["git", "-C", tree, "status", "--porcelain", "--untracked-files=no"])).trim()) throw new Error(`${branch} を checkout している作業ツリー（${tree}）に未コミットの変更がある`);
  const now = (await sh(["git", "-C", tree, "rev-parse", "HEAD"])).trim();
  if (now !== expected) throw new Error(`${branch} が判定の後に動いた（${expected.slice(0, 7)} → ${now.slice(0, 7)}）`);
  await sh(["git", "-C", tree, "merge", "-q", "--ff-only", to]);
}

/**
 * Lands a merge of `branch` on its landing ref (landing.ts) without touching any work tree: `from` is what `landedTip`
 * read when the base was judged. The ref is written only from the value it had then (none: it must not exist), so two
 * merges at once do not both land.
 */
export async function landOn(root: string, branch: string, to: string, from: { landing: string | null }): Promise<void> {
  await sh(["git", "-C", root, "update-ref", landingRef(branch), to, from.landing ?? "0".repeat(40)]);
}

/** What `recordMerge` writes about a merge that landed: `base` is the tip it was rebased onto, `head` the head that was judged. */
interface MergeRecord {
  n: number;
  workspace: string;
  tip: string;
  base: string;
  head: string;
  mergedAt: string;
  apart: boolean;
  /** the workspace keeps the change itself (`localChanges`): its merge goes to origin here, so nothing is left for forge-resync */
  localChanges: boolean;
  detail: { issue: { body: string } };
  headName: string;
  log: (s: string) => void;
  /** the mark is on the change already (a record retried after only the PATCH was refused) */
  marked?: boolean;
}

/** Records a landed merge on its change (the mark, the closed state) and closes the Tasks it closes; returns what could not be written. */
async function recordMerge(api: ReturnType<typeof client>, r: MergeRecord): Promise<string[]> {
  const { n, workspace, tip, base, head, mergedAt, apart, localChanges, detail, headName, log, marked } = r;
  const left: string[] = [];
  try {
    // which commits are this change's: forge-resync sends the local merges only when every commit is named by such a record
    if (!marked) await api("POST", `/${n}/comment?change=1`, { workspaceId: workspace, text: localMergeMark(tip, base) });
    await api("PATCH", `/${n}?change=1`, { workspaceId: workspace, state: "CLOSED", change: { mergeCommit: tip, mergedAt, reviewedHead: head } });
  } catch (e) {
    // without this record forge-resync stops at this commit (it sends only recorded merges) and says what the person can do
    left.push(`変更 #${n} をマージ済みにする（${(e as Error).message}）。デーモンを昇格してから bun scripts/local-merge.ts ${n} --record ${tip} --reviewed ${head} で記録だけやり直せる。記録が無いと bun scripts/forge-resync.ts はこのコミットで止まる（止まったときの出力に、利用者が端末で実行する --adopt-landing ${tip} / --drop-landing ${tip} が出る）`);
  }
  // in a GitHub workspace the Tasks are closed once GitHub's main has the commits (forge-resync.ts --report): a close
  // kept here would be sent as soon as GitHub is back, before the code
  if (apart && !localChanges) log(`閉じる Task（${closedBy(0, detail.issue.body, headName).map((t) => `#${t}`).join(", ") || "無し"}）は、GitHub の main に入ってから forge-resync.ts --report が閉じる`);
  for (const t of apart && !localChanges ? [] : closedBy(n, detail.issue.body, headName)) {
    try {
      // its Status with it: a closed Task left In review on the board reads as not done
      await api("PATCH", `/${t}`, { workspaceId: workspace, state: "CLOSED", fields: { Status: "Done" } });
      log(`#${t} を閉じた`);
    } catch (e) {
      left.push(`#${t} を閉じる（${(e as Error).message}）`);
    }
  }
  return left;
}

/** Whether `base..tip` holds the commits of `head` (since it left `base`'s line) and no others, compared by patch (a rebase changes the ids). A commit git cannot read counts as not the same. */
async function sameCommits(root: string, base: string, tip: string, head: string): Promise<boolean> {
  try {
    const at = ["git", "-C", root];
    const from = (await sh([...at, "merge-base", base, head])).trim();
    const extra = (out: string) => out.split("\n").some((l) => l.startsWith("+ "));
    // a commit of tip that head does not have, and a commit of head that tip does not have
    return !extra(await sh([...at, "cherry", head, tip, base])) && !extra(await sh([...at, "cherry", tip, head, from]));
  } catch {
    return false;
  }
}

/**
 * `--record`: writes the record of a merge that landed but was not recorded. The change must still be open and `tip` on the
 * base (the landing ref where merges land there); the base it was rebased onto is the one its `[local-ci] pass` for `head`
 * names (the judgement only passes at the base's tip). Anything else: exit 1, nothing written.
 */
async function recordOnly(n: number, r: { tip: string; head: string }, cwd: string, o: MergeOpts, log: (s: string) => void, err: (s: string) => void): Promise<number> {
  const stop = (why: string) => (err(`${why}。何も書いていない`), 1);
  let root: string;
  let detail: Detail;
  let apart: boolean;
  try {
    root = (await sh(["git", "-C", cwd, "rev-parse", "--show-toplevel"])).trim();
    const out: string[] = [];
    const code = await runBacklog(["view", String(n), "--change", "--json"], o.env, { out: (s) => out.push(s), err: (s) => out.push(s) }, { fetch: o.fetch, cwd });
    if (code !== 0) throw new Error(`#${n} を読めない: ${out.join(" ").trim() || `exit ${code}`}`);
    detail = JSON.parse(out.join("\n")) as Detail;
    apart = (await readChangeRecords(detail as Parameters<typeof readChangeRecords>[0], o.env, o.fetch)).service !== "switchboard";
  } catch (e) {
    err(`判定できなかった: ${(e as Error).message}`);
    return 2;
  }
  const change = detail.issue.change;
  const workspace = detail.workspaceId;
  if (!change || !workspace) return stop(`#${n} は変更ではないか、workspace が分からない`);
  if (detail.issue.state !== "OPEN") return stop(`変更 #${n} は開いていない（もう記録されている）`);
  const landed = landedTip(root, change.base);
  const onBase = landed ? await sh(["git", "-C", root, "merge-base", "--is-ancestor", r.tip, landed.sha]).then(() => true, () => false) : false;
  if (!onBase) return stop(`${r.tip.slice(0, 7)} は ${change.base} に入っていない`);
  // the base the newest recorded local CI run of this change passed against, when it ran at the head the record names
  let ci: ReturnType<typeof newestCiRecord>;
  try {
    ci = newestCiRecord((await appJobs(o.env, o.fetch)(`local:${workspace}`, [n])).filter((j) => j.pr === n));
  } catch (e) {
    err(`判定できなかった: ${(e as Error).message}`);
    return 2;
  }
  const judged = ci?.outcome === "pass" && ci.head === r.head && isSha(ci.base) ? ci.base : undefined;
  if (!judged || !(await sh(["git", "-C", root, "merge-base", "--is-ancestor", judged, r.tip]).then(() => true, () => false))) return stop(`${r.head.slice(0, 7)} の判定（local-ci の pass の記録）が無いか、その base が ${r.tip.slice(0, 7)} の祖先でない`);
  // the record names judged..tip as this change's commits, and forge-resync sends what a record names: they must be the
  // judged head's commits and nothing else (a commit that landed after it waits for the person's --adopt-landing)
  if (!(await sameCommits(root, judged, r.tip, r.head))) return stop(`${judged.slice(0, 7)}..${r.tip.slice(0, 7)} の中身が判定した ${r.head.slice(0, 7)} のコミットと同じでない`);
  const api = client(o.env, o.fetch ?? fetch);
  // when the base moved, not when the record was written again: the rebased tip's committer date
  const mergedAt = new Date((await sh(["git", "-C", root, "log", "-1", "--format=%cI", r.tip])).trim()).toISOString();
  const marked = detail.comments.some((c) => c.body.trim() === localMergeMark(r.tip, judged).trim());
  const left = await recordMerge(api, { n, workspace, tip: r.tip, base: judged, head: r.head, mergedAt, apart, localChanges: detail.localChanges === true, detail, headName: change.head, log, marked });
  if (left.length) {
    err(`記録が残った: ${left.join(" / ")}`);
    return 1;
  }
  log(`変更 #${n} の記録を書いた（${r.tip}）`);
  return 0;
}

/**
 * `--push [--base main]`: sends the local merges origin lacks (`landedTip`: what the merges of this workspace landed on) the same
 * way a merge does (`pushMain`). Only a workspace that keeps its changes by the setting `localChanges`. 0 = sent or nothing to
 * send / 1 = origin moved on (nothing pushed) / 2 = not run (the setting is off, no base, the app not reached) / 3 = not sent.
 */
async function pushLanded(rest: string[], cwd: string, o: MergeOpts, log: (s: string) => void, err: (s: string) => void): Promise<number> {
  const base = rest.length === 0 ? "main" : rest.length === 2 && rest[0] === "--base" ? rest[1]! : undefined;
  if (!base) return err(USAGE), 2;
  let root: string;
  let workspaceId: string;
  let on: boolean;
  try {
    root = (await run(cwd, ["git", "rev-parse", "--show-toplevel"])).stdout.trim();
    workspaceId = o.env.BACKLOG_WORKSPACE ?? "";
    if (!workspaceId) throw new Error("BACKLOG_WORKSPACE が無い（アプリの Task の中で実行する）");
    const appBase = (o.env.BACKLOG_URL ?? "").replace(/\/api\/backlog\/?$/, "");
    const res = await (o.fetch ?? fetch)(`${appBase}/api/workspaces`, { headers: { authorization: `Bearer ${appKey(o.env)}` } });
    const list = (await res.json()) as Array<{ id: string; path?: string; localChanges?: boolean }>;
    if (!res.ok || !Array.isArray(list)) throw new Error(`アプリの答え ${res.status}`);
    const ws = list.find((w) => w.id === workspaceId);
    on = ws?.localChanges === true;
    // the setting is that workspace's: only its repository (its checkout or a worktree of it) is sent
    const common = async (dir: string) => (await run(dir, ["git", "rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout.trim();
    if (on && (!ws?.path || (await common(ws.path)) !== (await common(root)))) throw new Error(`ここ（${root}）は Workspace ${workspaceId} のリポジトリではない`);
  } catch (e) {
    err(`判定できなかった: ${(e as Error).message}。何も送っていない`);
    return 2;
  }
  if (!on) return err("この Workspace は変更をアプリに持っていない（設定「変更の道」がオフ）。local-merge.ts --push は送らない"), 2;
  const landed = landedTip(root, base);
  if (!landed) return err(`${base} が無い。何も送っていない`), 2;
  const sent = await pushMain(root, base, landed.sha, o);
  if (sent.result === "unjudged") return err(`${base} に判定を通っていないコミットがある（${sent.commits.join(" / ")}）。送らない`), 1;
  if (sent.result === "same" || sent.result === "sent") {
    log(sent.result === "same" ? `未送信なし（origin の ${base} は ${landed.sha} まで届いている）` : `origin の ${base} に送った ${landed.sha}`);
    const left = await markSent(root, client(o.env, o.fetch ?? fetch), workspaceId, base, landed.sha);
    if (left.length) return err(`送った。印の更新が残った: ${left.join(" / ")}`), 1;
    return 0;
  }
  if (sent.result === "moved") return err(`origin の ${base} が外で進んだ（origin ${sent.remote ?? "?"} / このマシン ${landed.sha}）。上書きしない`), 1;
  err(`未送信 ${await unsentCount(root, base, landed.sha)} コミット（${sent.reason}）。次のマージか bun scripts/local-merge.ts --push で送る`);
  return 3;
}

/** The command: 0 = merged and every state written / 1 = stopped (nothing changed), or the app's update failed after the merge / 2 = not judged. */
export async function main(args: string[], cwd: string, o: MergeOpts): Promise<number> {
  const log = o.log ?? console.log;
  const err = o.err ?? console.error;
  if (args[0] === "--push") return pushLanded(args.slice(1), cwd, o, log, err);
  const n = Number(args[0]);
  const rest = args.slice(1);
  const record = rest[0] === "--record" && rest[2] === "--reviewed" && rest.length === 4 && rest.slice(1).every((a, i) => i % 2 === 1 || /^[0-9a-f]{40}$/.test(a)) ? { tip: rest[1]!, head: rest[3]! } : undefined;
  if (!/^\d+$/.test(args[0] ?? "") || (!record && rest.some((a) => a !== "--allow-large"))) {
    err(USAGE);
    return 2;
  }
  if (record) return recordOnly(n, record, cwd, o, log, err);
  let root: string;
  let detail: Awaited<ReturnType<typeof readChangeDetail>>;
  let facts: Awaited<ReturnType<typeof readChange>> | undefined;
  let records: StoredRecords;
  try {
    root = (await sh(["git", "-C", cwd, "rev-parse", "--show-toplevel"])).trim();
    detail = await readChangeDetail(n, o.env, { fetch: o.fetch, cwd });
    records = await readChangeRecords(detail, o.env, o.fetch);
    // in a Task the judgement is not made from the Task's own environment (the address of the records is its to name): the app's gate job makes it, below
    if (!o.env.SWITCHBOARD_TASK_ID) facts = await readChange(detail, root, records, appRecords(o.env, o.fetch));
  } catch (e) {
    err(`判定できなかった: ${(e as Error).message}`);
    return 2;
  }
  if (o.env.SWITCHBOARD_TASK_ID) {
    // the app's copy of the gate judges the change (`--change`; the merge below is this script's, a git operation): only its merge verdict at the head read here goes on
    const judged: { head?: string | null } = {};
    const code = await requestGate(["--change", String(n), ...(args.includes("--allow-large") ? ["--allow-large"] : [])], o.env, cwd, log, err, { fetch: o.fetch, judged });
    if (code !== 0) return code;
    if (judged.head !== detail.changeRefs?.head) {
      err(`アプリが判定した head（${judged.head?.slice(0, 7) ?? "なし"}）と今の枝の先（${detail.changeRefs?.head?.slice(0, 7) ?? "なし"}）が違う。何も変えていない（判定し直す）`);
      return 1;
    }
  } else {
    const j = judge(facts!, { allowLarge: args.includes("--allow-large") });
    log(JSON.stringify(j, null, 2));
    if (j.verdict !== "merge") return 1;
  }
  // a workspace whose Issues are a service's numbers its changes apart: the change's own number may be a Task's there
  const apart = records.service !== "switchboard";

  const git = (...a: string[]) => sh(["git", "-C", root, ...a]);
  // the setting keeps the change here (`localChanges`): the origin is then what the merge goes to, and GitHub is not asked
  const { head: headName, base: baseName } = detail.issue.change;
  const { head, base } = detail.changeRefs as { head: string; base: string };
  const workspace = detail.workspaceId;
  if (!workspace) {
    err(`判定できなかった: #${n} の workspace が分からない（アプリの答えに workspaceId が無い）`);
    return 2;
  }
  const api = client(o.env, o.fetch ?? fetch);
  // a change that stands in for a pull request is merged here only while GitHub cannot be used, as the app sees it now
  if (apart && !detail.localChanges) {
    let outage: { unusable?: boolean; detail?: string; reason?: string };
    try {
      outage = (await api("GET", `/outage?workspaceId=${encodeURIComponent(workspace)}`)) as typeof outage;
    } catch (e) {
      err(`判定できなかった: GitHub が使えないかをアプリに確かめられない（${(e as Error).message}）`);
      return 2;
    }
    if (outage.unusable !== true) {
      err(outage.reason === "usable"
        ? "GitHub は使えます（アプリが今確かめた）。ローカルではマージしない。何も変えていない。forge-resync.ts でローカルのマージを送り、この枝は PR で進める"
        : `GitHub が一時的に使えないとは確かめられない（${outage.detail ?? "理由なし"}）。ローカルではマージしない。何も変えていない。止まって利用者に報告する`);
      return 1;
    }
  }
  // the tip the change was judged on must still be where local work is based (the branch, or its landing ref)
  const landed = landedTip(root, baseName);
  if (!landed || landed.sha !== base) {
    err(`${baseName} が判定の後に動いた（${base.slice(0, 7)} → ${landed?.sha.slice(0, 7) ?? "無し"}）。何も変えていない（判定し直す）`);
    return 1;
  }
  // a GitHub workspace's merge never moves a work tree; one that keeps its changes itself moves its branch, unless its
  // merges already wait on the landing ref (forge-resync put a merge of GitHub's main there)
  const toLanding = apart || landed.ref === landingRef(baseName);
  const baseTree = toLanding ? undefined : await worktreeOf(root, baseName);
  if (baseTree && (await sh(["git", "-C", baseTree, "status", "--porcelain", "--untracked-files=no"])).trim()) {
    err(`${baseName} を checkout している作業ツリー（${baseTree}）に未コミットの変更がある。何も変えていない`);
    return 1;
  }
  // the setting: origin's base must not be ahead of the base judged (what would be overwritten, were the push forced)
  if (detail.localChanges) {
    const remote = await remoteTip(root, baseName);
    if (remote && !(await isAncestor(root, remote, base))) {
      await fetchBase(root, baseName);
      err(`origin の ${baseName} が外で進んだ（origin ${remote} / このマシン ${base}）。上書きしない`);
      err("何も変えていない（origin に入っているコミットを取り込んでから判定し直す）");
      return 1;
    }
  }

  // the rebase, apart from every worktree of the person's
  const cache = o.cache ?? join(homedir(), ".cache");
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, `switchboard.local-merge-${workspace.replace(/[^\w.-]/g, "_")}-${n}.`));
  let tip: string;
  try {
    const added = await git("worktree", "add", "-q", "--detach", dir, head).then(() => true, (e: unknown) => (err(`作業用の worktree を作れない（${(e as Error).message.split("\n")[0]}）。何も変えていない`), false));
    if (!added) return 1;
    const rebased = await sh(["git", "-C", dir, ...IDENTITY, "rebase", "-q", base]).then(() => true, () => false);
    if (!rebased) {
      await sh(["git", "-C", dir, "rebase", "--abort"]).catch(() => undefined);
      err(`${headName} を ${baseName}（${base.slice(0, 7)}）の上に rebase できない（衝突）。何も変えていない`);
      return 1;
    }
    tip = (await sh(["git", "-C", dir, "rev-parse", "HEAD"])).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await git("worktree", "prune").catch(() => undefined);
  }

  // the base to the new tip: only from the base that was judged (one that moved since is not overwritten)
  try {
    if (toLanding) await landOn(root, baseName, tip, landed);
    else await advanceBranch(root, baseName, tip, base);
  } catch (e) {
    err(`${baseName} を進められない: ${(e as Error).message.split("\n")[0]}。何も変えていない（判定し直す）`);
    return 1;
  }
  log(`${baseName}: ${base.slice(0, 7)} → ${tip.slice(0, 7)}（${headName} のコミットを rebase で並べた）`);
  if (toLanding) log(`${landingRef(baseName)} に置いた。枝 ${baseName} とその作業ツリーは動かしていない（${detail.localChanges ? "origin へはこのあと送る" : "GitHub へは forge-resync.ts"}、作業ツリーはそのあと ops-kit pull-main）`);

  // from here the base has moved: what fails is said with what is left, and the base stays
  const left: string[] = [];
  try {
    // only the judged head: a commit made on the branch since stays on it, and so does its checkout (said, not lost)
    const now = (await git("rev-parse", "--verify", "-q", `refs/heads/${headName}`).catch(() => "")).trim();
    if (now !== head) throw new Error(`判定の後に動いた（${head.slice(0, 7)} → ${now.slice(0, 7) || "無し"}）。枝と作業ツリーはそのまま`);
    const headTree = await worktreeOf(root, headName);
    if (headTree) await sh(["git", "-C", headTree, "switch", "-q", "--detach"]);
    await git("update-ref", "-d", `refs/heads/${headName}`, head);
  } catch (e) {
    left.push(`枝 ${headName} の削除（${(e as Error).message.split("\n")[0]}）`);
  }
  const mergedAt = (o.now ?? (() => new Date()))().toISOString();
  left.push(...(await recordMerge(api, { n, workspace, tip, base, head, mergedAt, apart, localChanges: detail.localChanges === true, detail, headName, log })));
  // the setting: the base goes to origin after the record, as a fast-forward. A refusal keeps the merge (it is said, not taken back)
  let code = 0;
  if (detail.localChanges) {
    const sent = await pushMain(root, baseName, tip, o);
    if (sent.result === "unjudged") {
      err(`${baseName} に判定を通っていないコミットがある（${sent.commits.join(" / ")}）。origin には送らない。${baseName} は ${tip.slice(0, 7)} のまま（マージは取り消していない）`);
      code = 1;
    } else if (sent.result === "moved") {
      err(`origin の ${baseName} が外で進んだ（origin ${sent.remote ?? "?"} / このマシン ${tip}）。上書きしない。${baseName} は ${tip.slice(0, 7)} のまま（マージは取り消していない）`);
      code = 1;
    } else if (sent.result === "failed") {
      err(`未送信 ${await unsentCount(root, baseName, tip)} コミット（${sent.reason}）。次のマージか bun scripts/local-merge.ts --push で送る`);
      code = 3;
    } else {
      if (sent.result === "sent") log(`origin の ${baseName} に送った ${tip}`);
      left.push(...(await markSent(root, api, workspace, baseName, tip)));
      // the work branch on origin goes once origin's base has the judged commits, only at the judged head
      if ((await remoteTip(root, headName)) === head) {
        const gone = await run(root, ["git", "push", "origin", "--delete", headName]);
        if (gone.code !== 0) left.push(`origin の枝 ${headName} の削除（${gone.stderr.trim().split("\n")[0] || `exit ${gone.code}`}）`);
      }
    }
  }
  if (left.length) {
    err(`${baseName} は入った。状態の更新が残った: ${left.join(" / ")}`);
    return 1;
  }
  log(`変更 #${n} をマージした（${tip}）`);
  return code;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2), process.cwd(), { env: process.env }));
