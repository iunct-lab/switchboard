import { describe, expect, test } from "bun:test";
import { fakeGh, GhError } from "./gh.ts";
import { ScanFetchError, scanIssues } from "./scan.ts";

const code = ["QWJK", "ZRTP"].join("-");
const row = (n: number, body: string | null, title?: string) => ({ html_url: `https://github.example/o/r/issues/${n}`, body, ...(title === undefined ? {} : { title }) });

describe("scanIssues", () => {
  test("a name of the host's AWS config is a hit of its own kind", async () => {
    const gh = fakeGh([() => [row(5, "一行目\naws --profile x-admin")], () => [], () => []]);
    expect(await scanIssues(gh, "o/r", Bun.sleep, { names: ["x-admin"], accountIds: [] })).toEqual({ hits: [{ url: "https://github.example/o/r/issues/5", kind: "aws-profile", line: 2 }], scanned: 1 });
  });

  test("an account id of the host's AWS config hits written bare; without the config it does not", async () => {
    const id = ["8642", "9753", "1086"].join("");
    const rows = () => fakeGh([() => [row(6, `一行目\nメモ ${id}`)], () => [], () => []]);
    expect(await scanIssues(rows(), "o/r", Bun.sleep, { names: [], accountIds: [id] })).toEqual({ hits: [{ url: "https://github.example/o/r/issues/6", kind: "account-id", line: 2 }], scanned: 1 });
    expect(await scanIssues(rows(), "o/r")).toEqual({ hits: [], scanned: 1 });
  });

  test("reads issues, comments and review comments, page by page, and names the place and the kind", async () => {
    const full = Array.from({ length: 100 }, (_, i) => row(i + 1, "着手: 枝 sb/1-x"));
    const gh = fakeGh([
      () => full,
      () => [row(101, null, "題だけ"), row(102, `一行目\n承認 https://d.example/?user_code=${code}`, "題")],
      () => [{ html_url: "https://github.example/o/r/issues/7#issuecomment-1", body: `コード ${code}` }],
      () => [],
    ]);
    expect(await scanIssues(gh, "o/r")).toEqual({
      hits: [
        // the approval URL carries the code, and "user_code" calls it one: both kinds
        { url: "https://github.example/o/r/issues/102", kind: "approval-url", line: 2 },
        { url: "https://github.example/o/r/issues/102", kind: "device-code", line: 2 },
        { url: "https://github.example/o/r/issues/7#issuecomment-1", kind: "device-code", line: 1 },
      ],
      scanned: 103,
    });
    expect(gh.calls.map((c) => (c.kind === "api" ? c.path : ""))).toEqual([
      "repos/o/r/issues?state=all&sort=created&direction=asc&per_page=100&page=1",
      "repos/o/r/issues?state=all&sort=created&direction=asc&per_page=100&page=2",
      "repos/o/r/issues/comments?sort=created&direction=asc&per_page=100&page=1",
      "repos/o/r/pulls/comments?sort=created&direction=asc&per_page=100&page=1",
    ]);
  });

  test("scanIssues reads pull request review bodies", async () => {
    const pr = { ...row(5, "PR の本文"), number: 5, pull_request: {} };
    const gh = fakeGh([
      () => [row(4, "Issue"), pr],
      () => [],
      () => [],
      () => [{ html_url: "https://github.example/o/r/pull/5#pullrequestreview-1", body: `LGTM\nコード ${code}` }, { html_url: "https://github.example/o/r/pull/5#pullrequestreview-2", body: "" }],
    ]);
    expect(await scanIssues(gh, "o/r")).toEqual({ hits: [{ url: "https://github.example/o/r/pull/5#pullrequestreview-1", kind: "device-code", line: 2 }], scanned: 3 });
    expect(gh.calls.at(-1)).toMatchObject({ path: "repos/o/r/pulls/5/reviews?per_page=100&page=1" });
  });

  test("scanIssues retries a failed page and gives up with ScanFetchError", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    const fail = () => { throw new GhError("HTTP 502"); };
    // the first try of the first page fails, the second answers: the hit is still found
    const gh = fakeGh([fail, () => [row(7, `コード ${code}`)], () => [], () => []]);
    expect(await scanIssues(gh, "o/r", sleep)).toEqual({ hits: [{ url: "https://github.example/o/r/issues/7", kind: "device-code", line: 1 }], scanned: 1 });
    expect(waits.length).toBe(1);
    // failing every time: three tries, then no answer at all
    const down = fakeGh([fail, fail, fail]);
    await expect(scanIssues(down, "o/r", sleep)).rejects.toBeInstanceOf(ScanFetchError);
    expect(down.calls.length).toBe(3);
    // a failure the client classified (a limit, an outage, auth) is not asked again, and the count says so
    const limited = fakeGh([() => { throw new GhError("secondary", "secondary"); }]);
    await expect(scanIssues(limited, "o/r", sleep)).rejects.toThrow("（1 回）");
    expect(limited.calls.length).toBe(1);
  });

  test("a list that cannot be read, or is not a list, is an error and not an empty result", async () => {
    await expect(scanIssues(fakeGh([() => { throw new GhError("HTTP 403"); }]), "o/r", async () => {})).rejects.toBeInstanceOf(ScanFetchError);
    await expect(scanIssues(fakeGh([() => ({ message: "Not Found" })]), "o/r")).rejects.toBeInstanceOf(ScanFetchError);
    await expect(scanIssues(fakeGh([() => [{ body: "x" }]]), "o/r")).rejects.toBeInstanceOf(ScanFetchError);
  });
});

