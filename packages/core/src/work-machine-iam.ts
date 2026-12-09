import { readFileSync } from "node:fs";
import { WorkMachineAddInput } from "@switchboard/protocol";
import { isMachineName } from "./machine.ts";
import { type CheckInput, type CheckResult, MACHINE_TAG, REGISTRY_PARAMETER, checkMachine, liveCheckDeps, registryRepos, userNameOf } from "./work-machine-check.ts";
import { type CmdResult, type ForgeDeps, createDeployKeys, deleteDeployKeys, keygenPair, runCmd } from "./work-machine-forge.ts";

/**
 * `work-machine add <machine> --repos <…> --profile <p>` (docs/design/work-machine.md, "Setting a machine up from the screen"):
 * one SSO approval makes the IAM user, its tag and policy and access key, registers the machine on the instance, makes its
 * read-only deploy keys, hands the bundle to the daemon, logs the SSO out, and asks the daemon to switch to receiving once the
 * other Tasks are idle.
 * Every AWS call goes through `deps` so the order and the failures are tested with fakes. The key never leaves the bundle
 * PUT: it is in no output line, no thrown message and no response.
 */

export type AwsResult = CmdResult;

export interface MachineDeps extends ForgeDeps {
  /** `aws --profile <profile> <args…>`. Never throws: a failure to start is `ok: false`. */
  aws(profile: string, args: string[]): Promise<AwsResult>;
  /** `device-auth -- aws sso login --profile <profile> --use-device-code --no-browser`: the code goes to the Task's screen only. */
  login(profile: string): Promise<AwsResult>;
  /** The daemon's API at `path` (`/api/…`), with the loopback token (and this Task's proof when it has one). */
  daemon(path: string, init?: RequestInit): Promise<Response>;
  /** The checks of the bundle that was just handed over (work-machine-check.ts). One result per item; never throws. */
  check(input: CheckInput): Promise<CheckResult[]>;
}

export interface AddOptions {
  machine: string;
  repos: string;
  profile: string;
  /** The host stack whose outputs name the policy (`SWITCHBOARD_HOST_STACK`, default switchboard-host). */
  stack: string;
  region: string;
}

export interface AddOutcome {
  /** 0 = done (the switch is asked for), 1 = a step failed (nothing after it ran), 2 = not started (usage, or the feature is off). */
  code: 0 | 1 | 2;
  steps: string[];
}

/** The parameter the bucket's name is kept in (the registry is `REGISTRY_PARAMETER`, in work-machine-check.ts). */
export const BUCKET_PARAMETER = "/switchboard/uplink-bucket";
export const POLICY_OUTPUT = "UplinkWorkMachinePolicyArn";
const ACCESS_KEY_ID = /^[A-Z0-9]{16,128}$/;

/** IAM's limit on a user's name: a machine whose user name would be longer is refused before the approval is asked for. */
export const fitsIamUser = (machine: string) => userNameOf(machine).length <= 64;

/** Thrown inside the steps: the label of the step that failed, and the exit code it stands for. */
class Stop {
  constructor(readonly label: string, readonly code: 1 | 2) {}
}

/** Merges `<machine>=<repos>` into the registry's value (the same name is replaced; the other entries keep their order). */
export function mergeRegistry(current: string, machine: string, repos: string): string {
  // sb-env and the daemon read the registry with spaces around "," and "=", so the name is matched trimmed
  const entries = current.split(",").map((e) => e.trim()).filter(Boolean).map((e) => e.split("=").map((x) => x.trim()) as [string, string]);
  const next = entries.filter(([name]) => name !== machine);
  next.push([machine, repos]);
  return next.map(([name, r]) => `${name}=${r}`).join(",");
}

/** Takes `<machine>=…` out of the registry's value; the other entries keep their order. An empty result means no machine is left. */
export function removeFromRegistry(current: string, machine: string): string {
  return current
    .split(",")
    .filter(Boolean)
    .map((e) => e.split("=") as [string, string])
    .filter(([name]) => name !== machine)
    .map(([name, r]) => `${name}=${r}`)
    .join(",");
}

