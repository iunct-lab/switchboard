import { describe, expect, test } from "bun:test";
import type { Ask, PendingApproval, Workspace } from "@switchboard/protocol";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { workspaceChips } from "./asks.ts";
import { ScopeList, ScopePicker } from "./components/ScopePicker.tsx";
import { approvalsInScope, asksInScope, loadScope, othersNeeds, pathKeepingScope, resolveScope, SCOPE_KEY, saveScope, scopeFromSearch, scopeOptions, searchWithScope, tasksInScope } from "./scope.ts";

const ws = (id: string, name = id): Workspace => ({ id, name, kind: "repo" }) as Workspace;
const ask = (id: string, workspace: string | null): Ask =>
  ({
    id, kind: "decision", needs: "person", state: "open", at: 1, changedAt: 1, workspace: workspace ? { id: workspace, name: workspace } : null, pbi: null, issue: null, task: null, reason: null, question: null, choices: [], questions: [], grants: [], grant: null, recommendation: null, next: null,
    source: { label: "記録", url: null, taskId: null }, route: "none", conditions: [], answers: [], place: null, blockers: [], resume: null, subject: null, policy: { scopes: [], note: null, defaults: null, applied: null, previous: null }, unblocks: [], waiting: [], priority: null,
  }) as Ask;
const approval = (taskId: string): PendingApproval => ({ taskId, taskTitle: "t", workspace: null, id: "p", kind: "tool", tool: "Bash", detail: "", askedAt: 1 }) as PendingApproval;

const memory = (seed: Record<string, string> = {}) => {
  const m = new Map(Object.entries(seed));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k), m };
};

describe("the scope in the URL and the browser", () => {
  test("searchWithScope then scopeFromSearch gives the scope back, and the other parameters stay", () => {
    for (const scope of ["ws_1", null, "a b&c"]) {
      const search = searchWithScope("?x=1&ws=old", scope);
      expect(scopeFromSearch(search)).toBe(scope);
      expect(new URLSearchParams(search).get("x")).toBe("1");
    }
    expect(searchWithScope("", null)).toBe("?ws=all");
    expect(scopeFromSearch("?x=1")).toBeUndefined();
    expect(scopeFromSearch("?ws=")).toBeUndefined();
  });
  test("saveScope writes the id and removes the key for all; loadScope reads it, and an unreadable store is all", () => {
    const s = memory();
    saveScope(s, "ws_1");
    expect(s.m.get(SCOPE_KEY)).toBe("ws_1");
    expect(loadScope(s)).toBe("ws_1");
    saveScope(s, null);
    expect(s.m.has(SCOPE_KEY)).toBe(false);
    expect(loadScope(s)).toBeNull();
    const broken = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } };
    expect(loadScope(broken)).toBeNull();
    expect(() => saveScope(broken, "ws_1")).not.toThrow();
  });
  test("pathKeepingScope carries only the URL's ws to another screen's path", () => {
    expect(scopeFromSearch(new URL(pathKeepingScope("/task/t1", "?x=1&ws=ws_1"), "http://h").search)).toBe("ws_1");
    expect(pathKeepingScope("/task/t1", "?x=1&ws=ws_1")).not.toContain("x=1");
    expect(pathKeepingScope("/task/t1", "?ws=all")).toBe("/task/t1?ws=all");
    expect(pathKeepingScope("/task/t1", "?x=1")).toBe("/task/t1");
  });
});

describe("resolveScope", () => {
  const list = [ws("a"), ws("b")];
  test("an id that is not registered is all; a registered one and all stay", () => {
    expect(resolveScope("gone", list, true)).toBeNull();
    expect(resolveScope("a", list, true)).toBe("a");
    expect(resolveScope(null, list, true)).toBeNull();
    // the last Workspace removed: the list was read and is empty
    expect(resolveScope("a", [], true)).toBeNull();
  });
  test("before the Workspaces are read the scope is kept, whatever the (empty) list says", () => {
    expect(resolveScope("a", [], false)).toBe("a");
    expect(resolveScope("gone", list, false)).toBe("gone");
  });
});

