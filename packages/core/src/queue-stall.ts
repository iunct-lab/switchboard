/**
 * The backlog queue's stall: a firing that could start nothing (the queue enabled, fewer of its stage Tasks running than
 * its concurrency, nothing left for the usage limit or a workspace's limit), since when it lasts, and what other work holds
 * the queued PBIs back. The queue keeps it (`BacklogQueue.stall`); what the person is told of it is made from that record.
 */
import type { Ask, BacklogItem, BacklogQueue, HolderOwner, QueueStallHolder, StallRow, TaskLane } from "@switchboard/protocol";
import { policyPbi, unanswered } from "./asks.ts";
import { changeRepoOf, parseMergeGrants } from "./merge-grants.ts";

/** How many holders the stall keeps. */
export const STALL_HOLDERS_KEEP = 10;

/**
 * The other work that holds the queued items back, one per workspace and ref, the one holding the most PBIs first (a PBI
 * counted once; the same count in the order of the workspace, then the ref), at most `STALL_HOLDERS_KEEP`: what an overlap
 * names (`overlap.hits`; a place waited for, `turn`, as `#N の順番` with `pbi` = N) and the PRs and Issues the item waits
 * for (`waits` not closed, as `PR #N` / `Issue #N`). The one place the held PBIs are counted: the notice and the queue's
 * record both read this list (a PBI the gate holds counts too).
 */
export function stallHolders(read: Array<{ workspaceId: string; items: BacklogItem[] }>): QueueStallHolder[] {
  const by = new Map<string, QueueStallHolder>();
  for (const { workspaceId, items } of read) {
    for (const i of items) {
      const add = (ref: string, pbi: number | null) => {
        const key = `${workspaceId}\0${ref}`;
        const e = by.get(key) ?? { workspaceId, ref, pbi, held: [], working: null };
        e.pbi ??= pbi;
        if (!e.held.includes(i.number)) e.held.push(i.number);
        by.set(key, e);
      };
      for (const h of i.overlap?.hits ?? []) add(h.turn !== undefined ? `#${h.turn} の順番` : h.ref, h.turn ?? h.pbi);
      for (const w of i.waits) if (w.open !== false) add(`${w.kind === "pr" ? "PR" : "Issue"} #${w.number}`, w.pbi?.number ?? null);
    }
  }
  const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  return [...by.values()]
    .sort((a, b) => b.held.length - a.held.length || order(a.workspaceId, b.workspaceId) || order(a.ref, b.ref))
    .slice(0, STALL_HOLDERS_KEEP);
}

/**
 * The queued PBIs the PBI `pbi` holds back, from the queue's record of the holders (`BacklogQueue.holders`): the union of
 * the `held` of its holders, a PBI once, and their refs. A PBI that left the queue since the count is left out. null = it
 * holds none, or the queue is disabled.
 */
export function holdingOf(queue: BacklogQueue, workspaceId: string, pbi: number): { pbis: number[]; refs: string[] } | null {
  if (!queue.enabled) return null;
  const queued = new Set(queue.items.flatMap((e) => (e.workspaceId === workspaceId && e.number !== null ? [e.number] : [])));
  const pbis = new Set<number>();
  const refs: string[] = [];
  for (const h of queue.holders ?? []) {
    if (h.workspaceId !== workspaceId || h.pbi !== pbi) continue;
    const held = h.held.filter((n) => queued.has(n));
    if (!held.length) continue;
    refs.push(h.ref);
    for (const n of held) pbis.add(n);
  }
  return pbis.size ? { pbis: [...pbis].sort((a, b) => a - b), refs } : null;
}

/**
 * The stall after a firing: while it starts nothing (`stalled`) the first firing's time stays and the holders are the
 * latest; a firing that is not stalled ends it (null).
 */
