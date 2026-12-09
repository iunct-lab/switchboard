import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { WorkspaceTag, workspacePickProps } from "./components/ui.tsx";
import { PickScope } from "./scope.ts";
import { t } from "./i18n.ts";
import { app } from "./i18n/app.ts";

// A Workspace name in a row: when the scope is all it picks the Workspace and the row's own press does not run.

const alpha = { id: "a", name: "alpha" };
type Ev = { key?: string; stopPropagation(): void; preventDefault(): void };
const event = (key?: string) => {
  const e = { key, stopped: false, prevented: false, stopPropagation() { e.stopped = true; }, preventDefault() { e.prevented = true; } };
  return e as Ev & { stopped: boolean; prevented: boolean };
};
/** A row's press as the browser delivers it: the name's handler first, then the row's, unless the name stopped it. */
function pressRow(onName: (e: Ev) => void, e = event()) {
  let rowOpened = false;
  onName(e);
  if (!e.stopped) rowOpened = true;
  return rowOpened;
}

test("WorkspaceTag: picks as a button when the scope is all; a single scope shows the plain tag", () => {
  const picked: string[] = [];
  const pickable = renderToStaticMarkup(createElement(PickScope.Provider, { value: { ids: new Set(["a"]), pick: (id: string) => picked.push(id) } }, createElement(WorkspaceTag, { ws: alpha })));
  expect(pickable).toContain('role="button"');
  expect(pickable).toContain('tabindex="0"');
  expect(pickable).toContain('class="tag ws pick"');
  expect(pickable).toContain(t(app.scopePickTitle, { name: "alpha" }));
  const plain = renderToStaticMarkup(createElement(WorkspaceTag, { ws: alpha }));
  expect(plain).toContain('class="tag ws"');
  expect(plain).not.toContain("role=");
  expect(renderToStaticMarkup(createElement(WorkspaceTag, { ws: null }))).toBe("");
});

test("a press on the name picks its Workspace id and stops the press, so the row does not open", () => {
  const picked: string[] = [];
  const props = workspacePickProps(alpha, (id) => picked.push(id))!;
  const e = event();
  expect(pressRow(props.onClick, e)).toBe(false);
  expect(picked).toEqual(["a"]);
  expect(e.stopped).toBe(true);
  expect(e.prevented).toBe(true);
});

test("Enter and Space pick the same way; another key does nothing", () => {
  const picked: string[] = [];
  const props = workspacePickProps(alpha, (id) => picked.push(id))!;
  for (const key of ["Enter", " "]) {
    const e = event(key);
    props.onKeyDown(e);
    expect(e.stopped).toBe(true);
    expect(e.prevented).toBe(true);
  }
  const other = event("a");
  props.onKeyDown(other);
  expect(other.stopped).toBe(false);
  expect(picked).toEqual(["a", "a"]);
});

test("without a picker (a scope is picked) the name is a tag and the row keeps its press", () => {
  const props = workspacePickProps(alpha, null);
  expect(props).toEqual({ className: "tag ws", title: "alpha" });
  expect("onClick" in props).toBe(false);
});

test("a name whose Workspace the header does not list stays a plain tag, so its row still opens", () => {
  const value = { ids: new Set(["b"]), pick: () => undefined };
  const out = renderToStaticMarkup(createElement(PickScope.Provider, { value }, createElement(WorkspaceTag, { ws: alpha })));
  expect(out).toContain('class="tag ws"');
  expect(out).not.toContain("role=");
});

test("Backlog's row names keep their own class and take the press the same way", () => {
  const value = { ids: new Set(["a"]), pick: () => undefined };
  const out = renderToStaticMarkup(createElement(PickScope.Provider, { value }, createElement(WorkspaceTag, { ws: alpha, className: "m workspace" })));
  expect(out).toContain('class="m workspace pick"');
  expect(out).toContain('role="button"');
  expect(renderToStaticMarkup(createElement(WorkspaceTag, { ws: alpha, className: "m workspace" }))).toContain('class="m workspace"');
});
