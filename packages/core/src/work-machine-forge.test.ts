// test-reads: none
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyReadOnlyForge, createDeployKeys, deleteDeployKeys, keygenPair, runCmd, type CmdResult, type ForgeDeps } from "./work-machine-forge.ts";

// Fake values only: a key pair shaped like one and not a key. The private half must never reach a command line or a result.
const FAKE_PRIVATE = "-----BEGIN FAKE TEST KEY-----\nfake-private-key-not-a-credential\n-----END FAKE TEST KEY-----\n";
const HOST_KEYS = ["github.com ssh-ed25519 FAKEHOSTKEY"];
const FAKE_PUBLIC = "ssh-ed25519 FAKEPUBLICKEY switchboard-machine-pc1";

const ok = (stdout = ""): CmdResult => ({ ok: true, stdout, stderr: "" });
const fail = (stderr = ""): CmdResult => ({ ok: false, stdout: "", stderr });

/** `gh` fakes: `listed` is what the key list answers; `answer` decides a write (POST / DELETE). Every call is recorded. */
function ghFake(opts: { listed?: { id: number; title: string }[]; answer?: (args: string[]) => CmdResult | undefined } = {}) {
  const calls: string[][] = [];
  const gh = async (args: string[]) => {
    calls.push(args);
    if (opts.answer) {
      const a = opts.answer(args);
      if (a) return a;
    }
    if (args.includes("-X")) return ok();
    return ok(JSON.stringify([opts.listed ?? []])); // --paginate --slurp: one array per page
  };
  return { gh, calls };
}

function deps(gh: ForgeDeps["gh"], git: ForgeDeps["git"] = async () => ok()): ForgeDeps {
  return { gh, git, keygen: async (comment) => ({ publicKey: `ssh-ed25519 FAKEPUBLICKEY ${comment}`, privateKey: FAKE_PRIVATE }) };
}

describe("createDeployKeys: one read-only key per repository", () => {
  test("the POST carries the machine's title, the public half and read_only=true, and the private half is only in the result", async () => {
    const g = ghFake();
    const r = await createDeployKeys(deps(g.gh), "pc1", ["owner/app", "owner/tools"]);
    expect(r).toEqual({ ok: true, keys: [{ repo: "owner/app", privateKey: FAKE_PRIVATE }, { repo: "owner/tools", privateKey: FAKE_PRIVATE }] });
    const posts = g.calls.filter((a) => a.includes("POST"));
    expect(posts).toEqual([
      ["api", "-X", "POST", "repos/owner/app/keys", "-f", "title=switchboard-machine-pc1", "-f", `key=${FAKE_PUBLIC}`, "-F", "read_only=true"],
      ["api", "-X", "POST", "repos/owner/tools/keys", "-f", "title=switchboard-machine-pc1", "-f", `key=${FAKE_PUBLIC}`, "-F", "read_only=true"],
    ]);
    // the private half is on no command line
    expect(g.calls.flat().join("\n")).not.toContain("FAKE TEST KEY");
  });

  test("an old key with the same title is deleted first; a key with another title is left alone", async () => {
    const g = ghFake({ listed: [{ id: 7, title: "switchboard-machine-pc1" }, { id: 8, title: "someone-else" }] });
    const r = await createDeployKeys(deps(g.gh), "pc1", ["owner/app"]);
    expect(r.ok).toBe(true);
    const dels = g.calls.filter((a) => a.includes("DELETE")).map((a) => a.join(" "));
    expect(dels).toEqual(["api -X DELETE repos/owner/app/keys/7"]);
    const del = g.calls.findIndex((a) => a.includes("DELETE"));
    const post = g.calls.findIndex((a) => a.includes("POST"));
    expect(del).toBeLessThan(post);
  });

  test("a key the forge refuses stops the run with a label that names the repository and no key", async () => {
    const g = ghFake({ answer: (a) => (a.includes("POST") ? fail("HTTP 422 Key is invalid " + FAKE_PRIVATE) : undefined) });
    const r = await createDeployKeys(deps(g.gh), "pc1", ["owner/app", "owner/tools"]);
    expect(r).toEqual({ ok: false, label: "deploy key の作成（owner/app）" });
    expect(JSON.stringify(r)).not.toContain("FAKE TEST KEY");
    expect(g.calls.some((a) => a.includes("repos/owner/tools/keys"))).toBe(false);
  });

  test("a key list that cannot be read stops the run before any key is made", async () => {
    const g = ghFake({ answer: (a) => (a.includes("POST") || a.includes("DELETE") ? undefined : fail("HTTP 403")) });
    const r = await createDeployKeys(deps(g.gh), "pc1", ["owner/app"]);
    expect(r).toEqual({ ok: false, label: "deploy key の一覧（owner/app）" });
    expect(g.calls.some((a) => a.includes("POST"))).toBe(false);
  });
});

