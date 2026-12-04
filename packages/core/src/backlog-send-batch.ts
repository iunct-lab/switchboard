/**
 * The `set`s of one Issue — its own fields and its Project item's — sent together (docs/design/backlog-sync.md,
 * "送り方"): one read of every field before, the writes, one read after — whatever the number of fields. The item's
 * fields that follow each other go in one mutation (one alias each); an Issue's field keeps its own call (REST is not
 * counted against the GraphQL limit, and a field refused is told apart from the others).
 * Each field is still decided on its own, by the rules a single `set` had: already the value → done; no longer its
 * `base` → `conflict`, not written, the others written; the read after the write another value, or another login's
 * edit in the history → `conflict`. A mutation GitHub carried out in part answers which alias it refused: those fields
 * only are left failed, the others done — and a re-send reads GitHub first, so nothing is written twice.
 *
 * Nothing here calls GitHub itself: the sender (backlog-send.ts) gives the calls and the rules it shares with the
 * other operations (`SetsHost`), so this file does not import it back.
 */
import type { BacklogOperation, BacklogOperationStatus, BacklogOverwritten } from "./db.ts";
import { backlogFieldValue, sameBacklogValue } from "./backlog-merge.ts";
import { fieldValue, type Field } from "../../../ops-kit/src/set.ts";

export type Outcome = { status: BacklogOperationStatus; error?: string | null; retryAt?: number | null; remoteId?: string | null; overwritten?: BacklogOverwritten | null; record?: { externalId: string; remote: unknown } };
type ProjectField = Field & { name: string };
/** A run's wait, as the sender throws it (backlog-send.ts `Limit`). */
type Wait = Error & { kind: string };

export const SETTLED = "後の編集の値に GitHub が既になっています";
export const CLOSED_BY_GITHUB = "Issue が GitHub で閉じ、Project の自動化が Status を動かしたので送りません";

/** A write whose history after it was not read, or not read whole: held as unverified, never back to pending (a re-send's check would read this value back and call it done). */
export const unverified = (why: string, since: string, all = false): Outcome => ({
  status: "conflict", overwritten: { editor: null, at: null, unreadable: why, since },
  error: all ? "書いた後に GitHub の編集履歴を読み切れませんでした。ほかの編集を上書きしたか確かめられていません" : `書いた後に GitHub の編集履歴を読めませんでした（${why}）。ほかの編集を上書きしたか確かめられていません`,
});
export const HISTORY_CUT = "履歴が 1 ページに収まらず、読み切れませんでした";
export const movedAfter = (field: string, value: unknown): Outcome => ({ status: "conflict", error: `送った直後の GitHub の値が送った値と違います（${field}: GitHub は ${JSON.stringify(value)}）。ほかの編集と重なりました` });
export const movedBefore = (field: string, value: unknown): Outcome => ({ status: "conflict", error: `GitHub の値が編集の元から変わっています（${field}: GitHub は ${JSON.stringify(value)}）` });

/**
 * The history of an Issue since `$s`: the timeline events of the fields a `set` can write, read with the value after a
 * write so that another login's edit the write replaced is found.
 */
export const HISTORY_F = "timelineItems(since:$s, first:100, itemTypes:[RENAMED_TITLE_EVENT, CLOSED_EVENT, REOPENED_EVENT, LABELED_EVENT, UNLABELED_EVENT, MILESTONED_EVENT, DEMILESTONED_EVENT, PARENT_ISSUE_ADDED_EVENT, PARENT_ISSUE_REMOVED_EVENT, PROJECT_V2_ITEM_STATUS_CHANGED_EVENT]){ pageInfo{ hasNextPage } nodes{ __typename ... on RenamedTitleEvent{ actor{ login } createdAt currentTitle } ... on ClosedEvent{ actor{ login } createdAt stateReason } ... on ReopenedEvent{ actor{ login } createdAt } ... on LabeledEvent{ actor{ login } createdAt label{ name } } ... on UnlabeledEvent{ actor{ login } createdAt label{ name } } ... on MilestonedEvent{ actor{ login } createdAt milestoneTitle } ... on DemilestonedEvent{ actor{ login } createdAt } ... on ParentIssueAddedEvent{ actor{ login } createdAt parent{ number } } ... on ParentIssueRemovedEvent{ actor{ login } createdAt } ... on ProjectV2ItemStatusChangedEvent{ actor{ login } createdAt status project{ id } } } }";
const VALUE_F = "... on ProjectV2ItemFieldSingleSelectValue{ name } ... on ProjectV2ItemFieldNumberValue{ number } ... on ProjectV2ItemFieldTextValue{ text } ... on ProjectV2ItemFieldDateValue{ date }";

