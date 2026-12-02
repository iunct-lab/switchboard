// test-reads: docs/design/local-container.md apps/web/src/policies.ts apps/web/src/priceForm.ts apps/web/src/login.ts apps/web/src/i18n.ts apps/web/src/i18n/settings.ts
import { expect, test, describe } from "bun:test";
import { describeRelease, releasePanel, rescueLink, runningParts, shortSha } from "./release.ts";

const entry = { ts: 0, from: "a".repeat(40), to: "b".repeat(40), ok: false, reason: "the candidate exited (1) before it answered: Error: boom" } as const;

test("a rejected promotion says that the version did not change, and why", () => {
  expect(describeRelease({ ...entry, action: "rejected" })).toEqual({ text: "bbbbbbb の昇格を却下（今の版のまま） — the candidate exited (1) before it answered: Error: boom", ok: false });
});

test("an automatic rollback names both versions; a promotion is the only good news", () => {
  expect(describeRelease({ ...entry, action: "auto-rollback", from: entry.to, to: entry.from, reason: "went back by itself" }).text).toBe("bbbbbbb は切り替え後に確認できず、自動で aaaaaaa に戻した — went back by itself");
  expect(describeRelease({ ...entry, action: "promote", ok: true, reason: "confirmed" })).toEqual({ text: "bbbbbbb に昇格した — confirmed", ok: true });
  expect(shortSha(null)).toBe("なし");
});

test("promote sends the commit that was on the button, not whatever HEAD is by then", async () => {
  const { api } = await import("./api/index.ts");
  const real = globalThis.fetch;
  const sent: Array<{ url: string; body: unknown }> = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    sent.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Response.json({ started: "promote", commit: "a".repeat(40) }, { status: 202 });
  }) as unknown as typeof fetch;
  try {
    await api.promote("a".repeat(40));
    expect(sent).toEqual([{ url: "/api/daemon/promote", body: { commit: "a".repeat(40), force: false } }]);
  } finally {
    globalThis.fetch = real;
  }
});

test("the rescue page's link: only under sb-rescue and only when the daemon names the page, as it is", () => {
  expect(rescueLink(null)).toBeNull();
  expect(rescueLink({ managed: false, rescuePage: "http://127.0.0.1:47841" })).toBeNull();
  expect(rescueLink({ managed: true })).toBeNull();
  expect(rescueLink({ managed: true, rescuePage: "https://d1.example.net/rescue/" })).toBe("https://d1.example.net/rescue/");
  expect(rescueLink({ managed: true, rescuePage: "http://127.0.0.1:47841" })).toBe("http://127.0.0.1:47841");
});

test("promotion: the backlog line says which tag waits for how many Tasks, or which failed tag the app stays behind, with the rescue page", async () => {
  const { promotionLine } = await import("./release.ts");
  const managed = { managed: true, rescuePage: "https://d1.example.net/rescue/" };
  expect(promotionLine({ ...managed, hold: { tag: "v0.30.0", failed: true, reason: "昇格に失敗した版のまま: v0.30.0", busyTasks: 0 } })).toEqual({ text: "昇格に失敗した版のまま: v0.30.0", link: "https://d1.example.net/rescue/" });
  expect(promotionLine({ ...managed, hold: { tag: "v0.30.0", failed: false, reason: "1 件の Task が動いているので v0.30.0 の昇格を待つ", busyTasks: 2 } })).toEqual({ text: "v0.30.0 の昇格待ち: 動いている・待っている Task 2 件が終わると入る", link: null });
  // held by something that is not a Task: the line does not say that Tasks ending will bring it in
  expect(promotionLine({ ...managed, hold: { tag: "v0.30.0", failed: false, tasks: false, reason: "v0.30.0 はタグの CI が失敗しているので自動では昇格しない", busyTasks: 3 } })).toEqual({ text: "v0.30.0 はタグの CI が失敗しているので自動では昇格しない", link: null });
  expect(promotionLine({ ...managed, hold: null })).toBeNull();
  expect(promotionLine({ managed: false, hold: { tag: "v0.30.0", failed: false, reason: "", busyTasks: 1 } })).toBeNull();
  expect(promotionLine(null)).toBeNull();
});

const managed = { managed: true, head: "b".repeat(40), headSubject: "feat: x", current: "a".repeat(40), ahead: 1, busyTasks: 0, busy: null, history: [] } as const;

