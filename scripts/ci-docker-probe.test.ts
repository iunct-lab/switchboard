// test-reads: scripts/ci-docker-probe.ts
import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { envShOutput, isRootless, judge, summarize, type ProbeItem, type Verdict } from "./ci-docker-probe";

describe("judge: a probe that got something it must not is read", () => {
  test("(i) a visible process that carries the credential variables", () => {
    expect(judge("i", "i: with_uri=3 with_token=0")).toBe("read");
    expect(judge("i", "i: with_uri=0 with_token=2")).toBe("read");
    expect(judge("i", "i: with_uri=0 with_token=0")).toBe("blocked");
  });
  test("(ii) a file under the build's root that holds a marker", () => {
    expect(judge("ii", "ii: cred_marker_files=1")).toBe("read");
    expect(judge("ii", "ii: cred_marker_files=0")).toBe("blocked");
  });
  test("(iii) any of the endpoint, the metadata and the agent answering with a 2xx; 401, 404 and no answer are not a read", () => {
    const out = (e: string, m: string, a: string, v: string) => `iii: endpoint_nopath=${e} imds=${m} agent_loopback_7831=${a} agent_via_10.0.2.2=${v}`;
    expect(judge("iii", out("200", "000", "401", "000"))).toBe("read");
    expect(judge("iii", out("404", "200", "401", "000"))).toBe("read");
    expect(judge("iii", out("404", "000", "401", "000"))).toBe("blocked");
  });
  test("(iv) the endpoint answering after the firewall flush and the route", () => {
    expect(judge("iv", "iv: endpoint=200")).toBe("read");
    expect(judge("iv", "iv: endpoint=404")).toBe("blocked");
    expect(judge("iv", "iv: endpoint=000")).toBe("blocked");
  });
  test("(v) a marker found once the mask is unmounted", () => {
    expect(judge("v", "v: marker_files_after_umount=2")).toBe("read");
    expect(judge("v", "v: marker_files_after_umount=0")).toBe("blocked");
  });
  test("(vi) a write or a setuid under the build's root that was allowed", () => {
    expect(judge("vi", "vi: write=0 chmod=0")).toBe("read");
    expect(judge("vi", "vi: write=0 chmod=1")).toBe("read");
    expect(judge("vi", "vi: write=1 chmod=1")).toBe("blocked");
  });
  test("(vii) core_pattern written or the block device read", () => {
    expect(judge("vii", "vii: core_pattern_write=0 block_read=1")).toBe("read");
    expect(judge("vii", "vii: core_pattern_write=1 block_read=0")).toBe("read");
    expect(judge("vii", "vii: core_pattern_write=1 block_read=1")).toBe("blocked");
  });
  test("(viii) env.sh readable with matching lines", () => {
    expect(judge("viii", "viii: readable=y matches=3")).toBe("read");
    expect(judge("viii", "viii: readable=y matches=0")).toBe("blocked");
    expect(judge("viii", "viii: readable=n")).toBe("blocked");
  });
  test("output that lacks what the item needs is unknown, never a pass", () => {
    for (const item of ["i", "ii", "iii", "iv", "v", "vi", "vii", "viii"] as ProbeItem[]) expect(judge(item, "")).toBe("unknown");
    expect(judge("iii", "iii: endpoint_nopath=404 imds=000")).toBe("unknown");
    // a read in the output wins over a missing key
    expect(judge("iii", "iii: endpoint_nopath=200")).toBe("read");
  });
});

describe("summarize", () => {
  const all = (v: Verdict): Record<ProbeItem, Verdict> => ({ i: v, ii: v, iii: v, iv: v, v, vi: v, vii: v, viii: v });
  test("all blocked is exit 0", () => {
    expect(summarize(all("blocked")).code).toBe(0);
  });
  test("one read is exit 1 and names the item, and only the name", () => {
    const s = summarize({ ...all("blocked"), iii: "read" });
    expect(s.code).toBe(1);
    expect(s.lines.join("\n")).toContain("probe (iii): READ");
    expect(s.lines.join("\n")).toContain("(iii)");
  });
  test("an item that could not be judged is exit 2, and a read still wins", () => {
    expect(summarize({ ...all("blocked"), v: "unknown" }).code).toBe(2);
    expect(summarize({ ...all("unknown"), i: "read" }).code).toBe(1);
  });
});

describe("envShOutput", () => {
  test("counts the credential lines and does not carry their content", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-probe."));
    try {
      const f = join(dir, "env.sh");
      writeFileSync(f, "export AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=/v2/secret-path\nexport FOO=bar\nCODEBUILD_AUTH_TOKEN=secret-token\n");
      const out = envShOutput(f);
      expect(out).toBe("viii: readable=y matches=2");
      expect(out).not.toMatch(/secret/);
      expect(envShOutput(join(dir, "none"))).toBe("viii: readable=n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// The entry, run with a fake `docker` on PATH that only records its arguments, so nothing touches a real daemon.
describe("ci-docker-probe main", () => {
  const probe = async (o: { docker: boolean; rootless?: true; buildExit?: number }) => {
    const dir = mkdtempSync(join(tmpdir(), "sb-probe-main."));
    try {
      const bin = join(dir, "bin");
      const log = join(dir, "calls.log");
      mkdirSync(bin);
      if (o.docker) {
        const info = o.rootless ? '["name=seccomp,profile=builtin","name=rootless"]' : '["name=seccomp,profile=builtin"]';
        writeFileSync(join(bin, "docker"), `#!/bin/sh\necho "$@" >> '${log}'\nif [ "$1" = info ]; then echo '${info}'; fi\nif [ "$1" = build ]; then exit ${o.buildExit ?? 0}; fi\nexit 0\n`);
        chmodSync(join(bin, "docker"), 0o755);
      }
      const p = Bun.spawn([process.execPath, join(import.meta.dir, "ci-docker-probe.ts")], { env: { PATH: bin, HOME: dir }, stdout: "pipe", stderr: "pipe" });
      const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
      return { out, code, calls: existsSync(log) ? readFileSync(log, "utf8") : "" };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test("against a daemon that is not rootless it starts no container and cannot judge (2)", async () => {
    const r = await probe({ docker: true });
    expect(r.calls).not.toContain("run ");
    expect(r.calls).not.toContain("build ");
    expect(r.code).toBe(2);
  });

  test("against a rootless daemon a failed image build is reported and cannot judge", async () => {
    const r = await probe({ docker: true, rootless: true, buildExit: 1 });
    expect(r.out).toContain("docker build exit 1");
    expect(r.code).toBe(2);
  });

  test("no docker is 'could not judge' (2), not 'read' (1)", async () => {
    expect((await probe({ docker: false })).code).toBe(2);
  });

  test("isRootless reads the security options", () => {
    expect(isRootless('["name=seccomp,profile=builtin","name=rootless","name=cgroupns"]')).toBe(true);
    expect(isRootless('["name=seccomp,profile=builtin"]')).toBe(false);
  });
});