const ISSUE_F = "id title body state stateReason milestone{ title } parent{ id number } labels(first:100){ nodes{ name } }";
/** The body's versions: read with the history when the body was written (GitHub lists them newest first, with no `since`). */
const EDITS_F = "userContentEdits(first:50){ pageInfo{ hasNextPage } nodes{ editedAt editor{ login } diff deletedAt } }";

/** An Issue as a batch's read answers it. */
export type IssueNow = { id: string; title: string; body: string; state: string; stateReason?: string | null; milestone: { title: string } | null; parent: { id: string; number: number } | null; labels: { nodes: Array<{ name: string }> } };
type ContentEdit = { editedAt: string; editor: { login: string } | null; diff: string | null; deletedAt: string | null };

/** A Project item's field value as GitHub answers it, as an operation's value reads. */
export const itemValue = (v: any): unknown => (v ? (v.name ?? v.number ?? v.text ?? v.date ?? null) : null);
/** An Issue's field as GitHub answers it, as an operation's value reads. */
export const issueValue = (field: string, i: IssueNow): unknown =>
  backlogFieldValue("issue", { title: i.title, body: i.body, state: i.state, stateReason: i.stateReason ?? null, milestone: i.milestone?.title ?? null, parent: i.parent?.number ?? null, labels: i.labels.nodes.map((l) => l.name) }, field);

const isItem = (op: BacklogOperation) => op.targetKind === "project-item";
/**
 * A `set` that goes in a batch: a field of an Issue, or of its Project item. Not the item's being in the Project
 * (`member`: it reads nothing, and the fields behind it wait for the item it makes), nor a field of an item never made.
 */
const batched = (op: BacklogOperation) => op.kind === "set" && !!op.field && op.field !== "member" && (!isItem(op) || (op.field.startsWith("field:") && !op.target.startsWith("local:")));
/** Whether the field's history is read after a write: an Issue's fields and a Project item's Status (the other Project fields have none). */
const withHistory = (op: BacklogOperation) => !isItem(op) || op.field === "field:Status";

/**
 * The operations sent with `first`: `first` and the `set`s of the same Issue — its own fields and its Project item's —
 * that follow it in the Issue's order (`later` = the operations listed after it, as they are now), up to the first that
 * cannot go with them: not such a `set` (a comment, `member`), not pending, waiting for its time or held back by the
 * caller (`waits`), a field the batch already has (the second edit of a field is made on the first one's value), or the
 * `state` and the reason of a close behind one another (each is made on what the other leaves, and the read after
 * would find the first one replaced by the second). [] = `first` is not such a `set`.
 * One done meanwhile is passed over. The order is kept: nothing is taken from behind the cut.
 */
export function batchOf(first: BacklogOperation, later: BacklogOperation[], now: number, waits: (op: BacklogOperation) => boolean = () => false): BacklogOperation[] {
  if (!batched(first)) return [];
  const batch = [first];
  for (const op of later) {
    if (op.issue !== first.issue || op.status === "done") continue;
    const item = batch.find(isItem);
    if (!batched(op) || (isItem(op) && item && item.target !== op.target) || op.status !== "pending" || (op.retryAt ?? 0) > now || waits(op)) break;
    if (batch.some((b) => b.field === op.field) || [["state", "stateReason"], ["stateReason", "state"]].some(([a, b]) => op.field === a && batch.some((x) => x.field === b))) break;
    batch.push(op);
  }
  return batch;
}

/**
 * One read for the operations `pick` of a batch (their places in `ops`): the Issue's fields when one of them is the
 * Issue's, and its item's fields by name, one alias each (`f<k>`, k = the operation's place). `written` = the ones of
 * them that were written (the read after the write): also the Issue's history since `$s` and the login the read is made
 * under when one written has a history, and the body's versions when the body was written. A field GitHub refused is
 * read for its value only.
 */
