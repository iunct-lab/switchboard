// test-reads: aws/host/host-update.sh
// A write that fails while a timer is being installed (no room on the disk, here a zero file-size limit for that one
// copy) must leave the previously installed unit as it was (the Task condition: a failed install leaves the previous unit).
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "review-timer-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const bin = join(dir, "bin");
function fake(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

test("a failed timer write keeps the installed unit", () => {
  for (const d of ["bin", "out", "units", "rel", "clone/aws/host"]) mkdirSync(join(dir, d), { recursive: true });
  writeFileSync(join(dir, "units", "sb-archive.timer"), "OLD archive timer\n");
  fake("aws", `case "$*" in *github-token*) echo t;; *) exit 254;; esac`);
  fake("git", `case "$1 $3" in
  "-C remote") echo https://github.com/o/r.git; exit 0;;
  "-C rev-parse") echo 2222222222222222222222222222222222222222; exit 0;;
  "-C merge-base") exit 0;;
esac
[ "$1" = clone ] || exit 0
for d; do :; done; mkdir -p "$d/aws/host"; echo ': new' > "$d/aws/host/host-update.sh"; echo 'NEW archive timer' > "$d/aws/host/sb-archive.timer"`);
  for (const n of ["systemctl", "systemd-run"]) fake(n, "exit 0");
  fake("install", `case "$*" in *.timer) ulimit -f 0;; esac\nexec /usr/bin/install "$@"`);
  const p = Bun.spawnSync(["bash", resolve(import.meta.dir, "host-update.sh")], {
    env: { PATH: `${bin}:/usr/bin:/bin`, SB_BIN_DIR: join(dir, "out"), SB_HOST_CLONE: join(dir, "clone"), SB_RELEASES_DIR: join(dir, "rel"), SB_UNIT_DIR: join(dir, "units"), SB_HOST_ENV: join(dir, "none") },
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(p.exitCode).toBe(0);
  expect(p.stderr.toString()).toContain("timer sb-archive.timer not installed");
  expect(readFileSync(join(dir, "units", "sb-archive.timer"), "utf8")).toBe("OLD archive timer\n");
});
