import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { NO_HOST } from "../ops-kit/src/secrets";
import type { Filed, OpenRequest } from "./file-request";
import { judgeStall, LAST_PASS_LINE, PUBLIC_LINE, publicTarget, readStallTags, skipReason, STALL_TITLE, stallFollow, stallRequest, type StallTag } from "./public-stall";
import type { FollowDeps } from "./tag-ci";

const H = 3600_000;
const NOW = Date.parse("2026-11-04T12:00:00Z");
const shaOf = (tag: string) => tag.replace(/\D/g, "").padEnd(40, "a").slice(0, 40);

/**
 * A fake clone: `tags` newest first, `hoursAgo` = when the tag was made, `body` = its Release (null = none). `results` is
 * the app's record of the tag CI jobs, which is all a tag's result is read from: a tag whose body carries a result line was
 * judged by a job, unless `recorded` says otherwise (null = the line is there and no job judged the tag).
 */
function clone(tags: Array<{ tag: string; hoursAgo: number; body: string | null; recorded?: "pass" | "fail" | null }>, publicOut: string | Error = "v0.18.0 2026-11-01T00:00:00Z", publicReleases?: Array<{ tag_name: string; prerelease: boolean; body: string }>) {
  const viewed: string[] = [];
  const sh: FollowDeps["sh"] = async (cmd) => {
    if (cmd.includes("for-each-ref")) {
      return tags.map((t) => `${t.tag}\t${Math.floor((NOW - t.hoursAgo * H) / 1000)}\t${"f".repeat(40)}\t${shaOf(t.tag)}`).join("\n") + "\n";
    }
    if (publicReleases && cmd.join(" ") === "gh api repos/pub/lic/releases?per_page=10") return JSON.stringify(publicReleases);
    if (publicReleases && cmd.join(" ").startsWith("gh api repos/pub/lic/commits/")) return `${shaOf(cmd[2]!.split("/").pop()!)}\n`;
    if (cmd[0] === "gh" && cmd.includes("tagName,publishedAt")) {
      expect(cmd).toContain("pub/lic");
      if (publicOut instanceof Error) throw publicOut;
      return `${publicOut}\n`;
    }
    if (cmd[0] === "gh" && cmd[1] === "release" && cmd[2] === "view") {
      viewed.push(cmd[3]!);
      const body = tags.find((t) => t.tag === cmd[3])?.body;
      if (body === null || body === undefined) throw new Error("release not found");
      return body;
    }
    throw new Error(`unexpected ${cmd.join(" ")}`);
  };
  const results: FollowDeps["results"] = async (_repo, shas) => new Map(tags.flatMap((t) => {
    const r = t.recorded !== undefined ? t.recorded : (/^\[tag-ci\] (pass|fail) /m.exec(t.body ?? "")?.[1] as "pass" | "fail" | undefined) ?? null;
    return r && shas.includes(shaOf(t.tag)) ? [[shaOf(t.tag), r] as const] : [];
  }));
  return { sh, viewed, results };
}

/** The request side: filing (same title = open), comments, and the open request's text. */
function requests() {
  const open: OpenRequest[] = [];
  const comments: Array<{ ref: string; body: string }> = [];
  const bodies: string[] = [];
  const closed: Array<{ ref: string; body: string | null }> = [];
  const texts = new Map<string, string>();
  let made = 0;
  let closeError: Error | null = null;
  const d = ({ sh, results }: Pick<FollowDeps, "sh" | "results">): FollowDeps => ({
    sh,
    results,
    // read only by the tag CI's --repo follow-up
    history: async () => ({ last: null, before: null }),
    log: () => undefined,
    file: async (req): Promise<Filed> => {
      const same = open.find((o) => o.title === req.title);
      if (same) return { open: same.ref };
      const ref = `#${100 + made++}`;
      open.push({ ref, title: req.title });
      bodies.push(req.body);
      texts.set(ref, req.body);
      return { filed: Number(ref.slice(1)) };
    },
    comment: async (ref, body) => void comments.push({ ref, body }),
    close: async (ref, body) => {
      if (closeError) throw closeError;
      closed.push({ ref, body });
      open.splice(open.findIndex((o) => o.ref === ref), 1);
    },
    open: async () => [...open, { ref: "#7", title: "要望: ほかの検査" }],
    text: async (ref) => [texts.get(ref) ?? "", ...comments.filter((c) => c.ref === ref).map((c) => c.body)].join("\n"),
    print: () => undefined,
  });
  return { d, open, comments, bodies, closed, texts, failClose: (e: Error) => void (closeError = e) };
}

