// test-reads: none
import { describe, expect, test } from "bun:test";
import { fakeGh, type FakeCall } from "./gh.ts";
import { readReplies, replyThreads, type ReplyRow } from "./review-reply.ts";

describe("readReplies", () => {
  test("rows with a reply, with resolve only, and with both; a row with neither, a bad id, a duplicate and a non-array are input errors", () => {
    expect(readReplies('[{"comment":1,"body":"x","resolve":true},{"comment":2,"resolve":true},{"comment":3,"body":"y"}]')).toEqual([
      { comment: 1, body: "x", resolve: true },
      { comment: 2, resolve: true },
      { comment: 3, body: "y", resolve: false },
    ]);
    for (const bad of ['[{"comment":1}]', '[{"comment":1,"resolve":false}]', '[{"comment":"1","resolve":true}]', '[{"comment":1,"body":"","resolve":true}]', '[{"comment":1,"resolve":true},{"comment":1,"resolve":true}]', "{}", "[]", "not json"]) {
      expect(() => readReplies(bad)).toThrow();
    }
  });
});

// a thread: the id of its first comment, its id, and (after replies) whether it is resolved and its last comment
type T = [number, string] | [number, string, boolean, string];
const page = (ids: T[], next: string | null = null) => ({
  repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes: ids.map(([c, t, resolved = false, last = "finding"]) => ({ id: t, isResolved: resolved, first: { nodes: [{ databaseId: c }] }, last: { nodes: [{ body: last }] } })) } } },
});
const rowsOf = (n: number, resolveFrom = 0): ReplyRow[] => Array.from({ length: n }, (_, i) => ({ comment: 100 + i, body: `reply ${i}`, resolve: i >= resolveFrom }));
const allThreads = (n: number): Array<[number, string]> => Array.from({ length: n }, (_, i) => [100 + i, `PRRT_${i}`]);
// what GitHub answers for a mutation: every alias of the query succeeds
const succeed = (c: FakeCall) => {
  const q = (c as Extract<FakeCall, { kind: "graphql" }>).query;
  const ans: Record<string, unknown> = {};
  for (const m of q.matchAll(/\b([rs])(\d+): (addPullRequestReviewThreadReply|resolveReviewThread)/g)) ans[`${m[1]}${m[2]}`] = m[1] === "r" ? { comment: { databaseId: 9000 + Number(m[2]) } } : { thread: { isResolved: true } };
  return ans;
};
const mutations = (gh: { calls: FakeCall[] }) => gh.calls.filter((c) => c.kind === "graphql" && c.query.startsWith("mutation")) as Array<Extract<FakeCall, { kind: "graphql" }>>;
const aliases = (q: string) => [...q.matchAll(/\b([rs]\d+): /g)].map((m) => m[1]!);

