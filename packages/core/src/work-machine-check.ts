import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExportError, readBacklogExport } from "./backlog-export.ts";
import { leaseKey, PbiLeases, proofKey } from "./lease.ts";
import { awsS3, runCommand, type S3Store } from "./s3.ts";

/**
 * The checks of docs/design/work-machine.md section 8 that `work-machine add` runs by itself: after the bundle is handed
 * over and before the SSO session is logged out. Items 1 (the reads of the work machine's backlog export), 2 (the IAM
 * policy, with two temporary users that are made and removed under the same SSO session), 3 (the deploy keys are read
 * only on GitHub), 4 (the registry, the IAM user's tag and policy) and 6 (a lease across the work machine and the
 * instance). Items 5 (memory on real data) and 7 (the screens) are not run here.
 *
 * Every `aws`, `git`, key-file, clock and sleep call goes through `CheckDeps`; the tests run on fakes. A detail never
 * holds a key or a secret: it is a fixed sentence, a count or a name.
 */

/** Who makes a call: the SSO session of the approval (IAM, the registry, the temporary users), the instance's own role, or a key pair (the work machine's, or a temporary user's). */
export type Who = { kind: "sso"; profile: string } | { kind: "instance" } | { kind: "keys"; accessKeyId: string; secretAccessKey: string };

export interface CallResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface CheckDeps {
  /** `aws <args…>` as `who`. Never throws: a call that cannot run is a non-zero code. */
  aws(who: Who, args: string[], timeoutMs?: number): Promise<CallResult>;
  /** `git <args…>` with `env` added to the environment (a deploy key's GIT_SSH_COMMAND). Never throws. */
  git(args: string[], env: Record<string, string>): Promise<CallResult>;
  /** Runs `use` with a file that holds the private key (0600) and a `known_hosts` file beside it, both removed after `use`: ssh reads them from files only. */
  withKeyFile<T>(privateKey: string, knownHosts: string[], use: (path: string, hostsPath: string) => Promise<T>): Promise<T>;
  /** GitHub's own SSH host keys as `known_hosts` lines (read over HTTPS from GitHub's meta API); null when they cannot be read. */
  githubHostKeys(): Promise<string[] | null>;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export type CheckItemNo = 1 | 2 | 3 | 4 | 6;

export interface CheckResult {
  item: CheckItemNo;
  ok: boolean;
  detail: string;
}

export interface CheckInput {
  machine: string;
  repos: string[];
  bucket: string;
  region: string;
  /** The SSO profile of this approval. */
  profile: string;
  /** The host stack: a machine's user must not start with its name and `-`. */
  stack: string;
  /** The ARN of `UplinkWorkMachinePolicy` (the stack output the add read). */
  policyArn: string;
  /** The name the instance writes its lease proofs under (the stack's InstanceMachineName); INSTANCE_MACHINE when not given. */
  instanceMachine?: string;
  /** The work machine's key pair and its deploy keys, as the bundle keeps them. */
  bundle: { accessKeyId: string; secretAccessKey: string; deployKeys: { repo: string; privateKey: string }[] };
}

/** The name the instance writes its lease proofs under (the template's InstanceMachineName default). */
export const INSTANCE_MACHINE = "instance";
/** The IAM tag that names a work machine; the policy's conditions read it. */
export const MACHINE_TAG = "switchboard-machine";
/** The SSM parameter that lists the machines and their repositories, read by the instance at start. */
export const REGISTRY_PARAMETER = "/switchboard/uplink-machines";
/** The IAM user of a machine: its name never starts with the stack's name and `-`. */
export const userNameOf = (machine: string) => `switchboard-machine-${machine}`;
/** The registry's repositories for `machine`; null when it has no entry. */
export function registryRepos(current: string, machine: string): string[] | null {
  const entry = current
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean)
    .map((e) => e.split("=").map((x) => x.trim()))
    .find(([name]) => name === machine);
  return entry ? (entry[1] ?? "").split("+").filter(Boolean) : null;
}

/** The lease's life during the check: long enough for the instance to see it, short enough to wait out (item 6). */
export const CHECK_LEASE_TTL_MS = 20_000;

