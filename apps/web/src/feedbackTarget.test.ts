import { expect, test } from "bun:test";
import { Settings, type Workspace } from "@switchboard/protocol";
import { startTarget } from "./compose.ts";
import { feedbackModes, startWorkspace } from "./feedbackTarget.ts";

const ws = (id: string, kind: Workspace["kind"] = "repo") => ({ id, name: id, path: `/${id}`, kind }) as Workspace;

test("the form starts on the repository it was opened for, else on 自動", () => {
  const list = [ws("ws_lib"), ws("ws_meta", "meta")];
  expect(startWorkspace(list, ws("ws_lib"))).toEqual({ initial: "ws_lib", extra: null });
  expect(startWorkspace(list)).toEqual({ initial: "", extra: null });
  // the backlog read a workspace App's older list does not have yet: it is offered and chosen, so the select shows
  // what is sent (not the first option while the request goes elsewhere)
  const fresh = { id: "ws_new", name: "new" };
  expect(startWorkspace([ws("ws_meta", "meta")], fresh)).toEqual({ initial: "ws_new", extra: fresh });
  expect(startWorkspace([])).toEqual({ initial: "", extra: null });
});

test("the scope sets the start: one Workspace starts on it, all starts on 自動, and a scope the list lacks is offered so what shows is what is sent", () => {
  const list = [ws("ws_lib"), ws("ws_meta", "meta")];
  const scopeTarget = (scope: string | null) => (scope === null ? undefined : { id: scope, name: scope });
  expect(startWorkspace(list, scopeTarget("ws_lib")).initial).toBe("ws_lib");
  expect(startWorkspace(list, scopeTarget(null)).initial).toBe("");
  const gone = startWorkspace(list, scopeTarget("ws_gone"));
  expect(gone).toEqual({ initial: "ws_gone", extra: { id: "ws_gone", name: "ws_gone" } });
  expect(startTarget(list, gone.extra, gone.initial)).toEqual({ workspaceId: "ws_gone" });
});

test("feedbackModes: off offers fix for another workspace, not for Switchboard itself", () => {
  const list = [ws("ws_lib"), ws("ws_meta", "meta")];
  expect(feedbackModes(false, ws("ws_meta", "meta"), list)).toEqual({ fix: false, upstream: true, backlog: true });
  // a form left on 自動 files in the meta workspace
  expect(feedbackModes(false, undefined, list)).toEqual({ fix: false, upstream: true, backlog: true });
  // the user's own app still makes a Task, and can be fixed right away
  expect(feedbackModes(false, ws("ws_lib"), list)).toEqual({ fix: true, upstream: false, backlog: true });
});

test("feedbackModes: on keeps both as today", () => {
  const list = [ws("ws_lib"), ws("ws_meta", "meta")];
  expect(feedbackModes(true, ws("ws_meta", "meta"), list)).toEqual({ fix: true, upstream: false, backlog: true });
  expect(feedbackModes(true, ws("ws_lib"), list)).toEqual({ fix: true, upstream: false, backlog: true });
});

test("feedbackModes: Home is first drawn with the setting's default, so for an instance on the default the first draw is the answered form", () => {
  const list = [ws("ws_meta", "meta"), ws("ws_lib")];
  const unread = Settings.shape.developSelf.parse(undefined); // what the form holds until `api.settings()` answers
  expect(unread).toBe(true);
  for (const target of [ws("ws_meta", "meta"), ws("ws_lib"), undefined]) expect(feedbackModes(unread, target, list)).toEqual(feedbackModes(true, target, list));
  // an instance that turned it off (a new HOME) sees the explanation line change to the upstream wording and the fix go when the answer arrives: accepted
  expect(feedbackModes(unread, ws("ws_meta", "meta"), list)).not.toEqual(feedbackModes(false, ws("ws_meta", "meta"), list));
});

test("feedbackModes: a devFlow target offers neither the backlog nor the fix; 使う and 自動 are as before", () => {
  const off = { ...ws("ws_zenn"), devFlow: false } as Workspace;
  const on = { ...ws("ws_lib"), devFlow: true } as Workspace;
  const list = [on, off, ws("ws_meta", "meta")];
  expect(feedbackModes(true, off, list)).toEqual({ fix: false, upstream: false, backlog: false });
  expect(feedbackModes(false, off, list)).toEqual({ fix: false, upstream: false, backlog: false });
  expect(feedbackModes(true, on, list)).toEqual({ fix: true, upstream: false, backlog: true });
  expect(feedbackModes(true, undefined, list)).toEqual({ fix: true, upstream: false, backlog: true });
  // 自動 goes to the meta workspace: its 「使わない」 hides the same entries
  expect(feedbackModes(true, undefined, [on, { ...ws("ws_meta", "meta"), devFlow: false } as Workspace])).toEqual({ fix: false, upstream: false, backlog: false });
});