describe("replyThreads", () => {
  test("7 replies, 6 of them with a resolve: one read of the threads and one mutation, aliases r0..r6 and six s*", async () => {
    const gh = fakeGh([() => page(allThreads(7)), succeed]);
    const r = await replyThreads(gh, "o", "n", "7", rowsOf(7, 1));
    expect(r).toEqual({ replied: 7, resolved: 6, failed: [] });
    expect(gh.calls.length).toBe(2);
    expect(gh.calls[0]!.kind === "graphql" && gh.calls[0]!.query).toContain("reviewThreads");
    const [m] = mutations(gh);
    expect(aliases(m!.query).filter((a) => a.startsWith("r"))).toEqual(["r0", "r1", "r2", "r3", "r4", "r5", "r6"]);
    expect(aliases(m!.query).filter((a) => a.startsWith("s"))).toEqual(["s1", "s2", "s3", "s4", "s5", "s6"]);
    // the text of a reply is a variable, never part of the query
    expect(m!.query).not.toContain("reply 0");
    expect(m!.vars).toMatchObject({ t0: "PRRT_0", b0: "reply 0", t6: "PRRT_6", b6: "reply 6" });
  });

  test("21 replies are two mutations: 20 and 1", async () => {
    const gh = fakeGh([() => page(allThreads(21)), succeed, succeed]);
    const r = await replyThreads(gh, "o", "n", "7", rowsOf(21));
    expect(r).toMatchObject({ replied: 21, resolved: 21, failed: [] });
    const m = mutations(gh);
    expect(m.map((x) => aliases(x.query).filter((a) => a.startsWith("r")).length)).toEqual([20, 1]);
  });

  test("a row without a body only resolves: s<i> and no r<i>, and no body variable", async () => {
    const gh = fakeGh([() => page(allThreads(2)), succeed]);
    const r = await replyThreads(gh, "o", "n", "7", [{ comment: 100, body: "x", resolve: true }, { comment: 101, resolve: true }]);
    expect(r).toEqual({ replied: 1, resolved: 2, failed: [] });
    const [m] = mutations(gh);
    expect(aliases(m!.query)).toEqual(["r0", "s0", "s1"]);
    expect(Object.keys(m!.vars).sort()).toEqual(["b0", "t0", "t1"]);
  });

  test("the threads are read over every page", async () => {
    const gh = fakeGh([() => page([[100, "PRRT_0"]], "cur"), (c) => { expect((c as Extract<FakeCall, { kind: "graphql" }>).vars.a).toBe("cur"); return page([[101, "PRRT_1"]]); }, succeed]);
    const r = await replyThreads(gh, "o", "n", "7", rowsOf(2));
    expect(r).toMatchObject({ replied: 2, failed: [] });
  });

  test("one comment with no thread is named; the other 6 are sent", async () => {
    const threads = allThreads(7).filter(([c]) => c !== 103);
    const gh = fakeGh([() => page(threads), succeed]);
    const r = await replyThreads(gh, "o", "n", "7", rowsOf(7));
    expect(r.failed).toEqual(["comment 103: この PR のスレッドの最初のコメントに無い"]);
    expect(r).toMatchObject({ replied: 6, resolved: 6 });
    const [m] = mutations(gh);
    expect(aliases(m!.query).filter((a) => a.startsWith("r")).length).toBe(6);
    expect(Object.values(m!.vars)).not.toContain("reply 3");
  });

  test("a reply or resolve GitHub did not confirm is named for its row only, and the next request is still sent", async () => {
    const gh = fakeGh([
      () => page(allThreads(22)),
      succeed,
      (c) => { const a = succeed(c); a.s1 = { thread: { isResolved: false } }; delete a.r0; return a; },
    ]);
    const r = await replyThreads(gh, "o", "n", "7", rowsOf(22));
    expect(r.failed).toEqual(["comment 120: 返信が付かなかった", "comment 121: resolve にならなかった"]);
    expect(r).toMatchObject({ replied: 21, resolved: 21 });
  });

  test("a refused request is read again: the rows that went through are not named, so a retry does not reply twice", async () => {
    // GitHub refused one alias of the first request and ran the other 19; gh drops their data with the error
    const after: T[] = allThreads(22).map(([c, t], i) => (i < 20 && i !== 7 ? [c, t, true, `reply ${i}`] : [c, t]));
    const gh = fakeGh([() => page(allThreads(22)), () => { throw new Error("GraphQL: boom"); }, () => page(after), succeed]);
    const r = await replyThreads(gh, "o", "n", "7", rowsOf(22));
    expect(r.failed).toEqual(["comment 107: 返信・resolveが入らなかった（GraphQL: boom）"]);
    expect(r).toMatchObject({ replied: 21, resolved: 21 });
    expect(mutations(gh).length).toBe(2);
  });

  test("a refused request whose threads cannot be read again names its rows as not known to have gone through", async () => {
    const gh = fakeGh([() => page(allThreads(2)), () => { throw new Error("GraphQL: boom"); }, () => { throw new Error("HTTP 502"); }]);
    const r = await replyThreads(gh, "o", "n", "7", rowsOf(2));
    expect(r.failed).toEqual([
      "comment 100: 送れたか分からない（GraphQL: boom。読み直しも失敗: HTTP 502）。送り直す前にスレッドを確かめる",
      "comment 101: 送れたか分からない（GraphQL: boom。読み直しも失敗: HTTP 502）。送り直す前にスレッドを確かめる",
    ]);
    expect(r).toMatchObject({ replied: 0, resolved: 0 });
  });
});
