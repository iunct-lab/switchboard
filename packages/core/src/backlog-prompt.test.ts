// test-reads: packages/core/src/backlog-local.ts ops-kit/src/forge.ts ops-kit/processes/p0-pipeline.md ops-kit/processes/p1-direct.md ops-kit/processes/p2-baseline.md ops-kit/processes/p3-bundle.md
import { expect, test } from "bun:test";
import { BUNDLE_NO_TASK, LOCAL_ISSUE_RULES, buildBundlePrompt, buildDirectPrompt, buildStartPrompt, localChangeRules, otherRepoRules } from "./backlog-prompt.ts";
import { buildBaselinePrompt } from "./feedback.ts";
import { loadProcess } from "./process-defs.ts";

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

test("start: a planning stage names the open questions the app has on record and reads their recommendation as the decision; none without one", () => {
  const line = "#12 #13 の問い（アプリの記録にある問い）。この問いは推奨の案を決定として読み、計画を進めてください。";
  expect(buildStartPrompt({ number: 9, unconfirmedRecorded: [12, 13] }, "to-pbi", {})).toContain(line);
  expect(buildStartPrompt({ number: 9, unconfirmedRecorded: [12, 13] }, "to-tasks", {})).toContain(line);
  // a question the app has no record of does not get it, nor does an item with none
  expect(buildStartPrompt({ number: 9, unconfirmedRecorded: [] }, "to-pbi", {})).not.toContain("アプリの記録にある問い");
  expect(buildStartPrompt({ number: 9 }, "to-tasks", {})).not.toContain("アプリの記録にある問い");
  // the implementation stage does not get the planning line
  expect(buildStartPrompt({ number: 9, unconfirmedRecorded: [12] }, "complete", {})).not.toContain("アプリの記録にある問い");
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

test("the change rules do not read the entry's PR lines (the entry says the change steps itself); a recheck reads the change with --change", () => {
  const rules = localChangeRules("", { push: true });
  expect(rules).not.toContain("入口とスキルの文の PR の手順");
  expect(rules).not.toContain("開いている PR は開いている変更");
  expect(rules).toContain("`ops-kit backlog view <変更> --change`");
});

test("localForge: the entries of complete, direct, bundle and baseline say the change steps, and no PR step", () => {
  const wheres = [{}, { other }, { other, local: true }, { local: true }];
  const prompts: string[] = [];
  for (const w of wheres) {
    for (const push of [undefined, true]) {
      prompts.push(buildStartPrompt({ number: 1 }, "complete", { ...w, localForge: true, push }));
      prompts.push(buildStartPrompt({ number: 1 }, "complete", { ...w, localForge: true, push, runner: "codex", review: "same" }));
      prompts.push(buildDirectPrompt({ number: 1 }, { ...w, localForge: true, push }));
      prompts.push(buildBundlePrompt([1, 2], { ...w, localForge: true, push }));
    }
  }
  // the resume of a complete and a status check read the open changes, not the open PRs
  for (const w of wheres) {
    for (const p of [buildStartPrompt({ number: 1 }, "complete", { ...w, localForge: true, resume: true }), buildStartPrompt({ number: 1 }, "check", { ...w, localForge: true })]) {
      expect(p).not.toContain("gh pr list");
      expect(p).not.toContain("開いている PR");
    }
  }
  prompts.push(buildBaselinePrompt("旅行の予定を共有する", { other, local: false, localForge: true, push: true, review: "other" }, loadProcess("p2-baseline")));
  prompts.push(buildBaselinePrompt("旅行の予定を共有する", { other, local: true, localForge: true, review: "same", runner: "codex" }, loadProcess("p2-baseline")));
  // the graduation still points a repository without GitHub at its reading of the start conditions
  for (const p of prompts.slice(-2)) expect(p).toContain("GitHub を使わないリポジトリでは同じ節の読み替えの段落に従う");
  for (const p of prompts) {
    expect(p).toContain("--change");
    expect(p).not.toContain("merge-gate.ts <PR>");
    expect(p).not.toContain("stacked-pr-delivery");
    expect(p).not.toContain("PR のマージ、リリースタグ");
    expect(p).not.toContain("開いている PR");
    expect(p).not.toContain("merge-gate.ts <PR> --merge");
  }
  // the complete scope names the change merge and no release tag
  expect(buildStartPrompt({ number: 1 }, "complete", { localForge: true })).toContain("マージ判定（`scripts/merge-gate.ts --change`）が merge を返した変更のマージ（`scripts/local-merge.ts`）、PBI を閉じるところまで");
});

test("without localForge the entries keep the PR steps (the change steps are not in their prompts)", () => {
  expect(buildStartPrompt({ number: 1 }, "complete", { other })).toContain("リリースタグ");
  expect(buildDirectPrompt({ number: 1 }, { other })).toContain("bun scripts/merge-gate.ts <PR> --merge");
  expect(buildBundlePrompt([1, 2], { other })).toContain("stacked-pr-delivery");
  expect(buildBaselinePrompt("旅行の予定を共有する", { other, local: false, localForge: false, review: "other" }, loadProcess("p2-baseline"))).not.toContain("local-merge.ts <変更>");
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

test("start: the setting on in a GitHub workspace gets the change rules with push and not the rule that the Issue is in the app (local false, localForge and push from changesInApp)", async () => {
  const { changesInApp } = await import("./backlog-local.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "switchboard-test-prompt-changes-"));
  try {
    Bun.spawnSync(["git", "init", "-q", dir]);
    Bun.spawnSync(["git", "-C", dir, "remote", "add", "origin", "https://github.com/acme/app.git"]);
    const changes = changesInApp({ id: "ws_1", path: dir, localChanges: true, backlog: "github" });
    expect(changes).toEqual({ local: true, push: true });
    const p = buildStartPrompt({ number: 1 }, "complete", { other, local: false, localForge: changes.local, push: changes.push });
    expect(p).toContain(localChangeRules("/work/switchboard/", { push: true }));
    expect(p).not.toContain("GitHub には無い");
    expect(p).not.toContain(LOCAL_ISSUE_RULES);
    // the setting off: the same workspace keeps its PR rules, byte for byte as before
    const off = changesInApp({ id: "ws_1", path: dir, localChanges: false, backlog: "github" });
    expect(off).toEqual({ local: false, push: false });
    expect(buildStartPrompt({ number: 1 }, "complete", { other, local: false, localForge: off.local, push: off.push })).toBe(buildStartPrompt({ number: 1 }, "complete", { other, local: false, localForge: false }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("to-pbi on a request that already has PBIs says not to make them again; on a request without, it does not", () => {
  const line = "#7 には既に派生 PBI があります。PBI を作り直さず";
  expect(buildStartPrompt({ number: 7, stage: "derived" }, "to-pbi")).toContain(line);
  expect(buildStartPrompt({ number: 7, stage: "request" }, "to-pbi")).not.toContain(line);
});