const pass = (tag: string) => `- notes\n\n## CI\n[tag-ci] pass ${shaOf(tag)}\n`;
const fail = (tag: string) => `- notes\n\n## CI\n[tag-ci] fail ${shaOf(tag)}\n\n\`bun test\` が落ちた:\n    (fail) a > b\n`;
const t = (tag: string, hoursAgo: number, result: StallTag["result"]): StallTag => ({ tag, at: NOW - hoursAgo * H, result });

describe("judgeStall", () => {
  test("a tag newer than the newest pass for 25 hours is a stall, from that tag's time", () => {
    const j = judgeStall({ now: NOW, tags: [t("v3.0.0", 2, null), t("v2.0.0", 25, "fail"), t("v1.0.0", 30, "pass")], publicLatest: null });
    expect(j.stalled).toBe(true);
    if (j.stalled) {
      expect(j.since).toBe(NOW - 25 * H);
      expect(j.lastPass?.tag).toBe("v1.0.0");
      expect(j.newer.map((x) => x.tag)).toEqual(["v3.0.0", "v2.0.0"]);
    }
  });

  test("23 hours is not a stall; the newest tag passing is not one either", () => {
    expect(judgeStall({ now: NOW, tags: [t("v2.0.0", 23, "fail"), t("v1.0.0", 30, "pass")], publicLatest: null })).toEqual({ stalled: false, lastPass: "v1.0.0" });
    expect(judgeStall({ now: NOW, tags: [t("v2.0.0", 100, "pass"), t("v1.0.0", 200, "fail")], publicLatest: null })).toEqual({ stalled: false, lastPass: "v2.0.0" });
    expect(judgeStall({ now: NOW, tags: [], publicLatest: null })).toEqual({ stalled: false, lastPass: null });
  });

  test("no pass at all: every tag read waits, from the oldest", () => {
    const j = judgeStall({ now: NOW, tags: [t("v2.0.0", 1, null), t("v1.0.0", 48, "fail")], publicLatest: null });
    expect(j.stalled && j.since).toBe(NOW - 48 * H);
    expect(j.stalled && j.lastPass).toBeNull();
  });
});

