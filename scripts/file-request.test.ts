import { describe, expect, test } from "bun:test";
import { closedRequests, closeRequest, commentRequest, type FileDeps, fileRequest, openRequests, requestText } from "./file-request";

const TITLE = "定期の検査: モデル一覧のズレ";
const LIST = { creates: [{ localId: "op_7f3a", title: "アプリだけの要望" }, { localId: "op_9c1d", title: "閉じた作成" }] };
const VIEW: Record<string, string> = { op_7f3a: "OPEN", op_9c1d: "CLOSED" };
const RECORDS = {
  issues: [
    { number: 2875, title: TITLE, state: "OPEN", labels: ["type:request"] },
    { number: 2876, title: "PBI: 同じ題でも PBI", state: "OPEN", labels: ["type:pbi"] },
    { number: 2000, title: "閉じた要望", state: "CLOSED", labels: ["type:request"] },
  ],
};

/** A fake run: what each command answers, and every command it was asked. */
function fake(opts: { env?: Record<string, string | undefined>; list?: { out: string; code: number }; view?: { out: string; code: number }; records?: FileDeps["records"] } = {}) {
  const calls: string[][] = [];
  const deps: FileDeps = {
    env: opts.env ?? { BACKLOG_URL: "http://127.0.0.1:1/api/backlog", GH_REPO: "acme/app" },
    exec: async (cmd) => {
      calls.push(cmd);
      if (cmd.includes("view")) return opts.view ?? { out: JSON.stringify({ issue: { state: VIEW[cmd[cmd.indexOf("view") + 1]!] } }), code: 0 };
      if (cmd.includes("backlog")) return opts.list ?? { out: JSON.stringify(LIST), code: 0 };
      if (cmd[0] === "gh") return { out: `${JSON.stringify({ number: 12, title: TITLE })}\n`, code: 0 };
      return { out: ">> 要望を作成: #3000\n", code: 0 };
    },
    records: opts.records ?? (async () => RECORDS),
  };
  return { deps, calls, filed: () => calls.some((c) => c.some((a) => a.endsWith("request_issue.sh"))) };
}

describe("fileRequest", () => {
  test("アプリの Task: the stored open requests and creates, gh api is not called", async () => {
    const f = fake();
    expect(await openRequests(f.deps)).toEqual([
      { ref: "#2875", title: TITLE },
      { ref: "op_7f3a", title: "アプリだけの要望" },
    ]);
    expect(f.calls.some((c) => c[0] === "gh")).toBe(false);
    expect(f.calls[0]).toEqual(expect.arrayContaining(["backlog", "list", "--fresh", "--json"]));
  });

  test("番号つきの保存値: the same title as a stored numbered request → not filed, its number", async () => {
    const f = fake();
    expect(await fileRequest({ title: TITLE, body: "b" }, f.deps)).toEqual({ open: "#2875" });
    expect(f.filed()).toBe(false);
  });

  test("番号の付いていない作成: the same title as a create GitHub has not numbered → not filed, its localId", async () => {
    const f = fake();
    expect(await fileRequest({ title: "アプリだけの要望", body: "b" }, f.deps)).toEqual({ open: "op_7f3a" });
    expect(f.filed()).toBe(false);
    // a closed request, a create closed here, or a PBI of the same title is not an open request
    for (const title of ["閉じた要望", "閉じた作成"]) {
      const g = fake();
      expect(await fileRequest({ title, body: "b" }, g.deps)).toEqual({ filed: 3000 });
      expect(g.filed()).toBe(true);
    }
  });

  test("アプリが答えない: backlog list exit ≠ 0 or the records unread → throws, request_issue.sh is not run", async () => {
    const f = fake({ list: { out: "", code: 2 } });
    await expect(fileRequest({ title: TITLE, body: "b" }, f.deps)).rejects.toThrow("アプリから開いている要望を読めなかった（ops-kit backlog list exit 2）。判定できないので起票しない");
    expect(f.filed()).toBe(false);
    expect(f.calls.some((c) => c[0] === "gh")).toBe(false);
    const g = fake({ records: async () => { throw new Error("down"); } });
    await expect(fileRequest({ title: TITLE, body: "b" }, g.deps)).rejects.toThrow("判定できないので起票しない");
    expect(g.filed()).toBe(false);
    const h = fake({ view: { out: "", code: 2 } });
    await expect(fileRequest({ title: TITLE, body: "b" }, h.deps)).rejects.toThrow("アプリから op_7f3a を読めなかった（ops-kit backlog view exit 2）。判定できないので起票しない");
    expect(h.filed()).toBe(false);
  });

  test("Task の外: REST as before", async () => {
    const f = fake({ env: {} });
    expect(await fileRequest({ title: TITLE, body: "b" }, f.deps)).toEqual({ open: "#12" });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toEqual(expect.arrayContaining(["gh", "api", expect.stringMatching(/^repos\/[^/]+\/[^/]+\/issues$/), "labels=type:request"]));
  });
});