const NO_SUCH_ENTITY = /NoSuchEntity/;
const PARAMETER_NOT_FOUND = /ParameterNotFound/;

/** The access key of `create-access-key --query AccessKey.[AccessKeyId,SecretAccessKey] --output text`: an id and a secret, nothing else. */
function parseAccessKey(stdout: string): { id: string; secret: string } | null {
  const [id, secret, ...rest] = stdout.trim().split(/\s+/);
  if (!id || !secret || rest.length || !ACCESS_KEY_ID.test(id)) return null;
  return { id, secret };
}

/**
 * Runs the add. `steps` lines name what ran and what did not (never a value). A failure before the login starts nothing
 * at AWS; after the login is attempted, `aws sso logout` runs in every case, the failing ones included.
 */
export async function addMachine(deps: MachineDeps, o: AddOptions): Promise<AddOutcome> {
  if (!isMachineName(o.machine)) return { code: 2, steps: ["machine: 名前が要件外（英数字で始まり、英数字・_・- のみ）"] };
  if (!fitsIamUser(o.machine)) return { code: 2, steps: ["machine: 名前が長すぎる（IAM のユーザー名が 64 字を超える）"] };
  if (!WorkMachineAddInput.shape.repos.safeParse(o.repos).success) return { code: 2, steps: ["repos: owner/name を + でつなぐ形で書く"] };
  const user = userNameOf(o.machine);
  if (user.startsWith(`${o.stack}-`)) return { code: 2, steps: ["ユーザー名がスタック名で始まる。スタック名を変える"] };

  // 1. the feature is on in this environment (the group answers 404 when it is not)
  const probe = await deps.daemon("/api/work-machines");
  if (probe.status === 404) return { code: 2, steps: ["この環境では作業マシンの操作が有効になっていない（SWITCHBOARD_WORK_MACHINE_SETUP）"] };
  if (!probe.ok) return { code: 2, steps: [`デーモンが ${probe.status} を返した`] };

  const steps: string[] = [];
  const call = (args: string[]) => deps.aws(o.profile, [...args, "--region", o.region]);
  const need = async (label: string, p: Promise<AwsResult>): Promise<string> => {
    const r = await p;
    if (!r.ok) throw new Stop(label, 1);
    steps.push(`ok: ${label}`);
    return r.stdout.trim();
  };

  // what the steps decided; a step that ran to the end leaves it at 0
  let body: AddOutcome = { code: 0, steps: [] };
  // set once the registry names this machine, cleared when the run reaches the switch: any other end (a failed check,
  // a daemon that cannot be reached, a check that throws) puts the registry back, since with this machine's entry left
  // any later restart would make the instance a receiver of it all the same (sb-env reads the registry)
  let restoreRegistry: (() => Promise<void>) | null = null;
  try {
    // 2. the one approval; a failure here means no IAM or SSM call at all
    const login = await deps.login(o.profile);
    if (!login.ok) throw new Stop("SSO の承認（期限切れ・中止。IAM と SSM には何も呼んでいない）", 1);
    steps.push("ok: SSO の承認");

    // 3. what the stack and the bucket say
    const policy = await need("スタックの出力（ポリシー）", call(["cloudformation", "describe-stacks", "--stack-name", o.stack, "--query", `Stacks[0].Outputs[?OutputKey=='${POLICY_OUTPUT}'].OutputValue | [0]`, "--output", "text"]));
    if (!/^arn:aws:iam::\d{12}:policy\//.test(policy)) throw new Stop("スタックの出力（ポリシー）の形が違う", 1);
    // the name the instance writes its lease proofs under (the stack's parameter; the template's default when it has none)
    const named = await call(["cloudformation", "describe-stacks", "--stack-name", o.stack, "--query", "Stacks[0].Parameters[?ParameterKey=='InstanceMachineName'].ParameterValue | [0]", "--output", "text"]);
    const instanceMachine = named.ok && isMachineName(named.stdout.trim()) ? named.stdout.trim() : undefined;
    const bucket = await need("SSM の bucket", call(["ssm", "get-parameter", "--name", BUCKET_PARAMETER, "--query", "Parameter.Value", "--output", "text"]));

    // 4. the IAM user: created, or found with the same tag; the policy; the access keys replaced by one new key
    const created = await call(["iam", "create-user", "--user-name", user, "--tags", `Key=${MACHINE_TAG},Value=${o.machine}`]);
    if (!created.ok) {
      if (!/EntityAlreadyExists/.test(created.stderr)) throw new Stop("iam create-user", 1);
      const tags = JSON.parse(await need("iam get-user（既にある）", call(["iam", "get-user", "--user-name", user, "--query", "User.Tags", "--output", "json"]))) as { Key: string; Value: string }[];
      if (!tags.some((t) => t.Key === MACHINE_TAG && t.Value === o.machine)) throw new Stop("同じ名前のユーザーがあり、タグが違う（そのままにする）", 1);
      steps.push("ok: iam create-user（既にあり、タグが同じ）");
    } else steps.push("ok: iam create-user");
    await need("iam attach-user-policy", call(["iam", "attach-user-policy", "--user-name", user, "--policy-arn", policy]));
    const old = (await need("iam list-access-keys", call(["iam", "list-access-keys", "--user-name", user, "--query", "AccessKeyMetadata[].AccessKeyId", "--output", "text"]))).split(/\s+/).filter((id) => id && id !== "None");
    for (const id of old) await need("iam delete-access-key（前の鍵）", call(["iam", "delete-access-key", "--user-name", user, "--access-key-id", id]));
    // the key goes from this variable straight into the bundle; its text is never printed, and a failure here names no output
    const keyOut = await call(["iam", "create-access-key", "--user-name", user, "--query", "AccessKey.[AccessKeyId,SecretAccessKey]", "--output", "text"]);
    const key = keyOut.ok ? parseAccessKey(keyOut.stdout) : null;
    if (!key) throw new Stop("iam create-access-key", 1);
    steps.push("ok: iam create-access-key（鍵は画面にもログにも出さない）");

    // 5. the registry: this machine's repositories, replacing any entry of the same name
    const reg = await call(["ssm", "get-parameter", "--name", REGISTRY_PARAMETER, "--query", "Parameter.Value", "--output", "text"]);
    if (!reg.ok && !/ParameterNotFound/.test(reg.stderr)) throw new Stop("SSM の登録簿の読み出し", 1);
    const previous = reg.ok ? reg.stdout.trim() : "";
    const value = mergeRegistry(previous, o.machine, o.repos);
    // a re-run with fewer repositories: the keys of the repositories the old entry named and the new one drops go first,
    // while the old entry still records them (remove reads the registry to find its keys)
    const dropped = (registryRepos(reg.ok ? reg.stdout.trim() : "", o.machine) ?? []).filter((r) => !o.repos.split("+").includes(r));
    if (dropped.length) {
      const gone = await deleteDeployKeys(deps, o.machine, dropped);
      if (!gone.ok) throw new Stop(gone.label, 1);
      steps.push("ok: 外したリポジトリの deploy key を消した");
      if (gone.gone.length) steps.push(`ok: GitHub が 404 のリポジトリは消すものが無いとした（${gone.gone.join("・")}。このログインから見えないだけなら鍵が残るので、そのリポジトリの Deploy keys を確かめる）`);
    }
    await need("SSM の登録簿（put-parameter）", call(["ssm", "put-parameter", "--name", REGISTRY_PARAMETER, "--type", "String", "--value", value, "--overwrite"]));
    restoreRegistry = async () => {
      // the registry is how remove finds a machine's deploy keys: with the entry gone, the keys of this machine's title on
      // the repositories of this run go now (none is made yet when the run stopped before step 6; that is not a failure)
      // one repository at a time, so a repository that cannot be cleaned does not leave the ones after it unnamed
      const left: string[] = [];
      for (const repo of o.repos.split("+")) if (!(await deleteDeployKeys(deps, o.machine, [repo])).ok) left.push(repo);
      steps.push(left.length ? `NG: deploy key を消せなかった（${left.join("・")}。登録簿の行は外すので、remove はこの鍵を見つけない。そのリポジトリの Deploy keys から switchboard-machine-${o.machine} を手で消す）` : "ok: この実行のリポジトリから、このマシンの deploy key を消した");
      // the value before this run, without this machine: an entry an earlier stopped run left is not kept either
      const before = removeFromRegistry(previous, o.machine);
      const back = before ? await call(["ssm", "put-parameter", "--name", REGISTRY_PARAMETER, "--type", "String", "--value", before, "--overwrite"]) : await call(["ssm", "delete-parameter", "--name", REGISTRY_PARAMETER]);
      steps.push(back.ok ? "ok: 登録簿をこの実行の前の値（このマシンの行を除く）に戻した" : "NG: 登録簿を前の値に戻せなかった（もう一度 add か remove を回す）");
    };

    // 6. one read-only deploy key per repository (the old ones of this machine's title are replaced); the private halves go into the bundle
    const made = await createDeployKeys(deps, o.machine, o.repos.split("+"));
    if (!made.ok) throw new Stop(made.label, 1);
    steps.push("ok: deploy key（リポジトリごと、読むだけ）");

    // 7. the bundle, to the daemon (loopback token only); the daemon keeps the keys in its own 0600 file
    const put = await deps.daemon(`/api/work-machines/${encodeURIComponent(o.machine)}/bundle`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repos: o.repos, bucket, region: o.region, accessKeyId: key.id, secretAccessKey: key.secret, deployKeys: made.keys }),
    });
    if (!put.ok) throw new Stop(`デーモンへの束の受け渡し（${put.status}）`, 1);
    steps.push("ok: 束をデーモンに渡した");

    // 8. the checks (items 1–4 and 6), with the new key and this SSO session, before the logout. The results go to the daemon
    // (no key in them); one failing item stops the run before the switch
    const checks = await deps.check({
      machine: o.machine,
      repos: o.repos.split("+"),
      bucket,
      region: o.region,
      profile: o.profile,
      stack: o.stack,
      policyArn: policy,
      instanceMachine,
      bundle: { accessKeyId: key.id, secretAccessKey: key.secret, deployKeys: made.keys },
    });
    const saved = await deps.daemon(`/api/work-machines/${encodeURIComponent(o.machine)}/checks`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ checks: checks.map((c) => ({ item: c.item, ok: c.ok })) }),
    });
    for (const c of checks) steps.push(`${c.ok ? "ok" : "NG"}: 検査 ${c.item}: ${c.detail}`);
    const failed = checks.filter((c) => !c.ok).map((c) => c.item);
    if (failed.length) throw new Stop(`検査が通らない（項目 ${failed.join(", ")}）。切り替えはしない`, 1);
    if (!saved.ok) throw new Stop(`検査の結果をデーモンに残せない（${saved.status}）。切り替えはしない`, 1);
    restoreRegistry = null;
  } catch (e) {
    if (restoreRegistry) await restoreRegistry().catch(() => steps.push("NG: 登録簿を前の値に戻せなかった（もう一度 add か remove を回す）"));
    if (!(e instanceof Stop)) throw e;
    body = { code: e.code, steps: [`NG: ${e.label}`] };
  } finally {
    // 9. always: the SSO session is logged out, whatever happened above
    const out = await deps.aws(o.profile, ["sso", "logout"]);
    if (!out.ok) {
      steps.push("NG: aws sso logout（ログアウトが通らなかった。手で `aws sso logout` を回す）");
      body = { code: 1, steps: body.steps }; // the step that stopped the run, when one did, stays in the report
    } else steps.push("ok: aws sso logout");
  }

  // 10. the switch to receiving: asked of the daemon once nothing else is running (only when the bundle is all there)
  if (body.code === 0) {
    const sw = await deps.daemon(`/api/work-machines/${encodeURIComponent(o.machine)}/switch`, { method: "POST" });
    if (sw.status === 202) steps.push("ok: 切り替えを頼んだ（ほかの Task が空いたら再起動する）");
    else {
      steps.push(`NG: 切り替えを頼めない（${sw.status}）`);
      return { code: 1, steps: [...steps] };
    }
    return { code: 0, steps };
  }
  return { code: body.code, steps: [...steps, ...body.steps] };
}

