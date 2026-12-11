/**
 * `ops-kit pbi-confirm lines <PBI>`: which acceptance lines of a PBI are already confirmed by machine, before the PBI is
 * closed (the check `pbi-complete` runs after its last merge). A line is confirmed only when its 検証 field names test
 * files and each one is listed in a passing local CI record of the PBI's merged PRs: `result.ci.tests`, the files that run
 * ran. A record of every test (`null`) lists no file, so it cannot tell a named test from any other path and confirms
 * nothing. Nothing here runs a test or writes the backlog (`apply` in pbi-confirm-apply.ts writes the results). Reads the app (the same key and routes as `backlog`); the kit imports nothing outside `ops-kit/src`.
 * exit 0 = every target line confirmed (or none is a target), 1 = usage, 2 = cannot tell (no app, no PBI, a record not read),
 * 3 = a target line not confirmed. `prep <PBI> --cwd <clone>` writes the confirm session's material for the lines not
 * confirmed (pbi-confirm-prep.ts). `apply <PBI> [--job <id>]` writes the confirm job's results into the PBI (pbi-confirm-apply.ts).
 */
import { client, readRecords, type StoredRecords } from "./backlog-client.ts";
import { unfencedAt } from "./ask-line.ts";
import { CODE_SPAN, POST_MERGE_KINDS, POST_MERGE_MARK } from "./lint.ts";
import { appLocation, mergeRecords } from "./merge-records.ts";
import { prepConfirm, type PrReader } from "./pbi-confirm-prep.ts";
import { runPbiConfirmApply } from "./pbi-confirm-apply.ts";
import { runPbiConfirmCount } from "./pbi-confirm-count.ts";

export const PBI_CONFIRM_USAGE = `  pbi-confirm lines <PBI> [--workspace <id>] [--json]
      PBI の受け入れ条件の行ごとに、機械的に確認済みかを出す（PBI を閉じる前の確認。確認済みの行は回し直さない）。対象は、「（利用者確認:」の行と「（マージの後:」の印の行を除くチェックボックスの行（番号は全部の行で 1 から）
      確認済み = 行の「（検証: …）」の code span が全部、PBI の子の Task を閉じたマージ済みの PR の、合格したローカル CI の記録で回ったテストのファイル（result.ci.tests に名前があること。全テストの回の記録はファイルの名前を持たないので、確認済みにしない）。検証の欄の外に「画面」「E2E」「実ランナー」「観測」の語がある行、名指しが無い行、記録が無い行は確認済みにしない
      行: <n> confirmed job#<id>… / <n> unconfirmed <わけ>
      --workspace: 読む workspace（既定は GH_REPO、無ければ BACKLOG_WORKSPACE、無ければ origin）。--json: 行ごとの結果を JSON で出す
      exit 0 = 対象の行が全部確認済み（対象が無いときも 0）、1 = 使い方の誤り、2 = 判定できない（アプリに届かない・PBI が無い・記録が読めない）、3 = 確認済みでない行がある
  pbi-confirm prep <PBI> --cwd <clone> [--workspace <id>]
      lines の判定で確認済みでない行だけを、確認のセッションに渡す材料と指示にする（<clone>/_confirm/。PR・Task の記録と、指示の prompt.md）。書いたら、次に打つ ops-kit job request review の行を出す（exit 3）。頼む行が無ければ何も書かず exit 0。--cwd は確認する clone（マージ後の main）
      exit 0 = 頼む行が無い、2 = 判定できない・--cwd がフォルダでない、3 = 材料を書いて頼む行がある
  pbi-confirm apply <PBI> [--job <id>] [--workspace <id>]
      確認の結果を PBI に反映する（閉じる前）。機械で確認済みの行と、確認の仕事（--job。省けばその PBI の最新の合格の confirm の仕事）が confirmed / met と書いた行を「- [x]」にして行末に確認の跡（job#<id>）を書き、cannot で種類（画面・E2E・実ランナー）のある行に「（マージの後: <種類>）」を付ける。unmet の行は「- [ ]」のまま、## 確認の結果 のコメントと直す Task を起票して PBI を In progress にする。対象の行の結果が揃わなければ何も書かない
      exit 0 = 対象の行が全部 - [x] で、閉じる手順へ進める、1 = unmet があった（Task を起票した）、2 = 判定できない・結果が揃わない（何も書かない）、3 = 「マージの後」の印の行か、確かめられない行が残る（閉じない）
  pbi-confirm count --since <ISO 8601 の日時（時刻つき）> [--workspace <id>] [--json]
      --since の時刻以降に閉じた PBI の確認の数を出す（閉じた数・確認の記録がある数・補った行（met・unmet）・unmet のあった PBI・cannot の行・閉じた後に未達が見つかった PBI の番号）。記録を読むだけで、書かない。--workspace と --json は他の pbi-confirm と同じ
      exit 0 = 数えた、1 = 使い方の誤り、2 = 判定できない（アプリに届かない・記録が読めない）`;

