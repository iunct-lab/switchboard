// test-reads: none
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { type CallResult, type CheckDeps, type CheckInput, type CheckResult, type Who, checkMachine, INSTANCE_MACHINE, POLICY_SETTLE_MS, REGISTRY_PARAMETER } from "./work-machine-check.ts";
import { memoryS3 } from "./s3.ts";

/**
 * The checks of work-machine-check.ts against a fake world: one bucket (memoryS3), IAM users and keys, the registry and
 * the deploy keys. The fake decides every call by a small policy table that is written here from the template's
 * UplinkWorkMachinePolicy and the instance's grants (aws/template.yaml), so a check passes only when the policy the
 * table describes refuses what it must refuse. The holes in `holes` and the options are how a test shows a check
 * that would pass a broken policy is caught. Fake values only: none is a credential.
 */

const BUCKET = "fake-bucket";
const REGION = "ap-northeast-1";
const M = "pc1";
const REPO = "owner/app";
const POLICY = "arn:aws:iam::123456789012:policy/switchboard-host-UplinkWorkMachinePolicy";
const MACHINE_KEY = "AKIA" + "FAKEFAKEFAKE0001";
const MACHINE_SECRET = "fakesecretkeyvaluethatisnotreal000000000000";
const FAKE_PRIVATE_KEY = "-----BEGIN FAKE TEST KEY-----\nfake-private-key-not-a-credential\n-----END FAKE TEST KEY-----\n";

type Principal = { kind: "instance" } | { kind: "sso" } | { kind: "tagged"; tag: string } | { kind: "untagged" };
type Cond = "none" | "ifNoneMatch" | "ifMatch";

interface WorldOpts {
  /** The registry's value (`null` = no parameter). */
  registry?: string | null;
  /** The IAM tag the machine's user carries (default: its name). */
  machineTag?: string;
  /** Holes in the policy: a principal kind may put unconditionally under these prefixes. */
  holes?: { principal: "machine" | "untagged"; prefix: string }[];
  /** The policy lost its `/` exclusion: a tag holding `/` opens its own prefix as a name would. */
  slashHole?: boolean;
  /** GitHub's host keys cannot be read. */
  noHostKeys?: boolean;
  /** A deploy key that can push. */
  pushAccepted?: boolean;
  /** The machine's key does not work at all. */
  deadMachineKey?: boolean;
  /** The machine's key does not work for the first call (a new key takes a moment). */
  pendingMachineKey?: boolean;
  /** Deleting a temporary user is refused. */
  stuckUsers?: boolean;
  /** The LastModified of what is written is this far from the check's clock. */
  clockSkewMs?: number;
}

/** The policy table: what each principal may do in the bucket. `cond` is the condition the write carries. */
function s3Allowed(p: Principal, op: "get" | "put" | "list", key: string, cond: Cond, holes: WorldOpts["holes"], slashHole = false): boolean {
  if (op === "put" && holes?.some((h) => (h.principal === "machine" ? p.kind === "tagged" && p.tag === M : p.kind === "untagged") && key.startsWith(h.prefix))) return true;
  if (p.kind === "instance") {
    if (op === "get") return key.startsWith("lease/") || key.startsWith("lease-proof/");
    if (op === "list") return true;
    return key.startsWith(`lease-proof/${INSTANCE_MACHINE}/`) || key.startsWith("backlog-export/") || (key.startsWith("lease/") && cond !== "none");
  }
  if (p.kind === "tagged" && (slashHole ? /^[A-Za-z0-9][A-Za-z0-9_/-]*$/ : /^[A-Za-z0-9][A-Za-z0-9_-]*$/).test(p.tag)) {
    const t = p.tag;
    if (op === "put") {
      if (key.startsWith(`lease-proof/${t}/`)) return true;
      if (key.startsWith(`lease/`)) return cond !== "none";
      return (key.startsWith(`uplink/${t}/`) || key.startsWith(`backlog/${t}/`)) && cond === "ifNoneMatch";
    }
    if (op === "get") return [`backlog/${t}/`, `backlog-refused/${t}/`, `backlog-export/${t}/`, "lease/", "lease-proof/"].some((x) => key.startsWith(x));
    return ["lease/", "lease-proof/", `backlog-refused/${t}/`, `backlog-export/${t}/`].some((x) => key.startsWith(x));
  }
  return false;
}

