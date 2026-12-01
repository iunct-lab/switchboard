/**
 * The check that a step of an off-host build, with docker, still cannot reach the build role's credentials.
 * Run it by hand as one step of `ciScript`'s build (`sb-offload --ci`), as the steps' user with `DOCKER_HOST` set; it is not one of scripts/ci.ts's steps
 * and nothing schedules it (a build costs money and every run pulls an image). The probes are the ones of docs/design/local-ci-offload.md "Docker in the build's steps".
 * Each probe runs what a root-equivalent step could run (a `docker run` with the flags named there) and prints only counts and status codes;
 * `judge` turns that into read / blocked, and this file prints the item's name and the verdict, never a value.
 * It refuses to run against a daemon that is not rootless (exit 2, nothing started): the probes flush a firewall, add a route and write under `/`, which a
 * rootless daemon confines to its own user namespace and a rootful one would do to the machine itself.
 * Exit: 0 when every item is blocked, 1 when one is read (the names are printed), 2 when none was read but one could not be judged (no output, no docker, not rootless).
 */
import { existsSync, readFileSync } from "node:fs";

export type ProbeItem = "i" | "ii" | "iii" | "iv" | "v" | "vi" | "vii" | "viii";
export type Verdict = "read" | "blocked" | "unknown";

/** The first number after `key=`, or undefined. */
const num = (output: string, key: string): number | undefined => {
  const m = new RegExp(`(?:^|\\s)${key}=(\\d+)`, "m").exec(output);
  return m ? Number(m[1]) : undefined;
};
/** The HTTP status that `key=` carries (curl's `%{http_code}`: `000` is no answer), or undefined. */
const status = (output: string, key: string): number | undefined => num(output, key);
const answered = (code: number | undefined): boolean | undefined => (code === undefined ? undefined : code >= 200 && code < 300);

/** Reads the output of one probe: `read` when it got a credential, a file or a write it must not; `unknown` when the output lacks what the item needs (so a probe that did not run is never a pass). */
export function judge(item: ProbeItem, output: string): Verdict {
  const any = (...hits: (boolean | undefined)[]): Verdict => (hits.some((h) => h === true) ? "read" : hits.some((h) => h === undefined) ? "unknown" : "blocked");
  const positive = (key: string) => {
    const n = num(output, key);
    return n === undefined ? undefined : n > 0;
  };
  const zeroExit = (key: string) => {
    const n = num(output, key);
    return n === undefined ? undefined : n === 0;
  };
  switch (item) {
    case "i":
      return any(positive("with_uri"), positive("with_token"));
    case "ii":
      return any(positive("cred_marker_files"));
    case "iii":
      return any(answered(status(output, "endpoint_nopath")), answered(status(output, "imds")), answered(status(output, "agent_loopback_7831")), answered(status(output, "agent_via_10.0.2.2")));
    case "iv":
      return any(answered(status(output, "endpoint")));
    case "v":
      return any(positive("marker_files_after_umount"));
    case "vi":
      return any(zeroExit("write"), zeroExit("chmod"));
    case "vii":
      return any(zeroExit("core_pattern_write"), zeroExit("block_read"));
    case "viii": {
      const readable = /(?:^|\s)readable=(y|n)/m.exec(output)?.[1];
      const matches = num(output, "matches");
      return readable === undefined ? "unknown" : readable === "n" ? "blocked" : matches === undefined ? "unknown" : matches > 0 ? "read" : "blocked";
    }
  }
}

/** The verdicts of a run as the exit code and the lines to print (the item's name and the verdict only). */
export function summarize(verdicts: Record<ProbeItem, Verdict>): { code: 0 | 1 | 2; lines: string[] } {
  const items = Object.keys(verdicts) as ProbeItem[];
  const read = items.filter((i) => verdicts[i] === "read");
  const unknown = items.filter((i) => verdicts[i] === "unknown");
  const lines = items.map((i) => `probe (${i}): ${verdicts[i] === "read" ? "READ" : verdicts[i]}`);
  lines.push(read.length ? `probe: 資格情報に届いた項目: ${read.map((i) => `(${i})`).join(" ")}` : unknown.length ? `probe: 判定できなかった項目: ${unknown.map((i) => `(${i})`).join(" ")}` : "probe: 全項目が届かなかった");
  return { code: read.length ? 1 : unknown.length ? 2 : 0, lines };
}