function readQuery(ops: BacklogOperation[], pick: number[], written: number[], at: { o: string; r: string; n: number; s: string }): { query: string; vars: Record<string, string | number> } {
  const items = pick.filter((k) => isItem(ops[k]!));
  const issue = pick.some((k) => !isItem(ops[k]!));
  const history = written.some((k) => withHistory(ops[k]!));
  const body = written.some((k) => ops[k]!.field === "body");
  const params = [...(issue || history ? ["$o:String!", "$r:String!", "$n:Int!"] : []), ...(history ? ["$s:DateTime!"] : []), ...(items.length ? ["$i:ID!", ...items.map((k) => `$n${k}:String!`)] : [])];
  const parts = [
    history ? "viewer{ login }" : "",
    issue || history ? `repository(owner:$o,name:$r){ issue(number:$n){ ${[issue ? ISSUE_F : "", history ? HISTORY_F : "", body ? EDITS_F : ""].filter(Boolean).join(" ")} } }` : "",
    items.length ? `node(id:$i){ ... on ProjectV2Item{ ${items.map((k) => `f${k}: fieldValueByName(name:$n${k}){ ${VALUE_F} }`).join(" ")} } }` : "",
  ];
  return {
    query: `query(${params.join(",")}){ ${parts.filter(Boolean).join(" ")} }`,
    vars: { ...(issue || history ? { o: at.o, r: at.r, n: at.n } : {}), ...(history ? { s: at.s } : {}), ...(items.length ? { i: ops[items[0]!]!.target } : {}), ...Object.fromEntries(items.map((k) => [`n${k}`, ops[k]!.field!.slice("field:".length)])) },
  };
}
const all = (ops: BacklogOperation[]) => ops.map((_, k) => k);
/** The read before the write: every field of the batch, one call. */
export const beforeQuery = (ops: BacklogOperation[], at: { o: string; r: string; n: number }) => readQuery(ops, all(ops), [], { ...at, s: "" });
/** The read after the write: the fields tried (`pick`), with the history since the check (`at.s`) of the ones written that have one. */
export const afterQuery = (ops: BacklogOperation[], pick: number[], written: number[], at: { o: string; r: string; n: number; s: string }) => readQuery(ops, pick, written, at);

/** What one field's write is: the field's id and its value as the mutation takes it (null = cleared). Throws when the Project has no such field or the value does not fit its type. */
export function fieldWrite(fields: ProjectField[], name: string, value: unknown): { id: string; value: ReturnType<typeof fieldValue> | null } {
  const field = fields.find((f) => f.name === name);
  if (!field) throw new Error(`フィールド「${name}」が Project にありません`);
  return { id: field.id, value: value === null ? null : fieldValue(name, field, String(value)) };
}

/**
 * What a new Issue's steps after it is made are read from, in one call: the Issue's parent and Project items now (a
 * send made again skips the steps already made), and — `withParent` — the id of the Issue to put it under.
 */
export const createdQuery = (withParent: boolean) =>
  `query($c:ID!${withParent ? ",$o:String!,$r:String!,$n:Int!" : ""}){ node(id:$c){ ... on Issue{ parent{ id number } projectItems(first:100){ nodes{ id project{ id } } } } }${withParent ? " repository(owner:$o,name:$r){ issue(number:$n){ id } }" : ""} }`;

/** One mutation of a new Issue's missing steps, one alias each: `parent` (put under it), `item` (put in the Project). */
export function linkMutation(child: string, to: { parent?: string; project?: string }): { query: string; vars: Record<string, string | number> } {
  const vars: Record<string, string | number> = { c: child };
  const params = ["$c:ID!"];
  const body: string[] = [];
  if (to.parent) {
    params.push("$pa:ID!");
    vars.pa = to.parent;
    body.push("parent: addSubIssue(input:{ issueId:$pa, subIssueId:$c }){ issue{ id } }");
  }
  if (to.project) {
    params.push("$p:ID!");
    vars.p = to.project;
    body.push("item: addProjectV2ItemById(input:{ projectId:$p, contentId:$c }){ item{ id } }");
  }
  return { query: `mutation(${params.join(",")}){ ${body.join(" ")} }`, vars };
}

