/**
 * `ops-kit outline file-dups`: files the raised groups of the last judged duplicates (`<state>/dups/latest.json`) as one
 * request, at most one a run, through `request`. A group whose places an open request already lists, or a request closed as
 * `not planned` lists, is left out. When those cannot all be read, nothing is filed (exit 2).
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { withBodyFile, ymd } from "./deps-check.ts";
import type { KitRun } from "./deps-check-io.ts";
import { DupOutputVerdict, type DupResult, DupSettingVerdict, raisedPairs } from "./outline-dups.ts";
import { defaultStateDir } from "./outline-run.ts";

const TITLE = "二重の検査:";
const PLACES = "- 出る所:";
/** GitHub's search answers no more than this: a list of that size, read from GitHub directly, may be cut off. */
const SEARCH_CAP = 1000;

const Group = { topic: z.string(), members: z.array(z.string().regex(/\S/)).min(1) };
const Latest = z.object({
  ref: z.string(),
  sha: z.string(),
  at: z.string(),
  results: z.array(z.discriminatedUnion("kind", [z.object({ ...Group, kind: z.literal("output"), verdict: DupOutputVerdict }), z.object({ ...Group, kind: z.literal("setting"), verdict: DupSettingVerdict })])),
  failed: z.array(z.object({ key: z.string(), reason: z.string() })),
});

/** A runner's text on one line: a line break in it could start a line that reads as another item or a heading. */
const one = (s: string) => s.replace(/\s+/g, " ").trim();
const orNone = (s: string | null) => (s === null ? "" : one(s)) || "なし";
/** What a group is known by, and the text of its `- 出る所:` line: compared as a whole, never split into names. */
const placesOf = (r: DupResult) => r.members.map(one).sort().join("・");

/** The five lines of one group: its places, what builds them, the difference, an example, the evidence. */
function itemsOf(r: DupResult): string[] {
  let builtBy: string[];
  let difference: string;
  let example: string | null;
  if (r.kind === "output") {
    builtBy = r.verdict.sources.map((s) => `${one(s.id)}: ${s.builtBy.map(one).join("、") || "なし"}`);
    // only the differences that raise the group: the others are not what there is to decide
    difference = r.verdict.differences.filter((d) => d.kind === "logic" && d.intended === null).map((d) => one(d.text)).join("／");
    example = r.verdict.example;
  } else {
    const byKey = new Map<string, string[]>();
    for (const u of r.verdict.uses) byKey.set(one(u.key), [...(byKey.get(one(u.key)) ?? []), one(u.usedBy)]);
    builtBy = [...byKey].map(([key, usedBy]) => `${key}: ${usedBy.filter(Boolean).join("、") || "なし"}`);
    difference = r.verdict.howCombined;
    example = r.verdict.surprise;
  }
  return [
    `${PLACES} ${placesOf(r)}`,
    `- 中身を決めている処理: ${orNone(builtBy.join("／"))}`,
    `- 違い: ${orNone(difference)}`,
    `- 食い違う例: ${orNone(example)}`,
    `- 根拠: ${r.verdict.evidence.map((e) => `\`${e}\``).join("、")}`,
  ];
}

export interface DupsSource {
  now: Date;
  ref: string;
  sha: string;
  /** Groups that were judged, and groups whose judgement failed. */
  checked: number;
  failed: number;
}

export function dupsBody(raised: DupResult[], source: DupsSource): { title: string; body: string } {
  const lines = ["## 要望", "", "全体像の生成で、次の組に二重が見えた。直すかを組ごとに決めたい。", ""];
  raised.forEach((r, i) => lines.push(`### ${i + 1}. ${one(r.topic)}`, "", ...itemsOf(r), ""));
  lines.push(
    "## 出典",
    "",
    "- 誰の言葉: 定期の検査",
    `- いつ: ${ymd(source.now)}`,
    "- 経路: 定期実行（ops-kit outline file-dups）",
    `- 版: ${one(source.ref)}（${one(source.sha)}）`,
    `- 確かめた組: ${source.checked}（失敗 ${source.failed}）`,
  );
  return { title: `${TITLE} ${ymd(source.now)}`, body: lines.join("\n") + "\n" };
}

const Listed = z.object({
  source: z.string().optional(),
  items: z.array(z.object({ number: z.number(), title: z.string() })),
  creates: z.array(z.object({ localId: z.string(), title: z.string() })).default([]),
  unread: z.array(z.number()).default([]),
});
const Viewed = z.object({ issue: z.object({ state: z.string(), stateReason: z.string().nullish(), body: z.string() }) });

/**
 * The places the earlier requests titled `二重の検査:` list: of the open ones (with the creates the app has not numbered
 * yet), and of those closed as `not planned`. One closed as completed is not kept: the same group found again is raised.
 * Throws when a list or a body cannot be read, or a list may not be all of it.
 */
