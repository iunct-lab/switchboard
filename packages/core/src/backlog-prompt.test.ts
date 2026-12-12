import { expect, test } from "bun:test";
import { BUNDLE_NO_TASK, buildBundlePrompt, buildDirectPrompt, buildStartPrompt, localChangeRules, otherRepoRules } from "./backlog-prompt.ts";

const other = { meta: "/work/switchboard", setup: { config: false, kit: [], copies: [] } };

test("localChangeRules: without push the change stays in the app and the remote is not used", () => {
  const plain = localChangeRules("/work/switchboard/");
  expect(plain).toContain("リモートは使わない");
  expect(plain).toContain("`git push` / `git fetch`");
  expect(plain).not.toContain("--push");
  expect(localChangeRules("/work/switchboard/", { push: false })).toBe(plain);
});

test("localChangeRules with push: the branch may be backed up to origin, main is sent by local-merge.ts, and the rules stop for the decision", () => {
  const pushed = localChangeRules("/work/switchboard/", { push: true });
  expect(pushed).toContain("`git push origin <枝>`");
  expect(pushed).toContain("PR は作らない");
  expect(pushed).toContain("`bun /work/switchboard/scripts/local-merge.ts --push`");
  expect(pushed).toContain("未送信");
  expect(pushed).toContain("外で進んだ");
  expect(pushed).toContain("`decision`");
  expect(pushed).not.toContain("リモートは使わない");
  expect(pushed).not.toContain("`gh pr` / `gh stack` / `git push` / `git fetch`");
  expect(pushed).toContain("`gh pr` / `gh stack`");
  expect(pushed).toContain("--change <変更>");
});

test("start: a GitHub workspace with local changes and push gets the change rules, not the PR rules", () => {
  const p = buildStartPrompt({ number: 1 }, "complete", { other, localForge: true, push: true });
  for (const s of ["--change", "local-merge.ts", "--push"]) expect(p).toContain(s);
  // the change rules forbid gh pr / gh stack in their own sentence; no PR flow is given
  expect(p).toContain("`gh pr` / `gh stack`・リリースタグ・`ops-kit pull-main`・`git fetch` は使わない");
  for (const s of ["gh stack submit", "merge-gate.ts <PR>", "merge-gate.ts --repo", "local-ci.ts <PR>", "release-tag.ts --pr"]) expect(p).not.toContain(s);
});

test("otherRepoRules: a GitHub workspace with local changes keeps the PR rules unless localForge is set; the change rules need merges", () => {
  const prRules = otherRepoRules(other, { merges: true });
  expect(prRules).toContain("merge-gate.ts");
  expect(prRules).not.toContain("--change");
  expect(otherRepoRules(other, { localForge: true, merges: true })).toBe(otherRepoRules(other, { localForge: true, push: false, merges: true }));
  expect(otherRepoRules(other, { localForge: true, merges: true })).toContain(localChangeRules("/work/switchboard/"));
  expect(otherRepoRules(other, { localForge: true, push: true, merges: true })).toContain(localChangeRules("/work/switchboard/", { push: true }));
  expect(otherRepoRules(other, { localForge: true, push: true, merges: false })).not.toContain("--change");
});

test("start: a to-pbi of a GitHub workspace with local changes gets no change rules (it merges nothing)", () => {
  expect(buildStartPrompt({ number: 1 }, "to-pbi", { other, localForge: true, push: true })).not.toContain("--change");
});

test("start: Switchboard's own GitHub workspace with local changes and push gets the change rules too", () => {
  const p = buildStartPrompt({ number: 1 }, "complete", { localForge: true, push: true });
  expect(p).toContain(localChangeRules("", { push: true }));
  expect(buildStartPrompt({ number: 1 }, "complete", {})).not.toContain("--change");
  expect(buildStartPrompt({ number: 1 }, "to-pbi", { localForge: true, push: true })).not.toContain("--change");
});

test("the change rules read the entry's PR lines as a change, and a recheck reads the change with --change", () => {
  const rules = localChangeRules("", { push: true });
  expect(rules).toContain("入口とスキルの文の PR の手順");
  expect(rules).toContain("開いている PR は開いている変更");
  expect(rules).toContain("`ops-kit backlog view <変更> --change`");
});

test("direct and bundle: a GitHub workspace with local changes and push get the change rules; a bundle reads Backlog-Task as absent", () => {
  for (const o of [{ other }, {}]) {
    expect(buildDirectPrompt({ number: 1 }, { ...o, localForge: true, push: true })).toContain("local-merge.ts --push");
    const b = buildBundlePrompt([1, 2], { ...o, localForge: true, push: true });
    expect(b).toContain("local-merge.ts --push");
    expect(b).toContain(BUNDLE_NO_TASK);
  }
  expect(buildBundlePrompt([1, 2], { other })).not.toContain(BUNDLE_NO_TASK);
});
