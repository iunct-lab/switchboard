/**
 * The pinned tools of the cloud host, as they are on the machine against the pins of the version that runs
 * (docs/design/check-host-security.md, "What a rebuild would bring"). aws/host/devtools.sh leaves a tool that is already
 * there alone, so a pin merged after the last rebuild is not on the host until the next one; this says which.
 * Node.js is not here: sb-host-update replaces it on every start.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface HostToolRow {
  /** the pin's variable in aws/host/devtools.sh */
  name: string;
  label: string;
  /** null = the pin's line could not be read */
  pinned: string | null;
  /** null = the tool gave no version */
  installed: string | null;
  /** `unreadable` is never counted as `same` */
  state: "same" | "differs" | "unreadable";
}

export interface HostToolDeps {
  /** runs `argv`; null when it could not be run or did not end in time */
  run: (argv: string[]) => Promise<{ code: number; out: string } | null>;
  home: string;
  /** the names in a directory ([] when it is not there) and a file's text (null when it is not there) */
  list: (dir: string) => string[];
  read: (path: string) => string | null;
}

const VERSION = /\d+\.\d+\.\d+/;

/** Asks with `argv` and takes the version from what was printed: `re`'s first group, or the first `x.y.z`. */
const ask = (argv: string[], re: RegExp = VERSION) => async (_pin: string, d: HostToolDeps): Promise<string | null> => {
  const r = await d.run(argv);
  if (!r || r.code !== 0) return null;
  const m = re.exec(r.out);
  return m ? (m[1] ?? m[0]) : null;
};

/**
 * Playwright's pin installs a browser, which has a revision and no version. The packages npx keeps each name a chromium revision;
 * those whose revision is among the installed browsers are what the host holds. The pin when one of them is the pinned package,
 * else the newest of them (a pin raised since the last rebuild then differs). No such package: there is no telling.
 */
const playwright = async (pin: string, d: HostToolDeps): Promise<string | null> => {
  const npx = join(d.home, ".npm", "_npx");
  const browsers = d.list(join(d.home, ".cache", "ms-playwright"));
  const held: string[] = [];
  for (const dir of d.list(npx)) {
    const mods = join(npx, dir, "node_modules");
    try {
      const version = (JSON.parse(d.read(join(mods, "playwright", "package.json")) ?? "{}") as { version?: string }).version;
      const listed = (JSON.parse(d.read(join(mods, "playwright-core", "browsers.json")) ?? "{}") as { browsers?: Array<{ name: string; revision: string }> }).browsers ?? [];
      const rev = listed.find((b) => b.name === "chromium")?.revision;
      if (version && /^\d+\.\d+\.\d+$/.test(version) && rev && browsers.includes(`chromium-${rev}`)) held.push(version);
    } catch { /* a file that is not JSON says nothing */ }
  }
  if (held.includes(pin)) return pin;
  const num = (v: string) => v.split(".").map(Number);
  return held.sort((a, b) => num(b)[0]! - num(a)[0]! || num(b)[1]! - num(a)[1]! || num(b)[2]! - num(a)[2]!)[0] ?? null;
};

/**
 * Playwright MCP is not installed: aws/host/devtools.sh registers it with Claude Code for the host user, version in the arguments, and
 * leaves a registration that is there alone. Read from Claude Code's own file (`~/.claude.json`), so neither `claude` nor the
 * server it would start to check it is run.
 */
const playwrightMcp = async (_pin: string, d: HostToolDeps): Promise<string | null> => {
  const args = (JSON.parse(d.read(join(d.home, ".claude.json")) ?? "{}") as { mcpServers?: Record<string, { args?: unknown }> }).mcpServers?.playwright?.args;
  return (Array.isArray(args) ? args : []).map((x) => /^@playwright\/mcp@(\d+\.\d+\.\d+)$/.exec(String(x))?.[1]).find(Boolean) ?? null;
};

/** How each pin is asked for the version on the host. The one place where the tools differ. */
export const HOST_TOOLS: Array<{ name: string; label: string; installed: (pin: string, d: HostToolDeps) => Promise<string | null> }> = [
  { name: "DOCKER_VERSION", label: "Docker", installed: ask(["/usr/local/lib/docker-rootless/bin/docker", "--version"]) },
  { name: "COMPOSE_VERSION", label: "Docker Compose", installed: ask(["/usr/local/lib/docker/cli-plugins/docker-compose", "version"]) },
  { name: "UV_VERSION", label: "uv", installed: ask(["uv", "--version"]) },
  { name: "GITLEAKS_VERSION", label: "gitleaks", installed: ask(["gitleaks", "version"]) },
  { name: "SAM_VERSION", label: "SAM CLI", installed: ask(["sam", "--version"]) },
  { name: "COSIGN_VERSION", label: "cosign", installed: ask(["cosign", "version"], /GitVersion:\s*v?(\d+\.\d+\.\d+)/) },
  { name: "PLAYWRIGHT_VERSION", label: "Playwright", installed: playwright },
  { name: "PLAYWRIGHT_MCP_VERSION", label: "Playwright MCP", installed: playwrightMcp },
  { name: "GH_STACK_VERSION", label: "gh stack", installed: ask(["gh", "extension", "list"], /github\/gh-stack\s+v?(\d+\.\d+\.\d+)/) },
  { name: "BUN_VERSION", label: "Bun", installed: ask(["bun", "--version"]) },
];

/** The pin of `name` in aws/host/devtools.sh's text, without a leading `v`; null when the line is not there or is not a version. */
export const hostPin = (devtoolsSh: string, name: string): string | null => {
  const v = new RegExp(`^${name}=v?(\\S+)$`, "m").exec(devtoolsSh)?.[1];
  return v && /^\d+(\.\d+)+$/.test(v) ? v : null;
};

/** One row per pinned tool. A tool that cannot be asked, or a pin that cannot be read, is `unreadable`: it is not taken for the same. */
export async function compareHostTools(devtoolsSh: string, d: HostToolDeps): Promise<HostToolRow[]> {
  return Promise.all(HOST_TOOLS.map(async ({ name, label, installed }): Promise<HostToolRow> => {
    const pinned = hostPin(devtoolsSh, name);
    const got = pinned === null ? null : await installed(pinned, d).catch(() => null);
    return { name, label, pinned, installed: got, state: pinned === null || got === null ? "unreadable" : got === pinned ? "same" : "differs" };
  }));
}

const RUN_LIMIT_MS = 20_000;

/** The machine itself: each command gets 20 s, and its row is unreadable past that. */
export const hostToolDeps = (): HostToolDeps => ({
  home: homedir(),
  list: (dir) => (existsSync(dir) ? readdirSync(dir) : []),
  read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
  run: async (argv) => {
    try {
      const p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: RUN_LIMIT_MS });
      // answered at the limit whatever holds the pipes: a child of the command that outlives it keeps them open after the kill
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<null>((done) => (timer = setTimeout(() => (p.kill(), done(null)), RUN_LIMIT_MS + 1000)));
      const ended = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]).then(([out, err, code]) => ({ code, out: out + err }));
      return await Promise.race([ended, late]).finally(() => clearTimeout(timer));
    } catch {
      return null;
    }
  },
});
