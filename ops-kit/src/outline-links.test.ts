// test-reads: ops-kit/outline/prompts/links.md
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { addLinks } from "./outline-links.ts";
import type { UnitRun } from "./outline-facts.ts";
import { OutlineCount } from "./outline.ts";

type Out = OutlineCount["outputs"][number];

/** An output as the counts hold it (a screen-like one unless `over` says otherwise). */
function out(name: string, over: Record<string, unknown> = {}): Out {
  return OutlineCount.parse({ scope: "x", covered: [], outputs: [{ name, place: "画面", what: `${name} が残る`, ...over }] }).outputs[0]!;
}

function scope(id: string, outputs: Out[], settings: { name: string; key?: string; where?: string }[] = []): OutlineCount {
  return OutlineCount.parse({ scope: id, covered: [], outputs, settings: settings.map((s) => ({ what: "", ...s })) });
}

/** The output ids and the setting ids the prompt lists (the ids are written as `"id": "o1"` in the table). */
function idsIn(prompt: string): { outputs: string[]; settings: string[] } {
  return {
    outputs: [...prompt.matchAll(/"id": "(o\d+)"/g)].map((m) => m[1]!),
    settings: [...prompt.matchAll(/"id": "(s\d+)"/g)].map((m) => m[1]!),
  };
}

/** A runner whose answer is chosen by the call's number (1 for the first call) and the prompt; every prompt is kept. */
function runner(answer: (prompt: string, call: number) => unknown): { run: UnitRun; prompts: string[] } {
  const prompts: string[] = [];
  const run: UnitRun = async (prompt) => {
    prompts.push(prompt);
    return JSON.stringify(answer(prompt, prompts.length));
  };
  return { run, prompts };
}

/** An answer that gives every output the maker `person` and every setting of the list. */
const good = (prompt: string) => {
  const ids = idsIn(prompt);
  return { outputs: ids.outputs.map((id) => ({ id, makers: ["person"], settings: ids.settings, unsure: null })) };
};

const OPTS = { parallel: 2 };

/** The counts of two scopes: `web` has a screen output and a bare one; `cli` has two writes-like outputs. */
function twoScopes(): OutlineCount[] {
  return [
    scope("web", [out("受信箱"), out("案内と警告", { bare: true })], [{ name: "上限" }]),
    scope("cli", [out("報告", { place: "マシンのファイル" }), out("タグ", { place: "リポジトリ" })], [{ name: "保存先" }]),
  ];
}

