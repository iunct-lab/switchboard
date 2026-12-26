import { expect, test } from "bun:test";
import { appRequestDraft, appRequestOf, artifactsLabel, copyKind, frameUnavailable, isMarkdown, pickArtifact, viewOf, downloadOf, folderPath, isMarkdownPath, openFileName, openFileOfState } from "./artifacts.ts";

const f = (mime: string, kind: "file" | "dir" | "url" = "file") => viewOf({ kind, mime });

test("viewOf: pages in a frame, images as images, text-like as text, the rest and URLs handed to the browser", () => {
  expect([f("text/html"), f("application/xhtml+xml"), f("image/svg+xml")]).toEqual(["frame", "frame", "frame"]);
  expect([f("image/png"), f("image/jpeg"), f("image/webp")]).toEqual(["image", "image", "image"]);
  expect([f("text/plain"), f("text/markdown"), f("application/json"), f("application/yaml"), f("text/css")]).toEqual(["text", "text", "text", "text", "text"]);
  expect([f("application/pdf"), f("application/octet-stream"), f("video/mp4")]).toEqual(["external", "external", "external"]);
  expect(f("text/uri-list", "url")).toBe("external");
  expect(f("text/html", "url")).toBe("external");
});

test("artifactsLabel shows the count only when there is one", () => {
  expect(artifactsLabel(0)).toBe("成果物");
  expect(artifactsLabel(2)).toBe("成果物（2）");
});

test("pickArtifact: the requested one when present, else the current one, else the first; gone says a request missed", () => {
  const list = [{ id: "a" }, { id: "b" }];
  expect(pickArtifact(list, "b", "a")).toEqual({ id: "b", gone: false });
  expect(pickArtifact(list, "zz", "b")).toEqual({ id: "b", gone: true });
  expect(pickArtifact(list, "zz", "gone-too")).toEqual({ id: "a", gone: true });
  expect(pickArtifact(list, undefined, "b")).toEqual({ id: "b", gone: false });
  expect(pickArtifact(list, undefined, null)).toEqual({ id: "a", gone: false });
  expect(pickArtifact([], "zz", null)).toEqual({ id: null, gone: true });
  expect(pickArtifact([], undefined, "a")).toEqual({ id: null, gone: false });
});

test("a folder with no page to open is listed in the frame, with nothing to copy and not read as Markdown", () => {
  const dir = { kind: "dir" as const, mime: "inode/directory" };
  expect(viewOf(dir)).toBe("frame");
  expect(copyKind(dir)).toBeNull();
  expect(isMarkdown(dir)).toBe(false);
});

test("isMarkdown: only markdown files", () => {
  expect(isMarkdown({ kind: "file", mime: "text/markdown" })).toBe(true);
  expect(isMarkdown({ kind: "dir", mime: "text/markdown" })).toBe(true);
  expect(isMarkdown({ kind: "file", mime: "text/plain" })).toBe(false);
  expect(isMarkdown({ kind: "file", mime: "text/html" })).toBe(false);
  expect(isMarkdown({ kind: "url", mime: "text/markdown" })).toBe(false);
});

test("appRequestOf: 要望にする once the page used the bridge (earlier days or now); the link once a request Task was started", () => {
  expect(appRequestOf({ appDays: 0, appRequestTaskId: null }, false)).toEqual({ offer: false, taskId: null });
  expect(appRequestOf({ appDays: 0, appRequestTaskId: null }, true)).toEqual({ offer: true, taskId: null });
  expect(appRequestOf({ appDays: 2, appRequestTaskId: null }, false)).toEqual({ offer: true, taskId: null });
  expect(appRequestOf({ appDays: 3, appRequestTaskId: "task_r" }, false)).toEqual({ offer: true, taskId: "task_r" });
  expect(appRequestDraft("ボード")).toBe("使い捨てアプリ「ボード」を一般機能にしたい。");
});

test("copyKind: content for text and pages, url for links, none for images, folders and downloads", () => {
  const c = (mime: string, kind: "file" | "dir" | "url" = "file") => copyKind({ kind, mime });
  expect([c("text/plain"), c("text/markdown"), c("application/json"), c("text/html"), c("image/svg+xml")]).toEqual(["content", "content", "content", "content", "content"]);
  expect([c("text/uri-list", "url"), c("text/html", "url")]).toEqual(["url", "url"]);
  expect([c("image/png"), c("application/pdf"), c("application/octet-stream")]).toEqual([null, null, null]);
  expect([c("text/html", "dir"), c("text/plain", "dir")]).toEqual([null, null]);
});

