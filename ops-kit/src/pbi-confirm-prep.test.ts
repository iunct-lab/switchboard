// test-reads: ops-kit/src/fixtures/pbi-confirm/
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIRM_PROMPT, confirmMaterial, MATERIAL_CAP_BYTES, type PrReader } from "./pbi-confirm-prep.ts";
import { confirmTargets, runPbiConfirm } from "./pbi-confirm.ts";
import { findSecrets } from "./secrets.ts";

// `prep` against a fake app. The 7429 and 6175 fixtures are the saved values of two closed PBIs (the PBI, its child Tasks
// with their comments, and the merged PRs with theirs); SMALL is a PBI of its own for the filter.

const SHA = "a".repeat(40);
const FIXTURE = (name: string) => join(import.meta.dir, "fixtures/pbi-confirm", `${name}.json`);

interface Fixture {
  pbi: { number: number; title: string; body: string; comments?: string[] };
  tasks: Array<{ number: number; title: string; body: string; comments: string[] }>;
  prs: Array<{ number: number; title: string; body: string; comments: string[]; closes: number[] }>;
}
const load = (name: string) => JSON.parse(readFileSync(FIXTURE(name), "utf8")) as Fixture;

const SMALL: Fixture = {
  pbi: {
    number: 3,
    title: "PBI",
    body: [
      "## 到達点 / 受け入れ条件",
      "- [ ] one（検証: `ops-kit/src/a.test.ts`）",
      "- [ ] two（検証: `ops-kit/src/b.test.ts`）",
      "- [ ] answered（利用者確認: 見て答える）",
      "- [ ] later（検証: `ops-kit/src/c.test.ts`。（マージの後: 観測） は後で）",
    ].join("\n"),
  },
  tasks: [{ number: 5, title: "Task", body: "## 親 PBI\n#3", comments: ["the record of the check"] }],
  prs: [{ number: 42, title: "PR", body: "Closes #5", comments: ["[local-ci] pass"], closes: [5] }],
};

type Ci = { job: number; tests: string[] | null };

const issue = (number: number, title: string, body: string, parent: number | null) => ({ number, title, url: "", state: "CLOSED", stateReason: null, body, labels: [], parent, subIssues: [], createdAt: "", updatedAt: "", closedAt: null, fields: null });

/** The records the app keeps for a fixture: the PBI and its Tasks as issues, their comments, the merged PRs that close them. */
function recordsOf(fx: Fixture) {
  return {
    workspaceId: "ws1",
    service: "github",
    repository: "acme/app",
    project: { owner: "o", number: 1 },
    fetchedAt: 1,
    top: [],
    unread: [],
    issues: [issue(fx.pbi.number, fx.pbi.title, fx.pbi.body, null), ...fx.tasks.map((t) => issue(t.number, t.title, t.body, fx.pbi.number))],
    comments: [...(fx.pbi.comments ?? []).map((body) => ({ issue: fx.pbi.number, body, createdAt: "" })), ...fx.tasks.flatMap((t) => t.comments.map((body) => ({ issue: t.number, body, createdAt: "" })))],
    pulls: fx.prs.map((p) => ({ number: p.number, state: "MERGED", isDraft: false, labels: [], closes: p.closes, mergeCommit: SHA, updatedAt: "", files: null })),
  };
}

const SYNCS = [{ workspaceId: "ws1", repository: "acme/app", syncedAt: 1, syncing: false, sync: { state: "synced", reason: null, pendingCount: 0 } }];

/** A fake app for `prep`: the records of `fx`, and the passing local CI record of its PR when `ci` is given. */
function fakeApp(fx: Fixture, ci: Ci | null) {
  const records = recordsOf(fx);
  return async (url: string, _init?: RequestInit) => {
    const u = new URL(url);
    const p = u.pathname + u.search;
    if (p === "/api/backlog/syncs") return Response.json({ syncs: SYNCS, items: [] });
    if (p === "/api/backlog/records?workspaceId=ws1") return Response.json(records);
    if (p.startsWith("/api/merge-records?"))
      return Response.json({
        jobs: ci ? [{ id: ci.job, kind: "local-ci", taskId: "t5", pr: 42, runner: null, status: "done", exitCode: 0, startedAt: 1, endedAt: 2, repo: "acme/app", head: SHA, base: SHA, as: null, kinds: [], result: { ci: { outcome: "pass" } } }] : [],
        granted: null,
        direct: false,
      });
    if (ci && p === `/api/jobs/${ci.job}`) return Response.json({ job: { id: ci.job, result: { ci: { outcome: "pass", tests: ci.tests } } }, out: null });
    return Response.json({ error: "no route" }, { status: 404 });
  };
}

