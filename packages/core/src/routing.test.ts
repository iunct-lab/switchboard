// test-reads: packages/core/config/routing.yaml
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RoutingSuggestion, RunnerId } from "@switchboard/protocol";
import { CompositeSuggester, keywordHit, loadRoutingTable, MAX_LLM_REASON, RuleSuggester, ruleMatches, suggestRunner, type RoutingContext, type Suggester } from "./routing.ts";

const { table, source } = loadRoutingTable([join(import.meta.dir, "..", "config", "routing.yaml")]);
/** The suggestion for a context where at least one runner is available (the all-available `base` or a narrower set). */
const must = (ctx: RoutingContext): RoutingSuggestion => suggestRunner(table, ctx)!;
const base: RoutingContext = { title: "", prompt: "", scope: ["/repo"], available: new Set(["claude", "codex"]) };

describe("routing rule table", () => {
  test("the shipped routing.yaml parses and has the proposal's rules", () => {
    expect(source).toContain("routing.yaml");
    expect(table.rules.map((r) => r.id)).toEqual(["status-question", "multi-repo", "design-research", "self-dev", "single-repo-long"]);
  });

  test("the shipped routing.yaml names only the built-in runners", () => {
    const runners = [...table.rules.map((r) => r.runner), table.fallback.runner];
    expect(runners.length).toBeGreaterThan(1);
    for (const r of runners) expect(["claude", "codex"]).toContain(r);
  });

  test("multi-repo scope → claude, first match wins even if other rules also match", () => {
    const s = must({ ...base, scope: ["/a", "/b"], prompt: "一括でリファクタ" });
    expect(s.runner).toBe("claude");
    expect(s.ruleId).toBe("multi-repo");
    expect(s.alternatives.map((a) => a.runner)).toEqual(["codex"]);
  });

  test("keywords are case-insensitive and searched in title and prompt", () => {
    expect(must({ ...base, title: "PR Review", prompt: "" }).runner).toBe("codex");
    expect(must({ ...base, prompt: "この設計を比較して" }).runner).toBe("claude");
  });

  test("an explicit kind qualifies without keywords and is authoritative over keywords", () => {
    expect(must({ ...base, kind: "review", prompt: "x" }).runner).toBe("codex");
    // the user said "review": the design keywords must not match the design rule
    expect(must({ ...base, kind: "review", prompt: "この設計を比較して" }).ruleId).toBe("single-repo-long");
  });

  test("ASCII keywords match on word boundaries; CJK keywords match as substrings", () => {
    expect(keywordHit(["format"], { title: "", prompt: "read the information" })).toBe(false);
    expect(keywordHit(["review"], { title: "preview overview", prompt: "" })).toBe(false);
    expect(keywordHit(["review"], { title: "PR review", prompt: "" })).toBe(true);
    expect(keywordHit(["fix all"], { title: "", prompt: "please fix all tests" })).toBe(true);
    expect(keywordHit(["設計"], { title: "", prompt: "この設計を比較" })).toBe(true);
    expect(must({ ...base, prompt: "read the information about the platform" }).ruleId).toBe("fallback");
  });

  test("suggest model for status questions", () => {
    for (const prompt of ["状況を教えて", "PBI の一覧", "#1874 はどうなってる"]) {
      for (const workspaceKind of [undefined, "meta"] as const) {
        expect(must({ ...base, workspaceKind, prompt })).toMatchObject({ ruleId: "status-question", runner: "claude", model: "claude-haiku-5-5" });
      }
    }
    expect(must({ ...base, workspaceKind: "meta", prompt: "ボタンの色を変えて" })).toMatchObject({ ruleId: "self-dev", model: null });
    expect(must({ ...base, prompt: "fix the typo" })).toMatchObject({ ruleId: "fallback", model: null });
    expect(must({ ...base, prompt: "fix the typo", previousRunner: "codex" })).toMatchObject({ ruleId: "previous", model: null });
  });

  test("meta workspace → claude via self-dev", () => {
    expect(must({ ...base, workspaceKind: "meta", prompt: "ボタンの色を変えて" }).ruleId).toBe("self-dev");
  });

  test("no match → previous runner in the workspace, else the registered fallback", () => {
    expect(must({ ...base, prompt: "typo を直して", previousRunner: "codex" })).toMatchObject({ runner: "codex", ruleId: "previous", available: true });
    expect(suggestRunner(table, { ...base, prompt: "typo を直して", available: new Set(["codex"]) })).toBeNull(); // the fallback (claude) is not registered either
  });

  test("a rule naming an unavailable runner is skipped", () => {
    const s = must({ ...base, title: "PR review", available: new Set(["claude"]) });
    expect(s).toMatchObject({ runner: "claude", available: true });
    expect(s.ruleId).not.toBe("single-repo-long"); // the rule that names codex
  });

  test("a previous runner that is gone is not suggested", () => {
    expect(must({ ...base, prompt: "typo を直して", previousRunner: "custom:gone", available: new Set(["claude"]) })).toMatchObject({ ruleId: "fallback", runner: "claude" });
  });

  test("alternatives are only available runners", () => {
    const inputs: Array<Partial<RoutingContext>> = [
      { prompt: "状況を教えて" },
      { scope: ["/a", "/b"], prompt: "依存のトリアージ" },
      { prompt: "この設計を比較して" },
      { workspaceKind: "meta", prompt: "x" },
      { kind: "maintenance", prompt: "x" },
      { kind: "review", prompt: "x" },
      { prompt: "typo を直して" },
    ];
    for (const available of [new Set<RunnerId>(["claude"]), new Set<RunnerId>(["claude", "codex"])]) {
      for (const input of inputs) {
        const s = must({ ...base, ...input, available });
        expect(available.has(s.runner)).toBe(true);
        for (const a of s.alternatives) expect(available.has(a.runner)).toBe(true);
      }
    }
  });

  test("no suggestion when no runner is available", async () => {
    const none = { ...base, available: new Set<RunnerId>() };
    expect(suggestRunner(table, { ...none, title: "PR review" })).toBeNull();
    expect(suggestRunner(table, { ...none, prompt: "x", previousRunner: "claude" })).toBeNull();
    let asked = false;
    const primary: Suggester = { suggest: async () => ((asked = true), { runner: "claude", reason: "x" } as RoutingSuggestion) };
    expect(await new CompositeSuggester(primary, new RuleSuggester(() => table), 30, () => undefined).suggest(none, new AbortController().signal)).toBeNull();
    expect(asked).toBe(false);
  });

  test("ruleMatches: every specified condition must hold", () => {
    const rule = { id: "r", when: { minRepos: 2, keywords: ["x"] }, runner: "claude" as const, reason: "r" };
    expect(ruleMatches(rule, { ...base, scope: ["/a", "/b"], prompt: "x" })).toBe(true);
    expect(ruleMatches(rule, { ...base, scope: ["/a"], prompt: "x" })).toBe(false);
    expect(ruleMatches(rule, { ...base, scope: ["/a", "/b"], prompt: "y" })).toBe(false);
  });

  test("a missing or invalid user file falls back to the next path with the problem reported; no file at all yields an empty table", () => {
    expect(loadRoutingTable(["/nonexistent/routing.yaml", join(import.meta.dir, "..", "config", "routing.yaml")]).source).toContain("config");
    expect(loadRoutingTable(["/nonexistent/routing.yaml"]).table.rules).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "sb-routing-"));
    const bad = join(dir, "routing.yaml");
    writeFileSync(bad, "version: 1\nrules:\n  - id: typo\n    when: { keyword: [x] }\n    runner: codex\n    reason: r\n");
    const logs: string[] = [];
    const r = loadRoutingTable([bad, join(import.meta.dir, "..", "config", "routing.yaml")], (m) => logs.push(m));
    expect(r.source).toContain("config");
    expect(r.problems[0]).toContain("keyword");
    expect(logs).toHaveLength(1);
    writeFileSync(bad, "version: 1\nrules: [\n");
    expect(loadRoutingTable([bad], () => undefined).source).toBe("builtin");
  });

  test("trailing slashes do not make one directory count as two repos", () => {
    expect(must({ ...base, scope: ["/repo", "/repo/"], prompt: "typo" }).ruleId).not.toBe("multi-repo");
  });
});

