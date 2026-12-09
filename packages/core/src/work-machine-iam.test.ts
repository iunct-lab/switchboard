import { describe, expect, test } from "bun:test";
import { addMachine, mergeRegistry, removeFromRegistry, removeMachine, workMachineCli, type AddOptions, type AwsResult, type MachineDeps, type RemoveOptions } from "./work-machine-iam.ts";
import type { CheckResult } from "./work-machine-check.ts";

// Fake values only: the shapes of a key id and of a policy ARN, not a credential.
const FAKE_KEY_ID = "AKIA" + "FAKEFAKEFAKE0001";
const FAKE_SECRET = "fakesecretkeyvaluethatisnotreal000000000000";
const FAKE_POLICY = "arn:aws:iam::123456789012:policy/switchboard-host-UplinkWorkMachinePolicy";

// A fake private key, shaped like one and not a key: it must never appear in a step, a log or a response.
const FAKE_PRIVATE_KEY = "-----BEGIN FAKE TEST KEY-----\nfake-private-key-not-a-credential\n-----END FAKE TEST KEY-----\n";

/** The forge fakes: `gh` lists no keys, then succeeds; `keygen` makes a fixed fake pair. The `gh` calls are recorded in `ghCalls`. */
function forgeFakes(ghCalls: string[]): Pick<MachineDeps, "gh" | "git" | "keygen"> {
  return {
    gh: async (args) => {
      ghCalls.push(args.join(" "));
      return ok(args.includes("-X") ? "" : "[]");
    },
    git: async () => ok(),
    keygen: async (comment) => ({ publicKey: `ssh-ed25519 FAKEPUBLICKEY ${comment}`, privateKey: FAKE_PRIVATE_KEY }),
  };
}

const OPTS: AddOptions = { machine: "pc1", repos: "owner/app+owner/tools", profile: "fake-profile", stack: "switchboard-host", region: "ap-northeast-1" };

const ok = (stdout = ""): AwsResult => ({ ok: true, stdout, stderr: "" });
const fail = (stderr = ""): AwsResult => ({ ok: false, stdout: "", stderr });
/** The five checks, all passing (a fake of `checkMachine`). */
const PASSING: CheckResult[] = [1, 2, 3, 4, 6].map((item) => ({ item, ok: true, detail: "fake" }) as CheckResult);

/**
 * Fake deps that record every call in order. `aws` answers by the subcommand; `login` and the daemon answer by `opts`.
 * `failAt` makes the first call starting with that text fail (its stderr is the given text).
 */
function fakes(opts: { loginOk?: boolean; enabled?: boolean; failAt?: [string, AwsResult]; registry?: "missing" | "pc0" | "pc0+pc1"; sameUser?: boolean; checks?: CheckResult[] } = {}) {
  const calls: string[] = [];
  const daemonCalls: string[] = [];
  const ghCalls: string[] = [];
  const deps: MachineDeps = {
    ...forgeFakes(ghCalls),
    login: async (profile) => {
      calls.push(`login ${profile}`);
      return opts.loginOk === false ? fail() : ok();
    },
    aws: async (profile, args) => {
      const line = args.filter((a, i) => !(a === "--region" || args[i - 1] === "--region")).join(" ");
      calls.push(line);
      if (opts.failAt && line.startsWith(opts.failAt[0])) return opts.failAt[1];
      if (line.startsWith("cloudformation describe-stacks")) return ok(FAKE_POLICY);
      if (line.includes("get-parameter --name /switchboard/uplink-bucket")) return ok("fake-bucket");
      if (line.startsWith("iam create-user")) return opts.sameUser ? fail("EntityAlreadyExists: user exists") : ok();
      if (line.startsWith("iam get-user")) return ok(JSON.stringify([{ Key: "switchboard-machine", Value: "pc1" }]));
      if (line.startsWith("iam list-access-keys")) return ok("AKIA" + "OLDKEYOLDKEY0001");
      if (line.startsWith("iam create-access-key")) return ok(`${FAKE_KEY_ID}\t${FAKE_SECRET}`);
      if (line.includes("get-parameter --name /switchboard/uplink-machines")) return opts.registry === "pc0" ? ok("pc0=owner/x") : opts.registry === "pc0+pc1" ? ok("pc0=owner/x,pc1=owner/app") : fail("ParameterNotFound: /switchboard/uplink-machines");
      return ok();
    },
    daemon: async (path, init) => {
      daemonCalls.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/work-machines" && init === undefined) return opts.enabled === false ? Response.json({ error: "off" }, { status: 404 }) : Response.json({ machines: [] });
      if (path.endsWith("/bundle")) return Response.json({ name: "pc1" });
      if (path.endsWith("/checks")) return Response.json({ passed: 5, total: 5, failed: [] });
      if (path.endsWith("/switch")) return Response.json({ state: "waiting" }, { status: 202 });
      return Response.json({}, { status: 500 });
    },
    check: async () => {
      calls.push("check");
      return opts.checks ?? PASSING;
    },
  };
  return { deps, calls, daemonCalls, ghCalls };
}

