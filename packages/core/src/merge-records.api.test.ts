// test-reads: none
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { writeWorkspaceConfigs } from "./workspace-config.ts";
import { mergeRecordsRoutes } from "./routes/merge-records.ts";
import { OWNER } from "./merge-grants.ts";
import { NO_GH, NO_HISTORY, fakeAdapter, j, startServer } from "./api-test-harness.ts";
import { mergeHistory, mergeRecords, tagCiRecords } from "../../../ops-kit/src/merge-records.ts";
import { judge, readGitlabPr, readPr } from "../../../scripts/merge-gate.ts";

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);

describe("GET /api/merge-records", () => {
  const boot = async () => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-merge-records-"));
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter([{ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/tmp" }, { t: "session.end", status: "ok" }])], { port: 0, selfdevChecks: false, gh: NO_GH });
    const b = `http://127.0.0.1:${c.server.port}`;
    writeFileSync(join(h, "client-token"), "k\n");
    const meta = ((await fetch(`${b}/api/workspaces`).then(j)) as Array<{ id: string; kind: string }>).find((w) => w.kind === "meta")!;
    const task = (action: "direct" | "complete") => c.tasks.create({ workspaceId: meta.id, cwd: c.db.getWorkspace(meta.id)!.path, title: `#9 ${action}`, prompt: "p", runner: "claude", stage: { issue: 9, action } });
    const opened = (taskId: string, n: number) => {
      c.db.appendEvent(taskId, { t: "tool.call", id: `o${n}`, name: "Bash", input: { command: "gh pr create --fill" }, summary: "gh pr create" });
      c.db.appendEvent(taskId, { t: "tool.result", id: `o${n}`, ok: true, summary: `https://github.com/Acme/App/pull/${n}` });
    };
    return { b, c, tokenFile: join(h, "client-token"), task, opened, stop: async () => { await c.stop(); rmSync(h, { recursive: true, force: true }); } };
  };
  const get = (b: string, q: string) => fetch(`${b}/api/merge-records?${q}`);

  test("answers the jobs of the PR, the grant of the head and whether the app started the Task as direct", async () => {
    const x = await boot();
    try {
      const t = x.task("direct");
      x.opened(t.id, 12);
      const job = x.c.db.insertJob({ kind: "review", taskId: t.id, pr: 12, runner: "claude", cwd: "/secret/cwd", startedAt: 1, repo: "acme/app", head: HEAD, as: null, kinds: [] });
      x.c.db.insertJob({ kind: "local-ci", taskId: t.id, pr: 13, runner: null, cwd: "/c", startedAt: 2, repo: "acme/app", head: null, as: null, kinds: [] });
      x.c.db.finishJob(job.id, { status: "pass", exitCode: 0, summary: "long summary", endedAt: 3 });
      x.c.db.recordMergeGrant({ taskId: t.id, repo: "acme/app", kind: "answer", target: 12, by: OWNER, head: HEAD });
      const a = await get(x.b, `repo=Acme/App&pr=12&taskId=${t.id}&head=${HEAD}`).then(j);
      expect(a.jobs.map((r: { id: number; head: string }) => [r.id, r.head])).toEqual([[job.id, HEAD]]);
      expect(a.jobs[0]).not.toHaveProperty("summary");
      expect(a.jobs[0]).not.toHaveProperty("cwd");
      expect([a.granted, a.direct]).toEqual([true, true]);
      expect((await get(x.b, `repo=acme/app&pr=12&taskId=${t.id}&head=${OTHER}`).then(j)).granted).toBe(false);
      // without a Task and a head there is nothing to ask the grant with
      expect((await get(x.b, "repo=acme/app&pr=12").then(j))).toMatchObject({ granted: null, direct: false });
      // the same call through the terminal's client, with the app's origin only
      const via = await mergeRecords({ BACKLOG_URL: `${x.b}/api/backlog`, BACKLOG_TOKEN_FILE: x.tokenFile }, { repo: "acme/app", prs: [12], taskId: t.id, head: HEAD });
      expect([via.jobs.length, via.granted, via.direct]).toEqual([1, true, true]);
    } finally {
      await x.stop();
    }
  });

  test("the tag CI's results are read by commit from the jobs the app ran: the commits a run walked back to as well, the last run's result, and nothing for a commit no job judged", async () => {
    const x = await boot();
    try {
      const t = x.task("complete");
      const [newest, older, never] = [HEAD, OTHER, "c".repeat(40)];
      const run = (head: string, judged: Array<{ sha: string; ok: boolean }>, repo = "acme/app") => {
        const job = x.c.db.insertJob({ kind: "tag-ci", taskId: t.id, pr: 0, runner: null, cwd: "/c", startedAt: 1, repo, head, as: null, kinds: [] });
        const mine = judged.find((e) => e.sha === head);
        x.c.db.setJobResult(job.id, { result: { ...(mine ? { tagCi: { ok: mine.ok } } : {}), tagCiJudged: judged } });
        x.c.db.finishJob(job.id, { status: "pass", exitCode: 0, summary: "s", endedAt: 2 });
      };
      const read = (shas: string[], repo = "Acme/App") => tagCiRecords({ MERGE_RECORDS_URL: x.b, MERGE_RECORDS_TOKEN_FILE: x.tokenFile }, { repo, shas });
      run(newest, [{ sha: newest, ok: false }, { sha: older, ok: true }]);
      // another repository's run of the same commit is not this repository's result
      run(never, [{ sha: never, ok: true }], "acme/other");
      expect(Object.fromEntries(await read([newest, older, never]))).toEqual({ [newest]: "fail", [older]: "pass" });
      run(newest, [{ sha: newest, ok: true }]);
      expect([...(await read([newest]))]).toEqual([[newest, "pass"]]);
      for (const q of ["repo=acme/app", `sha=${newest}`, "repo=acme/app&sha=abc", `repo=acme/app&sha=${newest.toUpperCase()}`, `repo=acme/app&${Array.from({ length: 101 }, () => `sha=${newest}`).join("&")}`])
        expect([q.slice(0, 40), (await fetch(`${x.b}/api/merge-records/tag-ci?${q}`)).status]).toEqual([q.slice(0, 40), 400]);
    } finally {
      await x.stop();
    }
  });

  test("the verdict's read leaves out a local CI result's list of tests, which the job keeps", async () => {
    const x = await boot();
    try {
      const t = x.task("direct");
      x.opened(t.id, 13);
      const job = x.c.db.insertJob({ kind: "local-ci", taskId: t.id, pr: 13, runner: null, cwd: "/c", startedAt: 2, repo: "acme/app", head: HEAD, as: null, kinds: [] });
      x.c.db.setJobResult(job.id, { head: HEAD, base: OTHER, result: { ci: { outcome: "pass", stepsHash: "h1", tests: ["scripts/local-ci.test.ts", "packages/core/src/jobs.test.ts"] } } });
      x.c.db.finishJob(job.id, { status: "pass", exitCode: 0, summary: "s", endedAt: 3 });
      const a = await get(x.b, "repo=acme/app&pr=13").then(j);
      expect(a.jobs.find((r: { id: number }) => r.id === job.id)?.result).toEqual({ ci: { outcome: "pass", stepsHash: "h1" } });
      const h = await fetch(`${x.b}/api/merge-records/history?repo=acme/app&since=1`).then(j);
      expect(h.jobs.find((r: { id: number }) => r.id === job.id)?.result).toEqual({ ci: { outcome: "pass", stepsHash: "h1" } });
      // the app's own record keeps the list
      expect(x.c.db.getJob(job.id)!.result?.ci?.tests).toEqual(["scripts/local-ci.test.ts", "packages/core/src/jobs.test.ts"]);
    } finally {
      await x.stop();
    }
  });

  test("a call made while the person's reply is still being read waits for the read and then answers granted: true", async () => {
    const pendingConsent = new Map<string, Promise<void>>();
    let granted = false;
    pendingConsent.set("t1", Bun.sleep(80).then(() => void (granted = true)).finally(() => pendingConsent.delete("t1")));
    const db = { jobsOf: () => [], hasMergeGrant: () => granted, getTask: () => null, createdPullsOf: () => [] };
    const sc = { pendingConsent, settings: () => ({ judgeAndChoice: { judgeTimeoutMs: 5_000 } }), db, json: (b: unknown) => Response.json(b), bad: (m: string) => new Response(m, { status: 400 }) } as unknown as Parameters<typeof mergeRecordsRoutes>[0];
    const get = (mergeRecordsRoutes(sc)["/api/merge-records"] as { GET: (r: Request) => Promise<Response> }).GET;
    expect(await (await get(new Request(`http://x/api/merge-records?repo=o%2Fa&pr=12&taskId=t1&head=${HEAD}`))).json()).toMatchObject({ granted: true });
  });

  test("a Task that is not a direct one, or a PR the direct Task did not open, is not direct", async () => {
    const x = await boot();
    try {
      const plain = x.task("complete");
      x.opened(plain.id, 12);
      const direct = x.task("direct");
      x.opened(direct.id, 12);
      expect((await get(x.b, `repo=acme/app&pr=12&taskId=${plain.id}`).then(j)).direct).toBe(false);
      expect((await get(x.b, `repo=acme/app&pr=13&taskId=${direct.id}`).then(j)).direct).toBe(false);
      expect((await get(x.b, `repo=other/app&pr=12&taskId=${direct.id}`).then(j)).direct).toBe(false);
      expect((await get(x.b, `repo=acme/app&pr=12&taskId=${direct.id}`).then(j)).direct).toBe(true);
    } finally {
      await x.stop();
    }
  });

  test("history answers the period's jobs, grants, pulls and their comments only", async () => {
    const x = await boot();
    try {
      const meta = ((await fetch(`${x.b}/api/workspaces`).then(j)) as Array<{ id: string; kind: string }>).find((w) => w.kind === "meta")!;
      const source = { service: "github", host: "github.com", repository: "Acme/App", project: { owner: "o", number: 1 } } as const;
      // the Task starts before the workspace names a repository its checkout is not of
      const t = x.task("complete");
      x.c.db.setWorkspaceBacklogSource(meta.id, source);
      const pull = (number: number, over: object = {}) => ({ objectKind: "pull-request" as const, externalId: `PR_${number}`, fetchState: "fetched" as const, remote: { number, state: "MERGED", isDraft: false, labels: [], closes: [], mergeCommit: "c".repeat(40), updatedAt: "2026-11-10T00:00:00Z", files: [], closedAt: "2026-11-10T00:00:00Z", mergedAt: "2026-11-10T00:00:00Z", head: HEAD, ...over } as never });
      const issue = (number: number, title: string, state: string, labels = ["type:pbi"]) => ({ objectKind: "issue" as const, externalId: `I_${number}`, fetchState: "fetched" as const, remote: { number, title, state, labels } as never });
      const comment = (id: string, issue: number, body: string, authorAssociation?: string) => ({ objectKind: "comment" as const, externalId: id, fetchState: "fetched" as const, remote: { issue, body, createdAt: "2026-11-10T01:00:00Z", ...(authorAssociation ? { authorAssociation } : {}) } });
      x.c.db.putBacklogSnapshot(source, { cursor: null, syncedAt: 1, records: [
        pull(12), pull(5, { updatedAt: "2026-01-01T00:00:00Z", head: undefined }), pull(14, { state: "OPEN", mergedAt: null, closedAt: null, mergeCommit: null }),
        comment("c1", 12, `[post-audit] pass ${"c".repeat(40)}`, "OWNER"), comment("c2", 5, "an old PR's comment"), comment("c3", 99, "an Issue's comment, not a PR's"),
        issue(900, "PBI: audit — Acme/App#12", "CLOSED"), issue(901, "PBI: audit — Acme/App#14", "OPEN"), issue(902, "another PBI: audit — Acme/App#12", "OPEN"),
        // not a PBI, and one GitHub no longer has (below): not titles
        issue(903, "PBI: audit — Acme/App#15", "OPEN", ["type:request"]), issue(904, "PBI: audit — Acme/App#16", "OPEN"),
      ] });
      x.c.db.putBacklogSnapshot(source, { cursor: null, syncedAt: 2, records: [{ objectKind: "issue", externalId: "I_904", fetchState: "unavailable", remote: null } as never] });
      const since = Date.parse("2026-11-01T00:00:00Z");
      const job = (pr: number, startedAt: number, over: Partial<{ repo: string; head: string | null; kind: "gate" | "review"; as: "audit" | null }> = {}) =>
        x.c.db.insertJob({ kind: over.kind ?? "gate", taskId: t.id, pr, runner: "claude", cwd: "/secret/cwd", startedAt, repo: over.repo ?? "acme/app", head: over.head === undefined ? HEAD : over.head, as: over.as ?? null, kinds: [] });
      const before = job(12, since - 5_000);
      const inside = job(13, since + 5_000, { head: null });
      job(5, Date.parse("2026-01-01T00:00:00Z"));
      job(12, since + 9_000, { repo: "other/app" });
      x.c.db.finishJob(before.id, { status: "pass", exitCode: 0, summary: "long summary", endedAt: since - 4_000 });
      x.c.db.recordMergeGrant({ taskId: t.id, repo: "acme/app", kind: "answer", target: 12, by: OWNER, head: HEAD });
      x.c.db.recordMergeGrant({ taskId: t.id, repo: "acme/app", kind: "answer", target: 13, by: "task", head: HEAD });
      x.c.db.recordMergeGrant({ taskId: t.id, repo: "acme/app", kind: "merge", target: 5, by: OWNER, head: HEAD });
      const h = await mergeHistory({ MERGE_RECORDS_URL: x.b, MERGE_RECORDS_TOKEN_FILE: x.tokenFile }, { repo: "Acme/App", sinceMs: since });
      // PR 12 (updated in the period) with its job from before it, PR 13 (jobs only), PR 14 (open, updated in the period); PR 5 and the other repository's job are not
      expect(h.pulls.map((p) => [p.number, p.stored, p.state, p.head])).toEqual([[12, true, "MERGED", HEAD], [13, false, null, null], [14, true, "OPEN", HEAD]]);
      expect(h.jobs.map((r) => [r.id, r.pr, r.taskRunner])).toEqual([[before.id, 12, "claude"], [inside.id, 13, "claude"]]);
      expect(h.jobs[0]).not.toHaveProperty("summary");
      expect(h.jobs[0]).not.toHaveProperty("cwd");
      expect(h.grants.map((g) => [g.target, g.head])).toEqual([[12, HEAD]]);
      expect(h.comments.map((c) => [c.issue, c.body.slice(0, 12), c.authorAssociation])).toEqual([[12, "[post-audit]", "OWNER"]]);
      // the first job that recorded a head, wherever it was (PR 5's of January)
      expect(h.since).toBe(Date.parse("2026-01-01T00:00:00Z"));
      // no titles unless asked; asked, the stored Issues (open or closed) whose title starts with the prefix
      expect(h.titles).toEqual([]);
      const titled = await mergeHistory({ MERGE_RECORDS_URL: x.b, MERGE_RECORDS_TOKEN_FILE: x.tokenFile }, { repo: "Acme/App", sinceMs: since, titlePrefix: "PBI: audit — Acme/App#" });
      expect(titled.titles!.sort()).toEqual(["PBI: audit — Acme/App#12", "PBI: audit — Acme/App#14"]);
      expect((await fetch(`${x.b}/api/merge-records/history?repo=acme/app`)).status).toBe(400);
      expect((await fetch(`${x.b}/api/merge-records/history?repo=acme/app&since=1&titlePrefix=${"x".repeat(201)}`)).status).toBe(400);
    } finally {
      await x.stop();
    }
  });

  test("history keeps a confirm job's record of its lines, also when the job's PR number is a PBI's (asked for the PBI, not a PR)", async () => {
    const x = await boot();
    try {
      const t = x.task("complete");
      const since = Date.parse("2026-11-01T00:00:00Z");
      const job = x.c.db.insertJob({ kind: "review", taskId: t.id, pr: 77, runner: "claude", cwd: "/c", startedAt: since + 1_000, repo: "acme/app", head: HEAD, as: "confirm", kinds: [] });
      x.c.db.setJobResult(job.id, { head: HEAD, result: { confirm: { lines: [{ n: 1, verdict: "met", where: "read the diff" }] } } });
      x.c.db.finishJob(job.id, { status: "pass", exitCode: 0, summary: "s", endedAt: since + 2_000 });
      const h = await mergeHistory({ MERGE_RECORDS_URL: x.b, MERGE_RECORDS_TOKEN_FILE: x.tokenFile }, { repo: "Acme/App", sinceMs: since });
      expect(h.jobs.find((r) => r.id === job.id)).toMatchObject({ pr: 77, as: "confirm", result: { confirm: { lines: [{ n: 1, verdict: "met", where: "read the diff" }] } } });
    } finally {
      await x.stop();
    }
  });

  test("history of a repository no GitHub workspace is registered for is 404 naming it, and a registered one with no records is an empty 200", async () => {
    const x = await boot();
    try {
      const meta = ((await fetch(`${x.b}/api/workspaces`).then(j)) as Array<{ id: string; kind: string }>).find((w) => w.kind === "meta")!;
      x.c.db.setWorkspaceBacklogSource(meta.id, { service: "github", host: "github.com", repository: "Acme/App", project: { owner: "o", number: 1 } });
      const none = await fetch(`${x.b}/api/merge-records/history?repo=nobody/none&since=1`);
      expect(none.status).toBe(404);
      const error = ((await none.json()) as { error: string }).error;
      expect(error).toContain("nobody/none");
      expect(error).toContain("登録");
      await expect(mergeHistory({ MERGE_RECORDS_URL: x.b, MERGE_RECORDS_TOKEN_FILE: x.tokenFile }, { repo: "nobody/none", sinceMs: 1 })).rejects.toThrow("nobody/none");
      // registered (any case) with no jobs and no stored PRs: nothing to count, which is not unregistered
      const empty = await fetch(`${x.b}/api/merge-records/history?repo=acme/app&since=1`);
      expect(empty.status).toBe(200);
      expect(await empty.json()).toMatchObject({ jobs: [], pulls: [], comments: [], since: null });
    } finally {
      await x.stop();
    }
  });

  const checkouts = [
    { name: "backlog kept in the app", backlog: "switchboard", origin: "https://github.com/acme/local.git", key: "acme/local" },
    { name: "GitHub backlog not imported yet", backlog: "github", origin: "https://github.com/acme/local.git", key: "acme/local" },
    { name: "origin with a trailing slash", backlog: "switchboard", origin: "https://github.com/acme/local/", key: "acme/local" },
    { name: "origin naming a user", backlog: "switchboard", origin: "https://someone@github.com/acme/local.git", key: "acme/local" },
    { name: "GitLab project (forge setting)", backlog: "switchboard", origin: "https://gitlab.example.com/Group/App.git", key: "group/app", config: { forge: { service: "gitlab", host: "gitlab.example.com", project: "Group/App" } } },
    { name: "folder removed after its jobs", backlog: "switchboard", origin: "https://github.com/acme/local.git", key: "acme/local", removed: true },
  ] as const;
  for (const k of checkouts) {
    test(`history of a registered checkout (${k.name}) is read by the keys the checkout goes by, not answered as unregistered`, async () => {
      const x = await boot();
      const dir = mkdtempSync(join(tmpdir(), "switchboard-merge-records-checkout-"));
      try {
        const git = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
        git("init", "-q");
        git("remote", "add", "origin", k.origin);
        if ("config" in k) writeFileSync(join(dir, "ops.config.json"), JSON.stringify(k.config));
        git("commit", "-q", "--allow-empty", "-m", "root");
        const ws = (await fetch(`${x.b}/api/workspaces`, { method: "POST", body: JSON.stringify({ path: dir, backlog: k.backlog }) }).then(j)) as { id: string };
        expect(x.c.db.getWorkspaceBacklogSource(ws.id)?.service === "github").toBe(false);
        if (!("removed" in k)) {
          // no records yet: an empty 200
          const empty = await fetch(`${x.b}/api/merge-records/history?repo=${k.key.toUpperCase()}&since=1`);
          expect(empty.status).toBe(200);
          expect(await empty.json()).toMatchObject({ jobs: [] });
        }
        const t = x.c.tasks.create({ workspaceId: ws.id, cwd: dir, title: "t", prompt: "p", runner: "claude" });
        x.c.db.insertJob({ kind: "gate", taskId: t.id, pr: 12, runner: null, cwd: dir, startedAt: 10, repo: k.key, head: HEAD, as: null, kinds: [] });
        if ("removed" in k) rmSync(dir, { recursive: true, force: true });
        const r = await fetch(`${x.b}/api/merge-records/history?repo=${k.key}&since=1`);
        expect(r.status).toBe(200);
        expect(((await r.json()) as { jobs: unknown[] }).jobs.length).toBe(1);
      } finally {
        await x.stop();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  }

  test("a call without a repository, with a pr that is no positive integer or with a head that is no sha is 400", async () => {
    const x = await boot();
    try {
      for (const q of ["pr=1", "repo=a/b", "repo=a/b&pr=x", "repo=a/b&pr=0", "repo=a/b&pr=1&head=abc"]) expect([q, (await get(x.b, q)).status]).toEqual([q, 400]);
    } finally {
      await x.stop();
    }
  });
});

describe("the merge verdict reads the jobs the app ran", () => {
  const BASE = "f".repeat(40);
  /** A checkout of acme/app with one commit, and an app whose jobs run a script that leaves what the real commands leave (the result of local CI, the output of a review). */
  const boot = async (origin = "https://github.com/Acme/App.git", config?: object) => {
    const h = mkdtempSync(join(tmpdir(), "switchboard-merge-gate-jobs-"));
    const repo = join(h, "checkout");
    mkdirSync(repo);
    const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" }).trim();
    git("init", "-q");
    git("remote", "add", "origin", origin);
    if (config) writeFileSync(join(repo, "ops.config.json"), JSON.stringify(config));
    git("commit", "-q", "--allow-empty", "-m", "root");
    const head = git("rev-parse", "HEAD");
    const jobCommand = (req: { kind: string; as?: string | null }) => ({
      argv: ["sh", "-c", req.kind === "local-ci"
        ? `printf '{"head":"${head}","base":"${BASE}","ci":{"outcome":"pass"}}' > "$J/result.json"`
        : req.as === "arbiter"
          ? `mkdir -p "$(dirname "$JOB_OUT")" && printf '### Rulings\\n- none\\n\\n### Viewpoints\\n- error paths — covered\\n' > "$JOB_OUT"`
          : `mkdir -p "$(dirname "$JOB_OUT")" && printf '[codex] review\\n\\n### Findings\\n- none\\n' > "$JOB_OUT"`],
      tail: "",
    });
    const c = await startServer(loadConfig({ SWITCHBOARD_HOME: h, SWITCHBOARD_PORT: "0", ...NO_HISTORY }), [fakeAdapter([{ t: "session.start", runner: "claude", runnerSessionId: "s", cwd: "/tmp" }, { t: "session.end", status: "ok" }])], { port: 0, selfdevChecks: false, gh: NO_GH, jobCommand });
    const b = `http://127.0.0.1:${c.server.port}`;
    writeFileSync(join(h, "client-token"), "k\n");
    mkdirSync(join(repo, "_review"));
    writeFileSync(join(repo, "prompt.md"), "review it\n");
    const meta = ((await fetch(`${b}/api/workspaces`).then(j)) as Array<{ id: string; kind: string }>).find((w) => w.kind === "meta")!;
    const task = c.tasks.create({ workspaceId: meta.id, cwd: repo, title: "t", prompt: "p", runner: "claude" });
    const ask = async (body: object) => {
      const r = await fetch(`${b}/api/jobs`, { method: "POST", body: JSON.stringify({ taskId: task.id, pr: 12, cwd: repo, ...body }) });
      expect([r.status, await r.clone().text()]).toEqual([202, expect.any(String)]);
      const id = ((await r.json()) as { id: number }).id;
      for (let i = 0; i < 200 && c.db.getJob(id)!.status === "running"; i++) await Bun.sleep(25);
      return c.db.getJob(id)!;
    };
    // a review reads a checkout of its own (a worktree), not the Task's folder: the reviewer may write in it
    const clone = join(h, "review");
    git("worktree", "add", "-q", "--detach", clone);
    if (config) writeFileSync(join(clone, "ops.config.json"), JSON.stringify(config));
    mkdirSync(join(clone, "_review"));
    writeFileSync(join(clone, "prompt.md"), "review it\n");
    const review = (over: object = {}) => ask({ kind: "review", cwd: clone, promptFile: "prompt.md", outFile: "_review/out.md", ...over });
    const records = (repoName: string, prs: number[], at?: string) => mergeRecords({ MERGE_RECORDS_URL: b, MERGE_RECORDS_TOKEN_FILE: join(h, "client-token") }, { repo: repoName, prs, ...(at ? { head: at } : {}) });
    const jobs = (repoName: string, prs: number[]) => records(repoName, prs).then((r) => r.jobs);
    return { b, c, h, repo, head, ask, review, jobs, records, stop: async () => { await c.stop(); rmSync(h, { recursive: true, force: true }); } };
  };
  const view = (head: string, comments: unknown[]) => ({
    // 400 lines of a path the attacking review looks at: an attacking review, a main review and CI are asked of it (a large diff no longer asks a recheck)
    files: [{ path: "scripts/promote.ts", additions: 400, deletions: 0, changeType: "MODIFIED" }],
    baseRefName: "main", baseRefOid: BASE, body: "", headRefName: "work-a", headRefOid: head, mergeStateStatus: "CLEAN", changedFiles: 1, comments,
  });
  const gh = (head: string, comments: unknown[]) => async (args: string[]) => JSON.stringify(
    args[0] === "pr" ? view(head, comments) : args[1]?.includes("/actions/runs") ? { workflow_runs: [] } : {},
  );

  test("a job the app ran at the head lifts the reason; a comment alone does not", async () => {
    const x = await boot();
    try {
      const owner = (body: string) => ({ body, createdAt: "2026-09-24T11:30:00Z", authorAssociation: "OWNER" });
      // every mark a Task could post by hand, at the head, by the owner
      const marks = ["[codex] review\n\n### Findings\n- none", "[codex] attack\n\n### Findings\n- none", `[recheck] size pass ${x.head}`, "[claude] arbiter\n\n### Rulings\n- none\n\n### Viewpoints\n- size — covered", `[local-ci] pass ${x.head} base=${BASE}`].map(owner);
      const verdict = async (comments: unknown[]) => judge(await readPr(12, gh(x.head, comments), "acme/app", { root: x.repo, url: "unused" }, undefined, x.records), { allowLarge: false });
      const before = await verdict(marks);
      expect(before.verdict).toBe("stop");
      expect(before.reasons).toHaveLength(3); // no comment lifts any of them
      // the jobs, as the app runs them (the command is a script that leaves what the real one leaves; everything else is the real path)
      await x.ask({ kind: "local-ci" });
      await x.review();
      await x.review({ runner: "codex", as: "attack" });
      await x.review({ runner: "claude", as: "arbiter" });
      expect(await x.jobs("acme/app", [12])).toHaveLength(4);
      expect(await verdict([])).toMatchObject({ verdict: "merge", reasons: [], recheck: [] });
      // a job of another PR is not this PR's
      expect((await judge(await readPr(13, gh(x.head, []), "acme/app", { root: x.repo, url: "unused" }, undefined, x.records), { allowLarge: false })).verdict).toBe("stop");
    } finally {
      await x.stop();
    }
  });

  /** A GitLab MR `Group/App!7` as the GitLab CLI answers it, at `head`, with nothing noted: good to merge but for what the app's jobs say. */
  const gitlabSh = (head: string) => async (cmd: string[]) => {
    const M = "projects/Group%2FApp/merge_requests/7";
    const p = cmd.at(-1)!.replace(/[?&]per_page=100&page=\d+$/, "");
    const answer = ((): unknown => {
      if (p === M) return { iid: 7, web_url: "u", state: "opened", source_branch: "sb/1-x", target_branch: "main", sha: head, diff_refs: { base_sha: BASE, head_sha: head, start_sha: BASE }, detailed_merge_status: "mergeable", head_pipeline: { sha: head, status: "success" } };
      if (p === `${M}/diffs`) return [{ old_path: "src/a.ts", new_path: "src/a.ts", diff: "@@ -1 +1,2 @@\n-a\n+b\n+c\n" }];
      if (p === `${M}/commits`) return [{ authored_date: "2026-10-28T01:00:00Z" }];
      if (p.startsWith(`${M}/notes`) || p === `${M}/discussions`) return [];
      if (p === "projects/Group%2FApp/repository/branches/main") return { commit: { id: BASE } };
      throw new Error(`fake GitLab: ${p}`);
    })();
    return JSON.stringify(answer);
  };
  const lab = { service: "gitlab", host: "gitlab.example.com", repository: "Group/App" };
  const FORGE = { forge: { service: "gitlab", host: "gitlab.example.com", project: "Group/App" } };
  const ORIGIN = "https://gitlab.example.com/Group/App.git";

  test("a review job asked from a GitLab checkout is recorded under the MR's project path and satisfies the main review of the MR the verdict reads", async () => {
    const x = await boot(ORIGIN, FORGE);
    try {
      const read = async () => readGitlabPr(7, gitlabSh(x.head), lab, undefined, x.records);
      expect((await read()).reviewed).toBeUndefined();
      const job = await x.review({ pr: 7 });
      // the writer's key is the reader's: the project path in lower case, not the empty one a checkout with no GitHub origin used to get
      expect(job.repo).toBe("group/app");
      expect((await read()).reviewed).toBe(true);
      expect(judge(await read(), { allowLarge: false }).reasons.filter((r) => r.includes("主レビュー"))).toEqual([]);
    } finally {
      await x.stop();
    }
  });

  test("the same when the checkout has no ops.config.json and the workspace keeps its forge setting on Switchboard's side", async () => {
    const x = await boot(ORIGIN);
    try {
      const ws = (await fetch(`${x.b}/api/workspaces`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: x.repo, backlog: "switchboard" }) }).then(j)) as Parameters<typeof writeWorkspaceConfigs>[1][number];
      writeWorkspaceConfigs(x.h, [{ ...ws, config: JSON.stringify(FORGE) }]);
      const job = await x.review({ pr: 7 });
      expect(job.repo).toBe("group/app");
      expect((await readGitlabPr(7, gitlabSh(x.head), lab, undefined, x.records)).reviewed).toBe(true);
    } finally {
      await x.stop();
    }
  });
});
