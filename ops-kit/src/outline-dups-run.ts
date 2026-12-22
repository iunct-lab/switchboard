/**
 * The duplicates of one build (`outline build --dups`). From the counts of the scopes: one runner call groups the outputs that
 * give the same fact and the settings that decide the same thing (`outline/prompts/dup-group.md`), and each group is judged by a
 * call that reads its code (`dup-output.md`, `dup-setting.md`). The result goes to `<state>/dups/latest.json`; the page does not
 * carry it.
 *
 * The grouping is kept while the list it is asked about and its instructions are the same. A judgement is kept under the
 * version of its instructions, the ids of its members and the hash of the members' files, so a group none of whose files
 * changed is not judged again. A file that only a member calls into is not in the key, as in the facts of a unit.
 *
 * Nothing here stops the build: a grouping or a judgement that fails is named in `failed`, is not kept, and is asked again
 * by the next run.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type DupResult, parseVerdict } from "./outline-dups.ts";
import { promptFilesVersion, type UnitRun } from "./outline-facts.ts";
import { canonicalJson, jsonObjectOf, type OutlineCount, pool, PROMPT_DIR } from "./outline.ts";

const sha256 = (s: string | Buffer): string => createHash("sha256").update(s).digest("hex");
const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];

type Output = OutlineCount["outputs"][number];
type Setting = OutlineCount["settings"][number];
type Failure = { key: string; reason: string };
type Log = (line: string) => void;

const Pairs = z.object({
  outputs: z.array(z.object({ topic: z.string(), relation: z.enum(["same-fact", "list-detail", "record-copy"]), ids: z.array(z.string()) })),
  settings: z.array(z.object({ topic: z.string(), keys: z.array(z.string()) })),
});
export type DupPairs = z.infer<typeof Pairs>;
const Grouping = z.object({ outputGroups: Pairs.shape.outputs, settingGroups: Pairs.shape.settings });

const fileOf = (where: string): string => where.replace(/:\d+$/, "");
const outputFiles = (o: Output): string[] => [...(o.part ? [o.part] : []), ...(o.where ? [fileOf(o.where)] : []), ...o.members.map((m) => m.file)];
const settingFiles = (s: Setting): string[] => (s.where ? [fileOf(s.where)] : []);

/**
 * The outputs and settings of the counts by their ids, the one name a member has everywhere (the grouping, the key of its
 * judgement, `latest.json`, the filed request). A screen section and a setting have one file they come from, and another file of
 * the scope can have the same name, so the file is always in the id: `<scope>:<name, or key> (<file>)`. An output of writes may
 * have many files, and its name is the only one in its scope (`groupRows` checks it): `<scope>:<name>`.
 */
function membersOf(counts: OutlineCount[]): { outputs: Map<string, Output[]>; settings: Map<string, Setting[]> } {
  const outputs = new Map<string, Output[]>();
  const settings = new Map<string, Setting[]>();
  const add = <T>(map: Map<string, T[]>, id: string, file: string | undefined, x: T) => {
    const own = file ? `${id} (${file})` : id;
    map.set(own, [...(map.get(own) ?? []), x]);
  };
  for (const c of counts) {
    for (const o of c.outputs) add(outputs, `${c.scope}:${o.name}`, o.part ?? (o.where && fileOf(o.where)), o);
    for (const s of c.settings) add(settings, `${c.scope}:${s.key ?? s.name}`, s.where && fileOf(s.where), s);
  }
  return { outputs, settings };
}

/** The list put into the grouping instructions. It has no line numbers, so a line that only moved does not ask again. */
function listOf({ outputs, settings }: ReturnType<typeof membersOf>): string {
  return JSON.stringify(
    {
      outputs: [...outputs].map(([id, os]) => ({
        id,
        place: os[0]!.place,
        name: os[0]!.name,
        what: uniq(os.map((o) => o.what)).join("；"),
        from: uniq(os.flatMap((o) => [...o.data, ...outputFiles(o)])),
      })),
      settings: [...settings].map(([key, ss]) => ({
        key,
        name: ss[0]!.name,
        what: uniq(ss.map((s) => s.what)).join("；"),
        where: uniq(ss.flatMap(settingFiles)),
      })),
    },
    null,
    1,
  );
}

/**
 * The groups of the outputs and the settings. A group with an id that is not in the list is a failure; a grouping with such a
 * group is not kept (its other groups are used in this run). A group of one member is no duplicate and is left out.
 */
