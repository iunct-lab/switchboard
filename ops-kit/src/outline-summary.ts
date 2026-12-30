/**
 * The second step of `ops-kit outline build`: the changes since the version of the page before, and the details of the outputs. The
 * changes are read from git and put under the outputs whose files they touched; a runner then sorts the ones that may add a feature
 * into features, and the wording of the screens into pieces of information, and names the settings of each output. What the answer
 * leaves out is kept by name (`unsorted`, `loose`): a change or a wording is never lost because the runner did not name it.
 */
import { basename } from "node:path";
import { z } from "zod";
import type { OutlineDetails } from "./outline-details.ts";
import { AUTO, type LeaveOut, type Placement, ruleOf } from "./outline-place.ts";
import { type Ask, askChecked, promptOf } from "./outline.ts";

/** A subject of one of these kinds says that the change adds nothing new. Any other subject may, also one that follows no convention. */
const NOT_NEW = /^(?:fix|docs?|chore|refactor|tests?|perf|ci|build|style|revert)(?:\([^)]*\))?!?:/i;

/** One commit. `outputs`: the outputs whose files it touched (indexes, the most touched first). `leftOut`: it touched only files a rule leaves out. */
export type Change = { hash: string; subject: string; mayAdd: boolean; outputs: number[]; leftOut: boolean };
export type Head = { id: string; file: string; line: number; text: string; by: { name: string; file: string; line: number }[]; own: string[] };
export type Setting = { id: string; key: string; file: string; line: number; doc: string };
export type Info = { name: string; what: string; output: number; auto: (typeof AUTO)[number]; heads: Head[] };
export type Feature = { name: string; what: string; changes: Change[] };
export type Summary = {
  features: Feature[];
  /** The changes that may add a feature and that no feature of the answer names. */
  unsorted: Change[];
  info: Info[];
  /** The wording the answer names neither as information nor as a control. */
  loose: Head[];
  /** The settings of each output (by its index), and the ones no output has. */
  settings: Map<number, Setting[]>;
  otherSettings: Setting[];
};

/** Reads `git log --no-merges --name-only --format=%x01%H%x02%s` into the changes, newest first. */
export function changesOf(log: string, placement: Placement, rules: LeaveOut): Change[] {
  const outputOf = new Map(placement.outputs.flatMap((o, i) => o.files.map((f) => [f, i] as const)));
  return log
    .split("\x01")
    .slice(1)
    .map((entry) => {
      const [first, ...rest] = entry.trim().split("\n");
      const [hash, subject] = first!.split("\x02") as [string, string];
      const files = rest.filter(Boolean);
      const touched = new Map<number, number>();
      for (const f of files) {
        const o = outputOf.get(f);
        if (o !== undefined) touched.set(o, (touched.get(o) ?? 0) + 1);
      }
      const outputs = [...touched].sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([o]) => o);
      return { hash, subject, mayAdd: !NOT_NEW.test(subject), outputs, leftOut: files.length > 0 && files.every((f) => ruleOf(rules, f)) };
    });
}

/** The wording and the settings of the details, each with the id the instructions name it by. */
export function idsOf(details: OutlineDetails): { heads: Head[]; settings: Setting[] } {
  const heads = details.screens.flatMap((s) => s.heads.map((h) => ({ ...h, file: s.file })));
  return { heads: heads.map((h, i) => ({ ...h, id: `H${i + 1}` })), settings: details.settings.map((s, i) => ({ ...s, id: `S${i + 1}` })) };
}

const Ids = z.array(z.string());
/** Every key is asked for: an answer that names one differently would else read as an empty one, and the page would have no feature. */
const Answer = z.object({
  features: z.array(z.object({ name: z.string().min(1), what: z.string(), changes: Ids })),
  info: z.array(z.object({ name: z.string().min(1), what: z.string(), out: z.string(), auto: z.enum(AUTO), h: Ids })),
  controls: Ids,
  settings: z.record(z.string(), Ids),
});

export async function summarize(placement: Placement, changes: Change[], details: OutlineDetails, ask: Ask): Promise<Summary> {
  const { heads, settings } = idsOf(details);
  const mayAdd = changes.filter((c) => c.mayAdd);
  const outputs = new Map(placement.outputs.map((_, i) => [`O${i + 1}`, i]));
  const changeOf = new Map(mayAdd.map((c, i) => [`C${i + 1}`, c]));
  const headOf = new Map(heads.map((h) => [h.id, h]));
  const settingOf = new Map(settings.map((s) => [s.id, s]));

  let a: z.infer<typeof Answer> = { features: [], info: [], controls: [], settings: {} };
  if (mayAdd.length || heads.length || settings.length) {
    const outputIds = (xs: number[]) => xs.map((o) => `O${o + 1}`).join(" ");
    const fileOutput = new Map(placement.outputs.flatMap((o, i) => o.files.map((f) => [f, `O${i + 1}`] as const)));
    const screens = details.screens.map((s) => {
      const own = heads.filter((h) => h.file === s.file).map((h) => `${h.id} ${h.text}${h.by.length ? ` ← ${h.by.slice(0, 4).map((b) => b.name).join(" ")}` : ""}`);
      return `## ${basename(s.file)}（${fileOutput.get(s.file) ?? "-"}）${s.doc.slice(0, 160)}\n${own.join("\n")}`;
    });
    const none = "（なし）";
    const prompt = promptOf("summary", {
      OUTPUTS: placement.outputs.map((o, i) => `O${i + 1} ${o.name} — ${o.what}`).join("\n") || none,
      CHANGES: [...changeOf].map(([id, c]) => `${id} ${c.subject}${c.outputs.length ? `（${outputIds(c.outputs)}）` : ""}`).join("\n") || none,
      SCREENS: screens.join("\n\n") || none,
      SETTINGS: settings.map((s) => `${s.id} ${s.key}${s.doc ? ` — ${s.doc.slice(0, 80)}` : ""}`).join("\n") || none,
    });
    a = await askChecked(ask, prompt, (json) => Answer.parse(json));
  }

  // a change is in the first feature that names it; an id that is not in the list is passed over, and what no part names is kept below
  const sorted = new Set<Change>();
  const features = a.features
    .map((f) => ({
      name: f.name,
      what: f.what,
      changes: f.changes.flatMap((id) => {
        const c = changeOf.get(id);
        if (!c || sorted.has(c)) return [];
        sorted.add(c);
        return [c];
      }),
    }))
    .filter((f) => f.changes.length);
  const info = a.info
    .map((i) => ({ name: i.name, what: i.what, auto: i.auto, output: outputs.get(i.out) ?? -1, heads: [...new Set(i.h)].flatMap((id) => headOf.get(id) ?? []) }))
    .filter((i) => i.output >= 0 && i.heads.length);
  const shown = new Set([...info.flatMap((i) => i.heads.map((h) => h.id)), ...a.controls]);
  const byOutput = new Map<number, Setting[]>();
  for (const [out, ids] of Object.entries(a.settings)) {
    const own = [...new Set(ids)].flatMap((id) => settingOf.get(id) ?? []);
    if (outputs.has(out) && own.length) byOutput.set(outputs.get(out)!, own);
  }
  const used = new Set([...byOutput.values()].flat());
  return { features, unsorted: mayAdd.filter((c) => !sorted.has(c)), info, loose: heads.filter((h) => !shown.has(h.id)), settings: byOutput, otherSettings: settings.filter((s) => !used.has(s)) };
}
