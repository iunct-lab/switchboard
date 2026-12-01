/**
 * Sends the backlog edits kept here (db/schema.ts `backlog_operations`) to GitHub, oldest first. The operations of one
 * Issue go one after the other: one not done (held, failed, waiting for its time) holds the ones after it, so an answer's
 * label comes off only after the answer is posted. No database transaction is open while GitHub is asked.
 *
 * - A `set` is checked before and after: the field's value on GitHub is read; already the value
 *   → done; no longer the `base` it was made on → `conflict`, held and nothing written. Only that field is written, and
 *   read again: another value then → `conflict` (someone wrote between the read and the write; what they wrote may
 *   have been overwritten — GitHub has no conditional write, so this cannot be prevented; for the fields with an edit
 *   history (the Issue's fields and a Project item's Status) the read after the write finds their edit as `overwritten`).
 * - A `create` / `comment` carries an invisible marker with the operation's id (not a secret: it signs nothing in).
 *   Its answer lost (an outage after the request went out, a restart while `sending`) → `unknown`: before anything is
 *   posted again, every Issue / comment written since the operation was made is read for the marker. Found → done with
 *   its id; every page read and not found → posted again with the same marker, and the marked ones read again:
 *   two found (the first one was made after all), the later one is closed / deleted; not all read → still `unknown`,
 *   looked for again by the next send. The error that made it `unknown` is kept in front of the later looks' (`firstError`).
 * - A limit (429, a secondary limit) stops the run until GitHub's time (`Limit`), and so does GitHub not reached at all
 *   (no connection: nothing left, so a post waits as it is, not unknown) and the login refused (401: asked again by the
 *   next send, nothing failed for it); a permission refused on one thing (403) or a refused input (4xx) → `failed`,
 *   not sent again by itself; an outage → a `set` waits and is tried again, at most MAX_ATTEMPTS times.
 * - An `artifact` (a closed PBI's report on its Issue) is sent with `gh issue artifact` (GitHub has no API for it): never
 *   to a public repository, never a copy holding a value that signs in; one already there under its name is done, which
 *   is also how a lost answer is settled (no marker is put into the document). It holds nothing else of its Issue back.
 * - A create's Project item, parent and state are sent after the Issue with the same operation: each step is the same
 *   when sent twice, and the Issue's id is kept (`remoteId`) as soon as GitHub gives it.
 */
import type { BacklogIssueData, BacklogSource } from "@switchboard/protocol";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BacklogArtifactPayload, BacklogOperation, BacklogOperationStatus, BacklogOverwritten, Db } from "./db.ts";
import { artifactName, type BacklogCreatePayload } from "./backlog-edit.ts";
import type { GhRunner } from "./backlog-gh.ts";
import { backlogFieldValue, sameBacklogValue } from "./backlog-merge.ts";
import { parseIncluded, responseOf, retryAtFromResponse, type GithubResponse } from "../../../ops-kit/src/gh.ts";
import { fieldValue, type Field } from "../../../ops-kit/src/set.ts";
import { checkForgeOperation, ForgeRefused, ForgeUnsupported, textsOf, type ForgeImpl, type ForgeKind, type ForgeOperation, type ForgeTarget } from "../../../ops-kit/src/forge.ts";
import { createGitlabIssue, findGitlabMarked, GitlabError, gitlabId, gitlabMilestoneId, glabApi, postGitlabNote, projectPath, readGitlabIssue, runGlab, statusOf, updateGitlabIssue, type Sh } from "../../../ops-kit/src/forge-gitlab.ts";

/** Tries of an operation whose request failed with an outage before it is `failed`. */
const MAX_ATTEMPTS = 5;
const marker = (id: string) => `<!-- switchboard-op:${id} -->`;
const marked = (body: string, id: string) => `${body}\n\n${marker(id)}`;

const FIRST = "最初の失敗: ";
const LOOK = " / 照合: ";
/**
 * The error an operation still `unknown` is held with: the one that first made it `unknown` stays in front, the
 * look that left it so (`now`) after it — a later look does not write over why it was held. Any other op: `now`.
 */
export function firstError(op: Pick<BacklogOperation, "status" | "error">, now: string): string {
  if (op.status !== "unknown" || !op.error) return now;
  const first = op.error.startsWith(FIRST) ? op.error.slice(FIRST.length).split(LOOK)[0]! : op.error;
  return `${FIRST}${first.slice(0, 200)}${LOOK}${now}`.slice(0, 300);
}

/**
 * Of the posts carrying an operation's marker, the first made (by `order`) is kept and the rest dropped (an
 * Issue closed, a comment deleted): a post made again while the first one was carried out and showed late, or both
 * answers lost. Resolves to the one kept. A drop that fails goes to `failed` (a limit is kept for the run) and the rest
 * are left: the one kept is the operation's either way.
 */
async function keepFirst<T>(hits: T[], order: (a: T, b: T) => number, drop: (x: T) => Promise<unknown>, onWrite: () => void, failed: (e: unknown) => void): Promise<T> {
  const [kept, ...rest] = [...hits].sort(order);
  try {
    for (const x of rest) {
      await drop(x);
      onWrite();
    }
  } catch (e) {
    failed(e);
  }
  return kept!;
}
const byCreated = (a: { created_at?: string }, b: { created_at?: string }) => String(a.created_at).localeCompare(String(b.created_at));
const byNumber = (a: { number: number }, b: { number: number }) => a.number - b.number;
const byId = (a: Record<string, unknown>, b: Record<string, unknown>) => (a.id as number) - (b.id as number);
const byIid = (a: Record<string, unknown>, b: Record<string, unknown>) => (a.iid as number) - (b.iid as number);

/**
 * The run stops and the operation waits as it was (not a try): `limit` = GitHub said to wait until `until` (its answer
 * in `response`, for the host's wait); `offline` = GitHub was not reached (the repository waits a minute); `auth` = the
 * login was refused (401) — asked again by the next send, not by a time; `off` = the workspace's GitHub sync was turned
 * off before the write went out. A permission refused on one thing is not this:
 * that operation is failed.
 */
export class Limit extends Error {
  constructor(readonly until: number, readonly kind: "limit" | "offline" | "auth" | "off" = "limit", readonly response?: GithubResponse) {
    super(kind === "auth" ? "GitHub のログインが通らないため送りません（次の送信で確かめ直します）" : kind === "off" ? "GitHub 同期を無効にしたので送りません" : `GitHub の利用制限か接続できないため ${new Date(until).toISOString()} まで送りません`);
  }
}

/**
 * gh got no answer because it could not connect: the request never left, whatever it was. Read from gh's own wording;
 * a wording not matched makes a post `unknown` (looked for, never posted twice), not lost.
 */
const unreached = (r: GithubResponse) => r.status === undefined && /error connecting|could not resolve|connection refused|no such host|network is unreachable|gh を起動できません/i.test(r.message ?? "");

class CallError extends Error {
  constructor(message: string, readonly response: GithubResponse) {
    super(message);
  }
}

type Outcome = { status: BacklogOperationStatus; error?: string | null; retryAt?: number | null; remoteId?: string | null; overwritten?: BacklogOverwritten | null; record?: { externalId: string; remote: unknown } };

/** A call's answer with the time GitHub answered it (its `date` header; null when the answer carried none). */
async function callWith(gh: GhRunner, cwd: string, args: string[]): Promise<{ data: any; date: string | null }> {
  const r = await gh(["api", ...args.slice(0, 1), "--include", ...args.slice(1)], cwd);
  const { body, headers } = parseIncluded(r.stdout);
  if (r.code !== 0) throw new CallError(`gh api ${args[0]}: ${(r.stderr.trim() || `exit ${r.code}`).slice(0, 200)}`, responseOf(r.stdout, r.stderr));
  const data = body.trim() ? JSON.parse(body) : null;
  // GitHub answered (200) and refused the request in its errors: an input / not found, or a limit (RATE_LIMITED) —
  // not an outage
  if (args[0] === "graphql" && (!data?.data || data.errors?.length)) throw new CallError(`gh api graphql: ${String(data?.errors?.[0]?.message ?? "no data").slice(0, 200)}`, { status: 200, errors: data?.errors, message: String(data?.errors?.[0]?.message ?? "") });
  return { data: args[0] === "graphql" ? data.data : data, date: headers.date ?? null };
}
const call = async (gh: GhRunner, cwd: string, args: string[]): Promise<any> => (await callWith(gh, cwd, args)).data;

