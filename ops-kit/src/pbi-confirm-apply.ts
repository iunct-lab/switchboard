/**
 * `ops-kit pbi-confirm apply <PBI> [--job <id>] [--workspace <id>]`: writes what the confirmation found into the PBI's
 * acceptance lines and says whether the PBI can close. A line the machine confirmed (`lines`) and a line the confirm job
 * (`--as confirm`) confirmed or met is checked, with the record that confirms it at its end. A line it cannot check here
 * gets its post-merge mark when the check is a screen, an E2E or a real runner (`cannot`). A line it found unmet stays open,
 * and the PBI gets a `## 確認の結果` comment, a Task per such line that fixes it, and goes back to In progress. The confirm
 * job's lines are read from its record only (`GET /api/jobs/<id>`, `result.confirm`). Nothing is written unless every
 * target line has its result. The writes go through `ops-kit backlog` (edit, comment, create, set), so they are the same
 * ones the backlog commands make.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, runBacklog } from "./backlog-client.ts";
import { CODE_SPAN } from "./lint.ts";
import { appLocation } from "./merge-records.ts";
import { criteriaRows, readLines, type PbiConfirmIo } from "./pbi-confirm.ts";

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
type Env = Record<string, string | undefined>;

export type Verdict = "confirmed" | "met" | "unmet" | "cannot";

/** One line's result as the body takes it: `job` is the record it cites (`job#<id>`, several separated by a space). */
export interface LineVerdict {
  n: number;
  verdict: Verdict;
  where: string;
  job: string;
}

/** The kinds a `cannot` line can be marked with: a check that needs a screen, an E2E run or a real runner. 観測 needs a date, so it gets none. */
const MARKED_KINDS = ["画面", "E2E", "実ランナー"] as const;
const KIND = /^\[(画面|E2E|実ランナー|観測)\]/;

/** The line with its checkbox set to `checked` (the rest of the line kept). */
function setBox(line: string, checked: boolean): string {
  const m = /^- \[[ xX]\] /.exec(line);
  if (!m) return line;
  return `- [${checked ? "x" : " "}] ${line.slice(m[0].length)}`;
}

/** How a line's end cites the confirmation that checked it. */
const RECORD = " — 確認: job#";
/** The line without the record an earlier confirmation left at its end: a later verdict replaces it. */
const withoutRecord = (line: string) => (line.includes(RECORD) ? line.slice(0, line.indexOf(RECORD)) : line);

/**
 * The PBI body with the results written in: a confirmed or met line is checked and gets ` — 確認: <job>（<where>）`; an
 * unmet line is left unchecked; a cannot line is left unchecked and, when its where begins with a marked kind, gets
 * `（マージの後: <kind>）`. A checked line that already ends with a confirmation's record (` — 確認: job#`) is not written again; an unchecked line's
 * old record (a later unmet overturned it) is replaced by the new one, and an unmet takes the old record off; a line
 * checked with anything else at its end gets the record too, since a checked line's evidence is the confirmation. Lines with no result are kept as they are. Pure.
 */
export function markLines(body: string, verdicts: LineVerdict[]): string {
  const by = new Map(verdicts.map((v) => [v.n, v]));
  const lines = body.split("\n");
  for (const r of criteriaRows(body)) {
    const v = by.get(r.n);
    if (!r.target || !v) continue;
    const eol = lines[r.i]!.endsWith("\r") ? "\r" : "";
    const line = lines[r.i]!.replace(/\r$/, "");
    let next: string;
    if (v.verdict === "confirmed" || v.verdict === "met") {
      next = r.checked && line.includes(RECORD) ? line : `${setBox(withoutRecord(line), true)} — 確認: ${v.job}（${v.where}）`;
    } else if (v.verdict === "unmet") {
      next = setBox(withoutRecord(line), false);
    } else {
      const kind = KIND.exec(v.where)?.[1];
      next = (MARKED_KINDS as readonly string[]).includes(kind ?? "") ? `${setBox(line, false)}（マージの後: ${kind}）` : setBox(line, false);
    }
    lines[r.i] = next + eol;
  }
  return lines.join("\n");
}

/** The confirm job's lines as `result.confirm` keeps them (`job-confirm.ts`). */
interface ConfirmRecord {
  lines?: unknown;
  unreadable?: unknown;
}

/** The confirm job's line for a number, read from its record: null when the record has none. */
function lineOf(c: ConfirmRecord, n: number): { verdict: Verdict; where: string } | null {
  if (!Array.isArray(c.lines)) return null;
  const hit = (c.lines as Array<{ n?: unknown; verdict?: unknown; where?: unknown }>).find((l) => l.n === n);
  if (!hit || typeof hit.verdict !== "string" || typeof hit.where !== "string") return null;
  return { verdict: hit.verdict as Verdict, where: hit.where };
}