test("fileRequest: request_issue.sh's output goes to `out` when given", async () => {
  const f = fake();
  const out: string[] = [];
  expect(await fileRequest({ title: "新しい要望", body: "b" }, { ...f.deps, out: (o) => void out.push(o) })).toEqual({ filed: 3000 });
  expect(out).toEqual([">> 要望を作成: #3000\n"]);
});

describe("commentRequest", () => {
  test("アプリの Task: ops-kit backlog comment, a localId too; outside: gh issue comment, a number only", async () => {
    const f = fake();
    await commentRequest("#2875", "v2 で通った", f.deps);
    await commentRequest("op_7f3a", "v2 で通った", f.deps);
    expect(f.calls.map((c) => c.slice(2, 4).join(" "))).toEqual(["backlog comment", "backlog comment"]);
    expect(f.calls.map((c) => c[4])).toEqual(["2875", "op_7f3a"]);
    const g = fake({ env: { GH_REPO: "acme/app" } });
    await commentRequest("#12", "x", g.deps);
    expect(g.calls[0]!.slice(0, 4)).toEqual(["gh", "issue", "comment", "12"]);
    await expect(commentRequest("op_7f3a", "x", g.deps)).rejects.toThrow("番号が無い");
  });
});

describe("closeRequest", () => {
  test("アプリの Task: backlog comment then backlog edit --state closed; outside: gh issue comment then gh issue close; a failed close throws", async () => {
    const f = fake();
    await closeRequest("#2875", "解けた", f.deps);
    expect(f.calls.map((c) => c.slice(2, 4).join(" "))).toEqual(["backlog comment", "backlog edit"]);
    expect(f.calls[1]).toEqual(["bun", expect.any(String), "backlog", "edit", "2875", "--state", "closed", "--reason", "completed"]);
    const g = fake({ env: { GH_REPO: "acme/app" } });
    await closeRequest("#12", "x", g.deps);
    expect(g.calls.map((c) => c.slice(0, 4).join(" "))).toEqual(["gh issue comment 12", "gh issue close 12"]);
    const bad: FileDeps = { ...f.deps, exec: async (cmd) => ({ out: "", code: cmd.includes("edit") ? 1 : 0 }) };
    await expect(closeRequest("#2875", "x", bad)).rejects.toThrow("閉じられなかった");
    const h = fake();
    await closeRequest("#2875", null, h.deps);
    expect(h.calls.map((c) => c.slice(2, 4).join(" "))).toEqual(["backlog edit"]);
  });
});

test("requestText: the body and comments in the app's Task; gh issue view outside", async () => {
  const f = fake();
  const view = { issue: { body: "本文" }, comments: [{ body: "v2 で通った" }] };
  const text = await requestText("#2875", { ...f.deps, exec: async (cmd) => (f.calls.push(cmd), { out: JSON.stringify(view), code: 0 }) });
  expect(text).toContain("本文\nv2 で通った");
  expect(f.calls[0]).toEqual(expect.arrayContaining(["backlog", "view", "2875", "--json"]));
  const g = fake({ env: { GH_REPO: "acme/app" } });
  await requestText("#12", { ...g.deps, exec: async (cmd) => (g.calls.push(cmd), { out: "本文\nx", code: 0 }) });
  expect(g.calls[0]!.slice(0, 4)).toEqual(["gh", "issue", "view", "12"]);
});

