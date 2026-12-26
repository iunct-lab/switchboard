// test-reads: scripts/setup/request_issue.sh .github/workflows/ci.yml scripts/ci.ts
/**
 * tag-ci's follow-up over a newest tag that passed: a failure request with no derived PBI is closed, one with a derived PBI
 * is told once and left open. The real followUp and derivedPbisOf; only where the requests are kept is faked.
 */
import { describe, expect, test } from "bun:test";
import { NO_HOST } from "../ops-kit/src/secrets";
import type { Filed, OpenRequest } from "./file-request";
import { failureRequest, followUp, REQUEST_TITLE, type FollowDeps, type TagCiEntry } from "./tag-ci";

const shaOf = (tag: string) => tag.replace(/\D/g, "").padEnd(40, "a");
const passed = (tag: string): TagCiEntry => ({ tag, sha: shaOf(tag), result: "pass", ran: false });

/** Requests as the app keeps them: a close takes one out of `open`; text is the body and its comments. */
function store(bodyOf: (n: number) => string, count = 1) {
  const open: OpenRequest[] = Array.from({ length: count }, (_, i) => ({ ref: `#${100 + i}`, title: `${REQUEST_TITLE}bun test で落ちる（h${i}）` }));
  const comments: Array<{ ref: string; body: string }> = [];
  const closed: Array<{ ref: string; body: string | null }> = [];
  const filed: string[] = [];
  const logs: string[] = [];
  const d: FollowDeps = {
    results: async () => new Map(),
    history: async () => ({ last: null, before: null }),
    sh: async () => "",
    log: (l) => void logs.push(l),
    file: async (r): Promise<Filed> => {
      if (open.some((o) => o.title === r.title)) return { open: open.find((o) => o.title === r.title)!.ref };
      filed.push(r.title);
      open.push({ ref: `#${100 + open.length + closed.length}`, title: r.title });
      return { filed: 1 };
    },
    comment: async (ref, body) => void comments.push({ ref, body }),
    close: async (ref, body) => {
      closed.push({ ref, body });
      open.splice(open.findIndex((o) => o.ref === ref), 1);
    },
    open: async () => [...open, { ref: "#7", title: "要望: ほかの検査" }],
    text: async (ref) => [bodyOf(Number(ref.slice(1)) - 100), ...comments.filter((c) => c.ref === ref).map((c) => c.body)].join("\n"),
    print: () => undefined,
  };
  return { d, open, comments, closed, filed, logs };
}

const noDerived = () => "## 要望\n直してほしい\n\n## 派生 PBI\n\n## 解釈メモ\n- 同じ失敗は同じ題";
const derived = () => "## 要望\n直してほしい\n\n## 派生 PBI\n- #123\n\n## 解釈メモ\n- 同じ失敗は同じ題";

describe("tag-ci: a pass over the open failure requests", () => {
  test("a request with no derived PBI is closed once, with the tag in what it says; other requests are left", async () => {
    const q = store(noDerived, 2);
    await followUp([passed("v3.0.0")], "o/r", "/repo", true, q.d);
    expect(q.closed.map((c) => c.ref)).toEqual(["#100", "#101"]);
    for (const c of q.closed) expect(c.body).toContain("v3.0.0 で通った");
    expect(q.comments).toEqual([]);
    expect(q.open).toEqual([]);
    // the next run has nothing to close
    await followUp([passed("v4.0.0")], "o/r", "/repo", true, q.d);
    expect(q.closed).toHaveLength(2);
  });

  test("a request with a derived PBI is told once over three passes and never closed", async () => {
    const q = store(derived);
    for (const tag of ["v3.0.0", "v4.0.0", "v5.0.0"]) await followUp([passed(tag)], "o/r", "/repo", true, q.d);
    expect(q.comments).toEqual([{ ref: "#100", body: "v3.0.0 で通った" }]);
    expect(q.closed).toEqual([]);
    expect(q.open).toHaveLength(1);
  });

  test("after a close, the same failure files a new request and the closed one is not commented on", async () => {
    const q = store(noDerived);
    await followUp([passed("v3.0.0")], "o/r", "/repo", true, q.d);
    expect(q.open).toEqual([]);
    const failing: TagCiEntry = { tag: "v4.0.0", sha: shaOf("v4.0.0"), result: "fail", ran: true, step: "bun test", fails: ["(fail) a > b"] };
    await followUp([failing, passed("v3.0.0")], "o/r", "/repo", true, q.d, "2026-12-08", NO_HOST);
    expect(q.filed).toEqual([failureRequest({ tag: "v4.0.0", sha: shaOf("v4.0.0"), step: "bun test", fails: ["(fail) a > b"], lastPass: "v3.0.0", commits: [] }, "x", NO_HOST).title]);
    expect(q.comments).toEqual([]);
  });

  test("a close that fails does not stop the others or the run; one whose comment was made is closed without it next time", async () => {
    const q = store(noDerived, 2);
    let fails = true;
    const flaky: FollowDeps = {
      ...q.d,
      close: async (ref, body) => {
        if (ref === "#100" && fails) {
          // the comment goes in, then the close fails
          if (body !== null) await q.d.comment(ref, body);
          throw new Error("app down");
        }
        return q.d.close(ref, body);
      },
    };
    await followUp([passed("v3.0.0")], "o/r", "/repo", true, flaky);
    expect(q.closed.map((c) => c.ref)).toEqual(["#101"]);
    expect(q.logs.some((l) => l.includes("#100") && l.includes("閉じる・コメントができなかった（app down）"))).toBe(true);
    fails = false;
    // a newer tag passed in between: the reason line, not the tag, says the comment was made
    await followUp([passed("v4.0.0")], "o/r", "/repo", true, flaky);
    expect(q.closed.at(-1)).toEqual({ ref: "#100", body: null });
    expect(q.comments.filter((c) => c.ref === "#100")).toHaveLength(1);
  });

  test("with --repo nothing is closed or commented", async () => {
    const q = store(noDerived);
    await followUp([passed("v3.0.0")], "o/r", "/repo", false, q.d);
    expect(q.closed).toEqual([]);
    expect(q.comments).toEqual([]);
  });
});
