import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The work machine's forge login (docs/design/work-machine.md, section 8 item 3 and "Setting a machine up from the screen").
 * The instance makes one read-only deploy key per repository for a machine (`createDeployKeys`) and deletes them again
 * (`deleteDeployKeys`). The work machine keeps its key 0600, points each clone's origin at SSH with that key, and logs its
 * `gh` out (`applyReadOnlyForge`), so GitHub refuses a push or a comment from it. Every command goes through `ForgeDeps`, so the
 * tests use fakes; a private key is never put on a command line and never returned in a message.
 */

export interface CmdResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export interface KeyPair {
  publicKey: string;
  privateKey: string;
}

export interface DeployKey {
  repo: string;
  privateKey: string;
}

export interface ForgeDeps {
  /** `gh <args…>` with an args array (no shell). Never throws: a failure to start is `ok: false`. */
  gh(args: string[]): Promise<CmdResult>;
  /** `git <args…>`. */
  git(args: string[]): Promise<CmdResult>;
  /** A new ed25519 pair with `comment`; null when it cannot be made. The private half never leaves this call except as the result. */
  keygen(comment: string): Promise<KeyPair | null>;
}

/** The result of a step: the label names the step that failed, never a value. */
export type ForgeStep<T = object> = ({ ok: true } & T) | { ok: false; label: string };

/** The title of a machine's deploy keys on every repository: `createDeployKeys` and `deleteDeployKeys` touch these only. */
export const deployKeyTitle = (machine: string) => `switchboard-machine-${machine}`;

export async function runCmd(argv: string[]): Promise<CmdResult> {
  try {
    const p = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { ok: code === 0, stdout, stderr };
  } catch (e) {
    return { ok: false, stdout: "", stderr: String((e as Error).message ?? e) };
  }
}