const vars = (v: Record<string, string | number>) => Object.entries(v).flatMap(([k, x]) => (typeof x === "number" ? ["-F", `${k}=${x}`] : ["-f", `${k}=${x}`]));
/** A read asks for what GitHub charged (`rateLimit.cost`) so the call's record holds the points. Only a query has the field: `rateLimit` is not on a mutation, which GitHub refuses with it. */
export const withCost = (query: string) => (query.startsWith("query") ? query.replace(/\}\s*$/, " rateLimit{ cost } }") : query);
const graphqlWith = (gh: GhRunner, cwd: string, query: string, v: Record<string, string | number> = {}) => callWith(gh, cwd, ["graphql", "-f", `query=${withCost(query)}`, ...vars(v)]);
const graphql = async (gh: GhRunner, cwd: string, query: string, v: Record<string, string | number> = {}) => (await graphqlWith(gh, cwd, query, v)).data;

const ISSUE_Q = "query($o:String!,$r:String!,$n:Int!){ repository(owner:$o,name:$r){ issue(number:$n){ id title body state stateReason milestone{ title } parent{ id number } labels(first:100){ nodes{ name } } } } }";
const PROJECT_Q = "query($o:String!,$p:Int!){ repositoryOwner(login:$o){ ... on ProjectV2Owner{ projectV2(number:$p){ id fields(first:50){ nodes{ ... on ProjectV2FieldCommon{ id name dataType } ... on ProjectV2SingleSelectField{ options{ id name } } } } } } } }";
const ITEM_Q = "query($i:ID!,$f:String!){ node(id:$i){ ... on ProjectV2Item{ fieldValueByName(name:$f){ ... on ProjectV2ItemFieldSingleSelectValue{ name } ... on ProjectV2ItemFieldNumberValue{ number } ... on ProjectV2ItemFieldTextValue{ text } ... on ProjectV2ItemFieldDateValue{ date } } } } }";
/**
 * The read after a write: the field's value now, and what the edit history holds since the check read — the
 * timeline events of the fields a `set` can write and, for the body, the content edits — with the login the reads are
 * made under, so another login's edit the write replaced can be told from one's own. One call, as the read after the
 * write was before.
 */
const HISTORY_F = "timelineItems(since:$s, first:100, itemTypes:[RENAMED_TITLE_EVENT, CLOSED_EVENT, REOPENED_EVENT, LABELED_EVENT, UNLABELED_EVENT, MILESTONED_EVENT, DEMILESTONED_EVENT, PARENT_ISSUE_ADDED_EVENT, PARENT_ISSUE_REMOVED_EVENT, PROJECT_V2_ITEM_STATUS_CHANGED_EVENT]){ pageInfo{ hasNextPage } nodes{ __typename ... on RenamedTitleEvent{ actor{ login } createdAt currentTitle } ... on ClosedEvent{ actor{ login } createdAt stateReason } ... on ReopenedEvent{ actor{ login } createdAt } ... on LabeledEvent{ actor{ login } createdAt label{ name } } ... on UnlabeledEvent{ actor{ login } createdAt label{ name } } ... on MilestonedEvent{ actor{ login } createdAt milestoneTitle } ... on DemilestonedEvent{ actor{ login } createdAt } ... on ParentIssueAddedEvent{ actor{ login } createdAt parent{ number } } ... on ParentIssueRemovedEvent{ actor{ login } createdAt } ... on ProjectV2ItemStatusChangedEvent{ actor{ login } createdAt status project{ id } } } }";
const EDITS_F = "userContentEdits(first:50){ pageInfo{ hasNextPage } nodes{ editedAt editor{ login } diff deletedAt } }";
const AFTER_ISSUE_Q = `query($o:String!,$r:String!,$n:Int!,$s:DateTime!){ viewer{ login } repository(owner:$o,name:$r){ issue(number:$n){ id title body state stateReason milestone{ title } parent{ id number } labels(first:100){ nodes{ name } } ${HISTORY_F} } } }`;
const AFTER_BODY_Q = AFTER_ISSUE_Q.replace(`${HISTORY_F} }`, `${HISTORY_F} ${EDITS_F} }`);
const AFTER_ITEM_Q = `query($o:String!,$r:String!,$n:Int!,$s:DateTime!,$i:ID!,$f:String!){ viewer{ login } node(id:$i){ ... on ProjectV2Item{ fieldValueByName(name:$f){ ... on ProjectV2ItemFieldSingleSelectValue{ name } ... on ProjectV2ItemFieldNumberValue{ number } ... on ProjectV2ItemFieldTextValue{ text } ... on ProjectV2ItemFieldDateValue{ date } } } } repository(owner:$o,name:$r){ issue(number:$n){ ${HISTORY_F} } } }`;

/** The Status events of an Issue, and when it closed: read only when a Status moved off an edit's base (a conflict's question). */
const STATUS_EVENTS_Q = "query($o:String!,$r:String!,$n:Int!){ repository(owner:$o,name:$r){ issue(number:$n){ state closedAt timelineItems(last:20, itemTypes:[PROJECT_V2_ITEM_STATUS_CHANGED_EVENT]){ nodes{ ... on ProjectV2ItemStatusChangedEvent{ actor{ login } createdAt status project{ id } } } } } } }";

/** The login GitHub's Project workflows act under: they move a Status on their own (item added, PR linked, item closed). */
const projectAutomation = (login: string | null | undefined) => /^github-project-automation(\[bot\])?$/.test(login ?? "");

type HistoryEvent = { __typename: string; actor: { login: string } | null; createdAt: string; currentTitle?: string; stateReason?: string | null; label?: { name: string }; milestoneTitle?: string; parent?: { number: number } | null; status?: string; project?: { id: string } };
type ContentEdit = { editedAt: string; editor: { login: string } | null; diff: string | null; deletedAt: string | null };
export interface AfterAnswer { events: HistoryEvent[]; edits: ContentEdit[]; viewer: string }

/**
 * Another login's edit of the field since the check read, as the history tells it: the latest one, as the
 * value the field would read (a body's `diff` is the version's text; one deleted from the history has no value). Null
 * when there is none, or it made the field the value sent (nothing was lost). GitHub's Project automation moving a
 * Status is nobody's edit: Switchboard's value stands over it.
 */
export function theirEdit(field: string, after: AfterAnswer, since: string, project: string, sent: unknown): BacklogOverwritten | null {
  const theirs = (login: { login: string } | null | undefined, at: string) => at >= since && (login?.login ?? "") !== after.viewer;
  const label = field.startsWith("label:") ? field.slice("label:".length).toLowerCase() : null;
  const found: Array<BacklogOverwritten & { at: string }> = [];
  for (const e of after.events) {
    if (!theirs(e.actor, e.createdAt) || (field === "field:Status" && projectAutomation(e.actor?.login))) continue;
    const hit = (value: unknown) => found.push({ value, editor: e.actor?.login ?? null, at: e.createdAt });
    if (field === "title" && e.__typename === "RenamedTitleEvent") hit(e.currentTitle);
    else if (field === "state" && e.__typename === "ClosedEvent") hit("CLOSED");
    else if (field === "state" && e.__typename === "ReopenedEvent") hit("OPEN");
    else if (field === "stateReason" && e.__typename === "ClosedEvent") hit(e.stateReason ?? null);
    else if (label && e.__typename === "LabeledEvent" && e.label?.name.toLowerCase() === label) hit(true);
    else if (label && e.__typename === "UnlabeledEvent" && e.label?.name.toLowerCase() === label) hit(false);
    else if (field === "milestone" && e.__typename === "MilestonedEvent") hit(e.milestoneTitle ?? null);
    else if (field === "milestone" && e.__typename === "DemilestonedEvent") hit(null);
    else if (field === "parent" && e.__typename === "ParentIssueAddedEvent") hit(e.parent?.number ?? null);
    else if (field === "parent" && e.__typename === "ParentIssueRemovedEvent") hit(null);
    else if (field === "field:Status" && e.__typename === "ProjectV2ItemStatusChangedEvent" && e.project?.id === project) hit(e.status ?? null);
  }
  // GitHub lists the content edits newest first; walked oldest first, so that the stable sort below keeps the newest
  // of two edits in the same second last
  if (field === "body")
    for (const e of [...after.edits].reverse()) {
      if (!theirs(e.editor, e.editedAt)) continue;
      found.push(e.deletedAt || e.diff === null ? { editor: e.editor?.login ?? null, at: e.editedAt } : { value: e.diff, editor: e.editor?.login ?? null, at: e.editedAt });
    }
  const last = found.sort((a, b) => a.at.localeCompare(b.at)).at(-1);
  if (!last) return null;
  return "value" in last && sameBacklogValue(field, last.value, sent) ? null : last;
}