test("frameUnavailable: an error reading the page keeps the frame from showing the server's error body", () => {
  expect(frameUnavailable(null)).toBe(false);
  expect(frameUnavailable(200)).toBe(false);
  expect(frameUnavailable(404)).toBe(true);
  expect(frameUnavailable(403)).toBe(true);
});

test("downloadOf: a file the screen opens as itself, a folder as a zip, nothing for links or what is handed to the browser", () => {
  const d = (mime: string, kind: "file" | "dir" | "url" = "file") => downloadOf({ kind, mime });
  expect([d("text/html"), d("image/svg+xml"), d("image/png"), d("text/plain"), d("text/markdown"), d("application/json")]).toEqual(["file", "file", "file", "file", "file", "file"]);
  expect([d("text/html", "dir"), d("application/octet-stream", "dir")]).toEqual(["zip", "zip"]);
  expect([d("application/pdf"), d("application/octet-stream")]).toEqual([null, null]);
  expect([d("text/html", "url"), d("text/plain", "url")]).toEqual([null, null]);
});

test("folderPath: a relative address of a file of the folder is resolved from the file it is written in", () => {
  expect(folderPath("b.md", "")).toBe("b.md");
  expect(folderPath("./b.md#part", "a.md")).toBe("b.md");
  expect(folderPath("b.md?x=1", "sub/a.md")).toBe("sub/b.md");
  expect(folderPath("../a.md", "sub/b.md")).toBe("a.md");
  expect(folderPath("%E8%A3%9C.md", "")).toBe("%E8%A3%9C.md");
  expect(folderPath("補 足.md", "")).toBe("%E8%A3%9C%20%E8%B6%B3.md");
});

test("folderPath: nothing outside the folder, and nothing that is not a relative address of a file", () => {
  for (const url of [
    "../x", "../../api/tasks", "%2e%2e/x", "%2E%2E/%2e%2e/api/tasks", "sub/../../x", "..\\x", "..%2Fx", "..%2F..%2Fapi/tasks", "..%5Cx",
    "/api/tasks", "//host/x", "\\\\host\\x", "#top",
    "javascript:alert(1)", "http:x", "HTTPS:../x.png", "data:image/png;base64,AA", "mailto:dev@example.com", "https://example.com/a.md", " javascript:x",
    "a\nb.md", "java\tscript:x", "", "   ", ".", "./", "sub/", "100%.md", ".//api/tasks",
  ]) expect(folderPath(url, ""), JSON.stringify(url)).toBeNull();
  expect(folderPath("../../x", "sub/a.md")).toBeNull();
});

test("isMarkdownPath: the extension the daemon serves as Markdown", () => {
  expect([isMarkdownPath("a.md"), isMarkdownPath("sub/A.MD")]).toEqual([true, true]);
  expect([isMarkdownPath("a.markdown"), isMarkdownPath("a.md.txt"), isMarkdownPath("md")]).toEqual([false, false, false]);
});

test("openFileName: the open file's decoded path, under the folder's own with one slash", () => {
  expect(openFileName("/w/report", "sub/%E8%A3%9C%20%E8%B6%B3.md")).toEqual({ title: "sub/補 足.md", source: "/w/report/sub/補 足.md" });
  expect(openFileName("/w/report/", "a.md").source).toBe("/w/report/a.md");
});

test("openFileOfState: the file a history entry of this artifact shows, and nothing else", () => {
  const state = (path: unknown, id = "art_1") => ({ sbArtifactFull: "x", sbArtifactFile: { id, path } });
  expect(openFileOfState(state("sub/%E8%A3%9C.md"), "art_1")).toBe("sub/%E8%A3%9C.md");
  expect(openFileOfState(state("a:b.md"), "art_1")).toBe("a:b.md");
  for (const other of [state("a.md", "art_2"), state(null), state(1), state("../a.md"), state("..%2Fa.md"), state("/api/tasks"), state(""), {}, { sbArtifactFile: null }, null, undefined, "a.md"])
    expect(openFileOfState(other, "art_1"), JSON.stringify(other)).toBeNull();
});