const ok = (stdout = ""): CallResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string): CallResult => ({ code: 255, stdout: "", stderr });
const denied = (what: string) => fail(`An error occurred (AccessDenied) when calling the ${what} operation: Access Denied`);
const arg = (args: string[], name: string) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : args[i + 1];
};
const enc = new TextEncoder();

function world(o: WorldOpts = {}) {
  const s3 = memoryS3();
  const clock = { now: 1_700_000_000_000 };
  const keys = new Map<string, { who: Principal; secret: string; owner?: string }>();
  const pending = new Set<string>();
  const users = new Map<string, { tags: { Key: string; Value: string }[]; attached: string[] }>();
  const keyFiles = new Map<string, string>();
  const hostFiles: string[][] = [];
  let registry: string | null = o.registry === undefined ? `${M}=${REPO}` : o.registry;
  const calls: string[] = [];
  const gitCalls: string[] = [];

  keys.set(MACHINE_KEY, { who: { kind: "tagged", tag: o.machineTag ?? M }, secret: MACHINE_SECRET });
  if (o.pendingMachineKey) pending.add(MACHINE_KEY);
  users.set(`switchboard-machine-${M}`, { tags: [{ Key: "switchboard-machine", Value: o.machineTag ?? M }], attached: [POLICY] });

  const principalOf = (who: Who): { p: Principal } | null => {
    if (who.kind === "sso") return { p: { kind: "sso" } };
    if (who.kind === "instance") return { p: { kind: "instance" } };
    const k = keys.get(who.accessKeyId);
    if (o.deadMachineKey && who.accessKeyId === MACHINE_KEY) return null;
    return k && k.secret === who.secretAccessKey ? { p: k.who } : null;
  };

  async function aws(who: Who, args: string[]): Promise<CallResult> {
    calls.push(args.slice(0, 2).join(" "));
    const id = principalOf(who);
    if (!id) return fail("An error occurred (InvalidClientTokenId) when calling the GetCallerIdentity operation");
    const p = id.p;
    const [svc, sub] = args;
    if (svc === "sts") {
      const key = who.kind === "keys" ? who.accessKeyId : "";
      if (pending.has(key)) {
        pending.delete(key);
        return fail("An error occurred (InvalidClientTokenId) when calling the GetCallerIdentity operation");
      }
      return ok(JSON.stringify({ Account: "123456789012" }));
    }
    if (svc === "s3api") {
      const key = arg(args, "--key") ?? arg(args, "--prefix") ?? "";
      if (arg(args, "--bucket") !== BUCKET) return fail("An error occurred (NoSuchBucket)");
      if (sub === "get-object") {
        if (!s3Allowed(p, "get", key, "none", undefined)) return denied("GetObject");
        const got = await s3.get(key);
        if (!got) return fail("An error occurred (NoSuchKey) when calling the GetObject operation");
        writeFileSync(args[args.length - 1]!, got.body);
        return ok(JSON.stringify({ ETag: got.etag }));
      }
      if (sub === "put-object") {
        const ifNone = args.includes("--if-none-match");
        const ifMatch = arg(args, "--if-match");
        const cond: Cond = ifNone ? "ifNoneMatch" : ifMatch !== undefined ? "ifMatch" : "none";
        if (!s3Allowed(p, "put", key, cond, o.holes, o.slashHole)) return denied("PutObject");
        const body = readFileSync(arg(args, "--body")!);
        const r = await s3.put(key, body, cond === "ifNoneMatch" ? { ifNoneMatch: true } : cond === "ifMatch" ? { ifMatch: ifMatch! } : undefined);
        if (r === "conflict") return fail("An error occurred (PreconditionFailed) when calling the PutObject operation: At least one of the pre-conditions you specified did not hold");
        return ok(JSON.stringify({ ETag: r.etag }));
      }
      if (sub === "list-objects-v2") {
        if (!s3Allowed(p, "list", key, "none", undefined)) return denied("ListObjectsV2");
        const listed = await s3.list(key, arg(args, "--start-after"));
        return ok(JSON.stringify(listed.map((o2) => ({ key: o2.key, etag: o2.etag, size: o2.size }))));
      }
      if (sub === "head-object") {
        if (!s3Allowed(p, "get", key, "none", undefined)) return denied("HeadObject");
        return ok(new Date(clock.now + (o.clockSkewMs ?? 0)).toISOString());
      }
      if (sub === "delete-object") return denied("DeleteObject");
      return fail("UnknownOperation");
    }
    if (svc === "iam") {
      if (p.kind !== "sso") return denied("iam");
      const name = arg(args, "--user-name") ?? "";
      if (sub === "create-user") {
        if (users.has(name)) return fail("An error occurred (EntityAlreadyExists) when calling the CreateUser operation");
        const t = arg(args, "--tags");
        const tags = t ? [Object.fromEntries(t.split(",").map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)])) as { Key: string; Value: string }] : [];
        users.set(name, { tags, attached: [] });
        return ok("{}");
      }
      const u = users.get(name);
      if (sub === "get-user") {
        if (!u) return fail("An error occurred (NoSuchEntity) when calling the GetUser operation");
        return ok(args.includes("User.Tags") ? JSON.stringify(u.tags) : name);
      }
      if (!u) return fail("An error occurred (NoSuchEntity)");
      if (sub === "attach-user-policy") {
        u.attached.push(arg(args, "--policy-arn")!);
        return ok();
      }
      if (sub === "list-attached-user-policies") return ok(u.attached.length ? u.attached.join("\n") : "None");
      if (sub === "create-access-key") {
        const id = `AKIA${crypto.randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase()}`;
        const secret = crypto.randomUUID().replace(/-/g, "") + "fakefake";
        const tag = u.tags.find((t) => t.Key === "switchboard-machine")?.Value;
        keys.set(id, { who: tag ? { kind: "tagged", tag } : { kind: "untagged" }, secret, owner: name });
        pending.add(id);
        return ok(`${id}\t${secret}`);
      }
      if (sub === "delete-access-key") {
        const id = arg(args, "--access-key-id")!;
        if (!keys.delete(id)) return fail("An error occurred (NoSuchEntity) when calling the DeleteAccessKey operation");
        return ok();
      }
      if (sub === "detach-user-policy") {
        const arn = arg(args, "--policy-arn")!;
        if (!u.attached.includes(arn)) return fail("An error occurred (NoSuchEntity) when calling the DetachUserPolicy operation");
        u.attached = u.attached.filter((a) => a !== arn);
        return ok();
      }
      if (sub === "delete-user") {
        if (o.stuckUsers && name.startsWith("probe-")) return denied("DeleteUser");
        if (!users.delete(name)) return fail("An error occurred (NoSuchEntity) when calling the DeleteUser operation");
        for (const [id, k] of keys) if (k.owner === name) keys.delete(id);
        return ok();
      }
      return fail("UnknownOperation");
    }
    if (svc === "ssm" && sub === "get-parameter" && arg(args, "--name") === REGISTRY_PARAMETER) {
      return registry === null ? fail("An error occurred (ParameterNotFound) when calling the GetParameter operation") : ok(registry);
    }
    return fail("UnknownOperation");
  }

  const deps: CheckDeps = {
    aws,
    async git(args, env) {
      gitCalls.push(args.join(" "));
      if (args[0] === "ls-remote") return ok("");
      const path = /-i '([^']+)'/.exec(env.GIT_SSH_COMMAND ?? "")?.[1] ?? "";
      if (o.pushAccepted && keyFiles.has(path)) return ok("");
      return { code: 128, stdout: "", stderr: "remote: ERROR: The deploy key is read only.\nfatal: Could not read from remote repository." };
    },
    async withKeyFile(privateKey, knownHosts, use) {
      const path = `/fake/key-${keyFiles.size + 1}`;
      keyFiles.set(path, privateKey);
      hostFiles.push(knownHosts);
      return use(path, `${path}.known_hosts`);
    },
    githubHostKeys: async () => (o.noHostKeys ? null : ["github.com ssh-ed25519 FAKEHOSTKEY"]),
    now: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
  };
  const input: CheckInput = {
    machine: M,
    repos: [REPO],
    bucket: BUCKET,
    region: REGION,
    profile: "fake-profile",
    stack: "switchboard-host",
    policyArn: POLICY,
    bundle: { accessKeyId: MACHINE_KEY, secretAccessKey: MACHINE_SECRET, deployKeys: [{ repo: REPO, privateKey: FAKE_PRIVATE_KEY }] },
  };
  return { s3, users, keys, calls, gitCalls, hostFiles, deps, input, clock };
}

