/**
 * Opens one pull request that moves the host's pinned tools to the newest version that has aged long enough, with the
 * sha256 lines of the three files that pin them. Neither this checkout's files nor the host change: the commit is built
 * from origin/main in a temporary index (the same shape as rollback-pr.ts) and only the branch `host-pins/bump` is
 * pushed. The pull request is reviewed and merged like any other.
 *
 * Before the push the new versions are run: container/tool-run.ts asks each raised tool for its version in an off-host
 * build whose ci image is made from the rewritten Dockerfile (`runTools`). What it answered goes into the pull request.
 *
 * Exit: 0 = nothing to do, a dry run, a pull request opened or already open; 1 = a download disagrees with what the
 * distributor publishes, or a new version did not answer its version when run (no pull request); 2 = cannot tell (a
 * distributor or GitHub cannot be read, there is no off-host build to run the tools in, or it could not be read).
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { hostFetch, readPins, type FetchText, type Pin } from "./host-pins.ts";
import { rewrite, prBody, verifyFiles, PIN_FILES, type BodyRow, type PinFileName, type Texts } from "./host-pin-files.ts";
import { MIN_AGE_DAYS, SECURITY_MIN_AGE_DAYS, pickAged, releasesOf, type Release } from "./host-pin-releases.ts";
import { checkOrigin, must, spawnSh, type Sh } from "./release-tag.ts";
import { hostOffload, runBuild, type Offload } from "./local-ci-offload.ts";

export interface Deps {
  sh: Sh;
  fetchText: FetchText;
  fetchBytes: (url: string) => Promise<ReadableStream<Uint8Array>>;
  now: () => Date;
  log: (line: string) => void;
  repo: string;
  /** where what was downloaded is run (the off-host build); none on a machine without `sb-offload`. Asked only when a pull request is to be made; a throw is told as "cannot tell" */
  offload: () => Offload | undefined;
}

export const BRANCH = "host-pins/bump";

/** the script's own `offload`: the off-host build whenever `sb-offload` is on PATH, without reading the machine's setting (it only chooses where tests and CI run) */
export const pinsOffload = (): Offload | undefined => hostOffload({ setting: false });

const PATHS: Record<PinFileName, string> = { devtools: "aws/host/devtools.sh", node: "aws/host/node.sh", dockerfile: "container/Dockerfile" };
const DAY_MS = 86_400_000;

interface Pick {
  pin: Pin;
  release: Release;
}

function parseArgs(args: string[]): { pr: boolean; minAgeDays: number; securityMinAgeDays: number } | string {
  const out = { pr: false, minAgeDays: MIN_AGE_DAYS, securityMinAgeDays: SECURITY_MIN_AGE_DAYS };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--pr") out.pr = true;
    else if (a === "--min-age-days" || a === "--security-min-age-days") {
      const raw = args[++i] ?? "";
      // `Number("")` is 0: an empty value would make the waiting period 0 days, so only digits are taken
      if (!/^\d+(\.\d+)?$/.test(raw)) return `${a} は 0 以上の数`;
      const n = Number(raw);
      if (a === "--min-age-days") out.minAgeDays = n;
      else out.securityMinAgeDays = n;
    } else return `知らない引数: ${a}`;
  }
  return out;
}

const short = (name: string) => name.replace(/_VERSION$/, "");