export interface RemoveOptions {
  machine: string;
  profile: string;
  /** The host stack (as for the add). The removal does not read it: it detaches what the user has attached. */
  stack: string;
  region: string;
}

/**
 * `work-machine remove <machine> --profile <p>` (docs/design/work-machine.md, "Removing a machine"): one SSO approval removes the
 * machine's IAM user (its keys, its policy, the user itself), takes it out of the registry on the instance, removes the bundle
 * the daemon keeps, logs the SSO out, and asks the daemon to restart once the other Tasks are idle, so the instance reads the
 * registry again. A user that is already gone counts as removed. Nothing is removed when the approval does not go through.
 */
export async function removeMachine(deps: MachineDeps, o: RemoveOptions): Promise<AddOutcome> {
  if (!isMachineName(o.machine)) return { code: 2, steps: ["machine: 名前が要件外（英数字で始まり、英数字・_・- のみ）"] };
  const user = userNameOf(o.machine);

  // 1. the feature is on in this environment (the group answers 404 when it is not)
  const probe = await deps.daemon("/api/work-machines");
  if (probe.status === 404) return { code: 2, steps: ["この環境では作業マシンの操作が有効になっていない（SWITCHBOARD_WORK_MACHINE_SETUP）"] };
  if (!probe.ok) return { code: 2, steps: [`デーモンが ${probe.status} を返した`] };

  const steps: string[] = [];
  const call = (args: string[]) => deps.aws(o.profile, [...args, "--region", o.region]);
  const need = async (label: string, p: Promise<AwsResult>): Promise<string> => {
    const r = await p;
    if (!r.ok) throw new Stop(label, 1);
    steps.push(`ok: ${label}`);
    return r.stdout.trim();
  };

  let body: AddOutcome = { code: 0, steps: [] };
  try {
    // 2. the one approval; a failure here means no IAM or SSM call at all
    const login = await deps.login(o.profile);
    if (!login.ok) throw new Stop("SSO の承認（期限切れ・中止。IAM と SSM には何も呼んでいない）", 1);
    steps.push("ok: SSO の承認");

    // 3. the keys of the user; a user that is already gone has nothing else to remove
    const listed = await call(["iam", "list-access-keys", "--user-name", user, "--query", "AccessKeyMetadata[].AccessKeyId", "--output", "text"]);
    if (!listed.ok && !NO_SUCH_ENTITY.test(listed.stderr)) throw new Stop("iam list-access-keys", 1);
    if (listed.ok) {
      steps.push("ok: iam list-access-keys");
      // a user of this name that add did not make (its tag differs) is left alone, as add leaves it
      const tags = JSON.parse((await need("iam list-user-tags", call(["iam", "list-user-tags", "--user-name", user, "--query", "Tags", "--output", "json"]))) || "[]") as { Key: string; Value: string }[];
      if (!tags.some((t) => t.Key === MACHINE_TAG && t.Value === o.machine)) throw new Stop("同じ名前のユーザーがあり、タグが違う（そのままにする）", 1);
      const old = listed.stdout.trim().split(/\s+/).filter((id) => id && id !== "None");
      for (const id of old) await need("iam delete-access-key（鍵）", call(["iam", "delete-access-key", "--user-name", user, "--access-key-id", id]));
      // what is attached, not what the stack names now: a policy never attached (an add that stopped early) or one the
      // stack has since replaced does not hold the user back
      const attached = (await need("iam list-attached-user-policies", call(["iam", "list-attached-user-policies", "--user-name", user, "--query", "AttachedPolicies[].PolicyArn", "--output", "text"]))).split(/\s+/).filter((a) => a && a !== "None");
      for (const arn of attached) {
        const detached = await call(["iam", "detach-user-policy", "--user-name", user, "--policy-arn", arn]);
        if (!detached.ok && !NO_SUCH_ENTITY.test(detached.stderr)) throw new Stop("iam detach-user-policy", 1);
        steps.push("ok: iam detach-user-policy");
      }
      const deleted = await call(["iam", "delete-user", "--user-name", user]);
      if (!deleted.ok && !NO_SUCH_ENTITY.test(deleted.stderr)) throw new Stop("iam delete-user", 1);
      steps.push("ok: iam delete-user");
    } else steps.push("ok: IAM ユーザーは既に無い（済んだものとして進む）");

    // 4. the user is gone: get-user has to answer NoSuchEntity
    const after = await call(["iam", "get-user", "--user-name", user, "--query", "User.UserName", "--output", "text"]);
    if (after.ok || !NO_SUCH_ENTITY.test(after.stderr)) throw new Stop("iam get-user（NoSuchEntity を確かめる。ユーザーが残っている、または確かめられない）", 1);
    steps.push("ok: iam get-user が NoSuchEntity");

    // 5. the registry: this machine's entry goes; the parameter goes when no machine is left (sb-env runs without it)
    const reg = await call(["ssm", "get-parameter", "--name", REGISTRY_PARAMETER, "--query", "Parameter.Value", "--output", "text"]);
    if (!reg.ok && !PARAMETER_NOT_FOUND.test(reg.stderr)) throw new Stop("SSM の登録簿の読み出し", 1);
    if (!reg.ok) steps.push("ok: SSM の登録簿は無い（外すものが無い）");
    else {
      // the deploy keys go first: the registry is the record of which repositories they were made for, so it is left
      // until they are gone, and a re-run finds the entry again
      const repos = registryRepos(reg.stdout.trim(), o.machine);
      if (repos && repos.length) {
        const gone = await deleteDeployKeys(deps, o.machine, repos);
        if (!gone.ok) throw new Stop(gone.label, 1);
        steps.push("ok: deploy key を消した（この作業マシンのタイトルのものだけ）");
        if (gone.gone.length) steps.push(`ok: GitHub が 404 のリポジトリは消すものが無いとした（${gone.gone.join("・")}。消えた・名前が変わったのでなく、このログインから見えないだけなら鍵が残るので、そのリポジトリの Deploy keys を確かめる）`);
      }
      const value = removeFromRegistry(reg.stdout.trim(), o.machine);
      if (value === "") await need("SSM の登録簿（delete-parameter。最後の 1 台）", call(["ssm", "delete-parameter", "--name", REGISTRY_PARAMETER]));
      else await need("SSM の登録簿（put-parameter）", call(["ssm", "put-parameter", "--name", REGISTRY_PARAMETER, "--type", "String", "--value", value, "--overwrite"]));
    }

    // 6. the bundle the daemon keeps (its key file and record); a bundle that is not there is not an error
    const bundle = await deps.daemon(`/api/work-machines/${encodeURIComponent(o.machine)}/bundle`, { method: "DELETE" });
    if (!bundle.ok) throw new Stop(`デーモンの束の削除（${bundle.status}）`, 1);
    steps.push("ok: 束をデーモンから消した");
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    body = { code: e.code, steps: [`NG: ${e.label}`] };
  } finally {
    // 7. always: the SSO session is logged out, whatever happened above
    const out = await deps.aws(o.profile, ["sso", "logout"]);
    if (!out.ok) {
      steps.push("NG: aws sso logout（ログアウトが通らなかった。手で `aws sso logout` を回す）");
      body = { code: 1, steps: body.steps }; // the step that stopped the run, when one did, stays in the report
    } else steps.push("ok: aws sso logout");
  }

  // 8. the restart, asked only when the run passed. The bundle is gone, so the route is told this is a removal (`removed=1`).
  if (body.code === 0) {
    const sw = await deps.daemon(`/api/work-machines/${encodeURIComponent(o.machine)}/switch?removed=1`, { method: "POST" });
    if (sw.status === 202) steps.push("ok: 再起動を頼んだ（ほかの Task が空いたら再起動して登録を読み直す）");
    else {
      steps.push(`NG: 再起動を頼めない（${sw.status}）`);
      return { code: 1, steps: [...steps] };
    }
    return { code: 0, steps };
  }
  return { code: body.code, steps: [...steps, ...body.steps] };
}

