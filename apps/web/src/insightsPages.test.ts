import { afterEach, describe, expect, test } from "bun:test";
import type { ReportRow } from "@switchboard/protocol";
import { bandOf, insightsOpen, LAST_PAGE_KEY, readLastPage, writeLastPage } from "./insightsPages.ts";

const row = (id: string, title = `題 ${id}`) => ({ id, title }) as ReportRow;

describe("which page Insights opens from the header", () => {
  test("the first time it is the list; after a page is looked at it is that page; once the page is unpinned it is the list; back on the list it stays the list", () => {
    expect(insightsOpen(null, [])).toBeNull(); // first time
    expect(insightsOpen(null, ["a"])).toBeNull();
    expect(insightsOpen("a", ["a", "b"])).toBe("a"); // page A was looked at
    expect(insightsOpen("a", ["b"])).toBeNull(); // A was unpinned
    expect(insightsOpen("a", [])).toBeNull(); // every pin was unpinned
    expect(insightsOpen(null, ["a", "b"])).toBeNull(); // the list was the last screen
  });

  test("a page pinned under another workspace (outside the header's scope) is still the page the header opens", () => {
    // the band reads every pin, not the header's workspace, so the pinned ids include the other workspace's report
    expect(insightsOpen("w2", ["w1", "w2"])).toBe("w2");
  });
});

describe("the band above Insights", () => {
  test("no pinned report, no band; else the list comes first, then the pins in their order, and the page shown is marked", () => {
    expect(bandOf([], null, "一覧")).toEqual([]);
    expect(bandOf([row("b"), row("a")], null, "一覧")).toEqual([
      { id: null, title: "一覧", current: true },
      { id: "b", title: "題 b", current: false },
      { id: "a", title: "題 a", current: false },
    ]);
    expect(bandOf([row("b"), row("a")], "a", "一覧").map((b) => b.current)).toEqual([false, false, true]);
  });
});

describe("the stored last page", () => {
  const saved = globalThis.localStorage;
  afterEach(() => {
    if (saved === undefined) delete (globalThis as { localStorage?: unknown }).localStorage;
    else (globalThis as { localStorage?: unknown }).localStorage = saved;
  });

  test("an unset, empty or unreadable value is the list; a storage that refuses to read is no error", () => {
    expect(readLastPage(() => null)).toBeNull();
    expect(readLastPage(() => "")).toBeNull();
    expect(readLastPage(() => "a")).toBe("a");
    expect(
      readLastPage(() => {
        throw new Error("blocked");
      }),
    ).toBeNull();
  });

  test("a page is kept under its own key and forgotten with null; a storage that refuses is no error", () => {
    const store = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    };
    writeLastPage("a");
    expect(store.get(LAST_PAGE_KEY)).toBe("a");
    expect(readLastPage((k) => store.get(k) ?? null)).toBe("a");
    writeLastPage(null);
    expect(store.has(LAST_PAGE_KEY)).toBe(false);
    (globalThis as { localStorage?: unknown }).localStorage = {
      setItem: () => {
        throw new Error("full");
      },
      removeItem: () => {
        throw new Error("blocked");
      },
    };
    expect(() => writeLastPage("a")).not.toThrow();
    expect(() => writeLastPage(null)).not.toThrow();
  });
});