/** One mutation writing the fields of an item, one alias each (`w0`…): a field GitHub refuses is answered under its alias, the others carried out. */
export function fieldsMutation(project: string, item: string, writes: Array<ReturnType<typeof fieldWrite>>): { query: string; vars: Record<string, string | number> } {
  const vars: Record<string, string | number> = { p: project, i: item };
  const params = ["$p:ID!", "$i:ID!"];
  const body = writes.map((w, k) => {
    params.push(`$f${k}:ID!`);
    vars[`f${k}`] = w.id;
    if (!w.value) return `w${k}: clearProjectV2ItemFieldValue(input:{ projectId:$p, itemId:$i, fieldId:$f${k} }){ projectV2Item{ id } }`;
    params.push(`$v${k}:${w.value.type}`);
    vars[`v${k}`] = w.value.value;
    return `w${k}: updateProjectV2ItemFieldValue(input:{ projectId:$p, itemId:$i, fieldId:$f${k}, value:${w.value.input.replace("$value", `$v${k}`)} }){ projectV2Item{ id } }`;
  });
  return { query: `mutation(${params.join(",")}){ ${body.join(" ")} }`, vars };
}

/**
 * A GraphQL answer of aliased fields read alias by alias: its `data`, and the error of each alias GitHub refused (the
 * first of `errors[].path`). Null = not such an answer — no `data`, or an error that names no alias (a limit, a bad
 * query): the whole call failed.
 */
export function readAliased(body: string): { data: Record<string, unknown>; errors: Map<string, { type?: string; message: string }> } | null {
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed?.data || typeof parsed.data !== "object") return null;
  const errors = new Map<string, { type?: string; message: string }>();
  for (const e of (parsed.errors ?? []) as Array<{ type?: string; message?: string; path?: unknown[] }>) {
    const alias = e.path?.[0];
    if (typeof alias !== "string" || !(alias in parsed.data)) return null;
    if (!errors.has(alias)) errors.set(alias, { type: e.type, message: String(e.message ?? "") });
  }
  return { data: parsed.data, errors };
}

/** What the sender gives a batch: its calls to GitHub and the rules a `set` shares with the other operations. */
export interface SetsHost<W extends Wait = Wait> {
  now(): number;
  /** The repository's owner and name, and the number of an operation's Issue. */
  owner: string;
  name: string;
  numberOf(issue: string): number;
  project(): Promise<{ id: string; fields: ProjectField[] }>;
  /** A query: its data and the time GitHub answered it. Throws when the call failed. */
  read(query: string, vars: Record<string, string | number>): Promise<{ data: any; date: string | null }>;
  /** The mutation of aliased writes: the error of each alias refused. Throws when the whole call failed (or the sync is off). */
  write(query: string, vars: Record<string, string | number>): Promise<Map<string, unknown>>;
  /** One field of the Issue written (one call a field: REST, or the parent's mutation). `issue` = the Issue as the batch read it. Throws when it failed. */
  writeIssue(op: BacklogOperation, n: number, issue: IssueNow): Promise<void>;
  /** The failure of a read that found no such Issue. */
  missing(n: number): unknown;
  onWrite(): void;
  /** GitHub already at the last value of the field still to send. */
  settled(op: BacklogOperation, now: unknown): boolean;
  /** Whether GitHub's Project automation made the Status what it is (and did so on the Issue's closing). */
  automated(n: number, now: unknown): Promise<{ onClose: boolean } | null>;
  /** The wait a failure asks of the whole run (a limit, GitHub not reached, the login refused, the sync off); null = the failure is the operation's own. */
  waitOf(e: unknown): W | null;
  /** Whether GitHub answered and refused the write (the value is read again for it) — not an outage. */
  answered(e: unknown): boolean;
  /** How a field whose call failed is left; `now` = its value read after the failure (undefined = not read). */
  failed(op: BacklogOperation, e: unknown, now: unknown): Outcome;
  /** Another login's edit of the field the write replaced, as the conflict it is held with; null = none. */
  overwritten(op: BacklogOperation, answer: AfterAnswer, since: string, project: string): Outcome | null;
}
type AfterAnswer = { events: any[]; edits: ContentEdit[]; viewer: string };

