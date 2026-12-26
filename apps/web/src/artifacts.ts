import type { Artifact } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { panels as m } from "./i18n/panels.ts";

/** How the 成果物 tab shows one: in a sandboxed frame, as an image, as text, or by handing it to the browser. */
export type ArtifactView = "frame" | "image" | "text" | "external";

export function viewOf(a: Pick<Artifact, "kind" | "mime">): ArtifactView {
  if (a.kind === "url") return "external";
  if (a.kind === "dir") return "frame";
  const mime = a.mime.toLowerCase();
  if (mime === "text/html" || mime === "application/xhtml+xml" || mime === "image/svg+xml") return "frame";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("text/") || mime === "application/json" || mime === "application/yaml" || mime === "application/xml") return "text";
  return "external";
}

/**
 * What コピー on the artifact's bar copies: a file's text (text, Markdown, a page's or an SVG's source), a link's
 * URL, or nothing (an image, a folder, a file only the browser can open).
 */
export function copyKind(a: Pick<Artifact, "kind" | "mime">): "content" | "url" | null {
  if (a.kind === "url") return "url";
  if (a.kind !== "file") return null;
  const how = viewOf(a);
  return how === "text" || how === "frame" ? "content" : null;
}

/**
 * ダウンロード on the artifact's bar: a file the tab shows itself (a page, an image, text, Markdown) as the stored copy,
 * not what the preview draws; a folder as one zip of its copy. A file only the browser opens has its own ダウンロード
 * under the bar; a link has no copy.
 */
export function downloadOf(a: Pick<Artifact, "kind" | "mime">): "file" | "zip" | null {
  if (a.kind === "dir") return "zip";
  return a.kind === "file" && viewOf(a) !== "external" ? "file" : null;
}

/** A Markdown file: shown as text, with the プレビュー / テキスト switch. A URL artifact never is. */
export function isMarkdown(a: Pick<Artifact, "kind" | "mime">): boolean {
  return a.kind !== "url" && a.mime.toLowerCase() === "text/markdown";
}

/**
 * A throwaway app: an artifact whose page read the API through the screen on some day, or did so now. Its row
 * offers 要望にする; once Switchboard started a request for it, the row links that Task.
 */
export function appRequestOf(use: { appDays: number; appRequestTaskId: string | null }, usedNow: boolean): { offer: boolean; taskId: string | null } {
  return { offer: usedNow || use.appDays > 0, taskId: use.appRequestTaskId };
}

/**
 * The draft 要望にする opens the feedback dialog with: the same words the daemon files on the 3rd day. It is sent to the
 * daemon as the request's text, so it is not translated (docs/design/ui-language.md).
 */
export function appRequestDraft(title: string): string {
  // ui-strings: value "使い捨てアプリ「…」を一般機能にしたい。" — sent to the daemon as the request's text
  return `使い捨てアプリ「${title}」を一般機能にしたい。`;
}

/** The tab's name: the count shows once there is something. */
export function artifactsLabel(n: number): string {
  return n > 0 ? t(m.artifactsCount, { n }) : t(m.artifacts);
}

/**
 * Which artifact the 成果物 tab shows once its list was read: the requested one when it is in the list; otherwise the
 * current one when it still is, else the first (null on an empty list). `gone` says a requested one is not in the list.
 */
export function pickArtifact(list: Pick<Artifact, "id">[], want: string | undefined, current: string | null): { id: string | null; gone: boolean } {
  const has = (id: string | null | undefined) => !!id && list.some((a) => a.id === id);
  if (want && has(want)) return { id: want, gone: false };
  return { id: has(current) ? current : (list[0]?.id ?? null), gone: !!want };
}

/**
 * Whether a page or SVG cannot be shown in its frame: reading its text answered an error (the file is gone, the
 * key expired). The frame would show the server's own error body; the screen says so in words instead.
 */
export const frameUnavailable = (readStatus: number | null): boolean => readStatus !== null && readStatus >= 400;

/** A file of a folder report that opens as Markdown: the extension the daemon serves as `text/markdown`. */
export function isMarkdownPath(path: string): boolean {
  return /\.md$/i.test(path);
}

/**
 * `url`, a relative address written in the file `from` of a folder report (`from`: its encoded path from the folder's
 * root, "" for the listing), resolved to an encoded path from the root — or null when it is not a file of the folder:
 * a scheme, a `/`, `\\` or `#` at the start, a control character, a `..` that climbs out, or nothing left. A query and a
 * fragment are dropped. The resolved path is returned, never the text as written.
 */
export function folderPath(url: string, from: string): string | null {
  const u = url.trim();
  if (/[\u0000-\u001f\u007f]/.test(url) || /^([a-z][a-z0-9+.-]*:|[\/\\#])/i.test(u)) return null;
  const root = "http://folder.invalid/root/";
  try {
    // the URL parser resolves `..` as the browser would, `%2e%2e` and `\` included
    const to = new URL(u, root + from);
    const at = to.origin + to.pathname;
    if (!at.startsWith(root)) return null;
    const path = at.slice(root.length);
    // the daemon decodes the whole path once, so a `..` behind an encoded slash counts too
    const decoded = decodeURIComponent(path);
    return !path || path.startsWith("/") || path.endsWith("/") || decoded.split(/[\/\\]/).includes("..") ? null : path;
  } catch {
    return null;
  }
}

/** What the bar calls an open file of a folder report: its path from the folder's root, and that under the folder's own. */
export function openFileName(source: string, path: string): { title: string; source: string } {
  const title = decodeURIComponent(path); // `folderPath` let it through, so it decodes
  return { title, source: `${source.replace(/\/+$/, "")}/${title}` };
}

/**
 * The file of a folder report that a history entry shows (`sbArtifactFile` of this artifact), or null for its listing.
 * A path out of the history goes through `folderPath` like any other (`./`: a name with a `:` is not a scheme).
 */
export function openFileOfState(state: unknown, id: string): string | null {
  const file = (state as { sbArtifactFile?: { id?: unknown; path?: unknown } } | null | undefined)?.sbArtifactFile;
  return file?.id === id && typeof file.path === "string" ? folderPath(`./${file.path}`, "") : null;
}
