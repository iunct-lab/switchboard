/**
 * The duplicates of one build (`outline build --dups`). From the wording of the screens (with the code that makes what each one
 * shows) and the settings, one runner call names the groups that may disagree (`outline/prompts/dup-group.md`), and each group is
 * judged by a call that reads its code (`dup-output.md`, `dup-setting.md`). The result goes to `<state>/dups/latest.json`, the file
 * `outline file-dups` reads; the page does not carry it. A repository whose details name no screen and no setting has none.
 *
 * Nothing here stops the build: a grouping or a judgement that fails is named in `failed`; the next build asks again.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type DupResult, parseVerdict } from "./outline-dups.ts";
import type { Head, Setting, Summary } from "./outline-summary.ts";
import { type Ask, askChecked, pool, promptOf } from "./outline.ts";

/** How many groups are judged: each one is a call that reads code, which is most of what a build costs. */
const LIMIT = 8;
/** How many groups are judged at a time. */
const PARALLEL = 4;

type Failure = { key: string; reason: string };
type Group = { kind: "output" | "setting"; topic: string; members: { id: string; body: unknown }[] };

/**
 * The name of a member in `latest.json` and in the filed request. It is made from the source (the file and the wording, or the
 * key), not from a runner's words, so the same group has the same name in the next build.
 */
export const headName = (h: Head): string => `${h.file}「${h.text}」`;
export const settingName = (s: Setting): string => `${s.key} (${s.file})`;

const GroupAnswer = z.array(z.object({ topic: z.string().min(1), ids: z.array(z.string()) }));
const Answer = z.object({ outputGroups: GroupAnswer, settingGroups: GroupAnswer });

/** The groups worth a judgement, the most doubtful first; an id that is not in the list is an answer that does not hold. */
async function groupsOf(summary: Summary, ask: Ask): Promise<Group[]> {
  const heads = new Map([...summary.info.flatMap((i) => i.heads), ...summary.loose].map((h) => [h.id, h]));
  const settings = new Map([...[...summary.settings.values()].flat(), ...summary.otherSettings].map((s) => [s.id, s]));
  if (heads.size < 2 && settings.size < 2) return [];
  const line = (h: Head) => `${h.id} ${headName(h)}${h.by.length ? ` ← ${h.by.map((b) => `${b.name} (${b.file})`).join("、")}` : ""}${h.own.length ? ` / ${h.own.join(" / ")}` : ""}`;
  const prompt = promptOf("dup-group", {
    LIMIT: String(LIMIT),
    INFO: [...summary.info.map((i) => `## ${i.name} — ${i.what}\n${i.heads.map(line).join("\n")}`), ...(summary.loose.length ? [`## そのほか\n${summary.loose.map(line).join("\n")}`] : [])].join("\n\n"),
    SETTINGS: [...settings.values()].map((s) => `${s.id} ${settingName(s)}${s.doc ? ` — ${s.doc}` : ""}`).join("\n"),
  });
  const groups = await askChecked(ask, prompt, (json) => {
    const a = Answer.parse(json);
    const read = <T>(kind: Group["kind"], groups: z.infer<typeof GroupAnswer>, from: Map<string, T>, member: (x: T) => Group["members"][number]): Group[] =>
      groups.map((g) => {
        const unknown = g.ids.filter((id) => !from.has(id));
        if (unknown.length) throw new Error(`一覧に無い id: ${unknown.join(", ")}`);
        return { kind, topic: g.topic, members: [...new Set(g.ids)].map((id) => member(from.get(id)!)) };
      });
    return [
      ...read("output", a.outputGroups, heads, (h) => ({ id: headName(h), body: { id: headName(h), where: `${h.file}:${h.line}`, by: h.by.map((b) => `${b.file}:${b.line} ${b.name}`), own: h.own } })),
      ...read("setting", a.settingGroups, settings, (s) => ({ id: settingName(s), body: { key: settingName(s), what: s.doc, where: `${s.file}:${s.line}` } })),
    ];
  });
  return groups.filter((g) => g.members.length > 1).slice(0, LIMIT);
}

/** Groups, judges and writes `<state>/dups/latest.json`. It does not throw: what goes wrong is in `failed`. */
export async function judgeDups(o: { summary: Summary; ask: Ask; stateDir: string; ref: string; sha: string; at: string; log: (line: string) => void }): Promise<{ judged: number; failed: number }> {
  const failed: Failure[] = [];
  const results: DupResult[] = [];
  try {
    const groups = await groupsOf(o.summary, o.ask);
    const judged: (DupResult | undefined)[] = groups.map(() => undefined);
    await pool([...groups.entries()], PARALLEL, async ([i, g]) => {
      const members = g.members.map((m) => m.id);
      try {
        const read = parseVerdict(g.kind, await o.ask(promptOf(`dup-${g.kind}`, { TOPIC: g.topic, GROUP: JSON.stringify(g.members.map((m) => m.body), null, 1) }), { code: true }));
        if (!read.ok) throw new Error(read.reason);
        judged[i] = { topic: g.topic, members, kind: g.kind, verdict: read.verdict } as DupResult;
      } catch (e) {
        failed.push({ key: members.join("・"), reason: `${g.topic}: ${(e as Error).message}`.slice(0, 300) });
      }
      o.log(`dups: ${judged[i] ? "judged" : "failed"} ${g.topic}`);
    });
    results.push(...judged.filter((r) => r !== undefined));
  } catch (e) {
    failed.push({ key: "group", reason: (e as Error).message.slice(0, 300) });
  }
  try {
    mkdirSync(join(o.stateDir, "dups"), { recursive: true });
    writeFileSync(join(o.stateDir, "dups", "latest.json"), JSON.stringify({ ref: o.ref, sha: o.sha, at: o.at, results, failed }, null, 1));
  } catch (e) {
    failed.push({ key: "latest.json", reason: (e as Error).message });
  }
  for (const f of failed) o.log(`dups failed ${f.key}: ${f.reason}`);
  return { judged: results.length, failed: failed.length };
}