describe("scanIssues since", () => {
  const gh = "https://github.com/o/r";
  const paths = (c: { calls: Array<{ kind: string; path?: string }> }) => c.calls.map((x) => x.path ?? "");

  test("since: the three lists ask for what was updated after it, and only the pull requests listed have their reviews read", async () => {
    const pr = { html_url: `${gh}/pull/5`, body: "PR", number: 5, pull_request: {} };
    const c = fakeGh([() => [pr], () => [], () => [], () => []]);
    expect(await scanIssues(c, "o/r", Bun.sleep, undefined, { since: "2026-10-20T00:00:00Z" })).toEqual({ hits: [], scanned: 1 });
    expect(paths(c)).toEqual([
      "repos/o/r/issues?since=2026-10-20T00%3A00%3A00Z&state=all&sort=created&direction=asc&per_page=100&page=1",
      "repos/o/r/issues/comments?since=2026-10-20T00%3A00%3A00Z&sort=created&direction=asc&per_page=100&page=1",
      "repos/o/r/pulls/comments?since=2026-10-20T00%3A00%3A00Z&sort=created&direction=asc&per_page=100&page=1",
      "repos/o/r/pulls/5/reviews?per_page=100&page=1",
    ]);
    // without since: every row, as before
    const all = fakeGh([() => [], () => [], () => []]);
    await scanIssues(all, "o/r");
    expect(paths(all)).toEqual(["repos/o/r/issues?state=all&sort=created&direction=asc&per_page=100&page=1", "repos/o/r/issues/comments?sort=created&direction=asc&per_page=100&page=1", "repos/o/r/pulls/comments?sort=created&direction=asc&per_page=100&page=1"]);
  });

  test("since: an earlier hit outside the difference is read again and stays a hit until its text is fixed or deleted", async () => {
    const recheck = [`${gh}/issues/3`, `${gh}/issues/3#issuecomment-9`, `${gh}/pull/5#discussion_r7`, `${gh}/pull/5#pullrequestreview-8`, `${gh}/issues/6`];
    const still = fakeGh([() => [], () => [], () => [], () => ({ title: "題", body: `コード ${code}` }), () => ({ body: "直した" }), () => { throw new GhError("gh: Not Found (HTTP 404)"); }, () => ({ body: `x\nコード ${code}` }), () => { throw new GhError("gh: This issue was deleted (HTTP 410)"); }]);
    expect(await scanIssues(still, "o/r", async () => {}, undefined, { since: "2026-10-20T00:00:00Z", recheck })).toEqual({
      hits: [
        { url: `${gh}/issues/3`, kind: "device-code", line: 1 },
        { url: `${gh}/pull/5#pullrequestreview-8`, kind: "device-code", line: 2 },
      ],
      scanned: 3,
    });
    // each place by its own API path; a deleted one (404, or 410 for an Issue) is asked once, not retried
    expect(paths(still).slice(3)).toEqual(["repos/o/r/issues/3", "repos/o/r/issues/comments/9", "repos/o/r/pulls/comments/7", "repos/o/r/pulls/5/reviews/8", "repos/o/r/issues/6"]);
  });

  test("since: an earlier hit whose URL writes the repository in another case is this repository's and is read again", async () => {
    const c = fakeGh([() => [], () => [], () => [], () => ({ title: "題", body: `コード ${code}` })]);
    expect(await scanIssues(c, "Owner/Repo", async () => {}, undefined, { since: "2026-10-20T00:00:00Z", recheck: ["https://github.com/owner/repo/issues/12"] })).toEqual({ hits: [{ url: "https://github.com/owner/repo/issues/12", kind: "device-code", line: 1 }], scanned: 1 });
    expect(paths(c).slice(3)).toEqual(["repos/Owner/Repo/issues/12"]);
  });

  test("since: a place the difference already read is not asked again; another failure has no answer", async () => {
    const c = fakeGh([() => [{ html_url: `${gh}/issues/3`, title: "題", body: "直した" }], () => [], () => []]);
    expect(await scanIssues(c, "o/r", Bun.sleep, undefined, { since: "2026-10-20T00:00:00Z", recheck: [`${gh}/issues/3`] })).toEqual({ hits: [], scanned: 1 });
    expect(c.calls).toHaveLength(3);
    const down = fakeGh([() => [], () => [], () => [], () => { throw new GhError("HTTP 502"); }, () => { throw new GhError("HTTP 502"); }, () => { throw new GhError("HTTP 502"); }]);
    await expect(scanIssues(down, "o/r", async () => {}, undefined, { recheck: [`${gh}/issues/3`] })).rejects.toBeInstanceOf(ScanFetchError);
  });

  test("since: the recheck path checks with the host's AWS config too", async () => {
    const id = ["8642", "9753", "1086"].join("");
    const c = fakeGh([() => [], () => [], () => [], () => ({ body: `メモ ${id}` })]);
    expect(await scanIssues(c, "o/r", Bun.sleep, { names: [], accountIds: [id] }, { since: "2026-10-20T00:00:00Z", recheck: [`${gh}/issues/4#issuecomment-1`] })).toEqual({ hits: [{ url: `${gh}/issues/4#issuecomment-1`, kind: "account-id", line: 1 }], scanned: 1 });
  });
});