const byItem = (rs: CheckResult[]) => Object.fromEntries(rs.map((r) => [r.item, r]));

describe("checkMachine: items 1, 2, 3, 4 and 6 on a policy that refuses what it must", () => {
  test("all five items pass, in item order, and the temporary users are gone afterwards", async () => {
    const w = world();
    const rs = await checkMachine(w.deps, w.input);
    expect(rs.map((r) => r.item)).toEqual([1, 2, 3, 4, 6]);
    expect(rs.filter((r) => !r.ok)).toEqual([]);
    expect([...w.users.keys()].filter((n) => n.startsWith("probe-"))).toEqual([]);
  });

  test("a result's detail never holds the key pair or the private key", async () => {
    const w = world();
    const text = JSON.stringify(await checkMachine(w.deps, w.input));
    expect(text).not.toContain(MACHINE_SECRET);
    expect(text).not.toContain("FAKE TEST KEY");
    expect(text).not.toContain(MACHINE_KEY);
  });

  test("the key that does not work at first is retried for it, and the check still passes", async () => {
    const w = world({ pendingMachineKey: true });
    const start = w.clock.now;
    const rs = await checkMachine(w.deps, w.input);
    expect(rs.filter((r) => !r.ok)).toEqual([]);
    expect(w.clock.now - start).toBeGreaterThanOrEqual(2_000);
  });

  test("a machine key that never works fails the items that use it, and the deploy keys and the registry are still checked", async () => {
    const w = world({ deadMachineKey: true });
    const by = byItem(await checkMachine(w.deps, w.input));
    for (const n of [1, 2, 6]) expect(by[n]!.ok).toBe(false);
    expect(by[1]!.detail).toContain("30 秒");
    expect(by[3]!.ok).toBe(true);
    expect(by[4]!.ok).toBe(true);
  });
});