/**
 * What the read after a write tells of one field: its value now (undefined = its Issue is gone) and, for a field with
 * a history, the history since the check — `answer` null when the Issue is gone, `complete` false when it was not read whole.
 */
function afterOf(op: BacklogOperation, k: number, data: any, since: string): { value: unknown; answer: AfterAnswer | null; complete: boolean } {
  const i = data.repository?.issue;
  const edits = op.field === "body" ? i?.userContentEdits : null;
  // the content edits have no `since`: the newest page is whole for the window when it reaches back before the check
  // read (its oldest edit is older than `since`), however many edits the body had in its life
  const editNodes: ContentEdit[] = edits?.nodes ?? [];
  const editsWhole = !edits?.pageInfo?.hasNextPage || (editNodes.length > 0 && editNodes[editNodes.length - 1]!.editedAt < since);
  return {
    value: isItem(op) ? itemValue(data.node?.[`f${k}`]) : i ? issueValue(op.field!, i) : undefined,
    answer: i ? { events: i.timelineItems?.nodes ?? [], edits: editNodes, viewer: data.viewer?.login ?? "" } : null,
    complete: !i?.timelineItems?.pageInfo?.hasNextPage && editsWhole,
  };
}

type Read = { data: any } | { error: unknown };
/**
 * One read of a batch — and, when it fails for a reason that is not the run's wait, once more in parts: the Issue's
 * values and the item's values, each by its own call and without the history. Each field's read is then what its own
 * part's call came to (`of`): a part GitHub refuses (an item it no longer has, a history the login cannot read) does
 * not take the other part's fields with it, and a part's failure is the one its fields take. `whole` = the first call's
 * failure when the parts were read instead (the history was not read then); `date` = when GitHub answered.
 */
async function readBatch(h: SetsHost, ops: BacklogOperation[], pick: number[], written: number[], at: { o: string; r: string; n: number; s: string }): Promise<{ of(k: number): Read; whole: unknown; date: string | null }> {
  const q = readQuery(ops, pick, written, at);
  try {
    const r = await h.read(q.query, q.vars);
    return { of: () => ({ data: r.data }), whole: null, date: r.date };
  } catch (e) {
    const parts = [pick.filter((k) => !isItem(ops[k]!)), pick.filter((k) => isItem(ops[k]!))].filter((part) => part.length);
    // nothing to read apart (one part, no history asked): the call's failure is its fields'
    if (h.waitOf(e) || (parts.length < 2 && !written.some((k) => withHistory(ops[k]!)))) return { of: () => ({ error: e }), whole: null, date: null };
    const read = new Map<number, Read>();
    let date: string | null = null;
    let waiting: Read | null = null;
    for (const part of parts) {
      const p = readQuery(ops, part, [], at);
      // a part that met the run's wait: the next is not asked
      const r: Read = waiting ?? (await h.read(p.query, p.vars).then((x) => ((date ??= x.date), { data: x.data }), (error) => ({ error })));
      if ("error" in r && h.waitOf(r.error)) waiting = r;
      for (const k of part) read.set(k, r);
    }
    return { of: (k) => read.get(k)!, whole: e, date };
  }
}

/**
 * The fields of one item written with one mutation, one alias each: which went in (`wrote`, by index) and each refused
 * one's error. A request GitHub answered and refused as a whole (one value it does not take stops every alias, none
 * carried out) is sent again one field at a time, which tells the one refused from the others; a wait met on the way
 * is `wait`, the fields behind it in neither list. A wait or an outage of the one mutation is thrown.
 */