describe("work-machine add: the order of one approval's run", () => {
  test("(a) the approval, then the stack and the bucket, the IAM user and key, the registry, the bundle, the logout, and the switch", async () => {
    const f = fakes({ registry: "pc0" });
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(0);
    expect(f.calls.map((c) => c.split(" ").slice(0, 3).join(" "))).toEqual([
      "login fake-profile",
      "cloudformation describe-stacks --stack-name",
      "cloudformation describe-stacks --stack-name",
      "ssm get-parameter --name",
      "iam create-user --user-name",
      "iam attach-user-policy --user-name",
      "iam list-access-keys --user-name",
      "iam delete-access-key --user-name",
      "iam create-access-key --user-name",
      "ssm get-parameter --name",
      "ssm put-parameter --name",
      "check",
      "sso logout",
    ]);
    // the bundle goes to the daemon after the registry, and the switch after the logout
    expect(f.daemonCalls).toEqual(["GET /api/work-machines", "PUT /api/work-machines/pc1/bundle", "POST /api/work-machines/pc1/checks", "POST /api/work-machines/pc1/switch"]);
    // the registry keeps pc0 and adds pc1
    expect(f.calls.find((c) => c.startsWith("ssm put-parameter"))).toContain("pc0=owner/x,pc1=owner/app+owner/tools");
  });

  test("(b) when the approval does not go through, no IAM or SSM call is made, the logout still runs, and nothing is switched", async () => {
    const f = fakes({ loginOk: false });
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(1);
    expect(f.calls).toEqual(["login fake-profile", "sso logout"]);
    expect(f.calls.some((c) => /^iam |^ssm |^cloudformation /.test(c))).toBe(false);
    expect(f.daemonCalls).toEqual(["GET /api/work-machines"]);
  });

  test("(c) a failure after the key is made still logs out, and the switch is not asked", async () => {
    const f = fakes({ failAt: ["ssm put-parameter", fail("AccessDenied")] });
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(1);
    expect(f.calls.at(-1)).toBe("sso logout");
    expect(f.calls).toContain("iam create-access-key --user-name switchboard-machine-pc1 --query AccessKey.[AccessKeyId,SecretAccessKey] --output text");
    expect(f.daemonCalls.some((c) => c.includes("/switch"))).toBe(false);
  });

  test("(c') a logout that does not go through is a failure: nothing is switched", async () => {
    const f = fakes({ failAt: ["sso logout", fail()] });
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(1);
    expect(f.daemonCalls.some((c) => c.includes("/switch"))).toBe(false);
  });

  test("(c'') when a step failed and the logout fails too, the report still names the step that stopped the run", async () => {
    const f = fakes({ failAt: ["ssm put-parameter", fail("AccessDenied")] });
    const logout = f.deps.aws;
    f.deps.aws = async (profile, args) => (args[0] === "sso" && args[1] === "logout" ? fail() : logout(profile, args));
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(1);
    expect(r.steps).toContain("NG: SSM の登録簿（put-parameter）");
    expect(r.steps.some((l) => l.startsWith("NG: aws sso logout"))).toBe(true);
  });

  test("an existing user with the same tag is used; the old keys are deleted before the new one is made", async () => {
    const f = fakes({ sameUser: true, registry: "pc0" });
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(0);
    expect(f.calls.some((c) => c.startsWith("iam get-user"))).toBe(true);
    const del = f.calls.findIndex((c) => c.startsWith("iam delete-access-key") && c.includes("AKIA" + "OLDKEYOLDKEY0001"));
    const make = f.calls.findIndex((c) => c.startsWith("iam create-access-key"));
    expect(del).toBeGreaterThan(-1);
    expect(del).toBeLessThan(make);
  });
});

