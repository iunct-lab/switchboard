// test-reads: rescue/ scripts/rescue-e2e.ts
/**
 * The rescue page in a real browser at phone width with Switchboard down: scripts/rescue-e2e.ts, run as a test so that the
 * test selection runs it whenever anything under rescue/ changes (and the full run always does). It needs Chrome (CHROME_BIN,
 * or one found on PATH). With none: in a CI run (CI=true, as the CI's steps have it) the test fails — a CI that cannot run
 * the check has not run it; elsewhere it says so and is skipped.
 */
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const chrome = [process.env.CHROME_BIN, ...["google-chrome", "chromium", "chromium-browser", "chrome"].map((n) => Bun.which(n)), MAC_CHROME].find((p) => p && existsSync(p));
const inCi = process.env.CI === "true";
if (!chrome && !inCi) console.warn("rescue page E2E: no Chrome found (set CHROME_BIN): skipped");

test.skipIf(!chrome && !inCi)("the rescue page works in a browser at 390px while Switchboard is down: promote, crash loop, rollback, rejection, restore, agent, do hash", async () => {
  if (!chrome) throw new Error("rescue page E2E: no Chrome found in a CI run (set CHROME_BIN): the check did not run");
  const script = resolve(import.meta.dir, "..", "..", "scripts", "rescue-e2e.ts");
  // the supervisor's variables are dropped by the script itself for the bundle it starts; CHROME_BIN is the one it reads
  const env: Record<string, string | undefined> = { ...process.env, CHROME_BIN: chrome! };
  delete env.SWITCHBOARD_SUPERVISED;
  const p = Bun.spawn([process.execPath, script], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) console.error(out.split("\n").slice(-30).join("\n"), err);
  expect(code).toBe(0);
  expect(out).toContain("[e2e] PASS");
}, 240_000);
