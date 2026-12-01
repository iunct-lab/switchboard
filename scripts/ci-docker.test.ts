// test-reads: none
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCKERD_WAIT_SECONDS, dockerSetupLines, dockerStepLines, dockerStopLines } from "./ci-docker";
import { setupFailure } from "./local-ci";
import { ciScript } from "./local-ci-offload";

const CREDS = { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/x", AWS_CONTAINER_AUTHORIZATION_TOKEN: "tok", CODEBUILD_AUTH_TOKEN: "tok", AWS_ACCESS_KEY_ID: "k" };

describe("dockerSetupLines", () => {
  const setup = dockerSetupLines().join("\n");

  test("starts the rootless daemon as the steps' user from an empty environment, on vfs", () => {
    expect(setup).toMatch(/setpriv --reuid=switchboard --regid=switchboard --init-groups env -i /);
    expect(setup).toContain("dockerd-rootless.sh --storage-driver vfs");
    // the daemon is told nothing of the build's credentials
    expect(setup).not.toMatch(/AWS_|CODEBUILD_/);
  });

  test("a daemon that does not answer stops the build in the script's own form", () => {
    expect(setup).toContain("sb-setup: dockerd が起動しない");
    expect(setup).toMatch(/exit 1/);
  });

  test("the steps get the daemon's socket, and the daemon ends with the steps", () => {
    expect(dockerStepLines()).toEqual(["export DOCKER_HOST=unix:///run/user/$(id -u)/docker.sock"]);
    expect(dockerStopLines().join("\n")).toContain("pkill -u switchboard");
  });
});

describe("ciScript with docker", () => {
  const lines = ciScript([{ run: "docker run --rm hello-world" } as never], {}).split("\n");
  const at = (re: RegExp) => lines.findIndex((l) => re.test(l));

  test("the daemon starts in the masked mount namespace, before the steps' PID namespace", () => {
    const mask = at(/mount -t tmpfs .* \/codebuild\/output\/tmp/);
    const daemon = at(/dockerd-rootless\.sh/);
    const wait = at(/sb-setup: dockerd が起動しない/);
    const steps = at(/unshare --pid --fork --mount-proc bash -c/);
    expect(mask).toBeGreaterThan(-1);
    expect(mask).toBeLessThan(daemon);
    expect(daemon).toBeLessThan(wait);
    expect(wait).toBeLessThan(steps);
    // the whole launcher is one heredoc, so all of it runs inside the one private mount namespace
    expect(at(/^cat > \/tmp\/sb-run\.sh/)).toBeLessThan(mask);
    expect(steps).toBeLessThan(at(/^SB_RUN_EOF$/));
  });

  test("the steps' namespace starts from an empty environment", () => {
    const launch = lines[at(/unshare --pid --fork --mount-proc bash -c/)];
    expect(launch).toMatch(/^env -i PATH="\$PATH" /);
    expect(launch).not.toMatch(/AWS_|CODEBUILD_/);
  });
});

// The root script is run in bash with its privileged commands stubbed; the stubs that start a process write the environment it got.
describe("the steps' user cannot read the build's credentials through docker", () => {
  // dockerHangs: the socket takes the connection and never answers; noDaemon: an image whose ci stage has no rootless dockerd
  const run = (opt: { dockerUnanswered?: true; dockerHangs?: true; noDaemon?: true } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "sb-ci-docker."));
    try {
      const bin = join(dir, "bin");
      const out = join(dir, "env");
      mkdirSync(bin);
      mkdirSync(out);
      const stub = (name: string, body: string) => {
        writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
        chmodSync(join(bin, name), 0o755);
      };
      for (const n of ["mkdir", "chown", "mount", "install", "tail"]) stub(n, ":");
      stub("pkill", `echo "$@" > ${out}/pkill`);
      stub("id", "echo 1000");
      stub("sleep", ":");
      // answers once the daemon (started in the background) has written its environment
      stub("docker", opt.dockerHangs ? "exec /bin/sleep 30" : opt.dockerUnanswered ? "exit 1" : `[ -f ${out}/dockerd ]`);
      // the daemon's start: the switch of user is dropped and `env -i` is real; the program it runs writes the environment it got
      stub("setpriv", `while [ $# -gt 0 ]; do case "$1" in --*) shift ;; *) break ;; esac; done; exec "$@"`);
      if (!opt.noDaemon) stub("dockerd-rootless.sh", `env > ${out}/dockerd`);
      // the real unshare's options are dropped; the one that starts the steps' namespace writes the environment it was started with
      stub("unshare", `while [ $# -gt 0 ]; do case "$1" in --propagation) shift 2 ;; -*) shift ;; *) break ;; esac; done
case "$1" in true) exit 0 ;; bash) case "$2" in -c) env > ${out}/steps-namespace ;; esac ;; esac
exec "$@"`);
      stub("su", `env > ${out}/su; head -n 1 ${join(dir, "sb-local-ci.sh")} | sed "s#/sb/tmp#${join(dir, "sbtmp")}#" | sh`);
      const script = ciScript([{ name: "x", run: "true" } as never], {})
        .replaceAll("/sb/tmp", join(dir, "sbtmp"))
        .replaceAll("/tmp/sb-local-ci.sh", join(dir, "sb-local-ci.sh"))
        .replaceAll("/tmp/sb-run.sh", join(dir, "sb-run.sh"))
        .replaceAll("/codebuild/output/tmp", join(dir, "cb"))
        .replaceAll("/home/switchboard/dockerd.log", join(dir, "dockerd.log"))
        // the daemon's own PATH is fixed text: the stub of its program goes first
        .replaceAll("PATH=/usr/local/bin:", `PATH=${bin}:/usr/local/bin:`)
        // the wait's limit: shortened only where the test expects the wait to fail (a second, so it does not take two minutes); the cases where the
        // daemon answers keep the real limit, so a slow start under load is not cut by a clock second turning over
        .replace(`+ ${DOCKERD_WAIT_SECONDS} ))`, opt.dockerUnanswered || opt.dockerHangs ? "+ 1 ))" : `+ ${DOCKERD_WAIT_SECONDS} ))`)
        // no daemon in the image: the program is named by a path that does not exist, wherever the machine running the test has one
        .replaceAll("dockerd-rootless.sh", opt.noDaemon ? join(dir, "absent", "dockerd-rootless.sh") : "dockerd-rootless.sh");
      mkdirSync(join(dir, "cb"));
      mkdirSync(join(dir, "sbtmp"));
      // a PATH without /usr/local/bin, so a dockerd-rootless.sh of the machine running the test is not found
      const path = (process.env.PATH ?? "").split(":").filter((d) => d !== "/usr/local/bin").join(":");
      const p = Bun.spawnSync(["sh", "-c", script], { cwd: dir, env: { PATH: `${bin}:${path}`, ...CREDS }, stdout: "pipe", stderr: "pipe", timeout: 30000 });
      const read = (f: string) => (existsSync(join(out, f)) ? readFileSync(join(out, f), "utf8") : "");
      return { code: p.exitCode, out: p.stdout.toString(), dockerd: read("dockerd"), namespace: read("steps-namespace"), su: read("su"), stopped: read("pkill") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("neither the daemon nor the steps' namespace holds a credential variable", () => {
    const r = run();
    expect(r.code).toBe(0);
    // the stubs ran (an empty read would also look clean)
    expect(r.dockerd).toContain("XDG_RUNTIME_DIR=");
    expect(r.namespace).toContain("PATH=");
    expect(r.su).not.toBe("");
    for (const name of Object.keys(CREDS)) {
      expect(r.dockerd).not.toContain(name);
      expect(r.namespace).not.toContain(name);
      expect(r.su).not.toContain(name);
    }
  });

  test("a daemon that does not answer ends the build before any step", () => {
    const r = run({ dockerUnanswered: true });
    expect(r.out).toContain("sb-setup: dockerd が起動しない");
    expect(r.code).toBe(1);
    expect(r.su).toBe("");
  });
  test("a daemon whose socket never answers still ends the build before any step, at the wait's limit", () => {
    const r = run({ dockerHangs: true });
    expect(r.out).toContain("sb-setup: dockerd が起動しない");
    expect(r.code).toBe(1);
    expect(r.su).toBe("");
  }, 30000);

  test("an image without the rootless daemon runs the steps without docker, with no setup failure", () => {
    const r = run({ noDaemon: true });
    expect(r.dockerd).toBe("");
    expect(r.su).not.toBe("");
    expect(setupFailure(r.out)).toBeUndefined();
    expect(r.code).toBe(0);
  });

  test("the steps' user's processes, the daemon's included, are stopped after the steps", () => {
    expect(run().stopped).toContain("-u switchboard");
  });
});