describe("work-machine add: the key never leaves the bundle", () => {
  test("(d) the steps and the CLI's stdout and stderr hold no key, while the bundle to the daemon does", async () => {
    const f = fakes({ registry: "pc0" });
    const logs: string[] = [];
    const log = console.log;
    const err = console.error;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    console.error = (...a: unknown[]) => logs.push(a.join(" "));
    let code: number;
    try {
      code = await workMachineCli(["add", "pc1", "--repos", "owner/app+owner/tools", "--profile", "fake-profile"], {}, f.deps);
    } finally {
      console.log = log;
      console.error = err;
    }
    expect(code).toBe(0);
    expect(logs.join("\n")).not.toContain(FAKE_SECRET);
    expect(logs.join("\n")).not.toContain(FAKE_KEY_ID);
    expect(logs.join("\n")).not.toContain("fake-profile");
    expect(logs.length).toBeGreaterThan(0);
  });

  test("the bundle body carries the key only to the PUT, and the steps list has no value", async () => {
    let body = "";
    const f = fakes({ registry: "pc0" });
    const inner = f.deps.daemon;
    f.deps.daemon = async (path, init) => {
      if (init?.method === "PUT") body = String(init.body);
      return inner(path, init);
    };
    const r = await addMachine(f.deps, OPTS);
    expect(JSON.parse(body)).toMatchObject({ accessKeyId: FAKE_KEY_ID, secretAccessKey: FAKE_SECRET, bucket: "fake-bucket" });
    expect(r.steps.join("\n")).not.toContain(FAKE_SECRET);
  });
});

describe("work-machine add: before it starts", () => {
  test("with the setup off, the daemon answers 404: exit 2 and no AWS call", async () => {
    const f = fakes({ enabled: false });
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(2);
    expect(f.calls).toEqual([]);
    expect(f.daemonCalls).toEqual(["GET /api/work-machines"]);
  });

  test("a machine name whose IAM user would pass 64 characters is refused before anything runs", async () => {
    const f = fakes();
    const r = await addMachine(f.deps, { ...OPTS, machine: "a".repeat(45) });
    expect(r.code).toBe(2);
    expect(f.calls).toEqual([]);
    expect(f.daemonCalls).toEqual([]);
  });

  test("a machine name that is not a name is refused before anything runs", async () => {
    const f = fakes();
    const r = await addMachine(f.deps, { ...OPTS, machine: "../pc1" });
    expect(r.code).toBe(2);
    expect(f.calls).toEqual([]);
  });
});

