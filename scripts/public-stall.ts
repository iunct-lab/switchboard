/**
 * The public sync standing still. The sync publishes only the newest tag that passed the tag CI
 * (`bun scripts/tag-ci.ts --latest-pass`), so a tag CI that keeps failing or never judges (recordings missing) stops the
 * public repository without anyone filing anything. What the sync publishes is a prerelease (`publicSync.prerelease`)
 * that becomes Latest only when the check before publication passes it (scripts/release-check.ts): a prerelease whose
 * check failed is named among the reasons. tag-ci's scheduled run (Switchboard itself, no --repo) calls
 * stallFollow after its own report: when a tag newer than the newest pass has stood for more than STALL_HOURS, it files
 * one request (type:request, from a scheduled check) with the reasons it can read, or comments once a day on the open
 * one. When the public repository's newest Release is not the one the request read, it says so once per Release. When
 * the stall is over by then and the request's `## 派生 PBI` names no Issue (the cause was fixed without a PBI), the run
 * comments the result and closes the request; with a derived PBI it leaves the request open (the PBI closes it). The stall is judged on the dev tags alone: the public
 * repository's tags are numbered on their own, so its newest tag says only whether something was published, not which.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { derivedPbisOf } from "../packages/core/src/backlog-item.ts";
import { findSecrets, hostAws, type HostAws } from "../ops-kit/src/secrets.ts";
import { checkResult } from "./release-check.ts";
import { failedIn, hidePaths, type FollowDeps, type TagResults } from "./tag-ci.ts";

/** The request's fixed title: an open one with it gets comments instead of a second request. */
export const STALL_TITLE = "要望: 公開の同期が進んでいない";
/** How long a tag newer than the newest pass may stand before it is a stall. */
export const STALL_HOURS = 24;
/** The tags read back for the newest pass (the walk stops at it). */
const MAX_TAGS = 50;

/**
 * A tag, as stallFollow reads it: `at` = the tag's date (ms; for a lightweight tag, which release-tag.ts makes, its
 * commit's committer date, so the 24 hours can start a little before the tag was pushed), its tag-CI result, and why
 * there is no pass.
 */
export interface StallTag { tag: string; at: number; result: "pass" | "fail" | null; reason?: string }

export type Stall =
  | { stalled: false; lastPass: string | null }
  | { stalled: true; since: number; lastPass: StallTag | null; newer: StallTag[]; publicLatest: { tag: string; at: string } | null; /** The public prereleases newer than Latest whose check failed, newest first. */ checkFailed?: string[] };

/**
 * `tags` newest first. The newest pass P is what the sync can publish; the tags newer than P wait for it. A stall is
 * the oldest of them standing for more than `hours`. No pass at all: every tag read waits.
 */
export function judgeStall(s: { now: number; tags: StallTag[]; publicLatest: { tag: string; at: string } | null }, hours = STALL_HOURS): Stall {
  const at = s.tags.findIndex((t) => t.result === "pass");
  const lastPass = at < 0 ? null : s.tags[at]!;
  const newer = at < 0 ? s.tags : s.tags.slice(0, at);
  const oldest = newer.at(-1);
  if (!oldest || s.now - oldest.at <= hours * 3600_000) return { stalled: false, lastPass: lastPass?.tag ?? null };
  return { stalled: true, since: oldest.at, lastPass, newer, publicLatest: s.publicLatest };
}

const when = (ms: number) => `${new Date(ms).toISOString().slice(0, 16)}Z`;

/** The line that names the newest pass in the request's body. */
export const LAST_PASS_LINE = "タグの CI を通った最新のタグ: ";
/** The line that names the public repository's newest Release: stallFollow reads it back to tell the public sync moved on. */
export const PUBLIC_LINE = "公開側の最新のタグ: ";
/** The first line of the closing comment: a close that failed after it is retried without saying it again. */
export const CLEARED_LINE = "止まりが解けた: 公開側の最新のタグ ";
/** The line that names a public prerelease the check before publication failed: Latest waits behind it. */
export const CHECK_FAILED_LINE = "公開前の確認が落ちた: ";