const CRITERIA = "## 到達点 / 受け入れ条件";
const FIELD = "（検証:";

export interface Target {
  /** The line's number among the criteria's checkbox lines (every line counts, the excluded ones too), from 1. */
  n: number;
  text: string;
}

/** A checkbox line of the criteria section, with its place in the body. */
export interface CriteriaRow {
  /** The line's index in the body split on LF (a CR at the end of the line is kept in the body, not here). */
  i: number;
  /** The line's number among the criteria's checkbox lines (every line counts, the excluded ones too), from 1. */
  n: number;
  /** The text after the checkbox, trailing blanks cut. */
  text: string;
  checked: boolean;
  /** The line is the person's to answer (`（利用者確認:`). */
  answer: boolean;
  /** The line carries the post-merge mark (`（マージの後:`) outside a code span. */
  post: boolean;
  /** The line the machine and the confirm session check: neither the person's answer nor a post-merge mark. */
  target: boolean;
}

/**
 * The checkbox lines of the criteria section (outside fences; the section's first one only), each with its place in the
 * body. Marks inside a code span are not read.
 */
export function criteriaRows(body: string): CriteriaRow[] {
  const out: CriteriaRow[] = [];
  let inside = false;
  let left = false;
  let n = 0;
  // the index is the line's place in the body split on LF: a copy of a criteria line inside a fence is not the line
  for (const [i, line] of unfencedAt(body)) {
    if (/^## /.test(line)) {
      left ||= inside;
      inside = !left && line.trim() === CRITERIA;
      continue;
    }
    const m = inside ? /^- \[([ xX])\] (.*)$/.exec(line) : null;
    if (!m) continue;
    n += 1;
    const text = m[2]!.trimEnd();
    const bare = text.replace(CODE_SPAN, " ");
    const answer = bare.includes("（利用者確認:");
    const post = bare.includes(POST_MERGE_MARK);
    out.push({ i, n, text, checked: m[1] !== " ", answer, post, target: !answer && !post });
  }
  return out;
}

/**
 * The acceptance lines to confirm: the checkbox lines of the criteria section, minus those the person answers
 * (`（利用者確認:`) and those whose post-merge mark already says the check comes later.
 */
export function confirmTargets(body: string): Target[] {
  return criteriaRows(body)
    .filter((r) => r.target)
    .map((r) => ({ n: r.n, text: r.text }));
}

/**
 * The 検証 field of a line: the code spans inside `（検証: …）`, up to the first `）` outside a code span, and the words of
 * the field outside those spans. No field: no spans and no words.
 */