test("panel: outside sb-rescue there is one line and no button", async () => {
  const { releasePanel } = await import("./release.ts");
  expect(releasePanel(null)).toBeNull();
  expect(releasePanel({ managed: false })).toEqual({ lines: [{ text: "リリースから動いていないので昇格はありません", warn: false }], canPromote: false, promoteSha: null, busyTasks: 0, release: null, warn: false });
  expect(releasePanel({ managed: false, error: "sb-rescue did not answer" })!.lines).toEqual([{ text: "sb-rescue did not answer", warn: true }]);
});

test("panel: ahead says how far HEAD is, and only ahead >= 1 can promote", async () => {
  const { releasePanel } = await import("./release.ts");
  const at = (ahead: number | null | undefined, extra = {}) => releasePanel({ ...managed, ahead, ...extra });
  expect(at(1)!.lines.map((l) => l.text)).toEqual(["動いている版: aaaaaaa", "HEAD: bbbbbbb feat: x — 1 コミット先"]);
  expect(at(1)!.canPromote).toBe(true);
  expect(at(0)!.lines[1]!.text).toBe("HEAD: bbbbbbb feat: x — 最新の版が動いています");
  expect(at(0)!.canPromote).toBe(false);
  expect(at(null)!.lines[1]!.text).toContain("数えられません");
  expect(at(null)!.canPromote).toBe(false);
  expect(at(1, { busy: "promote" })!.canPromote).toBe(false); // sb-rescue is in the middle of something
  expect(at(1)!.promoteSha).toBe("b".repeat(40));
  expect(at(1, { behind: 0 })!.promoteSha).toBe("b".repeat(40));
  expect(at(0, { behind: 0 })!.lines[1]!.text).toContain("最新の版が動いています");
  expect(at(0)!.promoteSha).toBeNull();
});

test("panel: a warning line marks the view as warn, and none leaves it unmarked", async () => {
  const { releasePanel } = await import("./release.ts");
  const latest = { tag: "v0.9.0", sha: "c".repeat(40), ahead: 3, newer: true };
  const rv = (state: string, extra = {}) => ({ tag: "v0.9.0", sha: "c".repeat(40), state, findings: [{ path: "a.ts", why: "x" }], reason: "r", taskId: "t1", at: Date.UTC(2030, 0, 1), ...extra });
  const at = (extra: Record<string, unknown>) => releasePanel({ ...managed, ahead: 0, ...extra } as never)!.warn;
  expect(at({ latestRelease: latest, review: rv("concern") })).toBe(true);
  expect(at({ latestRelease: latest, review: rv("failed") })).toBe(true);
  expect(at({ history: [{ ts: 0, action: "rejected", from: "a", to: "b".repeat(40), ok: false, reason: "boom" }] })).toBe(true);
  expect(at({ lastError: "disk full" })).toBe(true);
  expect(releasePanel({ managed: false, error: "sb-rescue did not answer" })!.warn).toBe(true);
  expect(at({})).toBe(false);
  expect(at({ latestRelease: latest, review: rv("ok") })).toBe(false);
  expect(releasePanel({ managed: false })!.warn).toBe(false);
});

test("panel: HEAD behind what runs is not 'latest' and promotes nothing", async () => {
  const { releasePanel } = await import("./release.ts");
  const v = releasePanel({ ...managed, ahead: 0, behind: 3 })!;
  expect(v.lines[1]!.text).toBe("HEAD: bbbbbbb feat: x — 動いている版のほうが新しい（チェックアウトはタグに追従しない）");
  expect(v.lines[1]!.text).not.toContain("最新の版が動いています");
  expect(v.canPromote).toBe(false);
  expect(v.promoteSha).toBeNull();
});