/** The reason lines: what the sync is waiting on. No host paths; with a value usable for auth, a note instead. */
export function stallDetail(j: Extract<Stall, { stalled: true }>, host: HostAws = hostAws()): string[] {
  // tag names and their times hold no secret: these lines stay, and the public one is read back to tell a publication
  const last = `${LAST_PASS_LINE}${j.lastPass ? `${j.lastPass.tag}（${when(j.lastPass.at)}）` : "なし（読んだタグに pass が無い）"}`;
  const pub = `${PUBLIC_LINE}${j.publicLatest ? `${j.publicLatest.tag}（${j.publicLatest.at}）` : "読めなかった"}`;
  const detail = [
    "それより新しいタグ（新しい順）:",
    ...j.newer.map((t) => `  ${t.tag}（${when(t.at)}）: ${t.result === "fail" ? "fail" : "判定なし"}${t.reason ? `（${hidePaths(t.reason)}）` : ""}`),
  ];
  const check = j.checkFailed?.length ? [`${CHECK_FAILED_LINE}${j.checkFailed.join("、")}（プレリリースのまま。公開側の Latest は上がらない）`] : [];
  return [last, ...(findSecrets(detail.join("\n"), host).length === 0 ? detail : ["（タグの理由に認証に使える値が含まれるので書かない。各タグの Release の `## CI` を見る）"]), pub, ...check];
}

/** The reason of a tag tag-ci did not judge for its recordings: runTag gives a note in （） when the list itself could not be read. */
export const skipReason = (missing: string[]): string => (missing[0]?.startsWith("（") ? missing.join(" ") : `録画が足りない: ${missing.join(" ")}`);

/** The request for a stall: the title is fixed, the body has what the sync is waiting on. */
export function stallRequest(j: Extract<Stall, { stalled: true }>, date = new Date().toISOString().slice(0, 10), host: HostAws = hostAws(), hours = STALL_HOURS): { title: string; body: string } {
  const body = [
    "## 要望",
    `公開の同期が ${hours} 時間を超えて進んでいない（${when(j.since)} に付いたタグから）。止まっている理由を直してほしい（この要望は直した PBI が閉じる。派生 PBI が無いまま止まりが解けて公開が進めば見張りが閉じる）。`,
    "",
    "````text",
    ...stallDetail(j, host),
    "````",
    "",
    "公開の同期はタグの CI を通った最新のタグ（`bun scripts/tag-ci.ts --latest-pass`）を公開し、公開前の確認（`scripts/release-check.ts`）を通ったものだけが Latest になる。それより新しいタグの結果は各タグの Release の `## CI`（`gh release view <タグ> --json body -q .body`）。判定なしは、タグの CI がまだ回していないか、録画が足りないなどで判定しなかったタグ。",
    "",
    "## 出典",
    "- 誰の言葉: 定期の検査",
    `- いつ: ${date}`,
    "- 経路: 公開の同期の見張り（scripts/public-stall.ts）",
    "",
    "## 添付",
    "なし",
    "",
    "## 派生 PBI",
    "",
    "## 解釈メモ",
    "- 題は固定。止まりが続けば 1 日 1 回この要望に今の理由のコメントが付き、公開側の最新の Release がこの要望の読んだものから変われば「公開が進んだ: <公開側のタグ>」とコメントが付く（止まりが解けて公開が進んだ回に、派生 PBI が無ければ見張りが結果をコメントして閉じる。派生 PBI があれば閉じない: その PBI が閉じる）",
  ].join("\n");
  return { title: STALL_TITLE, body };
}

/**
 * The `vX.Y.Z` tags of the clone at `root`, newest first, read back to the newest pass (at most MAX_TAGS). `skipped`: tags this run did not judge, and why.
 * A tag's result is the app's record of its tag CI jobs (`results`, as `--latest-pass` reads; it throws when they cannot be read); its Release gives only the words of the reason.
 */