describe("deleteDeployKeys: only the keys with this machine's title", () => {
  test("each repository's key with the title is deleted by id, the others are kept", async () => {
    const g = ghFake({ listed: [{ id: 21, title: "switchboard-machine-pc1" }, { id: 22, title: "switchboard-machine-pc2" }, { id: 23, title: "ci" }] });
    const r = await deleteDeployKeys(deps(g.gh), "pc1", ["owner/app", "owner/tools"]);
    expect(r).toEqual({ ok: true, gone: [] });
    expect(g.calls.filter((a) => a.includes("DELETE")).map((a) => a.join(" "))).toEqual([
      "api -X DELETE repos/owner/app/keys/21",
      "api -X DELETE repos/owner/tools/keys/21",
    ]);
  });

  test("a machine with no keys on the repositories is not an error", async () => {
    const g = ghFake({ listed: [] });
    expect(await deleteDeployKeys(deps(g.gh), "pc1", ["owner/app"])).toEqual({ ok: true, gone: [] });
    expect(g.calls.some((a) => a.includes("DELETE"))).toBe(false);
  });

  test("a repository GitHub answers 404 for (gone or renamed) has nothing left to delete: done, and named in gone", async () => {
    const gh = async (args: string[]) => (args.join(" ").includes("repos/owner/gone/") ? { ok: false, stdout: "", stderr: "gh: Not Found (HTTP 404)" } : ok(JSON.stringify([[]])));
    expect(await deleteDeployKeys(deps(gh), "pc1", ["owner/gone", "owner/app"])).toEqual({ ok: true, gone: ["owner/gone"] });
  });

  test("another failure to read the list (not a 404) stops the removal", async () => {
    const gh = async () => ({ ok: false, stdout: "", stderr: "gh: Forbidden (HTTP 403)" });
    expect((await deleteDeployKeys(deps(gh), "pc1", ["owner/app"])).ok).toBe(false);
  });

  test("every page of the key list is read: this machine's key on the second page is deleted too", async () => {
    const calls: string[] = [];
    const gh = async (args: string[]) => {
      calls.push(args.join(" "));
      return ok(args.includes("-X") ? "" : JSON.stringify([[{ id: 1, title: "ci" }], [{ id: 2, title: "switchboard-machine-pc1" }]]));
    };
    await deleteDeployKeys(deps(gh), "pc1", ["owner/app"]);
    expect(calls[0]).toContain("--paginate --slurp");
    expect(calls).toContain("api -X DELETE repos/owner/app/keys/2");
  });

  test("the add does not take a 404 as done: a key cannot be made on a repository it cannot see", async () => {
    const gh = async () => ({ ok: false, stdout: "", stderr: "gh: Not Found (HTTP 404)" });
    expect((await createDeployKeys(deps(gh), "pc1", ["owner/gone"])).ok).toBe(false);
  });
});

