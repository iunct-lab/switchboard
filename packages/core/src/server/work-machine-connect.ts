import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isMachineName } from "../machine.ts";
import { isSupervised, restartArgv } from "../selfdev.ts";
import { pairingHashOf, type PickedBundle } from "../work-machine-bundle.ts";
import { applyReadOnlyForge, runCmd, type CmdResult, type ForgeDeps } from "../work-machine-forge.ts";
import type { ServerContext } from "./context.ts";
import { beginRestart } from "./helpers.ts";

/**
 * The PC's side of "インスタンスにつなぐ" (docs/design/work-machine.md, section 10). The PC makes a one-time secret S, keeps it
 * in memory, and sends only H = sha256(S) to the screen (the pair URL). While the instance has S bound (a passkey-logged-in
 * person bound H), the PC asks `POST <instance>/api/work-machines/pickup` with S every few seconds, for 10 minutes at most,
 * and only when it was asked to connect. The answer is the bundle, once; it is written to the PC's 0600 files, the GitHub
 * login is made read-only, and the daemon starts again as a work machine (uplink.json, read at start) once no Task runs. Nothing here logs a
 * value: the messages are labels, and a key never reaches a response, a log line or a note.
 */

/** How often the PC asks for the pickup, and how long it asks before it gives up (the binding lasts as long: PAIRING_MS). */
export const CONNECT_POLL_MS = 5_000;
export const CONNECT_LIMIT_MS = 10 * 60_000;
/** One request's own limit: an instance that is stopped holds a request open, and the poll asks again after it. */
const PICKUP_REQUEST_MS = 30_000;

/** Where GitHub publishes its SSH host keys (no login needed). */
const GITHUB_META_URL = "https://api.github.com/meta";

/** What the PC asks the world for, injectable so the tests run fast and never touch GitHub, git or the real restart. */
export interface WorkMachineConnectDeps {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  pollMs: number;
  limitMs: number;
  gh: ForgeDeps["gh"];
  git: ForgeDeps["git"];
  /** `gh auth status` for github.com: exit 0 means a login is still there. */
  ghStatus: () => Promise<CmdResult>;
  /** Starts the restart that makes this daemon a work machine. False when it could not start now (a Task is running). */
  restart: () => boolean;
}

export type ConnectionState = "none" | "waiting" | "connected" | "failed";

/** What `GET /api/work-machines` shows of the connection. Never a key, the secret or the hash of the secret. */
export interface ConnectionView {
  state: ConnectionState;
  instanceUrl: string | null;
  machine: string | null;
  mark: string | null;
  until: number | null;
  reason: string | null;
}

/** One connect in progress (or the last one that failed). The secret lives here only, and is dropped when the poll ends. */
interface Live {
  state: "waiting" | "failed";
  instanceUrl: string;
  mark: string;
  until: number;
  reason: string | null;
  cancelled: boolean;
  /** The install under way, once the pickup answered: 外れる waits for it, so no clone is changed after it puts them back. */
  installing?: Promise<void>;
  secret: string | null;
}

const lives = new WeakMap<object, Live>();
/** The restart that waits for the Tasks, per daemon. */
const restartWaits = new WeakMap<object, ReturnType<typeof setInterval>>();

type ConnectCtx = Pick<ServerContext, "cfg" | "db" | "opts" | "restarting" | "broadcast" | "performRestart" | "scheduler" | "stopped" | "selfdev">;

const workDirOf = (home: string) => join(home, "work-machine");

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** The instance URL the PC is asked to connect to: its origin only (http or https, no credentials, no path). */
export function parseInstanceUrl(text: string): string | null {
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return null;
  }
  // plain http only to this machine: S goes out and the keys come back on this connection
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.has(u.hostname))) return null;
  if (u.username !== "" || u.password !== "" || (u.pathname !== "/" && u.pathname !== "") || u.search !== "" || u.hash !== "") return null;
  return u.origin;
}

/** The connection as the screen and a Task see it: a machine's `uplink.json` means connected; otherwise the last connect in memory. */
export function connectionView(sc: Pick<ConnectCtx, "cfg">): ConnectionView {
  const none: ConnectionView = { state: "none", instanceUrl: null, machine: null, mark: null, until: null, reason: null };
  const up = readUplinkFile(sc.cfg.home);
  if (up) return { ...none, state: "connected", instanceUrl: up.instanceUrl, machine: up.machine };
  const l = lives.get(sc);
  if (!l) return none;
  return { ...none, state: l.state, instanceUrl: l.instanceUrl, mark: l.mark, until: l.until, reason: l.reason };
}

