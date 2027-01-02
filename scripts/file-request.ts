import { currentRepo } from "./repo.ts";
/**
 * Files a request Issue (type:request) from a scheduled check, unless an open request has the same title — the check
 * builds the same title for the same finding (merge-audit and the other checks that import this). Through scripts/setup/request_issue.sh.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRecords } from "../ops-kit/src/backlog-client.ts";

/** An open request: `ref` is `#N`, or the localId of one stored in the app that GitHub has not numbered yet. */
export type OpenRequest = { ref: string; title: string };

/** The ref of the open request with this title, or null. */
export function alreadyFiled(title: string, open: OpenRequest[]): string | null {
  return open.find((i) => i.title === title)?.ref ?? null;
}

type Exec = (cmd: string[]) => Promise<{ out: string; code: number }>;

async function run(cmd: string[], env?: Record<string, string | undefined>): Promise<{ out: string; code: number }> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "inherit", ...(env ? { env } : {}) });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return { out, code };
}

export interface FileDeps {
  env: Record<string, string | undefined>;
  exec: Exec;
  /** The app's stored records (`GET /api/backlog/records`), read after `backlog list --fresh` has synced. */
  records: (env: Record<string, string | undefined>) => Promise<{ issues: Array<{ number: number; title: string; state: string; labels: string[]; body?: string }> }>;
  /** Where request_issue.sh's output goes (stdout when not given). */
  out?: (text: string) => void;
  /** The repository the requests are in (owner/name); not given: currentRepo(). */
  repo?: string;
}

const CLI = join(import.meta.dir, "..", "ops-kit", "src", "cli.ts");

export const FILE_DEPS: FileDeps = { env: process.env, exec: run, records: (env) => readRecords(env, { fresh: false }) };

/** FILE_DEPS for another repository: its reads and comments name it (`repo`), and the commands it runs get it as `GH_REPO`. */
export const fileDepsFor = (repo: string): FileDeps => {
  const env = { ...process.env, GH_REPO: repo };
  return { ...FILE_DEPS, env, repo, exec: (cmd) => run(cmd, env) };
};

const repoOf = (deps: FileDeps): string => deps.repo ?? currentRepo();

/**
 * The app's requests of this Task: the stored type:request Issues (open and closed) and the creates GitHub has not numbered
 * (each with its state and body: a create stays in `creates` after it is closed here). When the app does not answer nothing
 * is read: falling back to GitHub would make two sources for one judgement.
 */
async function appRequests(deps: FileDeps): Promise<{ stored: Array<{ number: number; title: string; state: string; labels: string[]; body?: string }>; creates: Array<{ localId: string; title: string; state: string; body: string }> }> {
  const listed = await deps.exec(["bun", CLI, "backlog", "list", "--fresh", "--json"]);
  if (listed.code !== 0) throw new Error(`アプリから開いている要望を読めなかった（ops-kit backlog list exit ${listed.code}）。判定できないので起票しない`);
  const ws = JSON.parse(listed.out) as { creates?: Array<{ localId: string; title: string }> };
  const stored = await deps.records(deps.env).catch((e: Error) => {
    throw new Error(`アプリから開いている要望を読めなかった（${e.message}）。判定できないので起票しない`);
  });
  const creates: Array<{ localId: string; title: string; state: string; body: string }> = [];
  for (const c of ws.creates ?? []) {
    const viewed = await deps.exec(["bun", CLI, "backlog", "view", c.localId, "--json"]);
    if (viewed.code !== 0) throw new Error(`アプリから ${c.localId} を読めなかった（ops-kit backlog view exit ${viewed.code}）。判定できないので起票しない`);
    const issue = (JSON.parse(viewed.out) as { issue: { state: string; body?: string } }).issue;
    creates.push({ localId: c.localId, title: c.title, state: issue.state, body: issue.body ?? "" });
  }
  return { stored: stored.issues, creates };
}

