// test-reads: .github/workflows/ci.yml scripts/ci.ts
/**
 * When the tag CI closes a perf-worsening request: only on results that measured perf, only in the newest tag's window,
 * and a close that failed after its comment is retried without a second comment. The real tagCi, perfStreakOf and
 * perfStreakFollow; only gh, git and where the requests are kept are faked.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "bun:test";
import { NO_HOST } from "../ops-kit/src/secrets";
import type { Filed, OpenRequest } from "./file-request";
import { recordsOf } from "./tag-ci-records.fake";
import { PERF_STREAK, PERF_WARNING_HEADING, perfStreakFollow, perfStreakTitle, tagCi, type FollowDeps, type TagCiDeps } from "./tag-ci";

const ciYml = await Bun.file(new URL("../.github/workflows/ci.yml", import.meta.url)).text();
const ciTs = await Bun.file(new URL("./ci.ts", import.meta.url)).text();
const CACHE = mkdtempSync(join(tmpdir(), "sb-tag-ci-perf-close-"));
afterAll(() => rmSync(CACHE, { recursive: true, force: true }));
const shaOf = (tag: string) => tag.replace(/\D/g, "").padEnd(40, "a").slice(0, 40);

function fake(tags: Array<{ tag: string; body: string | null; failAt?: string }>) {
  const bodies = new Map(tags.map((t) => [t.tag, t.body]));
  const ran: string[] = [];
  const tagOfDir = (dir: string) => /switchboard\.tag-ci-(v\d+\.\d+\.\d+)\./.exec(dir)?.[1] ?? "?";
  const d: TagCiDeps = {
    results: recordsOf(() => bodies.values()),
    sh: async (cmd, _cwd, input) => {
      const c = cmd.join(" ");
      if (cmd.includes("diff") && cmd.includes("--name-only")) return "";
      if (cmd[0] === "env") return "";
      if (c.includes(" tag -l ")) return `${tags.map((t) => t.tag).join("\n")}\n`;
      if (c.includes(" for-each-ref ")) return tags.map((t) => `${t.tag}\t`).join("\n");
      if (c.includes(" rev-parse ")) return `${shaOf(cmd.at(-1)!.replace("^{commit}", ""))}\n`;
      if (c.startsWith("gh release view")) {
        const b = bodies.get(cmd[3]!);
        if (b == null) throw new Error("release not found");
        return `${b}\n`;
      }
      if (c.startsWith("gh release edit")) {
        bodies.set(cmd[3]!, input!);
        return "";
      }
      if (cmd.includes("worktree") && cmd.includes("add")) {
        const dir = cmd[cmd.indexOf("--detach") + 1]!;
        await Bun.write(`${dir}/.github/workflows/ci.yml`, ciYml);
        await Bun.write(`${dir}/scripts/ci.ts`, ciTs);
      }
      return "";
    },
    step: async (script, cwd) => {
      ran.push(script.trim());
      const f = tags.find((t) => t.tag === tagOfDir(cwd))?.failAt;
      return f && script.trim() === f ? { code: 1, output: "error TS2322: x" } : { code: 0, output: "ok" };
    },
    log: () => undefined,
    slot: (_name, fn) => fn(),
  };
  return { d, ran };
}

function requests(f: ReturnType<typeof fake>) {
  const open: OpenRequest[] = [{ ref: "#100", title: perfStreakTitle("launch.requests") }];
  const closed: Array<{ ref: string; body: string | null }> = [];
  const d: FollowDeps = {
    results: f.d.results,
    history: async () => ({ last: null, before: null }),
    sh: (cmd, cwd, input) => f.d.sh(cmd, cwd, input),
    log: () => undefined,
    file: async (req): Promise<Filed> => {
      const same = open.find((o) => o.title === req.title);
      return same ? { open: same.ref } : { filed: 1 };
    },
    comment: async () => undefined,
    close: async (ref, body) => void closed.push({ ref, body }),
    open: async () => [...open],
    text: async () => "## 要望\n",
    print: () => undefined,
  };
  return { d, closed };
}

const lines = ["over: launch.requests = 9 > 8"];
const marked = (tag: string, ls: string[] = []) => `- c\n\n## CI\n[tag-ci] pass ${shaOf(tag)}\n${ls.length ? `\n${PERF_WARNING_HEADING}\n${ls.map((l) => `    ${l}`).join("\n")}\n` : ""}`;

const failMark = (tag: string) => `- c\n\n## CI\n[tag-ci] fail ${shaOf(tag)}\n`;

test("3 results that stopped at the type check (perf never ran) do not close the open perf request", async () => {
  const f = fake([
    { tag: "v3.0.0", body: "", failAt: "bun run typecheck" },
    { tag: "v2.0.0", body: failMark("v2.0.0") },
    { tag: "v1.0.0", body: failMark("v1.0.0") },
  ]);
  const q = requests(f);
  const onPerfStreak: TagCiDeps["onPerfStreak"] = (tag, sha, ks, ls, earlier, newest) => perfStreakFollow(tag, sha, ks, ls, q.d, "2026-12-08", earlier, newest);
  await tagCi({ ...f.d, onPerfStreak }, "o/r", "/repo", CACHE, NO_HOST);
  // perf's steps never ran on the newest tag
  expect(f.ran.some((s) => s.includes("perf-bench"))).toBe(false);
  // nothing measured: "3 in a row not over" is not known, so the request stays open
  expect(q.closed).toEqual([]);
});

test("--sha of an older tag (the app's promotion job) does not close a key the newest tag still shows", async () => {
  const f = fake([
    { tag: "v6.0.0", body: marked("v6.0.0", lines) },
    { tag: "v5.0.0", body: marked("v5.0.0", lines) },
    { tag: "v4.0.0", body: marked("v4.0.0", lines) },
    { tag: "v3.0.0", body: marked("v3.0.0") },
    { tag: "v2.0.0", body: marked("v2.0.0") },
    { tag: "v1.0.0", body: marked("v1.0.0") },
  ]);
  const open: OpenRequest[] = [{ ref: "#100", title: perfStreakTitle("launch.requests") }];
  const closed: string[] = [];
  const q: FollowDeps = {
    results: f.d.results,
    history: async () => ({ last: null, before: null }),
    sh: (cmd, cwd, input) => f.d.sh(cmd, cwd, input),
    log: () => undefined,
    file: async (req): Promise<Filed> => (open.some((o) => o.title === req.title) ? { open: "#100" } : { filed: 1 }),
    comment: async () => undefined,
    close: async (ref) => void closed.push(ref),
    open: async () => [...open],
    text: async () => "## 要望\n",
    print: () => undefined,
  };
  const onPerfStreak: TagCiDeps["onPerfStreak"] = (tag, sha, ks, ls, earlier, newest) => perfStreakFollow(tag, sha, ks, ls, q, "2026-12-08", earlier, newest);
  await tagCi({ ...f.d, sha: shaOf("v3.0.0"), onPerfStreak }, "o/r", "/repo", CACHE, NO_HOST);
  expect(closed).toEqual([]);
});

test("a close that failed after its comment is retried by a newer tag's run without a second comment", async () => {
  const closed: Array<{ ref: string; body: string | null }> = [];
  const d: FollowDeps = {
    results: async () => new Map(),
    history: async () => ({ last: null, before: null }),
    sh: async () => "",
    log: () => undefined,
    file: async (): Promise<Filed> => ({ filed: 1 }),
    comment: async () => undefined,
    close: async (ref, body) => void closed.push({ ref, body }),
    open: async () => [{ ref: "#100", title: perfStreakTitle("launch.requests") }],
    // the comment an earlier run of v3.0.0 made before its close failed
    text: async () => `## 要望\n\nv3.0.0（3aaaaaa）・v2.0.0（2aaaaaa）・v1.0.0（1aaaaaa）の perf の警告に \`launch.requests\` が over: / grew: で出ていない（${PERF_STREAK} 回続けて）。タグの CI が閉じた`,
    print: () => undefined,
  };
  const earlier = [{ tag: "v3.0.0", sha: shaOf("v3.0.0"), lines: [] }, { tag: "v2.0.0", sha: shaOf("v2.0.0"), lines: [] }];
  await perfStreakFollow("v4.0.0", shaOf("v4.0.0"), [], [], d, "2026-12-08", earlier, true);
  expect(closed).toEqual([{ ref: "#100", body: null }]);
});

test("results whose perf base step failed (bundle/bytes not compared) do not close an open bytes.* request", async () => {
  const tags = [
    { tag: "v3.0.0", body: "" },
    { tag: "v2.0.0", body: marked("v2.0.0") },
    { tag: "v1.0.0", body: marked("v1.0.0") },
  ];
  const bodies = new Map(tags.map((t) => [t.tag, t.body as string | null]));
  const f: TagCiDeps = {
    results: recordsOf(() => bodies.values()),
    sh: async (cmd, _cwd, input) => {
      const c = cmd.join(" ");
      if (cmd.includes("diff") && cmd.includes("--name-only")) return "";
      if (cmd[0] === "env") return "";
      if (c.includes(" tag -l ")) return `${tags.map((t) => t.tag).join("\n")}\n`;
      if (c.includes(" for-each-ref ")) return tags.map((t) => `${t.tag}\t`).join("\n");
      if (c.includes(" rev-parse ")) return `${shaOf(cmd.at(-1)!.replace("^{commit}", ""))}\n`;
      if (c.startsWith("gh release view")) {
        const b = bodies.get(cmd[3]!);
        if (b == null) throw new Error("release not found");
        return `${b}\n`;
      }
      if (c.startsWith("gh release edit")) {
        bodies.set(cmd[3]!, input!);
        return "";
      }
      if (cmd.includes("worktree") && cmd.includes("add")) {
        const dir = cmd[cmd.indexOf("--detach") + 1]!;
        await Bun.write(`${dir}/.github/workflows/ci.yml`, ciYml);
        await Bun.write(`${dir}/scripts/ci.ts`, ciTs);
      }
      return "";
    },
    // the base step fails (as in an off-host build without PERF_BASE_TREE); the check then judges the ceilings only
    step: async (script) =>
      script.includes("perf-ratchet.ts base") ? { code: 1, output: "perf-base: 比べるタグの木がビルドに渡らなかった" } : { code: 0, output: "ok" },
    log: () => undefined,
    slot: (_name, fn) => fn(),
  };
  const open: OpenRequest[] = [{ ref: "#100", title: perfStreakTitle("bytes.new-task") }];
  const closed: string[] = [];
  const q: FollowDeps = {
    results: f.results,
    history: async () => ({ last: null, before: null }),
    sh: (cmd, cwd, input) => f.sh(cmd, cwd, input),
    log: () => undefined,
    file: async (): Promise<Filed> => ({ filed: 1 }),
    comment: async () => undefined,
    close: async (ref) => void closed.push(ref),
    open: async () => [...open],
    text: async () => "## 要望\n",
    print: () => undefined,
  };
  const onPerfStreak: TagCiDeps["onPerfStreak"] = (tag, sha, ks, ls, earlier, newest) => perfStreakFollow(tag, sha, ks, ls, q, "2026-12-08", earlier, newest);
  await tagCi({ ...f, onPerfStreak }, "o/r", "/repo", CACHE, NO_HOST);
  // the newest result carries the same "not compared" line
  expect(bodies.get("v3.0.0")).toContain("perf の bundle・bytes を比べられなかった");
  // bytes were compared in none of the 3 results: "3 in a row not over" is not known for bytes.new-task
  expect(closed).toEqual([]);
});
