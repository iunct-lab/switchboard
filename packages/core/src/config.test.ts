import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, loadUplink, UPLINK_PREVIEW } from "./config.ts";

const made: string[] = [];
const dir = (parent: string, prefix: string) => {
  const d = mkdtempSync(join(parent, prefix));
  made.push(d);
  return d;
};
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

describe("reposDir", () => {
  test("next to the development checkout by default; SWITCHBOARD_REPOS_DIR names another place", () => {
    const home = dir(tmpdir(), "sb-config-");
    const c = loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_REPO_ROOT: "/srv/code/switchboard" });
    expect(c.reposDir).toBe("/srv/code");
    expect(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_REPO_ROOT: "/srv/code/switchboard", SWITCHBOARD_REPOS_DIR: "/home/switchboard/repos/" }).reposDir).toBe("/home/switchboard/repos");
  });
});

describe("repoRoot", () => {
  test("a release directory next to releases/current is read as the link; another directory is kept as given", () => {
    const home = dir(tmpdir(), "sb-config-");
    const releases = join(home, "releases");
    const sha = "a".repeat(40);
    mkdirSync(join(releases, sha), { recursive: true });
    mkdirSync(join(releases, "b".repeat(40)));
    symlinkSync("b".repeat(40), join(releases, "current"));
    expect(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_REPO_ROOT: join(releases, sha) }).repoRoot).toBe(join(releases, "current"));
    expect(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_REPO_ROOT: join(releases, "current") }).repoRoot).toBe(join(releases, "current"));
    // the candidate sb-rescue starts on a release is that release, not the running one `current` still names
    expect(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_REPO_ROOT: join(releases, sha), SWITCHBOARD_CANDIDATE: "1" }).repoRoot).toBe(join(releases, sha));
    // a release id under a folder that is not `releases`, even with a `current` beside it; a name that is not a release id: as given
    mkdirSync(join(home, "code", sha), { recursive: true });
    symlinkSync(sha, join(home, "code", "current"));
    expect(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_REPO_ROOT: join(home, "code", sha) }).repoRoot).toBe(join(home, "code", sha));
    mkdirSync(join(releases, "current-not"), { recursive: true });
    expect(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_REPO_ROOT: join(releases, "current-not") }).repoRoot).toBe(join(releases, "current-not"));
  });
});

describe("knowledgeDir", () => {
  test("a temporary data folder keeps Knowledge inside it, not in the user's ~/Knowledge", () => {
    const home = dir(tmpdir(), "sb-config-");
    expect(loadConfig({ SWITCHBOARD_HOME: home }).knowledgeDir).toBe(join(home, "Knowledge"));
  });

  test("a temporary database alone counts as temporary", () => {
    const home = dir(homedir(), ".sb-config-test-");
    const db = join(dir(tmpdir(), "sb-config-db-"), "switchboard.db");
    expect(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_DB: db }).knowledgeDir).toBe(join(home, "Knowledge"));
  });

  test("SWITCHBOARD_KNOWLEDGE wins over the temporary default", () => {
    const home = dir(tmpdir(), "sb-config-");
    const knowledge = dir(tmpdir(), "sb-config-k-");
    expect(loadConfig({ SWITCHBOARD_HOME: home, SWITCHBOARD_KNOWLEDGE: knowledge }).knowledgeDir).toBe(knowledge);
  });

  test("a data folder outside the temp area keeps the default ~/Knowledge", () => {
    const home = dir(homedir(), ".sb-config-test-");
    expect(loadConfig({ SWITCHBOARD_HOME: home }).knowledgeDir).toBe(join(homedir(), "Knowledge"));
  });
});

describe("dockerdIdleMs", () => {
  test("dockerd idle wait defaults to 10 minutes", () => {
    expect(loadConfig({ SWITCHBOARD_HOME: tmpdir() }).dockerdIdleMs).toBe(10 * 60_000);
  });
  test("dockerd idle wait is overridden by SWITCHBOARD_DOCKERD_IDLE_MIN; a non-number or 0 or less keeps the default", () => {
    expect(loadConfig({ SWITCHBOARD_HOME: tmpdir(), SWITCHBOARD_DOCKERD_IDLE_MIN: "3" }).dockerdIdleMs).toBe(3 * 60_000);
    for (const bad of ["x", "0", "-5", ""]) expect(loadConfig({ SWITCHBOARD_HOME: tmpdir(), SWITCHBOARD_DOCKERD_IDLE_MIN: bad }).dockerdIdleMs).toBe(10 * 60_000);
  });
});

