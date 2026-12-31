/**
 * The HTML page of `ops-kit outline build`: one file with its style inline and no dependency; every value is escaped. Four chapters:
 * what was added since the version of the page before (every change that may add a feature, by name), the structure (the repository's
 * own diagram), the outputs (what each one tells and where, the code that makes it, how one outside the screen works, its
 * settings, timers, changes and files), and what found no place. It holds no name of any product: what it shows is what the version says.
 */
import { basename } from "node:path";
import type { OutlineDetails } from "./outline-details.ts";
import { flowRows, flowSvg } from "./outline-flow.ts";
import { AUTO, type Output, type Placement, PLACES, type VersionFiles } from "./outline-place.ts";
import { esc, framesOf, headKey, type Marks, partsOf, pickFrames, screenSvg } from "./outline-screens.ts";
import type { Change, Head, Setting, Summary } from "./outline-summary.ts";

export type PageMaterial = {
  title: string;
  at: string;
  /** The version's name (a tag, or a short id) and its full commit id. */
  name: string;
  sha: string;
  /** The version the changes are counted from; absent when there is none before. */
  since?: string;
  /** `https://<host>/<owner>/<name>` of the repository, for the links to its files and commits; absent, the names are plain text. */
  web?: string;
  version: VersionFiles;
  placement: Placement;
  changes: Change[];
  /** The files the version has and `since` does not. */
  added: Set<string>;
  timers: OutlineDetails["timers"];
  /** The screens of the details: what the figures of the outputs are drawn from. */
  screens: OutlineDetails["screens"];
  /** The lines that write and what starts their files: what the figures of the outputs outside the screen are drawn from. */
  writes: OutlineDetails["writes"];
  starts?: OutlineDetails["starts"];
  summary: Summary;
  architectureHtml?: string;
};

const STYLE = `<style>
:root{--bg:#fbfaf7;--fg:#1d1f23;--mute:#5c6370;--line:#d9d6cd;--card:#fff;--soft:#f1efe8;--k:#2a5d9f;--k-bg:#dde9f8;--w:#a1283a;--w-bg:#f9dfe3;--h:#b4541a;--h-bg:#fbe9dc;--g:#2f6f4f;--g-bg:#dff1e6}
@media (prefers-color-scheme:dark){:root{--bg:#16181c;--fg:#e7e5df;--mute:#a0a6b1;--line:#3a3e46;--card:#1e2126;--soft:#24282e;--k:#8db8f0;--k-bg:#1f2f45;--w:#f0909c;--w-bg:#45232a;--h:#f0a070;--h-bg:#3d2a1e;--g:#7fd0a3;--g-bg:#1f3a2c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif}
main{max-width:1120px;margin:0 auto;padding:24px 18px 80px;overflow-wrap:anywhere}
h1{font-size:1.8rem;margin:.2em 0}
h2{font-size:1.35rem;margin:2.2em 0 .6em;padding-top:.6em;border-top:2px solid var(--line)}
h3{font-size:1.08rem;margin:.2em 0}
h4{margin:1.4em 0 .4em}
a{color:var(--k)}
.mute{color:var(--mute);font-size:.88rem}
nav{background:var(--soft);border-radius:10px;padding:10px 16px;font-size:.92rem}
nav a{margin-right:1em}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:10px 16px;margin:10px 0}
.card p{margin:.2em 0 .5em}
table{border-collapse:collapse;width:100%;font-size:.88rem}
td{border-top:1px solid var(--line);padding:6px 8px 6px 0;vertical-align:top}
td.n{font-weight:700;width:38%}
td.n div{font-weight:400;color:var(--mute)}
ul{margin:0;padding-left:1.2em}
.meta{font-size:.84rem;margin-top:.5em}
summary{cursor:pointer;color:var(--mute)}
.b{display:inline-block;font-size:.72rem;font-weight:700;border-radius:999px;padding:0 8px;white-space:nowrap}
.auto{background:var(--k-bg);color:var(--k)}.manual{background:var(--h-bg);color:var(--h)}.both{background:var(--g-bg);color:var(--g)}.new{background:var(--w-bg);color:var(--w)}
code{font-size:.85em}
.idx{columns:3;column-gap:24px;font-size:.9rem}
.tw{overflow-x:auto}
.figs{display:flex;flex-wrap:wrap;align-items:flex-start;gap:10px;overflow-x:auto;margin:.6em 0}
.scr{flex:none;font-size:12px}
.flows{row-gap:24px}
.scr text{fill:var(--fg)}
.scr rect.bad{stroke:var(--w);stroke-width:1.5;fill:var(--w-bg)}
.scr text.bad{fill:var(--w);font-weight:700}
.scr .name{fill:var(--mute);font-weight:700}
.scr .folded,.scr .when{fill:var(--mute)}
.scr .when{font-size:10px}
.scr rect{fill:none;stroke:var(--line)}
.scr rect.btn{stroke:var(--mute)}
.scr rect.on{fill:var(--h-bg);stroke:var(--h);stroke-width:1.5}
.scr rect.no{fill:var(--h);stroke:none}
.scr text.no{fill:var(--card);font-size:10px;font-weight:700}
.no{display:inline-block;min-width:1.6em;border-radius:4px;background:var(--h);color:var(--card);font-size:.76rem;font-weight:700;text-align:center;padding:0 3px}
@media (max-width:700px){.idx{columns:1}td,td.n{display:block;width:auto}}
</style>`;

