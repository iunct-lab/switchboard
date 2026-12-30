import { t } from "./i18n.ts";
import { task as m } from "./i18n/task.ts";

/**
 * Copy text for the copy buttons. `navigator.clipboard` exists only on HTTPS and localhost; opened over plain
 * HTTP (a phone on the LAN, docs/design/mobile-approval.md) the old `execCommand("copy")` still works. When neither
 * does, the caller gets an error to show instead of a button that silently does nothing.
 */
export type CopyEnv = {
  clipboard?: { writeText(t: string): Promise<void>; write?(items: ClipboardItem[]): Promise<void> };
  /** A clipboard item over words still being read; absent where the browser has no `ClipboardItem`. */
  item?: (text: Promise<string>) => ClipboardItem;
  execCopy: (t: string) => boolean;
};

/**
 * `text` may still be on its way. A browser can refuse a write made after waiting for it, as no longer part of the press:
 * the clipboard is then given the promise itself, at once. A failed read rejects with its own reason.
 */
export async function copyText(text: string | Promise<string>, env: CopyEnv = browserEnv()): Promise<void> {
  if (typeof text !== "string") {
    if (env.clipboard?.write && env.item) {
      try {
        await env.clipboard.write([env.item(text)]);
        return;
      } catch {
        // denied, or the read failed: waiting for the words below tells which
      }
    }
    return copyText(await text, env);
  }
  if (env.clipboard) {
    try {
      await env.clipboard.writeText(text);
      return;
    } catch {
      // denied or not focused: try the old way below
    }
  }
  let copied = false;
  try {
    copied = env.execCopy(text);
  } catch {
    copied = false;
  }
  if (!copied) throw new Error(t(m.copyFailed));
}

function browserEnv(): CopyEnv {
  return { clipboard: typeof navigator !== "undefined" ? navigator.clipboard : undefined, item: typeof ClipboardItem !== "undefined" ? clipboardItem : undefined, execCopy };
}

function clipboardItem(text: Promise<string>): ClipboardItem {
  const blob = text.then((s) => new Blob([s], { type: "text/plain" }));
  blob.catch(() => undefined); // a write refused before it reads the item leaves this one unread
  return new ClipboardItem({ "text/plain": blob });
}

function execCopy(text: string): boolean {
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.style.position = "fixed";
  area.style.top = "-1000px";
  area.style.opacity = "0";
  document.body.appendChild(area);
  const restore = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  try {
    area.select();
    area.setSelectionRange(0, text.length);
    return document.execCommand("copy");
  } finally {
    area.remove();
    restore?.focus();
  }
}