export async function writeFields(h: Pick<SetsHost, "write" | "waitOf" | "answered">, project: string, item: string, writes: Array<ReturnType<typeof fieldWrite>>): Promise<{ wrote: number[]; errors: Map<number, unknown>; wait: unknown }> {
  const wrote: number[] = [];
  const errors = new Map<number, unknown>();
  const m = fieldsMutation(project, item, writes);
  try {
    const refused = await h.write(m.query, m.vars);
    writes.forEach((_, j) => (refused.has(`w${j}`) ? errors.set(j, refused.get(`w${j}`)) : wrote.push(j)));
    return { wrote, errors, wait: null };
  } catch (e) {
    if (h.waitOf(e) || !h.answered(e) || writes.length < 2) throw e;
  }
  for (let j = 0; j < writes.length; j++) {
    const one = fieldsMutation(project, item, [writes[j]!]);
    try {
      const alone = await h.write(one.query, one.vars);
      if (alone.has("w0")) errors.set(j, alone.get("w0"));
      else wrote.push(j);
    } catch (x) {
      if (h.waitOf(x)) return { wrote, errors, wait: x };
      errors.set(j, x);
    }
  }
  return { wrote, errors, wait: null };
}

/** The read after a write of one field, made again (an unverified conflict looked at again from its check time). Throws when the call failed. */
export async function rereadSet(h: SetsHost, op: BacklogOperation, since: string): Promise<ReturnType<typeof afterOf>> {
  const q = afterQuery([op], [0], [0], { o: h.owner, r: h.name, n: h.numberOf(op.issue), s: since });
  return afterOf(op, 0, (await h.read(q.query, q.vars)).data, since);
}

/**
 * Sends a batch (`batchOf`): how each operation went, in the batch's order. Null = it waits as it was, not a try — only
 * with `stop`, the wait the run has to stop for after the outcomes are stored.
 */