const prOf =
  (fx: Fixture): PrReader =>
  async (n) => {
    const p = fx.prs.find((x) => x.number === n);
    if (!p) throw new Error(`no PR ${n}`);
    return { title: p.title, body: p.body, comments: p.comments };
  };

/**
 * `prep` into a fresh clone folder. Returns the exit code, what it printed, and every file it wrote under `_confirm/`
 * (by its path from there), read before the folder is removed.
 */
async function prep(fx: Fixture, opts: { ci?: Ci | null; clone?: "exists" | "missing"; stale?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "pbi-confirm-prep-test-"));
  try {
    const token = join(dir, "token");
    writeFileSync(token, "k\n");
    const clone = join(dir, "clone");
    if (opts.clone !== "missing") mkdirSync(clone);
    if (opts.stale) {
      mkdirSync(join(clone, "_confirm"));
      writeFileSync(join(clone, "_confirm", "out.md"), "### Lines\n- 2: met — old\n");
    }
    const env = { BACKLOG_URL: "http://app/api/backlog", BACKLOG_TOKEN_FILE: token, BACKLOG_WORKSPACE: "ws1" };
    const out: string[] = [];
    const err: string[] = [];
    const code = await runPbiConfirm(["prep", String(fx.pbi.number), "--cwd", clone], env, { out: (s) => out.push(s), err: (s) => err.push(s) }, {
      fetch: fakeApp(fx, opts.ci ?? null),
      cwd: dir,
      pr: prOf(fx),
    });
    const files = new Map<string, string>();
    const root = join(clone, "_confirm");
    if (existsSync(root))
      for (const rel of readdirSync(root, { recursive: true }) as string[]) {
        if (!rel.endsWith(".md")) continue;
        files.set(rel, readFileSync(join(root, rel), "utf8"));
      }
    return { code, out, err, clone, exists: existsSync(root), files };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The acceptance line whose text has `part`. */
const lineOf = (fx: Fixture, part: string) => confirmTargets(fx.pbi.body).find((t) => t.text.includes(part));

test("prep lists only the line its test did not run for: a line whose test ran in a passing record is left out", async () => {
  const r = await prep(SMALL, { ci: { job: 7, tests: ["ops-kit/src/a.test.ts"] } });
  expect(r.code).toBe(3);
  const lines = r.files.get("lines.md")!;
  expect(lines).toContain("- 2: two（検証: `ops-kit/src/b.test.ts`）");
  expect(lines).toContain("machine: 回っていない: ops-kit/src/b.test.ts");
  expect(lines).not.toContain("one（検証");
  // the answered line and the post-merge line are not targets at all
  expect(lines).not.toContain("answered");
  expect(lines).not.toContain("later（検証");
  expect(r.files.get("prompt.md")).toBe(CONFIRM_PROMPT);
  expect(r.out).toEqual([`ops-kit job request review 3 --as confirm --cwd '${r.clone}' --prompt _confirm/prompt.md --out _confirm/out.md`]);
});

test("prep puts the PBI's own comments in pbi.md: a check run outside the confirm session leaves its trail there", async () => {
  const trail = "line 2: ran `curl -sI https://example.test` → HTTP/2 200";
  const r = await prep({ ...SMALL, pbi: { ...SMALL.pbi, comments: [trail] } }, { ci: { job: 7, tests: ["ops-kit/src/a.test.ts"] } });
  expect(r.files.get("pbi.md")).toContain(trail);
  // a Task's comment stays in the Task's file
  expect(r.files.get("pbi.md")).not.toContain("the record of the check");
  expect(CONFIRM_PROMPT).toContain("Search the PBI's comments");
  expect(CONFIRM_PROMPT).toContain("The trail has to cover everything the line names");
  expect(CONFIRM_PROMPT).toContain("the weakest verdict of its parts");
});

test("prep with no line left to ask removes the _confirm an earlier round left", async () => {
  const r = await prep(SMALL, { ci: { job: 7, tests: ["ops-kit/src/a.test.ts", "ops-kit/src/b.test.ts"] }, stale: true });
  expect(r.code).toBe(0);
  expect(r.exists).toBe(false);
});

test("prep writes nothing and exits 0 when every target line is confirmed by machine", async () => {
  const r = await prep(SMALL, { ci: { job: 7, tests: ["ops-kit/src/a.test.ts", "ops-kit/src/b.test.ts"] } });
  expect(r.code).toBe(0);
  expect(r.out.join("\n")).toContain("頼む行が無い");
  expect(r.exists).toBe(false);
});

test("prep fails with exit 2 when the clone is not a folder, and writes nothing", async () => {
  const r = await prep(SMALL, { clone: "missing" });
  expect(r.code).toBe(2);
  expect(r.err.join("\n")).toContain("フォルダでない");
  expect(r.exists).toBe(false);
});

test("the material of PBI 7429: the 「使わない」 screen line of the background table is listed, with each child Task and merged PR", async () => {
  const fx = load("7429");
  const r = await prep(fx);
  expect(r.code).toBe(3);
  const shot = lineOf(fx, "「使わない」Workspace は、Backlog");
  expect(shot).toBeDefined();
  expect(r.files.get("lines.md")).toContain(`- ${shot!.n}: ${shot!.text}`);
  const tasks = [...r.files.keys()].filter((k) => k.startsWith("tasks/")).sort();
  expect(tasks).toEqual(fx.tasks.map((t) => `tasks/${t.number}.md`).sort());
  const prs = [...r.files.keys()].filter((k) => k.startsWith("prs/")).sort();
  expect(prs).toEqual(fx.prs.map((p) => `prs/${p.number}.md`).sort());
});

test("the material of PBI 6175: the E2E and the screen-size lines of the background table are listed, and a PR's comments are written with it", async () => {
  const fx = load("6175");
  const r = await prep(fx);
  expect(r.code).toBe(3);
  const lines = r.files.get("lines.md")!;
  const phone = lineOf(fx, "スマホ縦（390×844）");
  const e2e = lineOf(fx, "偽ランナーのデーモン");
  expect(phone).toBeDefined();
  expect(e2e).toBeDefined();
  expect(lines).toContain(`- ${phone!.n}: ${phone!.text}`);
  expect(lines).toContain(`- ${e2e!.n}: ${e2e!.text}`);
  // the PR's comments are in its file, as the reviewer reads them
  const pr = r.files.get("prs/6432.md")!;
  expect(pr).toContain(fx.prs[0]!.comments[0]!.slice(0, 40));
});

test("confirmMaterial: a file over the cap is cut and the cut says so; a short file is written whole", () => {
  const big = "x".repeat(MATERIAL_CAP_BYTES + 1000);
  const files = confirmMaterial({ pbi: { number: 1, title: "t", body: big, comments: [] }, lines: [], tasks: [], prs: [] });
  const pbi = files.get("pbi.md")!;
  expect(Buffer.byteLength(pbi)).toBeLessThan(MATERIAL_CAP_BYTES + 400);
  expect(pbi).toContain("is cut here");
  const small = confirmMaterial({ pbi: { number: 1, title: "t", body: "short", comments: [] }, lines: [{ n: 2, text: "two（検証: `x`）", why: "回っていない: x" }], tasks: [], prs: [] });
  expect(small.get("pbi.md")).not.toContain("is cut here");
  expect(small.get("lines.md")).toContain("- 2: two（検証: `x`）");
});

test("the fixtures keep no identifier, path, mail address, product name or secret", () => {
  for (const name of ["7429", "6175"]) {
    const raw = readFileSync(FIXTURE(name), "utf8");
    expect(findSecrets(raw)).toEqual([]);
    expect(raw).not.toMatch(/\/home\/|\/Users\/|task_[0-9a-f]{12}|ws_[0-9a-f]{12}|[\w.+-]+@[\w-]+\.[\w.-]+/);
  }
});