export async function groupPairs(counts: OutlineCount[], run: UnitRun, stateDir: string): Promise<DupPairs & { failed: Failure[] }> {
  const members = membersOf(counts);
  if (members.outputs.size < 2 && members.settings.size < 2) return { outputs: [], settings: [], failed: [] };
  const list = listOf(members);
  const version = promptFilesVersion(["dup-group.md"]);
  const key = sha256(canonicalJson({ version, list }));
  const file = join(stateDir, "dups", "groups.json");
  try {
    const kept = Pairs.extend({ key: z.literal(key) }).safeParse(JSON.parse(readFileSync(file, "utf8")));
    if (kept.success) return { outputs: kept.data.outputs, settings: kept.data.settings, failed: [] };
  } catch {
    /* none kept, or it cannot be read: ask */
  }
  let answer: z.infer<typeof Grouping>;
  try {
    const prompt = readFileSync(join(PROMPT_DIR, "dup-group.md"), "utf8").replace("{LIST}", () => list);
    answer = Grouping.parse(jsonObjectOf(await run(prompt)));
  } catch (e) {
    return { outputs: [], settings: [], failed: [{ key: "group", reason: (e as Error).message.slice(0, 300) }] };
  }
  const failed: Failure[] = [];
  const known = (topic: string, ids: string[], map: Map<string, unknown>): boolean => {
    const unknown = ids.filter((id) => !map.has(id));
    if (unknown.length) failed.push({ key: `group:${topic}`, reason: `一覧に無い id: ${unknown.join(", ")}` });
    return !unknown.length && ids.length > 1;
  };
  const pairs: DupPairs = {
    outputs: answer.outputGroups.map((g) => ({ ...g, ids: uniq(g.ids) })).filter((g) => known(g.topic, g.ids, members.outputs)),
    settings: answer.settingGroups.map((g) => ({ ...g, keys: uniq(g.keys) })).filter((g) => known(g.topic, g.keys, members.settings)),
  };
  if (!failed.length) {
    mkdirSync(join(stateDir, "dups"), { recursive: true });
    writeFileSync(file, JSON.stringify({ key, ...pairs }, null, 1));
  }
  return { ...pairs, failed };
}

/** The key of a kept judgement. The topic is not in it: each grouping words it anew. */
export function pairKey(pair: { ids: string[] }, fileHashes: Record<string, string>, promptVersion: string): string {
  return sha256(canonicalJson({ version: promptVersion, ids: [...pair.ids].sort(), files: fileHashes }));
}

/**
 * The judgement of a group that only shows or keeps one fact in several places (`list-detail`, `record-copy`), made without a
 * runner. Its evidence is the line of each member (`where`, a writing line, or a line of the part that draws it).
 */
function ownVerdict(relation: "list-detail" | "record-copy", ids: string[], outputs: Map<string, Output[]>): unknown {
  const lines = ids.flatMap((id) =>
    outputs.get(id)!.flatMap((o) => [
      ...(o.where ? [o.where] : []),
      ...o.members.map((m) => `${m.file}:${m.line}`),
      ...(o.part ? [...o.notices, ...o.untitled].map((n) => `${o.part}:${n.line}`) : []),
    ]),
  );
  return {
    verdict: relation === "list-detail" ? "same-source-different-view" : "record-copy",
    sources: ids.map((id) => ({ id, builtBy: [] })),
    differences: [],
    // a line whose file name has a space is not a `path:line`
    evidence: uniq(lines).filter((l) => /^\S+:[1-9]\d*$/.test(l)),
  };
}

export type VerifyOptions = {
  pairs: DupPairs;
  counts: OutlineCount[];
  /** The checkout of the version: the members' files are hashed there (and the runner reads there). */
  checkout: string;
  stateDir: string;
  run: UnitRun;
  parallel: number;
  log?: Log;
};

type Job = { kind: "output" | "setting"; topic: string; ids: string[]; relation?: "list-detail" | "record-copy"; files: string[]; body: unknown };

