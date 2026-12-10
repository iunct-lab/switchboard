/**
 * Asks each pinned tool for its version and compares the answer with the pin, inside the ci image of an off-host build
 * (docs/design/check-host-security.md, "Raising the pins"). The binaries the image holds are run where they are; SAM and cosign, which
 * the image does not hold, are fetched here, and Playwright and Playwright MCP are asked through `npx` at the pinned version. Before anything runs, the place is checked: with a
 * credential of the host in sight, or as root, nothing is fetched and nothing runs.
 *
 * Only node's built-ins are imported: the build is sent this file and the three files that hold the pins, and installs nothing.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

type PinFileName = "dockerfile" | "devtools" | "node";

const FILES: Record<PinFileName, string> = { dockerfile: "container/Dockerfile", devtools: "aws/host/devtools.sh", node: "aws/host/node.sh" };

/**
 * How each `*_VERSION` is asked for its version, and the file its pin is read from. The one place where the tools differ.
 * `v` is the plain pinned version, `tmp` the directory the fetched tools (SAM, cosign) are put under.
 */
export const TOOL_RUNS: Record<string, { argv: (v: string, tmp: string) => string[]; file: PinFileName }> = {
  NODE_VERSION: { argv: () => ["node", "--version"], file: "dockerfile" },
  DOCKER_VERSION: { argv: () => ["docker", "--version"], file: "dockerfile" },
  COMPOSE_VERSION: { argv: () => ["/usr/local/lib/docker/cli-plugins/docker-compose", "version"], file: "dockerfile" },
  UV_VERSION: { argv: () => ["uv", "--version"], file: "dockerfile" },
  GITLEAKS_VERSION: { argv: () => ["gitleaks", "version"], file: "dockerfile" },
  GH_STACK_VERSION: { argv: () => [join(homedir(), ".local/share/gh/extensions/gh-stack/gh-stack"), "--version"], file: "dockerfile" },
  PLAYWRIGHT_VERSION: { argv: (v) => ["npx", "-y", `playwright@${v}`, "--version"], file: "dockerfile" },
  PLAYWRIGHT_MCP_VERSION: { argv: (v) => ["npx", "-y", `@playwright/mcp@${v}`, "--version"], file: "devtools" },
  SAM_VERSION: { argv: (_v, tmp) => [join(tmp, "sam", "dist", "sam"), "--version"], file: "devtools" },
  COSIGN_VERSION: { argv: (_v, tmp) => [join(tmp, "cosign"), "version"], file: "devtools" },
  BUN_VERSION: { argv: () => ["bun", "--version"], file: "dockerfile" },
};

const samUrl = (v: string) => `https://github.com/aws/aws-sam-cli/releases/download/v${v}/aws-sam-cli-linux-arm64.zip`;
const cosignUrl = (v: string) => `https://github.com/sigstore/cosign/releases/download/v${v}/cosign-linux-arm64`;

