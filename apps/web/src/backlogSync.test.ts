// test-reads: apps/web/src/scheduleActions.ts apps/web/src/scheduleResult.ts apps/web/src/scheduleEdit.ts apps/web/src/i18n.ts apps/web/src/i18n/backlog.ts
import { describe, expect, test } from "bun:test";
import type { BacklogIssueDetail, BacklogSyncInfo } from "@switchboard/protocol";
import { backlogHeading, createWord, decisionQuestion, draftQuestion, syncSummary, draftKey, heldIssueText, issueHref, savedWords, editOf, formAfterRead, formOf, githubSyncText, heldEditName, issueArtifactsShown, labelList, loadDraft, loadNewIssueDraft, newIssueDraftKey, PROJECT_SETUP_DOC, type FormBase, rebaseForm, syncLine, valueText, workspaceErrorGuide } from "./backlogSync.ts";

const fmt = (ms: number) => `t${ms}`;
const info = (over: Partial<BacklogSyncInfo>): BacklogSyncInfo => ({ state: "synced", reason: null, lastSuccessfulSync: 1000, retryAt: null, pendingCount: 0, conflicts: [], guarantee: "A", ...over });
const PROJECT_FIELDS: FormBase["projectFields"] = [
  { name: "Status", dataType: "SINGLE_SELECT", options: ["Backlog", "Ready", "Done"] },
  { name: "Story Points", dataType: "NUMBER", options: [] },
  { name: "Priority", dataType: "SINGLE_SELECT", options: ["P0", "P1", "P2"] },
];
const detail = (over: Partial<BacklogIssueDetail["issue"]> = {}, fields: BacklogIssueDetail["fields"] = { Status: "Ready", "Story Points": 3, Priority: null }): FormBase => ({
  issue: { number: 7, title: "題", url: "u", state: "OPEN", stateReason: null, body: "本文", labels: ["type:pbi", "P1"], milestone: null, parent: null, subIssues: [], createdAt: "", updatedAt: "", ...over },
  fields,
  projectFields: PROJECT_FIELDS,
});

describe("syncLine", () => {
  test("every state is worded with its last successful time", () => {
    expect(syncLine(info({}), fmt)).toEqual({ state: "synced", label: "同期済み", parts: ["最終成功: t1000"] });
    expect(syncLine(info({ state: "pending", pendingCount: 2, retryAt: 5000 }), fmt)).toMatchObject({ label: "送信待ち", parts: ["最終成功: t1000", "未送信 2 件", "t5000 まで待機"] });
    expect(syncLine(info({ state: "conflict", pendingCount: 1, conflicts: [{ field: "body", base: "", local: "", remote: "", remoteRead: true, revision: "r" }] }), fmt).parts).toContain("競合 1 件");
  });
  test("an error says why; never read says so", () => {
    const l = syncLine(info({ state: "error", reason: "import", lastSuccessfulSync: null }), fmt);
    expect(l.label).toBe("同期失敗");
    expect(l.parts[0]).toBe("最終成功: なし（未取得）");
    expect(l.parts.join()).toContain("照合に失敗");
    expect(syncLine(info({ state: "pending", reason: "unknown" }), fmt).parts.join()).toContain("送り直す前に探します");
  });
});