export function nextStall(prev: BacklogQueue["stall"], firing: { stalled: boolean; holders: QueueStallHolder[] }, now: number): BacklogQueue["stall"] {
  if (!firing.stalled) return null;
  return { since: prev?.since ?? now, holders: firing.holders };
}

/** The questions a person answers that a stalled queue lists. */
const PERSON_KINDS = new Set<Ask["kind"]>(["decision", "check", "stop", "approval"]);

type PbiRef = { number: number; title: string; url: string };

/** `<h> 時間 <m> 分` (no hours under one). */
const elapsed = (ms: number): string => {
  const min = Math.floor(ms / 60_000);
  const h = Math.floor(min / 60);
  return `${h ? `${h} 時間 ` : ""}${min % 60} 分`;
};
/** `キューが <h> 時間 <m> 分止まっています` (no stage Task running), or `キューの枠が <n> つ空いたまま <h> 時間 <m> 分、次が始まっていません`. */
const stalledFor = (ms: number, running: number, free: number): string =>
  running > 0 ? `キューの枠が ${free} つ空いたまま ${elapsed(ms)}、次が始まっていません` : `キューが ${elapsed(ms)}止まっています`;

/** What the owners' rows read, per workspace. */
export type StallReads = {
  /** The Task that owns a holder's `ref`, or a PBI (`#N`); null = the records name none. */
  ownerOf: (workspaceId: string, ref: string) => HolderOwner | null;
  /** The PBI `number` of a workspace, as stored; null = not found. */
  pbiOf: (workspaceId: string, number: number) => PbiRef | null;
  /** Where a holder's `ref` (`PR #N`, `Task #N`, `#N の順番`) opens; null = nowhere known. */
  refUrl: (workspaceId: string, ref: string) => string | null;
  workspaceName: (id: string) => string | null;
};

/** A question the person has to answer that holds PBIs back, as a row takes it: `held` = the numbers of those PBIs. */
export type StallQuestion = { askId: string; workspaceId: string; pbi: PbiRef; url: string | null; owner: HolderOwner | null; held: number[]; headMoved: boolean; at: number };

/**
 * The holders and the person's questions as one row per owning Task; what names no Task stays by its own workspace and ref
 * (a question: its own row), and is never given another's Task. `held` = the PBIs of the row's holders, each once (of its
 * questions when it has no holder), so the notice counts as the queue's record does (`holderLines`);
 * `askId` = the question of the row holding the most, the oldest of equals. The row holding the most first, then one whose
 * owner needs the person, then the one longest in its state.
 */
export function stallOwnerRows(holders: QueueStallHolder[], questions: StallQuestion[], reads: StallReads): StallRow[] {
  type Group = { row: StallRow; held: Set<string>; asked: Set<string>; since: number };
  const by = new Map<string, Group>();
  const group = (key: string, workspaceId: string, owner: HolderOwner | null, pbi: () => PbiRef | null): Group => {
    let g = by.get(key);
    if (!g) {
      const workspace = { id: workspaceId, name: reads.workspaceName(workspaceId) ?? workspaceId };
      g = { row: { workspace, owner, refs: [], pbi: null, held: 0, headMoved: false, askId: null }, held: new Set(), asked: new Set(), since: owner?.since ?? Infinity };
      by.set(key, g);
    }
    g.row.pbi ??= pbi();
    return g;
  };
  for (const h of holders) {
    const owner = reads.ownerOf(h.workspaceId, h.ref);
    const g = group(owner ? owner.taskId : `${h.workspaceId}\0${h.ref}`, h.workspaceId, owner, () => (h.pbi === null ? null : reads.pbiOf(h.workspaceId, h.pbi)));
    g.row.refs.push({ ref: h.ref, url: reads.refUrl(h.workspaceId, h.ref) });
    for (const n of h.held) g.held.add(`${h.workspaceId}#${n}`);
  }
  for (const q of [...questions].sort((a, b) => b.held.length - a.held.length || a.at - b.at)) {
    const g = group(q.owner ? q.owner.taskId : q.askId, q.workspaceId, q.owner, () => q.pbi);
    if (!q.owner) {
      g.row.refs.push({ ref: `#${q.pbi.number}`, url: q.url });
      g.since = q.at;
    }
    g.row.askId ??= q.askId;
    g.row.headMoved ||= q.headMoved;
    for (const n of q.held) g.asked.add(`${q.workspaceId}#${n}`);
  }
  const held = (g: Group) => (g.held.size || g.asked.size);
  const needs = (g: Group) => (g.row.owner?.state === "needs" ? 0 : 1);
  return [...by.values()]
    .sort((a, b) => held(b) - held(a) || needs(a) - needs(b) || (a.since === b.since ? 0 : a.since - b.since))
    .map((g) => ({ ...g.row, held: held(g) }));
}

