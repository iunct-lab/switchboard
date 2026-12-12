import { afterEach, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Workspace } from "@switchboard/protocol";
import { NEW_REPO_REMOTE_DEFAULT, NewRepoFields, OwnCopyFields, WorkspaceCard, addedBacklog } from "./components/WorkspaceCard.tsx";
import { api } from "./api/index.ts";
import { type WorkspaceClone } from "./api/workspaces.ts";

const ws = { id: "w1", name: "app", path: "/srv/app", kind: "repo" } as Workspace;
const html = (clones: WorkspaceClone[]) =>
  renderToStaticMarkup(createElement(WorkspaceCard, { workspaces: [ws], clones, onAddWorkspaceFromGithub: async () => undefined, onAddWorkspace: async () => undefined, onTaskStarted: () => undefined, onError: () => undefined }));

test("WorkspaceCard: the host-path method is first and the default one, GitHub から is last", () => {
  const h = html([]);
  expect(h.indexOf("ホストにあるディレクトリを追加</button>")).toBeLessThan(h.indexOf("新しく作る"));
  expect(h.indexOf("新しく作る")).toBeLessThan(h.indexOf("GitHub から"));
  expect(h).toContain('placeholder="/absolute/path/to/repo"');
  expect(h).not.toContain("owner/name か https://github.com/owner/name");
  expect(h).toContain("/srv/app");
});

test("WorkspaceCard: the Switchboard backlog box is on by default, under the host-path method", () => {
  const h = html([]);
  expect(h).toMatch(/<input type="checkbox" checked=""\/> バックログを Switchboard に置く（GitHub と連携しない）/);
  expect(h).toContain("既定でオン。外すと、要望・PBI・Task を GitHub の Issue と Project に同期します");
});

test("addedBacklog: the box on keeps the backlog in Switchboard, off puts it on GitHub", () => {
  expect(addedBacklog(true)).toBe("switchboard");
  expect(addedBacklog(false)).toBe("github");
});

test("WorkspaceCard: a clone going on and a failed one show their rows", () => {
  const h = html([
    { repo: "acme/app", path: "/srv/app2", state: "cloning" },
    { repo: "acme/gone", path: "/srv/gone", state: "failed", error: "fatal: repository not found" },
  ]);
  expect(h).toContain("acme/app を /srv/app2 に clone しています");
  expect(h).toContain("acme/gone を追加できませんでした: fatal: repository not found");
  expect(html([])).not.toContain("clone しています");
});

test("WorkspaceCard: the mark to create your own private repository belongs to the GitHub から method, so the default view does not show it", () => {
  expect(html([])).not.toContain("自分の GitHub に非公開のリポジトリを作る");
});

test("NewRepoFields: the first choice is this machine only, GitHub is the second and says it needs a login", () => {
  const h = renderToStaticMarkup(createElement(NewRepoFields, { name: "", purpose: "", remote: NEW_REPO_REMOTE_DEFAULT, onName: () => undefined, onPurpose: () => undefined, onRemote: () => undefined }));
  expect(NEW_REPO_REMOTE_DEFAULT).toBe("none");
  expect(h).toMatch(/checked=""[^>]*\/> このマシンだけ（GitHub を使わない）/);
  expect(h).not.toMatch(/checked=""[^>]*\/> GitHub に非公開のリポジトリを作る/);
  expect(h.indexOf("このマシンだけ")).toBeLessThan(h.indexOf("GitHub に非公開のリポジトリを作る"));
  expect(h).toContain("GitHub のログインが要ります");
  const github = renderToStaticMarkup(createElement(NewRepoFields, { name: "", purpose: "", remote: "github", onName: () => undefined, onPurpose: () => undefined, onRemote: () => undefined }));
  expect(github).toMatch(/checked=""[^>]*\/> GitHub に非公開のリポジトリを作る/);
});

const fields = (ownCopy: boolean, owner: string, repo: string) =>
  renderToStaticMarkup(createElement(OwnCopyFields, { ownCopy, owner, repo, onOwnCopy: () => undefined, onOwner: () => undefined }));

test("OwnCopyFields: the destination field is only there while the mark is on, after the mark", () => {
  const off = fields(false, "", "someone/widget");
  expect(off).toContain("自分の GitHub に非公開のリポジトリを作る");
  expect(off).not.toContain("作り先");
  expect(off).not.toContain("→");
  const on = fields(true, "", "someone/widget");
  expect(on).toContain('aria-label="作り先"');
  expect(on.indexOf('aria-label="作り先"')).toBeGreaterThan(on.indexOf("自分の GitHub に非公開のリポジトリを作る"));
});

test("OwnCopyFields: shows <owner>/<name> from the repo input, my account when the owner is empty", () => {
  expect(fields(true, "my-org", "https://github.com/someone/widget.git")).toContain("→ my-org/widget");
  expect(fields(true, "", "someone/widget/")).toContain("→ 自分のアカウント/widget");
  expect(fields(true, " my-org ", "someone/widget")).toContain("→ my-org/widget");
  expect(fields(true, "my-org", "")).toContain("→ my-org/&lt;名前&gt;");
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

test("api.newRepo sends the chosen remote", async () => {
  const bodies: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 202, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  await api.newRepo("widget", "a tool", "none");
  await api.newRepo("widget", "a tool", "github");
  expect(bodies).toEqual([
    { name: "widget", purpose: "a tool", remote: "none" },
    { name: "widget", purpose: "a tool", remote: "github" },
  ]);
});

test("api.addWorkspaceFromGithub sends ownCopy when asked, false otherwise", async () => {
  const bodies: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 202, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  await api.addWorkspaceFromGithub("someone/widget", "github", true);
  await api.addWorkspaceFromGithub("me/app", "switchboard");
  expect(bodies).toEqual([{ repo: "someone/widget", backlog: "github", ownCopy: true }, { repo: "me/app", backlog: "switchboard", ownCopy: false }]);
});

test("api.addWorkspaceFromGithub sends ownCopyOwner only with the mark and a non-empty owner", async () => {
  const bodies: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response("{}", { status: 202, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  await api.addWorkspaceFromGithub("someone/widget", "github", true, " my-org ");
  await api.addWorkspaceFromGithub("someone/widget", "github", true, "  ");
  await api.addWorkspaceFromGithub("someone/widget", "github", false, "my-org");
  expect(bodies).toEqual([
    { repo: "someone/widget", backlog: "github", ownCopy: true, ownCopyOwner: "my-org" },
    { repo: "someone/widget", backlog: "github", ownCopy: true },
    { repo: "someone/widget", backlog: "github", ownCopy: false },
  ]);
});
