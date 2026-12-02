// test-reads: container/Dockerfile aws/host/devtools.sh aws/host/node.sh
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readPins } from "./host-pins.ts";
import { main, type Deps } from "./bump-host-pins.ts";
import { stepsOf, type OffloadRun } from "./local-ci-offload.ts";

const root = join(import.meta.dir, "..");
const PATHS = ["aws/host/devtools.sh", "aws/host/node.sh", "container/Dockerfile"];
const files = () => Object.fromEntries(PATHS.map((p) => [p, readFileSync(join(root, p), "utf8")]));
const NOW = new Date("2026-11-20T00:00:00Z");
const ago = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const stream = (s: string) =>
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(s));
      c.close();
    },
  });

// The newer versions are derived from what is pinned now, so this test still holds on the branch of a PR that raised them.
const pinnedNow = (() => {
  const f = files();
  const { pins } = readPins(f["aws/host/node.sh"]!, f["aws/host/devtools.sh"]!);
  return (n: string) => pins.find((p) => p.name === n)!.pinned;
})();
const patchUp = (v: string, d: number) => v.replace(/\.(\d+)$/, (_m, p: string) => `.${Number(p) + d}`);
const minorUp = (v: string) => v.replace(/^(\d+)\.(\d+)\.\d+$/, (_m, a: string, b: string) => `${a}.${Number(b) + 1}.0`);
const UV_OLD = pinnedNow("UV_VERSION");
const UV_AGED = patchUp(UV_OLD, 1);
const UV_FRESH = patchUp(UV_OLD, 2);
const NODE_OLD = pinnedNow("NODE_VERSION");
const NODE_SECURITY = patchUp(NODE_OLD, 1);
const NODE_ORDINARY = minorUp(NODE_OLD);
const UV_URL = (cpu: string) => `https://github.com/astral-sh/uv/releases/download/${UV_AGED}/uv-${cpu}-unknown-linux-gnu.tar.gz`;
const NODE_FILE = (cpu: string) => `node-v${NODE_SECURITY}-linux-${cpu}.tar.xz`;

/**
 * A distributor where every tool has only its pinned version, except: uv's next patch is 20 days old and the one after
 * it 2 days old, and Node.js's next patch is a 4-day-old security release while its next minor is a 4-day-old ordinary one.
 */