/** An owner's lane as the screens word it (`common.lane…`). */
const LANE_WORD: Record<TaskLane, string> = { needs: "要対応", active: "実行中", waits: "待機中", ended: "終了" };

/**
 * The queue's record of the holders, one line per owning Task in the notice's order and counts (`stallOwnerRows`):
 * `<workspace>: PR #a・PR #b が n 件を止めている（#<PBI> の Task: <state>）`. A holder with no Task is a line of its own with no
 * parentheses; an owner whose holders name no PBI is `（Task: <state>）`.
 */
export function holderLines(holders: QueueStallHolder[], ownerOf: StallReads["ownerOf"], workspaceName: StallReads["workspaceName"]): string[] {
  // only the PBI's number is written, so nothing of it is read
  const rows = stallOwnerRows(holders, [], { ownerOf, workspaceName, pbiOf: (_w, number) => ({ number, title: "", url: "" }), refUrl: () => null });
  return rows.map((r) => `${r.workspace.name}: ${r.refs.map((x) => x.ref).join("・")} が ${r.held} 件を止めている${r.owner ? `（${r.pbi ? `#${r.pbi.number} の ` : ""}Task: ${LANE_WORD[r.owner.state]}）` : ""}`);
}

/**
 * The notice of a stalled queue (`notice:queue-stall@<since>`), or null: only while the queue is enabled, its stall
 * (`BacklogQueue.stall`) has lasted `limitMs`, and fewer of its stage Tasks run (`running`) than its concurrency — each is
 * read again here, so one that changed since the last firing takes it away. Its first line names the free places while
 * some are free. `rows` puts every holder, and every question the person has to answer (`needs: "person"`, open or held,
 * a decision / check / stop / approval, and a stop `staleGrant` marks though it waits by itself) of a PBI in the queue or
 * of a holder's PBI, by the Task that owns them (`stallOwnerRows`). A row with holders counts what they hold; a row of
 * questions only counts the PBIs their PBI's holders hold in its workspace, those that wait for its PBI (`unblocks` /
 * `waiting`), and the PBI itself when it is in the queue (it cannot start before the answer). `staleGrant`: the stop asks again for a PR the person allowed its Task (its head moved
 * since; `headMoved`). No answer is taken on the notice itself. A question's owner is the Task that asks it (`taskOf`), and
 * one with no Task (a `## 判断待ち`) is its PBI's, as a holder's is (`ownerOf`).
 */
