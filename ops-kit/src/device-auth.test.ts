// test-reads: ops-kit/bin/device-auth
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findApproval, redact, runDeviceAuth, WITHHELD } from "./device-auth.ts";

const BIN = join(import.meta.dir, "../bin/device-auth");
// Made-up values, never a real login
const URL_ = "https://device.login.example/activate";
const CODE = ["ABCD", "EFGH"].join("-");

let dir: string;
let login: string;
let server: ReturnType<typeof Bun.serve>;
let calls: Array<{ method: string; auth: string | null; body: unknown }>;
let answer = 200;
let answerBody: unknown = null;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ops-kit.device-auth."));
  // A login like the cloud CLIs': the URL and the code (ANSI coloured), then waits until the person approves (here: a file appears)
  login = join(dir, "login.ts");
  writeFileSync(
    login,
    `const [done] = process.argv.slice(2);
console.log("Attempting to open your browser. If it does not open, visit:");
console.log("\\x1b[94m${URL_}\\x1b[0m");
console.log("Then enter the code:");
console.log("\\x1b[1m${CODE}\\x1b[0m");
console.error("waiting for the approval…");
while (!(await Bun.file(done).exists())) await Bun.sleep(20);
console.log("Successfully logged in.");
`,
  );
  // The code comes well after the URL (a CLI that asks the server first), five characters in its second group
  writeFileSync(
    join(dir, "late.ts"),
    `const [done] = process.argv.slice(2);
console.log("visit ${URL_}");
await Bun.sleep(1500);
console.log("ABCD-EFGHI");
while (!(await Bun.file(done).exists())) await Bun.sleep(20);
`,
  );
  writeFileSync(join(dir, "token"), "key-from-the-file\n");
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      calls.push({ method: req.method, auth: req.headers.get("authorization"), body: req.method === "POST" ? await req.json() : null });
      return Response.json(answerBody, { status: answer });
    },
  });
});
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function run(args: string[], env: Record<string, string | undefined>, approveAfterPosts = 1) {
  calls = [];
  const done = join(dir, `done-${Math.random()}`);
  const p = Bun.spawn([BIN, ...args.map((a) => a.replace("$DONE", done))], { env: { ...process.env, DEVICE_AUTH_URL: undefined, DEVICE_AUTH_TOKEN_FILE: undefined, ...env }, stdout: "pipe", stderr: "pipe" });
  if (approveAfterPosts > 0) {
    for (let i = 0; i < 300 && calls.filter((c) => c.method === "POST").length < approveAfterPosts; i++) await Bun.sleep(20);
    writeFileSync(done, "");
  }
  const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code, out, err, done };
}

/** Runs `fn` with AWS_CONFIG_FILE on a made-up config holding one account id, which it is given bare. */
async function withHostAccount<T>(fn: (id: string) => Promise<T> | T): Promise<T> {
  const id = ["8642", "9753", "1086"].join("");
  const dir = mkdtempSync(join(tmpdir(), "device-auth.aws."));
  writeFileSync(join(dir, "config"), `[profile x-admin]\nsso_account_id = ${id}\n`);
  const saved = process.env.AWS_CONFIG_FILE;
  process.env.AWS_CONFIG_FILE = join(dir, "config");
  try {
    return await fn(id);
  } finally {
    if (saved === undefined) delete process.env.AWS_CONFIG_FILE;
    else process.env.AWS_CONFIG_FILE = saved;
    rmSync(dir, { recursive: true });
  }
}