/**
 * The open requests. In the app's Task (BACKLOG_URL) they are what the app stores — an Issue `ops-kit request` made is
 * stored there and reaches GitHub later, or never (a backlog kept in the app) — : the stored open type:request Issues,
 * and the open creates GitHub has not numbered yet (they carry no labels: any type, compared by title). When the app does
 * not answer nothing is filed: falling back to GitHub would make two sources for one judgement. Outside, GitHub's REST.
 */
export async function openRequests(deps: FileDeps = FILE_DEPS): Promise<OpenRequest[]> {
  if (deps.env.BACKLOG_URL) {
    const { stored, creates } = await appRequests(deps);
    return [
      ...stored.filter((i) => i.state === "OPEN" && i.labels.includes("type:request")).map((i) => ({ ref: `#${i.number}`, title: i.title })),
      ...creates.filter((c) => c.state === "OPEN").map((c) => ({ ref: c.localId, title: c.title })),
    ];
  }
  // REST, not GraphQL: the GraphQL budget is shared with the Project tools (--paginate prints one array per page).
  const listed = await deps.exec(["gh", "api", "-X", "GET", `repos/${repoOf(deps)}/issues`, "-f", "state=open", "-f", "labels=type:request", "-f", "per_page=100", "--paginate", "--jq", ".[] | {number, title}"]);
  if (listed.code !== 0) throw new Error(`開いている要望を読めなかった（gh api exit ${listed.code}）`);
  return listed.out.split("\n").filter(Boolean).map((l) => {
    const i = JSON.parse(l) as { number: number; title: string };
    return { ref: `#${i.number}`, title: i.title };
  });
}

/** A closed request: its ref (`#N`, or the localId of a create GitHub has not numbered) and its body. */
export type ClosedRequest = { ref: string; body: string };

/**
 * The closed requests whose title starts with `titlePrefix`, whatever closed them (completed or declined): what a check reads
 * to tell that a finding it already had an answer to. In the app's Task the same reads as openRequests; outside, GitHub's REST.
 * A read that fails throws, as openRequests does: a check that cannot read them files nothing.
 */
export async function closedRequests(titlePrefix: string, deps: FileDeps = FILE_DEPS): Promise<ClosedRequest[]> {
  if (deps.env.BACKLOG_URL) {
    const { stored, creates } = await appRequests(deps);
    return [
      ...stored.filter((i) => i.state === "CLOSED" && i.labels.includes("type:request") && i.title.startsWith(titlePrefix)).map((i) => ({ ref: `#${i.number}`, body: i.body ?? "" })),
      ...creates.filter((c) => c.state === "CLOSED" && c.title.startsWith(titlePrefix)).map((c) => ({ ref: c.localId, body: c.body })),
    ];
  }
  const listed = await deps.exec(["gh", "api", "-X", "GET", `repos/${repoOf(deps)}/issues`, "-f", "state=closed", "-f", "labels=type:request", "-f", "per_page=100", "--paginate", "--jq", ".[] | select(.pull_request | not) | {number, title, body}"]);
  if (listed.code !== 0) throw new Error(`閉じた要望を読めなかった（gh api exit ${listed.code}）`);
  return listed.out.split("\n").filter(Boolean).map((l) => JSON.parse(l) as { number: number; title: string; body: string | null }).filter((i) => i.title.startsWith(titlePrefix)).map((i) => ({ ref: `#${i.number}`, body: i.body ?? "" }));
}

/**
 * What filing did: the new Issue's number (null when request_issue.sh printed none; `localId` = the app stored it and
 * GitHub has not numbered it yet), or the open request with the same title (`#N` or a localId).
 */
export type Filed = { filed: number | null; localId?: string } | { open: string };

/** The number in request_issue.sh's `要望を作成: #N` line, or null. */
export function filedNumber(out: string): number | null {
  const m = /要望を作成: #(\d+)/.exec(out);
  return m ? Number(m[1]) : null;
}

/** The localId in request_issue.sh's output (the app stored the request and GitHub has not numbered it yet), or null. */
export function filedLocalId(out: string): string | null {
  return /localId (\S+?)(?:[。）)]|$)/m.exec(out)?.[1] ?? null;
}