describe("editOf", () => {
  test("an untouched form is no edit", () => {
    expect(editOf(detail(), formOf(detail()))).toEqual({ edit: null, error: null });
  });
  test("only what changed is sent: text, label diff, state, milestone, parent, Project fields keep their type", () => {
    const d = detail();
    const f = { ...formOf(d), title: "新しい題", labels: "type:pbi, P2", state: "CLOSED" as const, milestone: "Phase 3", parent: "12", fields: { ...formOf(d).fields, "Story Points": "5", Priority: "P1", Status: "" } };
    expect(editOf(d, f).edit).toEqual({
      title: "新しい題",
      labels: { add: ["P2"], remove: ["P1"] },
      state: "CLOSED",
      milestone: "Phase 3",
      parent: 12,
      fields: { "Story Points": 5, Priority: "P1", Status: null },
    });
  });
  test("a parent that is not a number is refused before anything is sent; an emptied milestone / parent is null", () => {
    expect(editOf(detail(), { ...formOf(detail()), parent: "abc" })).toEqual({ edit: null, error: "親 Issue は番号で入力してください" });
    const d = detail({ milestone: "Phase 1", parent: 3 });
    expect(editOf(d, { ...formOf(d), milestone: "", parent: "" }).edit).toEqual({ milestone: null, parent: null });
  });
  test("project fields: laid out by the definition, empty ones too; what it lacks (Title) is not there", () => {
    const d = detail({}, { Title: "題", Status: "Ready" });
    expect(formOf(d).fields).toEqual({ Status: "Ready", "Story Points": "", Priority: "" });
    expect(editOf(d, { ...formOf(d), title: "新しい題" }).edit).toEqual({ title: "新しい題" });
    // not in a Project: the same fields, all empty
    expect(formOf(detail({}, null)).fields).toEqual({ Status: "", "Story Points": "", Priority: "" });
  });
  test("project fields: a NUMBER that is not whole digits is an error and sends nothing; digits are a number", () => {
    const d = detail({}, { Status: "Ready" });
    for (const bad of ["abc", "1.5", "-1", "3 pts"])
      expect(editOf(d, { ...formOf(d), fields: { ...formOf(d).fields, "Story Points": bad } })).toEqual({ edit: null, error: "「Story Points」は数値（整数）で入力してください" });
    expect(editOf(d, { ...formOf(d), fields: { ...formOf(d).fields, "Story Points": " 5 " } }).edit).toEqual({ fields: { "Story Points": 5 } });
    const had = detail({}, { "Story Points": 3 });
    expect(editOf(had, { ...formOf(had), fields: { ...formOf(had).fields, "Story Points": "" } }).edit).toEqual({ fields: { "Story Points": null } });
  });
  test("project fields: a single select sends the chosen option as text, and none as null", () => {
    const d = detail({}, null);
    expect(editOf(d, { ...formOf(d), fields: { ...formOf(d).fields, Priority: "P1" } }).edit).toEqual({ fields: { Priority: "P1" } });
    const had = detail({}, { Priority: "P0" });
    expect(editOf(had, { ...formOf(had), fields: { ...formOf(had).fields, Priority: "" } }).edit).toEqual({ fields: { Priority: null } });
  });
});

describe("drafts and values", () => {
  test("a draft comes back as saved with the read it was typed over, and a broken one is ignored", () => {
    const d = detail();
    const kept = { form: formOf(d), base: d };
    const store = { getItem: (k: string) => (k === draftKey("ws", 7) ? JSON.stringify(kept) : k === "bad" ? "{" : k === "formOnly" ? JSON.stringify(formOf(d)) : null) };
    expect(loadDraft(store, draftKey("ws", 7))).toEqual(kept);
    expect(loadDraft(store, "bad")).toBeNull();
    expect(loadDraft(store, "formOnly")).toBeNull();
    expect(loadDraft(store, "none")).toBeNull();
  });
  test("a draft kept before the form came from the Project's definitions keeps its edits", () => {
    const d = detail({}, { Priority: "P1", Title: "t" });
    const old = { form: { ...formOf(d), fields: { Priority: "P0" } }, base: { issue: d.issue, fields: d.fields } };
    const saved = loadDraft({ getItem: () => JSON.stringify(old) }, "k");
    expect(saved?.form.fields).toEqual({ Priority: "P0" });
    expect(formAfterRead(null, saved, d).form.fields).toEqual({ ...formOf(d).fields, Priority: "P0" });
  });
  test("a new Issue's draft keeps the kind chosen; one without a kind is a request", () => {
    const store = { getItem: (k: string) => ({ pbi: JSON.stringify({ title: "t", body: "b", kind: "type:pbi" }), old: JSON.stringify({ title: "t", body: "b" }), bad: "{" })[k] ?? null };
    expect(loadNewIssueDraft(store, "pbi")).toEqual({ title: "t", body: "b", kind: "type:pbi" });
    expect(loadNewIssueDraft(store, "old")).toEqual({ title: "t", body: "b", kind: "type:request" });
    expect(loadNewIssueDraft(store, "bad")).toBeNull();
  });
  test("the new-Issue draft is read from the key an earlier release wrote it to, so a draft kept there shows in 自分で書いて保存", () => {
    expect(newIssueDraftKey("ws_1")).toBe("switchboard.backlog.text.new:ws_1");
    const store = { getItem: (k: string) => (k === "switchboard.backlog.text.new:ws_1" ? JSON.stringify({ title: "下書きの題", body: "下書きの本文", kind: "type:pbi" }) : null) };
    expect(loadNewIssueDraft(store, newIssueDraftKey("ws_1"))).toEqual({ title: "下書きの題", body: "下書きの本文", kind: "type:pbi" });
    expect(loadNewIssueDraft(store, newIssueDraftKey("ws_2"))).toBeNull();
  });
  test("labels are split, trimmed and deduplicated; values are shown as text, an unread one says so", () => {
    expect(labelList(" a, b ,a,, c")).toEqual(["a", "b", "c"]);
    expect(valueText("x")).toBe("x");
    expect(valueText(null)).toBe("（なし）");
    expect(valueText(3)).toBe("3");
    expect(valueText("x", false)).toBe("（読めていません）");
  });
});