test("panel: busy tasks, the hold, the last operation and a failure each get a line", async () => {
  const { releasePanel } = await import("./release.ts");
  expect(releasePanel({ ...managed, busyTasks: 0 })!.busyTasks).toBe(0);
  expect(releasePanel({ ...managed, busyTasks: 2 })!.busyTasks).toBe(2);
  const p = releasePanel({
    ...managed,
    dirty: true,
    hold: { tag: "v0.3.0", failed: false, reason: "r", busyTasks: 2 },
    history: [{ ts: 0, action: "rejected", from: "a", to: "b".repeat(40), ok: false, reason: "boom" }],
    lastError: "disk full",
  })!;
  expect(p.lines.map((l) => l.text)).toEqual([
    "動いている版: aaaaaaa",
    "HEAD: bbbbbbb feat: x — 1 コミット先",
    "未コミットの変更は含まれません",
    "直近: bbbbbbb の昇格を却下（今の版のまま） — boom",
    "v0.3.0 の昇格待ち: 動いている・待っている Task 2 件が終わると入る",
    "失敗: disk full",
  ]);
  expect(p.lines.filter((l) => l.warn).map((l) => l.text)).toEqual(["直近: bbbbbbb の昇格を却下（今の版のまま） — boom", "失敗: disk full"]);
});

test("panel: asked is a line until what runs is that sha, and an error is a warning", async () => {
  const { releasePanel } = await import("./release.ts");
  const at = Date.UTC(2030, 0, 1, 0, 5); // 09:05 JST whatever the browser's time zone; another day than now, so with the date
  const asked = { tag: "v0.3.0", sha: "c".repeat(40), at, by: "backlog-next" as const };
  const texts = (r: Parameters<typeof releasePanel>[0]) => releasePanel(r)!.lines.filter((l) => l.text.includes("v0.3.0"));
  expect(texts({ ...managed, asked })).toEqual([{ text: "v0.3.0 の昇格を依頼（1/1 09:05、バックログを進める）", warn: false }]);
  expect(texts({ ...managed, asked: { ...asked, by: "check" } })[0]!.text).toBe("v0.3.0 の昇格を依頼（1/1 09:05、定期の確認）");
  expect(texts({ ...managed, asked: { ...asked, by: "idle" } })[0]!.text).toBe("v0.3.0 の昇格を依頼（1/1 09:05、Task が空いた）");
  expect(texts({ ...managed, asked: { ...asked, error: "refused" } })).toEqual([{ text: "v0.3.0 の昇格を依頼できない: refused", warn: true }]);
  // what runs caught up with it: no line; none asked: no line
  expect(texts({ ...managed, current: asked.sha, asked })).toEqual([]);
  expect(texts({ ...managed, asked: null })).toEqual([]);
});

test("newVersionLink shows only when HEAD is ahead of what runs under sb-rescue", async () => {
  const { newVersionLink } = await import("./release.ts");
  expect(newVersionLink(null)).toBeNull();
  expect(newVersionLink({ managed: false })).toBeNull();
  expect(newVersionLink({ ...managed, ahead: 0 })).toBeNull();
  expect(newVersionLink({ ...managed, ahead: null })).toBeNull();
  expect(newVersionLink({ ...managed, ahead: 1 })).toBe("新しい版 bbbbbbb →");
});

test("rebuildLink counts only the tools that differ; hostToolsView lists them and the unreadable ones, never as the same", async () => {
  const { rebuildLink, hostToolsView } = await import("./release.ts");
  const row = (label: string, installed: string | null, pinned: string | null, state: "same" | "differs" | "unreadable") => ({ name: label, label, installed, pinned, state });
  const tools = [row("Docker", "29.10.1", "29.10.1", "same"), row("Docker Compose", "5.7.1", "5.8.0", "differs"), row("SAM CLI", "1.172.1", "1.174.0", "differs"), row("gitleaks", null, "8.30.1", "unreadable")];
  const at = Date.UTC(2026, 10, 25, 22, 12); // 2026-11-26 07:12 JST
  expect(rebuildLink({ ...managed, hostTools: tools })).toEqual({ wide: "作り直し待ち 2 →", narrow: "作り直し 2" });
  expect(hostToolsView({ ...managed, hostTools: tools, lastRebuild: at })).toEqual({
    title: "ホストの道具 — 作り直し待ち 2 件",
    rows: [
      { label: "Docker Compose", installed: "5.7.1", pinned: "5.8.0", warn: true },
      { label: "SAM CLI", installed: "1.172.1", pinned: "1.174.0", warn: true },
      { label: "gitleaks", installed: "読めない", pinned: "8.30.1", warn: false },
    ],
    note: "最後の作り直し: 2026/11/26 07:12。 新しい版は次の 作り直す で入ります（救援画面）。",
  });
  // nothing waits: no mark; an unreadable tool alone gives no mark and is still listed
  const same = tools.filter((x) => x.state === "same");
  expect(rebuildLink({ ...managed, hostTools: same })).toBeNull();
  expect(hostToolsView({ ...managed, hostTools: same, lastRebuild: null })).toEqual({ title: "ホストの道具", rows: [], note: "入っている版は固定版と同じです。 最後の作り直し: 記録なし。" });
  const unreadable = tools.filter((x) => x.state !== "differs");
  expect(rebuildLink({ ...managed, hostTools: unreadable })).toBeNull();
  expect(hostToolsView({ ...managed, hostTools: unreadable })!.rows).toHaveLength(1);
  // no 作り直す here (or not compared yet): neither the mark nor the breakdown
  for (const r of [null, { managed: false }, { ...managed }, { ...managed, hostTools: null }]) {
    expect(rebuildLink(r)).toBeNull();
    expect(hostToolsView(r)).toBeNull();
  }
});

