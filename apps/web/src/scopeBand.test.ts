import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Workspace } from "@switchboard/protocol";
import { ScopeBand, ScopeList, ScopeMore, chipsOverflow, scopeMoreShown, wheelScrollLeft } from "./components/ScopeBand.tsx";
import type { ScopeOption } from "./scope.ts";

const noop = () => undefined;
const ws = (id: string, over: Partial<Workspace> = {}): Workspace => ({ id, name: `name-${id}`, path: `/p/${id}`, kind: "repo", ...over }) as Workspace;
const six = ["a", "b", "c", "d", "e", "f"].map((id) => ws(id));
// the choices as scopeOptions builds them: all first (the whole 要対応), then each Workspace with its own count
const options = (over: Partial<Record<string, number>> = {}): ScopeOption[] => [
  { id: null, name: "すべて", count: over.all ?? 4 },
  ...six.map((w, i) => ({ id: w.id, name: w.name, count: over[w.id] ?? [2, 0, 1, 0, 0, 1][i]!, path: w.path })),
];

/** The chips' buttons, in order: the function's element tree is walked (the band has no state, so no renderer is needed). */
function buttons(el: unknown, className = "scope-chip"): Array<{ props: Record<string, unknown> }> {
  const found: Array<{ props: Record<string, unknown> }> = [];
  const walk = (n: unknown): void => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (!n || typeof n !== "object") return;
    const props = (n as { props?: Record<string, unknown> }).props ?? {};
    if ((n as { type?: unknown }).type === "button" && props.className === className) found.push({ props });
    walk(props.children);
  };
  walk(el);
  return found;
}

const band = (over: Record<string, unknown> = {}) => ({ options: options(), scope: null, onScope: noop, place: "top" as const, onOpenSettings: noop, ...over });
const html = (over: Record<string, unknown> = {}) => renderToStaticMarkup(createElement(ScopeBand as never, band(over) as never));

describe("the chip band", () => {
  test("all and each Workspace are one chip each, in the registration order; only the picked one is aria-pressed", () => {
    const out = html({ scope: "c" });
    expect(out.match(/class="scope-chip"/g)).toHaveLength(7);
    expect(out.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(out).toMatch(/data-scope="c"[^>]*aria-pressed="true"|aria-pressed="true"[^>]*data-scope="c"/);
    const at = ["", "a", "b", "c", "d", "e", "f"].map((id) => out.indexOf(`data-scope="${id}"`));
    expect(at.every((x) => x >= 0)).toBe(true);
    expect([...at].sort((x, y) => x - y)).toEqual(at);
  });

  test("a chip shows its name and its count of 要対応 only when there is one", () => {
    const out = html();
    expect(out).toMatch(/name-a<\/span><span class="scope-needs"[^>]*>2<\/span>/);
    expect(out).toMatch(/name-b<\/span><\/button>/);
    expect(out.match(/scope-needs/g)).toHaveLength(4); // all, a, c, f
  });

  test("with one Workspace picked, all still carries the whole count", () => {
    const out = html({ scope: "a" });
    expect(out).toMatch(/data-scope=""[^>]*>[^]*?すべて<\/span><span class="scope-needs"[^>]*>4<\/span>/);
  });

  test("pressing a chip gives its id to onScope; all gives null", () => {
    const calls: unknown[] = [];
    const el = ScopeBand(band({ onScope: (s: unknown) => calls.push(s) }) as never);
    const chips = buttons(el);
    expect(chips).toHaveLength(7);
    for (const c of chips) if (c.props["data-scope"] === "d") (c.props.onClick as () => void)();
    for (const c of chips) if (c.props["data-scope"] === "") (c.props.onClick as () => void)();
    expect(calls).toEqual(["d", null]);
  });

  test("the marks are on each chip's title (hover or long press), not on the chip; a Workspace off the development flow and Switchboard's own are marked", () => {
    const opts: ScopeOption[] = [
      { id: null, name: "すべて", count: 0 },
      { id: "z", name: "zenn", count: 0, path: "/z", devFlowOff: true },
      { id: "s", name: "self", count: 0, path: "/s", self: true },
    ];
    const out = html({ options: opts, live: new Map([["z", 3]]) });
    expect(out).toMatch(/title="[^"]*開発なし[^"]*"[^>]*data-scope="z"|data-scope="z"[^>]*title="[^"]*開発なし/);
    expect(out).toMatch(/title="[^"]*自分自身[^"]*"[^>]*data-scope="s"|data-scope="s"[^>]*title="[^"]*自分自身/);
    expect(out).toMatch(/data-scope="z"[^>]*title="[^"]*進行中の Task 3/);
    expect(out.replace(/title="[^"]*"/g, "")).not.toContain("開発なし");
  });

  test("the band has no pulldown and no 「ほかに N →」: the choices are chips only", () => {
    const out = html();
    expect(out).not.toContain("ほかに");
    expect(out).not.toContain("aria-expanded");
  });
});

