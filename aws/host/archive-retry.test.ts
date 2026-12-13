// test-reads: aws/host/archive.sh

/** The hourly archive: a day counts as up from the upload on (archive.day), by the UTC day the run started; a line left running keeps its start. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { archiveProblem } from "../../packages/core/src/archive-status.ts";

const SCRIPT = resolve(import.meta.dir, "archive.sh");
let dir: string;

beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "review-archive-")); });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A HOME with a release that has events-archive, and fake outside commands. */
function setup(name: string, bun: string, aws = "") {
  const root = join(dir, name);
  const home = join(root, "home");
  const bin = join(root, "bin");
  const src = join(root, "repo", "packages", "core", "src");
  for (const d of [join(home, ".switchboard"), bin, src]) mkdirSync(d, { recursive: true });
  writeFileSync(join(src, "main.ts"), `"events-archive"\n`);
  writeFileSync(join(root, "host.env"), `SB_DATA_BUCKET=bucket\nSB_REPO_DIR=${join(root, "repo")}\n`);
  const fake = (n: string, body: string) => {
    writeFileSync(join(bin, n), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(bin, n), 0o755);
  };
  fake("aws", `echo "aws $*" >> "${root}/calls"; [ "$1" = ssm ] && echo age1recipient; ${aws}\nexit 0`);
  fake("bun", bun);
  fake("du", "exit 0");
  fake("df", "echo h; echo /dev/x 20000 17000 3000 85% /");
  const run = () => Bun.spawnSync(["bash", SCRIPT], { env: { PATH: `${bin}:/usr/bin:/bin`, SB_HOST_ENV: join(root, "host.env"), HOME: home }, stdout: "pipe", stderr: "pipe" });
  const uploads = () => readFileSync(join(root, "calls"), "utf8").split("\n").filter((l) => l.startsWith("aws s3 cp")).length;
  const sb = join(home, ".switchboard");
  return { root, sb, run, uploads, fake };
}

test("a failure after the archive went up does not upload a second archive the same day", () => {
  const t = setup("after-upload", `[ "$2" = export ] && { echo pkg > "$3"; exit 0; }; [ "$2" = events-archive ] && exit 1; exit 0`);
  t.run();
  t.run();
  expect(t.uploads()).toBe(1);
});

test("a run that ends after 00:00 UTC does not count as the new day's archive", () => {
  const t = setup("midnight", `[ "$2" = export ] && echo pkg > "$3"; exit 0`);
  const midnight = Date.UTC(2026, 11, 12) / 1000;
  const now = join(t.root, "now");
  t.fake("date", `case " $* " in *" -d "*) exec /usr/bin/date "$@";; *) exec /usr/bin/date -d "@$(cat "${now}")" "$@";; esac`);
  // the run starts at 23:58 and the upload ends at 00:03
  t.fake("aws", `echo "aws $*" >> "${t.root}/calls"; [ "$1" = ssm ] && echo age1recipient; [ "$1" = s3 ] && echo ${midnight + 180} > "${now}"; exit 0`);
  writeFileSync(now, `${midnight - 120}\n`);
  expect(t.run().exitCode).toBe(0);
  writeFileSync(now, `${midnight + 3600}\n`);
  expect(t.run().exitCode).toBe(0);
  expect(t.uploads()).toBe(2);
});

test("a run killed midway stays reported as stuck after the next hourly run is killed too", () => {
  // the fake export kills the script, as a kill of the whole unit does: the EXIT trap does not run
  const t = setup("stuck", `kill -9 $PPID`);
  writeFileSync(join(t.sb, "archive.status"), `running ${Math.floor(Date.now() / 1000) - 3 * 3600}\n`);
  expect(archiveProblem(t.sb)?.kind).toBe("stuck");
  t.run();
  expect(archiveProblem(t.sb)?.kind).toBe("stuck");
});