export function verifyField(text: string): { spans: string[]; prose: string } {
  const at = text.indexOf(FIELD);
  if (at < 0) return { spans: [], prose: "" };
  const rest = text.slice(at + FIELD.length);
  const masked = rest.replace(CODE_SPAN, (m) => " ".repeat(m.length));
  const end = masked.indexOf("）");
  const field = end < 0 ? rest : rest.slice(0, end);
  const spans = [...field.matchAll(CODE_SPAN)].map((m) => m[0].replace(/^(`+)([\s\S]*?)\1$/, "$2").trim()).filter((s) => s !== "");
  return { spans, prose: field.replace(CODE_SPAN, " ") };
}

/** A passing local CI record of the PBI's PRs: the test files its run recorded (`tests`: null = every test, no file named). */
export interface PassRecord {
  job: number;
  tests: string[] | null;
}

export type LineCheck = { confirmed: true; jobs: number[] } | { confirmed: false; why: string };

/**
 * Whether a line's 検証 field is confirmed by the records: it names at least one code span, no word of the post-merge kinds
 * is outside the spans, and every span is among the files some record lists (a span no record lists, or no record at all, is not).
 * A record of every test lists none: a span that is a document or a command would read as run, so it confirms no line.
 */
export function ciConfirmed(text: string, records: PassRecord[]): LineCheck {
  const { spans, prose } = verifyField(text);
  if (spans.length === 0) return { confirmed: false, why: "検証の欄に名指しのテストが無い" };
  const words = (POST_MERGE_KINDS as readonly string[]).filter((k) => prose.includes(k));
  if (words.length > 0) return { confirmed: false, why: `検証の欄の外に「${words.join(" / ")}」があり、機械では確かめない` };
  if (records.length === 0) return { confirmed: false, why: "合格したローカル CI の記録が無い" };
  if (records.every((r) => r.tests === null)) return { confirmed: false, why: "合格の記録は全テストの回だけで、回ったファイルの名前が無い" };
  const covers = (r: PassRecord, p: string) => r.tests !== null && r.tests.includes(p);
  const jobs = new Set<number>();
  for (const p of spans) {
    const by = records.filter((r) => covers(r, p));
    if (by.length === 0) return { confirmed: false, why: `回っていない: ${p}` };
    for (const r of by) jobs.add(r.job);
  }
  return { confirmed: true, jobs: [...jobs] };
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Env = Record<string, string | undefined>;
export interface PbiConfirmIo {
  out: (s: string) => void;
  err: (s: string) => void;
}

/** Whether a PR's head job is a pass of the local CI: the record's outcome. */
const passed = (j: { result: unknown }) => (j.result as { ci?: { outcome?: unknown } } | null | undefined)?.ci?.outcome === "pass";

/**
 * The passing local CI records of `merged` PRs (of `repo`): the app's merge records of the local-ci jobs that passed, each
 * with the `result.ci.tests` the job's own answer (`GET /api/jobs/<id>`) carries. A record without a `tests` field has none.
 * Throws when the app cannot answer.
 */
async function passRecords(env: Env, repo: string, merged: StoredRecords["pulls"], f: Fetch): Promise<PassRecord[]> {
  if (merged.length === 0) return [];
  const mr = await mergeRecords(env, { repo, prs: merged.map((p) => p.number) }, f);
  const { url, tokenFile } = appLocation(env);
  const api = client({ ...env, BACKLOG_URL: `${url}/api`, BACKLOG_TOKEN_FILE: tokenFile }, f);
  const out: PassRecord[] = [];
  for (const j of mr.jobs) {
    if (j.kind !== "local-ci" || !passed(j)) continue;
    const detail = (await api("GET", `/jobs/${j.id}`)) as { job?: { result?: unknown } } | null;
    const tests = (detail?.job?.result as { ci?: { tests?: unknown } } | null | undefined)?.ci?.tests;
    if (tests === undefined) continue;
    if (!(tests === null || (Array.isArray(tests) && tests.every((s) => typeof s === "string")))) continue;
    out.push({ job: j.id, tests: tests as string[] | null });
  }
  return out;
}

/** A PBI's acceptance lines read against the records: what `lines` answers and what `prep` writes. */
export interface LinesRead {
  repository: string;
  /** The workspace the records came from (the one `apply` writes to). */
  workspaceId: string;
  pbi: StoredRecords["issues"][number];
  /** The child Tasks (the issues whose parent is the PBI). */
  children: StoredRecords["issues"];
  /** The stored comments of every issue, oldest first. */
  comments: StoredRecords["comments"];
  /** The merged PRs that close a child. */
  merged: StoredRecords["pulls"];
  results: Array<Target & LineCheck>;
}

/**
 * A PBI's lines read against the records: the reading `lines` and `prep` share. Null when the app has no such PBI.
 * Throws when the app cannot answer.
 */
export async function readLines(env: Env, n: number, f: Fetch, cwd?: string): Promise<LinesRead | null> {
  const records = await readRecords(env, { fresh: false, cwd, fetch: f });
  const pbi = records.issues.find((i) => i.number === n);
  if (!pbi) return null;
  const children = records.issues.filter((i) => i.parent === n);
  const childNumbers = new Set(children.map((i) => i.number));
  const merged = records.pulls.filter((p) => p.state === "MERGED" && p.closes.some((c) => childNumbers.has(c)));
  const passes = await passRecords(env, records.repository, merged, f);
  const results = confirmTargets(pbi.body).map((t) => ({ ...t, ...ciConfirmed(t.text, passes) }));
  return { repository: records.repository, workspaceId: records.workspaceId, pbi, children, comments: records.comments, merged, results };
}

export async function runPbiConfirm(argv: string[], env: Env, io: PbiConfirmIo, opts: { fetch?: Fetch; cwd?: string; pr?: PrReader } = {}): Promise<number> {
  if (argv[0] === "apply") return runPbiConfirmApply(argv.slice(1), env, io, { fetch: opts.fetch, cwd: opts.cwd });
  if (argv[0] === "count") return runPbiConfirmCount(argv.slice(1), env, io, { fetch: opts.fetch, cwd: opts.cwd });
  const usage = () => (io.err("使い方: ops-kit pbi-confirm lines <PBI> [--workspace <id>] [--json] ／ prep <PBI> --cwd <clone> [--workspace <id>] ／ apply <PBI> [--job <id>] [--workspace <id>] ／ count --since <ISO 8601> [--workspace <id>] [--json]"), 1);
  const args = [...argv];
  const json = args.includes("--json");
  const rest = args.filter((a) => a !== "--json");
  let workspace: string | undefined;
  const wi = rest.indexOf("--workspace");
  if (wi >= 0) {
    workspace = rest[wi + 1];
    if (!workspace || workspace.startsWith("--")) return usage();
    rest.splice(wi, 2);
  }
  let clone: string | undefined;
  const ci = rest.indexOf("--cwd");
  if (ci >= 0) {
    clone = rest[ci + 1];
    if (!clone || clone.startsWith("--")) return usage();
    rest.splice(ci, 2);
  }
  const [sub, num, ...more] = rest;
  if (!(sub === "lines" || sub === "prep") || !/^[1-9][0-9]*$/.test(num ?? "") || more.length > 0) return usage();
  // prep writes into its clone and takes no --json; lines takes no clone
  if (sub === "prep" ? clone === undefined || json : clone !== undefined) return usage();
  const n = Number(num);
  const f: Fetch = opts.fetch ?? fetch;
  const e: Env = workspace ? { ...env, GH_REPO: undefined, BACKLOG_WORKSPACE: workspace } : env;
  try {
    const read = await readLines(e, n, f, sub === "prep" ? clone : opts.cwd);
    if (!read) {
      io.err(`PBI ${n} は保存された Issue に無い（番号を確かめる）`);
      return 2;
    }
    if (sub === "prep") return await prepConfirm(read, { cwd: clone!, pr: opts.pr }, io);
    const results = read.results;
    if (json) io.out(JSON.stringify(results.map((r) => (r.confirmed ? { n: r.n, text: r.text, confirmed: true, jobs: r.jobs } : { n: r.n, text: r.text, confirmed: false, why: r.why }))));
    else if (results.length === 0) io.out("確認する行は無い（利用者確認・マージの後の行だけ、または受け入れ条件が無い）");
    else
      for (const r of results) io.out(r.confirmed ? `${r.n} confirmed ${r.jobs.map((j) => `job#${j}`).join(" ")}` : `${r.n} unconfirmed ${r.why}`);
    return results.every((r) => r.confirmed) ? 0 : 3;
  } catch (err) {
    io.err(`pbi-confirm: 判定できない（${(err as Error).message}）`);
    return 2;
  }
}