/** The commit's tree: `base` (main's commit as it was read) with the three files replaced, built in a temporary index so no work tree or index of the clone is touched. */
function treeWith(sh: Sh, base: string, changed: Partial<Texts>): string {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "switchboard.host-pins."));
  try {
    const git = (...a: string[]) => ["env", `GIT_INDEX_FILE=${join(dir, "index")}`, "git", ...a];
    must(sh, git("read-tree", base));
    for (const [file, text] of Object.entries(changed) as [PinFileName, string][]) {
      const path = PATHS[file];
      const mode = must(sh, git("ls-files", "-s", "--", path)).split(/\s+/)[0];
      if (!mode) throw new Error(`main に ${path} が無い`);
      const blob = must(sh, ["git", "hash-object", "-w", "--stdin"], text);
      must(sh, git("update-index", "--cacheinfo", `${mode},${blob},${path}`));
    }
    return must(sh, git("write-tree"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const TOOL_RUN = "container/tool-run.ts";

/**
 * Runs the raised tools in an off-host build and gives what each answered; `ng` names the tools that did not answer their
 * new version. The build is sent a temporary git tree with the three rewritten files and main's container/tool-run.ts,
 * nothing else: no `package.json` (so nothing is installed), no recordings, none of the host's AWS names. Its ci image
 * is made from the Dockerfile that is sent, so the image holds the new versions. Throws when the build did not start or
 * its lines cannot be read (the caller says "cannot tell").
 */
export async function runTools(sh: Sh, offload: Offload, base: string, next: Texts, names: string[]): Promise<{ ran: Record<string, { command: string; answered: string }>; ng: string[] }> {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "switchboard.host-pins-run."));
  try {
    const files: Record<string, string> = { [TOOL_RUN]: `${must(sh, ["git", "show", `${base}:${TOOL_RUN}`])}\n` };
    for (const f of Object.keys(PATHS) as PinFileName[]) files[PATHS[f]] = next[f];
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    // sb-offload sends the git work tree it is run in
    const git = (...a: string[]) => must(sh, ["git", "-C", dir, ...a]);
    git("init", "-q");
    git("add", "-A");
    git("-c", "user.name=bump-host-pins", "-c", "user.email=bump-host-pins@example.invalid", "commit", "-q", "-m", "the pins to run");
    const { fixtures: _recordings, ...bare } = offload;
    const r = await runBuild(bare, [{ name: "tool run", run: `bun ${TOOL_RUN} ${names.join(" ")}` }], dir, { caller: "bump-host-pins", host: { names: [], accountIds: [] } });
    // what the build itself said about why (its own lines only, not the tools' output)
    const said = r.output.split("\n").map((l) => l.trim()).filter((l) => /^(tool-run|sb-offload): /.test(l)).slice(-5).join(" / ");
    if (r.notStarted) throw new Error(`外のビルドを始められなかった（exit ${r.code}${said ? `: ${said}` : ""}）`);
    const ran: Record<string, { command: string; answered: string }> = {};
    const ng: string[] = [];
    const seen = new Map<string, string>();
    // only the name, the command, the `x.y.z` and ok/ng are taken from the build's log; a line of any other shape is not read
    for (const line of r.output.split("\n")) {
      const m = /^tool-run: (\w+) ([\w@./ -]+) => (\S.*) (ok|ng)$/.exec(line.trim());
      if (!m || !names.includes(m[1]!)) continue;
      const line1 = seen.get(m[1]!);
      // sb-offload prints the whole log again when it missed late lines: the same line twice is one answer, two different lines are none
      if (line1 !== undefined && line1 !== m[0]) throw new Error(`${m[1]}: 動かした結果の行が 2 つあり、食い違う`);
      if (line1 !== undefined) continue;
      seen.set(m[1]!, m[0]);
      if (m[4] === "ok" && /^\d+\.\d+\.\d+$/.test(m[3]!)) ran[m[1]!] = { command: m[2]!, answered: m[3]! };
      else ng.push(m[1]!);
    }
    const missing = names.filter((n) => !(n in ran) && !ng.includes(n));
    if (missing.length) throw new Error(`動かした結果の行が無い: ${missing.join(" ")}（外のビルド exit ${r.code}${said ? `: ${said}` : ""}）`);
    return { ran, ng };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function main(args: string[], deps: Deps): Promise<0 | 1 | 2> {
  const { sh, log } = deps;
  const opts = parseArgs(args);
  if (typeof opts === "string") {
    log(`使い方: bun scripts/bump-host-pins.ts [--pr] [--min-age-days N] [--security-min-age-days N]（${opts}）`);
    return 2;
  }
  const now = deps.now();
  let texts: Texts;
  let picks: Pick[];
  // main's commit, named once: the files are read from it and the pull request's commit is built on it, so a main that moves while the tools run is not written over with the old files
  let base: string;
  try {
    must(sh, ["git", "fetch", "origin", "main"]);
    base = must(sh, ["git", "rev-parse", "origin/main^{commit}"]);
    // a work tree's files can be ahead of or behind main: what is read is main's
    const show = (p: string) => must(sh, ["git", "show", `${base}:${p}`]);
    // the shell's output is trimmed; the files end with a newline
    const nl = (s: string) => `${s}\n`;
    texts = { devtools: nl(show(PATHS.devtools)), node: nl(show(PATHS.node)), dockerfile: nl(show(PATHS.dockerfile)) };
    const { pins, unreadable } = readPins(texts.node, texts.devtools);
    if (unreadable.length) throw new Error(`${unreadable.join(",")}: 固定の行が読めない`);
    const why: string[] = [];
    picks = [];
    await Promise.all(
      // a pin that is not in PIN_FILES is not raised automatically
      pins.filter((p) => p.name in PIN_FILES).map(async (pin) => {
        try {
          const release = pickAged(await releasesOf(pin, deps.fetchText), pin.pinned, now, opts);
          if (release) picks.push({ pin, release });
        } catch (e) {
          why.push(`${pin.name}: ${(e as Error).message}`);
        }
      }),
    );
    if (why.length) throw new Error(why.sort().join(" / "));
    picks.sort((a, b) => a.pin.name.localeCompare(b.pin.name));
  } catch (e) {
    log(`判定できない（${(e as Error).message}）`);
    return 2;
  }
  if (picks.length === 0) {
    log("更新なし");
    return 0;
  }
  const line = (p: Pick) =>
    `${short(p.pin.name)} ${p.pin.pinned} → ${p.release.version}（公開 ${p.release.published.slice(0, 10)}、${Math.floor((now.getTime() - Date.parse(p.release.published)) / DAY_MS)} 日経過${p.release.security ? "、セキュリティ修正" : ""}）`;
  for (const p of picks) log(line(p));
  if (!opts.pr) {
    log("試し（--pr なし）: 何も書かない");
    return 0;
  }
  try {
    checkOrigin(sh, deps.repo);
    // only this repository's own branch: a fork's pull request from a branch of the same name is not the script's, and is neither waited for nor gone on with
    const open = must(sh, ["gh", "pr", "list", "-R", deps.repo, "--head", BRANCH, "--state", "open", "--json", "number,isCrossRepository", "-q", ".[] | select(.isCrossRepository | not) | .number"]).split("\n").filter(Boolean);
    if (open.length) {
      log(`開いた PR #${open[0]} がある（新しく選べる版: ${picks.map((p) => `${short(p.pin.name)} ${p.release.version}`).join(", ")}）。作らない`);
      // read by the Task that ran this: the pull request to take through review, local CI and the person's confirmation
      log(`続きを進める: PR #${open[0]}`);
      return 0;
    }
  } catch (e) {
    log(`判定できない（${(e as Error).message}）`);
    return 2;
  }

  // asked only now: an open pull request (above) is gone on with without it. What is downloaded is run in one place only; there is no way to run it on this host. The machine's setting (offload.json) is not asked here: it only chooses where tests and CI run, and the downloaded versions run off the host whatever it says
  let offload: Offload | undefined;
  try {
    offload = deps.offload();
  } catch (e) {
    log(`判定できない（${(e as Error).message}）`);
    return 2;
  }
  if (!offload) {
    log("判定できない（取ってきた物を動かす場所（sb-offload）が無い）");
    return 2;
  }

  const bumps: { name: string; version: string; shas: Record<string, string> }[] = [];
  const rows: Omit<BodyRow, "ran">[] = [];
  try {
    for (const { pin, release } of picks) {
      const v = await verifyFiles(pin.name, release.version, deps.fetchBytes, deps.fetchText);
      if (!v.ok) {
        log(`照合に失敗: ${v.why}`);
        return 1;
      }
      bumps.push({ name: pin.name, version: release.version, shas: v.shas });
      rows.push({
        name: pin.name,
        from: pin.pinned,
        to: release.version,
        published: release.published,
        urls: [...new Set(PIN_FILES[pin.name]!.map((f) => f.url(release.version)))],
        how: v.how,
        unpublished: v.unpublished,
      });
    }
  } catch (e) {
    log(`判定できない（${(e as Error).message}）`);
    return 2;
  }

  let next: Texts;
  let ran: Record<string, { command: string; answered: string }>;
  try {
    // the versions and sha256 are settled here; what the run answers changes neither
    next = rewrite(texts, bumps);
    const run = await runTools(sh, offload, base, next, picks.map((p) => p.pin.name));
    if (run.ng.length) {
      log(`動かして確かめられなかった: ${run.ng.join(" ")}`);
      return 1;
    }
    ran = run.ran;
  } catch (e) {
    log(`判定できない（${(e as Error).message}）`);
    return 2;
  }

  try {
    const changed: Partial<Texts> = {};
    for (const f of Object.keys(PATHS) as PinFileName[]) if (next[f] !== texts[f]) changed[f] = next[f];
    const title = `chore(host): 固定版の道具を上げる: ${picks.map((p) => `${short(p.pin.name)} ${p.pin.pinned}→${p.release.version}`).join(", ")}`;
    const body = prBody(rows.map((r) => ({ ...r, ran: ran[r.name]! })), { minAgeDays: opts.minAgeDays, securityMinAgeDays: opts.securityMinAgeDays, now });
    const commit = must(sh, ["git", "commit-tree", treeWith(sh, base, changed), "-p", base, "-m", title, "-m", body]);
    // The branch is this script's own and no PR is open on it (checked above): a rerun after a failed PR creation replaces it.
    must(sh, ["git", "push", "origin", `+${commit}:refs/heads/${BRANCH}`]);
    const url = must(sh, ["gh", "pr", "create", "-R", deps.repo, "--head", BRANCH, "--base", "main", "--title", title, "--body-file", "-"], body);
    log(`PR: ${url}`);
    return 0;
  } catch (e) {
    log(`PR を作れなかった（${(e as Error).message}）`);
    return 2;
  }
}

if (import.meta.main) {
  const repo = spawnSh(["gh", "repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"]);
  if (!repo.ok || !repo.out) {
    console.log("判定できない（リポジトリ名を読めない）");
    process.exit(2);
  }
  process.exit(
    await main(process.argv.slice(2), {
      sh: spawnSh,
      fetchText: hostFetch,
      fetchBytes: async (url) => {
        const r = await fetch(url, { signal: AbortSignal.timeout(600_000) });
        if (!r.ok || !r.body) throw new Error(`${new URL(url).host} answered ${r.status}`);
        return r.body;
      },
      now: () => new Date(),
      log: console.log,
      repo: repo.out,
      offload: pinsOffload,
    }),
  );
}