/** Judges every group: a kept judgement is used as it is, else the runner is asked; a judgement that fails is not kept. */
export async function verifyPairs(o: VerifyOptions): Promise<{ results: DupResult[]; failed: Failure[] }> {
  const { outputs, settings } = membersOf(o.counts);
  const jobs: Job[] = [
    ...o.pairs.outputs.map((p): Job => ({
      kind: "output",
      topic: p.topic,
      ids: p.ids,
      relation: p.relation === "same-fact" ? undefined : p.relation,
      files: p.ids.flatMap((id) => outputs.get(id)!.flatMap(outputFiles)),
      body: {
        topic: p.topic,
        members: p.ids.flatMap((id) =>
          outputs.get(id)!.map(({ place, name, what, shownWhen, where, part, data, members }) => ({ id, place, name, what, shownWhen, where, part, data, members })),
        ),
      },
    })),
    ...o.pairs.settings.map((p): Job => ({
      kind: "setting",
      topic: p.topic,
      ids: p.keys,
      files: p.keys.flatMap((key) => settings.get(key)!.flatMap(settingFiles)),
      body: { topic: p.topic, settings: p.keys.flatMap((key) => settings.get(key)!.map((s) => ({ key, setting: s.key, name: s.name, what: s.what, where: s.where }))) },
    })),
  ];
  const results: (DupResult | undefined)[] = jobs.map(() => undefined);
  const failed: Failure[] = [];
  const cacheDir = join(o.stateDir, "dups", "cache");
  const hashOf = (file: string): string => {
    const path = join(o.checkout, file);
    return existsSync(path) ? sha256(readFileSync(path)) : "absent";
  };
  let done = 0;
  await pool(
    jobs.map((job, i) => ({ job, i })),
    o.parallel,
    async ({ job, i }) => {
      let key = job.ids.join("・");
      let how = "machine";
      try {
        let text: string;
        let path: string | undefined;
        if (job.relation) text = JSON.stringify(ownVerdict(job.relation, job.ids, outputs));
        else {
          const prompt = `dup-${job.kind}.md`;
          key = pairKey(job, Object.fromEntries(uniq(job.files).map((f) => [f, hashOf(f)])), promptFilesVersion([prompt]));
          path = join(cacheDir, `${key}.json`);
          const kept = existsSync(path) ? readFileSync(path, "utf8") : undefined;
          if (kept !== undefined && parseVerdict(job.kind, kept).ok) {
            how = "reused";
            text = kept;
            path = undefined;
          } else {
            how = "new";
            text = await o.run(
              readFileSync(join(PROMPT_DIR, prompt), "utf8")
                .replace("{TOPIC}", () => job.topic)
                .replace("{GROUP}", () => JSON.stringify(job.body, null, 1)),
            );
          }
        }
        const read = parseVerdict(job.kind, text);
        if (!read.ok) throw new Error(read.reason);
        if (path) {
          mkdirSync(cacheDir, { recursive: true });
          writeFileSync(path, JSON.stringify(read.verdict, null, 1));
        }
        results[i] = { topic: job.topic, members: job.ids, kind: job.kind, verdict: read.verdict } as DupResult;
      } catch (e) {
        how = "failed";
        failed.push({ key, reason: `${job.topic}: ${(e as Error).message}`.slice(0, 300) });
      }
      o.log?.(`dups [${++done}/${jobs.length}] ${how} ${job.topic}`);
    },
  );
  return { results: results.filter((r) => r !== undefined), failed };
}

/**
 * Groups, judges and writes `<state>/dups/latest.json` (the file `outline file-dups` reads). It does not throw: what goes wrong
 * is in `failed`.
 */
export async function judgeDups(o: Omit<VerifyOptions, "pairs"> & { ref: string; sha: string; at: string }): Promise<{ judged: number; failed: number }> {
  let results: DupResult[] = [];
  const failed: Failure[] = [];
  try {
    const pairs = await groupPairs(o.counts, o.run, o.stateDir);
    failed.push(...pairs.failed);
    const verified = await verifyPairs({ ...o, pairs });
    results = verified.results;
    failed.push(...verified.failed);
  } catch (e) {
    failed.push({ key: "dups", reason: (e as Error).message.slice(0, 300) });
  }
  try {
    mkdirSync(join(o.stateDir, "dups"), { recursive: true });
    writeFileSync(join(o.stateDir, "dups", "latest.json"), JSON.stringify({ ref: o.ref, sha: o.sha, at: o.at, results, failed }, null, 1));
  } catch (e) {
    failed.push({ key: "latest.json", reason: (e as Error).message });
  }
  for (const f of failed) o.log?.(`dups failed ${f.key}: ${f.reason}`);
  return { judged: results.length, failed: failed.length };
}