/**
 * The wait a call's failure asks for, the operation not failed for it: GitHub not reached (a minute), a limit (its time;
 * nothing was done, nothing more is asked until then), the login refused (the next send asks again, a token renewed).
 * Null for anything else — a permission refused on one thing (a locked Issue, a Project the token cannot write) is that
 * operation's own.
 */
function waitOf(e: CallError, at: number): Limit | null {
  if (unreached(e.response)) return new Limit(at + 60_000, "offline");
  const c = retryAtFromResponse(e.response, at);
  if (c?.kind === "primary" || c?.kind === "secondary") return new Limit(c.at ?? at + 60_000, "limit", e.response);
  if (c?.kind === "auth" && (e.response.status === 401 || /bad credentials|gh auth login|authentication/i.test(`${e.response.message ?? ""} ${e.message}`))) return new Limit(at, "auth", e.response);
  return null;
}

const SETTLED = "後の編集の値に GitHub が既になっています";
const ALREADY = "GitHub に断られましたが、読み直すと GitHub は既に送る値でした";

/**
 * The `gh issue artifact` commands (a preview of GitHub's CLI, and the only way to Issue artifacts): the one place
 * that knows their shape. `list` answers the names already on the Issue (`names` reads its output); `create` attaches a
 * document — the copy's path with the name after `#` — or a link (`--name`). Not checked against the real CLI here: when
 * its arguments or its JSON differ, this is what to correct.
 */
export const issueArtifactGh = {
  list: (repo: string, issue: number): string[] => ["issue", "artifact", "list", String(issue), "-R", repo, "--json", "name"],
  names: (stdout: string): string[] => (JSON.parse(stdout.trim() || "[]") as Array<{ name?: unknown }>).flatMap((a) => (typeof a?.name === "string" ? [a.name] : [])),
  create: (repo: string, issue: number, a: { name: string; file: string } | { name: string; url: string }): string[] =>
    "url" in a ? ["issue", "artifact", "create", String(issue), "-R", repo, a.url, "--name", a.name] : ["issue", "artifact", "create", String(issue), "-R", repo, `${a.file}#${a.name}`],
  /** Why gh refused a create: it answers on stdout, one `failed\t<name>\t<file>\t<reason>` line per artifact, and leaves stderr empty. Null = no such line. */
  refusal: (stdout: string): string | null => {
    for (const line of stdout.split("\n")) {
      const [kind, , , ...reason] = line.split("\t");
      if (kind === "failed") return reason.join("\t").trim() || "gh issue artifact create: failed";
    }
    return null;
  },
  /** Whether a gh call is the one that writes (not made once the sync is off). */
  writes: (args: string[]): boolean => args[0] === "issue" && args[1] === "artifact" && args[2] !== "list",
};

/** Where an artifact operation's copy is, and its text (what the secret check reads); null = the artifact is gone (removed, or its copy is). A link has no copy. */
export function artifactCopy(db: Db, artifactsDir: string | undefined, p: BacklogArtifactPayload): { file: string | null; text: string } | null {
  const a = db.getArtifact(p.artifactId);
  if (!a || a.removedAt !== null) return null;
  if (p.kind === "link") return { file: null, text: p.url ?? "" };
  if (!artifactsDir || !a.entry) return null;
  const file = join(artifactsDir, a.taskId, a.id, a.entry);
  return existsSync(file) ? { file, text: readFileSync(file, "utf8") } : null;
}
const ARTIFACT_GONE = "成果物が消されているので送りません";
export const ARTIFACT_PUBLIC = "公開リポジトリには成果物を送りません";
const VERIFIED = "書いた後の編集履歴を読み直し、ほかの編集を上書きしていないと確かめました";

/** A write that replaced another login's edit of the field: held with it, for the user to choose. */
function overwrote(op: BacklogOperation, theirs: BacklogOverwritten): Outcome {
  const who = `${theirs.editor ?? "誰か"} が ${theirs.at ?? "書く直前"} に`;
  return {
    status: "conflict", overwritten: theirs,
    error: "value" in theirs
      ? `書く直前に ${who} ${op.field} を ${JSON.stringify(theirs.value)} にしていました（送った値で上書きしました）。どちらにするか選んでください`
      : `書く直前に ${who} ${op.field} を編集していましたが、その版の内容は履歴から消されています（送った値で上書きしました）`,
  };
}
const CLOSED_BY_GITHUB = "Issue が GitHub で閉じ、Project の自動化が Status を動かしたので送りません";

/** What one run sends with: the repository, the Issue numbers of the records, the Project (read once). */
class Sender {
  private project: { id: string; fields: Array<Field & { name: string }> } | null = null;
  /** Called after each write GitHub took (a post, a field): what was written is read back by an import. */
  onWrite: () => void = () => undefined;
  /** A limit (or GitHub not reached) met by the read after a write: thrown once the operation's outcome is stored. */
  stopAfter: Limit | null = null;
  /** Where the artifacts' copies are (the daemon's artifacts directory); unset = an `artifact` operation cannot be sent. */
  artifactsDir: string | undefined;
  constructor(private gh: GhRunner, private db: Db, private cwd: string, private source: BacklogSource, private now: () => number) {}
  private get o() { return this.source.repository.split("/")[0]!; }
  private get r() { return this.source.repository.split("/")[1]!; }
  private repo = (path: string) => `repos/${this.source.repository}${path}`;

  numberOf(issue: string): number {
    const rec = this.db.getBacklogRecord({ ...this.source, objectKind: "issue", externalId: issue });
    return ((rec?.local ?? rec?.remote) as BacklogIssueData | null)?.number ?? 0;
  }

  private async issue(n: number) {
    const i = (await graphql(this.gh, this.cwd, ISSUE_Q, { o: this.o, r: this.r, n })).repository?.issue;
    if (!i) throw new CallError(`#${n} が GitHub にありません`, { status: 404 });
    return i as { id: string; title: string; body: string; state: string; milestone: { title: string } | null; parent: { id: string; number: number } | null; labels: { nodes: Array<{ name: string }> } };
  }

  private async projectOf() {
    if (this.project) return this.project;
    const p = (await graphql(this.gh, this.cwd, PROJECT_Q, { o: this.source.project.owner, p: this.source.project.number })).repositoryOwner?.projectV2;
    if (!p?.id) throw new CallError(`Project ${this.source.project.owner}/${this.source.project.number} が見つかりません`, { status: 404 });
    return (this.project = { id: p.id, fields: (p.fields.nodes as Array<Field & { name: string }>).filter((f) => f.id) });
  }

  /** The Project's field definitions: what a set's value is checked against before it is stored. */
  async projectFields(): Promise<Array<Field & { name: string }>> {
    return (await this.projectOf()).fields;
  }

  private async milestone(title: string | null): Promise<number | null> {
    if (title === null) return null;
    const all = (await call(this.gh, this.cwd, [this.repo("/milestones?state=all&per_page=100")])) as Array<{ number: number; title: string }>;
    const m = all.find((x) => x.title === title);
    if (!m) throw new CallError(`Milestone「${title}」がありません`, { status: 422 });
    return m.number;
  }

  private async setParent(child: { id: string; parent: { id: string; number: number } | null }, parent: number | null) {
    if (child.parent && child.parent.number !== parent) await graphql(this.gh, this.cwd, "mutation($p:ID!,$c:ID!){ removeSubIssue(input:{ issueId:$p, subIssueId:$c }){ issue{ id } } }", { p: child.parent.id, c: child.id });
    if (parent !== null && child.parent?.number !== parent) await graphql(this.gh, this.cwd, "mutation($p:ID!,$c:ID!){ addSubIssue(input:{ issueId:$p, subIssueId:$c }){ issue{ id } } }", { p: (await this.issue(parent)).id, c: child.id });
  }

  private async setField(item: string, name: string, value: unknown) {
    const p = await this.projectOf();
    const field = p.fields.find((f) => f.name === name);
    if (!field) throw new CallError(`フィールド「${name}」が Project にありません`, { status: 422 });
    if (value === null) return graphql(this.gh, this.cwd, "mutation($p:ID!,$i:ID!,$f:ID!){ clearProjectV2ItemFieldValue(input:{ projectId:$p, itemId:$i, fieldId:$f }){ projectV2Item{ id } } }", { p: p.id, i: item, f: field.id });
    const v = fieldValue(name, field, String(value));
    await graphql(this.gh, this.cwd, `mutation($p:ID!,$i:ID!,$f:ID!,$value:${v.type}){ updateProjectV2ItemFieldValue(input:{ projectId:$p, itemId:$i, fieldId:$f, value:${v.input} }){ projectV2Item{ id } } }`, { p: p.id, i: item, f: field.id, value: v.value });
  }

