// test-reads: apps/web/public/sw.js
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { pathToWrite, viewFromPath, viewPath } from "./route.ts";
import type { View } from "./screen.ts";

const views: View[] = [
  { name: "home" },
  { name: "task", id: "task_abc123" },
  { name: "ledger" },
  { name: "evals" },
  { name: "schedules" },
  { name: "backlog" },
  { name: "resources" },
  { name: "approvals" },
  { name: "settings" },
  { name: "terminal", workspaceId: "ws_abc123" },
  { name: "issue", workspaceId: "ws_abc123", number: 7240 },
  { name: "change", workspaceId: "ws_abc123", number: 12 },
];

describe("screen URLs", () => {
  test("every screen has a path and comes back from it", () => {
    for (const v of views) expect(viewFromPath(viewPath(v))).toEqual(v);
    expect(viewPath({ name: "approvals" })).toBe("/approvals"); // the PWA's start_url stays
    expect(viewPath({ name: "evals" })).toBe("/insights"); // the tab's name, not the internal one
    expect(viewPath({ name: "home" })).toBe("/");
  });

  test("a Task id with Japanese and symbols survives the round trip", () => {
    for (const id of ["タスク 1", "a/b?c#d&e", "100%"]) {
      const path = viewPath({ name: "task", id });
      expect(path.slice("/task/".length)).not.toMatch(/[/?# ]/);
      expect(viewFromPath(path)).toEqual({ name: "task", id });
    }
  });

  test("an Issue's page keeps its workspace and number; the same number in another workspace is another path; only two segments and a whole number from 1 are a page", () => {
    for (const workspaceId of ["ws_1", "ワークスペース 1", "a/b?c#d", "100%"]) {
      const path = viewPath({ name: "issue", workspaceId, number: 12 });
      expect(path.slice("/backlog/".length).split("/")).toHaveLength(2);
      expect(viewFromPath(path)).toEqual({ name: "issue", workspaceId, number: 12 });
    }
    expect(viewPath({ name: "issue", workspaceId: "ws_1", number: 5 })).not.toBe(viewPath({ name: "issue", workspaceId: "ws_2", number: 5 }));
    for (const p of ["/backlog/a", "/backlog/a/b/1", "/backlog/a/0", "/backlog/a/1x", "/backlog/a/01", "/backlog/a/-1", "/backlog/a/1.5", "/backlog/%E0/1", "/backlog//1", "/backlog/a/"]) expect(viewFromPath(p)).toBeNull();
    expect(viewFromPath("/backlog")).toEqual({ name: "backlog" });
    expect(pathToWrite({ name: "issue", workspaceId: "ws_1", number: 5 }, "/backlog/ws_1/5")).toBeNull();
    expect(pathToWrite({ name: "issue", workspaceId: "ws_1", number: 5 }, "/backlog")).toBe("/backlog/ws_1/5");
  });

  test("a local change's page is /backlog/<workspace>/changes/<n>: it round-trips, a 0 / extra segment is no page, and the Issue path with the same number stays the Issue", () => {
    expect(viewPath({ name: "change", workspaceId: "ws_1", number: 12 })).toBe("/backlog/ws_1/changes/12");
    expect(viewFromPath("/backlog/ws_1/changes/12")).toEqual({ name: "change", workspaceId: "ws_1", number: 12 });
    for (const workspaceId of ["ワークスペース 1", "a/b?c#d"]) {
      const path = viewPath({ name: "change", workspaceId, number: 3 });
      expect(viewFromPath(path)).toEqual({ name: "change", workspaceId, number: 3 });
    }
    for (const p of ["/backlog/ws_1/changes/0", "/backlog/ws_1/changes/12/x", "/backlog/ws_1/changes", "/backlog/ws_1/changes/1x", "/backlog/ws_1/chg/12", "/backlog/ws_1/changes/-1"]) expect(viewFromPath(p)).toBeNull();
    expect(viewFromPath("/backlog/ws_1/12")).toEqual({ name: "issue", workspaceId: "ws_1", number: 12 });
    expect(pathToWrite({ name: "change", workspaceId: "ws_1", number: 12 }, "/backlog/ws_1/changes/12")).toBeNull();
  });

  test("what the URL does not carry is dropped: the artifact, Insights' report and artifacts", () => {
    expect(viewPath({ name: "task", id: "t1", artifact: "a.html" })).toBe("/task/t1");
    expect(viewPath({ name: "evals", report: "r1", artifacts: true })).toBe("/insights");
  });

  test("a trailing slash is fine; an unknown path, /task/ without an id and a malformed id are not screens", () => {
    expect(viewFromPath("/backlog/")).toEqual({ name: "backlog" });
    expect(viewFromPath("/task/t1/")).toEqual({ name: "task", id: "t1" });
    for (const p of ["/nope", "/knowledge", "/task/", "/task", "/task/a/b", "/task/%E0%A4%A", "/evals", "//backlog", ""]) expect(viewFromPath(p)).toBeNull();
  });

  test("a pinned report opened as a page has a path of its own; the same report round-trips; the list keeps /insights", () => {
    const page = { name: "evals", page: "art_1/x?y" } as const;
    expect(viewPath(page)).toBe("/insights/p/art_1%2Fx%3Fy");
    expect(viewFromPath(viewPath(page))).toEqual(page);
    expect(viewPath({ name: "evals", page: "art_1", artifacts: true })).toBe("/insights/p/art_1"); // the scope is not in the path
    expect(viewFromPath("/insights")).toEqual({ name: "evals" });
    for (const p of ["/insights/p", "/insights/p/", "/insights/p/a/b", "/insights/x"]) expect(viewFromPath(p)).toBeNull();
  });

  test("the daemon's own paths are never read as a screen (the service worker's LIVE set)", () => {
    const sw = readFileSync(new URL("../public/sw.js", import.meta.url), "utf8");
    const live = sw.match(/const LIVE = \/\^\\\/\(([^)]+)\)/)?.[1]?.split("|") ?? [];
    expect(live).toContain("api");
    for (const prefix of live) {
      expect(viewFromPath(`/${prefix}`)).toBeNull();
      expect(viewFromPath(`/${prefix}/`)).toBeNull();
      expect(viewFromPath(`/${prefix}/x`)).toBeNull();
    }
  });
});

describe("when the address bar is written", () => {
  test("a new screen writes its path; the screen already shown writes nothing", () => {
    expect(pathToWrite({ name: "task", id: "t1" }, "/")).toBe("/task/t1");
    expect(pathToWrite({ name: "backlog" }, "/task/t1")).toBe("/backlog");
    expect(pathToWrite({ name: "home" }, "/settings")).toBe("/");
    expect(pathToWrite({ name: "home" }, "/knowledge")).toBe("/"); // the removed tab's path opens Home and the bar is rewritten
    expect(pathToWrite({ name: "task", id: "t1" }, "/task/t1")).toBeNull(); // popstate brought it: no second entry
  });

  test("the same screen in another shape is not a new entry: an artifact of the open Task, a trailing slash, Insights' scope", () => {
    expect(pathToWrite({ name: "task", id: "t1", artifact: "a1" }, "/task/t1")).toBeNull(); // 全画面's own history entry stays the one on top
    expect(pathToWrite({ name: "backlog" }, "/backlog/")).toBeNull();
    expect(pathToWrite({ name: "evals", artifacts: true }, "/insights")).toBeNull();
  });

  test("a pinned report's page and the list are two screens: each writes its own path, the same one writes nothing", () => {
    expect(pathToWrite({ name: "evals", page: "a1" }, "/insights")).toBe("/insights/p/a1");
    expect(pathToWrite({ name: "evals" }, "/insights/p/a1")).toBe("/insights");
    expect(pathToWrite({ name: "evals", page: "a1" }, "/insights/p/a1")).toBeNull();
  });

  test("a path that is no screen is written over with Home", () => {
    expect(pathToWrite({ name: "home" }, "/nope")).toBe("/");
    expect(pathToWrite({ name: "home" }, "/task/")).toBe("/");
  });
});