describe("keygenPair: the pair is made in a folder that is removed before the answer", () => {
  test("the folder is gone after the answer, and the pair is what ssh-keygen wrote", async () => {
    let made = "";
    const run = async (argv: string[]): Promise<CmdResult> => {
      expect(argv.slice(0, 3)).toEqual(["ssh-keygen", "-q", "-t"]);
      // no passphrase on the command line: `-N` takes an empty value as its own argument
      expect(argv[argv.indexOf("-N") + 1]).toBe("");
      const path = argv[argv.indexOf("-f") + 1]!;
      made = path;
      // a fake, not a key: it writes into the folder the function made
      await Bun.write(path, FAKE_PRIVATE);
      await Bun.write(`${path}.pub`, `${FAKE_PUBLIC}\n`);
      return ok();
    };
    const pair = await keygenPair("switchboard-machine-pc1", run);
    expect(pair).toEqual({ publicKey: FAKE_PUBLIC, privateKey: FAKE_PRIVATE });
    expect(existsSync(made)).toBe(false);
  });

  test("a failed ssh-keygen gives null", async () => {
    expect(await keygenPair("x", async () => fail("no"))).toBeNull();
  });
});

describe("applyReadOnlyForge: the work machine's side, in a real clone", () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), "switchboard.t7559.forge."));
    const home = join(root, "home");
    const clone = join(root, "app");
    return { root, home, clone };
  }

  test("the key is 0600, the origin is SSH, core.sshCommand uses that key and GitHub's host keys alone, and gh is logged out", async () => {
    const { root, home, clone } = setup();
    try {
      expect((await runCmd(["git", "init", "-q", clone])).ok).toBe(true);
      expect((await runCmd(["git", "-C", clone, "remote", "add", "origin", "https://github.com/owner/app.git"])).ok).toBe(true);
      const g = ghFake();
      const git = (args: string[]) => runCmd(["git", ...args]);
      const r = await applyReadOnlyForge({ home, repos: [{ repo: "owner/app", path: clone }], keys: [{ repo: "owner/app", privateKey: FAKE_PRIVATE }], hostKeys: HOST_KEYS, git, gh: g.gh });
      expect(r).toEqual({ ok: true });

      const keyFile = join(home, "work-machine", "deploy", "owner__app");
      expect(readFileSync(keyFile, "utf8")).toBe(FAKE_PRIVATE);
      expect(statSync(keyFile).mode & 0o777).toBe(0o600);

      const origin = await runCmd(["git", "-C", clone, "remote", "get-url", "origin"]);
      expect(origin.stdout.trim()).toBe("git@github.com:owner/app.git");
      const ssh = await runCmd(["git", "-C", clone, "config", "--get", "core.sshCommand"]);
      const hostsFile = join(home, "work-machine", "known_hosts");
      expect(readFileSync(hostsFile, "utf8")).toBe(`${HOST_KEYS[0]}\n`);
      expect(statSync(hostsFile).mode & 0o777).toBe(0o600);
      expect(ssh.stdout.trim()).toBe(`ssh -i '${keyFile}' -o IdentitiesOnly=yes -o 'UserKnownHostsFile="${hostsFile}"' -o StrictHostKeyChecking=yes`);

      expect(g.calls).toEqual([["auth", "logout", "--hostname", "github.com"]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a repository without a key is refused before anything is written, and gh is not logged out", async () => {
    const { root, home, clone } = setup();
    try {
      const g = ghFake();
      const git = async () => ok();
      const r = await applyReadOnlyForge({ home, repos: [{ repo: "owner/app", path: clone }], keys: [], hostKeys: HOST_KEYS, git, gh: g.gh });
      expect(r).toEqual({ ok: false, label: "鍵が無い（owner/app）" });
      expect(existsSync(join(home, "work-machine"))).toBe(false);
      expect(g.calls.length).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("a gh that is already logged out counts as done; another logout failure is a failure", async () => {
    const { root, home, clone } = setup();
    try {
      const keys = [{ repo: "owner/app", privateKey: FAKE_PRIVATE }];
      const repos = [{ repo: "owner/app", path: clone }];
      const already = ghFake({ answer: (a) => (a.includes("logout") ? fail("not logged in to github.com") : undefined) });
      expect(await applyReadOnlyForge({ home, repos, keys, hostKeys: HOST_KEYS, git: async () => ok(), gh: already.gh })).toEqual({ ok: true });
      const broken = ghFake({ answer: (a) => (a.includes("logout") ? fail("HTTP 500") : undefined) });
      expect(await applyReadOnlyForge({ home, repos, keys, hostKeys: HOST_KEYS, git: async () => ok(), gh: broken.gh })).toEqual({ ok: false, label: "gh auth logout" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