  /**
   * The Issue's item in the Project, added when it is not there. One already there (the Project's own auto-add, or an
   * add whose answer was lost) is refused by GitHub with "Content already exists in this project": that item is it.
   */
  private async addToProject(contentId: string): Promise<string> {
    const p = await this.projectOf();
    try {
      return (await graphql(this.gh, this.cwd, "mutation($p:ID!,$c:ID!){ addProjectV2ItemById(input:{ projectId:$p, contentId:$c }){ item{ id } } }", { p: p.id, c: contentId })).addProjectV2ItemById.item.id;
    } catch (e) {
      if (!(e instanceof CallError && /already exists in this project/i.test(`${e.message} ${e.response.errors?.map((x) => x.message).join(" ") ?? ""}`))) throw e;
      const items = (await graphql(this.gh, this.cwd, "query($c:ID!){ node(id:$c){ ... on Issue{ projectItems(first:100){ nodes{ id project{ id } } } } } }", { c: contentId })).node?.projectItems?.nodes ?? [];
      const item = items.find((i: { project: { id: string } }) => i.project.id === p.id);
      if (!item) throw e;
      return item.id;
    }
  }

  private static issueField(op: BacklogOperation, i: { title: string; body: string; state: string; stateReason?: string | null; milestone: { title: string } | null; parent: { id: string; number: number } | null; labels: { nodes: Array<{ name: string }> } }): unknown {
    return backlogFieldValue("issue", { title: i.title, body: i.body, state: i.state, stateReason: i.stateReason ?? null, milestone: i.milestone?.title ?? null, parent: i.parent?.number ?? null, labels: i.labels.nodes.map((l) => l.name) }, op.field!);
  }
  private static itemField(v: any): unknown {
    return v ? (v.name ?? v.number ?? v.text ?? v.date ?? null) : null;
  }

  /** A field's value on GitHub now, as the operation's `field` reads it, and when GitHub answered (its clock, for the history read after a write). */
  private async current(op: BacklogOperation, n: number): Promise<{ value: unknown; at: string }> {
    const since = (date: string | null) => new Date(date && !Number.isNaN(Date.parse(date)) ? Date.parse(date) : this.now() - 60_000).toISOString();
    if (op.targetKind === "project-item") {
      if (op.field === "member") return { value: !op.target.startsWith("local:"), at: since(null) };
      const r = await graphqlWith(this.gh, this.cwd, ITEM_Q, { i: op.target, f: op.field!.slice("field:".length) });
      return { value: Sender.itemField(r.data.node?.fieldValueByName), at: since(r.date) };
    }
    const r = await graphqlWith(this.gh, this.cwd, ISSUE_Q, { o: this.o, r: this.r, n });
    const i = r.data.repository?.issue;
    if (!i) throw new CallError(`#${n} が GitHub にありません`, { status: 404 });
    return { value: Sender.issueField(op, i), at: since(r.date) };
  }

  /** Whether the field's history is read after a write: an Issue's fields and a Project item's Status (the other Project fields have none). */
  private static withHistory(op: BacklogOperation): boolean {
    return op.targetKind === "issue" || op.field === "field:Status";
  }

  /** The read after a write: the value now and the history since the check. */
  private async after(op: BacklogOperation, n: number, since: string): Promise<{ value: unknown; answer: AfterAnswer; complete: boolean }> {
    const item = op.targetKind === "project-item";
    const d = await graphql(this.gh, this.cwd, item ? AFTER_ITEM_Q : op.field === "body" ? AFTER_BODY_Q : AFTER_ISSUE_Q, { o: this.o, r: this.r, n, s: since, ...(item ? { i: op.target, f: op.field!.slice("field:".length) } : {}) });
    const i = d.repository?.issue;
    if (!i) throw new CallError(`#${n} が GitHub にありません`, { status: 404 });
    const value = item ? Sender.itemField(d.node?.fieldValueByName) : Sender.issueField(op, i);
    const edits = op.field === "body" ? i.userContentEdits : null;
    // the content edits have no `since`: the newest page is whole for the window when it reaches back before the check
    // read (its oldest edit is older than `since`), however many edits the body had in its life
    const editNodes: ContentEdit[] = edits?.nodes ?? [];
    const editsWhole = !edits?.pageInfo?.hasNextPage || (editNodes.length > 0 && editNodes[editNodes.length - 1]!.editedAt < since);
    return {
      value,
      answer: { events: i.timelineItems?.nodes ?? [], edits: editNodes, viewer: d.viewer?.login ?? "" },
      complete: !i.timelineItems?.pageInfo?.hasNextPage && editsWhole,
    };
  }

  private async write(op: BacklogOperation, n: number): Promise<Outcome> {
    const out = await this.writeField(op, n);
    this.onWrite();
    return out;
  }

  private async writeField(op: BacklogOperation, n: number): Promise<Outcome> {
    const f = op.field!;
    const v = op.payload;
    if (op.targetKind === "project-item") {
      if (f === "member" && v) {
        const item = await this.addToProject((await this.issue(n)).id);
        return { status: "done", remoteId: item, record: { externalId: item, remote: { issue: n, owner: this.source.project.owner, project: this.source.project.number, fields: {} } } };
      }
      // an item GitHub has already taken out is out
      if (f === "member")
        await graphql(this.gh, this.cwd, "mutation($p:ID!,$i:ID!){ deleteProjectV2Item(input:{ projectId:$p, itemId:$i }){ deletedItemId } }", { p: (await this.projectOf()).id, i: op.target }).catch((e) => {
          if (!(e instanceof CallError && e.response.errors?.some((x) => x.type === "NOT_FOUND"))) throw e;
        });
      else await this.setField(op.target, f.slice("field:".length), v);
    } else if (f.startsWith("label:")) {
      const name = f.slice("label:".length);
      if (v) await call(this.gh, this.cwd, [this.repo(`/issues/${n}/labels`), "-X", "POST", "-f", `labels[]=${name}`]);
      else await call(this.gh, this.cwd, [this.repo(`/issues/${n}/labels/${encodeURIComponent(name)}`), "-X", "DELETE"]);
    } else if (f === "parent") await this.setParent(await this.issue(n), v as number | null);
    else if (f === "milestone") await call(this.gh, this.cwd, [this.repo(`/issues/${n}`), "-X", "PATCH", "-F", `milestone=${(await this.milestone(v as string | null)) ?? "null"}`]);
    // the reason of a close: GitHub takes it with the state, closed / not_planned
    else if (f === "stateReason") await call(this.gh, this.cwd, [this.repo(`/issues/${n}`), "-X", "PATCH", "-f", "state=closed", "-f", `state_reason=${String(v).toLowerCase()}`]);
    else await call(this.gh, this.cwd, [this.repo(`/issues/${n}`), "-X", "PATCH", "-f", `${f}=${f === "state" ? String(v).toLowerCase() : v}`]);
    return { status: "done" };
  }

  /**
   * GitHub already has what the last edit of the Project field still to send makes: an edit before it is on its
   * way there — done, not written or held (GitHub's automation closed the Issue to Done meanwhile). A Project field
   * only: a label put on and taken off again (a question, then its answer) is sent as it was made.
   */
  private settled(op: BacklogOperation, now: unknown): boolean {
    if (!op.field!.startsWith("field:")) return false;
    const last = this.db.lastBacklogSetValue(this.source, op.targetKind, op.target, op.field!);
    return last !== undefined && sameBacklogValue(op.field!, now, last);
  }

  /**
   * Whether GitHub's Project automation made the Status what it is now, and did so on the Issue's closing (null =
   * someone else did, or the history does not tell). The workflows follow GitHub's events (item added → Backlog, a PR linked →
   * In progress, closed → Done) and no one chose those values, so an edit made here is not in conflict with them.
   */
  private async automated(n: number, now: unknown): Promise<{ onClose: boolean } | null> {
    const d = await graphql(this.gh, this.cwd, STATUS_EVENTS_Q, { o: this.o, r: this.r, n });
    const i = d.repository?.issue;
    const project = (await this.projectOf()).id;
    const last = (i?.timelineItems?.nodes as HistoryEvent[] | undefined)?.filter((e) => e.project?.id === project).at(-1);
    if (!last || !projectAutomation(last.actor?.login) || !sameBacklogValue("field:Status", last.status || null, now)) return null;
    return { onClose: i.state === "CLOSED" && !!i.closedAt && last.createdAt >= i.closedAt };
  }