describe("work-machine add: the checks before the switch", () => {
  test("check: the checks run after the registry and the bundle, and before the logout", async () => {
    const f = fakes({ registry: "pc0" });
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(0);
    const at = (label: string) => f.calls.findIndex((c) => c.startsWith(label));
    expect(at("ssm put-parameter")).toBeLessThan(f.calls.indexOf("check"));
    expect(f.calls.indexOf("check")).toBeLessThan(at("sso logout"));
    expect(r.steps.filter((s) => s.startsWith("ok: 検査"))).toHaveLength(5);
  });

  test("check: results the daemon cannot keep put the registry back too, and nothing is switched", async () => {
    const f = fakes({ registry: "pc0" });
    const daemon = f.deps.daemon;
    f.deps.daemon = async (path, init) => (path.endsWith("/checks") ? Response.json({}, { status: 503 }) : daemon(path, init));
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(1);
    expect(f.calls.filter((c) => c.startsWith("ssm put-parameter")).at(-1)).toContain("--value pc0=owner/x ");
    expect(f.daemonCalls.some((c) => c.includes("/switch"))).toBe(false);
  });

  test("check: a daemon that cannot be reached, or a check that throws, puts the registry back before the error goes on", async () => {
    for (const breakIt of ["daemon", "check"] as const) {
      const f = fakes({ registry: "pc0" });
      const daemon = f.deps.daemon;
      if (breakIt === "daemon") f.deps.daemon = async (path, init) => (path.endsWith("/checks") ? Promise.reject(new Error("ECONNREFUSED")) : daemon(path, init));
      else f.deps.check = async () => Promise.reject(new Error("probe threw"));
      await expect(addMachine(f.deps, OPTS)).rejects.toThrow();
      expect(f.calls.filter((c) => c.startsWith("ssm put-parameter")).at(-1)).toContain("--value pc0=owner/x ");
      expect(f.calls.at(-1)).toContain("sso logout");
      expect(f.daemonCalls.some((c) => c.includes("/switch"))).toBe(false);
    }
  });

  test("check: a bundle the daemon refuses or cannot take puts the registry back without this machine, and this run's deploy keys go", async () => {
    for (const refuse of [async () => Response.json({}, { status: 503 }), async () => Promise.reject(new TypeError("fetch failed"))]) {
      const f = fakes({ registry: "pc0" });
      const order: string[] = [];
      const daemon = f.deps.daemon;
      f.deps.daemon = async (path, init) => (order.push(`daemon ${path}`), path.endsWith("/bundle") ? refuse() : daemon(path, init));
      f.deps.gh = async (args) => {
        order.push(`gh ${args.join(" ")}`);
        if (args.includes("-X")) return ok(args.includes("POST") ? JSON.stringify({ id: 21 }) : "");
        return ok(JSON.stringify([[{ id: 11, title: "switchboard-machine-pc1" }]]));
      };
      await addMachine(f.deps, OPTS).catch(() => undefined);
      expect(f.calls.filter((c) => c.startsWith("ssm put-parameter")).at(-1)).toContain("--value pc0=owner/x ");
      const after = order.slice(order.findIndex((c) => c.endsWith("/bundle")));
      expect(after.filter((c) => c.includes("-X DELETE"))).toEqual(["gh api -X DELETE repos/owner/app/keys/11", "gh api -X DELETE repos/owner/tools/keys/11"]);
      expect(f.daemonCalls.some((c) => c.includes("/switch"))).toBe(false);
    }
  });

  test("check: a key that cannot be deleted on one repository does not stop the others; the NG line names it", async () => {
    const f = fakes({ registry: "pc0", checks: PASSING.map((c) => (c.item === 2 ? { ...c, ok: false } : c)) });
    let made = false;
    f.deps.gh = async (args) => {
      f.ghCalls.push(args.join(" "));
      if (args.includes("POST")) return (made = true), ok(JSON.stringify({ id: 21 }));
      if (args.includes("-X")) return ok();
      // after the keys are made, the list of owner/app fails
      if (made && args.some((a) => a.includes("owner/app/keys"))) return fail("HTTP 500");
      return ok(JSON.stringify([[{ id: 11, title: "switchboard-machine-pc1" }]]));
    };
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(1);
    expect(f.ghCalls.filter((c) => c.includes("DELETE repos/owner/tools")).length).toBeGreaterThanOrEqual(2);
    expect(r.steps.find((s) => s.startsWith("NG: deploy key"))).toContain("owner/app");
  });

  test("check: a failed item after an earlier stopped run left this machine's entry does not keep the entry", async () => {
    const f = fakes({ registry: "pc0+pc1", checks: PASSING.map((c) => (c.item === 2 ? { ...c, ok: false } : c)) });
    expect((await addMachine(f.deps, OPTS)).code).toBe(1);
    expect(f.calls.filter((c) => c.startsWith("ssm put-parameter")).at(-1)).toContain("--value pc0=owner/x ");
  });

  test("check: a failed item on an instance with no registry before deletes the parameter this run made", async () => {
    const checks: CheckResult[] = PASSING.map((c) => (c.item === 2 ? { ...c, ok: false } : c));
    const f = fakes({ checks });
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(1);
    expect(f.calls.at(-2)).toBe("ssm delete-parameter --name /switchboard/uplink-machines");
  });

  test("check: a failed item saves the results, does not switch, still logs out, and exits 1 with the item named", async () => {
    const checks: CheckResult[] = PASSING.map((c) => (c.item === 2 ? { ...c, ok: false, detail: "他の名前の uplink/ に書ける" } : c));
    const f = fakes({ registry: "pc0", checks });
    const bodies: string[] = [];
    const daemon = f.deps.daemon;
    f.deps.daemon = async (path, init) => {
      if (path.endsWith("/checks")) bodies.push(String(init?.body));
      return daemon(path, init);
    };
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(1);
    expect(r.steps.join("\n")).toContain("検査が通らない（項目 2）");
    expect(r.steps.join("\n")).toContain("NG: 検査 2: 他の名前の uplink/ に書ける");
    expect(f.daemonCalls.some((c) => c.includes("/switch"))).toBe(false);
    expect(f.calls).toContain("sso logout");
    // the results kept are the items and their pass or fail, with no detail text and no key
    expect(JSON.parse(bodies[0]!)).toEqual({ checks: checks.map((c) => ({ item: c.item, ok: c.ok })) });
    // the registry goes back to what it was before this run, so no later restart makes the instance a receiver of pc1
    const puts = f.calls.filter((c) => c.startsWith("ssm put-parameter"));
    expect(puts.at(-1)).toContain("--value pc0=owner/x ");
    expect(r.steps).toContain("ok: 登録簿をこの実行の前の値（このマシンの行を除く）に戻した");
    expect(bodies.join("\n")).not.toContain(FAKE_SECRET);
  });
});