/** The app's job routes (`/api/jobs`): the same origin and key as the backlog's, with the `/api` root the job routes sit under. */
const jobsClient = (env: Env, f: Fetch) => {
  const { url, tokenFile } = appLocation(env);
  return client({ ...env, BACKLOG_URL: `${url}/api`, BACKLOG_TOKEN_FILE: tokenFile }, f);
};

/** The newest passing confirm job of the PBI in the repository, or null when there is none. */
async function latestConfirm(api: ReturnType<typeof client>, repo: string, n: number): Promise<number | null> {
  const jobs = (await api("GET", "/jobs")) as Array<{ id?: unknown; kind?: unknown; as?: unknown; pr?: unknown; status?: unknown; repo?: unknown }> | null;
  const ids = (jobs ?? [])
    .filter((j) => j.kind === "review" && j.as === "confirm" && j.pr === n && j.status === "pass" && typeof j.repo === "string" && j.repo.toLowerCase() === repo.toLowerCase())
    .map((j) => Number(j.id));
  return ids.length ? Math.max(...ids) : null;
}

/** The title of the Task that fixes an unmet line: its first 40 characters. */
const headOf = (text: string) => [...text.replace(CODE_SPAN, (m) => m.replace(/`/g, ""))].slice(0, 40).join("");

/** The body of the Task that fixes an unmet line, in the Task template's headings. */
function fixTaskBody(pbi: number, v: LineVerdict, text: string): string {
  return [
    "## 親 PBI",
    `#${pbi}`,
    "",
    "## やること",
    `受け入れ条件 ${v.n} を満たす: 「${text}」。確認の結果は \`## 確認の結果\` のコメント（${v.job}）。何をしてどう違ったかは ${v.where}。`,
    `満たす受け入れ条件: 親 PBI の ${v.n}`,
    "",
    "## 手順",
    "1. 記録を数える行なら出た行を読み、数え方の明らかな誤りは聞かずに行を直して確かめ直す（`issue-workflow` の同じ段落。直した行が満たせばこの Task は not planned で閉じる）。合格の値が仮の値なら、先に `issue-workflow` の「確認中の行を確かめる者と、満たさなかったとき」のとおり原因を分ける。直しが残るとき以外は、親 PBI に `## 判断待ち` を出してこの Task を止める（回答が「条件を直す」「効果を認めて閉じる」なら、この Task は not planned で閉じる）",
    "2. 触る場所を `pbi-to-tasks` で名指ししてから着手する（この行の文と確認の結果を読んで、違いを直す）",
    "",
    "## 検証",
    `確認の仕事が unmet と書いた検査を、直した後にもう一度回して met になること（${v.job}）`,
    "",
    "## 完了条件 (DoD)",
    "- [ ] 回帰テストを追加した（直す前に fail を確認した）",
    "- [ ] 関係するテストが green",
    "- [ ] 結果コメントを書いた",
    "",
  ].join("\n");
}

export const PBI_CONFIRM_APPLY_USAGE = "使い方: ops-kit pbi-confirm apply <PBI> [--job <id>] [--workspace <id>]";

/** `apply`: reads the results (the machine's and the confirm job's), writes them, and answers the exit code (see the file's header). */
export async function runPbiConfirmApply(argv: string[], env: Env, io: PbiConfirmIo, opts: { fetch?: Fetch; cwd?: string } = {}): Promise<number> {
  const args = [...argv];
  const take = (flag: string): string | null | undefined => {
    const at = args.indexOf(flag);
    if (at < 0) return undefined;
    const v = args[at + 1];
    if (!v || v.startsWith("--")) return null;
    args.splice(at, 2);
    return v;
  };
  const workspace = take("--workspace");
  const job = take("--job");
  const [num, ...more] = args;
  if (workspace === null || job === null || !/^[1-9][0-9]*$/.test(num ?? "") || more.length > 0 || (job !== undefined && !/^[1-9][0-9]*$/.test(job))) {
    io.err(PBI_CONFIRM_APPLY_USAGE);
    return 1;
  }
  const n = Number(num);
  const f: Fetch = opts.fetch ?? fetch;
  const e: Env = workspace ? { ...env, GH_REPO: undefined, BACKLOG_WORKSPACE: workspace } : env;
  const wsArgs = workspace ? ["--workspace", workspace] : [];
  const out: PbiConfirmIo = { out: io.out, err: io.err };
  try {
    const read = await readLines(e, n, f, opts.cwd);
    if (!read) {
      io.err(`PBI ${n} は保存された Issue に無い（番号を確かめる）`);
      return 2;
    }
    const verdicts: LineVerdict[] = [];
    for (const r of read.results) if (r.confirmed) verdicts.push({ n: r.n, verdict: "confirmed", where: "合格したローカル CI の記録で回ったテスト", job: r.jobs.map((j) => `job#${j}`).join(" ") });
    const asks = read.results.filter((r) => !r.confirmed);
    if (asks.length > 0) {
      // the confirm job's own record decides: a job that is not this PBI's confirm, or not passed, or with a line missing, writes nothing
      const id = job !== undefined ? Number(job) : await latestConfirm(jobsClient(e, f), read.repository, n);
      if (id === null) {
        io.err(`pbi-confirm apply: PBI ${n} の確認の仕事が無い（機械で確かめられない行が ${asks.length} 件）。--job で指定する`);
        return 2;
      }
      const detail = (await jobsClient(e, f)("GET", `/jobs/${id}`)) as { job?: { id?: unknown; kind?: unknown; as?: unknown; pr?: unknown; status?: unknown; result?: unknown } } | null;
      const j = detail?.job;
      if (!j || j.kind !== "review" || j.as !== "confirm" || j.pr !== n || j.status !== "pass") {
        io.err(`pbi-confirm apply: job#${id} は PBI ${n} の確認の仕事として pass していない（kind・as・pr・status を見る）`);
        return 2;
      }
      const c = (j.result as { confirm?: ConfirmRecord } | null | undefined)?.confirm;
      if (!c || (typeof c.unreadable === "number" && c.unreadable > 0)) {
        io.err(`pbi-confirm apply: job#${id} の結果が揃っていない（行が読めない・結果が無い）`);
        return 2;
      }
      for (const a of asks) {
        const got = lineOf(c, a.n);
        if (!got) {
          io.err(`pbi-confirm apply: job#${id} に受け入れ条件 ${a.n} の結果が無い。何も書かない`);
          return 2;
        }
        verdicts.push({ n: a.n, verdict: got.verdict, where: got.where, job: `job#${id}` });
      }
    }
    const api = client(e, f);
    const detail = (await api("GET", `/${n}?workspaceId=${encodeURIComponent(read.workspaceId)}`)) as { issue?: { body?: unknown }; bodyRevision?: unknown } | null;
    if (typeof detail?.issue?.body !== "string" || typeof detail.bodyRevision !== "string") {
      io.err(`pbi-confirm apply: PBI ${n} の本文が読めない`);
      return 2;
    }
    if (detail.issue.body !== read.pbi.body) {
      io.err(`pbi-confirm apply: PBI ${n} の本文が読んだ後に変わった。もう一度実行する`);
      return 2;
    }
    const next = markLines(read.pbi.body, verdicts);
    const dir = mkdtempSync(join(tmpdir(), "ops-kit.pbi-confirm."));
    try {
      if (next !== read.pbi.body) {
        const file = join(dir, "pbi.md");
        writeFileSync(file, next);
        if ((await runBacklog(["edit", String(n), "--body-file", file, "--rev", detail.bodyRevision, ...wsArgs], e, out, { fetch: f })) !== 0) return 2;
      }
      for (const v of verdicts) io.out(`${v.n} ${v.verdict} ${v.job}`);
      const unmet = verdicts.filter((v) => v.verdict === "unmet");
      if (unmet.length > 0) {
        const comment = [
          "## 確認の結果",
          "",
          "受け入れ条件の確認で、次の行が満たされなかった。直す Task を子に起票した（PBI は In progress）。",
          "",
          ...unmet.flatMap((v) => {
            const text = read.results.find((r) => r.n === v.n)?.text ?? "";
            return [`- ${v.n}: ${text}`, `  - 何をしてどう違ったか: ${v.where}`, `  - 確認の仕事: ${v.job}`];
          }),
          "",
        ].join("\n");
        const cfile = join(dir, "comment.md");
        writeFileSync(cfile, comment);
        if ((await runBacklog(["comment", String(n), "--body-file", cfile, ...wsArgs], e, out, { fetch: f })) !== 0) return 2;
        for (const v of unmet) {
          const text = read.results.find((r) => r.n === v.n)?.text ?? "";
          const tfile = join(dir, `task-${v.n}.md`);
          writeFileSync(tfile, fixTaskBody(n, v, text));
          const title = `Task: 受け入れ条件 ${v.n} を満たす — ${headOf(text)}`;
          if ((await runBacklog(["create", "--title", title, "--body-file", tfile, "--label", "type:task", "--parent", String(n), "--field", "Status=Backlog", ...wsArgs], e, out, { fetch: f })) !== 0) return 2;
        }
        if ((await runBacklog(["set", String(n), "Status", "In progress", ...wsArgs], e, out, { fetch: f })) !== 0) return 2;
      }
      if (unmet.length > 0) return 1;
      // a target line or a post-merge line still unchecked means the PBI does not close yet (a post-merge line already checked was confirmed later)
      const rows = criteriaRows(next);
      const open = rows.some((r) => (r.target || r.post) && !r.checked);
      return open ? 3 : 0;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch (err) {
    io.err(`pbi-confirm apply: 判定できない（${(err as Error).message}）`);
    return 2;
  }
}
