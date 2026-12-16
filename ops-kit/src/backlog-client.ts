import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { commentOnGithub, createOnGithub, editOnGithub, formatPull, listFromGithub, pullFromGithub, viewFromGithub, type Project, type PullRead } from "./backlog-github.ts";
import { projectOf, type OpsConfig } from "./config.ts";
import { repoOf, type GhClient } from "./gh.ts";
import { fieldChoice, setField, UsageError } from "./set.ts";
import { ANSWER_ON_RECORD, DECISION_ON_RECORD } from "./ask-line.ts";
import { bodyLoss } from "./lint.ts";
import { checkRequestText } from "./request.ts";
import { triage } from "./triage.ts";
import { findSecrets, hostAws } from "./secrets.ts";
import { QUEUE_USAGE, queuePlaceReport } from "./backlog-queue-cmd.ts";

/**
 * `ops-kit backlog …`: the backlog the app running the Task stored, read and edited through its API — the same
 * routes as its screen — instead of asking GitHub each time. Reads answer what is stored (and how fresh); `--fresh`
 * asks the app to send what it keeps and import the repository first. Edits are stored there and sent to GitHub by
 * the app later. Nothing here writes the app's database or asks GitHub: when the app cannot be reached, nothing is
 * read as current (exit 2). The stored data is what is true: when the app cannot reach GitHub, `--fresh`
 * answers what is stored with its last sync and 「GitHub 未同期」. The app's address comes in `BACKLOG_URL`, its key in the file `BACKLOG_TOKEN_FILE` names.
 */

/** triage's usage, one text for the list and the errors: `<phase>` is read only when the configuration has fields.phase. */
export const triageUsage = (phase: boolean) => `triage <issue> <priority> ${phase ? "[<phase>] " : ""}[<parent>] [<status>]`;

/**
 * triage's arguments after the word `triage`, read the same way by the Task's `backlog` and by the top-level command.
 * `<phase>` is in its place only when the configuration has fields.phase; omitted or "" there leaves Phase untouched.
 * Without a Phase, an empty value in that place is skipped, so "" can stand for a missing parent.
 */
export function parseTriageArgs(args: string[], hasPhase: boolean): { ref?: string; priority?: string; phase?: string; parent?: string; status?: string; extra: string[] } {
  const [ref, priority, ...tail] = args;
  if (!hasPhase && tail[0] === "" && tail.length > 2) tail.shift();
  const taken = hasPhase ? tail.shift() : undefined;
  const [parent, status, ...extra] = tail;
  return { ref, priority, phase: taken || undefined, parent, status, extra };
}

export const BACKLOG_USAGE = `  backlog list [--search <語>] [--label <l>]... [--state open|closed|all] [--fresh] [--json]
      保存済みの Issue を、取得の時刻と同期の状態つきで出す（行: #番号 type OPEN|CLOSED Status 題）。GitHub には問い合わせない
      --search: 題の部分一致（大文字小文字を区別しない）/ --label: すべてを持つもの / --state: 既定 open
  backlog view <issue> [--change] [--pull] [--fresh] [--json] [--body-out]
      Issue 1 件（本文、コメント、Project のフィールド、送信待ち、同期の状態）。<issue> は番号か、ここで作ってまだ番号の無い Issue の localId。保留中の編集（競合・失敗・結果不明）は「保留:」の行に理由つき
  backlog retry <issue>
      GitHub が受け付けなかった（失敗で保留中の）編集を、原因を直した後に全部送り直す（アプリの Task の中だけ）。無ければ 1
  backlog withdraw <issue> [--reason <文>]
      結果不明・失敗で保留中の編集を、GitHub に何も書かずに全部取り下げる（中身を確かめてから。アプリの Task の中だけ）。無ければ 1
  backlog create --title <t> [--body-file <f|->] [--label <l>]... [--milestone <m>] [--parent <n>] [--field <name>=<value>]... [--head <枝> --base <枝>] [--allow-empty]
      --allow-empty: 本文が空（空白と改行だけも）でも送る。無ければ空の本文は送らず 1（前段の失敗で空になった本文を保存しない）
      --head / --base: PR の代わりのローカルの「変更」として作る（両方そろえる。GitHub の workspace では Issue と別に 1 から番号が付き、GitHub には送らない）
      --pr <n>: その「変更」が代わりをする GitHub の PR（GitHub の workspace だけ。GitHub が使えない間の切り替え）
      --pull（view）: <issue> を PR として読む。head・base・状態・ラベル・変更ファイル・mergeStateStatus・スタックの上下を、最終取得の時刻と出所つきで出す。アプリが保存した PR はアプリから読み GitHub を呼ばない。BACKLOG_URL が無い・保存に無い（404 / 409）ときは GitHub に聞く
      --change（view / edit / comment）: <issue> を Issue ではなくローカルの「変更」の番号として読む・書く
  backlog edit <issue> [--title <t>] [--body-file <f|->] [--rev <版>] [--add-label <l>]... [--remove-label <l>]... [--state open|closed]
               [--reason completed|not-planned] [--milestone <m> | --no-milestone] [--parent <n> | --no-parent] [--allow-empty]
      --rev: --body-file の本文を読んだときの版。省くと、F=$(backlog view <n> --body-out) で取ったファイル（CLI が Task の一時フォルダに作り、パスを出す）なら、取ったときの版を使う（版はファイルと一緒に CLI が記録する。ほかの view では動かない）。
             記録が無ければ 1。読んだ後に本文が変わっていれば 1（--body-out で取り直して書き直す）。保存できたら、そのファイルの記録は新しい版になる
             アプリ経由では --body-file に版が要る。読んだ後に本文が変わっていれば保存せず 1（読み直して書き直す）
      --body-file: 本文が先頭 null だけ、または type:pbi の必須の節・**Story Points**: の行を失う本文は保存せず 1（押し切る口は無い。節を消す --allow-empty でも同じ）
      --reason: 閉じた理由（--state closed と一緒だけ。重複・やらないと決めた Issue は not-planned。閉じている Issue の理由の付け替えも同じ形）
  backlog comment <issue> --body-file <f|->
  backlog set <issue> <field> <value>
      <value> が空（""）ならそのフィールドを空にする
  ${QUEUE_USAGE}
      キューの先頭（--first）か末尾（--last）へ、名指しの PBI を名指しの順に 1 回で動かす（アプリの Task の中だけ）。キュー全体は送らない
      キューに無い PBI は足して動かす。工程 Task が動いている行は動かない（「前に動かない行」と出る）。名指しが続いて並ばなかったら、その番号を出して 1
  backlog ${triageUsage(true)}
      <phase> は設定に fields.phase があるときだけ読む。省くか "" なら Phase は触らない（無い設定では "" を読み飛ばす）
      編集はアプリに保存して返り、アプリが後で GitHub に送る（GitHub 連携の無い workspace ではその場で確定し、作成で番号が付く。
      BACKLOG_URL が無ければ GitHub にその場で書く）。認証に使える値を含む文は送らない
      --fresh: アプリに送信と取込みを済ませてから答えさせる（着手・マージの判断の前、最新の回答を読むとき）。
      取込みは軽い読みなので、GitHub のボードを手で変えた Project のフィールドは画面の再読込か次の全件読みまで入らない。
      GitHub に届かなければ保存値と未同期の印（最終同期の時刻と「GitHub 未同期」、stderr）で答える（exit 0）
      exit 0 = できた、1 = 断られた（使い方の誤り・保存していない Issue・秘密の検出など）、2 = 判定できない（アプリに届かない、
      まだ取り込んでいない）。BACKLOG_URL が無い環境（アプリの Task の外）では GitHub に直接つないで同じ形で出す・書く
      （--fresh は何もしない、--workspace は 1、set / triage / --field は ops.config.json の Project）。
      BACKLOG_URL があってアプリに届かなければ GitHub に切り替えず 2
      リポジトリは --workspace <id>、無ければ GH_REPO、無ければ BACKLOG_WORKSPACE（GitHub 連携の無い workspace の Task にアプリが渡す）、無ければ origin`;

/**
 * The one record of the revision a body file was read at: `backlog view <n> --body-out` writes the body into a file of
 * the CLI's own choosing (under the Task's temp area: an auto-allowed command never writes a path the caller names) and
 * this record beside it, so the revision travels with the file the edit is built in. `backlog edit --body-file <that
 * file>` without --rev sends the recorded revision — of the same workspace and issue (or local change) — and no other
 * read moves it: a view whose body the agent never looked at (piped to jq, written for a reviewer) cannot stand in for
 * the read the body came from. A folder per Task (OPS_KIT_TASK_ID); null without a Task id: nothing is shared across callers.
 */