export function queueStallAsk(input: StallReads & {
  queue: BacklogQueue;
  running: number;
  limitMs: number;
  now: number;
  asks: Ask[];
  /** A question's Task as an owner; null = no such Task. */
  taskOf: (taskId: string) => HolderOwner | null;
  staleGrant: (a: Ask) => boolean;
}): Ask | null {
  const { queue, now } = input;
  const stall = queue.stall;
  if (!queue.enabled || !stall || input.running >= queue.concurrency || now - stall.since < input.limitMs) return null;
  const free = queue.concurrency - input.running;
  const key = (w: string, n: number) => `${w}#${n}`;
  // a row waiting for its number has no Ask of its own yet (`policyPbi` names none), so it is not counted
  const queued = new Set(queue.items.flatMap((e) => (e.number === null ? [] : [key(e.workspaceId, e.number)])));
  const holderPbis = new Set(stall.holders.flatMap((h) => (h.pbi === null ? [] : [key(h.workspaceId, h.pbi)])));
  const questions: StallQuestion[] = [];
  for (const a of input.asks) {
    const n = policyPbi(a);
    const ws = a.workspace?.id;
    if (!PERSON_KINDS.has(a.kind) || (a.state !== "open" && a.state !== "held") || n === null || !ws) continue;
    if (!queued.has(key(ws, n)) && !holderPbis.has(key(ws, n))) continue;
    // a stop that asks again for what the person allowed waits by itself (`needs: "auto"`), yet only the person moves it
    const headMoved = input.staleGrant(a);
    if (a.needs !== "person" && !headMoved) continue;
    const held = new Set([...stall.holders.filter((h) => h.workspaceId === ws && h.pbi === n).flatMap((h) => h.held), ...a.unblocks.map((p) => p.number), ...a.waiting.map((p) => p.number), ...(queued.has(key(ws, n)) ? [n] : [])]);
    const pbi = a.pbi ?? input.pbiOf(ws, n) ?? { number: n, title: `#${n}`, url: a.issue?.url ?? "" };
    const taskId = a.task?.id ?? a.source.taskId ?? null;
    const url = a.source.url ?? a.issue?.url ?? null;
    questions.push({ askId: a.id, workspaceId: ws, pbi, url, owner: taskId === null ? input.ownerOf(ws, `#${n}`) : input.taskOf(taskId), held: [...held], headMoved, at: a.at });
  }
  const title = stalledFor(now - stall.since, input.running, free);
  return {
    ...unanswered,
    id: `notice:queue-stall@${stall.since}`,
    kind: "notice",
    needs: "person",
    state: "open",
    at: stall.since,
    changedAt: stall.since,
    workspace: null,
    pbi: null,
    issue: null,
    task: null,
    reason: input.running === 0 ? "始められる PBI が無い（実装の Task 0 件）" : `始められる PBI が無い（工程 Task ${input.running} 件 / 同時に動かす数 ${queue.concurrency}）`,
    question: title,
    choices: [],
    recommendation: null,
    next: "返事は各行の Task か Issue で",
    source: { label: "バックログのキュー", url: null, taskId: null },
    route: "none",
    conditions: [],
    answers: [],
    stall: { since: stall.since, rows: stallOwnerRows(stall.holders, questions, input) },
  };
}

/**
 * Whether a stop asks again for a PR the person allowed its Task: an open (or held) stop whose `grant` names a merge /
 * answer grant, of which the person's grant to the same Task, repository, kind and PR is on record with a head
 * (`lastOwnerGrant`). A grant on record answers the stop for its head (the gate lets the merge through), so a stop that
 * still asks for it means the PR's head has moved since. No time is compared: a stop asked again keeps its series' first
 * time. `own`: the repository a sentence that names none is for (the workspace's backlog repository). GitHub is not asked.
 */
export function staleGrant(a: Pick<Ask, "kind" | "state" | "grant" | "task" | "workspace">, own: string | null, lastOwnerGrant: (taskId: string, repo: string, kind: string, target: number) => { at: number; head: string } | null): boolean {
  const taskId = a.task?.id;
  if (a.kind !== "stop" || (a.state !== "open" && a.state !== "held") || !a.grant || !taskId) return false;
  const ws = a.workspace?.id ?? null;
  return parseMergeGrants(a.grant).some((g) => {
    const repo = g.change ? (ws ? changeRepoOf(ws) : null) : (g.repo ?? own);
    return !!repo && lastOwnerGrant(taskId, repo, g.kind, g.target) !== null;
  });
}