describe("readStallTags", () => {
  test("reads back to the newest pass: the result of the peeled commit, a fail's step, a skip's reason, no Release", async () => {
    const c = clone([
      { tag: "v4.0.0", hoursAgo: 1, body: null },
      { tag: "v3.0.0", hoursAgo: 5, body: "- notes" },
      { tag: "v2.1.0", hoursAgo: 10, body: "- notes" },
      { tag: "v2.0.0", hoursAgo: 30, body: fail("v2.0.0") },
      { tag: "v1.0.0", hoursAgo: 40, body: pass("v1.0.0") },
      { tag: "v0.9.0", hoursAgo: 50, body: pass("v0.9.0") },
    ]);
    const tags = await readStallTags("/repo", "o/r", c.sh, c.results, { "v3.0.0": "録画が足りない: packages/a.jsonl" });
    expect(tags.map((x) => [x.tag, x.result, x.reason])).toEqual([
      ["v4.0.0", null, "Release が無いか読めない"],
      ["v3.0.0", null, "録画が足りない: packages/a.jsonl"],
      ["v2.1.0", null, "タグの CI の記録が無い"],
      ["v2.0.0", "fail", "`bun test` が落ちた"],
      ["v1.0.0", "pass", undefined],
    ]);
    expect(c.viewed).not.toContain("v0.9.0");
  });

  test("a pass written in a Release's body is not a pass: the tag stays unjudged until a job of the app judged it", async () => {
    const c = clone([
      { tag: "v2.0.0", hoursAgo: 30, body: pass("v2.0.0"), recorded: null },
      { tag: "v1.5.0", hoursAgo: 35, body: pass("v1.5.0"), recorded: "fail" },
      { tag: "v1.0.0", hoursAgo: 40, body: "- notes", recorded: "pass" },
    ]);
    expect((await readStallTags("/repo", "o/r", c.sh, c.results)).map((x) => [x.tag, x.result, x.reason])).toEqual([
      ["v2.0.0", null, "タグの CI の記録が無い"],
      ["v1.5.0", "fail", undefined],
      ["v1.0.0", "pass", undefined],
    ]);
    // records that cannot be read are not "no result"
    await expect(readStallTags("/repo", "o/r", c.sh, async () => { throw new Error("the app is not reachable"); })).rejects.toThrow("not reachable");
  });

  test("publicTarget reads ops.config.json's publicSync.target", () => {
    const dir = mkdtempSync(join(tmpdir(), "sb-public-stall-test-"));
    try {
      expect(publicTarget(dir)).toBeNull();
      writeFileSync(join(dir, "ops.config.json"), JSON.stringify({ publicSync: { target: "pub/lic" } }));
      expect(publicTarget(dir)).toBe("pub/lic");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stallFollow", () => {
  const stalled = [
    { tag: "v3.0.0", hoursAgo: 3, body: "- notes" },
    { tag: "v2.0.0", hoursAgo: 25, body: fail("v2.0.0") },
    { tag: "v1.0.0", hoursAgo: 40, body: pass("v1.0.0") },
  ];
  const opts = { target: "pub/lic", now: NOW, date: "2026-11-04", host: NO_HOST, skipped: { "v3.0.0": "録画が足りない: packages/a.jsonl packages/b.jsonl" } };

  test("a stall of 25 hours files one request with the reasons; the same day says nothing again", async () => {
    const q = requests();
    const c = clone(stalled);
    await stallFollow("o/r", "/repo", q.d(c), opts);
    await stallFollow("o/r", "/repo", q.d(c), opts);
    expect(q.open).toEqual([{ ref: "#100", title: STALL_TITLE }]);
    expect(q.comments).toEqual([]);
    const body = q.bodies[0]!;
    for (const s of [
      `${LAST_PASS_LINE}v1.0.0（2026-11-02T20:00Z）`,
      "  v3.0.0（2026-11-04T09:00Z）: 判定なし（録画が足りない: packages/a.jsonl packages/b.jsonl）",
      "  v2.0.0（2026-11-03T11:00Z）: fail（`bun test` が落ちた）",
      "公開側の最新のタグ: v0.18.0（2026-11-01T00:00:00Z）",
      "24 時間を超えて進んでいない（2026-11-03T11:00Z に付いたタグから）",
      "- 誰の言葉: 定期の検査",
      "- 経路: 公開の同期の見張り（scripts/public-stall.ts）",
      "## 派生 PBI",
    ]) expect(body).toContain(s);
  });

  test("release-check: a prerelease newer than Latest whose check failed is named in the reasons, in the request and in the next day's comment", async () => {
    const latest = { tag_name: "v0.18.0", prerelease: false, body: `[release-check] pass ${shaOf("v0.18.0")}` };
    const waiting = (verdict: string) => [{ tag_name: "v0.19.0", prerelease: true, body: `notes\n[release-check] ${verdict} ${shaOf("v0.19.0")}\n` }, latest];
    const line = "公開前の確認が落ちた: v0.19.0（プレリリースのまま。公開側の Latest は上がらない）";
    const q = requests();
    const c = clone(stalled, undefined, waiting("fail"));
    await stallFollow("o/r", "/repo", q.d(c), opts);
    expect(q.bodies[0]).toContain(line);
    expect(q.bodies[0]).toContain("公開前の確認（`scripts/release-check.ts`）を通ったものだけが Latest になる");
    await stallFollow("o/r", "/repo", q.d(c), { ...opts, date: "2026-11-05" });
    expect(q.comments.map((x) => x.body.includes(line))).toEqual([true]);
    // an older one that failed is still named when a newer one waits unchecked; two that failed are both named
    for (const [newer, named] of [["notes", "v0.19.0"], [`[release-check] fail ${shaOf("v0.20.0")}`, "v0.20.0、v0.19.0"]] as const) {
      const r = requests();
      await stallFollow("o/r", "/repo", r.d(clone(stalled, undefined, [{ tag_name: "v0.20.0", prerelease: true, body: newer }, ...waiting("fail")])), opts);
      expect(r.bodies[0]).toContain(`公開前の確認が落ちた: ${named}（`);
    }
    // a prerelease that passed or was not checked yet, and no prerelease at all, are not a failed check
    for (const releases of [waiting("pass"), [{ tag_name: "v0.19.0", prerelease: true, body: "notes" }, latest], [latest]]) {
      const r = requests();
      await stallFollow("o/r", "/repo", r.d(clone(stalled, undefined, releases)), opts);
      expect(r.bodies[0]).not.toContain("公開前の確認が落ちた");
    }
  });

  test("23 hours files nothing", async () => {
    const q = requests();
    await stallFollow("o/r", "/repo", q.d(clone([{ tag: "v2.0.0", hoursAgo: 23, body: fail("v2.0.0") }, { tag: "v1.0.0", hoursAgo: 40, body: pass("v1.0.0") }])), opts);
    expect(q.open).toEqual([]);
    expect(q.comments).toEqual([]);
  });

  test("an open request with the same title gets one comment a day instead of a second request", async () => {
    const q = requests();
    const c = clone(stalled);
    await stallFollow("o/r", "/repo", q.d(c), opts);
    const next = { ...opts, now: NOW + 24 * H, date: "2026-11-05" };
    await stallFollow("o/r", "/repo", q.d(c), next);
    await stallFollow("o/r", "/repo", q.d(c), next);
    expect(q.open).toHaveLength(1);
    expect(q.comments).toHaveLength(1);
    expect(q.comments[0]!.ref).toBe("#100");
    expect(q.comments[0]!.body).toStartWith("2026-11-05 の見張り: まだ進んでいない");
    expect(q.comments[0]!.body).toContain("v2.0.0（2026-11-03T11:00Z）: fail");
  });

  const PUB2 = "v0.19.0 2026-11-05T01:00:00Z";
  test("a new public Release comments once on a request with a derived PBI and does not close it; a new pass alone says nothing", async () => {
    const q = requests();
    await stallFollow("o/r", "/repo", q.d(clone(stalled)), opts);
    q.texts.set("#100", q.texts.get("#100")!.replace("## 派生 PBI\n", "## 派生 PBI\n- #123 原因を直す\n"));
    const passed = [{ tag: "v3.0.0", hoursAgo: 3, body: pass("v3.0.0") }, ...stalled.slice(1)];
    // the newest pass moved, the public repository did not (the sync has not sent it yet): no move to tell
    await stallFollow("o/r", "/repo", q.d(clone(passed)), opts);
    expect(q.comments).toEqual([]);
    await stallFollow("o/r", "/repo", q.d(clone(passed, PUB2)), opts);
    await stallFollow("o/r", "/repo", q.d(clone(passed, PUB2)), { ...opts, date: "2026-11-05" });
    expect(q.comments).toEqual([{ ref: "#100", body: "公開が進んだ: v0.19.0（2026-11-05T01:00:00Z、タグの CI を通った最新のタグ v3.0.0）" }]);
    expect(q.open).toHaveLength(1);
    expect(q.closed).toEqual([]);
    // no open request: nothing to say
    const r = requests();
    await stallFollow("o/r", "/repo", r.d(clone(passed, PUB2)), opts);
    expect(r.comments).toEqual([]);
  });

  const passed = [{ tag: "v3.0.0", hoursAgo: 3, body: pass("v3.0.0") }, ...stalled.slice(1)];

  test("the stall cleared and published with no derived PBI: one closing comment with both tags, closed once", async () => {
    const q = requests();
    await stallFollow("o/r", "/repo", q.d(clone(stalled)), opts);
    await stallFollow("o/r", "/repo", q.d(clone(passed, PUB2)), opts);
    await stallFollow("o/r", "/repo", q.d(clone(passed, PUB2)), opts);
    expect(q.closed).toEqual([{ ref: "#100", body: ["止まりが解けた: 公開側の最新のタグ v0.19.0（2026-11-05T01:00:00Z）", `${LAST_PASS_LINE}v3.0.0`, "派生 PBI が無いので見張りが閉じた（原因は PBI を経ずに直った）"].join("\n") }]);
    expect(q.comments).toEqual([]);
    expect(q.open).toEqual([]);
  });

  test("a derived PBI in the body keeps the request open: only 公開が進んだ; a number in a comment is not read", async () => {
    const q = requests();
    await stallFollow("o/r", "/repo", q.d(clone(stalled)), opts);
    q.texts.set("#100", q.texts.get("#100")!.replace("## 派生 PBI\n", "## 派生 PBI\n- #123 原因を直す\n"));
    await stallFollow("o/r", "/repo", q.d(clone(passed, PUB2)), opts);
    expect(q.closed).toEqual([]);
    expect(q.comments.map((c) => c.body.split("（")[0])).toEqual(["公開が進んだ: v0.19.0"]);
    const r = requests();
    await stallFollow("o/r", "/repo", r.d(clone(stalled)), opts);
    await r.d(clone(stalled)).comment("#100", "## 派生 PBI\n- #456 コメントの番号");
    await stallFollow("o/r", "/repo", r.d(clone(passed, PUB2)), opts);
    expect(r.closed).toHaveLength(1);
    // a heading quoted in a fence above the real section does not hide the PBI the section names
    const f = requests();
    await stallFollow("o/r", "/repo", f.d(clone(stalled)), opts);
    f.texts.set("#100", f.texts.get("#100")!.replace("## 派生 PBI\n", "## 派生 PBI\n- #123 原因を直す\n").replace("## 出典", "```text\n## 派生 PBI\n```\n\n## 出典"));
    await stallFollow("o/r", "/repo", f.d(clone(passed, PUB2)), opts);
    expect(f.closed).toEqual([]);
  });

  test("a publication already told while the stall stood: the run that finds the stall over closes", async () => {
    const q = requests();
    await stallFollow("o/r", "/repo", q.d(clone(stalled)), opts);
    const moved = clone([{ tag: "v3.0.0", hoursAgo: 3, body: "- notes" }, { tag: "v2.0.0", hoursAgo: 25, body: pass("v2.0.0") }, stalled[2]!], PUB2);
    await stallFollow("o/r", "/repo", q.d(moved), { ...opts, now: NOW + 24 * H, date: "2026-11-05" });
    expect(q.comments.map((c) => c.body.split("（")[0])).toContain("公開が進んだ: v0.19.0");
    const over = clone([{ tag: "v4.0.0", hoursAgo: 1, body: pass("v4.0.0") }, { tag: "v3.0.0", hoursAgo: 3, body: "- notes" }, { tag: "v2.0.0", hoursAgo: 25, body: pass("v2.0.0") }], PUB2);
    await stallFollow("o/r", "/repo", q.d(over), { ...opts, now: NOW + 48 * H, date: "2026-11-06" });
    expect(q.closed.map((c) => c.body?.split("\n")[1])).toEqual([`${LAST_PASS_LINE}v4.0.0`]);
  });

  test("no pass read back (the tags read are all newer than a day and none passed): the stall is not read as over, no close", async () => {
    const q = requests();
    await stallFollow("o/r", "/repo", q.d(clone(stalled)), opts);
    const young = clone([{ tag: "v3.0.0", hoursAgo: 3, body: "- notes" }, { tag: "v2.0.0", hoursAgo: 5, body: fail("v2.0.0") }], PUB2);
    await stallFollow("o/r", "/repo", q.d(young), opts);
    expect(q.closed).toEqual([]);
  });

  test("a close that failed after its comment: the next run closes without the comment again", async () => {
    const q = requests();
    await stallFollow("o/r", "/repo", q.d(clone(stalled)), opts);
    const d = q.d(clone(passed, PUB2));
    const said: Array<string | null> = [];
    let fails = 1;
    const flaky = { ...d, close: async (ref: string, body: string | null) => {
      said.push(body);
      if (body !== null) await d.comment(ref, body);
      if (fails-- > 0) throw new Error("close failed");
      await d.close(ref, null);
    } };
    await expect(stallFollow("o/r", "/repo", flaky, opts)).rejects.toThrow("close failed");
    await stallFollow("o/r", "/repo", flaky, opts);
    expect(said.map((b) => b?.split("\n")[0] ?? null)).toEqual(["止まりが解けた: 公開側の最新のタグ v0.19.0（2026-11-05T01:00:00Z）", null]);
    expect(q.open).toEqual([]);
  });

  test("no close while a newer tag still stands, or while the public Release is the same or unread", async () => {
    const q = requests();
    await stallFollow("o/r", "/repo", q.d(clone(stalled)), opts);
    // a newer tag still stands after a publication
    const moved = clone([{ tag: "v3.0.0", hoursAgo: 3, body: "- notes" }, { tag: "v2.0.0", hoursAgo: 25, body: pass("v2.0.0") }, stalled[2]!], PUB2);
    await stallFollow("o/r", "/repo", q.d(moved), { ...opts, now: NOW + 24 * H, date: "2026-11-05" });
    // the stall is over but the public Release is the same one
    await stallFollow("o/r", "/repo", q.d(clone(passed)), opts);
    // the public repository cannot be read
    await stallFollow("o/r", "/repo", q.d(clone(passed, new Error("403"))), opts);
    expect(q.closed).toEqual([]);
    expect(q.open).toHaveLength(1);
  });

  test("after the close, the next stall files a new request", async () => {
    const q = requests();
    await stallFollow("o/r", "/repo", q.d(clone(stalled)), opts);
    await stallFollow("o/r", "/repo", q.d(clone(passed, PUB2)), opts);
    expect(q.open).toEqual([]);
    await stallFollow("o/r", "/repo", q.d(clone(stalled, PUB2)), { ...opts, now: NOW + 48 * H, date: "2026-11-06" });
    expect(q.open).toEqual([{ ref: "#101", title: STALL_TITLE }]);
    expect(q.bodies).toHaveLength(2);
    expect(q.comments).toEqual([]);
  });

  test("a close that throws leaves the request open and reaches the caller (tag-ci's catch puts it on stderr)", async () => {
    const q = requests();
    await stallFollow("o/r", "/repo", q.d(clone(stalled)), opts);
    q.failClose(new Error("app down"));
    await expect(stallFollow("o/r", "/repo", q.d(clone(passed, PUB2)), opts)).rejects.toThrow("app down");
    expect(q.open).toHaveLength(1);
  });

  test("a publication while a newer tag still stands: said once, next to the daily comment", async () => {
    const q = requests();
    await stallFollow("o/r", "/repo", q.d(clone(stalled)), opts);
    // v2.0.0 passes on a walk back and is published; v3.0.0 (newer, unjudged) has stood 27 hours a day later
    const moved = clone([{ tag: "v3.0.0", hoursAgo: 3, body: "- notes" }, { tag: "v2.0.0", hoursAgo: 25, body: pass("v2.0.0") }, stalled[2]!], PUB2);
    const next = { ...opts, now: NOW + 24 * H, date: "2026-11-05" };
    await stallFollow("o/r", "/repo", q.d(moved), next);
    await stallFollow("o/r", "/repo", q.d(moved), next);
    expect(q.comments.map((c) => c.body.split("\n")[0])).toEqual(["公開が進んだ: v0.19.0（2026-11-05T01:00:00Z、タグの CI を通った最新のタグ v2.0.0）", "2026-11-05 の見張り: まだ進んでいない"]);
  });

  test("the public repository unread when filed: the first read is written down once, and a publication after it is told", async () => {
    const q = requests();
    await stallFollow("o/r", "/repo", q.d(clone(stalled, new Error("403"))), opts);
    // the stall is over (v3.0.0 passed) before the public repository is read: the read is the baseline, not a move
    const passed = [{ tag: "v3.0.0", hoursAgo: 3, body: pass("v3.0.0") }, ...stalled.slice(1)];
    await stallFollow("o/r", "/repo", q.d(clone(passed)), opts);
    await stallFollow("o/r", "/repo", q.d(clone(passed)), opts);
    expect(q.comments.map((c) => c.body)).toEqual([`${PUBLIC_LINE}v0.18.0（2026-11-01T00:00:00Z。要望を立てたときは読めなかった。この後の公開をこれと比べる）`]);
    await stallFollow("o/r", "/repo", q.d(clone(passed, PUB2)), opts);
    // the baseline read counts as what the request read: the publication after it ends the stall for good, and with no derived PBI the watch closes
    expect(q.comments).toHaveLength(1);
    expect(q.closed.map((c) => c.body?.split("\n")[0])).toEqual(["止まりが解けた: 公開側の最新のタグ v0.19.0（2026-11-05T01:00:00Z）"]);
  });

  test("a body without the reasons (a value usable for auth) keeps the newest pass and the public tag: a stall that goes on says no false move", async () => {
    const q = requests();
    const secret = { ...opts, skipped: { "v3.0.0": "token ghp_" + "a".repeat(36) } };
    await stallFollow("o/r", "/repo", q.d(clone(stalled)), secret);
    expect(q.bodies[0]).not.toContain("ghp_");
    expect(q.bodies[0]).toContain(`${LAST_PASS_LINE}v1.0.0`);
    expect(q.bodies[0]).toContain(`${PUBLIC_LINE}v0.18.0`);
    await stallFollow("o/r", "/repo", q.d(clone(stalled)), { ...secret, now: NOW + 24 * H, date: "2026-11-05" });
    expect(q.comments.map((c) => c.body.split("\n")[0])).toEqual(["2026-11-05 の見張り: まだ進んでいない"]);
  });

  test("skipReason: missing recordings by name; a list that could not be read as its note", () => {
    expect(skipReason(["packages/a.jsonl", "packages/b.jsonl"])).toBe("録画が足りない: packages/a.jsonl packages/b.jsonl");
    expect(skipReason(["（録画の一覧を読めなかった）"])).toBe("（録画の一覧を読めなかった）");
  });

  test("a reason with a value usable for auth is not written", () => {
    const j = judgeStall({ now: NOW, tags: [{ ...t("v2.0.0", 30, null), reason: "token ghp_" + "a".repeat(36) }, t("v1.0.0", 40, "pass")], publicLatest: null });
    if (!j.stalled) throw new Error("expected a stall");
    const { body } = stallRequest({ ...j, publicLatest: null }, "2026-11-04", NO_HOST);
    expect(body).not.toContain("ghp_");
    expect(body).toContain("認証に使える値が含まれるので書かない");
  });
});

test("the stall watch reads the failed step from the Release on the host tag-ci writes it (github.com), so GH_HOST does not make it miss the reason", async () => {
  const sha = "a".repeat(40);
  const filed: string[] = [];
  await stallFollow("o/r", ".", {
    sh: async (cmd) => {
      if (cmd.includes("for-each-ref")) return `v1.0.0\t1\t${sha}\t\n`;
      if (cmd[cmd.indexOf("-R") + 1] === "github.com/o/r") return `## CI\n[tag-ci] fail ${sha}\n\n\`bun test\` が落ちた:\n    (fail) a > b\n`;
      throw new Error("Release missing on the default host");
    },
    results: async () => new Map([[sha, "fail" as const]]),
    history: async () => ({ last: "fail", before: null }),
    open: async () => [],
    file: async (req) => {
      filed.push(req.body);
      return { filed: 1 };
    },
    text: async () => "",
    comment: async () => {},
    close: async () => {},
    log: () => {},
    print: () => {},
  }, { target: null, now: 48 * 3600_000 });
  expect(filed).toHaveLength(1);
  expect(filed[0]).toContain("`bun test` が落ちた");
});