type BodyRead = { workspaceId: string; ref: string; change: boolean; revision: string };
const safeName = (v: string) => v.replace(/[^A-Za-z0-9_-]/g, "_");
/** The Task's folder of body files: made 0700, and used only when it is a real directory of this user (not a link somebody put there). */
function bodyDir(env: Record<string, string | undefined>): string | null {
  const task = env.OPS_KIT_TASK_ID;
  if (!task) return null;
  const dir = join(env.TMPDIR || tmpdir(), `ops-kit.backlog-read.${safeName(task)}`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    return st.isDirectory() && (typeof process.getuid !== "function" || st.uid === process.getuid()) ? realpathSync(dir) : null;
  } catch {
    return null;
  }
}
/**
 * A body file of an issue (or local change) in the Task's folder, new for every read: two reads of the same issue in one
 * Task (two subagents, or one read after another) never share a file, so one's record cannot become the other's.
 */
const bodyFileOf = (dir: string, read: Omit<BodyRead, "revision">) => join(dir, `${safeName(read.workspaceId)}.${read.change ? "change" : "issue"}.${safeName(read.ref)}.${randomBytes(6).toString("hex")}.md`);
/** Writes `body` to a new file of the CLI's with the record of its revision beside it; the file's path, or null when it cannot be kept. */
function writeBodyRead(env: Record<string, string | undefined>, read: BodyRead, body: string): string | null {
  const dir = bodyDir(env);
  if (!dir) return null;
  const file = bodyFileOf(dir, read);
  try {
    // made anew (wx): never written through a link left at the name
    writeFileSync(file, body, { mode: 0o600, flag: "wx" });
    writeFileSync(`${file}.rev`, JSON.stringify(read), { mode: 0o600, flag: "wx" });
    return file;
  } catch {
    return null;
  }
}
/** The record of `file` when it is the CLI's own body file of this Task; undefined for any other path. */
function recordedBodyRead(env: Record<string, string | undefined>, file: string): BodyRead | undefined {
  const dir = bodyDir(env);
  try {
    if (!dir || dirname(realpathSync(file)) !== dir) return undefined;
    return JSON.parse(readFileSync(`${realpathSync(file)}.rev`, "utf8")) as BodyRead;
  } catch {
    return undefined;
  }
}
/** After an edit of the CLI's body file: the record moves to `revision`, or goes (null). */
function moveBodyRead(env: Record<string, string | undefined>, file: string, read: BodyRead | null): void {
  const dir = bodyDir(env);
  try {
    if (!dir || dirname(realpathSync(file)) !== dir) return;
    const rev = `${realpathSync(file)}.rev`;
    rmSync(rev, { force: true });
    if (read) writeFileSync(rev, JSON.stringify(read), { mode: 0o600, flag: "wx" });
  } catch {
    // without the record the next edit asks for a read
  }
}

const EMPTY_BODY = (sub: string) => `backlog ${sub}: 本文が空なので保存しません（--body-file の前段の失敗を確かめる。空にするなら --allow-empty）`;

/** What the app's answer to a create says of the queue and of the request the PBI names (the lines after the number). */
export interface CreatedAnswer {
  queue?: { entered: "end" } | { entered: "request"; request: number } | { entered: null; why: "switch-off" | "on-hold" | "task" | "kind" | "failed" };
  origin?: { request: number; pbis: number[]; tasks: string[] } | null;
}
const QUEUE_WHY = {
  "switch-off": "起票を末尾に入れる設定が切れている",
  "on-hold": "on-hold が付いている",
  task: "Task の起票（type:task）",
  kind: "要望か PBI ではない",
  failed: "キューに入れられなかった（起票は保存済み）",
} as const;
export function createdAnswerLines(a: CreatedAnswer, labels: string[]): string[] {
  const lines: string[] = [];
  const q = a.queue;
  if (q?.entered === "end") lines.push(`キューの末尾に入りました。このターンが終わるとキューが ${labels.includes("type:request") ? "PBI 化" : "Task に分解"}を始めます（自分で続けるなら on-hold を付ける）`);
  else if (q?.entered === "request") lines.push(`要望 #${q.request} のキューの位置に入ります`);
  else if (q) lines.push(`キューには入りません（${QUEUE_WHY[q.why]}）`);
  const o = a.origin;
  if (o && (o.pbis.length || o.tasks.length)) {
    const parts = [o.pbis.length ? `派生 PBI ${o.pbis.map((n) => `#${n}`).join(" ")}` : "", o.tasks.length ? `工程 Task ${o.tasks.join(" ")}` : ""].filter(Boolean);
    lines.push(`要望 #${o.request} には既に${parts.join(" / ")} があります`);
  }
  return lines;
}

export interface BacklogIo {
  out: (s: string) => void;
  err: (s: string) => void;
  /** Standard input, for `--body-file -`. */
  stdin?: () => Promise<string>;
}

/** The app answered no (4xx): the edit or the read is refused. */
class Refused extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message);
  }
}
/** It cannot be told: the app is not reached, answered 5xx / 424, or has not imported the repository. `status`: the app's answer, if any. */
export class BacklogUnknown extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message);
  }
}
const Unknown = BacklogUnknown;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * One line of `backlog list`: `#<number>\t<type>\t<OPEN|CLOSED>\t<Status|->\t<title>` (type = `change` for a local
 * change, else the x of a `type:x` label, else `-`).
 */
export function listRow(i: { number: number; title: string; state: string; type: string; status: string | null }): string {
  return `#${i.number}\t${i.type}\t${i.state}\t${i.status ?? "-"}\t${i.title}`;
}

/** A local change shares the Issues' numbers but is not one: its row says `change`. */
const typeOf = (i: { labels: string[]; change?: unknown }) => (i.change ? "change" : i.labels.find((l) => l.startsWith("type:"))?.slice("type:".length) || "-");

export interface ListFilter {
  /** A part of the title, case-insensitive. */
  search?: string;
  /** Every one of these labels. */
  labels: string[];
  state: "open" | "closed" | "all";
  /** Issues, local changes or both; absent = Issues, so an open change is not counted as an open Issue. */
  kind?: "issue" | "change" | "all";
}

/** The issues `backlog list` shows for `f`, by number (the app's stored order and GitHub's search order differ). */
export function filterIssues<T extends { number: number; title: string; state: string; labels: string[]; change?: unknown }>(issues: T[], f: ListFilter): T[] {
  const word = f.search?.toLowerCase();
  const kind = f.kind ?? "issue";
  return issues.filter((i) => (kind === "all" || (kind === "change") === Boolean(i.change)) && (f.state === "all" || i.state.toLowerCase() === f.state) && f.labels.every((l) => i.labels.includes(l)) && (!word || i.title.toLowerCase().includes(word))).sort((a, b) => a.number - b.number);
}

interface Sync {
  workspaceId: string;
  /** Where the workspace's backlog is kept: `github` (synced with GitHub), or another value for one kept only in the app. */
  backlog: string;
  repository: string | null;
  syncedAt: number | null;
  syncing: boolean;
  sync: { state: string; reason: string | null; pendingCount: number; replica?: { takenAt: number } };
}

/**
 * `gh` / `project` / `config`: without BACKLOG_URL (outside the app's Task), the commands read and write GitHub itself
 * through `gh`, with the Status of `project` (null = none: Status `-`) and the Project of `config` for set / triage /
 * `--field` (it throws when there is none). With BACKLOG_URL, gh is never used, even when the app cannot be reached.
 */