export async function sendSets<W extends Wait>(h: SetsHost<W>, ops: BacklogOperation[]): Promise<{ outcomes: Array<Outcome | null>; stop: W | null }> {
  const outcomes: Array<Outcome | null> = ops.map(() => null);
  let stop: W | null = null;
  const n = h.numberOf(ops[0]!.issue);
  const at = { o: h.owner, r: h.name, n };
  const same = (k: number, a: unknown, b: unknown) => sameBacklogValue(ops[k]!.field!, a, b);
  // a failed call: the run's wait (the operation waits as it was), or the operation's own failure
  const failure = (k: number, e: unknown, now?: unknown) => {
    const wait = h.waitOf(e);
    if (wait) stop = wait;
    else outcomes[k] = h.failed(ops[k]!, e, now);
  };
  const before = await readBatch(h, ops, all(ops), [], { ...at, s: "" });
  // GitHub's clock at the check, for the history read after the write
  const since = new Date(before.date && !Number.isNaN(Date.parse(before.date)) ? Date.parse(before.date) : h.now() - 60_000).toISOString();
  const issueOf = (k: number) => (before.of(k) as { data: any }).data.repository?.issue as IssueNow | undefined;
  // each field decided on its own: one held or failed does not keep the others from being written
  const open: number[] = [];
  for (let k = 0; k < ops.length && !stop; k++) {
    const op = ops[k]!;
    const read = before.of(k);
    if ("error" in read || (!isItem(op) && !issueOf(k))) {
      failure(k, "error" in read ? read.error : h.missing(n));
      continue;
    }
    const now = isItem(op) ? itemValue(read.data.node?.[`f${k}`]) : issueValue(op.field!, issueOf(k)!);
    try {
      if (same(k, now, op.payload)) outcomes[k] = { status: "done" };
      // GitHub already at the last value of the field still to send: nothing to write, whatever this one's base
      else if (h.settled(op, now)) outcomes[k] = { status: "done", error: SETTLED };
      else {
        // the closing's own move (a merged PR → Done): an edit that was waiting no longer applies. Any other move of the
        // automation's, a closed Issue's too (a Project without the close workflow): the value made here goes over it
        const moved = same(k, now, op.base) ? { onClose: false } : op.field === "field:Status" && isItem(op) ? await h.automated(n, now) : null;
        if (!moved) outcomes[k] = movedBefore(op.field!, now);
        else if (moved.onClose) outcomes[k] = { status: "done", error: CLOSED_BY_GITHUB };
        else open.push(k);
      }
    } catch (e) {
      failure(k, e, now);
    }
  }
  if (stop || !open.length) return { outcomes, stop };

  // written in the Issue's order: an Issue's field by its own call, the item's fields that follow each other in one
  // mutation (the Project's fields read once a run, only when one is written). A failure is its field's; a wait of the
  // run's (a limit, GitHub not reached, the login refused, the sync off) ends the writes there, the rest waiting as it was
  const errors = new Map<number, unknown>();
  const wrote: number[] = [];
  const waited = (e: unknown) => {
    const wait = h.waitOf(e);
    if (wait) stop = wait;
    return !!wait;
  };
  for (let next = 0; next < open.length && !stop; ) {
    const k = open[next]!;
    if (!isItem(ops[k]!)) {
      next++;
      try {
        await h.writeIssue(ops[k]!, n, issueOf(k)!);
        wrote.push(k);
        h.onWrite();
      } catch (e) {
        if (!waited(e)) errors.set(k, e);
      }
      continue;
    }
    let end = next;
    while (end < open.length && isItem(ops[open[end]!]!)) end++;
    const run = open.slice(next, end);
    next = end;
    try {
      const project = await h.project();
      const writes: Array<{ k: number; write: ReturnType<typeof fieldWrite> }> = [];
      // a field the Project does not have, or a value that does not fit the field's type, is that field's failure
      for (const f of run) {
        try {
          writes.push({ k: f, write: fieldWrite(project.fields, ops[f]!.field!.slice("field:".length), ops[f]!.payload) });
        } catch (e) {
          errors.set(f, e);
        }
      }
      if (!writes.length) continue;
      const r = await writeFields(h, project.id, ops[k]!.target, writes.map((w) => w.write));
      for (const j of r.wrote) (wrote.push(writes[j]!.k), h.onWrite());
      for (const [j, e] of r.errors) errors.set(writes[j]!.k, e);
      if (r.wait) waited(r.wait);
    } catch (e) {
      if (!waited(e)) for (const f of run) if (!errors.has(f)) errors.set(f, e);
    }
  }
  // read again right after (方式 A): the fields written, and the ones GitHub answered and refused (it may be at the
  // value another way). An outage of a write is its field's failure as it is
  const tried = [...wrote, ...errors.keys()].sort((a, b) => a - b);
  const reread = tried.filter((k) => !errors.has(k) || h.answered(errors.get(k)));
  for (const k of tried) if (!reread.includes(k)) failure(k, errors.get(k));
  if (!reread.length) return { outcomes, stop };
  const after = await readBatch(h, ops, reread, wrote, { ...at, s: since });
  const unhistoried = after.whole ? String((after.whole as Error)?.message ?? after.whole).slice(0, 200) : null;
  const project = reread.some((k) => isItem(ops[k]!) && !errors.has(k)) ? (await h.project()).id : "";
  for (const k of reread) {
    const op = ops[k]!;
    const error = errors.get(k);
    const got = after.of(k);
    if ("error" in got) {
      const unread = got.error;
      // written, and its history not read: held as unverified, and a limit stops the run after it is stored
      if (!error && withHistory(op)) {
        const wait = h.waitOf(unread);
        if (wait && wait.kind !== "auth") stop = wait;
        // the failure of the read that asked for the history, when the parts were read after it
        outcomes[k] = unverified(unhistoried ?? String((unread as Error)?.message ?? unread).slice(0, 200), since);
      }
      // the value is not known: the read's wait is the run's; any other failure of the read is the field's (a field
      // GitHub refused stays refused)
      else if (error && !h.waitOf(unread)) outcomes[k] = h.failed(op, error, undefined);
      else failure(k, unread);
      continue;
    }
    const read = afterOf(op, k, got.data, since);
    if (error) failure(k, error, read.value);
    else if (!same(k, read.value, op.payload)) outcomes[k] = movedAfter(op.field!, read.value);
    else if (!withHistory(op)) outcomes[k] = { status: "done" };
    // read in parts, the history not among them: written and not verified
    else if (unhistoried !== null) outcomes[k] = unverified(unhistoried, since);
    // the same read carries the history since the check: an edit of another login in between was replaced by this write
    else if (!read.answer) outcomes[k] = unverified(`#${n} が GitHub にありません`, since);
    else if (!read.complete) outcomes[k] = unverified(HISTORY_CUT, since, true);
    else outcomes[k] = h.overwritten(op, read.answer, since, project) ?? { status: "done" };
  }
  return { outcomes, stop };
}