describe("rebaseForm", () => {
  test("a field the person changed stays; the rest follows the new read, so a chosen remote value is not sent back", () => {
    const before = detail({ body: "A" });
    const after = detail({ body: "B" });
    const typed = { ...formOf(before), title: "新しい題" };
    const next = rebaseForm(before, typed, after);
    expect(next.title).toBe("新しい題");
    expect(next.body).toBe("B");
    // saving it now sends the title only
    expect(editOf(after, next).edit).toEqual({ title: "新しい題" });
  });
  test("Project fields rebase one by one", () => {
    const before = detail({}, { Status: "Ready", Priority: "P1" });
    const after = detail({}, { Status: "Done", Priority: "P1" });
    const typed = { ...formOf(before), fields: { Status: "Ready", Priority: "P0" } };
    expect(rebaseForm(before, typed, after).fields).toEqual({ Status: "Done", "Story Points": "", Priority: "P0" });
  });
});

describe("formAfterRead", () => {
  test("a conflict resolved to GitHub's value does not come back from the kept draft on a reopen or a reload", () => {
    const a = detail({ body: "A" });
    // the person edits the title over body A: the draft is kept with its base
    const typed = { ...formOf(a), title: "新しい題" };
    const kept = { form: typed, base: a };
    // GitHub's body B is chosen; the read after it rebases the form on screen and the kept draft alike
    const b = detail({ body: "B" });
    const r = formAfterRead({ form: typed, base: a }, kept, b);
    expect(r.form).toMatchObject({ title: "新しい題", body: "B" });
    expect(r.keep).toEqual({ form: r.form, base: b });
    // reopened (no form on screen): the kept draft, rebased on the read now, sends the title only
    const reopened = formAfterRead(null, r.keep, b);
    expect(editOf(b, reopened.form).edit).toEqual({ title: "新しい題" });
    // a draft kept before the choice (an old base) is rebased too: body A does not go back out
    expect(editOf(b, formAfterRead(null, kept, b).form).edit).toEqual({ title: "新しい題" });
  });
  test("no draft: the Issue as read, nothing to keep", () => {
    expect(formAfterRead(null, null, detail())).toEqual({ form: formOf(detail()), keep: null });
  });
});

test("a creation says what became of it", () => {
  expect(createWord("pending")).toBe("作成は送信待ち");
  expect(createWord("error")).toContain("作成できていません");
});

test("heldEditName: a create, a comment and a field edit each name themselves (a comment is not 新規作成)", () => {
  const held = (kind: "create" | "set" | "comment", field: string | null) => ({ operation: "o", kind, field, status: "unknown" as const, reason: null, updatedAt: 0, conflict: null });
  expect(heldEditName(held("create", null))).toBe("新規作成");
  expect(heldEditName(held("comment", null))).toBe("コメント");
  expect(heldEditName(held("set", "title"))).toBe("title");
});