const AUTO_LABEL: Record<(typeof AUTO)[number], string> = { auto: "自動", manual: "手動", both: "自動と手動" };
const OTHER = "そのほか";
/** How many outputs a feature names, the ones most of its changes touched; the rest is a number (each output's card names the feature). */
const MAIN_OUTPUTS = 5;
/** How many files of an output have their figure shown; the rest are folded. */
const MAIN_FLOWS = 6;

const list = (items: string[], cls = ""): string => (items.length ? `<ul${cls && ` class="${cls}"`}>${items.map((x) => `<li>${x}</li>`).join("")}</ul>` : "");
const fold = (title: string, body: string): string => `<details><summary>${title}</summary>${body}</details>`;
const autoBadge = (a: (typeof AUTO)[number]): string => `<span class="b ${a}">${AUTO_LABEL[a]}</span>`;

/** An output is new when more than half of its files are. */
const isNew = (o: Output, added: Set<string>): boolean => o.files.filter((f) => added.has(f)).length * 2 > o.files.length;

export function renderOutline(m: PageMaterial): string {
  const { outputs, base, unknown } = m.placement;
  const { features, unsorted, info, loose, settings, otherSettings } = m.summary;
  const link = (path: string, text: string): string => (m.web ? `<a href="${esc(`${m.web}/${path}`)}">${esc(text)}</a>` : esc(text));
  const path = (f: string): string => f.split("/").map(encodeURIComponent).join("/");
  const code = (at: { file: string; line: number }, text: string): string => link(`blob/${m.sha}/${path(at.file)}${at.line > 1 ? `#L${at.line}` : ""}`, text);
  const files = (fs: string[]): string => list(fs.map((f) => `${code({ file: f, line: 1 }, f)}${m.since && m.added.has(f) ? ' <span class="b new">新</span>' : ""}`));
  const change = (c: Change): string => link(`commit/${c.hash}`, c.subject);
  const toOutput = (i: number): string => `<a href="#o${i + 1}">${esc(outputs[i]!.name)}</a>`;
  const newOutput = (o: Output, label: string): string => (m.since && isNew(o, m.added) ? ` <span class="b new">${label}</span>` : "");
  const setting = (s: Setting): string => code(s, s.key);
  const head = (h: Head): string =>
    `${code(h, basename(h.file))}「${esc(h.text)}」${h.by.length ? ` ← ${h.by.slice(0, 5).map((b) => code(b, b.name)).join("・")}` : ""}${h.own.map((x) => `<br><code class="mute">${esc(x)}</code>`).join("")}`;

  const outputsOf = (changes: Change[]): number[] => [...new Set(changes.flatMap((c) => c.outputs))];
  const isOfNew = (changes: Change[]): boolean => changes.some((c) => c.outputs.length > 0 && isNew(outputs[c.outputs[0]!]!, m.added));
  const added = [...features].sort((a, b) => Number(isOfNew(b.changes)) - Number(isOfNew(a.changes)) || b.changes.length - a.changes.length);
  const mayAdd = m.changes.filter((c) => c.mayAdd);
  const chapter1 = m.since
    ? `<p>前の文書の版 ${esc(m.since)} からの変更 ${m.changes.length} 件のうち、機能の追加でありうるもの ${mayAdd.length} 件を全部並べる。</p>` +
      added
        .map((f) => {
          const touches = (i: number) => f.changes.filter((c) => c.outputs.includes(i)).length;
          const where = outputsOf(f.changes).sort((a, b) => touches(b) - touches(a));
          const more = where.length > MAIN_OUTPUTS ? `、ほか ${where.length - MAIN_OUTPUTS}` : "";
          const named = where.slice(0, MAIN_OUTPUTS).map((i) => toOutput(i) + newOutput(outputs[i]!, "新しい"));
          return `<section class="card feature"><h3>${esc(f.name)}</h3><p>${esc(f.what)}</p>${list(f.changes.map(change))}<div class="meta">関わるアウトプット: ${named.join("、") || "なし"}${more}</div></section>`;
        })
        .join("") +
      (unsorted.length ? `<h4>機能にまとまらなかった変更（${unsorted.length}）</h4>${list(unsorted.map(change))}` : "")
    : "<p>比べる前の版が無い。</p>";

  const parts = partsOf(m.screens);
  const frames = framesOf(parts);
  const drawable = new Set(parts.flatMap((p) => p.items.flatMap((x) => x.key ?? [])));
  /**
   * What the figures of an output emphasize: its wordings, each with the number of its row of the table; with none, the parts of its
   * own files. `numbered`: the rows that have a wording in a figure.
   */
  const marksOf = (o: Output, rows: Summary["info"]): { marks: Marks; numbered: Set<number> } => {
    const marks: Marks = new Map();
    const numbered = new Set<number>();
    rows.forEach((row, k) => {
      for (const key of row.heads.map(headKey).filter((key) => drawable.has(key))) {
        marks.set(key, [...(marks.get(key) ?? []), k + 1]);
        numbered.add(k);
      }
    });
    if (!marks.size) for (const p of parts) if (o.files.includes(p.file)) marks.set(p.key, []);
    return { marks, numbered };
  };
  const figures = (marks: Marks): string => {
    const { picked, others } = pickFrames(frames, marks.keys());
    if (!picked.length) return "";
    return `<div class="figs">${picked.map((f) => screenSvg(f, marks)).join("")}</div>${others.length ? `<div class="meta">ほかに出る画面: ${others.map(esc).join("、")}</div>` : ""}`;
  };
  /** How an output received outside the screen works: a figure for each of its files with a line that writes. */
  const flows = (o: Output, i: number): string => {
    if (!o.where.some((w) => w !== "画面")) return "";
    const rows = flowRows(o, m, settings.get(i) ?? []);
    if (!rows.length) return '<p class="mute">書く行を読み取れなかった</p>';
    const figs = (own: typeof rows): string => `<div class="figs flows">${own.map(flowSvg).join("")}</div>`;
    const rest = rows.slice(MAIN_FLOWS);
    return figs(rows.slice(0, MAIN_FLOWS)) + (rest.length ? fold(`ほか ${rest.length} 件の入口`, figs(rest)) : "");
  };
  const card = (o: Output, i: number): string => {
    const own = info.filter((x) => x.output === i);
    const timers = m.timers.filter((t) => o.files.includes(t.file));
    const mine = m.changes.filter((c) => c.outputs[0] === i);
    const touching = features.filter((f) => outputsOf(f.changes).includes(i));
    const meta = [
      settings.has(i) ? `<div>関わる設定: ${settings.get(i)!.map(setting).join("、")}</div>` : "",
      timers.length ? `<div>定期に動く処理: ${timers.map((t) => code(t, t.name)).join("、")}</div>` : "",
      touching.length ? `<div>増えた機能: ${touching.map((f) => esc(f.name)).join("、")}</div>` : "",
      mine.length ? fold(`前の文書の版からの変更 ${mine.length} 件`, list(mine.map(change))) : "",
      fold(`ソース ${o.files.length} 本`, files(o.files)),
    ];
    const { marks, numbered } = marksOf(o, own);
    const number = (k: number): string => (numbered.has(k) ? `<span class="no">${k + 1}</span> ` : "");
    return (
      `<section class="card output" id="o${i + 1}"><h3>${esc(o.name)} ${autoBadge(o.auto)}${newOutput(o, "この版で新しい")}</h3><p>${esc(o.what)} <span class="mute">受け取る所: ${esc(o.where.join("・"))}</span></p>` +
      (own.length ? `<table><tbody>${own.map((x, k) => `<tr><td class="n">${number(k)}${esc(x.name)} ${autoBadge(x.auto)}<div>${esc(x.what)}</div></td><td>${list(x.heads.map(head))}</td></tr>`).join("")}</tbody></table>` : "") +
      figures(marks) +
      flows(o, i) +
      `<div class="meta">${meta.join("")}</div></section>`
    );
  };
  const placeOf = (o: Output): string => (PLACES as readonly string[]).find((p) => p === o.where[0]) ?? OTHER;
  const groups = [...PLACES, OTHER].map((p) => ({ place: p, own: [...outputs.entries()].filter(([, o]) => placeOf(o) === p) })).filter((g) => g.own.length);

  // named here: a change no chapter above names. One that touched only files left out is counted
  const homeless = m.changes.filter((c) => !c.mayAdd && !c.outputs.length);
  const placed = new Set(outputs.flatMap((o) => o.files));
  const otherTimers = m.timers.filter((t) => !placed.has(t.file));
  const rest = [
    `何のためか一覧から分からなかったファイル: ${unknown.length} 本${files(unknown)}`,
    ...(m.since
      ? [
          `どのアウトプットにも当たらなかった、追加でない変更: ${homeless.filter((c) => !c.leftOut).length} 件${list(homeless.filter((c) => !c.leftOut).map(change))}`,
          `規則で除いたファイルだけを触った、追加でない変更: ${homeless.filter((c) => c.leftOut).length} 件`,
        ]
      : []),
    `どこにもまとまらなかった画面の文言: ${loose.length}${loose.length ? fold("並べる", list(loose.map(head))) : ""}`,
    `どのアウトプットにも挙がらなかった設定: ${otherSettings.length}${otherSettings.length ? fold("並べる", list(otherSettings.map(setting))) : ""}`,
    `アウトプットでないファイルの、定期に動く処理: ${otherTimers.length}${otherTimers.length ? fold("並べる", list(otherTimers.map((t) => code(t, t.name)))) : ""}`,
    `土台としたもの: ${list(base.map((b) => fold(`${esc(b.what)}（${b.files.length}）`, files(b.files))))}`,
    `規則で除いたファイル: ${m.version.leftOut.map((l) => `${esc(l.name)} ${l.count}`).join("、") || "なし"}（全 ${m.version.all} 本のうち）`,
    "全ファイルに置き場所があることと、変更が落ちていないことは機械で確かめた。置き場所・まとめ方・設定の結び付けが正しいかは確かめていない",
  ];

  return `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(`${m.title} ${m.name}`)}</title>${STYLE}</head><body><main>
<p class="mute">版 ${esc(m.name)}（${esc(m.sha.slice(0, 12))}）／ ${esc(m.at)} にソースから作った文書。手では直さず、作り直す</p><h1>${esc(m.title)}</h1>
<nav><a href="#c1">1. 増えたもの</a><a href="#c2">2. 構成</a><a href="#c3">3. アウトプット</a><a href="#c4">4. どこにも入らなかったもの</a></nav>
<h2 id="c1">1. 増えたもの</h2>${chapter1}
<h2 id="c2">2. 構成</h2><div class="tw">${m.architectureHtml ?? "<p>構成図なし</p>"}</div>
<h2 id="c3">3. アウトプット（${outputs.length}）</h2><p class="mute">「←」の後は、その場所の中身を作っている処理。</p>${list(outputs.map((_, i) => toOutput(i)), "idx")}
${groups.map((g) => `<h4>主に受け取る所: ${g.place}（${g.own.length}）</h4>${g.own.map(([i, o]) => card(o, i)).join("")}`).join("")}
<h2 id="c4">4. どこにも入らなかったもの</h2>${list(rest)}
</main></body></html>
`;
}