/** The environment variables and the directories under the home that hold a credential of the host. */
const SECRET_ENV = ["GH_TOKEN", "GITHUB_TOKEN", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_PROFILE"];
const SECRET_DIRS = [".config/gh", ".aws", ".switchboard"];

export interface Deps {
  env: Record<string, string | undefined>;
  uid: number;
  home: string;
  /** runs `argv` and gives its exit code and what it printed (stdout and stderr) */
  run: (argv: string[]) => { code: number; out: string };
  fetchBytes: (url: string) => Promise<Uint8Array>;
  log: (line: string) => void;
  /** the directory that holds container/Dockerfile, aws/host/devtools.sh and aws/host/node.sh */
  dir: string;
  tmp: string;
}

/**
 * Whether a file is under `dir`, other than `spare` (paths from `dir`). The one file spared is the aws CLI's `cli/cache/session.db`,
 * which the build's setup leaves in the steps' home: it holds the CLI's own session and host ids (tables `session`, `host_id`), no
 * credential. The `*.json` beside it are cached role credentials and are not spared.
 */
const holdsFile = (dir: string, spare: string[], under = ""): boolean =>
  readdirSync(join(dir, under), { withFileTypes: true }).some((e) => {
    const p = under ? `${under}/${e.name}` : e.name;
    return e.isDirectory() ? holdsFile(dir, spare, p) : !spare.includes(p);
  });

/** Why nothing may run here; null when the place holds no credential of the host and is not root. */
export function checkPlace(d: Pick<Deps, "env" | "uid" | "home">): string | null {
  if (d.uid === 0) return "root で動いている";
  const env = SECRET_ENV.find((k) => d.env[k]);
  if (env) return `環境に ${env} がある`;
  const dir = SECRET_DIRS.find((p) => existsSync(join(d.home, p)) && holdsFile(join(d.home, p), p === ".aws" ? ["cli/cache/session.db"] : []));
  if (dir) return `~/${dir} に何かある`;
  return null;
}

const pinOf = (text: string, name: string): string | undefined => new RegExp(`^(?:ARG )?${name}=(\\S+)$`, "m").exec(text)?.[1];

/** The first `x.y.z` in what a tool printed; nothing else of its output is kept. */
export const answered = (out: string): string | null => /\d+\.\d+\.\d+/.exec(out)?.[0] ?? null;

/** The bytes of an arm64 file downloaded from `url`, only when their sha256 is the one `shaVar` pins in devtools.sh; otherwise why not. */
async function fetchPinned(d: Deps, url: string, shaVar: string, devtools: string): Promise<Uint8Array | string> {
  const cpu = d.run(["uname", "-m"]).out.trim();
  if (cpu !== "aarch64") return `arm64 の物を動かせない（${cpu || "不明"}）`;
  const pinned = pinOf(devtools, shaVar);
  const bytes = await d.fetchBytes(url);
  if (!pinned || createHash("sha256").update(bytes).digest("hex") !== pinned) return `sha256 が ${shaVar} と違う`;
  return bytes;
}

/** Fetches the SAM zip and unpacks it under `tmp`, only when its sha256 is the pinned one; otherwise why not. */
async function fetchSam(d: Deps, v: string, devtools: string): Promise<string | null> {
  const got = await fetchPinned(d, samUrl(v), "SAM_SHA256", devtools);
  if (typeof got === "string") return got;
  const zip = join(d.tmp, "sam.zip");
  writeFileSync(zip, got);
  const unzip = d.run(["unzip", "-q", zip, "-d", join(d.tmp, "sam")]);
  return unzip.code === 0 ? null : "zip を展開できない";
}

/** Puts the cosign binary under `tmp` as executable, only when its sha256 is the pinned one; otherwise why not. */
async function fetchCosign(d: Deps, v: string, devtools: string): Promise<string | null> {
  const got = await fetchPinned(d, cosignUrl(v), "COSIGN_SHA256", devtools);
  if (typeof got === "string") return got;
  const bin = join(d.tmp, "cosign");
  writeFileSync(bin, got);
  chmodSync(bin, 0o755);
  return null;
}

/** The fetches a tool needs before it runs (the tools the image does not hold); a tool not here needs none. */
const FETCH: Record<string, (d: Deps, v: string, devtools: string) => Promise<string | null>> = { SAM_VERSION: fetchSam, COSIGN_VERSION: fetchCosign };

/** exit 0 = every named tool answered its pinned version / 1 = one did not / 2 = cannot tell (the place or the arguments, so nothing ran; a pin file or a download that cannot be read). */
export async function main(names: string[], d: Deps): Promise<number> {
  const refuse = checkPlace(d);
  if (refuse) {
    d.log(`tool-run: 動かさない（${refuse}）`);
    return 2;
  }
  const unknown = names.filter((n) => !TOOL_RUNS[n]);
  if (!names.length || unknown.length) {
    d.log(`tool-run: 使い方: tool-run.ts [--dir <dir>] <NAME>…（${unknown.length ? `知らない名前: ${unknown.join(" ")}` : "名前が無い"}）`);
    return 2;
  }
  let ng = 0;
  try {
    ng = await runAll(names, d);
  } catch (e) {
    // a file that cannot be read, a download that failed: not a tool's answer
    d.log(`tool-run: 判定できない（${(e as Error).message}）`);
    return 2;
  }
  return ng ? 1 : 0;
}

/** Runs each named tool and logs its line; the number that did not answer their pin. */
async function runAll(names: string[], d: Deps): Promise<number> {
  let ng = 0;
  for (const name of names) {
    const tool = TOOL_RUNS[name]!;
    const text = readFileSync(join(d.dir, FILES[tool.file]), "utf8");
    const pinned = (pinOf(text, name) ?? "").replace(/^v/, "");
    const argv = tool.argv(pinned, d.tmp);
    const shown = [basename(argv[0]!), ...argv.slice(1)].join(" ");
    // without a pin nothing runs: `npx -y <package>@` would fetch and run the newest release
    const why = !/^\d+\.\d+\.\d+$/.test(pinned) ? "固定の行が読めない" : ((await FETCH[name]?.(d, pinned, text)) ?? null);
    const got = why ? null : answered(((r) => (r.code === 0 ? r.out : ""))(d.run(argv)));
    const ok = got !== null && got === pinned;
    if (!ok) ng++;
    d.log(`tool-run: ${name} ${shown} => ${got ?? `答えなし${why ? `（${why}）` : ""}`} ${ok ? "ok" : "ng"}`);
  }
  return ng;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf("--dir");
  const dir = at >= 0 ? (args.splice(at, 2)[1] ?? ".") : ".";
  const tmp = mkdtempSync(join(tmpdir(), "tool-run."));
  let code = 2;
  try {
    code = await main(args, {
      env: process.env,
      uid: process.getuid?.() ?? 0,
      home: homedir(),
      run: (argv) => {
        const r = spawnSync(argv[0]!, argv.slice(1), { encoding: "utf8", timeout: 300_000 });
        return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
      },
      fetchBytes: async (url) => {
        const r = await fetch(url);
        if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
        return new Uint8Array(await r.arrayBuffer());
      },
      log: (line) => console.log(line),
      dir,
      tmp,
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  process.exit(code);
}