export async function fileRequest(req: { title: string; body: string }, deps: FileDeps = FILE_DEPS): Promise<Filed> {
  const existing = alreadyFiled(req.title, await openRequests(deps));
  if (existing !== null) return { open: existing }; // the caller says so (its own wording)
  const dir = mkdtempSync(join(tmpdir(), "switchboard.file-request."));
  try {
    writeFileSync(join(dir, "body.md"), req.body);
    const filed = await deps.exec(["bash", join(import.meta.dir, "setup", "request_issue.sh"), req.title, join(dir, "body.md")]);
    (deps.out ?? ((o: string) => process.stdout.write(o)))(filed.out);
    // It can fail after the Issue exists (setting the Project Status): its output above then names the Issue.
    if (filed.code !== 0) throw new Error(`request_issue.sh exit ${filed.code}。上に「要望を作成: #N」があれば Issue はできている`);
    const local = filedLocalId(filed.out);
    return { filed: filedNumber(filed.out), ...(local ? { localId: local } : {}) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * A comment on an open request (`#N`, or in the app's Task a localId too). In the app's Task through `ops-kit backlog
 * comment` (the app sends it to GitHub later), outside through `gh issue comment`.
 */
export async function commentRequest(ref: string, body: string, deps: FileDeps = FILE_DEPS): Promise<void> {
  const issue = ref.replace(/^#/, "");
  if (!deps.env.BACKLOG_URL && !/^\d+$/.test(issue)) throw new Error(`${ref} は番号が無いのでアプリの外からコメントできない`);
  const dir = mkdtempSync(join(tmpdir(), "switchboard.comment-request."));
  try {
    writeFileSync(join(dir, "body.md"), body);
    const f = join(dir, "body.md");
    const r = await deps.exec(deps.env.BACKLOG_URL ? ["bun", CLI, "backlog", "comment", issue, "--body-file", f] : ["gh", "issue", "comment", issue, "-R", repoOf(deps), "--body-file", f]);
    if (r.code !== 0) throw new Error(`${ref} にコメントできなかった（exit ${r.code}）`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Comments on an open request and closes it as completed. In the app's Task through `ops-kit backlog comment` and
 * `backlog edit --state closed`, outside through `gh issue comment` and `gh issue close`. `body` null: the comment is
 * already there (a close that failed after it), only the close is retried.
 */
export async function closeRequest(ref: string, body: string | null, deps: FileDeps = FILE_DEPS): Promise<void> {
  if (body !== null) await commentRequest(ref, body, deps);
  const issue = ref.replace(/^#/, "");
  const r = await deps.exec(deps.env.BACKLOG_URL ? ["bun", CLI, "backlog", "edit", issue, "--state", "closed", "--reason", "completed"] : ["gh", "issue", "close", issue, "-R", repoOf(deps), "--reason", "completed"]);
  if (r.code !== 0) throw new Error(`${ref} を閉じられなかった（exit ${r.code}）`);
}

/** The text of an open request, its body and comments (in the app's Task, a comment not sent yet is among them): to tell what was already said. */
export async function requestText(ref: string, deps: FileDeps = FILE_DEPS): Promise<string> {
  const issue = ref.replace(/^#/, "");
  if (deps.env.BACKLOG_URL) {
    const r = await deps.exec(["bun", CLI, "backlog", "view", issue, "--json"]);
    if (r.code !== 0) throw new Error(`アプリから ${ref} を読めなかった（ops-kit backlog view exit ${r.code}）`);
    const v = JSON.parse(r.out) as { issue: { body: string }; comments?: Array<{ body: string }> };
    return [v.issue.body, ...(v.comments ?? []).map((c) => c.body)].join("\n");
  }
  if (!/^\d+$/.test(issue)) throw new Error(`${ref} は番号が無いのでアプリの外から読めない`);
  const r = await deps.exec(["gh", "issue", "view", issue, "-R", repoOf(deps), "--json", "body,comments", "-q", '[.body, .comments[].body] | join("\\n")']);
  if (r.code !== 0) throw new Error(`${ref} を読めなかった（gh issue view exit ${r.code}）`);
  return r.out;
}