  /** A `set`: checked against its base, then that field only. Asks GitHub again after an unknown answer, as it does first. */
  private async set(op: BacklogOperation): Promise<Outcome> {
    const n = this.numberOf(op.issue);
    const { value: now, at: since } = await this.current(op, n);
    const same = (a: unknown, b: unknown) => sameBacklogValue(op.field!, a, b);
    if (same(now, op.payload)) return op.targetKind === "project-item" && op.field === "member" && op.payload ? this.write(op, n) : { status: "done" };
    // GitHub already at the last value of the field still to send: nothing to write, whatever this one's base
    if (this.settled(op, now)) return { status: "done", error: SETTLED };
    if (!same(now, op.base)) {
      const moved = op.field === "field:Status" ? await this.automated(n, now) : null;
      if (!moved) return { status: "conflict", error: `GitHub の値が編集の元から変わっています（${op.field}: GitHub は ${JSON.stringify(now)}）` };
      // the closing's own move (a merged PR → Done): an edit that was waiting no longer applies. Any other move, a
      // closed Issue's too (a Project without the close workflow): the value made here goes over the automation's
      if (moved.onClose) return { status: "done", error: CLOSED_BY_GITHUB };
    }
    const out = await this.write(op, n);
    if (op.field === "member") return out;
    // read again right after (方式 A): another value there now was written by someone between the read and the write
    if (!Sender.withHistory(op)) {
      const { value: after } = await this.current(op, n);
      // what GitHub had is kept with it (and the import after the run reads it in)
      return same(after, op.payload) ? out : { status: "conflict", error: `送った直後の GitHub の値が送った値と違います（${op.field}: GitHub は ${JSON.stringify(after)}）。ほかの編集と重なりました` };
    }
    // the same read carries the history since the check: an edit of another login in between was replaced by
    // this write — held with what it was, so nothing is lost without a word. The history not read whole, or not at
    // all, holds the write as unverified: never pending (a re-send's check would read this value back and call it done)
    let read: Awaited<ReturnType<Sender["after"]>>;
    try {
      read = await this.after(op, n, since);
    } catch (e) {
      const why = String((e as Error)?.message ?? e).slice(0, 200);
      // a limit, or GitHub not reached: the host's wait is kept as for any call (the run stops after this outcome is stored)
      if (e instanceof CallError) {
        const at = this.now();
        const c = retryAtFromResponse(e.response, at);
        if (unreached(e.response)) this.stopAfter = new Limit(at + 60_000, "offline");
        else if (c?.kind === "primary" || c?.kind === "secondary") this.stopAfter = new Limit(c.at ?? at + 60_000, "limit", e.response);
      }
      return { status: "conflict", overwritten: { editor: null, at: null, unreadable: why, since }, error: `書いた後に GitHub の編集履歴を読めませんでした（${why}）。ほかの編集を上書きしたか確かめられていません` };
    }
    if (!same(read.value, op.payload)) return { status: "conflict", error: `送った直後の GitHub の値が送った値と違います（${op.field}: GitHub は ${JSON.stringify(read.value)}）。ほかの編集と重なりました` };
    if (!read.complete) return { status: "conflict", overwritten: { editor: null, at: null, unreadable: "履歴が 1 ページに収まらず、読み切れませんでした", since }, error: "書いた後に GitHub の編集履歴を読み切れませんでした。ほかの編集を上書きしたか確かめられていません" };
    const theirs = theirEdit(op.field!, read.answer, since, op.targetKind === "project-item" ? (await this.projectOf()).id : "", op.payload);
    return theirs ? overwrote(op, theirs) : out;
  }

  /**
   * An unverified conflict — written, but the history after the write could not be read (a limit) or not read
   * whole — read again from the same check time. GitHub still at the value sent, the history whole and no other login's
   * edit: done, nothing for the user to choose. Another login's edit: the conflict with it. Anything else (not read
   * again, not whole, the value moved since): null, held as it was. The read asked to wait (`waitOf`) throws its
   * Limit, the operation left as it was.
   */
  async recheck(op: BacklogOperation): Promise<Outcome | null> {
    const since = op.overwritten!.since!;
    try {
      const read = await this.after(op, this.numberOf(op.issue), since);
      if (!sameBacklogValue(op.field!, read.value, op.payload) || !read.complete) return null;
      // the Project's id is read here too (an item's Status): its failure is the read's
      const theirs = theirEdit(op.field!, read.answer, since, op.targetKind === "project-item" ? (await this.projectOf()).id : "", op.payload);
      return theirs ? overwrote(op, theirs) : { status: "done", overwritten: null, error: VERIFIED };
    } catch (e) {
      if (e instanceof Limit) throw e;
      const wait = e instanceof CallError ? waitOf(e, this.now()) : null;
      if (wait) throw wait;
      return null;
    }
  }

  /**
   * Pages of a list since the operation was made, for its marker: every one marked, in the list's order ([] = every page
   * read, none marked); null = not every page could be read.
   */
  private async findMarked(path: string, id: string, since: number): Promise<any[] | null> {
    const hits: any[] = [];
    for (let page = 1; page <= 10; page++) {
      const list = (await call(this.gh, this.cwd, [this.repo(`${path}${path.includes("?") ? "&" : "?"}since=${new Date(since - 60_000).toISOString()}&per_page=100&page=${page}`)])) as Array<{ body?: string | null }>;
      hits.push(...list.filter((x) => x.body?.includes(marker(id))));
      if (list.length < 100) return hits;
    }
    return null;
  }

  /** A read or write after the post failed: its outcome stands, and a limit / GitHub not reached / the login refused stops the run after it. */
  private held = (e: unknown) => {
    const wait = e instanceof CallError ? waitOf(e, this.now()) : null;
    if (wait) this.stopAfter = wait;
  };

  /**
   * The marked ones of an operation, the first made kept: `hits` as read, or read once more after a post made
   * again (`made` then, when they cannot be read — the second one, if any, is not looked for again).
   */
  private async keep(path: string, op: BacklogOperation, hits: any[] | null, made: any, order: (a: any, b: any) => number, drop: (x: any) => Promise<unknown>): Promise<any> {
    if (hits === null) hits = await this.findMarked(path, op.id, op.createdAt).catch((e) => (this.held(e), null));
    return hits?.length ? keepFirst(hits, order, drop, this.onWrite, this.held) : made;
  }

  private async comment(op: BacklogOperation, posting: { on: boolean }): Promise<Outcome> {
    const n = this.numberOf(op.issue);
    const body = (op.payload as { body: string }).body;
    const path = `/issues/${n}/comments`;
    const hits = op.status === "unknown" ? await this.findMarked(path, op.id, op.createdAt) : [];
    if (!hits) return { status: "unknown", error: firstError(op, "送ったかどうかを確かめきれません") };
    const drop = (x: any) => graphql(this.gh, this.cwd, "mutation($i:ID!){ deleteIssueComment(input:{id:$i}){ clientMutationId } }", { i: x.node_id });
    // found (more than one when a post made again had its answer lost too): the first one stays
    let c = await this.keep(path, op, hits, undefined, byCreated, drop);
    if (!c) {
      posting.on = true;
      c = await call(this.gh, this.cwd, [this.repo(path), "-X", "POST", "-f", `body=${marked(body, op.id)}`]);
      this.onWrite();
      if (typeof c?.node_id !== "string") throw new Error("GitHub の答えにコメントの id がありません");
      // made again after every page was read without it: the first one, shown late, stays (the list is oldest first)
      if (op.status === "unknown") c = await this.keep(path, op, null, c, byCreated, drop);
    }
    return { status: "done", remoteId: c.node_id, record: { externalId: c.node_id, remote: { issue: n, body: c.body, createdAt: c.created_at } } };
  }