describe("findApproval / redact", () => {
  test("the URL and the code on its own line (ANSI coloured); the code of a URL's user_code; a code inside a URL is not one", () => {
    expect(findApproval(`visit:\n\x1b[94m${URL_}\x1b[0m\ncode:\n\x1b[1m${CODE}\x1b[0m\n`)).toEqual({ url: URL_, code: CODE });
    expect(findApproval(`open https://d.example/a?user_code=${CODE}&x=1 now`)).toEqual({ url: `https://d.example/a?user_code=${CODE}&x=1`, code: CODE });
    expect(findApproval(`https://d.example/a?state=WXYZ-12345`)).toEqual({ url: "https://d.example/a?state=WXYZ-12345" });
    expect(findApproval("open https://d.example/device and enter ABCD-EFGHI")).toEqual({ url: "https://d.example/device", code: "ABCD-EFGHI" });
    expect(findApproval("nothing here")).toEqual({});
  });

  test("redact withholds the values (a URL holding the code whole) and every line findSecrets hits", () => {
    const text = `go to ${URL_}?user_code=${CODE}\nenter ${CODE}\naws_secret_access_key = ${"a".repeat(40)}\nok\n`;
    const r = redact(text, [CODE, `${URL_}?user_code=${CODE}`]);
    expect(r).not.toContain(CODE);
    expect(r).not.toContain(URL_);
    expect(r).not.toContain("a".repeat(40));
    expect(r).toBe(`go to ${WITHHELD}\nenter ${WITHHELD}\n[伏せた行]\nok\n`);
  });

  test("redact withholds a line holding an account id of the host's AWS config, written bare", async () => {
    const out = await withHostAccount((id) => redact(`account list\n${id}\nok\n`, []));
    expect(out).toBe("account list\n[伏せた行]\nok\n");
  });
});

