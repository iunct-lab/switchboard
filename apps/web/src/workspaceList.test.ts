import { describe, expect, test } from "bun:test";
import type { Workspace } from "@switchboard/protocol";
import { backlogTabShown, devFlowWorkspaces, saveIssueWorkspaces, shownWorkspaces } from "./workspaceList.ts";

const ws = (id: string, kind: Workspace["kind"]) => ({ id, kind, name: id, path: `/p/${id}` }) as Workspace;
const all = [ws("self", "meta"), ws("a", "repo"), ws("b", "repo")];

describe("shownWorkspaces", () => {
  test("release-only hides the meta row", () => {
    expect(shownWorkspaces(all, true).map((w) => w.id)).toEqual(["a", "b"]);
  });
  test("a clone keeps the meta row", () => {
    expect(shownWorkspaces(all, false).map((w) => w.id)).toEqual(["self", "a", "b"]);
  });
});

describe("devFlowWorkspaces", () => {
  const off = { ...ws("zenn", "repo"), devFlow: false } as Workspace;
  test("leaves out the ones that do not use the development flow; an unset value counts as used", () => {
    expect(devFlowWorkspaces([...all, off]).map((w) => w.id)).toEqual(["self", "a", "b"]);
  });
  test("the Backlog tab is hidden only while the scope is one such Workspace", () => {
    const list = [...all, off];
    expect(backlogTabShown("zenn", list)).toBe(false);
    expect(backlogTabShown("a", list)).toBe(true);
    expect(backlogTabShown(null, list)).toBe(true);
    expect(backlogTabShown("gone", list)).toBe(true);
  });
  test("「自分で書いて保存」 offers no destination while the chosen Workspace does not use the flow, and only the ones that do otherwise", () => {
    const list = [...all, off];
    expect(saveIssueWorkspaces(list, "zenn")).toEqual([]);
    expect(saveIssueWorkspaces(list, "a").map((w) => w.id)).toEqual(["self", "a", "b"]);
    expect(saveIssueWorkspaces(list, "").map((w) => w.id)).toEqual(["self", "a", "b"]);
  });
});
