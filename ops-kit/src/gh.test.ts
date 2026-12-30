// test-reads: ops-kit/src/gh.ts
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { noWriteTargets } from "./config.ts";
import { callMetric, fakeGh, GhError, waitMessage, GithubRetryState, outageOf, parseIncluded, realGh, repoOf, responseOf, retryAtFromResponse, type GithubCallMetric } from "./gh.ts";

const dirs: string[] = [];
const saved: Record<string, string | undefined> = {};
// The machine's global and system git config (url.<base>.insteadOf) would rewrite what `git remote get-url` answers.
const isolate = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
beforeEach(() => {
  for (const [k, v] of Object.entries(isolate)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const k of Object.keys(isolate)) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});
function repoWithOrigin(url: string | null, publicTarget?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "ops-kit-gh-"));
  dirs.push(dir);
  Bun.spawnSync(["git", "init", "-q"], { cwd: dir, env: { ...process.env } });
  if (url) Bun.spawnSync(["git", "remote", "add", "origin", url], { cwd: dir, env: { ...process.env } });
  if (publicTarget) writeFileSync(join(dir, "ops.config.json"), JSON.stringify({ publicSync: { target: publicTarget } }));
  return dir;
}

describe("repoOf", () => {
  test("GH_REPO in each form gh accepts", async () => {
    for (const v of ["example/repo", "github.com/example/repo", "https://github.com/example/repo"]) {
      expect(await repoOf(fakeGh([]), { GH_REPO: v }, tmpdir())).toEqual({ owner: "example", name: "repo" });
    }
  });

  test("without GH_REPO, the origin remote (ssh or https, with or without .git)", async () => {
    for (const url of ["git@github.com:example/repo.git", "https://github.com/example/repo", "https://github.com/example/repo.git"]) {
      expect(await repoOf(fakeGh([]), {}, repoWithOrigin(url))).toEqual({ owner: "example", name: "repo" });
    }
  });

  test("without either, gh repo view", async () => {
    const gh = fakeGh([() => "example/repo\n"]);
    expect(await repoOf(gh, {}, repoWithOrigin(null))).toEqual({ owner: "example", name: "repo" });
    expect(gh.calls[0]).toEqual({ kind: "run", args: ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"] });
  });

  // Synthetic names only: acme/widget is published, acme/widget-dev is its development repository, someone/widget a fork.
  describe("a clone of the public copy", () => {
    const git = (dir: string, ...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: dir, env: { ...process.env } });
    const refused = async (p: Promise<unknown>) => {
      const e = await p.then(() => null, (err: unknown) => err);
      expect(e).toBeInstanceOf(GhError);
      expect((e as Error).message).toContain("gh repo set-default");
      expect((e as Error).message).toContain("GH_REPO");
    };

    test("as cloned (origin = the public copy) stops", async () => {
      await refused(repoOf(fakeGh([]), {}, repoWithOrigin("https://github.com/acme/widget.git", "acme/widget")));
    });

    test("a fork's clone (origin = the fork, upstream = the public copy) goes to the fork", async () => {
      const dir = repoWithOrigin("https://github.com/someone/widget.git", "acme/widget");
      git(dir, "remote", "add", "upstream", "https://github.com/acme/widget.git");
      expect(await repoOf(fakeGh([]), {}, dir)).toEqual({ owner: "someone", name: "widget" });
    });

    test("the remote gh repo set-default chose wins over origin", async () => {
      const dir = repoWithOrigin("https://github.com/acme/widget.git", "acme/widget");
      git(dir, "remote", "add", "mine", "git@github.com:someone/widget.git");
      git(dir, "config", "remote.mine.gh-resolved", "base");
      expect(await repoOf(fakeGh([]), {}, dir)).toEqual({ owner: "someone", name: "widget" });
    });

    test("GH_REPO: the public copy stops, another goes", async () => {
      const dir = repoWithOrigin("https://github.com/acme/widget.git", "acme/widget");
      await refused(repoOf(fakeGh([]), { GH_REPO: "acme/widget" }, dir));
      await refused(repoOf(fakeGh([]), { GH_REPO: "https://github.com/Acme/Widget" }, dir));
      expect(await repoOf(fakeGh([]), { GH_REPO: "someone/widget" }, dir)).toEqual({ owner: "someone", name: "widget" });
    });

    test("the development repository, whose publicSync names the public copy, goes", async () => {
      expect(await repoOf(fakeGh([]), {}, repoWithOrigin("https://github.com/acme/widget-dev.git", "acme/widget"))).toEqual({ owner: "acme", name: "widget-dev" });
    });

    test("a tree without publicSync goes", async () => {
      expect(await repoOf(fakeGh([]), {}, repoWithOrigin("https://github.com/acme/widget.git"))).toEqual({ owner: "acme", name: "widget" });
    });

    test("gh repo view naming the public copy stops too", async () => {
      await refused(repoOf(fakeGh([() => "acme/widget\n"]), {}, repoWithOrigin(null, "acme/widget")));
    });
  });
});

describe("noWrite: a clone marked ops-kit.noWrite", () => {
  const foreign = () => {
    const dir = repoWithOrigin(null);
    Bun.spawnSync(["git", "remote", "add", "upstream", "https://github.com/someone/widget.git"], { cwd: dir, env: { ...process.env } });
    Bun.spawnSync(["git", "config", "--add", "ops-kit.noWrite", "Someone/Widget"], { cwd: dir, env: { ...process.env } });
    return dir;
  };

  test("noWrite: the default (upstream only) stops, with the reason", async () => {
    const e = await repoOf(fakeGh([() => "someone/widget\n"]), {}, foreign()).then(() => null, (err: unknown) => err);
    expect(e).toBeInstanceOf(GhError);
    expect((e as Error).message).toContain("ops-kit.noWrite");
    expect((e as Error).message).toContain("someone/widget");
  });

  test("noWrite: GH_REPO elsewhere goes, an unmarked clone goes", async () => {
    expect(await repoOf(fakeGh([]), { GH_REPO: "me/widget" }, foreign())).toEqual({ owner: "me", name: "widget" });
    expect(await repoOf(fakeGh([]), {}, repoWithOrigin("https://github.com/someone/widget.git"))).toEqual({ owner: "someone", name: "widget" });
  });

  test("noWrite: origin is mine and upstream is marked → repoOf is mine, writes to upstream stop", async () => {
    // a workspace with its own private copy: origin is the copy, gh's default chosen on it
    const dir = foreign();
    Bun.spawnSync(["git", "remote", "add", "origin", "https://github.com/me/widget.git"], { cwd: dir, env: { ...process.env } });
    expect(await repoOf(fakeGh([]), {}, dir)).toEqual({ owner: "me", name: "widget" });
    Bun.spawnSync(["git", "config", "remote.origin.gh-resolved", "base"], { cwd: dir, env: { ...process.env } });
    expect(await repoOf(fakeGh([]), {}, dir)).toEqual({ owner: "me", name: "widget" });
    const e = await repoOf(fakeGh([]), { GH_REPO: "someone/widget" }, dir).then(() => null, (err: unknown) => err);
    expect((e as Error).message).toContain("ops-kit.noWrite");
  });

  test("noWrite: noWriteTargets lists the public copy and every mark once, lower-cased; outside git it is empty", () => {
    const dir = repoWithOrigin(null, "Acme/Widget");
    for (const v of ["someone/widget", "https://github.com/Someone/Widget.git", "other/thing"]) Bun.spawnSync(["git", "config", "--add", "ops-kit.noWrite", v], { cwd: dir, env: { ...process.env } });
    expect(noWriteTargets(dir)).toEqual(["acme/widget", "someone/widget", "other/thing"]);
    expect(noWriteTargets("/nonexistent")).toEqual([]);
  });
});

describe("GitHub limits", () => {
  const now = 1_000_000;
  const kindOf = (stdout: string, stderr: string) => retryAtFromResponse(responseOf(stdout, stderr), now);

  test("parseIncluded: status, headers (lower case) and body; output without a status line is all body", () => {
    expect(parseIncluded("HTTP/2.0 404 Not Found\r\nX-Ratelimit-Remaining: 4756\r\n\r\n{\"message\":\"Not Found\"}")).toEqual({ status: 404, headers: { "x-ratelimit-remaining": "4756" }, body: '{"message":"Not Found"}' });
    expect(parseIncluded('{"data":{}}')).toEqual({ headers: {}, body: '{"data":{}}' });
  });

  test("outageOf: only what waiting mends — the network, a timeout, a 5xx, a limit with its end; never a 401 / 403 / 404, a permission or a limit with no end", () => {
    const of = (stdout: string, stderr: string) => outageOf(responseOf(stdout, stderr), now);
    const reset = Math.floor(now / 1000) + 600;
    // for now
    expect(of("", "HTTP 502: Bad Gateway (https://api.github.com/graphql)")).toEqual({ kind: "transient", until: null });
    expect(of("HTTP/2.0 503 Service Unavailable\n\n{}", "")).toMatchObject({ kind: "transient" });
    expect(of("", "Post \"https://api.github.com/graphql\": net/http: request canceled (Client.Timeout exceeded while awaiting headers) timed out")).toMatchObject({ kind: "transient" });
    for (const net of ["error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com", "Post \"https://api.github.com/graphql\": dial tcp: lookup api.github.com: no such host", "fatal: unable to access 'https://github.com/o/r.git/': Could not resolve host: github.com", "ssh: connect to host github.com port 22: Connection refused"]) expect([net, of("", net)]).toEqual([net, { kind: "network", until: null }]);
    expect(of(`HTTP/2.0 403 Forbidden\nX-Ratelimit-Remaining: 0\nX-Ratelimit-Reset: ${reset}\n\n{"message":"API rate limit exceeded"}`, "")).toEqual({ kind: "primary", until: reset * 1000 });
    expect(of("HTTP/2.0 403 Forbidden\nRetry-After: 60\n\n{\"message\":\"You have exceeded a secondary rate limit\"}", "")).toEqual({ kind: "secondary", until: now + 60_000 });
    // not for now: the token's, the configuration's or the request's own
    for (const stays of [
      "HTTP 401: Bad credentials (https://api.github.com/graphql)",
      "HTTP 403: Resource not accessible by personal access token (https://api.github.com/repos/o/r/commits/x/check-runs)",
      "HTTP 404: Not Found (https://api.github.com/repos/o/r)",
      "HTTP 422: Validation Failed (https://api.github.com/repos/o/r/pulls)",
      "GraphQL: Your token has not been granted the required scopes; must have admin permission",
      "To get started with GitHub CLI, please run:  gh auth login",
      "GraphQL: API rate limit exceeded for user ID 1.", // a limit, but GitHub gave no end: nothing to wait for
      "gh: command not found",
      "",
    ]) expect([stays, of("", stays)]).toEqual([stays, null]);
    // a 4xx whose text happens to say "timeout" is still the request's own
    expect(of("HTTP/2.0 404 Not Found\n\n{\"message\":\"workflow timed out\"}", "")).toBeNull();
    // a limit whose end is already past is no wait
    expect(of(`HTTP/2.0 403 Forbidden\nX-Ratelimit-Remaining: 0\nX-Ratelimit-Reset: ${Math.floor(now / 1000) - 5}\n\n{}`, "")).toBeNull();
  });

  test("retryAtFromResponse: Retry-After, then X-RateLimit-Reset; null when GitHub gives no time", () => {
    expect(kindOf("HTTP/2.0 429 Too Many Requests\nRetry-After: 30\n\n{}", "gh: (HTTP 429)")).toEqual({ kind: "primary", at: now + 30_000 });
    expect(kindOf("HTTP/2.0 403 Forbidden\nX-Ratelimit-Remaining: 0\nX-Ratelimit-Reset: 2000\n\n{\"message\":\"API rate limit exceeded\"}", "gh: API rate limit exceeded (HTTP 403)")).toEqual({ kind: "primary", at: 2_000_000 });
    expect(kindOf('HTTP/2.0 200 OK\n\n{"errors":[{"type":"RATE_LIMITED","message":"API rate limit exceeded"}]}', "gh: API rate limit exceeded")).toEqual({ kind: "primary", at: null });
    expect(kindOf("HTTP/2.0 403 Forbidden\nRetry-After: 60\n\n{\"message\":\"You have exceeded a secondary rate limit.\"}", "")).toEqual({ kind: "secondary", at: now + 60_000 });
    expect(kindOf("", "gh: You have exceeded a secondary rate limit. (HTTP 403)")).toEqual({ kind: "secondary", at: null });
    expect(kindOf("", "gh: Bad Gateway (HTTP 502)")).toEqual({ kind: "transient", at: null });
    expect(kindOf("", "Post \"https://api.github.com/graphql\": read tcp: connection reset by peer")).toEqual({ kind: "transient", at: null });
    expect(kindOf('HTTP/2.0 200 OK\n\n{"errors":[{"message":"Something went wrong while executing your query. Please include `AE90:1` when reporting this issue."}]}', "gh: Something went wrong while executing your query. Please include `AE90:1` when reporting this issue.")).toEqual({ kind: "transient", at: null });
  });

  test("retryAtFromResponse: 401 and a 403 without a limit are auth; other failures are not classified", () => {
    expect(kindOf("", "gh: Bad credentials (HTTP 401)")).toEqual({ kind: "auth", at: null });
    expect(kindOf("HTTP/2.0 403 Forbidden\n\n{\"message\":\"Resource not accessible by integration\"}", "")).toEqual({ kind: "auth", at: null });
    expect(kindOf("", "To get started with GitHub CLI, please run:  gh auth login")).toEqual({ kind: "auth", at: null });
    expect(kindOf("", "gh: Not Found (HTTP 404)")).toBeNull();
    expect(kindOf("", "gh: Field 'nope' doesn't exist on type 'User'")).toBeNull();
  });

  test("GithubRetryState: GitHub's time, else 60 s doubling to 15 min; auth not waited for; a success clears; keys apart", () => {
    let t = now;
    const s = new GithubRetryState(() => t);
    expect(s.failed("github.com", { status: 429, headers: { "Retry-After": "90" } })).toEqual({ kind: "primary", until: now + 90_000 });
    expect(s.waiting("github.com")).toEqual({ until: now + 90_000, reason: "primary" });
    expect(s.waiting("ghe.example")).toBeNull();
    t = now + 90_000;
    expect(s.waiting("github.com")).toBeNull();
    const waits: number[] = [];
    for (let i = 0; i < 7; i++) waits.push(s.failed("github.com", { status: 502 })!.until! - t);
    expect(waits).toEqual([120_000, 240_000, 480_000, 900_000, 900_000, 900_000, 900_000]); // the 429 was the first
    expect(s.failed("github.com", { status: 401, message: "Bad credentials" })).toEqual({ kind: "auth", until: null });
    expect(s.failed("github.com", { status: 404 })).toBeNull();
    s.succeeded("github.com", t); // a call begun before the failure was recorded (or in its millisecond) leaves the wait
    expect(s.waiting("github.com")).not.toBeNull();
    s.succeeded("github.com", t + 1);
    expect(s.waiting("github.com")).toBeNull();
    expect(s.failed("github.com", { status: 503 })!.until).toBe(t + 60_000);
    // a reset already past is no time: the fallback
    s.succeeded("github.com", t + 1);
    expect(s.failed("github.com", { headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1" } })).toEqual({ kind: "primary", until: t + 60_000 });
  });
});

describe("realGh's measures", () => {
  test("a call refused during a wait is one `waited` measure, and gh is not started", async () => {
    const state = new GithubRetryState();
    state.failed("github.com", { status: 429, headers: { "retry-after": "600" } });
    const ms: GithubCallMetric[] = [];
    const saved = process.env.GH_HOST;
    delete process.env.GH_HOST;
    try {
      await expect(realGh(state, (m) => ms.push(m)).run(["issue", "view", "7", "-R", "acme/app"])).rejects.toBeInstanceOf(GhError);
    } finally {
      if (saved !== undefined) process.env.GH_HOST = saved;
    }
    expect(ms).toEqual([expect.objectContaining({ op: "issue view", kind: "waited", failure: "primary", ok: false })]);
  });

  test("a call that reached gh is one `call` measure with its limit headers (a fake gh on PATH, in a child process)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-kit-gh-"));
    dirs.push(dir);
    writeFileSync(join(dir, "gh"), '#!/bin/sh\nprintf "HTTP/2.0 200 OK\\nX-Ratelimit-Remaining: 42\\nX-Ratelimit-Resource: core\\n\\n{}"\n', { mode: 0o755 });
    const script = `import { realGh } from ${JSON.stringify(join(import.meta.dir, "gh.ts"))}; const ms = []; await realGh(undefined, (m) => ms.push(m)).api("repos/acme/app/issues/7"); console.log(JSON.stringify(ms));`;
    const r = Bun.spawnSync([process.execPath, "-e", script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
    expect(r.stderr.toString()).toBe("");
    expect(JSON.parse(r.stdout.toString())).toEqual([expect.objectContaining({ op: "api rest", kind: "call", repo: "acme/app", ok: true, remaining: 42, resource: "core", cost: null })]);
  });
});

describe("realGh's remote wait", () => {
  // a fake gh on PATH that writes a line to a log for every call and answers with `answer` (a shell snippet)
  function fake(answer: string) {
    const dir = mkdtempSync(join(tmpdir(), "ops-kit-gh-"));
    dirs.push(dir);
    const log = join(dir, "calls.log");
    writeFileSync(join(dir, "gh"), `#!/bin/sh\necho "$*" >> ${log}\n${answer}\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${dir}:${path}`;
    return { calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []), restore: () => { process.env.PATH = path; } };
  }

  test("realGh reads the app's wait", async () => {
    const until = Date.now() + 600_000;
    const asked: string[] = [];
    const reported: Array<[string, number | null]> = [];
    let wait: { until: number; reason: "primary" | "secondary" | "transient" } | null = { until, reason: "secondary" };
    const remote = { waiting: async () => (asked.push("wait"), wait), report: async (kind: "primary" | "secondary" | "transient", at: number | null) => void reported.push([kind, at]) };
    const saved = process.env.GH_HOST;
    delete process.env.GH_HOST;
    const gh = fake("echo '[]'");
    try {
      const client = realGh(undefined, undefined, remote);
      // a read is refused with the reason and the time while the app waits, and gh is not started
      await expect(client.run(["pr", "view", "7", "-R", "acme/app"])).rejects.toThrow(waitMessage({ until, reason: "secondary" }));
      await expect(client.graphql("query { viewer { login } }", {})).rejects.toThrow(waitMessage({ until, reason: "secondary" }));
      expect(gh.calls()).toEqual([]);
      // a write is not asked about the wait and goes
      asked.length = 0;
      await client.run(["issue", "comment", "7", "-b", "x"]);
      await client.graphql("mutation { x }", {}).catch(() => undefined);
      expect([asked, gh.calls()]).toEqual([[], ["issue comment 7 -b x", "api graphql --include --input -"]]);
      // no wait: the read goes
      wait = null;
      expect(await client.run(["pr", "view", "7", "-R", "acme/app"])).toBe("[]\n");
      // a limit this client meets is told: its kind (and the time when GitHub gave one), not the call
      const limited = fake("echo 'gh: API rate limit exceeded (HTTP 429)' >&2; exit 1");
      await expect(realGh(undefined, undefined, remote).run(["pr", "list", "-R", "acme/app"])).rejects.toBeInstanceOf(GhError);
      limited.restore();
      // GitHub gave no time: none is told (this client's own backoff stays its own)
      expect(reported).toEqual([["primary", null]]);
      // a 4xx whose message only has outage-like words is the request's own: nothing is told
      const invalid = fake("echo 'gh: Validation Failed: timeout must be a number (HTTP 422)' >&2; exit 1");
      await expect(realGh(undefined, undefined, remote).run(["pr", "list", "-R", "acme/app"])).rejects.toBeInstanceOf(GhError);
      invalid.restore();
      expect(reported).toEqual([["primary", null]]);
    } finally {
      gh.restore();
      if (saved !== undefined) process.env.GH_HOST = saved;
    }
  });
});

describe("realGh through the front of gh", () => {
  test("a call is recorded once: the front does not send what realGh's own measure sends (a fake app and a fake gh behind ops-kit/bin/gh)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ops-kit-gh-"));
    dirs.push(dir);
    writeFileSync(join(dir, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
    const key = join(dir, "key");
    writeFileSync(key, "k\n");
    const got: unknown[] = [];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => (new URL(req.url).pathname === "/api/github/wait" ? Response.json({ until: null }) : (got.push(await req.json()), new Response("{}", { status: 202 }))) });
    try {
      const script = `import { realGh } from ${JSON.stringify(join(import.meta.dir, "gh.ts"))}; import { postGithubCall } from ${JSON.stringify(join(import.meta.dir, "gh-calls.ts"))}; const sent = []; await realGh(undefined, (m) => sent.push(postGithubCall(m, process.env))).run(["pr", "list", "-R", "acme/app"]); await Promise.all(sent);`;
      const front = join(import.meta.dir, "../bin");
      const p = Bun.spawn([process.execPath, "-e", script], { cwd: dir, env: { ...process.env, OPS_KIT_GH_RECORDED: undefined, BACKLOG_URL: `http://127.0.0.1:${server.port}/api/backlog`, BACKLOG_TOKEN_FILE: key, OPS_KIT_TASK_ID: "t-1", PATH: `${front}:${dir}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
      const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
      expect(err).toBe("");
      expect(code).toBe(0);
      expect(got).toEqual([expect.objectContaining({ op: "pr list", repo: "acme/app", ok: true, taskId: "t-1" })]);
    } finally {
      server.stop(true);
    }
  }, 20_000);
});

test("callMetric: the op is the command and its subcommand, never an argument", () => {
  for (const [args, op] of [
    [["pr", "view", "12"], "pr view"],
    [["issue", "list"], "issue list"],
    [["stack", "push"], "stack push"],
    [["stack", "--version"], "stack --version"],
    [["--version"], "--version"],
    [["api", "repos/acme/app"], "api rest"],
    [["api", "graphql", "-f", "query={ viewer { login } }"], "api graphql"],
    // the second word is an argument, a flag with a value, or not a name
    [["browse", "an-argument", "--no-browser"], "browse"],
    [["co", "a-branch"], "co"],
    [["some-extension", "an-argument"], "some-extension"],
    [["pr", "-R", "acme/app", "view"], "pr"],
    [["pr", "--repo=acme/app", "view"], "pr"],
    [["-R", "acme/app", "pr", "view"], "other"],
    [["--repo=acme/app", "pr", "view"], "other"],
    [[], "other"],
  ] as Array<[string[], string]>) expect([args, callMetric(args, "", "", 0, 1).op]).toEqual([args, op]);
});
