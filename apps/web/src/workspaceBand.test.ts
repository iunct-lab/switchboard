import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Workspace } from "@switchboard/protocol";
import { Home } from "./components/Home.tsx";
import { WorkspaceBand } from "./components/WorkspaceBand.tsx";

const noop = () => undefined;
const ws = { id: "ws_a", name: "alpha", path: "/srv/alpha", kind: "repo" } as Workspace;
function home(over: Record<string, unknown>): string {
  Object.assign(globalThis, { localStorage: { getItem: () => null, setItem: noop, removeItem: noop } });
  return renderToStaticMarkup(createElement(Home as never, { health: null, workspaces: [], tasks: [], queue: [], ledger: null, runnerOk: new Set(), onCreate: async () => undefined, onOpenTask: noop, onOpenAsks: noop, onError: noop, approvals: [], onApprovalAnswered: noop, stopRev: 0, stopMarks: null, onOpenSettings: noop, screen: "Home", onSent: noop, onOpenWorkspaces: noop, onOpenReport: noop, onOpenArtifacts: noop, scopeWorkspace: null, onOpenWorkspaceSettings: noop, ...over } as never));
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