describe("mergeRegistry", () => {
  test("replaces the entry of the same name and keeps the others in order", () => {
    expect(mergeRegistry("a=x/y,pc1=old/one,b=z/w", "pc1", "new/one+new/two")).toBe("a=x/y,b=z/w,pc1=new/one+new/two");
    expect(mergeRegistry("", "pc1", "o/a")).toBe("pc1=o/a");
    // sb-env and the daemon read spaces around the separators, so the same name with spaces is still the same name
    expect(mergeRegistry("pc1 = old/one , a=x/y", "pc1", "new/one")).toBe("a=x/y,pc1=new/one");
  });
});

const REMOVE_OPTS: RemoveOptions = { machine: "pc1", profile: "fake-profile", stack: "switchboard-host", region: "ap-northeast-1" };

/**
 * Fake deps for `remove`. `userGone` makes list-access-keys answer NoSuchEntity (the user is already missing), `userStays`
 * makes get-user find the user after the delete (the check that must fail the run). `registry` is the parameter's value, or
 * null for a missing parameter.
 */
function removeFakes(opts: { loginOk?: boolean; enabled?: boolean; userGone?: boolean; userStays?: boolean; otherTag?: boolean; noPolicy?: boolean; registry?: string | null; failAt?: [string, AwsResult] } = {}) {
  const calls: string[] = [];
  const daemonCalls: string[] = [];
  const ghCalls: string[] = [];
  const deps: MachineDeps = {
    ...forgeFakes(ghCalls),
    login: async (profile) => {
      calls.push(`login ${profile}`);
      return opts.loginOk === false ? fail() : ok();
    },
    aws: async (profile, args) => {
      const line = args.filter((a, i) => !(a === "--region" || args[i - 1] === "--region")).join(" ");
      calls.push(line);
      if (opts.failAt && line.startsWith(opts.failAt[0])) return opts.failAt[1];
      if (line.startsWith("cloudformation describe-stacks")) return ok(FAKE_POLICY);
      if (line.startsWith("iam list-access-keys")) return opts.userGone ? fail("NoSuchEntity: the user cannot be found") : ok("AKIA" + "OLDKEYOLDKEY0001");
      if (line.startsWith("iam list-user-tags")) return ok(JSON.stringify([{ Key: "switchboard-machine", Value: opts.otherTag ? "pc9" : "pc1" }]));
      if (line.startsWith("iam list-attached-user-policies")) return ok(opts.noPolicy ? "None" : FAKE_POLICY);
      if (line.startsWith("iam get-user")) return opts.userStays ? ok("switchboard-machine-pc1") : fail("NoSuchEntity: the user cannot be found");
      if (line.includes("get-parameter --name /switchboard/uplink-machines")) return opts.registry == null ? fail("ParameterNotFound: /switchboard/uplink-machines") : ok(opts.registry);
      return ok();
    },
    daemon: async (path, init) => {
      daemonCalls.push(`${init?.method ?? "GET"} ${path}`);
      if (path === "/api/work-machines" && init === undefined) return opts.enabled === false ? Response.json({ error: "off" }, { status: 404 }) : Response.json({ machines: [] });
      if (path.endsWith("/bundle")) return Response.json({ name: "pc1", removed: true });
      if (path.includes("/switch")) return Response.json({ state: "waiting" }, { status: 202 });
      return Response.json({}, { status: 500 });
    },
    check: async () => PASSING,
  };
  return { deps, calls, daemonCalls, ghCalls };
}