describe("CompositeSuggester", () => {
  const rule = new RuleSuggester(() => table);
  const ctx: RoutingContext = { ...base, title: "PR review", prompt: "", available: new Set<RunnerId>(["claude", "codex", "custom:sample"]) };
  const never = new AbortController().signal;
  const composite = (primary: Suggester, timeoutMs = 30) => new CompositeSuggester(primary, rule, timeoutMs, () => undefined);
  const answering = (answer: unknown, delayMs = 0): Suggester => ({
    async suggest() {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      return answer as RoutingSuggestion;
    },
  });

  test("the rule table decides and the primary's answer only rides along", async () => {
    const out = await composite(answering({ runner: "custom:sample", reason: " ローカルで足りる " })).suggest(ctx, never);
    expect(out).toMatchObject({ runner: "codex", ruleId: "single-repo-long", llm: { runner: "custom:sample", reason: "ローカルで足りる" } });
  });

  test("a primary that is late, throws, or throws synchronously falls back without an unhandled rejection", async () => {
    const rejections: unknown[] = [];
    const onUnhandled = (e: Event) => (e.preventDefault(), rejections.push((e as Event & { reason: unknown }).reason));
    addEventListener("unhandledrejection", onUnhandled);
    try {
      expect((await composite(answering({ runner: "custom:sample", reason: "遅い" }, 300), 30).suggest(ctx, never))!.llm).toBeNull();
      expect((await composite({ suggest: () => Promise.reject(new Error("runner said no")) }).suggest(ctx, never))!.llm).toBeNull();
      // a non-async implementation can throw before it ever returns a promise (a missing binary: Bun.spawn ENOENT)
      const throwsSync: Suggester = { suggest: () => { throw new Error("ENOENT"); } };
      expect((await composite(throwsSync).suggest(ctx, never))!.llm).toBeNull();
      // a primary that wins the race still leaves the internal deadline promise rejected
      expect((await composite(answering({ runner: "custom:sample", reason: "速い" })).suggest(ctx, never))!.llm).not.toBeNull();
      await new Promise((r) => setTimeout(r, 50));
      expect(rejections).toEqual([]);
    } finally {
      removeEventListener("unhandledrejection", onUnhandled);
    }
  });

  test("an LLM answer naming an unregistered runner is dropped", async () => {
    const out = await composite(answering({ runner: "custom:gone", reason: "x" })).suggest(ctx, never);
    expect(out).toMatchObject({ runner: "codex", llm: null });
  });

  test("an answer that is not a usable suggestion is dropped instead of reaching the task", async () => {
    for (const bad of [{ runner: "custom:sample" }, { runner: "custom:sample", reason: "   " }, { runner: "gpt-9", reason: "x" }, { runner: null, reason: "x" }, {}, null]) {
      expect((await composite(answering(bad)).suggest(ctx, never))!.llm).toBeNull();
    }
    const long = await composite(answering({ runner: "custom:sample", reason: "あ".repeat(5000) })).suggest(ctx, never);
    expect(long!.llm!.reason).toHaveLength(MAX_LLM_REASON + 1); // truncated, with the ellipsis
  });

  test("a caller that gives up gets the rule table, and the primary is told", async () => {
    const ac = new AbortController();
    let told = false;
    const slow: Suggester = {
      async suggest(_c, signal) {
        signal.addEventListener("abort", () => (told = true));
        await new Promise((r) => setTimeout(r, 500));
        const late: Pick<RoutingSuggestion, "runner" | "reason"> = { runner: "custom:sample", reason: "遅い" };
        return late as RoutingSuggestion;
      },
    };
    const p = composite(slow, 10_000).suggest(ctx, ac.signal);
    await new Promise((r) => setTimeout(r, 10)); // let the primary actually start; aborting sooner never asks it at all
    ac.abort(new Error("the caller gave up"));
    expect((await p)!.llm).toBeNull();
    expect(told).toBe(true);
  });
});