describe("the uplink's time limits", () => {
  test("the uplink's own requests end at 600 s unless SWITCHBOARD_UPLINK_CALL_TIMEOUT_S says otherwise, and the lease store's limit is a value of its own", () => {
    const receive = { ...UPLINK_PREVIEW, SWITCHBOARD_UPLINK: "receive" };
    expect(loadUplink(receive)).toMatchObject({ uplinkCallTimeoutMs: 600_000, leaseCallTimeoutMs: 20_000 });
    expect(loadUplink({ ...receive, SWITCHBOARD_UPLINK_CALL_TIMEOUT_S: "1800" })).toMatchObject({ uplinkCallTimeoutMs: 1_800_000, leaseCallTimeoutMs: 20_000 });
    expect(loadUplink({ ...receive, SWITCHBOARD_LEASE_CALL_TIMEOUT_S: "5" })).toMatchObject({ uplinkCallTimeoutMs: 600_000, leaseCallTimeoutMs: 5_000 });
    // a value that is not a positive number is the default, as for the other limits
    expect(loadUplink({ ...receive, SWITCHBOARD_UPLINK_CALL_TIMEOUT_S: "0" }).uplinkCallTimeoutMs).toBe(600_000);
  });
});

describe("workMachineSetup", () => {
  test("on only for exactly SWITCHBOARD_WORK_MACHINE_SETUP=on; never on a candidate", () => {
    const home = dir(tmpdir(), "sb-config-");
    const on = (extra: Record<string, string>) => loadConfig({ SWITCHBOARD_HOME: home, ...extra }).workMachineSetup;
    expect(on({})).toBe(false);
    expect(on({ SWITCHBOARD_WORK_MACHINE_SETUP: "on" })).toBe(true);
    for (const value of ["", "On", "1", "true", "on "]) expect({ value, on: on({ SWITCHBOARD_WORK_MACHINE_SETUP: value }) }).toEqual({ value, on: false });
    expect(on({ SWITCHBOARD_WORK_MACHINE_SETUP: "on", SWITCHBOARD_CANDIDATE: "1" })).toBe(false);
  });
});

describe("the uplink.json the work machine's hand-over writes (uplink.json)", () => {
  // The file the hand-over puts in <home>/work-machine/: the values an EC2 sb-env would give a sending daemon.
  const withFile = (uplink: Record<string, unknown>) => {
    const home = dir(tmpdir(), "switchboard-test-uplinkjson-");
    mkdirSync(join(home, "work-machine"), { recursive: true });
    writeFileSync(join(home, "work-machine", "uplink.json"), JSON.stringify(uplink));
    return home;
  };
  const uplink = { machine: "pc1", bucket: "fake-bucket", region: "ap-northeast-1", instanceUrl: "https://example.invalid", repos: ["owner/app"] };

  test("the file alone makes a send daemon, with the credentials file and the profile for the aws child", () => {
    const home = withFile(uplink);
    const c = loadConfig({ SWITCHBOARD_HOME: home });
    expect(c.uplink).toMatchObject({ mode: "send", machine: "pc1", bucket: "fake-bucket" });
    expect(c.uplink.awsEnv).toEqual({ AWS_SHARED_CREDENTIALS_FILE: join(home, "work-machine", "aws-credentials"), AWS_PROFILE: "switchboard-machine", AWS_DEFAULT_REGION: "ap-northeast-1" });
  });

  test("SWITCHBOARD_UPLINK in the environment wins over the file, and no aws environment is added", () => {
    const home = withFile(uplink);
    const c = loadConfig({ SWITCHBOARD_HOME: home, ...UPLINK_PREVIEW, SWITCHBOARD_UPLINK: "receive", SWITCHBOARD_MACHINE: "instance" });
    expect(c.uplink).toMatchObject({ mode: "receive", machine: "instance" });
    expect(c.uplink.awsEnv).toBeUndefined();
  });

  test("with no file the daemon is as before: no mode and no aws environment", () => {
    const c = loadConfig({ SWITCHBOARD_HOME: dir(tmpdir(), "switchboard-test-uplinkjson-none-") });
    expect(c.uplink.mode).toBeNull();
    expect(c.uplink.awsEnv).toBeUndefined();
  });

  test("a file that is not a work machine's uplink stops the start, it is not read as no file", () => {
    const home = withFile({ machine: "../x", bucket: "fake-bucket", region: "ap-northeast-1" });
    expect(() => loadConfig({ SWITCHBOARD_HOME: home })).toThrow(/uplink\.json/);
    writeFileSync(join(home, "work-machine", "uplink.json"), '{"machine": "pc1", "buck');
    expect(() => loadConfig({ SWITCHBOARD_HOME: home })).toThrow(/uplink\.json is not JSON/);
  });
});