/**
 * The live deps of the Task's `work-machine add`: the aws CLI and `device-auth` as child processes, and the daemon at the
 * origin of BACKLOG_URL with the token in BACKLOG_TOKEN_FILE (plus this Task's proof when SWITCHBOARD_TASK_ID is set, as
 * `scripts/promote.ts` sends it, so the daemon does not count this Task as busy).
 */
export function liveDeps(env: NodeJS.ProcessEnv): MachineDeps {
  const base = (env.BACKLOG_URL ?? "").replace(/\/api\/backlog\/?$/, "");
  const token = () => readFileSync(env.BACKLOG_TOKEN_FILE ?? "", "utf8").trim();
  return {
    aws: (profile, args) => runCmd(["aws", "--profile", profile, ...args]),
    login: (profile) => runCmd(["device-auth", "--", "aws", "sso", "login", "--profile", profile, "--use-device-code", "--no-browser"]),
    gh: (args) => runCmd(["gh", ...args]),
    git: (args) => runCmd(["git", ...args]),
    keygen: (comment) => keygenPair(comment, runCmd),
    check: (input) => checkMachine(liveCheckDeps(env, input.region), input),
    daemon: async (path, init = {}) => {
      const headers: Record<string, string> = { ...((init.headers as Record<string, string> | undefined) ?? {}), authorization: `Bearer ${token()}` };
      const taskId = env.SWITCHBOARD_TASK_ID;
      if (taskId) {
        const mcp = await fetch(`${base}/api/tasks/${encodeURIComponent(taskId)}/mcp`, { headers: { authorization: headers.authorization! } });
        const t = mcp.ok ? ((await mcp.json()) as { token?: unknown }).token : undefined;
        if (typeof t === "string" && t) Object.assign(headers, { "x-task-id": taskId, "x-task-token": t });
      }
      return fetch(`${base}${path}`, { ...init, headers });
    },
  };
}