export async function readStallTags(root: string, repo: string, sh: FollowDeps["sh"], results: TagResults, skipped: Record<string, string> = {}): Promise<StallTag[]> {
  const fmt = "%(refname:short)\t%(creatordate:unix)\t%(objectname)\t%(*objectname)";
  const lines = (await sh(["git", "-C", root, "for-each-ref", "--sort=-v:refname", `--format=${fmt}`, "refs/tags/v*"])).split("\n");
  const rows = lines.map((line) => line.split("\t")).filter(([tag]) => tag && /^v\d+\.\d+\.\d+$/.test(tag)).slice(0, MAX_TAGS);
  const recorded = await results(repo, [...new Set(rows.map(([, , object, peeled]) => peeled || object!))]);
  const out: StallTag[] = [];
  for (const [tag, unix, object, peeled] of rows as string[][]) {
    const result = recorded.get(peeled || object!) ?? null;
    // the host as tag-ci writes the Releases (github.com), so GH_HOST cannot make this read another host
    const body = await sh(["gh", "release", "view", tag!, "-R", `github.com/${repo}`, "--json", "body", "-q", ".body"]).catch(() => null);
    const reason = result === "fail"
      ? (() => { const f = body === null ? null : failedIn(body); return f ? `\`${f.step}\` が落ちた` : undefined; })()
      : result === null ? (body === null ? "Release が無いか読めない" : skipped[tag!] ?? "タグの CI の記録が無い") : undefined;
    out.push({ tag: tag!, at: Number(unix) * 1000, result, ...(reason ? { reason } : {}) });
    if (result === "pass") break;
  }
  return out;
}

/** The public repository of ops.config.json's publicSync, or null. */
export function publicTarget(root: string): string | null {
  try {
    return (JSON.parse(readFileSync(join(root, "ops.config.json"), "utf8")) as { publicSync?: { target?: string } }).publicSync?.target ?? null;
  } catch {
    return null;
  }
}

/** The public repository's newest Release that is not a prerelease (its Latest: a prerelease waiting for the check is not it), or null when it cannot be read (the body says so). */
async function readPublicLatest(target: string | null, sh: FollowDeps["sh"]): Promise<{ tag: string; at: string } | null> {
  if (!target) return null;
  const out = await sh(["gh", "release", "view", "-R", target, "--json", "tagName,publishedAt", "-q", '"\\(.tagName) \\(.publishedAt)"']).catch(() => null);
  const [tag, at] = (out ?? "").trim().split(" ");
  return tag && at ? { tag, at } : null;
}

const VERSION = /^v(\d+)\.(\d+)\.(\d+)$/;
const newerFirst = (a: string, b: string): number => {
  const [x, y] = [VERSION.exec(a)!, VERSION.exec(b)!];
  for (let i = 1; i <= 3; i++) if (x[i] !== y[i]) return Number(y[i]) - Number(x[i]);
  return 0;
};

/** A prerelease of the public repository, with its Release's body. */
export interface PublicPrerelease { tag: string; body: string }

/**
 * The public repository's prereleases newer than its Latest, newest first: what the check before publication has not
 * made Latest. Latest is the newest Release of the ten read that is not a prerelease (none among them: every
 * prerelease read waits). Drafts and tags that are not versions are left out.
 */
export async function prereleasesAfterLatest(target: string, sh: FollowDeps["sh"]): Promise<PublicPrerelease[]> {
  const list = JSON.parse(await sh(["gh", "api", `repos/${target}/releases?per_page=10`])) as Array<{ tag_name?: unknown; prerelease?: unknown; draft?: unknown; body?: unknown }>;
  const versions = list.filter((r): r is { tag_name: string; prerelease?: unknown; body?: unknown } => typeof r.tag_name === "string" && VERSION.test(r.tag_name) && r.draft !== true);
  const latest = versions.filter((r) => r.prerelease !== true).map((r) => r.tag_name).sort(newerFirst)[0];
  return versions
    .filter((r) => r.prerelease === true && (latest === undefined || newerFirst(r.tag_name, latest) < 0))
    .map((r) => ({ tag: r.tag_name, body: typeof r.body === "string" ? r.body : "" }))
    .sort((a, b) => newerFirst(a.tag, b.tag));
}

/** The check's mark on a public prerelease (`checkResult` of the tag's commit), or null when it has none. */
export async function checkMark(target: string, r: PublicPrerelease, sh: FollowDeps["sh"]): Promise<"pass" | "fail" | null> {
  const sha = (await sh(["gh", "api", `repos/${target}/commits/${r.tag}`, "-q", ".sha"])).trim();
  return checkResult(r.body, sha);
}