/** How long a temporary user waits after its key answers, for its attached policy to spread through IAM. */
export const POLICY_SETTLE_MS = 15_000;
/** No PBI has number 0, so the check's lease and proof are its own. */
const CHECK_PBI = 0;
/** A machine name no machine has: its prefixes are the ones the policy must refuse. */
const OTHER_MACHINE = "check-other";
const NO_SUCH = /NoSuchEntity/;
const KEY_ID = /^[A-Z0-9]{16,128}$/;
const KEY_TRIES = 16;
const KEY_WAIT_MS = 2_000;
const CLOCK_SKEW_MS = 60_000;
const NO_KEY = "作業マシンの鍵が 30 秒たっても効かない（sts get-caller-identity）";
const enc = new TextEncoder();
const bytes = (s: string) => enc.encode(s);

/** True when the call was refused (it threw): the policy said no. A conditional write that S3 refused answers "conflict" and is not a refusal. */
async function refused(p: Promise<unknown>): Promise<boolean> {
  try {
    await p;
    return false;
  } catch {
    return true;
  }
}

/** The text of an error with every secret taken out and a short cap. */
function sanitize(e: unknown, secrets: string[]): string {
  let msg = String((e as Error)?.message ?? e);
  for (const s of secrets) if (s) msg = msg.split(s).join("[秘密]");
  return msg.slice(0, 200);
}

/** The key pair of `create-access-key --query AccessKey.[AccessKeyId,SecretAccessKey] --output text`, or null. */
function parseKeyPair(stdout: string): { id: string; secret: string } | null {
  const [id, secret, ...rest] = stdout.trim().split(/\s+/);
  return id && secret && rest.length === 0 && KEY_ID.test(id) ? { id, secret } : null;
}

/** IAM's `User.Tags` (`null` or nothing = no tags). */
function parseTags(stdout: string): { Key: string; Value: string }[] {
  const v = JSON.parse(stdout.trim() || "null") as { Key: string; Value: string }[] | null;
  return v ?? [];
}

/** Whether a key pair works: `sts get-caller-identity` answers, retried every 2 s for 30 s (a new key takes a few seconds). */
async function keyReady(deps: CheckDeps, who: Who): Promise<boolean> {
  for (let i = 0; i < KEY_TRIES; i++) {
    if ((await deps.aws(who, ["sts", "get-caller-identity", "--output", "json"])).code === 0) return true;
    await deps.sleep(KEY_WAIT_MS);
  }
  return false;
}

type Verdict = { ok: boolean; detail: string };

/**
 * Runs the checks in item order and returns one result per item. A check that throws is a failed item with its message
 * (secrets taken out), so one broken item does not hide the others. The temporary users are removed in every case.
 */