/** A new ed25519 pair with `ssh-keygen` in a temporary folder that is removed before this answers. */
export async function keygenPair(comment: string, run: (argv: string[]) => Promise<CmdResult> = runCmd): Promise<KeyPair | null> {
  const dir = mkdtempSync(join(tmpdir(), "switchboard.deploykey."));
  try {
    const path = join(dir, "key");
    const made = await run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", comment, "-f", path]);
    if (!made.ok) return null;
    return { publicKey: readFileSync(`${path}.pub`, "utf8").trim(), privateKey: readFileSync(path, "utf8") };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** GitHub answered 404: the repository is gone (deleted or renamed) or this login cannot see it. */
const notFound = (r: CmdResult) => /HTTP 404|Not Found/.test(r.stderr);

/** The ids of the keys of `repo` titled as this machine's (every page); null when the list cannot be read, "gone" on a 404. */
async function keyIdsTitled(deps: Pick<ForgeDeps, "gh">, repo: string, title: string): Promise<number[] | null | "gone"> {
  const r = await deps.gh(["api", "--paginate", "--slurp", `repos/${repo}/keys?per_page=100`]);
  if (!r.ok) return notFound(r) ? "gone" : null;
  let pages: unknown;
  try {
    pages = JSON.parse(r.stdout);
  } catch {
    return null;
  }
  if (!Array.isArray(pages) || !pages.every(Array.isArray)) return null;
  const list = (pages as { id?: unknown; title?: unknown }[][]).flat();
  return list.flatMap((k) => (typeof k?.id === "number" && k.title === title ? [k.id] : []));
}

/**
 * Deletes the keys of `repo` with this machine's title, and no other key. `goneOk`: a 404 (the repository is gone, or a key
 * was deleted meanwhile) counts as done — for taking keys away; making a key needs the repository, so the add does not pass it.
 */
async function deleteKeysTitled(deps: Pick<ForgeDeps, "gh">, repo: string, machine: string, goneOk = false): Promise<ForgeStep<{ gone?: boolean }>> {
  const ids = await keyIdsTitled(deps, repo, deployKeyTitle(machine));
  if (ids === "gone") return goneOk ? { ok: true, gone: true } : { ok: false, label: `deploy key の一覧（${repo}。GitHub が 404）` };
  if (ids === null) return { ok: false, label: `deploy key の一覧（${repo}）` };
  for (const id of ids) {
    const d = await deps.gh(["api", "-X", "DELETE", `repos/${repo}/keys/${id}`]);
    if (!d.ok && !(goneOk && notFound(d))) return { ok: false, label: `deploy key の削除（${repo}）` };
  }
  return { ok: true };
}

/**
 * One read-only deploy key per repository (`read_only=true`, titled as the machine). An old key with the same title is
 * deleted first, so a re-run replaces it. The private half is returned to the caller only, for the bundle.
 */
export async function createDeployKeys(deps: ForgeDeps, machine: string, repos: string[]): Promise<ForgeStep<{ keys: DeployKey[] }>> {
  const title = deployKeyTitle(machine);
  const keys: DeployKey[] = [];
  for (const repo of repos) {
    const old = await deleteKeysTitled(deps, repo, machine);
    if (!old.ok) return old;
    const pair = await deps.keygen(title);
    if (!pair) return { ok: false, label: "ssh-keygen（鍵の組）" };
    const made = await deps.gh(["api", "-X", "POST", `repos/${repo}/keys`, "-f", `title=${title}`, "-f", `key=${pair.publicKey}`, "-F", "read_only=true"]);
    if (!made.ok) return { ok: false, label: `deploy key の作成（${repo}）` };
    keys.push({ repo, privateKey: pair.privateKey });
  }
  return { ok: true, keys };
}

/**
 * Deletes this machine's deploy keys from each repository. A key that is not there is not an error, and neither is a
 * repository GitHub answers 404 for (gone or renamed: nothing is left to delete there); those are listed in `gone`.
 */
export async function deleteDeployKeys(deps: Pick<ForgeDeps, "gh">, machine: string, repos: string[]): Promise<ForgeStep<{ gone: string[] }>> {
  const gone: string[] = [];
  for (const repo of repos) {
    const d = await deleteKeysTitled(deps, repo, machine, true);
    if (!d.ok) return d;
    if (d.gone) gone.push(repo);
  }
  return { ok: true, gone };
}

/**
 * The work machine's side: each key goes to `<home>/work-machine/deploy/<owner>__<name>` (0600), each clone's origin becomes
 * `git@github.com:<owner>/<name>.git` and its `core.sshCommand` uses that key alone, and `gh` is logged out of github.com.
 * ssh checks github.com strictly against `hostKeys` (known_hosts lines, written to `<home>/work-machine/known_hosts`), so a
 * PC that never connected to GitHub over SSH can fetch and is not asked to trust a key.
 * A repository without a key is refused before anything is written. Nothing is printed or returned but labels.
 */
export async function applyReadOnlyForge(input: {
  home: string;
  repos: { repo: string; path: string }[];
  keys: DeployKey[];
  hostKeys: string[];
  git: ForgeDeps["git"];
  gh: ForgeDeps["gh"];
}): Promise<ForgeStep> {
  const keyOf = (repo: string) => input.keys.find((k) => k.repo === repo);
  for (const { repo } of input.repos) if (!keyOf(repo)) return { ok: false, label: `鍵が無い（${repo}）` };

  const dir = join(input.home, "work-machine", "deploy");
  const keyPathOf = (repo: string) => join(dir, repo.replace("/", "__"));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const { repo } of input.repos) {
    const file = keyPathOf(repo);
    const text = keyOf(repo)!.privateKey;
    writeFileSync(file, text.endsWith("\n") ? text : `${text}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
  }
  const knownHosts = join(input.home, "work-machine", "known_hosts");
  writeFileSync(knownHosts, `${input.hostKeys.join("\n")}\n`, { mode: 0o600 });
  chmodSync(knownHosts, 0o600);
  // git runs core.sshCommand through a shell, and ssh splits an -o value on spaces: the path is quoted for both
  const quoted = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

  for (const { repo, path } of input.repos) {
    const origin = await input.git(["-C", path, "remote", "set-url", "origin", `git@github.com:${repo}.git`]);
    if (!origin.ok) return { ok: false, label: `origin（${repo}）` };
    const ssh = await input.git(["-C", path, "config", "core.sshCommand", `ssh -i ${quoted(keyPathOf(repo))} -o IdentitiesOnly=yes -o ${quoted(`UserKnownHostsFile="${knownHosts}"`)} -o StrictHostKeyChecking=yes`]);
    if (!ssh.ok) return { ok: false, label: `core.sshCommand（${repo}）` };
  }

  // the login that could push or comment goes last; a run with no login left is the same as one that logged out
  const out = await input.gh(["auth", "logout", "--hostname", "github.com"]);
  if (!out.ok && !/not logged in/i.test(`${out.stdout}${out.stderr}`)) return { ok: false, label: "gh auth logout" };
  return { ok: true };
}