/** The public prereleases newer than Latest whose check failed, newest first (none also when they cannot be read). */
async function readCheckFailed(target: string | null, sh: FollowDeps["sh"]): Promise<string[]> {
  if (!target) return [];
  try {
    const failed: string[] = [];
    for (const r of await prereleasesAfterLatest(target, sh)) if ((await checkMark(target, r, sh)) === "fail") failed.push(r.tag);
    return failed;
  } catch {
    return [];
  }
}

/**
 * See the file's comment. Says only what the open request does not say yet: one comment a day while it stands still,
 * one `公開が進んだ: <tag>` per new newest pass.
 */
export async function stallFollow(
  repo: string,
  root: string,
  d: FollowDeps,
  o: { target: string | null; skipped?: Record<string, string>; now?: number; date?: string; host?: HostAws; hours?: number },
): Promise<void> {
  const now = o.now ?? Date.now();
  const date = o.date ?? new Date(now).toISOString().slice(0, 10);
  const tags = await readStallTags(root, repo, d.sh, d.results, o.skipped);
  const j = judgeStall({ now, tags, publicLatest: null }, o.hours ?? STALL_HOURS);
  const open = (await d.open()).find((r) => r.title === STALL_TITLE)?.ref ?? null;
  if (open === null && !j.stalled) return;
  const publicLatest = await readPublicLatest(o.target, d.sh);
  // a publication: the public repository's newest Release is not the first one the request read (its body, or a later
  // comment when the body could not read it). Said once per Release, whether or not a newer tag still stands. Nothing
  // read before: the one read now is written down to compare with (a publication before it is not told)
  if (open !== null && publicLatest !== null) {
    const said = (await d.text(open)).split("\n");
    const named = said.map((l) => l.trim()).find((l) => l.startsWith(PUBLIC_LINE) && !l.endsWith("読めなかった"))?.slice(PUBLIC_LINE.length).split("（")[0];
    const line = `公開が進んだ: ${publicLatest.tag}`;
    const moved = named !== undefined && named !== publicLatest.tag;
    const pass = j.stalled ? j.lastPass?.tag : j.lastPass;
    if (named === undefined) {
      await d.comment(open, `${PUBLIC_LINE}${publicLatest.tag}（${publicLatest.at}。要望を立てたときは読めなかった。この後の公開をこれと比べる）`);
      d.log(`要望 ${open}: 公開側の最新のタグを書いた`);
    } else if (moved && !j.stalled && pass && derivedPbisOf(said.join("\n")).length === 0) {
      // the stall is over (a pass read back, nothing newer standing past the hours) and the public sync moved on, whether
      // or not 公開が進んだ was told while it stood. A close that failed after its comment closes without saying it again
      const cleared = `${CLEARED_LINE}${publicLatest.tag}`;
      const told = said.some((l) => l.trim().startsWith(`${cleared}（`));
      await d.close(open, told ? null : [`${cleared}（${publicLatest.at}）`, `${LAST_PASS_LINE}${pass}`, "派生 PBI が無いので見張りが閉じた（原因は PBI を経ずに直った）"].join("\n"));
      d.log(`要望 ${open}: 止まりが解けたので閉じた`);
      return;
    } else if (moved && !said.some((l) => l.trim().startsWith(`${line}（`))) {
      await d.comment(open, `${line}（${publicLatest.at}${pass ? `、タグの CI を通った最新のタグ ${pass}` : ""}）`);
      d.log(`要望 ${open}: ${line}とコメントした`);
    }
  }
  if (!j.stalled) return;
  const stall = { ...j, publicLatest, checkFailed: await readCheckFailed(o.target, d.sh) };
  let ref = open;
  if (ref === null) {
    const r = await d.file(stallRequest(stall, date, o.host, o.hours));
    if (!("open" in r)) {
      d.log(`公開の同期が止まっている: 要望を立てた（${r.filed === null ? "番号不明" : `#${r.filed}`}）`);
      return;
    }
    ref = r.open;
  }
  // one comment a day: the day it was filed has its body
  const head = `${date} の見張り: まだ進んでいない`;
  const text = await d.text(ref);
  if (text.includes(head) || text.includes(`- いつ: ${date}`)) return;
  await d.comment(ref, [head, "", "````text", ...stallDetail(stall, o.host), "````"].join("\n"));
  d.log(`公開の同期が止まっている: 既存 ${ref} にコメントした`);
}