function distributor(opts: { uvShaOverride?: Record<string, string>; dockerWithoutSha256?: true } = {}) {
  const pinned = pinnedNow;
  const day = (n: number) => ago(n).slice(0, 10);
  return async (url: string): Promise<string> => {
    if (url === "https://nodejs.org/dist/index.json")
      return JSON.stringify([
        { version: `v${NODE_ORDINARY}`, date: day(4), lts: "Krypton" },
        { version: `v${NODE_SECURITY}`, date: day(4), lts: "Krypton", security: true },
        { version: `v${pinned("NODE_VERSION")}`, date: "2026-01-01", lts: "Krypton" },
      ]);
    if (url === `https://nodejs.org/dist/v${NODE_SECURITY}/SHASUMS256.txt`)
      return ["arm64", "x64"].map((cpu) => `${sha(`https://nodejs.org/dist/v${NODE_SECURITY}/${NODE_FILE(cpu)}`)}  ${NODE_FILE(cpu)}`).join("\n");
    if (opts.dockerWithoutSha256 && url.startsWith("https://download.docker.com/") && url.endsWith(".sha256")) throw new Error("download.docker.com answered 404");
    if (url.startsWith("https://download.docker.com/linux/static/stable/aarch64/"))
      return (
        `<a href="docker-${pinned("DOCKER_VERSION")}.tgz">x</a>  2026-01-01 00:00:00  1M\n` +
        (opts.dockerWithoutSha256 ? `<a href="docker-${patchUp(pinned("DOCKER_VERSION"), 1)}.tgz">x</a>  ${day(30)} 00:00:00  1M\n` : "")
      );
    const gh = /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/releases\?per_page=20$/.exec(url);
    if (gh) {
      const repoTo: Record<string, string> = { "docker/compose": "COMPOSE_VERSION", "astral-sh/uv": "UV_VERSION", "gitleaks/gitleaks": "GITLEAKS_VERSION", "aws/aws-sam-cli": "SAM_VERSION", "github/gh-stack": "GH_STACK_VERSION", "sigstore/cosign": "COSIGN_VERSION" };
      const rows = [{ tag_name: `v${pinned(repoTo[gh[1]!]!)}`, published_at: ago(100) }];
      if (gh[1] === "astral-sh/uv") rows.push({ tag_name: UV_AGED, published_at: ago(20) }, { tag_name: UV_FRESH, published_at: ago(2) });
      return JSON.stringify(rows);
    }
    const npm = /^https:\/\/registry\.npmjs\.org\/(.+)$/.exec(url);
    if (npm) {
      const v = pinned(npm[1] === "playwright" ? "PLAYWRIGHT_VERSION" : "PLAYWRIGHT_MCP_VERSION");
      return JSON.stringify({ time: { [v]: ago(100) }, versions: { [v]: {} } });
    }
    const sha256File = /^(.*)\.sha256$/.exec(url);
    if (sha256File) return `${opts.uvShaOverride?.[sha256File[1]!] ?? sha(sha256File[1]!)}  x\n`;
    throw new Error(`unexpected url ${url}`);
  };
}

/** every file under `dir` (paths from it), `.git` left out */
const filesUnder = (dir: string, under = ""): string[] =>
  readdirSync(join(dir, under), { withFileTypes: true }).flatMap((e) => (e.name === ".git" ? [] : e.isDirectory() ? filesUnder(dir, join(under, e.name)) : [join(under, e.name)]));

/**
 * `tools`: what the off-host build prints for the tools it was asked to run (default: every tool answers its new version);
 * `noOffload`: a machine without sb-offload.
 */
function setup(o: { open?: string; fetchText?: (u: string) => Promise<string>; tools?: (names: string[], sent: Record<string, string>) => string[]; noOffload?: true } = {}) {
  const builds: { script: string; sent: Record<string, string>; run: OffloadRun }[] = [];
  const before = files();
  const calls: string[][] = [];
  const downloads: string[] = [];
  const blobs = new Map<string, string>();
  const tree: Record<string, string> = {};
  const logs: string[] = [];
  const bodies: string[] = [];
  const sh: Deps["sh"] = (cmd, input) => {
    calls.push(cmd);
    if (cmd[0] === "gh" && cmd[2] === "create") bodies.push(input ?? "");
    const git = cmd[0] === "env" ? cmd.slice(2) : cmd;
    const ok = (out = "") => ({ ok: true, out });
    if (git[0] === "git" && git[1] === "fetch") return ok();
    if (git[0] === "git" && git[1] === "rev-parse") return ok("base1");
    if (git[0] === "git" && git[1] === "show" && git[2] === "base1:container/tool-run.ts") return ok("// tool-run");
    if (git[0] === "git" && git[1] === "show") return ok(before[git[2]!.replace("base1:", "")]!.trim());
    // the temporary tree that is sent to the build
    if (git[0] === "git" && git[1] === "-C") return ok();
    if (git[1] === "remote") return ok("git@github.com:o/r.git");
    if (git[0] === "gh" && git[1] === "pr" && git[2] === "list") return ok(o.open ?? "");
    if (git[1] === "read-tree" || git[1] === "push") return ok();
    if (git[1] === "ls-files") return ok(`100755 deadbeef 0\t${git[4]}`);
    if (git[1] === "hash-object") {
      const id = sha(input!);
      blobs.set(id, input!);
      return ok(id);
    }
    if (git[1] === "update-index") {
      const [, blob, path] = git[3]!.split(",");
      tree[path!] = blobs.get(blob!)!;
      return ok();
    }
    if (git[1] === "write-tree") return ok("tree1");
    if (git[1] === "commit-tree") return ok("commit1");
    if (git[0] === "gh" && git[2] === "create") return ok("https://github.com/o/r/pull/9");
    return { ok: false, out: `unexpected ${cmd.join(" ")}` };
  };
  const deps: Deps = {
    sh,
    fetchText: o.fetchText ?? distributor(),
    fetchBytes: async (url) => {
      downloads.push(url);
      return stream(url);
    },
    now: () => NOW,
    log: (l) => logs.push(l),
    offload: () =>
      o.noOffload
        ? undefined
        : {
          // given here to see that it is not passed on
          fixtures: { dir: "/recordings", required: true },
          start: async (script, cwd, run) => {
            const sent = Object.fromEntries(filesUnder(cwd).map((p) => [p, readFileSync(join(cwd, p), "utf8")]));
            builds.push({ script: stepsOf(script), sent, run });
            return { build: "b1" };
          },
          collect: async () => {
            const { script, sent } = builds.at(-1)!;
            const names = /bun container\/tool-run\.ts ([A-Z_ ]+)/.exec(script)![1]!.trim().split(" ");
            const pin = (n: string) => /^(?:ARG )?\w+=v?(\S+)$/m.exec(Object.values(sent).map((t) => t.split("\n").find((l) => l.replace(/^ARG /, "").startsWith(`${n}=`)) ?? "").find(Boolean)!)![1]!;
            const lines = o.tools?.(names, sent) ?? names.map((n) => `tool-run: ${n} tool --version => ${pin(n)} ok`);
            return { code: lines.some((l) => l.endsWith(" ng")) ? 1 : 0, output: ["[Container] noise", ...lines, "sb-offload: exit 0"].join("\n") };
          },
        },
    repo: "o/r",
  };
  return { deps, calls, downloads, tree, logs, before, bodies, builds };
}

const versionOf = (text: string, name: string) => new RegExp(`^(?:ARG )?${name}=(\\S+)$`, "m").exec(text)?.[1];

describe("bump-host-pins main", () => {
  test("main --pr: 期間を過ぎた版だけが PR の差分に入り、期間内の版は入らない", async () => {
    const t = setup();
    expect(await main(["--pr"], t.deps)).toBe(0);
    // uv's 20-day-old patch is in, the 2-day-old one is not; Node.js's 4-day-old security release is in, the 4-day-old ordinary one is not
    expect(versionOf(t.tree["aws/host/devtools.sh"]!, "UV_VERSION")).toBe(UV_AGED);
    expect(versionOf(t.tree["container/Dockerfile"]!, "UV_VERSION")).toBe(UV_AGED);
    expect(versionOf(t.tree["aws/host/node.sh"]!, "NODE_VERSION")).toBe(NODE_SECURITY);
    expect(versionOf(t.tree["container/Dockerfile"]!, "NODE_VERSION")).toBe(NODE_SECURITY);
    expect(Object.values(t.tree).join("\n")).not.toContain(`UV_VERSION=${UV_FRESH}`);
    expect(Object.values(t.tree).join("\n")).not.toContain(`NODE_VERSION=${NODE_ORDINARY}`);
    // the sha256 lines moved with the versions (arm64 and x86-64 are different files)
    expect(versionOf(t.tree["aws/host/devtools.sh"]!, "UV_SHA256")).toBe(sha(UV_URL("aarch64")));
    expect(versionOf(t.tree["container/Dockerfile"]!, "UV_SHA256_X86_64")).toBe(sha(UV_URL("x86_64")));
    expect(versionOf(t.tree["aws/host/node.sh"]!, "NODE_SHA256")).toBe(sha(`https://nodejs.org/dist/v${NODE_SECURITY}/${NODE_FILE("arm64")}`));
    // a tool with nothing newer is untouched, and the file keeps its mode
    expect(versionOf(t.tree["aws/host/devtools.sh"]!, "COMPOSE_VERSION")).toBe(versionOf(t.before["aws/host/devtools.sh"]!, "COMPOSE_VERSION"));
    expect(t.calls.some((c) => c.includes("--cacheinfo") && c.some((a) => a.startsWith("100755,")))).toBe(true);
    expect(t.logs.at(-1)).toBe("PR: https://github.com/o/r/pull/9");
  });

  test("main --pr: PR 本文に公開からの経過日数と、公表値の無かった物の URL が入る", async () => {
    const t = setup({ fetchText: distributor({ dockerWithoutSha256: true }) });
    expect(await main(["--pr"], t.deps)).toBe(0);
    const body = t.bodies.join("\n");
    expect(body).toContain(`| UV | ${UV_OLD} → ${UV_AGED} | ${ago(20).slice(0, 10)}（20 日） |`);
    const docker = patchUp(pinnedNow("DOCKER_VERSION"), 1);
    // the note under the table names each file without a published value (not only the table's list of URLs)
    expect(body).toContain(`算出した値）: https://download.docker.com/linux/static/stable/aarch64/docker-${docker}.tgz、`);
    expect(body).toMatch(new RegExp(`DOCKER: 次の物は.*、https://download\\.docker\\.com/linux/static/stable/x86_64/docker-${docker.replace(/\./g, "\\.")}\\.tgz`));
  });

  test("main --pr: 公表値と合わなければ PR を作らず、道具の名前と理由を出して 1", async () => {
    const t = setup({ fetchText: distributor({ uvShaOverride: { [UV_URL("aarch64")]: "0".repeat(64) } }) });
    expect(await main(["--pr"], t.deps)).toBe(1);
    const failure = t.logs.find((l) => l.startsWith("照合に失敗"))!;
    expect(failure).toContain("UV_VERSION");
    expect(failure).toContain("uv-aarch64-unknown-linux-gnu.tar.gz");
    expect(failure).toContain("0".repeat(64));
    expect(t.calls.some((c) => c.includes("push") || (c[0] === "gh" && c[2] === "create"))).toBe(false);
  });

  const wrote = (t: ReturnType<typeof setup>) => t.calls.some((c) => c.includes("push") || (c[0] === "gh" && c[2] === "create"));

  test("照合に失敗すれば外のビルドを始めない", async () => {
    const t = setup({ fetchText: distributor({ uvShaOverride: { [UV_URL("aarch64")]: "0".repeat(64) } }) });
    expect(await main(["--pr"], t.deps)).toBe(1);
    expect(t.builds).toEqual([]);
  });

  test("動かして ng があれば push も PR 作成もせず exit 1", async () => {
    const t = setup({ tools: (names) => names.map((n) => (n === "UV_VERSION" ? `tool-run: ${n} uv --version => 答えなし ng` : `tool-run: ${n} node --version => ${NODE_SECURITY} ok`)) });
    expect(await main(["--pr"], t.deps)).toBe(1);
    expect(t.logs).toContain("動かして確かめられなかった: UV_VERSION");
    expect(wrote(t)).toBe(false);
    // a version that is not the shape of one is not an answer either, whatever the line's last word says
    const odd = setup({ tools: (names) => names.map((n) => `tool-run: ${n} tool --version => latest ok`) });
    expect(await main(["--pr"], odd.deps)).toBe(1);
    expect(wrote(odd)).toBe(false);
  });

  test("tool-run の行が上げた道具の数に足りなければ exit 2", async () => {
    const t = setup({ tools: (names) => names.slice(1).map((n) => `tool-run: ${n} tool --version => 1.2.3 ok`) });
    expect(await main(["--pr"], t.deps)).toBe(2);
    expect(t.logs.join("\n")).toContain("動かした結果の行が無い: NODE_VERSION");
    expect(wrote(t)).toBe(false);
    // the build refused to run anything (tool-run's exit 2): no line at all
    const refused = setup({ tools: () => ["tool-run: 動かさない（root で動いている）"] });
    expect(await main(["--pr"], refused.deps)).toBe(2);
    expect(wrote(refused)).toBe(false);
    // two different lines for one tool: neither is believed
    const twice = setup({ tools: (names) => [...names.map((n) => `tool-run: ${n} tool --version => 1.2.3 ok`), `tool-run: ${names[0]} tool --version => 1.2.4 ok`] });
    expect(await main(["--pr"], twice.deps)).toBe(2);
    expect(twice.logs.join("\n")).toContain("食い違う");
    expect(wrote(twice)).toBe(false);
  });

  test("sb-offload が無ければ --pr は exit 2 で何も取ってこない", async () => {
    const t = setup({ noOffload: true });
    expect(await main(["--pr"], t.deps)).toBe(2);
    expect(t.logs).toContain("判定できない（取ってきた物を動かす場所（sb-offload）が無い）");
    expect(t.downloads).toEqual([]);
    expect(wrote(t)).toBe(false);
    // a dry run needs no place to run anything
    expect(await main([], setup({ noOffload: true }).deps)).toBe(0);
  });

  test("外のビルドに送るのは 3 ファイルと tool-run.ts だけで、fixtures と names を渡さない", async () => {
    const t = setup();
    expect(await main(["--pr"], t.deps)).toBe(0);
    expect(t.builds).toHaveLength(1);
    const b = t.builds[0]!;
    expect(Object.keys(b.sent).sort()).toEqual(["aws/host/devtools.sh", "aws/host/node.sh", "container/Dockerfile", "container/tool-run.ts"]);
    expect(b.run).toEqual({ size: "small" });
    expect(b.script).toContain("bun container/tool-run.ts NODE_VERSION UV_VERSION");
    expect(b.script).not.toContain("SWITCHBOARD_FIXTURES");
    // what is sent is what the pull request will hold: the rewritten files
    expect(b.sent["aws/host/devtools.sh"]).toBe(t.tree["aws/host/devtools.sh"]!);
    expect(b.sent["container/Dockerfile"]).toBe(t.tree["container/Dockerfile"]!);
  });

  test("動かした結果は PR 本文の表に道具ごとに並び、版と sha256 の行は照合の値のまま", async () => {
    // the build answers with other versions in other lines: only the asked tools' own lines are read, and nothing is rewritten from them
    const t = setup({ tools: (names) => [...names.map((n) => `tool-run: ${n} ${n === "UV_VERSION" ? "uv" : "node"} --version => ${n === "UV_VERSION" ? UV_AGED : NODE_SECURITY} ok`), "tool-run: SAM_VERSION sam --version => 9.9.9 ok"] });
    expect(await main(["--pr"], t.deps)).toBe(0);
    const body = t.bodies.join("\n");
    expect(body).toContain(`| 公表値と一致 | \`uv --version\` → ${UV_AGED} |`);
    expect(body).toContain(`\`node --version\` → ${NODE_SECURITY} |`);
    expect(body).not.toContain("9.9.9");
    expect(t.tree["aws/host/devtools.sh"]).toContain(`UV_VERSION=${UV_AGED}\nUV_SHA256=${sha(UV_URL("aarch64"))}\n`);
  });

  test("main --pr: この checkout のファイルを書かず、push は host-pins/bump だけ", async () => {
    const t = setup();
    expect(await main(["--pr"], t.deps)).toBe(0);
    expect(files()).toEqual(t.before);
    const pushes = t.calls.filter((c) => c.includes("push"));
    expect(pushes).toEqual([["git", "push", "origin", "+commit1:refs/heads/host-pins/bump"]]);
    const creates = t.calls.filter((c) => c[0] === "gh" && c[2] === "create");
    expect(creates).toHaveLength(1);
    expect(creates[0]).toContain("host-pins/bump");
    expect(creates[0]).toContain("-R");
    // no command that changes the work tree or its index (the index used is a temporary file)
    for (const c of t.calls) {
      if (c[0] === "env") expect(c[1]).toMatch(/^GIT_INDEX_FILE=.+switchboard\.host-pins\./);
      else expect(c.slice(0, 2)).not.toEqual(["git", "checkout"]);
      expect(c.slice(0, 2)).not.toEqual(["git", "add"]);
      expect(c.slice(0, 2)).not.toEqual(["git", "commit"]);
    }
  });

  test("main --pr: 開いた PR があれば作らず、続きを進める PR の番号を出す", async () => {
    const t = setup({ open: "77" });
    expect(await main(["--pr"], t.deps)).toBe(0);
    expect(t.logs.join("\n")).toContain("開いた PR #77");
    expect(t.logs.at(-1)).toBe("続きを進める: PR #77");
    // a fork's pull request from a branch of the same name is left out of the lookup
    expect(t.calls.find((c) => c[0] === "gh" && c[2] === "list")!.join(" ")).toContain("select(.isCrossRepository | not)");
    // going on with an open pull request needs no place to run anything
    const bare = setup({ open: "77", noOffload: true });
    expect(await main(["--pr"], bare.deps)).toBe(0);
    expect(bare.logs.at(-1)).toBe("続きを進める: PR #77");
    expect(t.logs.join("\n")).toContain(`UV ${UV_AGED}`);
    expect(t.downloads).toEqual([]);
    expect(t.calls.some((c) => c.includes("push") || (c[0] === "gh" && c[2] === "create"))).toBe(false);
  });

  test("main: --pr なしは選んだ版を出すだけで、ダウンロードも書き込みもしない。日数は引数で変えられる", async () => {
    const t = setup();
    expect(await main([], t.deps)).toBe(0);
    expect(t.logs.join("\n")).toContain(`UV ${UV_OLD} → ${UV_AGED}（公開 `);
    expect(t.downloads).toEqual([]);
    expect(t.calls.every((c) => c[0] === "git" && (c[1] === "fetch" || c[1] === "show" || c[1] === "rev-parse"))).toBe(true);
    // an empty value is not read as 0 days
    expect(await main(["--min-age-days", ""], setup().deps)).toBe(2);
    const shorter = setup();
    expect(await main(["--min-age-days", "1"], shorter.deps)).toBe(0);
    expect(shorter.logs.join("\n")).toContain(`UV ${UV_OLD} → ${UV_FRESH}`);
    expect(shorter.logs.join("\n")).toContain(`NODE ${NODE_OLD} → ${NODE_ORDINARY}`);
  });

  test("main: 選べる版が無ければ 更新なし で 0", async () => {
    const t = setup();
    expect(await main(["--min-age-days", "30", "--security-min-age-days", "30"], t.deps)).toBe(0);
    expect(t.logs).toEqual(["更新なし"]);
  });

  test("main: 配布元が読めなければ 判定できない で 2", async () => {
    const t = setup({ fetchText: async () => { throw new Error("registry.npmjs.org answered 503"); } });
    expect(await main(["--pr"], t.deps)).toBe(2);
    expect(t.logs.join("\n")).toContain("判定できない");
    expect(t.logs.join("\n")).toContain("503");
    expect(t.downloads).toEqual([]);
  });
});
