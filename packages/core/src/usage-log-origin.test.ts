// The origin of a booked response: the folder's shape and the key. The filing is tested with the scan (server/usage-log.test.ts).
import { expect, test } from "bun:test";
import { cwdShape, originKey } from "./usage-log-origin.ts";

test("a folder's random and numbered parts are folded", () => {
  expect(cwdShape("/tmp/switchboard.release-smoke.Ae96sx/home/suggest", "/home/u")).toBe("/tmp/switchboard.release-smoke.*/home/suggest");
  expect(cwdShape("/tmp/switchboard.release-smoke.Qz07Lm/home/suggest", "/home/u")).toBe("/tmp/switchboard.release-smoke.*/home/suggest");
  expect(cwdShape("/tmp/sb-tool-a8Xk2Q/work", "/home/u")).toBe("/tmp/sb-tool-*/work");
  expect(cwdShape("/tmp/sb-tool-Zp3mWq/work", "/home/u")).toBe("/tmp/sb-tool-*/work");
  expect(cwdShape("/tmp/sb-rescue/work", "/home/u")).toBe("/tmp/sb-rescue/work"); // a word, not a suffix
  expect(cwdShape("/home/u/repos/app-pbi8348", "/home/u")).toBe("~/repos/app-pbi#");
  expect(cwdShape("/home/u/.app/jobs/12/checkout/deep", "/home/u")).toBe("~/.app/jobs/#");
  expect(cwdShape("/home/u/.app/tmp/task_f02bba787fe3/any.name", "/home/u")).toBe("~/.app/tmp/task_*");
  expect(cwdShape("/work/0f10a55b-9149-4285-a191-6f95572f93b6", "/home/u")).toBe("/work/*");
});

test("no user name is left in a folder's shape", () => {
  expect(cwdShape("/home/someone/repo", "/home/u")).toBe("/home/*/repo");
  expect(cwdShape("/tmp/scratch/-home-u-repos-app", "/home/u")).toBe("/tmp/scratch/-~-repos-app");
  expect(cwdShape("/tmp/scratch/-home-john-doe-repos-app", "/home/john_doe")).toBe("/tmp/scratch/-~-repos-app");
  expect(cwdShape("/tmp/scratch/-home-someone-repo", "/home/u")).toBe("/tmp/scratch/-home-*-repo");
});

test("the runner, the entry point and the naming tell origins apart", () => {
  const r = { runner: "claude", entrypoint: "sdk-cli", named: false, cwd: "/tmp/run.Ab12Cd34" };
  const keys = [r, { ...r, runner: "codex" }, { ...r, entrypoint: "sdk-ts" }, { ...r, named: true }].map((x) => originKey(x, "/home/u"));
  expect(new Set(keys).size).toBe(4);
  expect(keys[0]).toBe("claude|sdk-cli|名指せない|/tmp/run.*");
});