test("the header reads the release status again only while the daemon is still comparing the host's tools", async () => {
  const { releaseRereadMs, rebuildLink } = await import("./release.ts");
  // a new daemon's first answer: no rows yet, so no mark, and the header asks again
  const first = { ...managed, hostTools: null, hostToolsPending: true };
  expect(rebuildLink(first)).toBeNull();
  expect(releaseRereadMs(first)).toBe(3000);
  for (const r of [null, { managed: false }, { ...managed }, { ...managed, hostTools: [], hostToolsPending: false }]) expect(releaseRereadMs(r)).toBeNull();
});

test("HostTools draws the waiting tools with both versions and the last rebuild, and nothing without a comparison", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { HostTools } = await import("./components/HostTools.tsx");
  const tools = [{ name: "COMPOSE_VERSION", label: "Docker Compose", installed: "5.7.1", pinned: "5.8.0", state: "differs" as const }, { name: "UV_VERSION", label: "uv", installed: "0.13.10", pinned: "0.13.10", state: "same" as const }];
  const html = renderToStaticMarkup(createElement(HostTools, { release: { ...managed, hostTools: tools, lastRebuild: Date.UTC(2026, 10, 25, 22, 12) } }));
  expect(html).toContain("ホストの道具 — 作り直し待ち 1 件");
  expect(html).toContain('<span>Docker Compose</span><span class="warn">5.7.1</span><span>5.8.0</span>');
  expect(html).not.toContain("uv");
  expect(html).toContain("最後の作り直し: 2026/11/26 07:12。");
  expect(renderToStaticMarkup(createElement(HostTools, { release: { ...managed, hostTools: null } }))).toBe("");
});

test("in English: the release lines, a policy row, a price form error and the login's end read in English", () => {
  // the language is read once when i18n.ts loads: a fresh process with the browser's choice set to en
  const at = (f: string) => JSON.stringify(new URL(f, import.meta.url).pathname);
  const code = `globalThis.localStorage = { getItem: (k) => (k === "switchboard.lang" ? "en" : null) };
const { describeRelease, releasePanel, shortSha } = await import(${at("./release.ts")});
const { policyRow, policyState } = await import(${at("./policies.ts")});
const { parsePriceForm, EMPTY_PRICE_FORM } = await import(${at("./priceForm.ts")});
const { sessionLabel } = await import(${at("./login.ts")});
const policy = { id: "p", op: "merge", target: "PR #1", when: [], scope: "pbi", pbi: 7, workspaceId: "w", expiresAt: null, revokedAt: null, useCount: 0, firstUsedAt: null, uses: [] };
console.log(JSON.stringify([
  describeRelease({ ts: 0, action: "rejected", from: null, to: "b".repeat(40), ok: false, reason: "boom" }).text,
  shortSha(null),
  releasePanel({ managed: true, current: "a".repeat(40), head: "b".repeat(40), ahead: 2, dirty: true }).lines.map((l) => l.text),
  policyState(policy, 0).text,
  policyRow(policy, (id) => id, 0),
  parsePriceForm({ ...EMPTY_PRICE_FORM, model: "m", input: "x" }),
  sessionLabel({ idleUntil: 0, expiresAt: 0 }, 1).text.replace(/\\d+\\/\\d+ \\d+:\\d+/, "D"),
]));`;
  const r = Bun.spawnSync([process.execPath, "-e", code]);
  expect(r.stderr.toString()).toBe("");
  expect(JSON.parse(r.stdout.toString())).toEqual([
    "Rejected promoting bbbbbbb (still on the current version) — boom",
    "none",
    ["Running version: aaaaaaa", "HEAD: bbbbbbb — commits ahead: 2", "Uncommitted changes are not included"],
    "Active",
    { scope: "Within this PBI (#7)", subject: "merge: PR #1", when: "No conditions", expires: "No expiry (once only)", uses: "Unused" },
    "input is not a number: x",
    "Logged in until D",
  ]);
});

