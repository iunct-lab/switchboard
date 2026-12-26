// test-reads: ops-kit/skills/cross-runner-review/SKILL.md ops-kit/src/cli.ts
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderConditions } from "./conditions.ts";
import { main } from "./cli.ts";
import { designRulesOf, parentOf, prepareReview, requestOf, reviewPrompt, taskOf, type PrepIo } from "./review-prep.ts";

const SKILL = readFileSync(join(import.meta.dir, "../skills/cross-runner-review/SKILL.md"), "utf8");

const PR_BODY = "Closes #50。\n\n## 古い前提を持つ既存の箇所\nなし（新しいコマンド）\n";
const TASK_MD = "#50 Task\nlabels: type:task  milestone: -  parent: #40\n\n## 親 PBI\n\n#40\n\n## やること\nx #99\n";
const PBI_MD = "#40 PBI\n\n## 元要望\n\n#30（本文）\n\n## スコープ外\nなし\n";

function setup(opts: { install?: string | null; gate?: boolean; viewpoints?: string; comments?: unknown[]; body?: string; head?: string; view?: (n: number) => string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ops-kit.review-prep."));
  const out = join(root, "repo.review7");
  const calls: string[] = [];
  const io: PrepIo = {
    async gh(a) {
      calls.push(`gh ${a.join(" ")}`);
      if (a[0] === "repo") {
        mkdirSync(join(out, "docs/design"), { recursive: true });
        writeFileSync(join(out, "README.md"), "# R\n## Design rules\n- one\n## License\nApache\n");
        writeFileSync(join(out, "docs/design/b.md"), "");
        writeFileSync(join(out, "docs/design/a.md"), "");
        return "";
      }
      if (a[0] === "pr" && a[1] === "diff") return "diff --git a/x b/x\n";
      if (a[0] === "pr" && a.includes("comments")) return JSON.stringify({ comments: opts.comments ?? [] });
      if (a[0] === "pr") return JSON.stringify({ headRefName: opts.head ?? "sb/50-x", baseRefName: "main", number: 7, title: "feat: x", body: opts.body ?? PR_BODY, url: "https://example.test/pr/7" });
      if (a[0] === "api") return JSON.stringify([[]]);
      throw new Error(`unexpected gh ${a}`);
    },
    git(_cwd, a) {
      calls.push(`git ${a.join(" ")}`);
      return "";
    },
    async run(cwd, cmd) {
      calls.push(`run ${cmd.join(" ")}`);
      if (cmd[0] === "bun") return { code: 0, out: cmd[2] === "--scope" ? "packages/a.ts\n" : (opts.viewpoints ?? ""), err: "" };
      return { code: opts.install === "fail" ? 1 : 0, out: "", err: "boom" };
    },
    async view(n) {
      calls.push(`view ${n}`);
      if (opts.view) return opts.view(n);
      return n === 50 ? TASK_MD : n === 40 ? PBI_MD : `#${n} request`;
    },
  };
  const gate = opts.gate ? { dir: root, script: "scripts/merge-gate.ts" } : null;
  const run = () => prepareReview(io, { pr: 7, out, repo: "o/n", skillText: SKILL, gate, install: opts.install === undefined ? "bun install --frozen-lockfile --ignore-scripts" : opts.install === "fail" ? "false" : opts.install, cwd: root });
  return { root, out, calls, run, m: join(out, "_review") };
}

describe("reviewPrompt", () => {
  test("the skill's heredoc, rendered for mergeGate on and off", () => {
    const on = reviewPrompt(SKILL, { mergeGate: "on" });
    const off = reviewPrompt(SKILL, { mergeGate: "off" });
    expect(on).toContain("You are reviewing a pull request");
    expect(on).toContain("### Viewpoints covered");
    expect(off).not.toContain("### Viewpoints covered");
    expect(on.trimEnd().endsWith("(one line: mergeable as is / mergeable after the should-fix items / not mergeable — and why)")).toBe(true);
    // the same text the skill's own renderer gives for the block, so editing the skill changes the prompt
    const lines = SKILL.split("\n");
    const open = lines.findIndex((l) => l.startsWith("cat > \"$M/prompt.md\""));
    const close = lines.findIndex((l, i) => i > open && l === "PROMPT");
    expect(on).toBe(renderConditions(lines.slice(open + 1, close).join("\n"), { mergeGate: "on" }, "x").replace(/\n*$/, "\n"));
  });

  test("a skill without the heredoc, or with one that never ends, is refused", () => {
    expect(() => reviewPrompt("## 1\nno prompt here\n", { mergeGate: "on" })).toThrow("heredoc");
    expect(() => reviewPrompt("cat > \"$M/prompt.md\" <<'PROMPT'\ntext\n", { mergeGate: "on" })).toThrow("PROMPT");
  });
});

describe("readers of the material", () => {
  test("Task: Closes, then Refs, then a Backlog-Task line", () => {
    expect(taskOf("a Refs #3\nCloses #5。")).toBe(5);
    expect(taskOf("Refs #3")).toBe(3);
    expect(taskOf("x\nBacklog-Task: 12\n")).toBe(12);
    expect(taskOf("no mark")).toBeNull();
  });
  test("PBI, request, design rules", () => {
    expect(parentOf(TASK_MD)).toBe(40);
    expect(requestOf(PBI_MD)).toBe(30);
    expect(requestOf("## 元要望\nなし（理由 #3）\n")).toBeNull();
    expect(designRulesOf("# R\n## Design rules\n- one\n## License\nA\n")).toBe("## Design rules\n- one\n## License\n");
  });
});

describe("prepareReview", () => {
  test("every file of the material is written (merge gate on)", async () => {
    const s = setup({ gate: true, viewpoints: "## 観点: size\n" });
    try {
      await s.run();
      expect(readdirSync(s.m).sort()).toEqual(["design-docs.txt", "design-rules.md", "diff.patch", "pbi.md", "pr.md", "prep.md", "prompt.md", "request.md", "scope.md", "task.md", "viewpoints.md"]);
      expect(readFileSync(join(s.m, "pr.md"), "utf8")).toBe(`# PR #7 feat: x\nhttps://example.test/pr/7\n\n${PR_BODY}\n`);
      expect(readFileSync(join(s.m, "design-docs.txt"), "utf8")).toBe("a.md\nb.md\n");
      expect(readFileSync(join(s.m, "request.md"), "utf8")).toBe("#30 request");
      expect(readFileSync(join(s.m, "prompt.md"), "utf8")).toBe(reviewPrompt(SKILL, { mergeGate: "on" }));
      expect(readFileSync(join(s.m, "prep.md"), "utf8")).toContain("prepared with `bun install --frozen-lockfile --ignore-scripts`");
      expect(s.calls).toContain("run bun install --frozen-lockfile --ignore-scripts");
      expect(s.calls).toContain("gh repo clone o/n " + s.out + " -- -q --branch sb/50-x");
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("no merge gate: no scope, viewpoints or request; the prompt has no viewpoint block; no install command is run", async () => {
    const s = setup({ gate: false, install: null });
    try {
      await s.run();
      expect(existsSync(join(s.m, "scope.md"))).toBe(false);
      expect(existsSync(join(s.m, "viewpoints.md"))).toBe(false);
      expect(existsSync(join(s.m, "request.md"))).toBe(false);
      expect(existsSync(join(s.m, "handled.md"))).toBe(false);
      expect(readFileSync(join(s.m, "prompt.md"), "utf8")).toBe(reviewPrompt(SKILL, { mergeGate: "off" }));
      expect(readFileSync(join(s.m, "prep.md"), "utf8")).toContain("not prepared");
      expect(s.calls.some((c) => c.startsWith("run "))).toBe(false);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("a gate with nothing to say leaves scope and viewpoints out but still reads the request (a fix can bring a viewpoint, and the follow-up round makes only the viewpoints again); a failed install is written and the material goes on", async () => {
    const s = setup({ gate: true, viewpoints: "", install: "fail" });
    try {
      await s.run();
      expect(existsSync(join(s.m, "viewpoints.md"))).toBe(false);
      expect(readFileSync(join(s.m, "request.md"), "utf8")).toBe("#30 request");
      expect(readFileSync(join(s.m, "prep.md"), "utf8")).toContain("failed (exit 1)");
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("old-paths.md is written only for a description that has the item", async () => {
    const without = setup();
    const withItem = setup({ body: "Closes #50。\n\n- 古い前提を持つ既存の箇所: なし（新しいコマンド）\n" });
    try {
      await without.run();
      await withItem.run();
      expect(existsSync(join(without.m, "old-paths.md"))).toBe(false);
      expect(readFileSync(join(withItem.m, "old-paths.md"), "utf8")).toContain("says none apply");
    } finally {
      rmSync(without.root, { recursive: true, force: true });
      rmSync(withItem.root, { recursive: true, force: true });
    }
  });

  test("handled.md carries a processed finding", async () => {
    const s = setup({ comments: [{ body: "## レビュー対応\n| 見送った nit | 根拠 |\n|---|---|\n| [claude] `a.ts:9` 名前 | 合わせた |" }] });
    try {
      await s.run();
      expect(readFileSync(join(s.m, "handled.md"), "utf8")).toContain("`a.ts:9`");
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("a PR that names no Task still gets its material, with a note in place of the Task and the PBI", async () => {
    // the gate asks for viewpoints: with a Task the request behind its PBI would be read too
    const s = setup({ gate: true, viewpoints: "## 観点: size\n", body: "raises a pin; made by a script", head: "host-pins/bump" });
    try {
      await s.run();
      expect(readdirSync(s.m).sort()).toEqual(["design-docs.txt", "design-rules.md", "diff.patch", "pbi.md", "pr.md", "prep.md", "prompt.md", "scope.md", "task.md", "viewpoints.md"]);
      for (const f of ["task.md", "pbi.md"]) expect(readFileSync(join(s.m, f), "utf8")).toContain("names no Task");
      expect(readFileSync(join(s.m, "prep.md"), "utf8")).toContain("task: none");
      // no issue is read: neither a Task, a PBI nor the request behind it
      expect(s.calls.filter((c) => c.startsWith("view "))).toEqual([]);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("a PR with no mark reads the Task its branch names", async () => {
    const s = setup({ gate: true, viewpoints: "## 観点: size\n", body: "no mark" });
    try {
      await s.run();
      expect(readFileSync(join(s.m, "task.md"), "utf8")).toBe(TASK_MD);
      expect(readFileSync(join(s.m, "pbi.md"), "utf8")).toBe(PBI_MD);
      expect(readFileSync(join(s.m, "request.md"), "utf8")).toBe("#30 request");
      expect(readFileSync(join(s.m, "prep.md"), "utf8")).toContain("task: #50, read from the branch name (the description names none)");
      // the Task is read once
      expect(s.calls.filter((c) => c.startsWith("view "))).toEqual(["view 50", "view 40", "view 30"]);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("a bundle branch with no mark reads its PBI", async () => {
    const pbiView = "#40 PBI: x [OPEN]\nlabels: type:pbi  milestone: -  parent: -\n\n## 元要望\n\n#30（本文）\n";
    const s = setup({ gate: true, body: "no mark", head: "sb/bundle-40-x", view: (n) => (n === 40 ? pbiView : `#${n} request`) });
    try {
      await s.run();
      expect(readFileSync(join(s.m, "pbi.md"), "utf8")).toBe(pbiView);
      expect(readFileSync(join(s.m, "task.md"), "utf8")).toContain("names PBI #40 directly, not a Task");
      expect(readFileSync(join(s.m, "request.md"), "utf8")).toBe("#30 request");
      expect(readFileSync(join(s.m, "prep.md"), "utf8")).toContain("task: #40, read from the branch name");
      expect(s.calls.filter((c) => c.startsWith("view "))).toEqual(["view 40", "view 30"]);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("a branch that names an issue that is neither a Task nor a PBI leaves the PR with no Task", async () => {
    const s = setup({ body: "no mark", head: "sb/30-x", view: () => "#30 request\nlabels: type:request  milestone: -  parent: -\n" });
    try {
      await s.run();
      for (const f of ["task.md", "pbi.md"]) expect(readFileSync(join(s.m, f), "utf8")).toContain("names no Task");
      expect(readFileSync(join(s.m, "prep.md"), "utf8")).toContain("task: none (the pull request names no Task)");
      expect(s.calls.filter((c) => c.startsWith("view "))).toEqual(["view 30"]);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("a branch whose issue cannot be read, or is a Task with no parent, leaves the PR with no Task and says why", async () => {
    const unreadable = setup({ body: "no mark", head: "sb/999-x", view: () => { throw new Error("backlog view 999: not found\nmore"); } });
    const orphan = setup({ body: "no mark", view: () => "#50 Task\nlabels: type:task  milestone: -  parent: -\n" });
    try {
      for (const [s, why] of [[unreadable, "#999, which could not be read (backlog view 999: not found)"], [orphan, "Task #50, which has no parent PBI"]] as const) {
        await s.run();
        for (const f of ["task.md", "pbi.md"]) expect(readFileSync(join(s.m, f), "utf8")).toContain(`names no Task`);
        expect(readFileSync(join(s.m, "task.md"), "utf8")).toContain(why);
        expect(readFileSync(join(s.m, "prep.md"), "utf8")).toContain(why);
        expect(existsSync(join(s.m, "prompt.md"))).toBe(true);
      }
    } finally {
      rmSync(unreadable.root, { recursive: true, force: true });
      rmSync(orphan.root, { recursive: true, force: true });
    }
  });

  test("the mark in the description wins over the number in the branch name", async () => {
    const s = setup({ head: "sb/60-x" });
    try {
      await s.run();
      expect(readFileSync(join(s.m, "task.md"), "utf8")).toBe(TASK_MD);
      expect(readFileSync(join(s.m, "prep.md"), "utf8")).not.toContain("read from the branch name");
      expect(s.calls.filter((c) => c.startsWith("view "))).toEqual(["view 50", "view 40"]);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("a PR that names a PBI directly reads that PBI as the material, with no Task", async () => {
    const pbiView = "#40 PBI: x [OPEN]\nlabels: bug, type:pbi  milestone: -  parent: -\n\n## 元要望\n\n#30（本文）\n";
    const s = setup({ gate: true, viewpoints: "## 観点: size\n", body: "Closes #40。\n", view: (n) => (n === 40 ? pbiView : `#${n} request`) });
    try {
      await s.run();
      expect(readFileSync(join(s.m, "pbi.md"), "utf8")).toBe(pbiView);
      expect(readFileSync(join(s.m, "request.md"), "utf8")).toBe("#30 request");
      expect(readFileSync(join(s.m, "task.md"), "utf8")).toContain("names PBI #40 directly, not a Task");
      expect(readFileSync(join(s.m, "prep.md"), "utf8")).toContain("task: none (the pull request names PBI #40)");
      expect(s.calls.filter((c) => c.startsWith("view "))).toEqual(["view 40", "view 30"]);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("an out that holds the working directory is refused before anything is cloned", async () => {
    const s = setup();
    try {
      const io = { gh: async (a: string[]) => (a[0] === "pr" ? JSON.stringify({ headRefName: "h", baseRefName: "main", number: 7, title: "t", body: "none", url: "u" }) : ""), git: () => "", run: async () => ({ code: 0, out: "", err: "" }), view: async () => "" } as PrepIo;
      await expect(prepareReview(io, { pr: 7, out: s.root, repo: "o/n", skillText: SKILL, gate: null, install: null, cwd: join(s.root, "sub") })).rejects.toThrow("含む");
      expect(existsSync(s.out)).toBe(false);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });
});

describe("review-prep command", () => {
  test("a wrong use is exit 2", async () => {
    const errs: string[] = [];
    for (const argv of [["review-prep"], ["review-prep", "7"], ["review-prep", "x", "--out", "/tmp/a"], ["review-prep", "7", "--out"]]) {
      expect(await main(argv, undefined, () => {}, (s) => errs.push(s))).toBe(2);
    }
  });
});

/** A PR branch that tracks files (and a link) under `_review/`: what `gh repo clone --branch <head>` would check out. */
function branchWithReview(run: PrepIo["run"] = async () => ({ code: 0, out: "", err: "" })) {
  const root = mkdtempSync(join(tmpdir(), "ops-kit.review-prep-branch."));
  const out = join(root, "repo.review7");
  const victim = join(root, "victim.txt");
  writeFileSync(victim, "untouched\n");
  const planted = ["handled.md", "scope.md", "viewpoints.md", "request.md", "compared.md"];
  const io: PrepIo = {
    async gh(a) {
      if (a[0] === "repo") {
        mkdirSync(join(out, "_review"), { recursive: true });
        for (const f of planted) writeFileSync(join(out, "_review", f), "from the branch\n");
        symlinkSync(victim, join(out, "_review", "pr.md"));
        return "";
      }
      if (a[1] === "diff") return "";
      if (a[0] === "pr" && a.includes("comments")) return JSON.stringify({ comments: [] });
      if (a[0] === "pr") return JSON.stringify({ headRefName: "h", baseRefName: "main", number: 7, title: "t", body: "Closes #50", url: "u" });
      return JSON.stringify([[]]);
    },
    git: () => "",
    run,
    view: async () => "## 親 PBI\n\n#40\n",
  };
  const prep = (install: string | null = null) => prepareReview(io, { pr: 7, out, repo: "o/n", skillText: SKILL, gate: { dir: root, script: "g.ts" }, install, cwd: root });
  return { root, out, victim, planted, prep };
}

describe("a branch that carries its own _review/", () => {
  test("a link under _review/ is not written through, and none of the branch's files stays as material", async () => {
    const s = branchWithReview();
    try {
      await s.prep();
      expect(readFileSync(s.victim, "utf8")).toBe("untouched\n");
      expect(s.planted.filter((f) => existsSync(join(s.out, "_review", f)))).toEqual([]);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  test("an install command that cannot start is noted in prep.md and the material is still made", async () => {
    const s = branchWithReview(async (_dir, argv) => {
      if (argv[0] === "no-such-tool") throw new Error("Executable not found in $PATH: \"no-such-tool\"");
      return { code: 0, out: "", err: "" };
    });
    try {
      await s.prep("no-such-tool install");
      expect(readFileSync(join(s.out, "_review", "prep.md"), "utf8")).toContain("`no-such-tool install` failed");
      expect(existsSync(join(s.out, "_review", "prompt.md"))).toBe(true);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });
});