/** The uplink a connect wrote; null when there is none (or it is not that shape: then the PC is not connected). */
function readUplinkFile(home: string): { machine: string; instanceUrl: string | null } | null {
  const path = join(workDirOf(home), "uplink.json");
  if (!existsSync(path)) return null;
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as { machine?: unknown; instanceUrl?: unknown };
    return isMachineName(v.machine) ? { machine: v.machine, instanceUrl: typeof v.instanceUrl === "string" ? v.instanceUrl : null } : null;
  } catch {
    return null;
  }
}

/**
 * Starts the connect: makes S and the pair URL, and the poll for the pickup in the background. The answer is the pair URL,
 * the mark (the first 8 hex of H as 4-4, which the person compares on the screen) and when the poll gives up.
 */
export function startConnect(sc: ConnectCtx, instanceUrl: string): { pairUrl: string; mark: string; until: number } {
  const deps = connectDepsOf(sc);
  const secret = randomBytes(32).toString("hex");
  const hash = pairingHashOf(secret);
  const l: Live = { state: "waiting", instanceUrl, mark: `${hash.slice(0, 4)}-${hash.slice(4, 8)}`, until: Date.now() + deps.limitMs, reason: null, cancelled: false, secret };
  lives.set(sc, l);
  void pollPickup(sc, deps, l);
  return { pairUrl: `${instanceUrl}/#/work-machines/pair/${hash}`, mark: l.mark, until: l.until };
}

/** The pickup's answer must have this shape; anything else is refused without echoing it. */
function parsePicked(v: unknown): PickedBundle | null {
  const o = v as Partial<PickedBundle> | null;
  if (!o || typeof o !== "object") return null;
  if (!isMachineName(o.machine) || !Array.isArray(o.repos) || !o.repos.every((s) => typeof s === "string")) return null;
  if (typeof o.bucket !== "string" || typeof o.region !== "string" || typeof o.accessKeyId !== "string" || typeof o.secretAccessKey !== "string") return null;
  if (!Array.isArray(o.deployKeys) || !o.deployKeys.every((k) => typeof k?.repo === "string" && typeof k?.privateKey === "string")) return null;
  return o as PickedBundle;
}

/** GitHub's host keys as known_hosts lines, read over HTTPS; null when they cannot be read. */
async function githubHostKeys(deps: Pick<WorkMachineConnectDeps, "fetch">): Promise<string[] | null> {
  const r = await deps.fetch(GITHUB_META_URL, { signal: AbortSignal.timeout(PICKUP_REQUEST_MS) }).catch(() => null);
  if (!r?.ok) return null;
  const meta = (await r.json().catch(() => null)) as { ssh_keys?: unknown } | null;
  if (!Array.isArray(meta?.ssh_keys)) return null;
  const keys = meta.ssh_keys.filter((k): k is string => typeof k === "string" && /^(ssh|ecdsa)-[\w-]+ [A-Za-z0-9+/=]+$/.test(k));
  return keys.length ? keys.map((k) => `github.com ${k}`) : null;
}

/** The poll: 404 (not bound yet, or already picked) and the instance being stopped (502, 504, no answer) are waited through. */
async function pollPickup(sc: ConnectCtx, deps: WorkMachineConnectDeps, l: Live): Promise<void> {
  try {
    // read before the pickup, which hands the keys over only once: a PC that cannot read them leaves the keys on the instance
    const hostKeys = await githubHostKeys(deps);
    if (l.cancelled) return;
    if (!hostKeys) return fail(l, `GitHub の host key を読めない（${GITHUB_META_URL}）`);
    while (!l.cancelled && !sc.stopped) {
      if (Date.now() >= l.until) return fail(l, "10 分たっても受け取れなかった（インスタンスで結ぶ操作が無かった、または期限が切れた）");
      const r = await deps.fetch(`${l.instanceUrl}/api/work-machines/pickup`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: l.secret }),
        signal: AbortSignal.timeout(PICKUP_REQUEST_MS),
      }).catch(() => null);
      if (l.cancelled) return;
      if (r?.status === 200) {
        const bundle = parsePicked(await r.json().catch(() => null));
        if (!bundle) return fail(l, "インスタンスの答えの形が違う");
        l.installing = install(sc, deps, l, bundle, hostKeys);
        return await l.installing;
      }
      if (r && r.status !== 404 && r.status !== 502 && r.status !== 504) return fail(l, `インスタンスが ${r.status} を返した`);
      await new Promise((done) => setTimeout(done, deps.pollMs));
    }
  } finally {
    l.secret = null;
  }
}

