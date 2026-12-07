import { expect, test } from "bun:test";
import type { Workspace } from "@switchboard/protocol";
import { backlogTargetName, composeHint, feedbackArgs, fileAttachmentIds, PROMPT_MAX, saveTarget, selectValue, startTarget } from "./compose.ts";

const ws = (id: string, kind: Workspace["kind"] = "repo") => ({ id, name: `name-${id}`, path: `/${id}`, kind }) as Workspace;
const base = { text: "直したい", attachmentIds: ["a1"], screen: "Home" };

test("request は workspaceId と source を付け、fix は workspaceId だけ付ける", () => {
  const source = { kind: "eval" as const, taskId: "task_1" };
  expect(feedbackArgs("request", { ...base, workspaceId: "ws_lib", source })).toEqual(["直したい", ["a1"], "Home", "request", "ws_lib", source]);
  expect(feedbackArgs("fix", { ...base, workspaceId: "ws_lib", source })).toEqual(["直したい", ["a1"], "Home", "fix", "ws_lib", undefined]);
  expect(feedbackArgs("fix", { ...base, workspaceId: null })[4]).toBeUndefined();
  // 自動 (null): nothing names the repository, so the daemon files it in Switchboard itself as before
  expect(feedbackArgs("request", { ...base, workspaceId: null })[4]).toBeUndefined();
});

test("自動のときの登録先は meta", () => {
  const list = [ws("ws_lib"), ws("ws_meta", "meta")];
  expect(backlogTargetName(list, "")).toBe("name-ws_meta");
  expect(backlogTargetName(list, "ws_lib")).toBe("name-ws_lib");
  expect(backlogTargetName([ws("ws_lib")], "")).toBe("");
});

test("selectValue: 触っていない select は initial の値、触ったら選んだ値のまま（空の選択も）", () => {
  expect(selectValue(false, "", "opus")).toBe("opus");
  expect(selectValue(false, "sonnet", "opus")).toBe("opus");
  expect(selectValue(true, "sonnet", "opus")).toBe("sonnet");
  expect(selectValue(true, "", "opus")).toBe("");
});

test("startTarget: 自動は何も送らず、一覧の中は id と path、一覧の外の extra は id だけ", () => {
  const list = [ws("ws_lib")];
  const extra = { id: "ws_new", name: "new" };
  expect(startTarget(list, extra, "")).toEqual({});
  expect(startTarget(list, extra, "ws_lib")).toEqual({ workspaceId: "ws_lib", cwd: "/ws_lib" });
  expect(startTarget(list, extra, "ws_new")).toEqual({ workspaceId: "ws_new" });
  // an id the select cannot be showing is not sent
  expect(startTarget(list, null, "ws_new")).toEqual({});
});

test("fileAttachmentIds: cloud は添付を送らず、local は付けた id を送る", () => {
  expect(fileAttachmentIds(true, ["a1", "a2"])).toEqual([]);
  expect(fileAttachmentIds(false, ["a1", "a2"])).toEqual(["a1", "a2"]);
});

test("PROMPT_MAX は API の上限（FeedbackInput の text）", () => {
  expect(PROMPT_MAX).toBe(20000);
});

test("saveTarget: 自動は一覧の先頭、選んだらそれ、一覧が空なら空", () => {
  const list = [ws("ws_lib"), ws("ws_meta", "meta")];
  expect(saveTarget(list, "")).toBe("ws_lib");
  expect(saveTarget(list, "ws_meta")).toBe("ws_meta");
  expect(saveTarget([], "")).toBe("");
});

test("composeHint: one line, the upstream one only while a request for Switchboard goes upstream", () => {
  expect(composeHint(false, "acme/app")).toEqual({ kind: "local", target: "acme/app" });
  expect(composeHint(true, "acme/app")).toEqual({ kind: "upstream" });
  expect(composeHint(false, "acme/app", false)).toEqual({ kind: "noDevFlow" });
});
