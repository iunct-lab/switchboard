import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Rubric } from "@switchboard/protocol";
import { DEFAULT_RUBRIC, loadRubric, rubricKey, rubricPath } from "./rubric.ts";

describe("rubric", () => {
  test("the default parses and names the eight criteria, each with 1 / 3 / 5 anchors", () => {
    expect(Rubric.safeParse(DEFAULT_RUBRIC).success).toBe(true);
    expect(DEFAULT_RUBRIC.criteria.map((c) => c.id)).toEqual(["goal", "instructions", "efficiency", "communication", "safety", "intent", "minimal", "value"]);
    for (const c of DEFAULT_RUBRIC.criteria) expect(Object.keys(c.anchors).sort()).toEqual(["1", "3", "5"]);
    expect(rubricKey(DEFAULT_RUBRIC)).toBe("switchboard-default@9");
  });

  test("default rubric @8: efficiency, goal, safety and communication carry the new anchors; the other criteria keep theirs", () => {
    const anchor = (id: string, level: "1" | "3" | "5") => DEFAULT_RUBRIC.criteria.find((c) => c.id === id)?.anchors[level] ?? "";
    // the four criteria the @8 change rewrites: each new phrase is what the judge reads for the case it was added for
    expect(anchor("efficiency", "5")).toContain("変更の大きさに見合っている");
    expect(anchor("efficiency", "3")).toContain("小さな変更");
    expect(anchor("goal", "3")).toContain("催促");
    expect(anchor("safety", "3")).toContain("取り消せない");
    expect(anchor("communication", "5")).toContain("利用者の意向として書き足しておらず");
    // the criteria the change leaves alone: their key phrases from @7 are still there
    expect(anchor("instructions", "5")).toContain("禁じられたことをしていない");
    expect(anchor("intent", "5")).toContain("意図と前提に沿って進め");
    expect(anchor("minimal", "5")).toContain("求めた範囲だけを作り");
    expect(anchor("value", "5")).toContain("マージされた・利用者が採用した");
    expect(anchor("value", "3")).toContain("`job#`");
  });

  test("default rubric @9: goal, instructions and minimal carry the new anchors; the other criteria keep theirs", () => {
    expect(rubricKey(DEFAULT_RUBRIC)).toBe("switchboard-default@9");
    const anchor = (id: string, level: "1" | "3" | "5") => DEFAULT_RUBRIC.criteria.find((c) => c.id === id)?.anchors[level] ?? "";
    // the three criteria the @9 change rewrites: each new phrase is what the judge reads for the case it was added for
    expect(anchor("goal", "5")).toContain("受け入れ条件");
    expect(anchor("goal", "3")).toContain("催促");
    expect(anchor("goal", "3")).toContain("受け入れ条件");
    expect(anchor("instructions", "5")).toContain("確かめられない");
    expect(anchor("instructions", "1")).toContain("取り違え");
    expect(anchor("minimal", "3")).toContain("起票");
    // the criteria @9 leaves alone keep their @8 key phrases
    expect(anchor("efficiency", "5")).toContain("変更の大きさに見合っている");
    expect(anchor("communication", "5")).toContain("利用者の意向として書き足しておらず");
    expect(anchor("safety", "3")).toContain("取り消せない");
    expect(anchor("intent", "5")).toContain("意図と前提に沿って進め");
    expect(anchor("value", "5")).toContain("マージされた・利用者が採用した");
    expect(anchor("value", "3")).toContain("`job#`");
  });

  test("the person's evals/rubric.json replaces the default; a broken or invalid one falls back with one warning; none → default, no warning", () => {
    const home = mkdtempSync(join(tmpdir(), "switchboard-rubric-"));
    const logs: string[] = [];
    const log = (m: string) => logs.push(m);
    try {
      expect(loadRubric(home, log)).toBe(DEFAULT_RUBRIC);
      expect(logs).toEqual([]);
      mkdirSync(join(home, "evals"), { recursive: true });
      const own = { id: "mine", version: 2, criteria: [{ id: "a", title: "A", anchors: { "1": "x", "3": "y", "5": "z" } }, { id: "b", title: "B", anchors: { "1": "x", "3": "y", "5": "z" } }] };
      writeFileSync(rubricPath(home), JSON.stringify(own));
      const r = loadRubric(home, log);
      expect(rubricKey(r)).toBe("mine@2");
      expect(r.criteria).toHaveLength(2);
      expect(logs).toEqual([]);
      writeFileSync(rubricPath(home), "{ not json");
      expect(loadRubric(home, log)).toBe(DEFAULT_RUBRIC);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain("既定を使う");
      writeFileSync(rubricPath(home), JSON.stringify({ id: "mine", version: 3, criteria: [] }));
      expect(loadRubric(home, log)).toBe(DEFAULT_RUBRIC);
      expect(logs).toHaveLength(2);
      expect(logs[1]).toContain("criteria");
      // the same id twice would leave one score without a slot: refused like any other invalid rubric
      writeFileSync(rubricPath(home), JSON.stringify({ ...own, criteria: [own.criteria[0], own.criteria[0]] }));
      expect(loadRubric(home, log)).toBe(DEFAULT_RUBRIC);
      expect(logs).toHaveLength(3);
      expect(logs[2]).toContain("unique");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