describe("scanIssues past the end GitHub puts on a list", () => {
  const gh = "https://github.com/o/r";
  const time = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString().replace(".000", "");
  const now = async () => {}; // no real wait between tries
  type Row = { html_url: string; body: string; created_at?: string; number?: number; pull_request?: object };
  const issues = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ html_url: `${gh}/issues/${i + 1}`, body: "x", created_at: time(i) }));

  /** As GitHub answers: the issues created in order, `since` keeps those updated at or after it, no page past the 300th. */
  const serve = (list: Row[], reviews: Row[] = []) =>
    fakeGh(Array.from({ length: 1000 }, () => (call) => {
      const url = new URL(call.kind === "api" ? call.path : "", "https://api.example/");
      const page = Number(url.searchParams.get("page"));
      if (url.pathname.endsWith("/reviews")) return reviews.slice((page - 1) * 100, page * 100);
      if (url.pathname !== "/repos/o/r/issues") return [];
      const since = url.searchParams.get("since");
      if (page > 300) throw new GhError("gh: pagination is limited for this resource (HTTP 422)");
      const rows = since === null ? list : list.filter((r) => Date.parse(r.created_at ?? "") >= Date.parse(since));
      return rows.slice((page - 1) * 100, page * 100);
    }));
  const paths = (c: { calls: Array<{ kind: string; path?: string }> }) => c.calls.map((x) => x.path ?? "");

  test("reads on from the creation time of the 300th page's last row, and counts and reads nothing twice", async () => {
    const list = issues(30_050);
    // the row read twice is a pull request with a hit of its own, and the other hit lies past the 300th page
    list[29_999] = { ...list[29_999]!, html_url: `${gh}/pull/30000`, body: `コード ${code}`, number: 30000, pull_request: {} };
    list[30_020] = { ...list[30_020]!, body: `コード ${code}` };
    const c = serve(list, [{ html_url: `${gh}/pull/30000#pullrequestreview-1`, body: "LGTM" }]);
    expect(await scanIssues(c, "o/r", now)).toEqual({
      hits: [
        { url: `${gh}/pull/30000`, kind: "device-code", line: 1 },
        { url: `${gh}/issues/30021`, kind: "device-code", line: 1 },
      ],
      scanned: 30_051,
    });
    expect(paths(c)[300]).toBe(`repos/o/r/issues?since=${encodeURIComponent(time(29_999))}&state=all&sort=created&direction=asc&per_page=100&page=1`);
    expect(paths(c).filter((p) => p.includes("/reviews?"))).toEqual(["repos/o/r/pulls/30000/reviews?per_page=100&page=1"]);
  });

  test("the review bodies of one pull request are read page by page to the end, without reading on", async () => {
    const reviews = Array.from({ length: 30_050 }, (_, i) => ({ html_url: `${gh}/pull/1#pullrequestreview-${i + 1}`, body: "LGTM" }));
    const c = serve([{ html_url: `${gh}/pull/1`, body: "x", number: 1, pull_request: {} }], reviews);
    expect(await scanIssues(c, "o/r", now)).toEqual({ hits: [], scanned: 30_051 });
    expect(paths(c).at(-1)).toBe("repos/o/r/pulls/1/reviews?per_page=100&page=301");
  });

  test("a start that does not move on is no answer, not an empty result and not an endless read", async () => {
    // every row created at one time: reading on from it gives the same pages
    const same = serve(issues(30_050).map((r) => ({ ...r, created_at: time(0) })));
    await expect(scanIssues(same, "o/r", now)).rejects.toBeInstanceOf(ScanFetchError);
    expect(same.calls.length).toBe(600);
    // the 300th page ends before the `since` asked for: that `since` is the newer start, and it was read already
    const old = issues(30_050);
    const late = fakeGh(Array.from({ length: 300 }, (_, i) => () => old.slice(i * 100, (i + 1) * 100)));
    await expect(scanIssues(late, "o/r", now, undefined, { since: "2026-10-20T00:00:00Z" })).rejects.toBeInstanceOf(ScanFetchError);
    expect(late.calls.length).toBe(300);
  });

  test("a last row of the 300th page without a creation time is no answer", async () => {
    const list = issues(30_000);
    delete list[29_999]!.created_at;
    const c = serve(list);
    await expect(scanIssues(c, "o/r", now)).rejects.toThrow("created_at");
    expect(c.calls.length).toBe(300);
  });
});