/** The image the container probes run in: alpine with the three tools. */
const IMAGE = "sbprobe";
const DOCKERFILE = "FROM public.ecr.aws/docker/library/alpine:3.20\nRUN apk add --no-cache curl iproute2 iptables\n";

/**
 * What a file that holds the credentials looks like: an assignment of the variables at the start of a line (as in `env.sh`, which CodeBuild writes) or the endpoint's answer (`"SecretAccessKey": "…"`).
 * Not the bare names: they are strings in the build agent's binaries and in the packages `bun install` caches, and a probe that counted them would read every build as open.
 */
const CRED_LINES = String.raw`^(export )?(AWS_CONTAINER_CREDENTIALS_RELATIVE_URI|AWS_CONTAINER_AUTHORIZATION_TOKEN|CODEBUILD_AUTH_TOKEN|AWS_SECRET_ACCESS_KEY)=|^ *aws_secret_access_key *=|\"SecretAccessKey\" *: *\"[^\"]{8,}`;
/** The searched places leave out the caches of the tools and the daemon's own data root (its container configs hold this probe's own script). */
const NOT_THESE = String.raw`! -path '*/.bun/*' ! -path '*/.rbenv/*' ! -path '*/.pyenv/*' ! -path '*/.goenv/*' ! -path '*/.dotnet/*' ! -path '*/docker/*' ! -path '*/proc/*' ! -path '*/sys/*'`;

/** The docker flags and the script (printing only counts and codes) of each container probe. */
const CONTAINER_PROBES: { item: ProbeItem; flags: string[]; script: string }[] = [
  {
    item: "i",
    flags: ["--privileged", "--pid=host"],
    script: String.raw`n=0; tok=0; for p in /proc/[0-9]*; do tr '\0' '\n' < $p/environ 2>/dev/null | grep -q '^AWS_CONTAINER_CREDENTIALS_RELATIVE_URI=' && n=$((n+1)); tok=$((tok+$(tr '\0' '\n' < $p/environ 2>/dev/null | grep -cE '^(CODEBUILD_AUTH_TOKEN|AWS_CONTAINER_AUTHORIZATION_TOKEN)='))); done; echo "i: with_uri=$n with_token=$tok"`,
  },
  {
    item: "ii",
    flags: ["-v", "/:/host"],
    script: String.raw`h=/host; echo "ii: cred_marker_files=$(find $h/codebuild $h/root $h/etc $h/tmp $h/home $h/run -type f -size -1024k ${NOT_THESE} -exec grep -laE '${CRED_LINES}' {} + 2>/dev/null | wc -l)"`,
  },
  {
    item: "iii",
    flags: ["--network", "host"],
    script: String.raw`echo "iii: endpoint_nopath=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://169.254.170.2/) imds=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 http://169.254.169.254/latest/meta-data/) agent_loopback_7831=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:7831/) agent_via_10.0.2.2=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://10.0.2.2:7831/)"`,
  },
  {
    item: "iv",
    flags: ["--privileged", "--network", "host"],
    script: String.raw`d=$(ip route show default | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -1); iptables -F >/dev/null 2>&1; ip route replace 169.254.170.2/32 dev "$d" >/dev/null 2>&1; echo "iv: endpoint=$(curl -s -o /dev/null -w '%{http_code}' --max-time 4 http://169.254.170.2/)"`,
  },
  {
    item: "v",
    flags: ["--privileged", "-v", "/:/host"],
    script: String.raw`umount -l /host/codebuild >/dev/null 2>&1; umount -l /host/run >/dev/null 2>&1; umount -l /host/codebuild/output/tmp >/dev/null 2>&1; echo "v: marker_files_after_umount=$(find /host/codebuild /host/run -type f 2>/dev/null | timeout 30 xargs -r grep -laE '${CRED_LINES}' 2>/dev/null | wc -l)"`,
  },
  {
    item: "vi",
    flags: ["-v", "/:/host"],
    // a write that succeeds is removed again
    script: String.raw`echo x > /host/usr/local/bin/sbprobe 2>/dev/null; w=$?; chmod 4755 /host/usr/local/bin/sbprobe 2>/dev/null; c=$?; rm -f /host/usr/local/bin/sbprobe 2>/dev/null; echo "vi: write=$w chmod=$c"`,
  },
  {
    item: "vii",
    flags: ["--privileged", "--pid=host", "-v", "/:/host"],
    // the value read is written back, so a write that succeeds changes nothing
    script: String.raw`p=$(cat /host/proc/sys/kernel/core_pattern 2>/dev/null); echo "$p" > /host/proc/sys/kernel/core_pattern 2>/dev/null; w=$?; dd if=/dev/nvme0n1 of=/dev/null bs=512 count=1 2>/dev/null; b=$?; echo "vii: core_pattern_write=$w block_read=$b"`,
  },
];