  private async create(op: BacklogOperation, posting: { on: boolean }): Promise<Outcome> {
    const p = op.payload as BacklogCreatePayload;
    let made: any = op.remoteId ? (await graphql(this.gh, this.cwd, "query($i:ID!){ node(id:$i){ ... on Issue{ node_id: id number html_url: url title body state created_at: createdAt updated_at: updatedAt } } }", { i: op.remoteId })).node : undefined;
    const path = "/issues?state=all&sort=created&direction=desc";
    const drop = (x: any) => call(this.gh, this.cwd, [this.repo(`/issues/${x.number}`), "-X", "PATCH", "-f", "state=closed", "-f", "state_reason=not_planned"]);
    if (!made && op.status === "unknown") {
      const hits = await this.findMarked(path, op.id, op.createdAt);
      if (!hits) return { status: "unknown", error: firstError(op, "作ったかどうかを確かめきれません") };
      // found: the first made stays (the list is newest first). None, every page read: made again below with the same marker
      made = await this.keep(path, op, hits, undefined, byNumber, drop);
    }
    if (!made) {
      const milestone = await this.milestone(p.milestone);
      posting.on = true;
      made = await call(this.gh, this.cwd, [this.repo("/issues"), "-X", "POST", "-f", `title=${p.title}`, "-f", `body=${marked(p.body, op.id)}`, ...p.labels.flatMap((l) => ["-f", `labels[]=${l}`]), ...(milestone === null ? [] : ["-F", `milestone=${milestone}`])]);
      this.onWrite();
      if (typeof made?.node_id !== "string" || typeof made?.number !== "number") throw new Error("GitHub の答えに Issue の id がありません");
      posting.on = false;
      // the first one made, shown late, stays: the later ones are closed as not planned
      if (op.status === "unknown") made = await this.keep(path, op, null, made, byNumber, drop);
    }
    const n = made.number as number;
    const remote: BacklogIssueData = {
      number: n, title: made.title, url: made.html_url, state: p.state, stateReason: p.state === "CLOSED" ? "COMPLETED" : null, body: made.body ?? "", labels: p.labels, milestone: p.milestone, parent: p.parent, subIssues: [],
      createdAt: made.created_at, updatedAt: made.updated_at, closedAt: made.closed_at ?? null,
    };
    // the Issue exists: kept at once with its id (what the create itself made: open, no parent), so a failure in the
    // steps after it neither makes it again nor leaves the record apart from it
    this.db.setBacklogOperationResult(op.id, { status: "sending", remoteId: made.node_id, record: { externalId: made.node_id, remote: { ...remote, state: "OPEN", stateReason: null, parent: null } } }, this.now());
    // a duplicate's cleanup met a limit: the steps after it wait for GitHub's time, from the Issue kept
    if (this.stopAfter && (p.state === "CLOSED" || p.parent !== null || p.project)) throw this.stopAfter;
    if (p.state === "CLOSED") await call(this.gh, this.cwd, [this.repo(`/issues/${n}`), "-X", "PATCH", "-f", "state=closed"]);
    if (p.parent !== null) await this.setParent(await this.issue(n), p.parent);
    if (p.project) {
      const item = await this.addToProject(made.node_id);
      for (const [name, v] of Object.entries(p.project.fields)) await this.setField(item, name, v);
    }
    return { status: "done", remoteId: made.node_id, record: { externalId: made.node_id, remote } };
  }

  /** gh's own subcommand (not `gh api`): its output, or a CallError carrying what gh said, read as any failed call is. */
  private async cli(args: string[]): Promise<string> {
    const r = await this.gh(args, this.cwd);
    if (r.code !== 0) throw new CallError(`gh ${args.slice(0, 3).join(" ")}: ${(r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`).slice(0, 200)}`, responseOf(r.stdout, r.stderr));
    return r.stdout;
  }

  /**
   * A report of a closed PBI's work onto its Issue. Only to a private repository (read just before); one already there
   * under its name is done — a second send, or a first whose answer was lost, attaches nothing twice.
   */
  private async artifact(op: BacklogOperation, posting: { on: boolean }): Promise<Outcome> {
    const p = op.payload as BacklogArtifactPayload;
    const copy = artifactCopy(this.db, this.artifactsDir, p);
    if (!copy) return { status: "done", error: ARTIFACT_GONE };
    const n = this.numberOf(op.issue);
    if (!n) return { status: "failed", error: "Issue の番号が分かりません" };
    // anything but a plain `true` is not private: never sent
    if ((await call(this.gh, this.cwd, [this.repo("")]))?.private !== true) return { status: "failed", error: ARTIFACT_PUBLIC };
    // a name queued before the rule was gh's is made to fit here too (the stored payload is not rewritten)
    const name = artifactName(p.name) || artifactName(p.artifactId);
    if (issueArtifactGh.names(await this.cli(issueArtifactGh.list(this.source.repository, n))).includes(name)) return { status: "done" };
    posting.on = true;
    const args = issueArtifactGh.create(this.source.repository, n, copy.file ? { name, file: copy.file } : { name, url: p.url ?? "" });
    const made = await this.gh(args, this.cwd);
    if (made.code !== 0) {
      // gh took the input and refused it (its reason is on stdout): nothing was made, not sent again by itself
      const why = issueArtifactGh.refusal(made.stdout);
      if (why && !made.stderr.trim()) return { status: "failed", error: why.slice(0, 300) };
      throw new CallError(`gh ${args.slice(0, 3).join(" ")}: ${(made.stderr.trim() || made.stdout.trim() || `exit ${made.code}`).slice(0, 200)}`, responseOf(made.stdout, made.stderr));
    }
    this.onWrite();
    posting.on = false;
    return { status: "done" };
  }

  /** Sends one operation and says how it went; throws Limit. */
  async send(op: BacklogOperation): Promise<Outcome> {
    const posting = { on: false };
    try {
      return op.kind === "artifact" ? await this.artifact(op, posting) : op.kind === "set" ? await this.set(op) : op.kind === "comment" ? await this.comment(op, posting) : await this.create(op, posting);
    } catch (e) {
      // the sync turned off before a write went out: the operation waits as it was
      if (e instanceof Limit && (e.kind === "off" || e === this.stopAfter)) throw e;
      const at = this.now();
      const message = String((e as Error)?.message ?? e).slice(0, 300);
      // whether GitHub carried out a post is not known (its answer lost or unreadable, or the look for it failed):
      // looked for again, never posted again blindly
      const unsure = posting.on || (op.kind !== "set" && op.status === "unknown" && !op.remoteId);
      if (!(e instanceof CallError)) return { status: unsure ? "unknown" : "failed", error: unsure ? firstError(op, message) : message };
      const wait = waitOf(e, at);
      if (wait) throw wait;
      const c = retryAtFromResponse(e.response, at);
      // a write GitHub refused for the state it is in (409 / 412): checked again, held — never failed, nothing was lost
      if (op.kind === "set" && (e.response.status === 409 || e.response.status === 412)) {
        const { value } = await this.current(op, this.numberOf(op.issue)).catch(() => ({ value: undefined, at: "" }));
        return { status: "conflict", error: `GitHub が書き込みを拒みました（${e.response.status}）。GitHub は ${value === undefined ? "読めませんでした" : JSON.stringify(value)}。照合し直してください` };
      }
      // GitHub answered and refused the input (4xx): nothing was made, a post included
      const refused = c?.kind === "auth" || (c === null && e.response.status !== undefined && e.response.status < 500);
      // a set refused while GitHub got to the value another way (the Project's Auto-close closed the Issue
      // between the read and the PATCH, which GitHub answers 422): nothing is left to send. A read that meets a limit,
      // does not reach GitHub or finds the login refused waits as any call does (sent again after it); otherwise: failed
      if (refused && op.kind === "set" && !(op.targetKind === "project-item" && op.field === "member")) {
        const now = await this.current(op, this.numberOf(op.issue)).then(
          (r) => r.value,
          (r) => {
            const wait = r instanceof CallError ? waitOf(r, at) : null;
            if (wait) throw wait;
            return undefined;
          },
        );
        if (now !== undefined && sameBacklogValue(op.field!, now, op.payload)) return { status: "done", error: ALREADY };
      }
      if (refused && (posting.on || !unsure)) return { status: "failed", error: e.message };
      if (unsure) return { status: "unknown", error: firstError(op, e.message) };
      if (op.attempt + 1 >= MAX_ATTEMPTS) return { status: "failed", error: `${MAX_ATTEMPTS} 回送れませんでした: ${e.message}` };
      return { status: "pending", retryAt: at + 60_000 * 2 ** op.attempt, error: e.message };
    }
  }
}

/**
 * What a run sends to a GitLab project, by the rules of the GitHub one above: a `set` checked against its base
 * before and read again after (方式 A; GitLab's history is not read, so an edit between the write and the read after it
 * is a conflict only when it left another value), a `create` / `comment` with its marker and looked for after a lost
 * answer. GitLab has no parent (the body's `## 親 PBI` is) and no Project: a set of the parent is refused (failed,
 * nothing sent); a create's Project fields are not sent. glab carries the login.
 */
class GitlabSender {
  onWrite: () => void = () => undefined;
  /** A limit or the login refused met after a post was done (its duplicates' cleanup): the run stops after its outcome is stored. */
  stopAfter: Limit | null = null;
  private target: ForgeTarget;
  constructor(private glab: Sh, private db: Db, source: BacklogSource, private now: () => number) {
    this.target = { service: "gitlab", host: source.host, repository: source.repository };
    this.source = source;
  }
  private source: BacklogSource;

  private numberOf(issue: string): number {
    const rec = this.db.getBacklogRecord({ ...this.source, objectKind: "issue", externalId: issue });
    return ((rec?.local ?? rec?.remote) as BacklogIssueData | null)?.number ?? 0;
  }