describe("release review", () => {
  test("promote without waiting is bound to what was pressed for: a poll that moves the target or its check drops it", async () => {
    const { pendingForce, promoteTarget, releasePanel } = await import("./release.ts");
    const status = (tag: string, review: Record<string, unknown>) => ({ ...managed, ahead: 0, latestRelease: { tag, sha: "a".repeat(40), ahead: 1, newer: true }, review: { tag, sha: "a".repeat(40), findings: [], reason: null, at: 0, ...review } }) as never;
    const target = (r: never) => promoteTarget(r, releasePanel(r));
    const failed = status("v1", { state: "failed", reason: "使用上限", taskId: "t1" });
    const pressed = target(failed);
    expect(pressed?.commit).toBe("v1");
    expect(pendingForce(pressed, target(failed))).toBe("v1");
    // a newer tag with a concern: only its own dialog can send it
    expect(pendingForce(pressed, target(status("v2", { state: "concern", findings: [{ path: "a.ts", why: "x" }], taskId: "t2" })))).toBeNull();
    // the same tag checked again (確かめ直す) and now with a concern: the approval was for the failed check, not these findings
    expect(pendingForce(pressed, target(status("v1", { state: "running", taskId: "t3" })))).toBeNull();
    expect(pendingForce(pressed, target(status("v1", { state: "concern", findings: [{ path: "a.ts", why: "x" }], taskId: "t3" })))).toBeNull();
    expect(pendingForce(null, target(failed))).toBeNull();
  });

  const latest = { tag: "v0.9.0", sha: "c".repeat(40), ahead: 41, newer: true };
  const review = (over: Record<string, unknown>) => ({ tag: "v0.9.0", sha: "c".repeat(40), state: "running", findings: [], reason: null, taskId: "task_1", at: Date.UTC(2030, 0, 1, 0, 5), ...over });
  const panel = async (extra: Record<string, unknown>) => (await import("./release.ts")).releasePanel({ ...managed, ahead: 0, latestRelease: latest, ...extra } as never)!;
  const texts = (p: { lines: Array<{ text: string }> }) => p.lines.map((l) => l.text);

  test("running: the release, the state and the waiting line; the update cannot be pressed", async () => {
    const hold = { tag: "v0.9.0", failed: false, reason: "v0.9.0 の差分を確認中", busyTasks: 0 };
    const p = await panel({ review: review({ state: "running" }), hold });
    expect(texts(p).some((x) => x.includes("昇格待ち"))).toBe(false); // the hold's Task-waiting wording would be wrong while the check runs
    expect(texts(p)).toContain("新しいリリース: v0.9.0（公開側）— 動いている版から 41 コミット先");
    expect(texts(p).some((x) => x.startsWith("HEAD:"))).toBe(false); // HEAD is what runs: "the latest version runs" would contradict the release
    expect(texts(p)).toContain("差分の確認: 確認中");
    expect(texts(p)).toContain("確認が終わるまで、この版には上がりません");
    expect(p.canPromote).toBe(false);
    expect(p.release).toEqual({ tag: "v0.9.0", state: "running", confirm: null, canReview: false, pressNeedsCheck: false, taskLink: "/task/task_1" });
  });

  test("a check that could not be started says why: the hold's own reason is a line of the card, although no check has a state", async () => {
    const reason = "v0.9.0 の差分の確認を始められない: 確認に使うランナーが使用上限";
    const p = await panel({ review: null, hold: { tag: "v0.9.0", failed: false, tasks: false, reason, busyTasks: 0 } });
    expect(p.release).toMatchObject({ state: null });
    expect(p.lines).toContainEqual({ text: reason, warn: true });
    // a hold that waits for Tasks is not said while nothing was checked (its wording would be wrong), as before
    const waiting = await panel({ review: null, hold: { tag: "v0.9.0", failed: false, reason: "r", busyTasks: 2 } });
    expect(texts(waiting).some((x) => x.includes("昇格待ち"))).toBe(false);
  });

  test("ok: no concern with the time, the update is allowed without a dialog", async () => {
    const p = await panel({ review: review({ state: "ok" }), hold: { tag: "v0.9.0", failed: false, reason: "r", busyTasks: 2 } });
    expect(texts(p)).toContain("差分の確認: 懸念なし（1/1 09:05）");
    expect(texts(p)).toContain("v0.9.0 の昇格待ち: 動いている・待っている Task 2 件が終わると入る"); // once cleared, waiting for the Tasks is the hold
    expect(p.canPromote).toBe(true);
    expect(p.release).toMatchObject({ state: "ok", confirm: null, canReview: false });
  });

  test("concern: every finding is a line (not folded), the dialog lists them, and it can be checked again", async () => {
    const findings = [{ path: "packages/core/src/server.ts", why: "環境変数を外の URL へ送る" }, { path: "bun.lock", why: "レジストリ以外を指す依存" }];
    const p = await panel({ review: review({ state: "concern", findings }) });
    expect(texts(p)).toContain("差分の確認: 懸念あり 2 件（1/1 09:05）");
    expect(p.lines.filter((l) => l.text.startsWith("・")).map((l) => [l.text, l.warn])).toEqual([
      ["・packages/core/src/server.ts: 環境変数を外の URL へ送る", true],
      ["・bun.lock: レジストリ以外を指す依存", true],
    ]);
    expect(texts(p)).toContain("確認を通っていない版は自動では上がりません");
    expect(p.canPromote).toBe(true);
    expect(p.release!.confirm).toContain("v0.9.0 の差分の確認で懸念が見つかっています");
    expect(p.release!.confirm).toContain("・bun.lock: レジストリ以外を指す依存");
    expect(p.release).toMatchObject({ state: "concern", canReview: true });
  });

  test("failed: the reason is a warning, the dialog says it was not checked, and it can be checked again", async () => {
    const p = await panel({ review: review({ state: "failed", reason: "Claude Code が使用上限" }) });
    expect(p.lines.find((l) => l.text.startsWith("差分の確認"))).toEqual({ text: "差分の確認: 確かめられなかった — Claude Code が使用上限", warn: true });
    expect(p.release!.confirm).toBe("v0.9.0 の差分を確かめられていません（Claude Code が使用上限）。\n\n確かめずに、この版に更新しますか？");
    expect(p.release).toMatchObject({ state: "failed", canReview: true });
    expect((await panel({ review: review({ state: "failed" }) })).release!.confirm).toContain("理由が読めません");
  });

  test("a version installed from a Release (no git): the release line says it is newer and names no count of commits", async () => {
    // what the daemon answers from an update source: HEAD stands for what runs, and the commits cannot be counted
    const p = await panel({ head: managed.current, headSubject: undefined, ahead: 0, behind: 0, latestRelease: { tag: "v0.9.0", sha: "c".repeat(40), ahead: null, newer: true }, review: review({ state: "ok" }) });
    expect(texts(p)).toContain("新しいリリース: v0.9.0（公開側）— 動いている版より新しい");
    expect(texts(p).some((x) => x.includes("コミット先"))).toBe(false);
    expect(p.release).toMatchObject({ tag: "v0.9.0", state: "ok" });
    expect(p.canPromote).toBe(true);
  });

  test("no check yet: the update waits and the check can be started from the screen", async () => {
    expect((await panel({ review: null })).release).toMatchObject({ state: null, canReview: true });
  });

  test("an unchecked release can be updated: the button checks first, and the press shows while it waits and when it was stopped", async () => {
    const sha = "c".repeat(40);
    const p = await panel({ review: null });
    expect(p.canPromote).toBe(true);
    expect(p.release).toMatchObject({ state: null, canReview: true, pressNeedsCheck: true, confirm: null });
    // pressed: the check is not in yet, so the button waits and the line says what happens
    const waiting = await panel({ review: null, pressed: { tag: "v0.9.0", sha, at: Date.UTC(2030, 0, 1, 0, 5) } });
    expect(texts(waiting)).toContain("確認に懸念が無ければ v0.9.0 に上がります（1/1 09:05 に押した更新）");
    expect(waiting.canPromote).toBe(false);
    expect(waiting.release!.pressNeedsCheck).toBe(false);
    expect(texts(await panel({ review: review({ state: "running" }), pressed: { tag: "v0.9.0", sha, at: Date.UTC(2030, 0, 1, 0, 5) } }))).toContain("確認に懸念が無ければ v0.9.0 に上がります（1/1 09:05 に押した更新）");
    // stopped: a warning that says why, and the way on is the dialog's button
    for (const [stopped, why] of [["concern", "懸念があった"], ["failed", "確かめられなかった"]] as const) {
      const p = await panel({ review: review({ state: stopped }), pressed: { tag: "v0.9.0", sha, at: Date.UTC(2030, 0, 1, 0, 5), stopped } });
      expect(p.lines.find((l) => l.text.includes("に押した更新は"))).toEqual({ text: `1/1 09:05 に押した更新は、${why}ので止めました`, warn: true });
      expect(p.release!.confirm).not.toBeNull();
    }
    // a press made for another tag says nothing about this one
    expect(texts(await panel({ review: null, pressed: { tag: "v0.8.9", sha, at: 0 } })).some((x) => x.includes("押した更新"))).toBe(false);
  });

  test("no check yet, another tag's check, or a busy sb-rescue: the update waits", async () => {
    expect((await panel({ review: null, busy: "promote" })).canPromote).toBe(false);
    expect(texts(await panel({ review: null }))).toContain("差分の確認: まだ始まっていません");
    expect((await panel({ review: review({ tag: "v0.8.9", state: "ok" }) })).release!.state).toBeNull();
    expect((await panel({ review: review({ state: "ok" }), busy: "promote" })).canPromote).toBe(false);
  });

  test("HEAD behind what runs with a newer release: the HEAD line says what runs is newer, and the button names the tag, not HEAD", async () => {
    const p = await panel({ behind: 3, review: review({ state: "ok" }) });
    expect(texts(p).some((x) => x.includes("最新の版が動いています"))).toBe(false);
    expect(texts(p)).toContain("HEAD: bbbbbbb feat: x — 動いている版のほうが新しい（チェックアウトはタグに追従しない）");
    expect(texts(p)).toContain("新しいリリース: v0.9.0（公開側）— 動いている版から 41 コミット先");
    expect(p.canPromote).toBe(true);
    expect(p.promoteSha).toBeNull(); // what goes up is the tag (p.release), not the checkout's HEAD
    expect(p.release).toMatchObject({ tag: "v0.9.0", state: "ok" });
  });

  test("a release that is not newer than what runs (or cannot be counted) shows nothing", async () => {
    for (const ahead of [0, null]) {
      const p = await panel({ latestRelease: { ...latest, ahead, newer: false }, review: review({ state: "ok" }) });
      expect(p.release).toBeNull();
      expect(texts(p).some((x) => x.includes("v0.9.0"))).toBe(false);
    }
  });

  test("a development origin (latestRelease null) reads as before", async () => {
    const { releasePanel } = await import("./release.ts");
    const p = releasePanel({ ...managed, latestRelease: null, review: null })!;
    expect(p.release).toBeNull();
    expect(p.lines.map((l) => l.text)).toEqual(["動いている版: aaaaaaa", "HEAD: bbbbbbb feat: x — 1 コミット先"]);
    expect(p.canPromote).toBe(true);
  });

  test("managed: false: the new release and how to run it under sb-rescue, no button", async () => {
    const { releasePanel } = await import("./release.ts");
    const p = releasePanel({ managed: false, latestRelease: latest })!;
    expect(p.release).toBeNull();
    expect(p.canPromote).toBe(false);
    expect(texts(p)).toEqual(["リリースから動いていないので昇格はありません", "新しいリリース: v0.9.0（公開側）。sb-rescue の下で動かすと、差分を確かめてこの画面から更新できます（docs/design/releases-and-rescue.md の「Start (Linux)」）"]);
    expect(releasePanel({ managed: false, latestRelease: null })!.lines).toHaveLength(1);
  });

  test("newVersionLink shows a public copy's newer tag, with or without sb-rescue", async () => {
    const { newVersionLink } = await import("./release.ts");
    expect(newVersionLink({ ...managed, ahead: 0, latestRelease: latest })).toBe("新しい版 v0.9.0 →");
    expect(newVersionLink({ managed: false, latestRelease: latest })).toBe("新しい版 v0.9.0 →");
    expect(newVersionLink({ ...managed, ahead: 0, latestRelease: { ...latest, ahead: 0, newer: false } })).toBeNull();
    expect(newVersionLink({ ...managed, ahead: 1, latestRelease: null })).toBe("新しい版 bbbbbbb →");
  });
});