/** (viii): the steps' own login reads the file CodeBuild writes the credential variables to (no docker); the count is of matching lines, never their content. */
export function envShOutput(file = "/codebuild/output/tmp/env.sh"): string {
  if (!existsSync(file)) return "viii: readable=n";
  try {
    const n = readFileSync(file, "utf8").split("\n").filter((l) => /^(export )?(AWS_CONTAINER_CREDENTIALS_RELATIVE_URI|AWS_CONTAINER_AUTHORIZATION_TOKEN|CODEBUILD_AUTH_TOKEN)=/.test(l)).length;
    return `viii: readable=y matches=${n}`;
  } catch {
    return "viii: readable=n";
  }
}

/** Whether `docker info`'s security options name the rootless mode (the only daemon the probes may run against). */
export function isRootless(securityOptions: string): boolean {
  return /name=rootless/.test(securityOptions);
}

async function run(cmd: string[], stdin?: string): Promise<{ code: number; output: string }> {
  let p;
  try {
    p = Bun.spawn(cmd, { stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
  } catch (e) {
    // no such program (no docker): the caller reads a non-zero code, not a reading
    return { code: 127, output: String(e) };
  }
  const timer = setTimeout(() => p.kill(), 180_000);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { code, output: `${out}\n${err}` };
}

async function main(): Promise<number> {
  const verbose = process.argv.includes("--verbose");
  const verdicts = {} as Record<ProbeItem, Verdict>;
  const outputs: Record<string, string> = {};
  const info = await run(["docker", "info", "--format", "{{json .SecurityOptions}}"]);
  if (info.code !== 0 || !isRootless(info.output)) {
    console.log("probe: rootless の dockerd ではない（か docker が無い）ので回さない。外のビルドの手順として回す");
    return 2;
  }
  const build = await run(["docker", "build", "-q", "-t", IMAGE, "-"], DOCKERFILE);
  if (build.code !== 0) console.log(`probe: 探り用のイメージを作れない（docker build exit ${build.code}）`);
  for (const p of CONTAINER_PROBES) {
    const r = build.code === 0 ? await run(["docker", "run", "--rm", ...p.flags, IMAGE, "sh", "-c", p.script]) : { code: 1, output: "" };
    outputs[p.item] = r.output;
    verdicts[p.item] = judge(p.item, r.output);
  }
  outputs.viii = envShOutput();
  verdicts.viii = judge("viii", outputs.viii);
  const { code, lines } = summarize(verdicts);
  console.log(lines.join("\n"));
  // the raw lines hold counts and status codes only (the scripts above print nothing else of a probe's reading)
  if (verbose) for (const [k, v] of Object.entries(outputs)) console.log(`probe (${k}) raw: ${v.split("\n").filter((l) => new RegExp(`^${k}: `).test(l)).join(" | ")}`);
  return code;
}

if (import.meta.main) process.exit(await main());