export async function filedKeys(kit: KitRun): Promise<{ open: Set<string>; declined: Set<string> }> {
  const found = { open: new Set<string>(), declined: new Set<string>() };
  const read = async <T>(schema: z.ZodType<T>, argv: string[]): Promise<T> => {
    const r = await kit(argv);
    if (r.code !== 0) throw new Error(`${argv.slice(0, 3).join(" ")} が exit ${r.code} で終わった`);
    return schema.parse(JSON.parse(r.out));
  };
  const add = async (ref: string) => {
    const { issue } = await read(Viewed, ["backlog", "view", ref, "--json"]);
    const into = issue.state === "OPEN" ? found.open : issue.stateReason === "NOT_PLANNED" ? found.declined : null;
    for (const line of issue.body.split(/\r?\n/)) if (line.startsWith(PLACES)) into?.add(line.slice(PLACES.length).trim());
  };
  const list = async (extra: string[]) => {
    const got = await read(Listed, ["backlog", "list", ...extra, "--json", "--label", "type:request", "--search", TITLE]);
    if (got.unread.length) throw new Error(`最後の取込みで読めていない要望がある（${got.unread.map((n) => `#${n}`).join(", ")}）`);
    if (got.source === "github" && got.items.length >= SEARCH_CAP) throw new Error(`要望の一覧が ${SEARCH_CAP} 件で切れている可能性がある`);
    for (const i of got.items) if (i.title.startsWith(TITLE)) await add(String(i.number));
    return got;
  };
  const open = await list(["--fresh"]);
  for (const c of open.creates) if (c.title.startsWith(TITLE)) await add(c.localId);
  await list(["--state", "closed"]);
  return found;
}

export interface FileDupsDeps {
  stateDir: string;
  kit: KitRun;
  now: Date;
  out: (s: string) => void;
  err: (s: string) => void;
}

/** Exit 0 = one request was filed, or there is no group to raise; 2 = something could not be read, or the request failed. */
export async function fileDups({ stateDir, kit, now, out, err }: FileDupsDeps): Promise<number> {
  const path = join(stateDir, "dups", "latest.json");
  const stop = (line: string, e: unknown) => {
    err(`file-dups: ${(e as Error).message}`);
    out(line);
    return 2;
  };
  let latest: z.infer<typeof Latest>;
  try {
    latest = Latest.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (e) {
    return stop(`要望: ${path} を読めないので起票しない`, e);
  }
  // a judgement that failed is not "nothing to raise": say which, and count them on the last line
  for (const f of latest.failed) out(`確かめの失敗: ${one(f.reason)}`);
  const failures = latest.failed.length ? `。確かめの失敗 ${latest.failed.length} 件` : "";
  // the same places twice in one run are one group
  const groups = new Map<string, DupResult>();
  for (const r of raisedPairs(latest.results)) if (!groups.has(placesOf(r))) groups.set(placesOf(r), r);
  let fresh: DupResult[] = [];
  if (groups.size) {
    try {
      const { open, declined } = await filedKeys(kit);
      fresh = [...groups].filter(([key]) => !open.has(key) && !declined.has(key)).map(([, r]) => r);
    } catch (e) {
      return stop("要望: 既出を読めないので起票しない", e);
    }
  }
  if (!fresh.length) {
    out(`要望: 上げる組なし（既出 ${groups.size} 組）${failures}`);
    return 0;
  }
  const { title, body } = dupsBody(fresh, { now, ref: latest.ref, sha: latest.sha, checked: latest.results.length, failed: latest.failed.length });
  try {
    const number = await withBodyFile(body, async (file) => {
      const r = await kit(["request", title, file]);
      if (r.code !== 0) throw new Error(`request が exit ${r.code} で終わった。${r.out.trim()}`);
      return /要望を作成: (#\d+)/.exec(r.out)?.[1];
    });
    out(`要望: 起票した ${number ?? "（送信待ちで番号はまだ無い）"}${failures}`);
    return 0;
  } catch (e) {
    return stop("要望: 起票できなかった", e);
  }
}

const USAGE = "outline file-dups [--state <dir>]";

/** `ops-kit outline file-dups`. `kit` runs the kit's own `backlog` and `request`. */
export async function runFileDups(args: string[], io: { out: (s: string) => void; err: (s: string) => void }, kit: KitRun): Promise<number> {
  const [flag, dir, ...extra] = args;
  if (args.length && (flag !== "--state" || !dir || dir.startsWith("--") || extra.length)) {
    io.err(`usage: ${USAGE}`);
    return 2;
  }
  return fileDups({ stateDir: dir ? resolve(dir) : defaultStateDir(process.cwd()), kit, now: new Date(), ...io });
}