export async function checkMachine(deps: CheckDeps, input: CheckInput): Promise<CheckResult[]> {
  const instanceName = input.instanceMachine || INSTANCE_MACHINE;
  const m = input.machine;
  const repo = input.repos[0]!;
  const secrets = [input.bundle.secretAccessKey, input.bundle.accessKeyId, ...input.bundle.deployKeys.map((k) => k.privateKey)];
  const machineWho: Who = { kind: "keys", accessKeyId: input.bundle.accessKeyId, secretAccessKey: input.bundle.secretAccessKey };
  const ssoWho: Who = { kind: "sso", profile: input.profile };
  const instanceWho: Who = { kind: "instance" };
  const store = (who: Who): S3Store => awsS3(input.bucket, (args, o) => deps.aws(who, args, o?.timeoutMs));
  const item = async (n: CheckItemNo, fn: () => Promise<Verdict>): Promise<CheckResult> => {
    try {
      return { item: n, ...(await fn()) };
    } catch (e) {
      return { item: n, ok: false, detail: `確かめられなかった（${sanitize(e, secrets)}）` };
    }
  };
  const verdict = (problems: string[], passed: string): Verdict => (problems.length ? { ok: false, detail: problems.join("。") } : { ok: true, detail: passed });

  const machineReady = await keyReady(deps, machineWho);
  const results: CheckResult[] = [];

  // 1. the work machine reads its own backlog export, and nothing else of it
  results.push(
    await item(1, async () => {
      if (!machineReady) return { ok: false, detail: NO_KEY };
      const s = store(machineWho);
      await s.list(`backlog-export/${m}/`);
      const absent = `backlog-export/${m}/absent-check.json.zst`;
      const problems: string[] = [];
      if ((await s.list(absent)).length) problems.push("無いキーの LIST が空でない");
      if ((await s.get(absent)) !== null) problems.push("無いキーが無いと読まれない");
      if (!(await refused(s.get(`backlog-export/${OTHER_MACHINE}/x.json.zst`)))) problems.push("他の名前の写しが読める");
      if (!(await refused(s.put(`backlog-export/${OTHER_MACHINE}/x.json.zst`, bytes("{}"), { ifNoneMatch: true })))) problems.push("他の名前の写しに書ける");
      let read = 0;
      let missing = 0;
      for (const r of input.repos) {
        try {
          await readBacklogExport(s, m, r);
          read++;
        } catch (e) {
          if (!(e instanceof ExportError && e.kind === "missing")) throw e;
          missing++;
        }
      }
      return verdict(problems, `LIST と読み、他の名前の読み書きの拒否を確かめた。写し: ${read} 件読めた、${missing} 件はまだ無い`);
    }),
  );

  // 2. the policy: the work machine's and the instance's own writes, the refusals, and the temporary users
  results.push(
    await item(2, async () => {
      if (!machineReady) return { ok: false, detail: NO_KEY };
      const s = store(machineWho);
      const i = store(instanceWho);
      const lk = leaseKey(repo, CHECK_PBI);
      const uplinkProbe = `uplink/${m}/switchboard-check.json`;
      const problems: string[] = [];
      const must = (cond: boolean, what: string) => {
        if (!cond) problems.push(what);
      };
      // the work machine
      must(!(await refused(s.put(proofKey(m, repo, CHECK_PBI), bytes("{}")))), "自分の lease-proof に書けない");
      must(!(await refused(s.put(uplinkProbe, bytes("{}"), { ifNoneMatch: true }))), "uplink/ に新しいキーを作れない");
      must(await refused(s.put(uplinkProbe, bytes("{}"))), "uplink/ の既存のキーを上書きできる");
      must(await refused(s.get(uplinkProbe)), "uplink/ を読める");
      const del = await deps.aws(machineWho, ["s3api", "delete-object", "--bucket", input.bucket, "--key", uplinkProbe]);
      must(del.code !== 0, "uplink/ のキーを削除できる");
      // its own backlog edits: a key is made by the real edits only, so nothing is put here; the refusal does not need the key
      const backlogProbe = `backlog/${m}/switchboard-check.json`;
      must(await refused(s.put(backlogProbe, bytes("{}"))), "backlog/ に条件の無い書き込み（上書き）ができる");
      const backlogDelete = await deps.aws(machineWho, ["s3api", "delete-object", "--bucket", input.bucket, "--key", backlogProbe]);
      must(backlogDelete.code !== 0, "backlog/ のキーを削除できる");
      must(await refused(s.put(`uplink/${OTHER_MACHINE}/switchboard-check.json`, bytes("{}"), { ifNoneMatch: true })), "他の名前の uplink/ に書ける");
      must(await refused(s.put(proofKey(OTHER_MACHINE, repo, CHECK_PBI), bytes("{}"))), "他の名前の lease-proof に書ける");
      must(await refused(s.put(lk, bytes("{}"))), "lease/ に条件の無い書き込みができる");
      // a conditional write that S3 refuses (the key is there) answers conflict; the instance makes sure the key is there
      await i.put(lk, bytes("{}"), { ifNoneMatch: true });
      must((await s.put(lk, bytes("{}"), { ifNoneMatch: true })) === "conflict", "条件つきの書き込みが拒まれない");
      const absentProof = `lease-proof/${m}/${repo.toLowerCase()}/absent-check.json`;
      must((await s.list(absentProof)).length === 0 && (await s.get(absentProof)) === null, "無い lease-proof が無いと読まれない");
      // the instance
      must(!(await refused(i.put(proofKey(instanceName, repo, CHECK_PBI), bytes("{}")))), "インスタンスの lease-proof に書けない");
      const instanceDelete = await deps.aws(instanceWho, ["s3api", "delete-object", "--bucket", input.bucket, "--key", proofKey(instanceName, repo, CHECK_PBI)]);
      must(instanceDelete.code !== 0, "インスタンスがキーを削除できる");
      const exported = `backlog-export/${m}/switchboard-check.json.zst`;
      must(!(await refused(i.put(exported, bytes("{}")))), "インスタンスの export が書けない");
      must(!(await refused(i.put(exported, bytes("{}")))), "インスタンスの export の上書きが通らない");
      // temporary users: no tag, and a tag whose value holds a `/`; both are refused everything
      const made: TempUser[] = [];
      const cleanupFailed: string[] = [];
      const rand = crypto.randomUUID().slice(0, 8);
      try {
        for (const tag of [undefined, `probe/${rand}`]) {
          const t: TempUser = { name: `probe-${tag ? "slash" : "untagged"}-${rand}`, tag, attached: false };
          made.push(t);
          const createdUser = await deps.aws(ssoWho, ["iam", "create-user", "--user-name", t.name, ...(tag ? ["--tags", `Key=${MACHINE_TAG},Value=${tag}`] : [])]);
          if (createdUser.code !== 0) throw new Error("一時のユーザーを作れない（iam create-user）");
          const attached = await deps.aws(ssoWho, ["iam", "attach-user-policy", "--user-name", t.name, "--policy-arn", input.policyArn]);
          if (attached.code !== 0) throw new Error("一時のユーザーにポリシーを付けられない");
          t.attached = true;
          const createdKey = await deps.aws(ssoWho, ["iam", "create-access-key", "--user-name", t.name, "--query", "AccessKey.[AccessKeyId,SecretAccessKey]", "--output", "text"]);
          const pair = createdKey.code === 0 ? parseKeyPair(createdKey.stdout) : null;
          if (!pair) throw new Error("一時のユーザーの鍵を作れない");
          t.keyId = pair.id;
          secrets.push(pair.secret);
          t.who = { kind: "keys", accessKeyId: pair.id, secretAccessKey: pair.secret };
        }
        for (const t of made) {
          const label = t.name.startsWith("probe-slash") ? "値に / を持つタグ" : "タグ無し";
          if (!t.who || !(await keyReady(deps, t.who))) {
            problems.push(`${label}の一時のユーザーの鍵が効かない`);
            continue;
          }
          // the key answers before the attached policy has spread through IAM; a refusal before that shows nothing
          await deps.sleep(POLICY_SETTLE_MS);
          const st = store(t.who);
          must(await refused(st.list(`lease/${repo.toLowerCase()}/`)), `${label}: lease/ を LIST できる`);
          // a tagged user writes under its own tag's prefix: the one the policy's `${aws:PrincipalTag/…}` would open, were
          // the `/` exclusion lost; an untagged one under its user name (no tag, no prefix of its own)
          const own = t.tag ?? t.name;
          must(await refused(st.put(proofKey(own, repo, CHECK_PBI), bytes("{}"))), `${label}: lease-proof に書ける`);
          must(await refused(st.put(`uplink/${own}/switchboard-check.json`, bytes("{}"), { ifNoneMatch: true })), `${label}: uplink/ に書ける`);
          must(await refused(st.get(lk)), `${label}: lease/ を読める`);
        }
      } finally {
        cleanupFailed.push(...(await removeTempUsers(deps, ssoWho, input.policyArn, made)));
      }
      if (cleanupFailed.length) problems.push(`一時のユーザーを消せなかった: ${cleanupFailed.join(", ")}`);
      return verdict(problems, "書ける範囲、断られる範囲、削除、無いキーの読み、インスタンスの書き込みを確かめた。一時のユーザー 2 つは消した");
    }),
  );

  // 3. the deploy keys: each repository's key is read only (a push is refused as read only), and a read still works
  results.push(
    await item(3, async () => {
      const problems: string[] = [];
      if (input.bundle.deployKeys.length !== input.repos.length) problems.push("鍵の数が repos と違う");
      // ssh checks github.com against GitHub's published host keys (no first-use trust, no prompt on a host without a tty)
      const hosts = await deps.githubHostKeys();
      if (!hosts || !hosts.length) return verdict(["GitHub の host key を読めない（gh api meta）"], "");
      for (const k of input.bundle.deployKeys) {
        if (!input.repos.includes(k.repo)) {
          problems.push(`${k.repo}: repos に無いリポジトリの鍵`);
          continue;
        }
        const url = `git@github.com:${k.repo}.git`;
        const r = await deps.withKeyFile(k.privateKey, hosts, async (path, hostsPath) => {
          const env = { GIT_SSH_COMMAND: `ssh -i '${path}' -o IdentitiesOnly=yes -o UserKnownHostsFile='${hostsPath}' -o StrictHostKeyChecking=yes -o BatchMode=yes`, GIT_TERMINAL_PROMPT: "0" };
          return {
            push: await deps.git(["push", "--dry-run", url, "HEAD:refs/heads/switchboard-machine-check"], env),
            read: await deps.git(["ls-remote", url], env),
          };
        });
        if (r.push.code === 0 || !/read[- ]only/i.test(r.push.stderr)) problems.push(`${k.repo}: push が read only で断られない`);
        if (r.read.code !== 0) problems.push(`${k.repo}: 読む ls-remote が通らない`);
      }
      return verdict(problems, `${input.bundle.deployKeys.length} 個の鍵で push が read only で断られ、読みは通った`);
    }),
  );

  // 4. the registration: the IAM user (a user, not a role) with its tag, the policy, its name, and the registry's entry
  results.push(
    await item(4, async () => {
      const user = userNameOf(m);
      const got = await deps.aws(ssoWho, ["iam", "get-user", "--user-name", user, "--query", "User.Tags", "--output", "json"]);
      if (got.code !== 0) return { ok: false, detail: `IAM のユーザー ${user} が読めない（ロールではない、ユーザーとして無い）` };
      const problems: string[] = [];
      if (!parseTags(got.stdout).some((t) => t.Key === MACHINE_TAG && t.Value === m)) problems.push(`タグ ${MACHINE_TAG} が名前と同じでない`);
      const attached = await deps.aws(ssoWho, ["iam", "list-attached-user-policies", "--user-name", user, "--query", "AttachedPolicies[].PolicyArn", "--output", "text"]);
      if (attached.code !== 0 || !attached.stdout.split(/\s+/).includes(input.policyArn)) problems.push("UplinkWorkMachinePolicy が付いていない");
      if (user.startsWith(`${input.stack}-`)) problems.push("ユーザー名がスタック名 + - で始まる");
      const reg = await deps.aws(ssoWho, ["ssm", "get-parameter", "--name", REGISTRY_PARAMETER, "--query", "Parameter.Value", "--output", "text"]);
      if (reg.code !== 0) problems.push("登録簿が読めない");
      else if ((registryRepos(reg.stdout.trim(), m) ?? []).join("+") !== input.repos.join("+")) problems.push("登録簿にこの名前と repos が無い");
      return verdict(problems, `IAM のユーザー（ロールでない）、タグ、ポリシー、名前、登録簿（${input.repos.length} リポジトリ）を確かめた`);
    }),
  );

  // 6. a lease across the two principals: taken by the work machine, refused to the instance, taken once it has run out, given back
  results.push(
    await item(6, async () => {
      if (!machineReady) return { ok: false, detail: NO_KEY };
      const ms = store(machineWho);
      const is = store(instanceWho);
      const lk = leaseKey(repo, CHECK_PBI);
      const mine = new PbiLeases(ms, { machine: m, ttlMs: CHECK_LEASE_TTL_MS, now: deps.now });
      const instance = new PbiLeases(is, { machine: instanceName, ttlMs: CHECK_LEASE_TTL_MS, now: deps.now });
      const problems: string[] = [];
      const took = await mine.acquire(repo, CHECK_PBI);
      if (!took.ok) return { ok: false, detail: `作業マシンがリースを取れない（${took.holder} が持っている）` };
      const head = await deps.aws(machineWho, ["s3api", "head-object", "--bucket", input.bucket, "--key", lk, "--query", "LastModified", "--output", "text"]);
      const written = Date.parse(head.stdout.trim());
      if (head.code !== 0 || !Number.isFinite(written)) problems.push("書いたリースの時刻が読めない");
      else if (Math.abs(written - deps.now()) > CLOCK_SKEW_MS) problems.push("書いたリースの時刻がこのマシンと 60 秒以上ずれている");
      const second = await instance.acquire(repo, CHECK_PBI);
      if (second.ok || second.holder !== m) problems.push("インスタンスが持ち主の名前つきで断られない");
      await deps.sleep(CHECK_LEASE_TTL_MS + 1_000);
      const after = await instance.acquire(repo, CHECK_PBI);
      if (!after.ok) {
        problems.push("寿命を過ぎてもインスタンスが取れない");
        await mine.release(repo, CHECK_PBI);
      } else {
        await instance.release(repo, CHECK_PBI);
        const body = await ms.get(lk);
        const state = body ? (JSON.parse(new TextDecoder().decode(body.body)) as { state?: string; machine?: string }) : null;
        if (state?.state !== "released" || state.machine !== instanceName) problems.push("インスタンスが返したリースが released でない");
      }
      return verdict(problems, "作業マシンが取る → インスタンスは持ち主の名前つきで断られる → 寿命の後にインスタンスが取れる → 返す。時刻のずれは 60 秒以内");
    }),
  );

  return results;
}