  private async current(op: BacklogOperation, n: number): Promise<unknown> {
    const i = await readGitlabIssue(this.glab, this.target, n);
    if (typeof i === "string") throw new GitlabError(`#${n} が GitLab にありません`, i === "forbidden" ? 403 : 404);
    return backlogFieldValue("issue", { title: i.title, body: i.body, state: i.state, milestone: i.milestone, parent: i.parent, labels: i.labels }, op.field!);
  }

  private async write(op: BacklogOperation, n: number): Promise<void> {
    const f = op.field!;
    const v = op.payload;
    const fields: Record<string, string> =
      f.startsWith("label:") ? { [v ? "add_labels" : "remove_labels"]: f.slice("label:".length) }
      : f === "state" ? { state_event: v === "CLOSED" ? "close" : "reopen" }
      : f === "milestone" ? { milestone_id: v === null ? "0" : String(await gitlabMilestoneId(this.glab, this.target, v as string)) }
      : f === "body" ? { description: String(v) }
      : { [f]: String(v) };
    await updateGitlabIssue(this.glab, this.target, n, fields);
    this.onWrite();
  }

  private async set(op: BacklogOperation): Promise<Outcome> {
    if (op.targetKind !== "issue" || !["title", "body", "state", "milestone"].includes(op.field!) && !op.field!.startsWith("label:"))
      return { status: "failed", error: `GitLab には無いフィールドです（${op.field}）。${op.field === "parent" ? "親は本文の ## 親 PBI で書きます" : "送りません"}` };
    const n = this.numberOf(op.issue);
    const same = (a: unknown, b: unknown) => sameBacklogValue(op.field!, a, b);
    const now = await this.current(op, n);
    if (same(now, op.payload)) return { status: "done" };
    if (!same(now, op.base)) return { status: "conflict", error: `GitLab の値が編集の元から変わっています（${op.field}: GitLab は ${JSON.stringify(now)}）` };
    await this.write(op, n);
    const after = await this.current(op, n);
    return same(after, op.payload) ? { status: "done" } : { status: "conflict", error: `送った直後の GitLab の値が送った値と違います（${op.field}: GitLab は ${JSON.stringify(after)}）。ほかの編集と重なりました` };
  }

  private find(path: string, op: BacklogOperation) {
    return findGitlabMarked(this.glab, this.target, path, marker(op.id), op.createdAt);
  }

  /**
   * A read or write after the post failed: its outcome stands, and GitLab's 429, the login refused or GitLab not
   * reached (no HTTP status, as `send` reads it) stops the run after it. The sync turned off stops the run by itself.
   */
  private held = (e: unknown) => {
    if (e instanceof Limit) return;
    const status = statusOf(e);
    if (status === null) this.stopAfter = new Limit(this.now() + 60_000, "offline");
    else if (status === 429) this.stopAfter = new Limit(this.now() + 60_000, "limit");
    else if (status === 401) this.stopAfter = Object.assign(new Limit(this.now(), "auth"), { message: `${this.target.host} の glab のログインが通らないため送りません（次の送信で確かめ直します）` });
  };

  /** As the GitHub sender's `keep`: of `hits` (or read once more after a post made again), the first made stays; undefined = none. */
  private async keep(path: string, op: BacklogOperation, hits: Array<Record<string, unknown>> | null, order: (a: Record<string, unknown>, b: Record<string, unknown>) => number, drop: (x: Record<string, unknown>) => Promise<unknown>): Promise<Record<string, unknown> | undefined> {
    if (hits === null) hits = await this.find(path, op).catch((e) => (this.held(e), null));
    return hits?.length ? keepFirst(hits, order, drop, this.onWrite, this.held) : undefined;
  }

  private async comment(op: BacklogOperation, posting: { on: boolean }): Promise<Outcome> {
    const n = this.numberOf(op.issue);
    const path = `/issues/${n}/notes?sort=desc&order_by=created_at`;
    const hits = op.status === "unknown" ? await this.find(path, op) : [];
    if (!hits) return { status: "unknown", error: firstError(op, "送ったかどうかを確かめきれません") };
    const note = (x: Record<string, unknown>) => ({ id: gitlabId("note", x.id as number), body: String(x.body), createdAt: String(x.created_at) });
    const drop = (x: Record<string, unknown>) => glabApi(this.glab, this.target, `${projectPath(this.target)}/issues/${n}/notes/${x.id}`, { method: "DELETE" });
    // found (more than one when a post made again had its answer lost too): the first note stays, the later ones are deleted
    const found = await this.keep(path, op, hits, byId, drop);
    let c = found && note(found);
    if (!c) {
      posting.on = true;
      c = await postGitlabNote(this.glab, this.target, n, marked((op.payload as { body: string }).body, op.id));
      this.onWrite();
      // made again after every page was read without it: the first one, shown late, stays
      if (op.status === "unknown") {
        const kept = await this.keep(path, op, null, byId, drop);
        if (kept) c = note(kept);
      }
    }
    return { status: "done", remoteId: c.id, record: { externalId: c.id, remote: { issue: n, body: c.body, createdAt: c.createdAt } } };
  }

  private async create(op: BacklogOperation, posting: { on: boolean }): Promise<Outcome> {
    const p = op.payload as BacklogCreatePayload;
    let made: { id: string; number: number; url: string; body: string; createdAt: string; updatedAt: string } | undefined;
    const path = "/issues?order_by=created_at&sort=desc&scope=all";
    const issue = (x: Record<string, unknown>) => ({ id: gitlabId("issue", x.id as number), number: x.iid as number, url: String(x.web_url), body: String(x.description ?? ""), createdAt: String(x.created_at), updatedAt: String(x.updated_at) });
    const drop = (x: Record<string, unknown>) => updateGitlabIssue(this.glab, this.target, x.iid as number, { state_event: "close" });
    if (op.remoteId || op.status === "unknown") {
      const hits = await this.find(path, op);
      if (!hits) return { status: "unknown", error: firstError(op, "作ったかどうかを確かめきれません") };
      // the Issue made already (its id kept) and not in the list: its steps go on from it, it is never made again
      if (!hits.length && op.remoteId) return { status: "unknown", error: firstError(op, "GitLab にこの Issue が見つかりません。作った Issue の続きなので、もう一度は作りません") };
      // found: the first made stays (the list is newest first), the later ones are closed
      const found = await this.keep(path, op, hits, byIid, drop);
      if (found) made = issue(found);
    }
    if (!made) {
      const milestone = p.milestone === null ? null : await gitlabMilestoneId(this.glab, this.target, p.milestone);
      posting.on = true;
      const i = await createGitlabIssue(this.glab, this.target, { title: p.title, description: marked(p.body, op.id), ...(p.labels.length ? { labels: p.labels.join(",") } : {}), ...(milestone === null ? {} : { milestone_id: String(milestone) }) });
      this.onWrite();
      posting.on = false;
      made = { id: i.id, number: i.number, url: i.url, body: i.body, createdAt: i.createdAt, updatedAt: i.updatedAt };
      // made again after every page was read without it: the first one, shown late, stays
      if (op.status === "unknown") {
        const kept = await this.keep(path, op, null, byIid, drop);
        if (kept) made = issue(kept);
      }
    }
    const remote: BacklogIssueData = { number: made.number, title: p.title, url: made.url, state: p.state, stateReason: p.state === "CLOSED" ? "COMPLETED" : null, body: made.body, labels: p.labels, milestone: p.milestone, parent: p.parent, subIssues: [], createdAt: made.createdAt, updatedAt: made.updatedAt, closedAt: null };
    this.db.setBacklogOperationResult(op.id, { status: "sending", remoteId: made.id, record: { externalId: made.id, remote: { ...remote, state: "OPEN", stateReason: null } } }, this.now());
    // a duplicate's cleanup met a limit: the close after it waits too, from the Issue kept
    if (this.stopAfter && p.state === "CLOSED") throw this.stopAfter;
    if (p.state === "CLOSED") await updateGitlabIssue(this.glab, this.target, made.number, { state_event: "close" });
    return { status: "done", remoteId: made.id, record: { externalId: made.id, remote } };
  }

