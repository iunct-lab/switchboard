/**
 * `ops-kit pr reply-threads`: the answers to a PR's review findings (a reply on the thread, a resolve, or both) go out
 * together once the triage is done: one GraphQL request for every 20 replies, however many threads there are.
 * Only `addPullRequestReviewThreadReply` and `resolveReviewThread` are ever sent; the bodies travel as variables.
 */
import { readFileSync } from "node:fs";
import type { GhClient } from "./gh.ts";

/** Replies in one request. Fixed, not a setting. */
export const REPLIES_PER_REQUEST = 20;

export interface ReplyRow {
  /** The id of the finding's inline comment (the first comment of its thread). */
  comment: number;
  /** The reply; a row without one only resolves. */
  body?: string;
  resolve: boolean;
}

/** The rows of the input file: `[{ "comment": <id>, "body": "<reply>", "resolve": true|false }]`. A malformed input throws. */
export function readReplies(text: string): ReplyRow[] {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error("入力が JSON ではありません");
  }
  if (!Array.isArray(raw) || raw.length === 0) throw new Error("入力は 1 件以上の配列（[{comment, body, resolve}]）にしてください");
  const seen = new Set<number>();
  return raw.map((r: unknown, i) => {
    const o = (r ?? {}) as Record<string, unknown>;
    const at = `入力の ${i} 番目`;
    if (typeof o.comment !== "number" || !Number.isInteger(o.comment) || o.comment <= 0) throw new Error(`${at}: comment は指摘のコメントの id（正の整数）にしてください`);
    if (seen.has(o.comment)) throw new Error(`${at}: comment ${o.comment} が重複しています`);
    seen.add(o.comment);
    if (o.body !== undefined && (typeof o.body !== "string" || o.body.trim() === "")) throw new Error(`${at}: body は空でない文字列にしてください`);
    if (o.resolve !== undefined && typeof o.resolve !== "boolean") throw new Error(`${at}: resolve は true か false にしてください`);
    if (o.body === undefined && o.resolve !== true) throw new Error(`${at}: body も resolve も無い行です`);
    return { comment: o.comment, ...(o.body === undefined ? {} : { body: o.body }), resolve: o.resolve === true };
  });
}

export interface Thread {
  id: string;
  resolved: boolean;
  /** The body of the thread's last comment: a reply that went through is the last one. */
  last: string | null;
}

/** The threads of a PR by the database id of each thread's first comment, over every page of `reviewThreads`. */
export async function threadsOf(gh: GhClient, owner: string, name: string, pr: string): Promise<Map<number, Thread>> {
  const found = new Map<number, Thread>();
  let after: string | null = null;
  for (;;) {
    const data = (await gh.graphql(
      "query($o:String!,$n:String!,$p:Int!,$a:String){ repository(owner:$o,name:$n){ pullRequest(number:$p){ reviewThreads(first:100,after:$a){ pageInfo{ hasNextPage endCursor } nodes{ id isResolved first: comments(first:1){ nodes{ databaseId } } last: comments(last:1){ nodes{ body } } } } } } }",
      { o: owner, n: name, p: Number(pr), a: after },
    )) as { repository?: { pullRequest?: { reviewThreads?: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<{ id: string; isResolved: boolean; first: { nodes: Array<{ databaseId: number }> }; last: { nodes: Array<{ body: string }> } }> } } } };
    const threads = data.repository?.pullRequest?.reviewThreads;
    if (!threads) throw new Error(`PR #${pr} のレビュースレッドを読めませんでした`);
    for (const t of threads.nodes) {
      const first = t.first.nodes[0]?.databaseId;
      if (first !== undefined) found.set(first, { id: t.id, resolved: t.isResolved, last: t.last.nodes[0]?.body ?? null });
    }
    if (!threads.pageInfo.hasNextPage) return found;
    after = threads.pageInfo.endCursor;
  }
}

export interface Replied {
  replied: number;
  resolved: number;
  /** `comment <id>: <reason>` for each row that did not go through. */
  failed: string[];
}

type Answer = Record<string, { comment?: { databaseId?: number } | null; thread?: { isResolved?: boolean } | null } | null | undefined>;

/**
 * Sends the rows, 20 at a time. A row whose thread is not found is named and left out; the others are sent.
 * A failed request may still have run some of its aliases (GitHub runs the others when one is refused, and gh then
 * drops the data), so the threads are read again: a row whose reply is the thread's last comment and whose resolve
 * holds went through, and only the rest are named. The next request is still sent.
 */
export async function replyThreads(gh: GhClient, owner: string, name: string, pr: string, rows: ReplyRow[]): Promise<Replied> {
  const threads = await threadsOf(gh, owner, name, pr);
  const out: Replied = { replied: 0, resolved: 0, failed: [] };
  const sendable = rows.filter((r) => {
    if (threads.has(r.comment)) return true;
    out.failed.push(`comment ${r.comment}: この PR のスレッドの最初のコメントに無い`);
    return false;
  });
  for (let at = 0; at < sendable.length; at += REPLIES_PER_REQUEST) {
    const batch = sendable.slice(at, at + REPLIES_PER_REQUEST);
    const decls: string[] = [];
    const calls: string[] = [];
    const vars: Record<string, unknown> = {};
    batch.forEach((r, i) => {
      decls.push(`$t${i}:ID!`);
      vars[`t${i}`] = threads.get(r.comment)!.id;
      if (r.body !== undefined) {
        decls.push(`$b${i}:String!`);
        vars[`b${i}`] = r.body;
        calls.push(`r${i}: addPullRequestReviewThreadReply(input:{ pullRequestReviewThreadId: $t${i}, body: $b${i} }){ comment{ databaseId } }`);
      }
      if (r.resolve) calls.push(`s${i}: resolveReviewThread(input:{ threadId: $t${i} }){ thread{ isResolved } }`);
    });
    let data: Answer;
    try {
      data = (await gh.graphql(`mutation(${decls.join(",")}){ ${calls.join(" ")} }`, vars)) as Answer;
    } catch (e) {
      const why = (e as Error).message;
      let now: Map<number, Thread>;
      try {
        now = await threadsOf(gh, owner, name, pr);
      } catch (again) {
        for (const r of batch) out.failed.push(`comment ${r.comment}: 送れたか分からない（${why}。読み直しも失敗: ${(again as Error).message}）。送り直す前にスレッドを確かめる`);
        continue;
      }
      for (const r of batch) {
        const t = now.get(r.comment);
        const replied = r.body === undefined || t?.last === r.body;
        const resolved = !r.resolve || t?.resolved === true;
        if (r.body !== undefined && replied) out.replied++;
        if (r.resolve && resolved) out.resolved++;
        if (!replied || !resolved) out.failed.push(`comment ${r.comment}: ${[!replied && "返信", !resolved && "resolve"].filter(Boolean).join("・")}が入らなかった（${why}）`);
      }
      continue;
    }
    batch.forEach((r, i) => {
      const why: string[] = [];
      if (r.body !== undefined) {
        if (data[`r${i}`]?.comment?.databaseId === undefined) why.push("返信が付かなかった");
        else out.replied++;
      }
      if (r.resolve) {
        if (data[`s${i}`]?.thread?.isResolved !== true) why.push("resolve にならなかった");
        else out.resolved++;
      }
      if (why.length) out.failed.push(`comment ${r.comment}: ${why.join("・")}`);
    });
  }
  return out;
}

export const readReplyFile = (file: string): ReplyRow[] => readReplies(readFileSync(file, "utf8"));