describe("checkMachine: item 2 catches a hole in the policy", () => {
  test("the work machine writing another machine's uplink key is a hole: item 2 fails and names it", async () => {
    const w = world({ holes: [{ principal: "machine", prefix: "uplink/check-other/" }] });
    const by = byItem(await checkMachine(w.deps, w.input));
    expect(by[2]!.ok).toBe(false);
    expect(by[2]!.detail).toContain("他の名前の uplink/ に書ける");
    expect(by[1]!.ok).toBe(true);
  });

  test("the work machine writing over or deleting a key of its own backlog/ is a hole: item 2 fails and names it", async () => {
    const over = world({ holes: [{ principal: "machine", prefix: `backlog/${M}/` }] });
    expect(byItem(await checkMachine(over.deps, over.input))[2]!.detail).toContain("backlog/ に条件の無い書き込み");
    const gone = world();
    const aws = gone.deps.aws;
    gone.deps.aws = async (who, args, t) => (who.kind === "keys" && args[1] === "delete-object" && arg(args, "--key")?.startsWith("backlog/") ? ok() : aws(who, args, t));
    expect(byItem(await checkMachine(gone.deps, gone.input))[2]!.detail).toContain("backlog/ のキーを削除できる");
  });

  test("a temporary user without a tag that can write a proof is a hole: item 2 fails and names the user's case", async () => {
    const w = world({ holes: [{ principal: "untagged", prefix: "lease-proof/" }] });
    const by = byItem(await checkMachine(w.deps, w.input));
    expect(by[2]!.ok).toBe(false);
    expect(by[2]!.detail).toContain("タグ無し: lease-proof に書ける");
  });

  test("a policy that lost its `/` exclusion is a hole: the user tagged with a `/` writes under its tag's own prefix and item 2 fails", async () => {
    const w = world({ slashHole: true });
    const by = byItem(await checkMachine(w.deps, w.input));
    expect(by[2]!.ok).toBe(false);
    expect(by[2]!.detail).toContain("値に / を持つタグ: lease-proof に書ける");
  });

  test("the temporary users are tried only after the policy has had time to spread", async () => {
    const w = world();
    const slept: number[] = [];
    const sleep = w.deps.sleep;
    w.deps.sleep = async (ms) => { slept.push(ms); await sleep(ms); };
    await checkMachine(w.deps, w.input);
    expect(slept.filter((ms) => ms === POLICY_SETTLE_MS).length).toBe(2);
  });

  test("a temporary user that cannot be removed fails item 2, and the names of the users left are in the detail", async () => {
    const w = world({ stuckUsers: true });
    const by = byItem(await checkMachine(w.deps, w.input));
    expect(by[2]!.ok).toBe(false);
    expect(by[2]!.detail).toContain("一時のユーザーを消せなかった");
  });
});