/** `main.ts work-machine add|remove <machine> …`. Exit: 0 done, 1 a step failed, 2 not started. */
export async function workMachineCli(argv: string[], env: NodeJS.ProcessEnv = process.env, deps: MachineDeps = liveDeps(env)): Promise<number> {
  const [sub, machine, ...rest] = argv;
  const usage = "usage: bun packages/core/src/main.ts work-machine add <machine> --repos <owner/name>[+…] [--profile <p>]\n       bun packages/core/src/main.ts work-machine remove <machine> [--profile <p>]";
  if ((sub !== "add" && sub !== "remove") || !machine) {
    console.error(usage);
    return 2;
  }
  const opt = (name: string) => {
    const i = rest.indexOf(name);
    return i < 0 ? undefined : rest[i + 1];
  };
  const repos = opt("--repos");
  const profile = opt("--profile") ?? env.AWS_PROFILE;
  if ((sub === "add" && !repos) || !profile) {
    console.error(`${usage}（--profile か AWS_PROFILE が要る）`);
    return 2;
  }
  const stack = env.SWITCHBOARD_HOST_STACK || "switchboard-host";
  const region = env.SWITCHBOARD_AWS_REGION || "ap-northeast-1";
  let outcome: AddOutcome;
  try {
    outcome = sub === "add" ? await addMachine(deps, { machine, repos: repos!, profile, stack, region }) : await removeMachine(deps, { machine, profile, stack, region });
  } catch (e) {
    console.error(`work-machine ${sub}: ${(e as Error).message ?? e}`);
    return 1;
  }
  for (const s of outcome.steps) console.log(s);
  console.log(outcome.code === 0 ? "done" : "not done");
  return outcome.code;
}