describe("work-machine remove: the order of one approval's run", () => {
  test("(e) the approval, the keys, the policy, the user, the get-user check, the registry, the bundle, the logout, and the restart", async () => {
    const f = removeFakes({ registry: "pc0=owner/x,pc1=owner/app+owner/tools" });
    const r = await removeMachine(f.deps, REMOVE_OPTS);
    expect(r.code).toBe(0);
    expect(f.calls.map((c) => c.split(" ").slice(0, 3).join(" "))).toEqual([
      "login fake-profile",
      "iam list-access-keys --user-name",
      "iam list-user-tags --user-name",
      "iam delete-access-key --user-name",
      "iam list-attached-user-policies --user-name",
      "iam detach-user-policy --user-name",
      "iam delete-user --user-name",
      "iam get-user --user-name",
      "ssm get-parameter --name",
      "ssm put-parameter --name",
      "sso logout",
    ]);
    expect(f.calls.find((c) => c.startsWith("iam delete-access-key"))).toContain("--access-key-id AKIA" + "OLDKEYOLDKEY0001");
    expect(f.calls.find((c) => c.startsWith("ssm put-parameter"))).toContain("--value pc0=owner/x ");
    expect(f.daemonCalls).toEqual(["GET /api/work-machines", "DELETE /api/work-machines/pc1/bundle", "POST /api/work-machines/pc1/switch?removed=1"]);
  });

  test("(f) when the approval does not go through, no IAM or SSM call is made, the logout still runs, and nothing is removed or restarted", async () => {
    const f = removeFakes({ loginOk: false, registry: "pc1=owner/app" });
    const r = await removeMachine(f.deps, REMOVE_OPTS);
    expect(r.code).toBe(1);
    expect(f.calls).toEqual(["login fake-profile", "sso logout"]);
    expect(f.daemonCalls).toEqual(["GET /api/work-machines"]);
  });

  test("(g) a user that is already gone counts as removed: the registry and the bundle still go, and the run exits 0", async () => {
    const f = removeFakes({ userGone: true, registry: "pc0=owner/x,pc1=owner/app" });
    const r = await removeMachine(f.deps, REMOVE_OPTS);
    expect(r.code).toBe(0);
    expect(f.calls.some((c) => c.startsWith("iam delete-user") || c.startsWith("iam detach-user-policy") || c.startsWith("iam delete-access-key"))).toBe(false);
    expect(f.calls.find((c) => c.startsWith("ssm put-parameter"))).toContain("--value pc0=owner/x ");
    expect(f.daemonCalls).toContain("DELETE /api/work-machines/pc1/bundle");
  });

  test("(h) the user is still there after delete-user: the run fails, the bundle stays, nothing is restarted, and the logout runs", async () => {
    const f = removeFakes({ userStays: true, registry: "pc1=owner/app" });
    const r = await removeMachine(f.deps, REMOVE_OPTS);
    expect(r.code).toBe(1);
    expect(f.calls.some((c) => c.startsWith("ssm "))).toBe(false);
    expect(f.daemonCalls).toEqual(["GET /api/work-machines"]);
    expect(f.calls.at(-1)).toBe("sso logout");
  });

  test("(h2) a policy that was never attached (an add that stopped early) does not hold the user back", async () => {
    const f = removeFakes({ noPolicy: true, registry: "pc1=owner/app" });
    const r = await removeMachine(f.deps, REMOVE_OPTS);
    expect(r.code).toBe(0);
    expect(f.calls.some((c) => c.startsWith("iam detach-user-policy"))).toBe(false);
    expect(f.calls.some((c) => c.startsWith("iam delete-user"))).toBe(true);
  });

  test("(h3) a detach that answers NoSuchEntity counts as done", async () => {
    const f = removeFakes({ failAt: ["iam detach-user-policy", fail("An error occurred (NoSuchEntity) when calling the DetachUserPolicy operation")], registry: "pc1=owner/app" });
    const r = await removeMachine(f.deps, REMOVE_OPTS);
    expect(r.code).toBe(0);
    expect(f.calls.some((c) => c.startsWith("iam delete-user"))).toBe(true);
  });

  test("(h4) a user of the same name with another tag is left alone: no key, policy or user is deleted", async () => {
    const f = removeFakes({ otherTag: true, registry: "pc1=owner/app" });
    const r = await removeMachine(f.deps, REMOVE_OPTS);
    expect(r.code).toBe(1);
    expect(f.calls.some((c) => /^iam (delete|detach)/.test(c))).toBe(false);
    expect(f.calls.at(-1)).toBe("sso logout");
  });

  test("(i) the last machine's removal deletes the registry parameter (sb-env runs without it)", async () => {
    const f = removeFakes({ registry: "pc1=owner/app+owner/tools" });
    const r = await removeMachine(f.deps, REMOVE_OPTS);
    expect(r.code).toBe(0);
    expect(f.calls).toContain("ssm delete-parameter --name /switchboard/uplink-machines");
    expect(f.calls.some((c) => c.startsWith("ssm put-parameter"))).toBe(false);
  });

  test("(j) a failure after the user is gone (the bundle delete) still logs out and does not restart", async () => {
    const f = removeFakes({ registry: null });
    const inner = f.deps.daemon;
    f.deps.daemon = async (path, init) => (init?.method === "DELETE" ? Response.json({ error: "x" }, { status: 500 }) : inner(path, init));
    const r = await removeMachine(f.deps, REMOVE_OPTS);
    expect(r.code).toBe(1);
    expect(f.calls.at(-1)).toBe("sso logout");
    expect(f.daemonCalls.some((c) => c.includes("/switch"))).toBe(false);
  });

  test("(k) a logout that does not go through is a failure: nothing is restarted", async () => {
    const f = removeFakes({ failAt: ["sso logout", fail()], registry: null });
    const r = await removeMachine(f.deps, REMOVE_OPTS);
    expect(r.code).toBe(1);
    expect(f.daemonCalls.some((c) => c.includes("/switch"))).toBe(false);
  });

  test("with the setup off, exit 2 and no AWS call; a name that is not a machine name is refused before anything runs", async () => {
    const off = removeFakes({ enabled: false });
    expect((await removeMachine(off.deps, REMOVE_OPTS)).code).toBe(2);
    expect(off.calls).toEqual([]);
    const bad = removeFakes();
    expect((await removeMachine(bad.deps, { ...REMOVE_OPTS, machine: "../pc1" })).code).toBe(2);
    expect(bad.calls).toEqual([]);
  });

  test("the CLI's remove prints no secret and exits 0", async () => {
    const f = removeFakes({ registry: "pc1=owner/app" });
    const logs: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => logs.push(a.join(" "));
    let code: number;
    try {
      code = await workMachineCli(["remove", "pc1", "--profile", "fake-profile"], {}, f.deps);
    } finally {
      console.log = log;
    }
    expect(code).toBe(0);
    expect(logs.join("\n")).not.toContain("fake-profile");
    expect(logs.at(-1)).toBe("done");
  });
});