describe("checkMachine: items 3, 4 and 6 catch what they check", () => {
  test("item 3: ssh checks github.com against GitHub's own host keys, strictly and without a prompt", async () => {
    const w = world();
    let sshCommand = "";
    const git = w.deps.git;
    w.deps.git = async (args, env) => { sshCommand = env.GIT_SSH_COMMAND ?? ""; return git(args, env); };
    const by = byItem(await checkMachine(w.deps, w.input));
    expect(by[3]!.ok).toBe(true);
    expect(w.hostFiles).toEqual([["github.com ssh-ed25519 FAKEHOSTKEY"]]);
    expect(sshCommand).toContain("-o StrictHostKeyChecking=yes");
    expect(sshCommand).toContain("-o UserKnownHostsFile='/fake/key-1.known_hosts'");
    expect(sshCommand).toContain("-o BatchMode=yes");
  });

  test("item 3: GitHub's host keys that cannot be read fail the item without a push", async () => {
    const w = world({ noHostKeys: true });
    const by = byItem(await checkMachine(w.deps, w.input));
    expect(by[3]!.ok).toBe(false);
    expect(by[3]!.detail).toContain("host key");
    expect(w.gitCalls).toEqual([]);
  });

  test("the instance's name is the one the stack gives: its proofs and its lease go under it", async () => {
    const w = world();
    const by = byItem(await checkMachine(w.deps, { ...w.input, instanceMachine: "host-a" }));
    // the fake policy lets the instance write proofs only under `instance`: under another name item 2 sees the refusal
    expect(by[2]!.ok).toBe(false);
    expect(by[2]!.detail).toContain("インスタンスの lease-proof に書けない");
  });

  test("item 3: a deploy key that can push fails the item", async () => {
    const w = world({ pushAccepted: true });
    const by = byItem(await checkMachine(w.deps, w.input));
    expect(by[3]!.ok).toBe(false);
    expect(by[3]!.detail).toContain("read only で断られない");
    expect(w.gitCalls.some((c) => c.startsWith("ls-remote"))).toBe(true);
  });

  test("item 4: a registry without this machine's repositories fails the item", async () => {
    const w = world({ registry: "pc9=owner/x" });
    expect(byItem(await checkMachine(w.deps, w.input))[4]!.ok).toBe(false);
  });

  test("item 4: no registry parameter at all fails the item", async () => {
    const w = world({ registry: null });
    expect(byItem(await checkMachine(w.deps, w.input))[4]!.ok).toBe(false);
  });

  test("item 4: a user whose tag holds another name fails the item", async () => {
    const w = world({ machineTag: "pc9" });
    const by = byItem(await checkMachine(w.deps, w.input));
    expect(by[4]!.ok).toBe(false);
    expect(by[4]!.detail).toContain("タグ");
  });

  test("item 6: a clock that differs from the lease's time by more than a minute fails the item", async () => {
    const w = world({ clockSkewMs: 120_000 });
    const by = byItem(await checkMachine(w.deps, w.input));
    expect(by[6]!.ok).toBe(false);
    expect(by[6]!.detail).toContain("60 秒");
  });

  test("item 6: the lease is taken by the work machine, refused to the instance, and taken after its life; it ends released", async () => {
    const w = world();
    const by = byItem(await checkMachine(w.deps, w.input));
    expect(by[6]!.ok).toBe(true);
    const body = JSON.parse(new TextDecoder().decode((await w.s3.get(`lease/${REPO.toLowerCase()}/0.json`))!.body));
    expect(body).toMatchObject({ state: "released", machine: INSTANCE_MACHINE });
  });
});