describe("ops-kit/bin/device-auth", () => {
  test("the URL and code go to the address with the key from the file; the output has neither; approval ends with exit 0 and a DELETE", async () => {
    const r = await run(["--", "bun", login, "$DONE"], { DEVICE_AUTH_URL: `http://127.0.0.1:${server.port}/api/tasks/t1/device-auth`, DEVICE_AUTH_TOKEN_FILE: join(dir, "token") });
    expect(r.code).toBe(0);
    const post = calls.find((c) => c.method === "POST");
    expect(post?.auth).toBe("Bearer key-from-the-file");
    // the command as shown, cut at 200 characters: a long TMPDIR (local-ci's under ~/.cache) makes it longer
    const command = `bun ${login} ${r.done}`;
    expect(post?.body).toMatchObject({ url: URL_, code: CODE, command: command.length > 200 ? `${command.slice(0, 199)}…` : command });
    expect((post?.body as { expiresInSec: number }).expiresInSec).toBeGreaterThan(590);
    expect(calls.at(-1)?.method).toBe("DELETE");
    expect(r.out + r.err).not.toContain(CODE);
    expect(r.out + r.err).not.toContain("login.example");
    expect(r.out).toContain(WITHHELD);
    expect(r.out).toContain("Successfully logged in.");
  });

  test("a command over 200 characters is shown as its first 199 characters and …", async () => {
    const long = "x".repeat(220);
    const r = await run(["--", "bun", login, "$DONE", long], { DEVICE_AUTH_URL: `http://127.0.0.1:${server.port}/api/tasks/t1/device-auth` });
    expect(r.code).toBe(0);
    const shown = (calls.find((c) => c.method === "POST")?.body as { command: string }).command;
    expect(shown).toHaveLength(200);
    expect(shown.at(-1)).toBe("…");
    expect(shown.slice(0, 199)).toBe(`bun ${login} ${r.done} ${long}`.slice(0, 199));
    expect(shown).not.toContain(long);
  });

  test("a code after the URL was sent alone: still withheld, and sent again with the code", async () => {
    const r = await run(["--", "bun", join(dir, "late.ts"), "$DONE"], { DEVICE_AUTH_URL: `http://127.0.0.1:${server.port}/x` }, 2);
    expect(r.code).toBe(0);
    expect(r.out + r.err).not.toContain("ABCD-EFGHI");
    expect(r.out + r.err).not.toContain("login.example");
    const posts = calls.filter((c) => c.method === "POST").map((c) => c.body as { url: string; code?: string });
    expect(posts.map((p) => p.code)).toEqual([undefined, "ABCD-EFGHI"]);
    expect(posts[0]?.url).toBe(URL_);
  }, 10_000);

  test.each([
    ["on expiry", ["--expires-in", "1"], 200, 124],
    ["when the hand-over is refused", [], 500, 2],
  ])("%s what the command started is stopped too", async (_name, opts, status, exit) => {
    const pidFile = join(dir, "left.pid");
    answer = status;
    const started = Date.now();
    const r = await run([...opts, "--", "sh", "-c", `sleep 30 & echo $! > ${pidFile}; echo ${URL_}; echo ${CODE}; wait`], { DEVICE_AUTH_URL: `http://127.0.0.1:${server.port}/x` }, 0).finally(() => (answer = 200));
    expect(r.code).toBe(exit);
    if (exit === 124) {
      expect(Date.now() - started).toBeLessThan(4000); // what the command left behind does not hold device-auth
      expect((calls.find((c) => c.method === "POST")?.body as { expiresInSec: number }).expiresInSec).toBe(1);
      expect(calls.at(-1)?.method).toBe("DELETE");
      expect(r.err).toContain("期限");
      expect(r.out + r.err).not.toContain(CODE);
    }
    const pid = Number(await Bun.file(pidFile).text());
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 50 && alive(); i++) await Bun.sleep(20);
    expect(alive()).toBe(false);
  }, 10_000);

  test("device-auth stopped by a signal stops what the command started too, and DELETEs", async () => {
    calls = [];
    const pidFile = join(dir, "left-abort.pid");
    const p = Bun.spawn([BIN, "--", "sh", "-c", `sleep 30 & echo $! > ${pidFile}; echo ${URL_}; echo ${CODE}; wait`], { env: { ...process.env, DEVICE_AUTH_URL: `http://127.0.0.1:${server.port}/x` }, stdout: "pipe", stderr: "pipe" });
    for (let i = 0; i < 300 && !calls.some((c) => c.method === "POST"); i++) await Bun.sleep(20);
    p.kill("SIGTERM");
    await p.exited;
    const pid = Number(await Bun.file(pidFile).text());
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 50 && alive(); i++) await Bun.sleep(20);
    expect(alive()).toBe(false);
    expect(calls.at(-1)?.method).toBe("DELETE");
  }, 10_000);

  test("no DEVICE_AUTH_URL: exit 2 and the command never runs", async () => {
    const marker = join(dir, "ran");
    const r = await run(["--", "bun", "-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "")`], {}, 0);
    expect(r.code).toBe(2);
    expect(r.err).toContain("Task の会話で聞いて止めて");
    expect(existsSync(marker)).toBe(false);
    expect(calls).toEqual([]);
  });

  test("the address refuses the hand-over: the command is stopped, exit 2, nothing of the values in the output", async () => {
    answer = 409;
    try {
      const r = await run(["--", "bun", login, "$DONE"], { DEVICE_AUTH_URL: `http://127.0.0.1:${server.port}/x` }, 0);
      expect(r.code).toBe(2);
      expect(r.err).toContain("HTTP 409");
      expect(r.out + r.err).not.toContain(CODE);
      expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    } finally {
      answer = 200;
    }
  });

  test("not armed: the command and what it started are stopped, exit 75, the message on stderr, no value in the output", async () => {
    const pidFile = join(dir, "left-not-armed.pid");
    answer = 409;
    answerBody = { error: "not armed" };
    try {
      const r = await run(["--", "sh", "-c", `sleep 30 & echo $! > ${pidFile}; echo ${URL_}; echo ${CODE}; wait`], { DEVICE_AUTH_URL: `http://127.0.0.1:${server.port}/x` }, 0);
      expect(r.code).toBe(75);
      expect(r.err).toContain("利用者の合図");
      expect(r.err).toContain("reason auth");
      expect(r.out + r.err).not.toContain(CODE);
      expect(r.out + r.err).not.toContain("login.example");
      expect(calls.filter((c) => c.method === "POST")).toHaveLength(1);
      // nothing was taken, so there is nothing to take off (a DELETE could clear another run's wait of the same Task)
      expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
      const pid = Number(await Bun.file(pidFile).text());
      const alive = () => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 50 && alive(); i++) await Bun.sleep(20);
      expect(alive()).toBe(false);
    } finally {
      answer = 200;
      answerBody = null;
    }
  }, 10_000);

  test("a code without a URL is asked of the daemon first: not armed stops the command with exit 75, and the probe carries no value", async () => {
    answer = 409;
    answerBody = { error: "not armed" };
    try {
      const r = await run(["--", "sh", "-c", `echo ${CODE}; sleep 30`], { DEVICE_AUTH_URL: `http://127.0.0.1:${server.port}/x` }, 0);
      expect(r.code).toBe(75);
      expect(r.out + r.err).not.toContain(CODE);
      const posts = calls.filter((c) => c.method === "POST");
      expect(posts).toEqual([{ method: "POST", auth: null, body: { probe: true } }]);
      expect(calls.filter((c) => c.method === "DELETE")).toHaveLength(0);
    } finally {
      answer = 200;
      answerBody = null;
    }
  }, 10_000);

  test("a code before its URL, and the daemon fails the probe (not a refusal): the command is stopped, exit 2, no value in the output", async () => {
    answer = 500;
    answerBody = null;
    try {
      const r = await run(["--", "sh", "-c", `echo ${CODE}; sleep 30`], { DEVICE_AUTH_URL: `http://127.0.0.1:${server.port}/x` }, 0);
      expect(r.code).toBe(2);
      expect(r.err).toContain("HTTP 500");
      expect(r.out + r.err).not.toContain(CODE);
    } finally {
      answer = 200;
      answerBody = null;
    }
  }, 10_000);

  test("a code before its URL with a signal: the probe is accepted, the URL and code follow, and the command is not stopped", async () => {
    answer = 200;
    answerBody = null;
    const r = await run(["--", "sh", "-c", `echo ${CODE}; sleep 0.3; echo ${URL_}; sleep 0.3`], { DEVICE_AUTH_URL: `http://127.0.0.1:${server.port}/x` }, 0);
    expect(r.code).toBe(0);
    expect(r.out + r.err).not.toContain(CODE);
    expect(calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([{ probe: true }, expect.objectContaining({ url: URL_, code: CODE })]);
  }, 10_000);

  test("already logged in: the command exits 0 without printing a URL, nothing is posted, exit 0", async () => {
    const r = await run(["--", "bun", "-e", `console.log("Already logged in")`], { DEVICE_AUTH_URL: `http://127.0.0.1:${server.port}/x` }, 0);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Already logged in");
    expect(calls).toEqual([]);
  });

  test("no command, or a bad --expires-in: exit 2 with the usage", async () => {
    for (const args of [["--"], ["--expires-in", "0", "--", "true"], ["--expires-in", "901", "--", "true"]]) {
      const r = await run(args, { DEVICE_AUTH_URL: `http://127.0.0.1:${server.port}/x` }, 0);
      expect(r.code).toBe(2);
      expect(r.err).toContain("使い方");
    }
  });
});

test("not armed after an accepted URL: the wait already shown is taken off (DELETE), exit 75, no value in the output", async () => {
  const methods: string[] = [];
  let posts = 0;
  // the URL alone is taken; the next hand-over is refused
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      methods.push(req.method);
      if (req.method !== "POST" || ++posts === 1) return Response.json(null);
      return Response.json({ error: "not armed" }, { status: 409 });
    },
  });
  try {
    let out = "";
    const io = { out: (s: string) => void (out += s), err: (s: string) => void (out += s) };
    const script = "echo https://login.example/device; sleep 2; echo QQQQ-ZZZZ; sleep 30";
    const code = await runDeviceAuth(["--", "sh", "-c", script], { ...process.env, DEVICE_AUTH_URL: `http://127.0.0.1:${server.port}/x` }, io);
    expect(code).toBe(75);
    expect(methods).toEqual(["POST", "POST", "DELETE"]);
    expect(out).not.toContain("QQQQ-ZZZZ");
    expect(out).not.toContain("login.example/device");
  } finally {
    server.stop(true);
  }
}, 15_000);
