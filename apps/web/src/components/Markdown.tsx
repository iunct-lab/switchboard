import { createElement, Fragment, useMemo, type ReactNode } from "react";
import { parseMarkdown, safeHref, type MdBlock, type MdInline } from "../markdown.ts";
import { useMdView } from "../mdView.ts";
import { t } from "../i18n.ts";
import { common as m } from "../i18n/common.ts";

// Renders Markdown as React elements (never as an HTML string): text goes in as text, so raw HTML in a runner's reply stays
// visible characters. Links open in a new tab; a link whose URL is not http(s) or mailto is shown as plain text — unless
// the screen says which files it is beside (`files`, a folder report): then a relative link opens that file in place and a
// relative image is shown.

/** The files beside the Markdown drawn: the address of a relative URL, and how to open it. Null for one that is not a file of them. */
export type MdFiles = { src(url: string): string | null; open(url: string): (() => void) | null };

function inline(nodes: MdInline[], files?: MdFiles): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case "text": return <Fragment key={i}>{n.text}</Fragment>;
      case "code": return <code key={i}>{n.text}</code>;
      case "strong": return <strong key={i}>{inline(n.children, files)}</strong>;
      case "em": return <em key={i}>{inline(n.children, files)}</em>;
      case "br": return <br key={i} />;
      case "link": {
        const href = safeHref(n.url);
        if (href !== null) return <a key={i} href={href} target="_blank" rel="noopener noreferrer">{inline(n.children, files)}</a>;
        const src = files?.src(n.url);
        if (src && n.alt !== undefined) return <img key={i} src={src} alt={n.alt} />;
        const open = files?.open(n.url);
        return src && open
          ? <a key={i} href={src} onClick={(e) => { e.preventDefault(); open(); }}>{inline(n.children, files)}</a>
          : <span key={i}>{inline(n.children, files)}</span>;
      }
    }
  });
}

/** An item's only paragraph renders without `<p>` so a plain list stays compact. */
function item(blocks: MdBlock[], files?: MdFiles): ReactNode[] {
  const tight = blocks.filter((b) => b.t === "paragraph").length === 1;
  return blocks.map((b, i) => (tight && b.t === "paragraph" ? <Fragment key={i}>{inline(b.inline, files)}</Fragment> : block(b, i, files)));
}

function block(b: MdBlock, key: number, files?: MdFiles): ReactNode {
  switch (b.t) {
    case "heading": return createElement(`h${b.level}`, { key }, inline(b.inline, files));
    case "paragraph": return <p key={key}>{inline(b.inline, files)}</p>;
    case "hr": return <hr key={key} />;
    case "code": return <pre key={key}><code className={b.lang ? `language-${b.lang}` : undefined}>{b.text}</code></pre>;
    case "quote": return <blockquote key={key}>{b.blocks.map((c, i) => block(c, i, files))}</blockquote>;
    case "list": {
      const items = b.items.map((it, i) => <li key={i}>{item(it, files)}</li>);
      return b.ordered ? <ol key={key} start={b.start === 1 ? undefined : b.start}>{items}</ol> : <ul key={key}>{items}</ul>;
    }
    case "table": {
      const align = (i: number) => (b.align[i] ? { textAlign: b.align[i]! } : undefined);
      return (
        <table key={key}>
          <thead><tr>{b.head.map((c, i) => <th key={i} style={align(i)}>{inline(c, files)}</th>)}</tr></thead>
          <tbody>{b.rows.map((r, ri) => <tr key={ri}>{r.map((c, i) => <td key={i} style={align(i)}>{inline(c, files)}</td>)}</tr>)}</tbody>
        </table>
      );
    }
  }
}

export function Markdown(props: { text: string; files?: MdFiles }) {
  const blocks = useMemo(() => parseMarkdown(props.text), [props.text]);
  return <div className="md">{blocks.map((b, i) => block(b, i, props.files))}</div>;
}

/** 「プレビュー / テキスト」: one value for the whole page (the 会話 tab's replies and .md artifacts), kept in this browser. */
export function MdViewToggle() {
  const [view, setView] = useMdView();
  return (
    <span className="md-view" role="group" aria-label={t(m.mdViewLabel)}>
      <button className={view === "preview" ? "ghost on" : "ghost"} aria-pressed={view === "preview"} onClick={() => setView("preview")}>
        {t(m.mdPreview)}
      </button>
      <button className={view === "text" ? "ghost on" : "ghost"} aria-pressed={view === "text"} onClick={() => setView("text")}>
        {t(m.mdText)}
      </button>
    </span>
  );
}