describe("outline links: the makers and the settings of each output", () => {
  test("links: each scope is asked once, with its non-bare outputs and the settings of all scopes; every output gets its makers and the names of its settings, and a bare output gets nothing", async () => {
    const counts = twoScopes();
    const { run, prompts } = runner((p) => good(p));
    const linked = await addLinks(counts, run, OPTS);
    expect(prompts).toHaveLength(2);
    for (const p of prompts) expect(idsIn(p).settings).toEqual(["s1", "s2"]);
    expect(prompts.map((p) => idsIn(p).outputs).sort()).toEqual([["o1", "o2"], ["o1"]].sort());
    expect(linked[0]!.outputs[0]!.links).toEqual({ makers: ["person"], settings: ["上限", "保存先"], unsure: null });
    expect(linked[0]!.outputs[1]!.links).toBeUndefined();
    expect(linked[1]!.outputs.map((o) => o.links?.makers)).toEqual([["person"], ["person"]]);
  });

  test("links: an answer with an unknown maker, no maker, an unknown setting id, a missing output, a duplicate output or an unknown output id is asked again with the problem; the answer that passes is kept", async () => {
    const cases: [string, (ids: { outputs: string[]; settings: string[] }) => unknown, string][] = [
      ["unknown maker", (ids) => ({ outputs: ids.outputs.map((id) => ({ id, makers: ["robot"], settings: [] })) }), "unknown_maker"],
      ["no maker", (ids) => ({ outputs: ids.outputs.map((id) => ({ id, makers: [], settings: [] })) }), "no_maker"],
      ["unknown setting", (ids) => ({ outputs: ids.outputs.map((id) => ({ id, makers: ["task"], settings: ["s9"] })) }), "unknown_setting"],
      ["missing output", (ids) => ({ outputs: ids.outputs.slice(1).map((id) => ({ id, makers: ["task"], settings: [] })) }), "missing"],
      ["duplicate output", (ids) => ({ outputs: [...ids.outputs, ids.outputs[0]!].map((id) => ({ id, makers: ["task"], settings: [] })) }), "duplicate"],
      ["unknown output", (ids) => ({ outputs: [...ids.outputs, "o9"].map((id) => ({ id, makers: ["task"], settings: [] })) }), "unknown_output"],
    ];
    for (const [label, bad, problem] of cases) {
      const counts = [scope("web", [out("受信箱"), out("一覧")], [{ name: "上限" }])];
      const { run, prompts } = runner((p, call) => (call === 1 ? bad(idsIn(p)) : good(p)));
      const linked = await addLinks(counts, run, OPTS);
      expect({ label, asked: prompts.length }).toEqual({ label, asked: 2 });
      expect({ label, again: prompts[1]!.includes(problem) }).toEqual({ label, again: true });
      expect({ label, makers: linked[0]!.outputs.map((o) => o.links?.makers) }).toEqual({ label, makers: [["person"], ["person"]] });
    }
  });

  test("links: two settings of one name are told apart by their keys; a maker named twice is shown once; settings after the fifth are cut, without asking again", async () => {
    const { run, prompts } = runner((p) => ({ outputs: [{ id: "o1", makers: ["task", "task"], settings: idsIn(p).settings }] }));
    const names = [{ name: "上限", key: "a" }, { name: "上限", key: "b" }, ...["c", "d", "e", "f"].map((name) => ({ name }))];
    const linked = await addLinks([scope("web", [out("受信箱")], names)], run, OPTS);
    expect(prompts).toHaveLength(1);
    expect(linked[0]!.outputs[0]!.links).toEqual({ makers: ["task"], settings: ["上限（a）", "上限（b）", "c", "d", "e"], unsure: null });
  });

  test("links: the prompt says when each write of an output happens, also when the output is always there", async () => {
    const { run, prompts } = runner((p) => good(p));
    const members = ["常に", "毎朝の予定のとき"].map((when, i) => ({ file: "a.ts", line: i + 1, target: "報告", when, what: "残る" }));
    await addLinks([scope("cli", [out("報告", { place: "マシンのファイル", members })])], run, OPTS);
    expect(prompts[0]).toContain("毎朝の予定のとき");
  });

  test("links: after a runner error the calls under way end before the step rejects, and no other scope is asked", async () => {
    let ended = 0;
    let asked = 0;
    const run: UnitRun = async (p) => {
      const n = ++asked;
      if (n === 1) throw new Error("usage limit reached");
      await Bun.sleep(20);
      ended++;
      return JSON.stringify(good(p));
    };
    const counts = ["a", "b", "c"].map((id) => scope(id, [out(id)]));
    await expect(addLinks(counts, run, { parallel: 2 })).rejects.toThrow("usage limit reached");
    expect({ asked, ended }).toEqual({ asked: 2, ended: 1 });
  });

  test("links: three failed answers give the fallback: the outputs stay without the fields, the names, facts and counts do not change, and the runner is not asked again", async () => {
    const counts = [scope("web", [out("受信箱"), out("案内と警告", { bare: true })], [{ name: "上限" }])];
    const { run, prompts } = runner(() => ({ outputs: [] }));
    const linked = await addLinks(counts, run, OPTS);
    expect(prompts).toHaveLength(3);
    expect(linked[0]!.outputs.map((o) => [o.name, o.links])).toEqual([
      ["受信箱", undefined],
      ["案内と警告", undefined],
    ]);
  });

  test("links: a runner error propagates (a usage limit is not the fallback): the step rejects and the runner is asked once", async () => {
    const prompts: string[] = [];
    const failing: UnitRun = async (p) => {
      prompts.push(p);
      throw new Error("claude が終了コード 1 で終わった: usage limit reached");
    };
    await expect(addLinks(twoScopes(), failing, { parallel: 1 })).rejects.toThrow("usage limit reached");
    expect(prompts).toHaveLength(1);
  });

  test("links: the facts, the names and the counts of the outputs and settings are unchanged; only the links are added", async () => {
    const counts = twoScopes();
    const before = structuredClone(counts);
    const { run } = runner((p) => good(p));
    const linked = await addLinks(counts, run, OPTS);
    expect(linked.map((c) => c.scope)).toEqual(before.map((c) => c.scope));
    expect(linked.map((c) => c.covered)).toEqual(before.map((c) => c.covered));
    expect(linked.map((c) => c.settings)).toEqual(before.map((c) => c.settings));
    linked.forEach((c, i) => {
      expect(c.outputs.map(({ links, ...rest }) => rest)).toEqual(before[i]!.outputs);
    });
  });

  test("links: the links prompt names no Issue number, and holds the placeholders it fills", () => {
    const text = readFileSync(join(import.meta.dir, "../outline/prompts/links.md"), "utf8");
    expect(text).toContain("{OUTPUTS}");
    expect(text).toContain("{SETTINGS}");
    expect(text).not.toMatch(/#\d+/);
    expect(text).not.toMatch(/"id": "[os]\d+"/);
  });
});