export async function runBacklog(argv: string[], env: Record<string, string | undefined>, io: BacklogIo, opts: { fetch?: Fetch; cwd?: string; phase?: boolean; gh?: GhClient; project?: () => Promise<Project>; config?: () => Promise<OpsConfig>; pbiSections?: () => string[] } = {}): Promise<number> {
  const args = [...argv];
  const take = (flag: string): string | undefined => {
    const at = args.indexOf(flag);
    if (at < 0) return undefined;
    const v = args[at + 1];
    if (v === undefined || v.startsWith("--")) throw new Refused(`${flag} に値を渡してください`);
    args.splice(at, 2);
    return v;
  };
  const takeAll = (flag: string): string[] => {
    const all: string[] = [];
    for (let v = take(flag); v !== undefined; v = take(flag)) all.push(v);
    return all;
  };
  const has = (flag: string): boolean => {
    const at = args.indexOf(flag);
    if (at >= 0) args.splice(at, 1);
    return at >= 0;
  };
  try {
    const [sub] = args.splice(0, 1);
    if (sub === "--help" || sub === "-h") {
      io.out(BACKLOG_USAGE);
      return 0;
    }
    const explicit = take("--workspace");
    const fresh = has("--fresh");
    const asJson = has("--json");
    // the number names the workspace's local change, not the Issue (a GitHub workspace numbers them apart)
    const asChange = has("--change");
    const asPull = has("--pull");
    const mark = asChange ? "&change=1" : "";
    const api = client(env, opts.fetch ?? fetch);
    // outside the app's Task: GitHub itself, in the same shape. Never when BACKLOG_URL is set and the app is down
    const direct = !env.BACKLOG_URL && opts.gh ? { gh: opts.gh, project: opts.project ?? (async () => null) } : null;
    // the Project's fields on GitHub need the repository's ops.config.json (its Project)
    const config = async () => {
      try {
        if (!opts.config) throw new Error("設定がありません");
        const c = await opts.config();
        // a Project URL that cannot be read is refused here, before anything is written (create writes the Issue first)
        projectOf(c, env);
        return c;
      } catch (e) {
        throw new Refused(`GitHub の Project のフィールドを書くには ops.config.json（Project の URL）が要ります: ${(e as Error).message}`);
      }
    };
    // a value written straight to GitHub is checked against this clone's ops.config.json first: a choice that
    // differs only in case is written as the choice, one not there is refused before anything is written. Not when
    // GH_REPO names another repository than origin's (another Project, whose choices are not this config's)
    const ownRepo = async () => !env.GH_REPO || (await repoName(env, opts.cwd)).toLowerCase() === (await repoName({ ...env, GH_REPO: undefined }, opts.cwd).catch(() => "")).toLowerCase();
    const choose = async (fields: Record<string, string>): Promise<Record<string, string>> => {
      // no field named: nothing to check, and no config asked for (a plain create needs none)
      if (!Object.keys(fields).length) return fields;
      if (!(await ownRepo())) return fields;
      const c = await config();
      return Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, String(fieldChoice(c, name, value))]));
    };
    // what the Project's commands say on GitHub goes to stderr: stdout keeps the lines the app's answers give
    const note = (s: string) => io.err(s);
    if (direct && explicit !== undefined) throw new Refused("--workspace はアプリの Task の中だけ（BACKLOG_URL が無いので GitHub に直接つなぐ）");
    if (asPull && (sub !== "view" || asChange)) throw new Refused("--pull は view だけ（--change とは一緒に使えない）");
    if (asChange && (direct || (sub !== "view" && sub !== "edit" && sub !== "comment"))) throw new Refused("--change は view / edit / comment だけ（ローカルの変更はアプリにある。BACKLOG_URL が要る）");
    const githubRepo = async () => {
      const [owner, name] = (await repoName(env, opts.cwd)).split("/") as [string, string];
      return { owner, name };
    };
    // looked up once per command: only after a sync (`again`) is it read anew, for the time it says
    let looked: ReturnType<typeof findWorkspace> | undefined;
    const workspace = async (imported = true, again = false) => {
      if (again || !looked) looked = findWorkspace(api, env, { workspace: explicit, cwd: opts.cwd });
      return imported ? importedOnly(await looked) : (await looked).ws;
    };
    const settle = async (ws: Sync) => {
      const unsynced = await syncOrStored(api, ws);
      if (unsynced) io.err(unsynced);
    };
    // an edit is stored at once and sent by the app: there is nothing for it to wait for
    if ((fresh || asJson) && sub !== "list" && sub !== "view") throw new Refused("--fresh と --json は list / view だけ（編集はアプリに保存して返り、送信はアプリが行う）");
    const text = async (file: string | undefined) => (file === undefined ? undefined : file === "-" ? await (io.stdin ?? (() => Bun.stdin.text()))() : readFileSync(file, "utf8"));
    const noSecrets = (...texts: Array<string | undefined>) => {
      const kinds = [...new Set(texts.flatMap((t) => (t ? findSecrets(t, hostAws(env as NodeJS.ProcessEnv)).map((h) => h.kind) : [])))];
      if (kinds.length) throw new Refused(`認証に使える値（${kinds.join(", ")}）が含まれるので送りません。値を消してから実行してください`);
    };
    const edit = async (ref: string, body: Record<string, unknown>, showRevision = false, onSaved?: (saved: Detail | null) => void) => {
      const ws = await workspace();
      await api("PATCH", `/${encodeURIComponent(issueRef(ref))}${asChange ? "?change=1" : ""}`, { workspaceId: ws.workspaceId, ...body }, await taskProof(env, opts.fetch ?? fetch));
      // pending or not shows in `view` (送信待ち): a backlog kept in the app is applied at once
      if (!showRevision) io.out(`#${issueRef(ref)} を保存しました`);
      else {
        // the save is done: a failed read of the new revision does not make it a failure
        const saved = (await api("GET", `/${encodeURIComponent(issueRef(ref))}?workspaceId=${encodeURIComponent(ws.workspaceId)}${asChange ? "&change=1" : ""}`).catch(() => null)) as Detail | null;
        onSaved?.(saved);
        io.out(saved ? `#${issueRef(ref)} を保存しました（版 ${saved.bodyRevision}）` : `#${issueRef(ref)} を保存しました（版は読めませんでした。次に保存する前に view --json の .bodyRevision で読み直す）`);
      }
      return 0;
    };
    switch (sub) {
      case "list": {
        const search = take("--search");
        const labels = takeAll("--label");
        const state = take("--state") ?? "open";
        const kind = take("--type") ?? "issue";
        if (args.length || !/^(open|closed|all)$/.test(state) || !/^(issue|change|all)$/.test(kind)) throw new Refused("backlog list [--search <語>] [--label <l>]... [--state open|closed|all] [--type issue|change|all（既定 issue。change はローカルの変更）] [--fresh] [--json]");
        const filter: ListFilter = { search, labels, state: state as ListFilter["state"], kind: kind as ListFilter["kind"] };
        if (direct) {
          // GitHub's word search is wider than a part of the title: filtered again as the stored values are
          const repo = await githubRepo();
          const items = filterIssues(await listFromGithub(direct.gh, repo, await direct.project(), filter), filter).map((i) => ({ number: i.number, type: typeOf(i), state: i.state, status: i.status, title: i.title, labels: i.labels }));
          if (asJson) io.out(JSON.stringify({ repository: `${repo.owner}/${repo.name}`, source: "github", items }));
          else {
            io.out(`# ${repo.owner}/${repo.name}  GitHub から直接（アプリの保存値ではない）`);
            for (const i of items) io.out(listRow(i));
          }
          return 0;
        }
        let ws = await workspace(!fresh);
        if (fresh) await settle(ws), (ws = await workspace(true, true));
        const records = (await api("GET", `/records?workspaceId=${encodeURIComponent(ws.workspaceId)}`)) as StoredRecords;
        const items = filterIssues(records.issues, filter).map((i) => ({ number: i.number, type: typeOf(i), state: i.state, status: (i.fields?.Status as string | null | undefined) ?? null, title: i.title, labels: i.labels }));
        // what the last import could not read is kept as it was stored: shown, and said to be not current
        const unread = items.filter((i) => records.unread.includes(i.number)).map((i) => i.number);
        if (unread.length) io.err(`最後の取込みで読めていない Issue（保存値のまま。今の値ではない）: ${unread.map((n) => `#${n}`).join(", ")}（--fresh で取り込み直す）`);
        if (asJson) io.out(JSON.stringify({ ...ws, items, unread }));
        else {
          io.out(freshness(ws));
          for (const i of items) io.out(listRow(i));
        }
        return 0;
      }
      case "view": {
        const bodyOut = has("--body-out");
        const [ref, ...extra] = args;
        if (!ref || extra.length) throw new Refused("backlog view <issue> [--change] [--pull] [--fresh] [--json] [--body-out]");
        if (asPull && bodyOut) throw new Refused("--pull と --body-out は一緒に使えない（PR に本文のファイルは無い）");
        if (asPull) {
          const shown = (r: PullRead) => io.out(asJson ? JSON.stringify(r) : formatPull(r, jst(r.fetchedAt)));
          const github = async () => shown(await pullFromGithub(opts.gh!, await githubRepo(), number(ref)));
          if (direct) {
            await github();
            return 0;
          }
          // a repository the app has not registered or never imported is asked of GitHub, as without the app
          const looked = await lookWorkspace(api, env, { workspace: explicit, cwd: opts.cwd });
          if (!looked.ws || looked.ws.syncedAt === null) {
            if (!opts.gh) throw new Unknown(looked.wanted);
            await github();
            return 0;
          }
          const ws = looked.ws;
          if (fresh) await settle(ws);
          try {
            const r = (await api("GET", `/${encodeURIComponent(issueRef(ref))}?workspaceId=${encodeURIComponent(ws.workspaceId)}&pull=1`)) as Omit<PullRead, "source">;
            // a daemon older than the kit does not know pull=1 and answers the Issue: that is not a stored PR
            if (r?.pull?.number !== number(ref) || !Array.isArray(r.stack?.above)) {
              if (!opts.gh) throw new Unknown(`アプリの答えが PR の形でない（--pull を知らない版）: #${ref}`);
              await github();
              return 0;
            }
            shown({ ...r, source: "stored" });
          } catch (e) {
            // not stored (404) or the repository not imported (409): GitHub is asked; the app not reached stays unknown
            const status = e instanceof Refused || e instanceof Unknown ? e.status : null;
            if ((status !== 404 && status !== 409) || !opts.gh) throw e;
            await github();
          }
          return 0;
        }
        if (bodyOut && (direct || !env.OPS_KIT_TASK_ID)) throw new Refused("--body-out はアプリの Task の中だけ（本文のファイルは Task の一時フォルダに CLI が作る。Task の外では view --json の .issue.body と .bodyRevision を使う）");
        if (direct) {
          const d = await viewFromGithub(direct.gh, await githubRepo(), await direct.project(), number(ref));
          io.out(asJson ? JSON.stringify(d) : formatDetail(d));
          return 0;
        }
        let ws = await workspace(!fresh);
        if (fresh) await settle(ws);
        const d = (await api("GET", `/${encodeURIComponent(issueRef(ref))}?workspaceId=${encodeURIComponent(ws.workspaceId)}${mark}`)) as Detail;
        if (bodyOut) {
          // the body and the record of the revision it was read at, together, in the CLI's own file: the edit of that file goes with this read
          const file = d.bodyRevision ? writeBodyRead(env, { workspaceId: ws.workspaceId, ref: issueRef(ref), change: asChange, revision: d.bodyRevision }, d.issue.body) : null;
          if (!file) throw new Refused("--body-out: 本文のファイルを Task の一時フォルダに作れませんでした。view --json の .issue.body と .bodyRevision（--rev）を使ってください");
          // the path alone on stdout: F=$(ops-kit backlog view <n> --body-out)
          io.err(`本文を書きました（版 ${d.bodyRevision}）。このファイルを直して backlog edit --body-file <このファイル> で保存できます（--rev は要りません）`);
          io.out(file);
          return 0;
        }
        io.out(asJson ? JSON.stringify(d) : formatDetail(d));
        return 0;
      }
      case "create": {
        const title = take("--title");
        const body = await text(take("--body-file"));
        const allowEmpty = has("--allow-empty");
        const labels = takeAll("--label");
        const milestone = take("--milestone");
        const parent = take("--parent");
        const fields = Object.fromEntries(takeAll("--field").map(fieldPair));
        const head = take("--head");
        const base = take("--base");
        const pr = take("--pr");
        if (!title || args.length || !head !== !base || (pr !== undefined && !head)) throw new Refused("backlog create --title <t> [--body-file <f|->] [--label <l>]... [--milestone <m>] [--parent <n>] [--field <name>=<value>]... [--head <枝> --base <枝> [--pr <n>]] [--allow-empty]");
        if (body !== undefined && !body.trim() && !allowEmpty) throw new Refused(EMPTY_BODY("create"));
        if (direct && head) throw new Refused("--head / --base（ローカルの変更）はアプリの Task の中だけ（BACKLOG_URL が要る）");
        noSecrets(title, body, milestone, ...labels, ...Object.values(fields).map(String));
        // a request's 誰の言葉 line is checked as `ops-kit request` checks it (the one check). The required sections are not:
        // they are this clone's config, and the Issue may be another repository's
        if (labels.includes("type:request")) {
          try {
            checkRequestText(body ?? "");
          } catch (e) {
            throw new Refused((e as Error).message);
          }
        }
        if (direct) {
          if (Object.keys(fields).length) await config();
          const n = await createOnGithub(direct.gh, config, await githubRepo(), { title, body, labels, milestone, parent: parent ? number(parent) : null, fields: await choose(fields) }, note);
          io.out(`#${n} を作りました（GitHub）`);
          return 0;
        }
        const ws = await workspace();
        const r = (await api("POST", "", { workspaceId: ws.workspaceId, title, body: body ?? "", labels, milestone: milestone ?? null, parent: parent ? number(parent) : null, fields: Object.keys(fields).length ? fields : null, ...(head && base ? { change: { head, base, ...(pr !== undefined ? { pr: number(pr) } : {}) } } : {}) }, await taskProof(env, opts.fetch ?? fetch))) as { localId: string; number?: number | null } & CreatedAnswer;
        // a backlog kept in the app numbers it at once; GitHub's once it is sent
        io.out(typeof r.number === "number" ? `#${r.number} を作りました（localId ${r.localId}）` : `作りました（送信待ち）: localId ${r.localId}。番号が付く前も backlog view ${r.localId} で読める`);
        for (const line of createdAnswerLines(r, labels)) io.out(line);
        return 0;
      }
      case "edit": {
        const [ref] = args.splice(0, 1);
        const title = take("--title");
        const bodyFile = take("--body-file");
        const body = await text(bodyFile);
        const explicitRev = take("--rev");
        const allowEmpty = has("--allow-empty");
        const add = takeAll("--add-label");
        const remove = takeAll("--remove-label");
        const state = take("--state");
        const reasonArg = take("--reason");
        // the CLI's spelling → the API's value; only with a close
        const REASONS = { completed: "COMPLETED", "not-planned": "NOT_PLANNED" } as const;
        const reason = reasonArg !== undefined && Object.hasOwn(REASONS, reasonArg) ? REASONS[reasonArg as keyof typeof REASONS] : undefined;
        const milestone = has("--no-milestone") ? null : take("--milestone");
        const parent = has("--no-parent") ? null : take("--parent");
        if (!ref || args.length || (state !== undefined && !/^(open|closed)$/i.test(state)) || (reasonArg !== undefined && (!reason || state?.toLowerCase() !== "closed")))
          throw new Refused("backlog edit <issue> [--title <t>] [--body-file <f|->] [--rev <版>] [--add-label <l>]... [--remove-label <l>]... [--state open|closed] [--reason completed|not-planned（--state closed と一緒だけ）] [--milestone <m> | --no-milestone] [--parent <n> | --no-parent] [--allow-empty]");
        if (body !== undefined && !body.trim() && !allowEmpty) throw new Refused(EMPTY_BODY("edit"));
        // the app's save is checked against the version the body was read at; without it a save would put over a newer one unseen
        // without --rev: the revision the body file was read at (`view --body-out`), when it is a read of this very issue.
        // Never a revision fetched now, nor the one of some other read: either would pass with a body built from an older one
        const target = !direct && body !== undefined ? { workspaceId: (await workspace()).workspaceId, ref: issueRef(ref), change: asChange } : undefined;
        const read = target && bodyFile !== undefined && bodyFile !== "-" ? recordedBodyRead(env, bodyFile) : undefined;
        const recorded = read && target && read.workspaceId === target.workspaceId && read.ref === target.ref && read.change === target.change ? read.revision : undefined;
        const rev = explicitRev ?? recorded;
        if (!direct && body !== undefined && rev === undefined) {
          const flags = `${asChange ? " --change" : ""}${explicit !== undefined ? ` --workspace ${explicit}` : ""}`;
          throw new Refused(`backlog edit: --body-file には読んだ版が要ります。F=$(ops-kit backlog view ${ref.replace(/^#/, "")}${flags} --body-out) で本文のファイルを取り、そのファイルを直して --body-file "$F" に渡す（版は CLI が持つ）か、--rev に読んだ版を渡す`);
        }
        noSecrets(title, body, milestone ?? undefined, ...add);
        // a body that loses what the Issue had is not saved: read the Issue as it is now, before anything is sent
        if (body !== undefined) {
          let now: Detail;
          let own: boolean;
          if (direct) {
            now = await viewFromGithub(direct.gh, await githubRepo(), null, number(ref));
            own = await ownRepo();
          } else {
            const ws = await workspace();
            now = (await api("GET", `/${encodeURIComponent(issueRef(ref))}?workspaceId=${encodeURIComponent(ws.workspaceId)}${mark}`)) as Detail;
            // --workspace names a workspace: this clone's repository when its repository is origin's
            own = explicit === undefined ? await ownRepo() : !!ws.repository && ws.repository.toLowerCase() === (await repoName({ ...env, GH_REPO: undefined }, opts.cwd).catch(() => "")).toLowerCase();
          }
          // another repository than this clone's: its sections are not this config's, only null and Story Points are checked
          const sections = own && opts.pbiSections ? opts.pbiSections() : [];
          const lost = bodyLoss(now.issue.body, body, now.issue.labels.includes("type:pbi"), sections);
          if (lost) throw new Refused(`backlog edit: 保存しません — ${lost}。本文は ops-kit backlog view ${ref.replace(/^#/, "")}${explicit !== undefined ? ` --workspace ${explicit}` : ""} --json | jq -r .issue.body で取る`);
        }
        const input: Record<string, unknown> = {
          ...(title !== undefined && { title }),
          ...(body !== undefined && { body }),
          ...(body !== undefined && rev !== undefined && !direct && { expectedBodyRevision: rev }),
          ...((add.length || remove.length) && { labels: { add, remove } }),
          ...(state !== undefined && { state: state.toUpperCase() }),
          ...(reason && { stateReason: reason }),
          ...(milestone !== undefined && { milestone }),
          ...(parent !== undefined && { parent: parent === null ? null : number(parent) }),
        };
        if (!Object.keys(input).length) throw new Refused("変えるものを 1 つ以上渡してください");
        if (direct) {
          await editOnGithub(direct.gh, await githubRepo(), number(ref), { title, body, add, remove, ...(state !== undefined && { state: state.toUpperCase() as "OPEN" | "CLOSED" }), ...(reason && { stateReason: reason }), ...(milestone !== undefined && { milestone }), ...(parent !== undefined && { parent: parent === null ? null : number(parent) }) });
          io.out(`#${number(ref)} を保存しました`);
          return 0;
        }
        // after the save the file holds what was saved: its record moves to the new revision when the stored body is that
        // very body (another save in between is not this file's read), else it goes and the next edit needs a new read
        return await edit(ref, input, body !== undefined, (saved) => {
          if (target && bodyFile !== undefined && bodyFile !== "-") moveBodyRead(env, bodyFile, saved?.bodyRevision && saved.issue.body === body ? { ...target, revision: saved.bodyRevision } : null);
        });
      }
      case "comment": {
        const [ref] = args.splice(0, 1);
        const body = await text(take("--body-file"));
        if (!ref || !body?.trim() || args.length) throw new Refused("backlog comment <issue> --body-file <f|->");
        noSecrets(body);
        if (direct) {
          await commentOnGithub(direct.gh, await githubRepo(), number(ref), body);
          io.out(`#${number(ref)} にコメントを保存しました`);
          return 0;
        }
        const ws = await workspace();
        // the comment goes as this Task's (`taskProof`): the app ends only the turn of the Task that proves the question is its own
        await api("POST", `/${number(ref)}/comment${asChange ? "?change=1" : ""}`, { workspaceId: ws.workspaceId, text: body }, await taskProof(env, opts.fetch ?? fetch));
        io.out(`#${number(ref)} にコメントを保存しました`);
        return 0;
      }
      case "set": {
        const [ref, field, value, ...extra] = args;
        if (!ref || !field || value === undefined || extra.length) throw new Refused("backlog set <issue> <field> <value>");
        noSecrets(value);
        if (direct) {
          // an empty value empties the field: not a choice to check
          const chosen = value === "" ? value : (await choose({ [field]: value }))[field]!;
          await setField(direct.gh, await config(), number(ref), field, chosen, note);
          io.out(`#${number(ref)} を保存しました`);
          return 0;
        }
        // an empty value empties the field: the app sends a clear for null
        if (value === "") return await edit(ref, { fields: { [field]: null } });
        // GitHub's field type decides when it is sent (backlog-send.ts): a number only where the stored value is one
        const ws = await workspace();
        const d = (await api("GET", `/${encodeURIComponent(issueRef(ref))}?workspaceId=${encodeURIComponent(ws.workspaceId)}`)) as Detail;
        const numeric = typeof d.fields?.[field] === "number" && /^-?[0-9]+(\.[0-9]+)?$/.test(value);
        return await edit(ref, { fields: { [field]: numeric ? Number(value) : value } });
      }
      case "queue": {
        // the queue is the app's record: outside a Task there is no queue to place a PBI in
        if (!env.BACKLOG_URL) throw new Refused("queue はアプリの Task の中だけ（キューはアプリにしか無い。BACKLOG_URL が要る）");
        const first = has("--first");
        const last = has("--last");
        const numbers = [...new Set(args.splice(0).map((s) => (/^#?[0-9]+$/.test(s) ? Number(s.replace(/^#/, "")) : NaN)))];
        if (first === last || !numbers.length || numbers.some(Number.isNaN)) throw new UsageError(QUEUE_USAGE);
        const at = first ? "first" : "last";
        const ws = await workspace();
        const named = numbers.map((number) => ({ workspaceId: ws.workspaceId, number }));
        // one place request: the app moves the named PBIs and keeps the rest of its queue as it is
        const answer = (await api("PUT", "/queue", { place: { entries: named, at } })) as { items?: Array<{ workspaceId: string; number: number }> } | null;
        if (!Array.isArray(answer?.items)) throw new Unknown("backlog queue: アプリの答えにキューの items が無い。判定できません");
        const report = queuePlaceReport(answer.items, named, at);
        if (!report.ok) throw new Refused(`backlog queue: キューに続けて並ばなかった: ${report.notPlaced.map((n) => `#${n}`).join(" ")}（工程 Task が動いている行は動かない）`);
        for (const line of report.lines) io.out(line);
        return 0;
      }
      case "triage": {
        const { ref, priority, phase, parent, status, extra } = parseTriageArgs(args, !!opts.phase);
        if (!ref || !priority || extra.length) throw new Refused(`backlog ${triageUsage(!!opts.phase)}`);
        noSecrets(priority, phase, status);
        if (direct) {
          const c = await choose({ Priority: priority, ...(phase !== undefined && { Phase: phase }), Status: status || "Backlog" });
          await triage(direct.gh, await config(), number(ref), { priority: c.Priority!, ...(phase !== undefined && { phase: c.Phase! }), ...(parent ? { parent: number(parent) } : {}), status: c.Status! }, note);
          io.out(`#${number(ref)} を保存しました`);
          return 0;
        }
        const fields: Record<string, string> = { Priority: priority, ...(phase !== undefined && { Phase: phase }), Status: status || "Backlog" };
        return await edit(ref, { project: true, fields, ...(parent ? { parent: number(parent) } : {}) });
      }
      case "retry": {
        // a send GitHub refused waits held, and the Issue's edits after it with it: each failed one goes back
        const [ref, ...extra] = args;
        if (!ref || extra.length) throw new Refused("backlog retry <issue>");
        if (direct) throw new Refused("retry はアプリの Task の中だけ（BACKLOG_URL が無いので送り直すものがありません）");
        const ws = await workspace();
        const d = (await api("GET", `/${encodeURIComponent(issueRef(ref))}?workspaceId=${encodeURIComponent(ws.workspaceId)}`)) as Detail;
        const failed = (d.held ?? []).filter((h) => h.status === "failed");
        if (!failed.length) throw new Refused(`#${issueRef(ref)} に失敗で保留中の編集はありません`);
        let sent = 0;
        for (const h of failed) {
          try {
            await api("PATCH", `/${encodeURIComponent(issueRef(ref))}`, { workspaceId: ws.workspaceId, retry: { operation: h.operation } });
          } catch (e) {
            // the ones put back before stay put back: say so with why the rest stopped
            if (sent) io.out(`#${issueRef(ref)} の失敗した編集 ${failed.length} 件のうち ${sent} 件を送り直します。残りは止まりました`);
            throw e;
          }
          sent++;
        }
        io.out(`#${issueRef(ref)} の失敗した編集 ${failed.length} 件を送り直します`);
        return 0;
      }
      case "withdraw": {
        // a held post or edit taken back: nothing written to GitHub, the Issue's edits after it go on
        const reason = take("--reason") ?? "エージェントが中身を確かめて取り下げ";
        const [ref, ...extra] = args;
        if (!ref || extra.length || !reason.trim()) throw new Refused("backlog withdraw <issue> [--reason <文>]");
        noSecrets(reason);
        if (direct) throw new Refused("withdraw はアプリの Task の中だけ（BACKLOG_URL が無いので取り下げるものがありません）");
        const ws = await workspace();
        const d = (await api("GET", `/${encodeURIComponent(issueRef(ref))}?workspaceId=${encodeURIComponent(ws.workspaceId)}`)) as Detail;
        // a create last: the Issue's operations after it are taken back first
        const held = (d.held ?? []).filter((h) => h.status === "unknown" || h.status === "failed").sort((a, b) => Number(a.kind === "create") - Number(b.kind === "create"));
        if (!held.length) throw new Refused(`#${issueRef(ref)} に結果不明・失敗で保留中の編集はありません`);
        let done = 0;
        for (const h of held) {
          try {
            await api("PATCH", `/${encodeURIComponent(issueRef(ref))}`, { workspaceId: ws.workspaceId, withdraw: { operation: h.operation, reason } });
          } catch (e) {
            if (done) io.out(`#${issueRef(ref)} の保留中の編集 ${held.length} 件のうち ${done} 件を取り下げました。残りは止まりました`);
            throw e;
          }
          done++;
        }
        io.out(`#${issueRef(ref)} の保留中の編集 ${held.length} 件を取り下げました（GitHub には何も書いていません）`);
        return 0;
      }
      default:
        throw new Refused(`backlog のコマンドではありません: ${sub ?? "(なし)"}\n${BACKLOG_USAGE}`);
    }
  } catch (e) {
    io.err((e as Error).message);
    return e instanceof Refused || e instanceof UsageError ? 1 : 2;
  }
}

/** What `GET /api/backlog/records` answers: the stored records the kit's lint and parallel guard read instead of GitHub. */
export interface StoredRecords {
  workspaceId: string;
  /** `github`; any other = a backlog kept in the app only: no GitHub Issue or Project behind it. */
  service: string;
  repository: string;
  project: { owner: string; number: number };
  fetchedAt: number;
  /** The checkout's top level, against which a Task body's paths are read. */
  top: Array<{ name: string; dir: boolean }>;
  /** Every stored Issue (open and closed) as shown, with its fields in the workspace's Project (null = not in it). */
  issues: Array<{ number: number; title: string; url: string; state: "OPEN" | "CLOSED"; stateReason: string | null; body: string; labels: string[]; parent: number | null; subIssues: number[]; createdAt: string; updatedAt: string; closedAt: string | null; fields: Record<string, string | number | null> | null; change?: NonNullable<Detail["issue"]["change"]>; waitingSubIssues?: NonNullable<Detail["waitingSubIssues"]> }>;
  /** The stored Issues' comments as shown (with those not sent yet), oldest first. */
  comments: Array<{ issue: number; body: string; createdAt: string }>;
  /** Issues whose last read was not complete (404 / 403 / not read yet): what is stored of them is not current. */
  unread: number[];
  /** PBIs with a claim of /pbi-complete that the app does not count as work (a stage Task that ended left it): the guard counts none of their Tasks as at work. An older answer has none. */
  unheld?: number[];
  /** PBIs that wait for the person's reply (their stage Task is over and no answer came): what they hold is no other work to the guard. Absent or an older answer = none. */
  replyWaiting?: number[];
  pulls: Array<{ number: number; state: "OPEN" | "CLOSED" | "MERGED"; isDraft: boolean; labels: string[]; closes: number[]; mergeCommit: string | null; updatedAt: string; files: string[] | null }>;
  /** The checkout's `sharedFiles` (ops.config.json): an overlap only on these holds no one back. Absent = none. */
  shared?: string[];
  /**
   * The places of the PBIs that yielded on an overlap and can move now, as the app's own judgement before a start reads
   * them: `paths` of the PBI's Task `task` are kept for it since `since`. Absent = none. `yieldsTo`: the PBIs of what the
   * PBI waits for now (an open PR's Tasks, an open Task); the place does not hold those back. Absent = none known.
   */
  turns?: Array<{ pbi: number; since: string; task: number; paths: string[]; yieldsTo?: number[] }>;
}

/**
 * The stored records of the repository (`repo`, else GH_REPO, else BACKLOG_WORKSPACE, else origin) for the kit's checks; with `fresh`,
 * the app sends what it keeps and imports first, and when it cannot reach GitHub the stored records are answered with
 * `unsynced`. Throws BacklogUnknown when it cannot be told (no app, not imported, 5xx): a check then answers
 * "could not check" (exit 2), never a pass.
 */
export async function readRecords(env: Record<string, string | undefined>, opts: { fresh: boolean; repo?: string; cwd?: string; fetch?: Fetch }): Promise<StoredRecords & { unsynced: string | null }> {
  try {
    const api = client(env, opts.fetch ?? fetch);
    const looked = await findWorkspace(api, opts.repo ? { ...env, GH_REPO: opts.repo } : env, { cwd: opts.cwd });
    const ws = opts.fresh ? looked.ws : importedOnly(looked);
    const unsynced = opts.fresh ? await syncOrStored(api, ws) : null;
    return { ...((await api("GET", `/records?workspaceId=${encodeURIComponent(ws.workspaceId)}`)) as StoredRecords), unsynced };
  } catch (e) {
    throw e instanceof Unknown ? e : new Unknown((e as Error).message);
  }
}

/**
 * `POST /sync`: null once the app sent what it keeps and imported; the line to show when it could not reach
 * GitHub (424) — what is stored is answered then. Anything else it cannot tell (no app, 5xx, 401, not imported) throws.
 */
async function syncOrStored(api: ReturnType<typeof client>, ws: Sync): Promise<string | null> {
  try {
    await api("POST", "/sync", { workspaceId: ws.workspaceId });
    return null;
  } catch (e) {
    if (!(e instanceof Unknown) || e.status !== 424) throw e;
    return `GitHub 未同期: 保存値で答えます（最終同期 ${jst(ws.syncedAt)}。${e.message}）`;
  }
}

/**
 * Whether the app syncs the repository (`repo`, else as `readRecords`): its workspace, or null when the list does
 * not have it. A workspace the app gave (BACKLOG_WORKSPACE) that is not listed, and an app that cannot be asked, throw
 * BacklogUnknown: neither means the app does not know the repository.
 */
export async function appSync(env: Record<string, string | undefined>, opts: { repo?: string; fetch?: Fetch } = {}): Promise<{ workspaceId: string } | null> {
  try {
    const { ws, wanted, explicit } = await lookWorkspace(client(env, opts.fetch ?? fetch), opts.repo ? { ...env, GH_REPO: opts.repo } : env, {});
    if (!ws && explicit) throw new Unknown(wanted);
    return ws ? { workspaceId: ws.workspaceId } : null;
  } catch (e) {
    throw e instanceof Unknown ? e : new Unknown((e as Error).message);
  }
}

/**
 * The repository's row of the app's workspaces (`GET /syncs`: each one's sync state, no records read); throws when the app
 * does not have it. A workspace the app gave (BACKLOG_WORKSPACE) that is not listed is the same.
 */
async function findWorkspace(api: ReturnType<typeof client>, env: Record<string, string | undefined>, opts: { workspace?: string; cwd?: string }): Promise<Looked> {
  const looked = await lookWorkspace(api, env, opts);
  if (!looked.ws) throw new Unknown(looked.wanted);
  return { ...looked, ws: looked.ws };
}

interface Looked { ws: Sync; wanted: string; explicit: string | undefined }

/** The repository's row of the app's list, if it has one; `wanted`: the line that says it has not. */
async function lookWorkspace(api: ReturnType<typeof client>, env: Record<string, string | undefined>, opts: { workspace?: string; cwd?: string }) {
  // a Task on a workspace whose backlog is kept in the app is given its id: no repository to read it by
  const explicit = opts.workspace ?? (env.GH_REPO ? undefined : env.BACKLOG_WORKSPACE || undefined);
  const syncs = await listSyncs(api);
  const repo = explicit ? null : await repoName(env, opts.cwd);
  const ws = syncs.find((s) => (explicit ? s.workspaceId === explicit : s.repository?.toLowerCase() === repo!.toLowerCase()));
  return { ws, explicit, wanted: explicit ? `workspace ${explicit} がアプリにありません` : `${repo} のバックログはアプリに取り込まれていません（workspace の登録か --workspace <id>）` };
}

/** The app's workspaces with their sync state: `GET /syncs`, else (404) the old list route, once. */
async function listSyncs(api: ReturnType<typeof client>): Promise<Sync[]> {
  try {
    return ((await api("GET", "/syncs")) as { syncs: Sync[] }).syncs;
  } catch (e) {
    // for a daemon older than the kit, until it is promoted: the old route's `syncs` rows are the same
    if (e instanceof Refused && e.message.startsWith("backlog: 404")) return ((await api("GET", "")) as { syncs: Sync[] }).syncs;
    throw e;
  }
}

/** One never imported is unknown (exit 2), never "no items" or "not stored". */
function importedOnly({ ws }: Looked): Sync {
  if (ws.syncedAt === null) throw new Unknown(`${ws.repository ?? ws.workspaceId} はまだ取り込まれていません（同期 ${ws.sync.state}${ws.sync.reason ? `、${ws.sync.reason}` : ""}）。空の一覧や「保存されていない」として扱わない`);
  return ws;
}

/** A connection the sandbox refused (EPERM / EACCES), not an app that is down. */
function isSandboxRefusal(e: unknown): boolean {
  const code = (e as { code?: string }).code;
  const message = (e as Error).message ?? "";
  return code === "EPERM" || code === "EACCES" || /^(EPERM|EACCES)\b/.test(message);
}

/** The app's key from the file `BACKLOG_TOKEN_FILE` names ("" = none is asked for); it throws when the file cannot be read. */
export const appKey = (env: Record<string, string | undefined>): string => (env.BACKLOG_TOKEN_FILE ? readFileSync(env.BACKLOG_TOKEN_FILE, "utf8").trim() : "");

/**
 * The headers that say a request is this Task's (`OPS_KIT_TASK_ID`), with the proof the app asks for: the token of the
 * Task's own endpoint, read from the app for this call (it changes when the Task's runner starts again). {} outside a
 * Task and whenever the proof cannot be read — the request then goes as nobody's, and the app does for it only what it
 * does for any caller.
 */
export async function taskProof(env: Record<string, string | undefined>, f: Fetch): Promise<Record<string, string>> {
  const id = env.OPS_KIT_TASK_ID;
  if (!id || !env.BACKLOG_URL) return {};
  try {
    const key = appKey(env);
    const res = await f(new URL(`/api/tasks/${encodeURIComponent(id)}/mcp`, env.BACKLOG_URL).href, { headers: { ...(key && { authorization: `Bearer ${key}` }) }, signal: AbortSignal.timeout(10_000) });
    const token = res.ok ? ((await res.json()) as { token?: unknown } | null)?.token : undefined;
    return typeof token === "string" && token ? { "x-task-id": id, "x-task-token": token } : {};
  } catch {
    return {};
  }
}

/** Calls the app's backlog API: the parsed answer, or Refused (4xx) / Unknown (no app, 5xx, 424, not imported = 409 on a read). `extra`: headers added to the call. */
export function client(env: Record<string, string | undefined>, f: Fetch) {
  return async (method: string, path: string, body?: unknown, extra: Record<string, string> = {}): Promise<unknown> => {
    const base = env.BACKLOG_URL;
    if (!base) throw new Unknown("backlog: アプリの API の経路がありません（BACKLOG_URL がありません。アプリの Task の中で実行してください）。保存済みの値は読めません");
    let key = "";
    try {
      key = appKey(env);
    } catch {
      throw new Unknown(`backlog: アプリの鍵のファイルが読めません（BACKLOG_TOKEN_FILE）`);
    }
    let res: Response;
    try {
      res = await f(`${base.replace(/\/+$/, "")}${path}`, { method, headers: { "content-type": "application/json", ...(key && { authorization: `Bearer ${key}` }), ...extra }, ...(body !== undefined && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(120_000) });
    } catch (e) {
      const message = (e as Error).message;
      // a sandbox closing loopback (Codex's Auto): an approved rerun reaches the app, so say so instead of asking the user
      if (isSandboxRefusal(e)) throw new Unknown(`backlog: アプリに届きません（${message}）。サンドボックスがこのホストのアプリ（BACKLOG_URL）への接続を止めています。ランナーの承認つきの実行で同じコマンドを 1 回やり直してください（Codex は承認を求める実行。利用者に聞かない）。判定できません`);
      throw new Unknown(`backlog: アプリに届きません（${message}）。判定できません`);
    }
    const answer = await res.json().catch(() => null);
    if (res.ok) return answer;
    const message = `backlog: ${res.status} ${(answer as { error?: string } | null)?.error ?? res.statusText}`;
    // 409 on a read / a fresh, and 424, are a backlog not imported or not readable now: unknown, never "none"
    if (res.status >= 500 || res.status === 424 || res.status === 401 || (res.status === 409 && (method === "GET" || path === "/sync"))) throw new Unknown(message, res.status);
    throw new Refused(message, res.status);
  };
}

/**
 * The GitHub repositories the app syncs, with their workspace (GET /api/backlog/syncs): what the gh
 * guard stops a direct backlog write to, besides the Task's own. Null when the app cannot be asked (no BACKLOG_URL,
 * not reached, 4xx / 5xx, no answer in 5 seconds): the guard then judges the workspace only, and does not hold gh up
 * for as long as an `ops-kit backlog` command waits.
 */
export async function syncedRepositories(env: Record<string, string | undefined>, f: Fetch = fetch): Promise<Array<{ repository: string; workspaceId: string }> | null> {
  try {
    const list = { syncs: await listSyncs(client(env, (url, init) => f(url, { ...init, signal: AbortSignal.timeout(5_000) }))) };
    return list.syncs.flatMap((s) => (s.backlog === "github" && s.repository !== null ? [{ repository: s.repository, workspaceId: s.workspaceId }] : []));
  } catch {
    return null;
  }
}

/**
 * The app's API from its origin (BACKLOG_URL ends in `/api/backlog`; the merge-grant routes are beside it), answering
 * within `waitMs` (5 seconds unless the call waits on a read of the person's words).
 */
function appRoot(env: Record<string, string | undefined>, f: Fetch, waitMs = 5_000) {
  const base = env.BACKLOG_URL ? new URL(env.BACKLOG_URL).origin : env.BACKLOG_URL;
  return client({ ...env, BACKLOG_URL: base }, (url, init) => f(url, { ...init, signal: AbortSignal.timeout(waitMs) }));
}

/** The daemon's GitHub wait (GET /api/github/wait): `until` (epoch ms) and its reason; null = no wait, or the app cannot be asked (not reached, 4xx / 5xx, no answer in 2 seconds): the read goes on as it did. */
export async function githubWait(env: Record<string, string | undefined>, f: Fetch = fetch): Promise<{ until: number; reason: "primary" | "secondary" | "transient" } | null> {
  try {
    const a = (await appRoot(env, f, 2_000)("GET", "/api/github/wait")) as { until?: unknown; reason?: unknown } | null;
    // a time already past, or one a Date cannot hold, is no wait
    if (typeof a?.until !== "number" || !Number.isFinite(new Date(a.until).getTime()) || a.until <= Date.now()) return null;
    return { until: a.until, reason: a.reason === "secondary" || a.reason === "transient" ? a.reason : "primary" };
  } catch {
    return null;
  }
}

/** Tells the app a limit or an outage a `gh` call met (POST /api/github/wait): the kind and the time GitHub gave, nothing of the call. Every failure is dropped. */
export async function reportGithubFailure(env: Record<string, string | undefined>, kind: "primary" | "secondary" | "transient", until: number | null, f: Fetch = fetch): Promise<void> {
  try {
    await appRoot(env, f, 2_000)("POST", "/api/github/wait", { kind, until });
  } catch {}
}

/**
 * How long the merge-grant read waits for the app. The app holds a GET /api/merge-grants while the person's words are
 * being read, for at most `CONSENT_WAIT_CAP_MS` (packages/core/src/server/merge-consent.ts, 110 seconds), and cannot be
 * asked for its settings here, so this is fixed above that (a test ties the two). With
 * nothing being read the app answers at once.
 */
export const GRANT_WAIT_MS = 150_000;

/**
 * Whether the app has a record of the person's merge grant (`kind`: merge / answer) to this Task for `target` of
 * `repo`, the repository about to be written to (GET /api/merge-grants). A merge or answer grant holds for the head the
 * PR had when it was given: `head` is the head about to be merged or named by the mark, and a grant of another head does
 * not answer. Null when the app cannot be asked (no BACKLOG_URL or task id, not reached,
 * 4xx / 5xx, no answer in `GRANT_WAIT_MS`). The Task is the one OPS_KIT_TASK_ID names: this keeps a slip from passing, it is
 * no fence (docs/design/permission-modes.md, "Merge grants").
 */
export async function mergeGranted(env: Record<string, string | undefined>, repo: string, kind: string, target: number, f: Fetch = fetch, head?: string): Promise<boolean | null> {
  try {
    const q = new URLSearchParams({ taskId: env.OPS_KIT_TASK_ID ?? "", repo, kind, target: String(target), ...(head !== undefined ? { head } : {}) });
    const a = (await appRoot(env, f, GRANT_WAIT_MS)("GET", `/api/merge-grants?${q}`)) as { granted?: unknown } | null;
    return typeof a?.granted === "boolean" ? a.granted : null;
  } catch {
    return null;
  }
}

/** The repository the backlog commands act on: GH_REPO, else origin; GitHub is never asked for it. */
export async function repoName(env: Record<string, string | undefined>, cwd?: string): Promise<string> {
  const noGh = { run: async () => { throw new Unknown("リポジトリが分かりません（GH_REPO を設定するか、origin のあるディレクトリで実行するか、--workspace <id>）"); } } as unknown as Parameters<typeof repoOf>[0];
  const r = await repoOf(noGh, env, cwd);
  return `${r.owner}/${r.name}`;
}

const jst = (at: number | null) => (at === null ? "未取得" : new Date(at).toLocaleString("sv-SE", { timeZone: "Asia/Tokyo" }) + " JST");

function freshness(ws: Sync): string {
  // on a work machine the records are a copy of the instance's: 最終取得 is then the instance's own last import
  const copy = ws.sync.replica ? `  写し（${jst(ws.sync.replica.takenAt)} に取得。書いた分は EC2 から送られる）` : "";
  return `# ${ws.repository ?? "?"}  最終取得 ${jst(ws.syncedAt)}  同期 ${ws.sync.state}${ws.sync.reason ? `（${ws.sync.reason}）` : ""}  送信待ち ${ws.sync.pendingCount}${ws.syncing ? "  取込み中" : ""}${copy}`;
}

/** One Issue as `backlog view` shows it: the app's stored one, or GitHub's own without BACKLOG_URL (`sync.state` "github"). */
export interface Detail {
  /** The workspace the app answered from; absent in GitHub's own (without BACKLOG_URL). */
  workspaceId?: string;
  /** The body's version as the app shows it; absent in GitHub's own (without BACKLOG_URL). */
  bodyRevision?: string;
  issue: { number: number; title: string; state: string; stateReason?: string | null; labels: string[]; milestone: string | null; parent: number | null; subIssues: number[]; body: string; url: string; change?: { head: string; base: string; mergeCommit: string | null; mergedAt: string | null; reviewedHead: string | null; pr?: number | null; reportedAt?: string | null } };
  /** A local change's branch tips now; absent / null otherwise. */
  changeRefs?: { head: string | null; base: string | null } | null;
  /** The workspace keeps its changes in the app (its setting `localChanges`); absent on GitHub's own. */
  localChanges?: boolean;
  /** `recorded`: a `## 回答` the app has its own record of writing; absent in GitHub's own (without BACKLOG_URL), where nothing is on record. */
  comments: Array<{ id: string; body: string; createdAt: string; screen?: true; recorded?: true; recordedQuestion?: true }>;
  fields: Record<string, string | number | null> | null;
  fetchedAt: number | null;
  localId: string | null;
  pending: number;
  waitingSubIssues?: Array<{ localId: string | null; number: number; title: string; state: string }>;
  /** The edits held, not sent; none in GitHub's own (without BACKLOG_URL). */
  held?: Array<{ operation: string; kind: "create" | "set" | "comment"; field: string | null; status: "conflict" | "failed" | "unknown"; reason: string | null }>;
  sync: { state: string; reason: string | null; lastSuccessfulSync: number | null };
}

/** A close that was not a completion; completed and none read as before. */
const REASON = { NOT_PLANNED: " not planned", DUPLICATE: " duplicate" } as const;
const HELD = { conflict: "競合", failed: "失敗", unknown: "結果不明" } as const;
const HELD_KIND = { create: "新規作成", comment: "コメント", artifact: "成果物" } as const;

/**
 * What a `## 回答` is, said on its time line: one the app has on record is an answer to go on from; any other is a
 * comment somebody wrote on the service — read as material, it decides nothing.
 */
const answerMark = (c: { body: string; recorded?: true; recordedQuestion?: true }) => (c.recorded ? `（${ANSWER_ON_RECORD}）` : c.recordedQuestion ? `（${DECISION_ON_RECORD}）` : c.body.trimStart().startsWith("## 回答") ? "（記録なし: 参考）" : "");
/**
 * A body as the view prints it: a line of it that begins like the line the view puts before each comment (`----- `) is
 * printed with a `\\` in front, also behind spaces or characters that do not show, so nothing written in a body can pass for a comment's time line or its mark.
 */
const printed = (body: string) => body.replace(/^([\s\p{Cf}]*)-----/gmu, "$1\\-----");

export function formatDetail(d: Detail): string {
  const i = d.issue;
  const at = d.sync.lastSuccessfulSync === null ? "未取得" : new Date(d.sync.lastSuccessfulSync).toLocaleString("sv-SE", { timeZone: "Asia/Tokyo" }) + " JST";
  return [
    `#${i.number || d.localId} ${i.title} [${i.state}${REASON[i.stateReason as keyof typeof REASON] ?? ""}]`,
    ...(i.change ? [changeLine(i.change, d.changeRefs ?? null)] : []),
    `labels: ${i.labels.join(", ") || "-"}  milestone: ${i.milestone ?? "-"}  parent: ${i.parent ? `#${i.parent}` : "-"}`,
    `fields: ${d.fields ? Object.entries(d.fields).map(([k, v]) => `${k}=${v ?? "-"}`).join(", ") : "-"}`,
    `最終取得 ${at}  同期 ${d.sync.state}${d.sync.reason ? `（${d.sync.reason}）` : ""}  送信待ち ${d.pending}`,
    ...(d.waitingSubIssues ?? []).map((w) => `送信待ち ${w.number ? `#${w.number}` : w.localId} ${w.title}`),
    ...(d.held ?? []).map((h) => `保留: ${h.kind === "set" ? h.field : HELD_KIND[h.kind]} ${HELD[h.status]}${h.reason ? `（${h.reason}）` : ""}`),
    "",
    printed(i.body),
    ...d.comments.flatMap((c) => ["", `----- ${c.createdAt}${answerMark(c)}`, printed(c.body)]),
  ].join("\n");
}

/** A local change's line: its branches and their tips now, or the commit it was merged as. */
function changeLine(c: NonNullable<Detail["issue"]["change"]>, refs: Detail["changeRefs"]): string {
  const sha = (x: string | null | undefined) => (x ? x.slice(0, 7) : "なし");
  const tips = c.mergeCommit ? `MERGED ${c.mergeCommit.slice(0, 7)} (reviewed ${sha(c.reviewedHead)})` : `head ${sha(refs?.head)} base ${sha(refs?.base)}`;
  return `変更: ${c.head} → ${c.base}  ${tips}${c.pr ? `  PR #${c.pr}` : ""}${c.reportedAt ? `  reported ${c.reportedAt}` : ""}`;
}

function issueRef(s: string): string {
  return /^#?[0-9]+$/.test(s) ? s.replace(/^#/, "") : s;
}

function number(s: string): number {
  if (!/^#?[0-9]+$/.test(s)) throw new Refused(`Issue 番号ではありません: ${s}`);
  return Number(s.replace(/^#/, ""));
}

function fieldPair(s: string): [string, string] {
  const at = s.indexOf("=");
  if (at <= 0) throw new Refused(`--field は <name>=<value>: ${s}`);
  return [s.slice(0, at), s.slice(at + 1)];
}