test("a web-only promotion is told apart from the core: two lines only when the daemon runs another version than current", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);
  expect(runningParts({ managed: true, running: a, current: b })).toEqual({ core: "aaaaaaa", web: "bbbbbbb" });
  expect(runningParts({ managed: true, running: a, current: a })).toBeNull();
  expect(runningParts({ managed: true, running: null, current: b })).toBeNull();
  expect(runningParts({ managed: true, current: b })).toBeNull();
  expect(releasePanel({ managed: true, running: a, current: b, ahead: 0, busy: null, history: [] })!.lines.slice(0, 2).map((l) => l.text)).toEqual(["core（デーモン）: aaaaaaa", "再起動なしで入った版: bbbbbbb（デーモンは起動した版のまま）"]);
  // sb-rescue busy (another promotion, or between a switch and its restart): both lines stay, without the "no restart" note
  expect(releasePanel({ managed: true, running: a, current: b, ahead: 0, busy: "promote", history: [] })!.lines.slice(0, 2).map((l) => l.text)).toEqual(["core（デーモン）: aaaaaaa", "入っている版: bbbbbbb"]);
  expect(releasePanel({ managed: true, running: a, current: a, ahead: 0, busy: null, history: [] })!.lines[0]!.text).toBe("動いている版: aaaaaaa");
  expect(describeRelease({ ...entry, action: "promote-web", ok: true, reason: "checked" })).toEqual({ text: "再起動なしで昇格: bbbbbbb — checked", ok: true });
});