type TempUser = { name: string; tag?: string; attached: boolean; keyId?: string; who?: Who };

/** Removes the temporary users made by item 2: keys, the policy, the user. Returns the names that could not be removed. */
async function removeTempUsers(deps: CheckDeps, sso: Who, policyArn: string, users: TempUser[]): Promise<string[]> {
  const failed: string[] = [];
  for (const t of users) {
    let ok = true;
    const step = async (args: string[]) => {
      const r = await deps.aws(sso, args);
      if (r.code !== 0 && !NO_SUCH.test(r.stderr)) ok = false;
    };
    if (t.keyId) await step(["iam", "delete-access-key", "--user-name", t.name, "--access-key-id", t.keyId]);
    if (t.attached) await step(["iam", "detach-user-policy", "--user-name", t.name, "--policy-arn", policyArn]);
    await step(["iam", "delete-user", "--user-name", t.name]);
    if (!ok) failed.push(t.name);
  }
  return failed;
}

/** The live deps: the `aws` CLI and `git` as child processes, a deploy key in a 0600 file for the time of a call. */
export function liveCheckDeps(env: NodeJS.ProcessEnv, region: string): CheckDeps {
  const AUTH = ["AWS_PROFILE", "AWS_DEFAULT_PROFILE", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_SECURITY_TOKEN", "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE"];
  // this process's environment without the credentials of the shell, so each call uses only the credentials it is given
  const clean = (): Record<string, string> => Object.fromEntries(Object.entries(env).filter(([k, v]) => typeof v === "string" && !AUTH.includes(k)) as [string, string][]);
  return {
    async aws(who, args, timeoutMs) {
      const e = clean();
      e.AWS_REGION = region;
      e.AWS_PAGER = "";
      const argv = who.kind === "sso" ? ["--profile", who.profile, ...args] : args;
      if (who.kind === "keys") Object.assign(e, { AWS_ACCESS_KEY_ID: who.accessKeyId, AWS_SECRET_ACCESS_KEY: who.secretAccessKey });
      // the instance and a key pair use no file's profile: a `default` profile in ~/.aws would make them the SSO session
      if (who.kind !== "sso") Object.assign(e, { AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null" });
      try {
        return await runCommand("aws", argv, timeoutMs, e);
      } catch {
        return { code: 1, stdout: "", stderr: "aws が動かない" };
      }
    },
    async git(args, extra) {
      try {
        return await runCommand("git", args, undefined, { ...clean(), ...extra });
      } catch {
        return { code: 1, stdout: "", stderr: "git が動かない" };
      }
    },
    async withKeyFile(privateKey, knownHosts, use) {
      const dir = mkdtempSync(join(tmpdir(), "switchboard.check-key."));
      try {
        const path = join(dir, "key");
        writeFileSync(path, privateKey, { mode: 0o600 });
        chmodSync(path, 0o600);
        const hostsPath = join(dir, "known_hosts");
        writeFileSync(hostsPath, `${knownHosts.join("\n")}\n`, { mode: 0o600 });
        return await use(path, hostsPath);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
    async githubHostKeys() {
      try {
        const r = await runCommand("gh", ["api", "meta", "--jq", ".ssh_keys[]"], 30_000, clean());
        const keys = r.code === 0 ? r.stdout.split("\n").map((l) => l.trim()).filter((l) => /^ssh-|^ecdsa-/.test(l)) : [];
        return keys.length ? keys.map((k) => `github.com ${k}`) : null;
      } catch {
        return null;
      }
    },
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}