describe("the options and 「ほかに N →」", () => {
  const six = ["a", "b", "c", "d", "e", "f"].map((id) => ws(id, `name-${id}`));
  const asks = [ask("1", "a"), ask("2", "a"), ask("3", "c"), ask("4", "f")];
  test("six Workspaces make seven rows: all with the whole count, then each Workspace with workspaceChips' count (0 when none)", () => {
    const options = scopeOptions(six, asks, [], 0);
    expect(options).toHaveLength(7);
    expect(options[0]).toMatchObject({ id: null, count: 4 });
    const chips = new Map(workspaceChips(asks).map((c) => [c.key, c.count]));
    expect(options.slice(1).map((o) => [o.id, o.count])).toEqual(six.map((w) => [w.id, chips.get(w.id) ?? 0]));
    expect(options.find((o) => o.id === "b")?.count).toBe(0);
  });
  test("with one Workspace picked, N is all minus its own; with all, or when nothing is outside, it is 0 and the button is not drawn", () => {
    const options = scopeOptions(six, asks, [], 0);
    expect(othersNeeds(options, "a")).toBe(2);
    expect(othersNeeds(options, null)).toBe(0);
    const render = (scope: string | null, o = options) => renderToStaticMarkup(createElement(ScopePicker, { options: o, scope, onScope: () => undefined, onOthers: () => undefined }));
    expect(render("a")).toContain("ほかに 2 →");
    expect(render(null)).not.toContain("scope-others");
    const only = scopeOptions(six, [ask("1", "a")], [], 0);
    expect(othersNeeds(only, "a")).toBe(0);
    expect(render("a", only)).not.toContain("scope-others");
  });
  test("the closed picker shows the picked name with its count (only the name at 0)", () => {
    const render = (scope: string | null) => renderToStaticMarkup(createElement(ScopePicker, { options: scopeOptions(six, asks, [], 0), scope, onScope: () => undefined, onOthers: () => undefined }));
    expect(render("a")).toContain("name-a 2");
    expect(render("b")).toMatch(/>name-b</);
    expect(render("b")).not.toContain("scope-list");
  });
  const paths = six.map((w) => ({ ...w, path: `/p/${w.id}` }));
  const press = (el: unknown, pick: (props: Record<string, unknown>) => boolean): void => {
    // the list is a function component without hooks: call it and walk the element tree it returns
    const walk = (n: unknown): boolean => {
      if (Array.isArray(n)) return n.some(walk);
      if (!n || typeof n !== "object") return false;
      const props = (n as { props?: Record<string, unknown> }).props ?? {};
      if (typeof props.onClick === "function" && pick(props)) { (props.onClick as () => void)(); return true; }
      return walk(props.children);
    };
    expect(walk(el)).toBe(true);
  };
  test("each Workspace row has its needs count, its live Task count and 「ターミナル」; all has no terminal and no live count", () => {
    const html = renderToStaticMarkup(createElement(ScopeList, { options: scopeOptions(paths, asks, [], 0), scope: "a", live: new Map([["a", 7], ["b", 3]]), onPick: () => undefined, onTerminal: () => undefined }));
    expect(html.match(/scope-term/g)).toHaveLength(6);
    expect(html).toMatch(/name-a<\/span><span class="scope-needs"[^>]*>2<\/span><span class="m"[^>]*>7<\/span>/);
    expect(html).toMatch(/name-b<\/span><span class="m"[^>]*>3<\/span>/);
    expect(html).toMatch(/name-c<\/span><span class="scope-needs"[^>]*>1<\/span><span class="m"[^>]*>0<\/span>/);
    expect(html).toContain('title="/p/a でシェルを開く');
    expect(html.slice(0, html.indexOf("name-a"))).not.toContain("scope-term");
  });
  test("pressing a row's 「ターミナル」 calls onOpenTerminal with its id and never changes the scope; pressing the row picks it", () => {
    const calls: string[] = [];
    const el = ScopeList({ options: scopeOptions(paths, asks, [], 0), scope: null, onPick: (id) => calls.push(`pick:${id}`), onTerminal: (id) => calls.push(`term:${id}`) });
    press(el, (p) => p.title === "/p/c でシェルを開く（Task は作りません）");
    expect(calls).toEqual(["term:c"]);
    press(el, (p) => p["aria-pressed"] === false && (p.children as unknown[]).some((c) => JSON.stringify(c).includes("name-d")));
    expect(calls).toEqual(["term:c", "pick:d"]);
  });
  test("without onOpenTerminal (the daemon cannot open a shell) no row has 「ターミナル」", () => {
    const html = renderToStaticMarkup(createElement(ScopeList, { options: scopeOptions(paths, asks, [], 0), scope: null, onPick: () => undefined }));
    expect(html).not.toContain("scope-term");
    expect(html).toContain("name-a");
  });
});

describe("what is in the scope", () => {
  test("tasks, asks and approvals are cut to the Workspace; all keeps everything; an approval of an unlisted Task is left out of one Workspace", () => {
    const tasks = [{ id: "t1", workspaceId: "a" }, { id: "t2", workspaceId: "b" }];
    expect(tasksInScope(tasks, "a").map((x) => x.id)).toEqual(["t1"]);
    expect(tasksInScope(tasks, null)).toHaveLength(2);
    const asks = [ask("1", "a"), ask("2", "b"), ask("3", null)];
    expect(asksInScope(asks, "b").map((a) => a.id)).toEqual(["2"]);
    expect(asksInScope(asks, null)).toHaveLength(3);
    const approvals = [approval("t1"), approval("t2"), approval("t9")];
    expect(approvalsInScope(approvals, tasks, "a").map((a) => a.taskId)).toEqual(["t1"]);
    expect(approvalsInScope(approvals, tasks, null)).toHaveLength(3);
  });
});

test("a list of 4,000 Tasks over 6 Workspaces: what is left of one scope is all of that Workspace's and none of the others'", () => {
  const ids = ["w0", "w1", "w2", "w3", "w4", "w5"];
  const tasks = Array.from({ length: 4400 }, (_, i) => ({ id: `t${i}`, workspaceId: i % 11 === 0 ? null : ids[i % 6]! }));
  const out = tasksInScope(tasks, "w2");
  expect(out.length).toBe(tasks.filter((x) => x.workspaceId === "w2").length);
  expect(out.length).toBeGreaterThan(500);
  expect(out.every((x) => x.workspaceId === "w2")).toBe(true);
  expect(tasksInScope(tasks, null)).toBe(tasks);
});