describe("the band's place", () => {
  test("placed at the top with a Workspace picked, the band shows its path, ターミナル and 設定 beside the chips", () => {
    const out = html({ scope: "a", workspace: six[0], onOpenTerminal: noop });
    expect(out).toContain("ws-band-inline");
    for (const s of ["/p/a", "ターミナル", "設定"]) expect(out).toContain(s);
    expect(out).not.toContain('class="card ws-band"');
  });

  test("with all picked, the top band has no Workspace part", () => {
    const out = html({ scope: null, workspace: null });
    expect(out).not.toContain("ws-band-inline");
    expect(out).not.toContain("設定");
  });

  test("placed at the bottom the band never shows a Workspace part, even with one picked", () => {
    const out = html({ place: "bottom", scope: "a", workspace: six[0], onOpenTerminal: noop });
    expect(out).toContain('class="scope-band bottom"');
    expect(out).not.toContain("ws-band-inline");
    expect(out).not.toContain("ターミナル");
  });
});

describe("the chips' overflow and the wheel", () => {
  test("the chips overflow when their strip is narrower than them (a pixel of rounding does not count)", () => {
    expect(chipsOverflow({ scrollWidth: 400, clientWidth: 300 })).toBe(true);
    expect(chipsOverflow({ scrollWidth: 301, clientWidth: 300 })).toBe(false);
    expect(chipsOverflow({ scrollWidth: 300, clientWidth: 300 })).toBe(false);
  });

  test("a vertical turn over overflowing chips moves them along by its size", () => {
    const box = { scrollLeft: 0, scrollWidth: 500, clientWidth: 300 };
    expect(wheelScrollLeft(box, 0, 120)).toBe(120);
    expect(wheelScrollLeft({ ...box, scrollLeft: 120 }, 0, -40)).toBe(80);
  });

  test("the move is clamped to the strip: not below 0, not past scrollWidth - clientWidth", () => {
    expect(wheelScrollLeft({ scrollLeft: 10, scrollWidth: 500, clientWidth: 300 }, 0, -120)).toBe(0);
    expect(wheelScrollLeft({ scrollLeft: 190, scrollWidth: 500, clientWidth: 300 }, 0, 120)).toBe(200);
  });

  test("chips that fit, and a horizontal turn, leave the wheel to the page", () => {
    expect(wheelScrollLeft({ scrollLeft: 0, scrollWidth: 300, clientWidth: 300 }, 0, 120)).toBeNull();
    expect(wheelScrollLeft({ scrollLeft: 0, scrollWidth: 500, clientWidth: 300 }, 50, 30)).toBeNull();
    expect(wheelScrollLeft({ scrollLeft: 0, scrollWidth: 500, clientWidth: 300 }, 0, 0)).toBeNull();
  });
});

describe("the 「▾」 and its list", () => {
  test("the 「▾」 is drawn on the PC band only, and only while the chips overflow", () => {
    expect(scopeMoreShown("top", true)).toBe(true);
    expect(scopeMoreShown("top", false)).toBe(false);
    expect(scopeMoreShown("bottom", true)).toBe(false);
  });

  test("closed, the 「▾」 is a button with its title and aria-expanded=false, and no list", () => {
    const out = renderToStaticMarkup(createElement(ScopeMore, { options: options(), scope: null, onScope: noop }));
    expect(out).toMatch(/<button class="scope-more"[^>]*aria-expanded="false"[^>]*title="Workspace をすべて表示"[^>]*>▾<\/button>/);
    expect(out).not.toContain("scope-list");
  });

  test("the open list has every choice in order, the picked one aria-pressed, a count where something waits", () => {
    const out = renderToStaticMarkup(createElement(ScopeList, { options: options(), scope: "c", onPick: noop }));
    expect(out).toContain('class="scope-list" role="group"');
    expect(out.match(/class="scope-pick"/g)).toHaveLength(7);
    expect(out.match(/aria-pressed="true"/g)).toHaveLength(1);
    expect(out).toMatch(/data-scope="c" aria-pressed="true"|data-scope="c"[^>]*aria-pressed="true"/);
    expect(out).toMatch(/name-a<\/span><span class="scope-needs"[^>]*>2<\/span>/);
    expect(out).not.toContain("scope-chip");
  });

  test("pressing a row gives its id to onScope; all gives null", () => {
    const calls: unknown[] = [];
    const rows = buttons(ScopeList({ options: options(), scope: null, onPick: (s: unknown) => calls.push(s) } as never), "scope-pick");
    expect(rows).toHaveLength(7);
    for (const r of rows) if (r.props["data-scope"] === "e") (r.props.onClick as () => void)();
    for (const r of rows) if (r.props["data-scope"] === "") (r.props.onClick as () => void)();
    expect(calls).toEqual(["e", null]);
  });
});