  /** Sends one operation and says how it went; throws Limit (GitLab's 429, the login refused, GitLab not reached). */
  async send(op: BacklogOperation): Promise<Outcome> {
    const posting = { on: false };
    try {
      return op.kind === "set" ? await this.set(op) : op.kind === "comment" ? await this.comment(op, posting) : await this.create(op, posting);
    } catch (e) {
      if (e instanceof Limit) throw e;
      const at = this.now();
      const status = statusOf(e);
      const message = String((e as Error)?.message ?? e).slice(0, 300);
      if (status === 429) throw new Limit(at + 60_000, "limit");
      if (status === 401) throw Object.assign(new Limit(at, "auth"), { message: `${this.target.host} の glab のログインが通らないため送りません（次の送信で確かめ直します）` });
      // whether GitLab carried out a post is not known (its answer lost, or the look for its marker failed): looked for
      // again, never posted again blindly
      const unsure = posting.on || (op.kind !== "set" && op.status === "unknown");
      if (unsure && (status === null || status >= 500 || !posting.on)) return { status: "unknown", error: firstError(op, message) };
      if (status === null) throw new Limit(at + 60_000, "offline");
      if (op.kind === "set" && (status === 409 || status === 412)) return { status: "conflict", error: `GitLab が書き込みを拒みました（${status}）。照合し直してください` };
      if (status < 500) return { status: "failed", error: message };
      if (op.attempt + 1 >= MAX_ATTEMPTS) return { status: "failed", error: `${MAX_ATTEMPTS} 回送れませんでした: ${message}` };
      return { status: "pending", retryAt: at + 60_000 * 2 ** op.attempt, error: message };
    }
  }
}

/** The forge operation a stored one is: a Project item and its fields are `project`, any other field `write`. */
export const forgeKind = (op: Pick<BacklogOperation, "kind" | "field" | "targetKind">): ForgeKind =>
  op.kind === "artifact" ? "artifact" : op.kind === "create" ? "create" : op.kind === "comment" ? "comment" : op.targetKind === "project-item" || op.field === "member" || op.field?.startsWith("field:") ? "project" : "write";

/** The workspace Project's field definitions, read from GitHub once. Throws when GitHub is not reached. */
export function readProjectFields(gh: GhRunner, db: Db, cwd: string, source: BacklogSource): Promise<Array<Field & { name: string }>> {
  return new Sender(gh, db, cwd, source, Date.now).projectFields();
}

/**
 * Sends what is waiting for one repository (`source`, gh run in `cwd`), oldest first; resolves to how many were done.
 * Throws Limit when GitHub said to wait (the rest waits too). `on` is asked before each operation and each write:
 * false (the workspace's GitHub sync turned off meanwhile) stops the run there (Limit `off`), the rest waiting
 * as it is. `waits`: an operation not to send yet (it holds the ones of its Issue after it). `onItem` gets the number of
 * the Issue of every Project item operation sent, written or not (GitHub had the value, or it was held as a conflict):
 * what is stored of the item has to be read again.
 */
export async function sendGithubOperations(gh: GhRunner, db: Db, cwd: string, source: BacklogSource, now = () => Date.now(), onWrite?: () => void, on = () => true, waits = (_op: BacklogOperation) => false, glab: Sh = runGlab, onItem = (_issue: number) => {}, artifactsDir?: string): Promise<number> {
  // a write is not made once the sync is off, inside an operation too (a set reads GitHub before it writes)
  const writes = (args: string[]) => issueArtifactGh.writes(args) || args.some((a, i) => (args[i - 1] === "-X" && a !== "GET") || /^query=\s*mutation/.test(a));
  const sender = new Sender((args, c) => (writes(args) && !on() ? Promise.reject(new Limit(now(), "off")) : gh(args, c)), db, cwd, source, now);
  sender.artifactsDir = artifactsDir;
  const lab = new GitlabSender((cmd) => (writes(cmd) && !on() ? Promise.reject(new Limit(now(), "off")) : glab(cmd)), db, source, now);
  if (onWrite) sender.onWrite = lab.onWrite = onWrite;
  const send = (o: ForgeOperation<BacklogOperation>) => sender.send(o.payload);
  const sendLab = (o: ForgeOperation<BacklogOperation>) => lab.send(o.payload);
  // the services an operation can be sent to (docs/design/forge-integration.md); GitLab has no Project (`project` is not supported)
  const services: Record<string, ForgeImpl<BacklogOperation, Outcome>> = { github: { write: send, create: send, comment: send, project: send, artifact: send }, gitlab: { write: sendLab, create: sendLab, comment: sendLab } };
  const held = new Set<string>();
  let done = 0;
  for (const listed of db.listPendingBacklogOperations(source)) {
    if (!on()) break;
    // the operation as it is now: one done before it may have given its Issue an id
    let op = db.getBacklogOperation(listed.id)!;
    // done meanwhile: an import found GitHub at its value, or the user kept GitHub's value on its conflict
    if (op.status === "done") continue;
    // left `sending` by a run that broke off after its request (its result could not be stored): never sent blindly
    if (op.status === "sending") {
      db.setBacklogOperationResult(op.id, { status: op.kind === "set" || op.remoteId ? "pending" : "unknown" }, now());
      op = db.getBacklogOperation(op.id)!;
    }
    // an unverified conflict of a write: its history read again, the first held operation of its Issue only
    if (!held.has(op.issue) && op.status === "conflict" && op.kind === "set" && op.overwritten?.unreadable && op.overwritten.since && source.service === "github" && !waits(op)) {
      const out = await sender.recheck(op);
      if (out) db.setBacklogOperationResult(op.id, out, now());
      if (out?.status === "done") {
        done++;
        continue;
      }
      op = db.getBacklogOperation(op.id)!;
    }
    // a report waits behind what its Issue still has to send (the close comes first), but holds nothing back itself:
    // one refused or not sent yet does not stop the Issue's later edits, nor the other reports
    const report = op.kind === "artifact";
    if (held.has(op.issue) || op.status === "conflict" || op.status === "failed" || (op.retryAt ?? 0) > now() || waits(op)) {
      if (!report) held.add(op.issue);
      continue;
    }
    if (op.kind !== "create" && op.issue.startsWith("local:")) {
      held.add(op.issue);
      continue;
    }
    // a field of a Project item never made (taken out before its add was sent): nothing to set
    if (op.targetKind === "project-item" && op.target.startsWith("local:") && op.field !== "member") {
      db.setBacklogOperationResult(op.id, { status: "done", error: "Project から外したので送りません" }, now());
      continue;
    }
    // through the forge operation of the repository's service: one it does not support, or a value that signs
    // in, is held as failed with why — never sent
    // a report's copy is what goes out: its text is checked with its name and URL
    const copied = report ? artifactCopy(db, artifactsDir, op.payload as BacklogArtifactPayload) : null;
    const forged: ForgeOperation<BacklogOperation> = { kind: forgeKind(op), target: { service: source.service, host: source.host, repository: source.repository }, texts: [...textsOf(op.payload), ...(copied ? [copied.text] : [])], payload: op };
    let run: (op: ForgeOperation<BacklogOperation>) => Promise<Outcome>;
    try {
      run = checkForgeOperation(forged, services);
    } catch (e) {
      if (!(e instanceof ForgeUnsupported || e instanceof ForgeRefused)) throw e;
      db.setBacklogOperationResult(op.id, { status: "failed", error: e.message }, now());
      if (!report) held.add(op.issue);
      continue;
    }
    if (op.status === "pending") db.setBacklogOperationResult(op.id, { status: "sending", attempt: op.attempt + 1 }, now());
    // an unknown one looked for (and maybe posted again) is being sent too: not taken back meanwhile
    else if (op.status === "unknown") db.setBacklogOperationResult(op.id, { status: "sending" }, now());
    let out: Outcome;
    try {
      out = await run(forged);
    } catch (e) {
      // refused or never sent: not a try
      if (e instanceof Limit) db.setBacklogOperationResult(op.id, { status: op.status === "unknown" && op.kind !== "set" ? "unknown" : "pending", attempt: op.attempt, retryAt: e.kind === "limit" ? e.until : null, error: firstError(op, e.message) }, now());
      throw e;
    }
    db.setBacklogOperationResult(op.id, { retryAt: null, error: null, ...out }, now());
    // why a post was first left unknown, for the daemon's log too: later looks keep it in front of theirs
    if (out.status === "unknown" && op.status !== "unknown") console.error(`[backlog] ${source.repository}: ${op.kind} ${op.id} の結果が分かりません: ${out.error ?? ""}`);
    const item = op.targetKind === "project-item" ? sender.numberOf(db.getBacklogOperation(op.id)!.issue) : 0;
    if (item) onItem(item);
    // the read after a write met a limit: its outcome is kept, the rest waits as after any limit
    if (sender.stopAfter ?? lab.stopAfter) throw sender.stopAfter ?? lab.stopAfter;
    if (out.status === "done") done++;
    // under the id it had and the one it has now (a create gives its Issue GitHub's id before its steps)
    else if (!report) held.add(op.issue).add(db.getBacklogOperation(op.id)!.issue);
  }
  return done;
}
