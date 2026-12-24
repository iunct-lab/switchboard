/**
 * The container's two E2E scripts (container/e2e.sh, container/e2e-release.sh) as part of the tag's CI (scripts/tag-ci.ts).
 * They need docker, and were not measured under the rootless docker the ci build of `sb-offload --ci` starts for the steps, so they
 * are not steps of scripts/ci.ts: each runs by itself in an `sb-offload --size medium '<command>'` build
 * from the tag's tree, and a script that exits non-zero fails the tag. A host whose offload.json says `use: false` runs them this way
 * only with `"containerE2E": "offload"` in that file. Where there is no build to run them in (`--local`, no `sb-offload`,
 * `use: false` without that key) they are not run, and the Release says so in one line; that is no fail either. They are Switchboard's own scripts:
 * a run for another repository (`--repo`) does not run or mention them. The script's own code is the build log's
 * `sb-offload: exit N` line: 0 is a pass even when sb-offload itself ended non-zero after it. A build that ended without that
 * line (no free build, an upload that failed, a stopped build) did not judge that script: when nothing else of the tag failed, the tag
 * gets no mark, like a CI build that could not be started; when a CI step or the other script failed, the fail is written and
 * the Release names the script that was not judged (a tag without a mark can be promoted; a failure found is never dropped).
 * A build that timed out (124) without the line counts as the script's failure (a hang; the safe side: the tag is not promoted).
 * A script's lines in the Release are its `FAIL:` lines only, with the ids that differ from run to run (a Task's id, a commit's
 * sha) replaced, so the same failure keeps the same lines and the request for it is found again.
 * They start together with the CI build the tag's run starts (after a build an earlier run left is read) and run one after the other (one build slot); the start and the end print a timestamp, and the tag's result combines them in scripts/tag-ci.ts.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Offload } from "./local-ci-offload.ts";

/** The scripts, in the order they run. */
export const CONTAINER_E2E = ["container/e2e-release.sh", "container/e2e.sh"] as const;


export interface ContainerE2E {
  /** Whether the scripts were run (false: `note` says why not). */
  ran: boolean;
  /** The scripts that exited non-zero: its path and its `FAIL:` lines. */
  fails: { name: string; tail: string }[];
  /** One line for the Release: why nothing was run, or which script was not judged (empty otherwise, and for another repository). */
  note: string;
  /** The first build that ended without the command's exit line: sb-offload's code and what it printed. Alone (nothing failed), nothing is judged. */
  notStarted?: { code: number; output: string };
}

/** The command's own code from its build's log (the last `sb-offload: exit N` line), or null when the command never returned. */
export function commandExit(output: string): number | null {
  const codes = [...output.matchAll(/^sb-offload: exit (\d+)\s*$/gm)].map((m) => Number(m[1]));
  return codes.length ? codes[codes.length - 1]! : null;
}

/** A failed script's `FAIL:` lines (from `FAIL:` on, once each), or one line with its code when it printed none. */
export function failLines(output: string, code: number): string[] {
  const stable = (l: string) => l.replace(/\btask_[0-9a-f]{12}\b/g, "task_ID").replace(/\b[0-9a-f]{40}\b/g, "SHA");
  const lines = [...new Set(output.split("\n").flatMap((l) => (/FAIL: .*/.exec(l)?.[0].trimEnd() ?? [])).map(stable))];
  return lines.length ? lines : [`exit ${code}（FAIL: の行が無い）`];
}

/** The tag's tree `dir` through the build `d.offload`; a tree without container/e2e-release.sh (an older tag) is not run, nor is another repository's (`d.self` unset). */
export async function runContainerE2E(dir: string, d: { offload?: Offload; self?: boolean; log: (l: string) => void }): Promise<ContainerE2E> {
  if (!d.self) return { ran: false, fails: [], note: "" };
  if (!existsSync(join(dir, CONTAINER_E2E[0]))) return { ran: false, fails: [], note: `コンテナの E2E: 回していない（このタグに ${CONTAINER_E2E[0]} が無い）` };
  if (!d.offload?.exec) return { ran: false, fails: [], note: "コンテナの E2E: 回していない（外のビルドを使えない: sb-offload が無いか、offload.json が use: false で containerE2E が無い）" };
  const fails: ContainerE2E["fails"] = [];
  const unjudged: { name: string; code: number; output: string }[] = [];
  d.log(`コンテナの E2E を始める（${new Date().toISOString()}）`);
  try {
    for (const name of CONTAINER_E2E) {
      if (!existsSync(join(dir, name))) continue;
      d.log(`コンテナの E2E ${name} を sb-offload で回す`);
      const r = await d.offload.exec(`bash ${name}`, dir, { size: "medium" });
      if (r.code === 0) continue;
      // the script's own code; a build that timed out (124) ran the script until then: a hang is the script's
      const code = commandExit(r.output) ?? (r.code === 124 ? 124 : null);
      if (code === 0) continue;
      if (code === null) {
        unjudged.push({ name, code: r.code, output: r.output });
        continue;
      }
      fails.push({ name, tail: failLines(r.output, code).join("\n") });
    }
  } finally {
    d.log(`コンテナの E2E が終わった（${new Date().toISOString()}）`);
  }
  const first = unjudged[0];
  if (!first) return { ran: true, fails, note: "" };
  const note = `コンテナの E2E: ${unjudged.map((u) => `${u.name}（sb-offload exit ${u.code}）`).join("・")} は判定できなかった`;
  return { ran: true, fails, note, notStarted: { code: first.code, output: first.output } };
}