test("heldIssueText: number, title, the counts that are not zero, Closed", () => {
  const held = (over: Partial<Parameters<typeof heldIssueText>[0]>) => ({ number: 354, title: "題", url: "u", closed: false, state: "pending" as const, pendingCount: 0, conflictCount: 0, ...over });
  // a conflict is one of the operations not sent: 未送信 counts the others
  expect(heldIssueText(held({ state: "conflict", pendingCount: 1, conflictCount: 1, closed: true }))).toBe("#354 題（競合 1 件 · Closed）");
  expect(heldIssueText(held({ state: "conflict", pendingCount: 3, conflictCount: 1 }))).toBe("#354 題（競合 1 件 · 未送信 2 件）");
  expect(heldIssueText(held({ pendingCount: 2 }))).toBe("#354 題（未送信 2 件）");
  expect(heldIssueText(held({ state: "error", pendingCount: 1, closed: true }))).toBe("#354 題（同期失敗 · 未送信 1 件 · Closed）");
});

describe("workspaceErrorGuide", () => {
  const err = (kind: "gh-login" | "project-var" | "other") => ({ workspaceId: "w", workspaceName: "app", message: "gh variable get: variable SWITCHBOARD_PROJECT_URL was not found", kind });
  test("gh-login: the login button on the screen, then 再読込; no step sends the owner to a terminal", () => {
    const g = workspaceErrorGuide(err("gh-login"), undefined);
    expect(g.lead).toBe("app を読むには gh のログインが要ります");
    expect(g.steps.map((s) => s.text)).toEqual(["「GitHub にログイン」を押し、開いたページでコードを入れて承認する", "終わったら「再読込」を押す"]);
    expect(g.steps.map((s) => !!s.githubLogin)).toEqual([true, false]);
    expect(g.steps.some((s) => /ターミナル|terminal/i.test(s.text))).toBe(false);
  });
  test("project-var: the two ways, the variable's name, and the setup document", () => {
    const g = workspaceErrorGuide(err("project-var"), undefined);
    expect(g.lead).toContain("リポジトリ変数 SWITCHBOARD_PROJECT_URL にありません");
    expect(g.steps).toHaveLength(2);
    expect(g.steps[0]).toMatchObject({ text: expect.stringMatching(/^Project を用意する/), link: PROJECT_SETUP_DOC });
    expect(g.steps[1]!.text).toStartWith("GitHub と連携しないで使う: 設定の「Workspace」で「ホストにあるディレクトリを追加」");
    expect(g.steps[1]!.link).toBeUndefined();
    expect(workspaceErrorGuide(err("project-var"), "CAPSULE_PROJECT_URL").lead).toContain("リポジトリ変数 CAPSULE_PROJECT_URL にありません");
    // no Issue number of this repository on the screen (the public copy cannot follow it)
    expect(JSON.stringify(g)).not.toMatch(/#\d/);
  });
  test("other: the reason as it is, no steps", () => {
    expect(workspaceErrorGuide(err("other"), undefined)).toEqual({ lead: "app を読めませんでした: gh variable get: variable SWITCHBOARD_PROJECT_URL was not found", steps: [] });
  });
});

test("issueHref is null for an Issue kept in Switchboard", () => {
  expect(issueHref("")).toBeNull();
  expect(issueHref("https://github.com/acme/app/issues/1")).toBe("https://github.com/acme/app/issues/1");
});

test("savedWords names GitHub only for a workspace that sends to it", () => {
  expect(Object.values(savedWords(true)).filter((w) => w.includes("GitHub"))).toEqual([]);
  expect(Object.values(savedWords(false)).every((w) => w.includes("GitHub"))).toBe(true);
});

describe("backlogHeading", () => {
  test("names GitHub only for GitHub workspaces", () => {
    expect(backlogHeading(1000, null, ["github", "switchboard"], fmt)).toBe("t1000 に読み込み（GitHub の workspace は GitHub から取得）");
  });
  test("GitHub in view (or not known yet): the import's time", () => {
    expect(backlogHeading(1000, null, ["github"], fmt)).toBe("t1000 に GitHub から取得");
    expect(backlogHeading(1000, "refresh", null, fmt)).toBe("t1000 に GitHub から取得 · GitHub から取り込み中…");
  });
  test("only workspaces kept here: not \"from GitHub\"", () => {
    expect(backlogHeading(1000, null, ["switchboard"], fmt)).toBe("Switchboard に保存");
    expect(backlogHeading(1000, "refresh", ["switchboard"], fmt)).toBe("Switchboard に保存 · 読み込み中…");
  });
  test("opened says the saved copy; a reload with a GitHub workspace says importing; one kept here only says loading", () => {
    expect(backlogHeading(1000, "open", ["github"], fmt)).toBe("t1000 に GitHub から取得 · 保存済みを読み込み中…");
    expect(backlogHeading(1000, "open", ["switchboard"], fmt)).toBe("Switchboard に保存 · 保存済みを読み込み中…");
    expect(backlogHeading(1000, "refresh", ["github", "switchboard"], fmt)).toBe("t1000 に読み込み（GitHub の workspace は GitHub から取得） · GitHub から取り込み中…");
    expect(backlogHeading(1000, "refresh", ["switchboard"], fmt)).toBe("Switchboard に保存 · 読み込み中…");
  });
  test("nothing read yet", () => {
    expect(backlogHeading(null, "open", ["github"], fmt)).toBe("読み込み中…");
    expect(backlogHeading(null, null, ["switchboard"], fmt)).toBe("");
  });
});

test("githubSyncText says off, moving and on", () => {
  const row = (over: object) => ({ backlog: "github" as const, enabling: null, sync: info({}), ...over });
  expect(githubSyncText(row({ backlog: "switchboard" }), fmt)).toEqual({ state: "synced", label: "GitHub 同期: 無効", parts: [] });
  expect(githubSyncText(row({ backlog: "switchboard", sync: info({ state: "pending", pendingCount: 2 }) }), fmt).parts).toEqual(["未送信 2 件（有効にすると送ります）"]);
  expect(githubSyncText(row({ enabling: { total: 3, done: 1 } }), fmt)).toEqual({ state: "pending", label: "GitHub に移しています", parts: ["1 / 3"] });
  expect(githubSyncText(row({ enabling: { total: 3, done: 3 }, sync: info({ state: "conflict", pendingCount: 1, conflicts: [{ operation: "o", field: "body", reason: null }] as never }) }), fmt)).toEqual({ state: "conflict", label: "GitHub に移しています", parts: ["3 / 3", "競合 1 件"] });
  expect(githubSyncText(row({ enabling: { total: 3, done: 2 }, sync: info({ state: "error", reason: "failed" }) }), fmt).parts).toEqual(["2 / 3", "GitHub が編集を受け付けませんでした"]);
  expect(githubSyncText(row({ sync: info({ state: "conflict", pendingCount: 1, conflicts: [{ operation: "o", field: "title", reason: null }] as never }) }), fmt)).toEqual({ state: "conflict", label: "競合", parts: ["最終成功: t1000", "未送信 1 件", "競合 1 件"] });
});

test("issueArtifactsShown hides the box where the sync has no record of GitHub yet", () => {
  const row = (over: object) => ({ backlog: "github" as const, enabling: null, repository: "o/r", ...over });
  expect(issueArtifactsShown(row({}), false)).toBe(true);
  expect(issueArtifactsShown(row({ repository: null }), false)).toBe(false);
  expect(issueArtifactsShown(row({ repository: null }), true)).toBe(true); // already on: kept to turn it off
  expect(issueArtifactsShown(row({ backlog: "switchboard" }), false)).toBe(false);
  expect(issueArtifactsShown(row({ enabling: { total: 1, done: 0 } }), false)).toBe(false);
});

describe("in English", () => {
  // the language is read once when i18n.ts loads: a fresh process with the browser's choice set to en
  test("the sync line, a held Issue, the heading, a schedule's kind, its scan result and a budget typo read in English", () => {
    const at = (f: string) => JSON.stringify(new URL(f, import.meta.url).pathname);
    const code = `globalThis.localStorage = { getItem: (k) => (k === "switchboard.lang" ? "en" : null) };
const { syncLine, heldIssueText, backlogHeading, createWord } = await import(${at("./backlogSync.ts")});
const { scheduleActionLabel } = await import(${at("./scheduleActions.ts")});
const { scheduleResultLine } = await import(${at("./scheduleResult.ts")});
const { scheduleEditPatch } = await import(${at("./scheduleEdit.ts")});
const fmt = (ms) => "t" + ms;
const l = syncLine({ state: "pending", reason: "unfetched", lastSuccessfulSync: null, retryAt: 5000, pendingCount: 2, conflicts: [], guarantee: "A" }, fmt);
const s = { id: "s", title: "x", cron: "0 3 * * *", workspaceId: "w", runner: "claude", model: "", effort: "", prompt: "p", action: "prompt", budgetUsd: null };
console.log(JSON.stringify([
  [l.label, ...l.parts],
  heldIssueText({ number: 354, title: "T", url: "u", closed: true, state: "conflict", pendingCount: 3, conflictCount: 1 }),
  backlogHeading(1000, "refresh", ["github"], fmt),
  createWord("pending"),
  scheduleActionLabel("backlog-next"),
  scheduleResultLine({ action: "secret-scan", lastResult: { at: 0, repos: 4, hits: 2, failed: 3, lines: [] } }).replace(/\\d+\\/\\d+ \\d+:\\d+/, "D"),
  scheduleEditPatch(s, { title: "x", cron: "0 3 * * *", workspaceId: "w", runner: "claude", model: "", effort: "", budget: "abc", prompt: "p" }).error,
]));`;
    const r = Bun.spawnSync([process.execPath, "-e", code]);
    expect(r.stderr.toString()).toBe("");
    expect(JSON.parse(r.stdout.toString())).toEqual([
      ["Waiting to send", "Last success: none (not read)", "Not sent: 2", "Not read yet", "Waiting until t5000"],
      "#354 T (Conflicts: 1 · Not sent: 2 · Closed)",
      "Fetched from GitHub at t1000 · Importing from GitHub…",
      "Creation waiting to send",
      "Advance the backlog",
      "Last scan D: repositories 4 / hits 2 / could not scan 3",
      'Enter the budget as a number greater than 0: "abc"',
    ]);
  });
});

describe("syncSummary / decisionQuestion (Backlog on a phone)", () => {
  const s = (workspaceId: string, state: "synced" | "pending" | "conflict" | "error") => ({ workspaceId, sync: { state } }) as Parameters<typeof syncSummary>[0][number];
  test("syncSummary: how many workspaces (one with a sync line and an error counted once), how many not synced or unreadable", () => {
    expect(syncSummary([s("a", "synced"), s("b", "synced")], [])).toEqual({ text: "同期: 2 workspace", bad: false });
    expect(syncSummary([s("a", "synced"), s("b", "error"), s("c", "pending")], [{ workspaceId: "b" }, { workspaceId: "d" }])).toEqual({ text: "同期: 4 workspace · 同期していない 2 · 読めない 2", bad: true });
  });
  test("decisionQuestion: the 問い line without its marks, else the first line under the heading", () => {
    expect(decisionQuestion("## 判断待ち\n**問い**: この要望を統合して閉じるか\n**選択肢**:\n- A")).toBe("この要望を統合して閉じるか");
    expect(decisionQuestion("## 判断待ち\n\nどちらで作るか **太字** で\n- A")).toBe("どちらで作るか 太字 で");
    expect(decisionQuestion("")).toBe("");
  });
});

describe("draft question", () => {
  const A = { issue: 306, at: "2026-09-22T01:00:00.000Z" };
  const B = { issue: 306, at: "2026-09-22T02:00:00.000Z" };
  test("the first word starts a draft for the question shown then", () => {
    expect(draftQuestion({ text: "", asked: null }, "A", A)).toEqual(A);
  });
  test("the question changes while words stay: the draft keeps the one it was started for", () => {
    expect(draftQuestion({ text: "A", asked: A }, "A で", B)).toEqual(A);
  });
  test("an emptied box follows the question now", () => {
    expect(draftQuestion({ text: "A で", asked: A }, "", B)).toEqual(B);
  });
  test("a draft started after the box was emptied is for the question shown when its first word is typed", () => {
    // typed under A, erased under A, the card now shows B, and the first word of a new draft is typed
    let asked = draftQuestion({ text: "", asked: null }, "x", A);
    asked = draftQuestion({ text: "x", asked }, "", A);
    asked = draftQuestion({ text: "", asked }, "y", B);
    expect(asked).toEqual(B);
  });
  test("a draft started with no question shown takes the one that arrives at its next word", () => {
    expect(draftQuestion({ text: "A", asked: null }, "A で", B)).toEqual(B);
  });
  test("no question gives none", () => {
    expect(draftQuestion({ text: "", asked: null }, "", null)).toBeNull();
    expect(draftQuestion({ text: "", asked: null }, "A で", null)).toBeNull();
  });
});