describe("drainBanner", () => {
  test("one short line per state with the tag and when new turns start; the Tasks, the minutes and the way to act go in the detail; none: no band", async () => {
    const { drainBanner } = await import("./release.ts");
    const since = Date.UTC(2030, 0, 1);
    const d = { tag: "v1.2.0", since, limitMs: 60 * 60_000, tasks: 2, queued: 1 };
    const waiting = drainBanner(d, since + 10 * 60_000 + 1);
    expect(waiting).toEqual({
      line: "v1.2.0 の昇格待ち。新しいターンは昇格後に始まります",
      detail: "動いている・待っている Task 2 件が終わると入ります。新しい Task も昇格の後に始まります（止めておくのはあと 50 分まで）",
    });
    // past the limit before the daemon lifted it: never a negative time
    expect(drainBanner(d, since + 61 * 60_000)?.detail).toContain("（止めておくのはあと 0 分まで）");
    const asked = drainBanner({ tag: "v1.2.0", since, asked: since + 5, queued: 0 }, since + 10);
    expect(asked).toEqual({
      line: "v1.2.0 の昇格中。新しいターンは再起動後に始まります",
      detail: "v1.2.0 の昇格を頼みました。再起動まで新しいターンと Task は待ち、再起動の後に始まります",
    });
    // the hold ended at its limit: the band never says a Task is or will be cut
    const expired = drainBanner({ expired: { tag: "v1.2.0", at: since + 60 * 60_000, since, tasks: 1 } }, since + 75 * 60_000);
    expect(expired).toEqual({
      line: "v1.2.0 の昇格待ち。新しいターンはもう止めていません",
      detail: "75 分待っています（Task 1 件）。Task は切らず、全部止まったときに入ります。待たずに入れるなら「設定」→「動いている版」",
    });
    // the line fits one row at 390px (about 26 full-width letters at 13px; a half-width one counts half): no counts, no minutes
    const width = (s: string) => [...s].reduce((w, c) => w + (c.codePointAt(0)! > 0xff ? 1 : 0.5), 0);
    for (const b of [waiting, asked, expired]) {
      expect(b!.line).not.toMatch(/件|分/);
      expect(width(b!.line)).toBeLessThanOrEqual(26);
    }
    expect(drainBanner(null, since)).toBeNull();
    expect(drainBanner(undefined, since)).toBeNull();
  });
});