describe("removeFromRegistry", () => {
  test("takes the machine's entry out and keeps the others in order; no entry left is the empty value", () => {
    expect(removeFromRegistry("a=x/y,pc1=old/one,b=z/w", "pc1")).toBe("a=x/y,b=z/w");
    expect(removeFromRegistry("pc1=old/one", "pc1")).toBe("");
    expect(removeFromRegistry("a=x/y", "pc9")).toBe("a=x/y");
  });
});

describe("work-machine add and remove: the deploy keys", () => {
  test("(n) a re-add with fewer repositories deletes the keys of the repositories it drops, while the old entry still names them", async () => {
    const f = fakes({ registry: "pc0" });
    const inner = f.deps.aws;
    f.deps.aws = async (p, args) => (args.join(" ").includes("get-parameter --name /switchboard/uplink-machines") ? ok("pc0=owner/x,pc1=owner/app+owner/old") : inner(p, args));
    const gh: string[] = [];
    f.deps.gh = async (args) => {
      gh.push(args.join(" "));
      return ok(args.includes("-X") ? "" : JSON.stringify([[{ id: 31, title: "switchboard-machine-pc1" }]]));
    };
    const r = await addMachine(f.deps, { ...OPTS, repos: "owner/app" });
    expect(r.code).toBe(0);
    expect(gh).toContain("api -X DELETE repos/owner/old/keys/31");
    expect(gh.some((c) => c.includes("POST repos/owner/old/"))).toBe(false);
  });

  test("(o) remove of a machine whose registered repository is gone on GitHub (404) still takes it out of the registry", async () => {
    const f = removeFakes({ userGone: true, registry: "pc0=owner/x,pc1=owner/gone" });
    f.deps.gh = async (args) => (args.includes("-X") ? ok() : { ok: false, stdout: "", stderr: "gh: Not Found (HTTP 404)" });
    const r = await removeMachine(f.deps, REMOVE_OPTS);
    expect(r.code).toBe(0);
    expect(f.calls.find((c) => c.startsWith("ssm put-parameter"))).toContain("--value pc0=owner/x ");
    expect(r.steps.some((l) => l.includes("owner/gone"))).toBe(true);
  });

  test("(l) one read-only key per repository is made after the registry and before the bundle; the bundle carries their private halves and nothing else leaves", async () => {
    const f = fakes({ registry: "pc0" });
    let body = "";
    const inner = f.deps.daemon;
    f.deps.daemon = async (path, init) => {
      if (init?.method === "PUT") body = String(init.body);
      return inner(path, init);
    };
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(0);
    const posts = f.ghCalls.filter((c) => c.includes(" POST "));
    expect(posts).toEqual([
      "api -X POST repos/owner/app/keys -f title=switchboard-machine-pc1 -f key=ssh-ed25519 FAKEPUBLICKEY switchboard-machine-pc1 -F read_only=true",
      "api -X POST repos/owner/tools/keys -f title=switchboard-machine-pc1 -f key=ssh-ed25519 FAKEPUBLICKEY switchboard-machine-pc1 -F read_only=true",
    ]);
    expect(JSON.parse(body).deployKeys).toEqual([
      { repo: "owner/app", privateKey: FAKE_PRIVATE_KEY },
      { repo: "owner/tools", privateKey: FAKE_PRIVATE_KEY },
    ]);
    // the private half is in the bundle to the daemon only: no AWS call, no gh call and no step line holds it
    expect(f.calls.join("\n")).not.toContain("FAKE TEST KEY");
    expect(f.ghCalls.join("\n")).not.toContain("FAKE TEST KEY");
    expect(r.steps.join("\n")).not.toContain("FAKE TEST KEY");
    expect(f.daemonCalls).toEqual(["GET /api/work-machines", "PUT /api/work-machines/pc1/bundle", "POST /api/work-machines/pc1/checks", "POST /api/work-machines/pc1/switch"]);
  });

  test("(l2) a key that cannot be made stops the run before the bundle: the logout still runs and the switch is not asked", async () => {
    const f = fakes({ registry: "pc0" });
    f.deps.gh = async (args) => (args.includes("POST") ? fail("HTTP 422") : ok("[]"));
    const r = await addMachine(f.deps, OPTS);
    expect(r.code).toBe(1);
    expect(r.steps).toContain("NG: deploy key の作成（owner/app）");
    expect(f.daemonCalls).toEqual(["GET /api/work-machines"]);
    expect(f.calls.at(-1)).toBe("sso logout");
  });

  test("(m) remove deletes only the keys titled as this machine, on each of its repositories, before the registry entry goes", async () => {
    const f = removeFakes({ registry: "pc0=owner/x,pc1=owner/app+owner/tools" });
    f.deps.gh = async (args) => {
      f.ghCalls.push(args.join(" "));
      if (args.includes("-X")) return ok();
      return ok(JSON.stringify([[{ id: 11, title: "switchboard-machine-pc1" }], [{ id: 12, title: "someone-else" }]]));
    };
    const r = await removeMachine(f.deps, REMOVE_OPTS);
    expect(r.code).toBe(0);
    expect(f.ghCalls.filter((c) => c.includes("DELETE"))).toEqual([
      "api -X DELETE repos/owner/app/keys/11",
      "api -X DELETE repos/owner/tools/keys/11",
    ]);
    expect(f.calls.find((c) => c.startsWith("ssm put-parameter"))).toContain("--value pc0=owner/x ");
  });

  test("(m2) a key that cannot be deleted stops the remove before the registry entry goes; a re-run finds it again", async () => {
    const f = removeFakes({ registry: "pc0=owner/x,pc1=owner/app+owner/tools" });
    f.deps.gh = async (args) => (args.includes("-X") ? fail("HTTP 500") : ok(JSON.stringify([[{ id: 11, title: "switchboard-machine-pc1" }]])));
    const r = await removeMachine(f.deps, REMOVE_OPTS);
    expect(r.code).toBe(1);
    expect(f.calls.some((c) => c.startsWith("ssm put-parameter") || c.startsWith("ssm delete-parameter"))).toBe(false);
    expect(f.daemonCalls.some((c) => c.includes("/bundle"))).toBe(false);
    expect(f.calls.at(-1)).toBe("sso logout");
  });
});
