import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Workspace } from "@switchboard/protocol";
import { Home } from "./components/Home.tsx";
import { WorkspaceBand } from "./components/WorkspaceBand.tsx";
import { ScopeBand } from "./components/ScopeBand.tsx";
import { WorkspaceDevFlow, WorkspaceDevFlowRow } from "./components/WorkspaceDevFlow.tsx";
import { scopeOptions } from "./scope.ts";

const noop = () => undefined;
const ws = { id: "ws_a", name: "alpha", path: "/srv/alpha", kind: "repo" } as Workspace;
function home(over: Record<string, unknown>): string {
  Object.assign(globalThis, { localStorage: { getItem: () => null, setItem: noop, removeItem: noop } });
  // the screen reads document.visibilityState as it draws; put back after, the other test files share this process
  const g = globalThis as { document?: unknown };
  const had = "document" in g;
  const before = g.document;
  g.document = { visibilityState: "visible" };
  try {
    return renderToStaticMarkup(createElement(Home as never, { health: null, workspaces: [], tasks: [], queue: [], ledger: null, runnerOk: new Set(), onCreate: async () => undefined, onOpenTask: noop, onOpenAsks: noop, onError: noop, approvals: [], onApprovalAnswered: noop, stopRev: 0, stopMarks: null, onOpenSettings: noop, screen: "Home", onSent: noop, onOpenWorkspaces: noop, onOpenReport: noop, onOpenArtifacts: noop, scopeWorkspace: null, onOpenWorkspaceSettings: noop, ...over } as never));
  } finally {
    if (had) g.document = before;
    else delete g.document;
  }
}

test("Home: one scope draws one band first with the name, path, ターミナル and 設定; all draws none", () => {
  const one = home({ scopeWorkspace: ws, onOpenTerminal: noop });
  expect(one.match(/class="card ws-band"/g)?.length).toBe(1);
  expect(one.indexOf("ws-band")).toBeLessThan(one.indexOf("<section", one.indexOf("ws-band") + 1));
  const band = one.slice(one.indexOf("ws-band"), one.indexOf("</section>", one.indexOf("ws-band")));
  for (const s of ["alpha", "/srv/alpha", "ターミナル", "設定"]) expect(band).toContain(s);
  expect(home({ scopeWorkspace: null })).not.toContain("ws-band");
});

test("the band has no ターミナル when the daemon cannot open a shell", () => {
  const band = renderToStaticMarkup(createElement(WorkspaceBand, { workspace: ws, onOpenSettings: noop }));
  expect(band).not.toContain("ターミナル");
  expect(band).toContain("設定");
});

test("the band's 設定 and ターミナル call back with the Workspace's id", () => {
  const calls: string[] = [];
  const el = WorkspaceBand({ workspace: ws, onOpenTerminal: (id) => calls.push(`t:${id}`), onOpenSettings: (id) => calls.push(`s:${id}`) }) as { props: { children: unknown[] } };
  const buttons = el.props.children.filter((c) => c && typeof c === "object") as Array<{ type: string; props: { onClick?: () => void; children?: unknown } }>;
  for (const b of buttons.flatMap((c) => (c.type === "button" ? [c] : (c.props.children as typeof buttons | undefined)?.filter?.((x) => x?.type === "button") ?? []))) b.props.onClick?.();
  expect(calls.sort()).toEqual(["s:ws_a", "t:ws_a"]);
});

test("the 開発なし mark is on the band and on the chip's title only for a Workspace that does not use the development flow", () => {
  const off = { ...ws, id: "ws_z", name: "zenn", devFlow: false } as Workspace;
  const on = { ...ws, devFlow: true } as Workspace;
  const bandOf = (w: Workspace) => renderToStaticMarkup(createElement(WorkspaceBand, { workspace: w, onOpenSettings: noop }));
  expect(bandOf(off)).toContain("開発なし");
  expect(bandOf(on)).not.toContain("開発なし");
  const list = scopeOptions([off, on], null, [], 0);
  const rows = renderToStaticMarkup(createElement(ScopeBand as never, { options: list, scope: null, onScope: noop, workspace: null, onOpenSettings: noop, place: "top" } as never));
  expect(rows.match(/開発なし/g)?.length).toBe(1);
  expect(rows.indexOf("zenn")).toBeLessThan(rows.indexOf("開発なし"));
  expect(rows.indexOf("開発なし")).toBeLessThan(rows.indexOf("alpha"));
});

test("WorkspaceDevFlow selects 使う by default and 使わない for devFlow false", () => {
  const sel = (w: Workspace) => renderToStaticMarkup(createElement(WorkspaceDevFlow, { workspace: w, onSet: noop }));
  expect(sel(ws)).toMatch(/<option value="on" selected="">使う<\/option>/);
  expect(sel({ ...ws, devFlow: false } as Workspace)).toMatch(/<option value="off" selected="">使わない<\/option>/);
});

test("a Workspace the Backlog's syncs leave out is still a row with its choice, so it can be switched back", () => {
  const row = renderToStaticMarkup(createElement(WorkspaceDevFlowRow, { workspace: { ...ws, devFlow: false } as Workspace, onSet: noop }));
  expect(row).toContain("alpha");
  expect(row).toMatch(/<option value="off" selected="">使わない<\/option>/);
});