/**
 * Writes what the pickup handed over (0600), points the clones at their read-only keys and logs the GitHub login out, checks
 * that no login is left, and only then writes uplink.json (the file that makes the start a send) and starts again. A step that
 * fails, or 外れる pressed meanwhile, puts the clones' origin and core.sshCommand back and removes the folder: the keys do not
 * stay on a PC that is not connected, and no clone is left pointing at a key that is gone.
 */
async function install(sc: ConnectCtx, deps: WorkMachineConnectDeps, l: Live, b: PickedBundle, hostKeys: string[]): Promise<void> {
  const home = sc.cfg.home;
  const dir = workDirOf(home);
  // the clones as they were, kept here too: a 外れる pressed meanwhile has removed the file before this run goes on
  const before: SavedClone[] = [];
  const abort = async (label: string) => {
    await leaveFolder(home, deps, before);
    fail(l, label);
  };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    writeSecretFile(join(dir, "aws-credentials"), `[switchboard-machine]\naws_access_key_id=${b.accessKeyId}\naws_secret_access_key=${b.secretAccessKey}\n`);
    // each clone's origin and core.sshCommand as they were, written before they change (外れる puts them back from this file)
    const clones = clonesOf(sc, b.repos);
    for (const c of clones) {
      const origin = await deps.git(["-C", c.path, "remote", "get-url", "origin"]);
      const ssh = await deps.git(["-C", c.path, "config", "--get", "core.sshCommand"]);
      before.push({ path: c.path, origin: origin.ok ? origin.stdout.trim() : null, sshCommand: ssh.ok ? ssh.stdout.trim() : null });
    }
    writeSecretFile(join(dir, CLONES_FILE), JSON.stringify(before));
    if (l.cancelled) return await abort("");
    const forge = await applyReadOnlyForge({ home, repos: clones, keys: b.deployKeys, hostKeys, git: deps.git, gh: deps.gh });
    if (l.cancelled) return await abort("");
    if (!forge.ok) return await abort(`読むだけの GitHub の設定（${forge.label}）`);
    const status = await deps.ghStatus();
    if (l.cancelled) return await abort("");
    if (status.ok) return await abort("gh がまだ GitHub にログインしている（書ける login を消せなかった）");
    writeSecretFile(join(dir, "uplink.json"), JSON.stringify({ machine: b.machine, bucket: b.bucket, region: b.region, repos: b.repos, instanceUrl: l.instanceUrl, ghLoggedOut: true }));
  } catch (e) {
    return await abort(`作業マシンの設定を書けなかった（${(e as NodeJS.ErrnoException).code ?? "error"}）`);
  }
  lives.delete(sc);
  if (!restartWhenIdle(sc, deps)) sc.scheduler.note(`作業マシン ${b.machine} につながった。動いている Task が空いたら、デーモンを起動し直す（作業マシンとして動くのは起動し直した後）`);
}

/** The clones of this PC that are registered to one of the bundle's repositories (their origin is set to the read-only key). */
function clonesOf(sc: Pick<ConnectCtx, "db">, repos: string[]): { repo: string; path: string }[] {
  const want = new Map(repos.map((r) => [r.toLowerCase(), r]));
  const out: { repo: string; path: string }[] = [];
  for (const ws of sc.db.listWorkspaces()) {
    const source = sc.db.getWorkspaceBacklogSource(ws.id);
    if (source?.service !== "github") continue;
    const repo = want.get(source.repository.toLowerCase());
    if (repo && existsSync(ws.path)) out.push({ repo, path: ws.path });
  }
  return out;
}

/** A clone's origin and core.sshCommand before the connect changed them (null: there was none). */
interface SavedClone {
  path: string;
  origin: string | null;
  sshCommand: string | null;
}
const CLONES_FILE = "clones-before.json";

/** The clones the connect changed, from its file in the folder (none when there is no file). */
function savedClones(dir: string): SavedClone[] {
  try {
    const v = JSON.parse(readFileSync(join(dir, CLONES_FILE), "utf8")) as unknown;
    return Array.isArray(v) ? v.filter((c): c is SavedClone => typeof c?.path === "string") : [];
  } catch {
    return [];
  }
}