describe("closedRequests", () => {
  const P = "マージ規則の見直し: ";
  /** The app's reads: the stored records (a closed and an open request of the title, a closed PBI and another title), and the creates (a closed one of the title, an open one). */
  const appDeps = (opts: { list?: { out: string; code: number }; records?: FileDeps["records"] } = {}) => {
    const calls: string[][] = [];
    const deps: FileDeps = {
      env: { BACKLOG_URL: "http://127.0.0.1:1/api/backlog" },
      exec: async (cmd) => {
        calls.push(cmd);
        if (cmd.includes("view")) return { out: JSON.stringify({ issue: { state: cmd[4] === "op_a1" ? "CLOSED" : "OPEN", body: `本文 ${cmd[4]}` } }), code: 0 };
        if (cmd.includes("backlog")) return opts.list ?? { out: JSON.stringify({ creates: [{ localId: "op_a1", title: `${P}size を聞くへ` }, { localId: "op_b2", title: `${P}size を聞くへ` }] }), code: 0 };
        throw new Error(`unexpected ${cmd.join(" ")}`);
      },
      records: opts.records ?? (async () => ({
        issues: [
          { number: 2001, title: `${P}size を聞くへ`, state: "CLOSED", labels: ["type:request"], body: "B1" },
          { number: 2002, title: `${P}size を聞くへ`, state: "OPEN", labels: ["type:request"], body: "B2" },
          { number: 2003, title: `${P}rescue を聞くへ`, state: "CLOSED", labels: ["type:pbi"], body: "B3" },
          { number: 2004, title: "別の題", state: "CLOSED", labels: ["type:request"], body: "B4" },
        ],
      })),
    };
    return { deps, calls };
  };

  test("アプリの Task: the closed requests of the title, stored and created, whatever closed them; the open ones, other titles and PBIs are not", async () => {
    const a = appDeps();
    expect(await closedRequests(P, a.deps)).toEqual([
      { ref: "#2001", body: "B1" },
      { ref: "op_a1", body: "本文 op_a1" },
    ]);
    expect(a.calls.some((c) => c[0] === "gh")).toBe(false);
  });

  test("Task の外: GitHub's REST for the closed requests of the title; a null body reads as empty", async () => {
    const calls: string[][] = [];
    const deps: FileDeps = {
      env: {},
      repo: "acme/app",
      exec: async (cmd) => {
        calls.push(cmd);
        return { out: [JSON.stringify({ number: 2010, title: `${P}size を聞くへ`, body: "G" }), JSON.stringify({ number: 2011, title: "別の題", body: "x" }), JSON.stringify({ number: 2012, title: `${P}rescue を聞くへ`, body: null })].join("\n") + "\n", code: 0 };
      },
      records: async () => ({ issues: [] }),
    };
    expect(await closedRequests(P, deps)).toEqual([{ ref: "#2010", body: "G" }, { ref: "#2012", body: "" }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual(expect.arrayContaining(["gh", "api", "repos/acme/app/issues", "state=closed", "labels=type:request"]));
  });

  test("読めなければ投げる: the app's list, the records or a view unread, and GitHub's REST failing", async () => {
    await expect(closedRequests(P, appDeps({ list: { out: "", code: 2 } }).deps)).rejects.toThrow("アプリから開いている要望を読めなかった（ops-kit backlog list exit 2）");
    await expect(closedRequests(P, appDeps({ records: async () => { throw new Error("down"); } }).deps)).rejects.toThrow("判定できないので起票しない");
    const rest: FileDeps = { env: {}, repo: "acme/app", exec: async () => ({ out: "", code: 1 }), records: async () => ({ issues: [] }) };
    await expect(closedRequests(P, rest)).rejects.toThrow("閉じた要望を読めなかった（gh api exit 1）");
  });
});