/**
 * Puts each clone's origin and core.sshCommand back as the connect found them, then removes the folder (the keys with it).
 * A clone that cannot be put back is left as it is; the folder goes all the same.
 */
async function leaveFolder(home: string, deps: Pick<WorkMachineConnectDeps, "git">, known?: SavedClone[]): Promise<void> {
  const dir = workDirOf(home);
  const saved = known ?? savedClones(dir);
  for (const c of saved) {
    if (!existsSync(c.path)) continue;
    if (c.origin) await deps.git(["-C", c.path, "remote", "set-url", "origin", c.origin]);
    await deps.git(c.sshCommand ? ["-C", c.path, "config", "core.sshCommand", c.sshCommand] : ["-C", c.path, "config", "--unset", "core.sshCommand"]);
  }
  rmSync(dir, { recursive: true, force: true });
}

/** A file that holds a secret: created 0600, and kept 0600 when it existed. */
function writeSecretFile(path: string, text: string): void {
  writeFileSync(path, text, { mode: 0o600 });
  chmodSync(path, 0o600);
}

/** The connect ends without a machine: the reason is a label (never a value), and the secret is dropped. */
function fail(l: Live, reason: string): void {
  if (l.cancelled) return;
  l.state = "failed";
  l.reason = reason;
  l.secret = null;
}

/**
 * Leaves the work machine: the clones' origin and core.sshCommand go back as the connect found them, the folder goes (the
 * keys with it) and the daemon starts again alone. The GitHub login is not brought back: a PC that leaves keeps no login
 * from the connect (log in again with `gh auth login` to write from it).
 */
export async function disconnect(sc: ConnectCtx): Promise<{ state: "none" }> {
  // a restart that waits from before must not come before the clones are back and the keys gone; this asks for its own below
  clearInterval(restartWaits.get(sc));
  restartWaits.delete(sc);
  const l = lives.get(sc);
  lives.delete(sc);
  if (l) {
    l.cancelled = true;
    await l.installing?.catch(() => undefined); // it puts the clones back itself when it sees the cancel
  }
  await leaveFolder(sc.cfg.home, connectDepsOf(sc));
  if (!restartWhenIdle(sc, connectDepsOf(sc))) sc.scheduler.note("作業マシンの外れた状態に戻すため、デーモンを起動し直す。動いている Task が空いたら起動し直す");
  return { state: "none" };
}

/**
 * Restarts now, or else asks again every `pollMs` until it can, and restarts once. False when it did not restart now. One
 * wait per daemon: an ask while one waits joins it. It holds no new starts, and does not restart while a connect waits for
 * its pickup (the one-time secret is in memory only).
 */
function restartWhenIdle(sc: ConnectCtx, deps: Pick<WorkMachineConnectDeps, "restart" | "pollMs">): boolean {
  if (restartWaits.has(sc)) return false;
  if (deps.restart()) return true;
  const timer = setInterval(() => {
    if (!sc.stopped && (lives.get(sc)?.state === "waiting" || !deps.restart())) return;
    clearInterval(timer);
    restartWaits.delete(sc);
  }, deps.pollMs);
  restartWaits.set(sc, timer);
  return false;
}

/** A restart the daemon starts itself, as `POST /api/daemon/restart` does without force; false while a Task runs or it restarts. */
function restartNow(sc: ConnectCtx): boolean {
  if (sc.restarting || sc.db.listWorkingTasks("gate").length > 0 || sc.selfdev.isRunning()) return false;
  let argv: string[];
  try {
    argv = restartArgv();
  } catch {
    return false;
  }
  beginRestart(sc, argv, isSupervised(), false);
  return true;
}

/** The defaults, with the tests' overrides from StartServerOptions.workMachineConnect over them. */
export function connectDepsOf(sc: ConnectCtx): WorkMachineConnectDeps {
  return {
    fetch: (url, init) => fetch(url, init),
    pollMs: CONNECT_POLL_MS,
    limitMs: CONNECT_LIMIT_MS,
    gh: (args) => runCmd(["gh", ...args]),
    git: (args) => runCmd(["git", ...args]),
    ghStatus: () => runCmd(["gh", "auth", "status", "--hostname", "github.com"]),
    restart: () => restartNow(sc),
    ...sc.opts.workMachineConnect,
  };
}
