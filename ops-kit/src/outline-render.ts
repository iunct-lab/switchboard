/**
 * The HTML page of `ops-kit outline render` and `outline build` (see outline.ts for the contract of the skeleton and the
 * counts). The page is one file with its style inline, built as a string: no dependency, and every value from the files is
 * escaped. It has five chapters: the structure (the scopes, and the repository's diagram fragment if it has one, else one line
 * saying there is none), the count of outputs per place, the outputs themselves (each with its place, what it shows, when it
 * shows, the lines it is made from, its data and actions, what is not sure, the writes it is made of, and its notices), the
 * settings (each with its key and where it is read), and the record of how the page was made.
 * It says only what the files say; a value the files do not have is not written in.
 */
import type { OutlineCount, OutlineSkeleton } from "./outline.ts";
import { MAKERS, PLACES, SCOPE_KINDS } from "./outline.ts";

/** What a build counted: the units asked, the checks that split or dropped a quote, and the scopes whose names were asked. */
export type RunStats = {
  units: number;
  disputed: number;
  verifiedNo: number;
  rejectedQuotes: number;
  groups: string[];
};
export type OutlineRecord = { at: string; sha?: string; stats?: RunStats };

const STYLE = `<style>
:root{--bg:#fbfaf7;--fg:#1d1f23;--mute:#5c6370;--line:#d9d6cd;--card:#ffffff;--soft:#f1efe8;--k:#2a5d9f;--k-bg:#dde9f8;--w:#a1283a;--w-bg:#f9dfe3;--h:#b4541a;--h-bg:#fbe9dc;--g:#2f6f4f;--g-bg:#dff1e6;--p:#7a4fa3;--p-bg:#ece2f6}
@media (prefers-color-scheme: dark){:root{--bg:#16181c;--fg:#e7e5df;--mute:#a0a6b1;--line:#3a3e46;--card:#1e2126;--soft:#24282e;--k:#8db8f0;--k-bg:#1f2f45;--w:#f0909c;--w-bg:#45232a;--h:#f0a070;--h-bg:#3d2a1e;--g:#7fd0a3;--g-bg:#1f3a2c;--p:#c5a3e8;--p-bg:#33284a}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.7 system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif}
main{max-width:1080px;margin:0 auto;padding:24px 18px 80px}
h1{font-size:1.9rem;line-height:1.3;margin:.2em 0 .3em}
h2{font-size:1.4rem;margin:2.6em 0 .6em;padding-top:.6em;border-top:2px solid var(--line)}
h3{font-size:1.08rem;margin:1.8em 0 .4em}
p{margin:.6em 0}
.mute{color:var(--mute);font-size:.88rem}
a{color:var(--k)}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:12px 16px;margin:12px 0}
.out{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));margin:12px 0}
.out .card{margin:0}
.out h4{grid-column:1/-1;margin:.9em 0 0;font-size:.92rem;font-weight:600}
.out b{font-size:1.02rem}
.b{display:inline-block;font-size:.72rem;font-weight:700;border-radius:999px;padding:0 8px;margin:0 3px 2px 0;white-space:nowrap}
.m{background:var(--h-bg);color:var(--h)} .t{background:var(--g-bg);color:var(--g)} .e{background:var(--k-bg);color:var(--k)} .c{background:var(--k-bg);color:var(--k);outline:1.5px dashed var(--k);outline-offset:-1.5px} .l{background:var(--p-bg);color:var(--p)} .pl{background:var(--soft);color:var(--fg)}
.s{display:inline-block;font-size:.72rem;border:1px solid var(--line);border-radius:5px;padding:0 5px;margin:0 2px 2px 0;color:var(--mute);white-space:nowrap}
table{border-collapse:collapse;width:100%;font-size:.88rem;margin:8px 0}
th,td{border:1px solid var(--line);padding:6px 9px;vertical-align:top;text-align:left}
th{background:var(--soft);font-weight:700}
td.num{text-align:right;white-space:nowrap}
.tw{overflow-x:auto}
.tw table{min-width:620px}
.note{background:var(--soft);border-radius:8px;padding:10px 14px;font-size:.9rem}
code{overflow-wrap:anywhere}
.cnt{float:right;font-weight:700;color:var(--mute)}
svg{max-width:100%;height:auto;display:block;margin:10px auto}
</style>`;

const KIND_LABEL: Record<(typeof SCOPE_KINDS)[number], string> = { screen: "画面", outside: "画面の外", settings: "設定" };
const MAKER_LABEL: Record<(typeof MAKERS)[number], string> = { person: "人の操作", task: "Task", event: "デーモンの出来事", timer: "定期", llm: "補助の LLM" };
/** A shown-when that means "always" is not written out (it would repeat the output's own description). */
const ALWAYS = new Set(["常に", "always"]);

const esc = (s: unknown): string =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const list = (xs: string[]): string => (xs.length ? xs.map((x) => `<code>${esc(x)}</code>`).join(" ") : "—");

type Output = OutlineCount["outputs"][number];

/** The lines an output is made from: its own `where`, else the `file:line` of each of its members. */
function linesOf(o: Output): string {
  if (o.where) return `<code>${esc(o.where)}</code>`;
  return o.members.length ? o.members.map((m) => `<code>${esc(`${m.file}:${m.line}`)}</code>`).join(" ") : "—";
}

/** The makers and the settings of an output (the links step); an output with no answer says so. */
function linksOf(o: Output): string {
  if (!o.links) return `<p>作る者: 確かめられなかった</p><p>関わる設定: 確かめられなかった</p>`;
  const settings = o.links.settings.length ? esc(o.links.settings.join("、")) : "なし";
  return (
    `<p>作る者: ${esc(o.links.makers.map((m) => MAKER_LABEL[m]).join("、"))}</p><p>関わる設定: ${settings}</p>` +
    (o.links.unsure ? `<p class="note">作る者と設定の不確かな点: ${esc(o.links.unsure)}</p>` : "")
  );
}

/** The table of the writes an output is made of: where it is entered (the file), when, what it does (its target and what it leaves), and the line. */
function membersTable(o: Output): string {
  if (!o.members.length) return "";
  const rows = o.members
    .map((m) => `<tr><td><code>${esc(m.file)}</code></td><td>${esc(m.when)}</td><td>${esc(`${m.target}：${m.what}`)}</td><td class="num">${m.line}</td></tr>`)
    .join("");
  return `<details><summary>書く入口（${o.members.length} 行）</summary><div class="tw"><table><thead><tr><th>入口</th><th>いつ</th><th>何を</th><th>行</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
}

/** The notices of an output (the lines with no title), folded. */
function noticesOf(o: Output, open = false): string {
  if (!o.notices.length) return "";
  const items = o.notices.map((n) => `<li>${esc(n.title)} <span class="mute">（${esc(n.shownWhen ?? "")} <code>${n.line}</code>）</span></li>`).join("");
  return `<details${open ? " open" : ""}><summary>案内と警告（${o.notices.length}）</summary><ul>${items}</ul></details>`;
}

/** The sections of an output's part that have no title (their words are in no text of the unit), folded: they are not counted. */
function untitledOf(o: Output, open = false): string {
  if (!o.untitled.length) return "";
  const items = o.untitled.map((u) => `<li>${esc(u.title)} <span class="mute">（<code>${u.line}</code>）</span> — ${esc(u.what)}</li>`).join("");
  return `<details${open ? " open" : ""}><summary>題の無い部分（${o.untitled.length}）</summary><ul>${items}</ul></details>`;
}

/** The stats of the record: what the run counted, as a list of lines. */
function statsLines(s: RunStats): string[] {
  return [
    `単位: ${s.units}`,
    `割れて確かめた数: ${s.disputed}、確かめで外した数: ${s.verifiedNo}、捨てた引用の数: ${s.rejectedQuotes}`,
    `まとめを聞いた範囲: ${s.groups.length ? s.groups.map(esc).join("、") : "—"}`,
  ];
}

/**
 * The page. `architectureHtml` is the repository's own diagram fragment (read from the file the skeleton names); it is put in as it
 * is, since it is the repository's file. Without one, the structure chapter says there is no diagram.
 */
export function renderOutline(input: { skeleton: OutlineSkeleton; counts: OutlineCount[]; record: OutlineRecord; architectureHtml?: string }): string {
  const { skeleton, counts, record, architectureHtml } = input;
  const scopeTitle = new Map(skeleton.scopes.map((s) => [s.id, s.title]));
  const outputs = counts.flatMap((c) => c.outputs.map((o) => ({ scope: c.scope, o })));
  const h: string[] = [];

  h.push(`<h2>1. 構成</h2>`);
  h.push(architectureHtml ? `<div class="tw">${architectureHtml}</div>` : `<p class="note">構成図なし</p>`);
  h.push(`<table><thead><tr><th>範囲</th><th>種類</th><th>入口</th><th>ファイル</th></tr></thead><tbody>`);
  for (const s of skeleton.scopes) {
    h.push(`<tr><td>${esc(s.title)}</td><td>${esc(KIND_LABEL[s.kind])}</td><td class="num">${s.entries.length}</td><td>${list(s.files)}</td></tr>`);
  }
  h.push(`</tbody></table>`);

  h.push(`<h2>2. 受け取り場所ごとの数</h2>`);
  h.push(`<table><thead><tr><th>受け取り場所</th><th>アウトプット</th><th>名前</th></tr></thead><tbody>`);
  // A part that several screens use is one output: it is counted once (by the line it is drawn at), and a part that only
  // carries notices is not counted.
  const seen = new Set<string>();
  const counted = outputs.filter(({ o }) => {
    if (o.bare) return false;
    if (!o.where) return true;
    if (seen.has(o.where)) return false;
    seen.add(o.where);
    return true;
  });
  for (const place of PLACES) {
    const here = counted.filter((x) => x.o.place === place);
    h.push(`<tr><td>${esc(place)}</td><td class="num">${here.length}</td><td>${here.map((x) => esc(x.o.name)).join("、") || "—"}</td></tr>`);
  }
  h.push(`</tbody></table>`);

  h.push(`<h2>3. アウトプットの一覧</h2>`);
  for (const s of skeleton.scopes) {
    const here = outputs.filter((x) => x.scope === s.id);
    if (!here.length) continue;
    h.push(`<h3>${esc(s.title)}</h3><div class="out">`);
    let part: string | undefined;
    for (const { o } of here) {
      if (o.part && o.part !== part) {
        h.push(`<h4><code>${esc(o.part)}</code>${o.partRole ? ` — ${esc(o.partRole)}` : ""}</h4>`);
      }
      part = o.part;
      if (o.bare) {
        h.push(`<div class="card">${noticesOf(o, true)}${untitledOf(o)}</div>`);
        continue;
      }
      const shown = o.shownWhen && !ALWAYS.has(o.shownWhen) ? o.shownWhen : undefined;
      h.push(
        `<div class="card"><b>${esc(o.name)}</b> <span class="b pl">${esc(o.place)}</span><p>${esc(o.what)}</p>` +
          (shown ? `<p>出る条件: ${esc(shown)}</p>` : "") +
          `<p>根拠の行: ${linesOf(o)}</p>` +
          linksOf(o) +
          (o.data.length ? `<p>中身の元: ${list(o.data)}</p>` : "") +
          (o.actions.length ? `<p>できる操作: ${list(o.actions)}</p>` : "") +
          (o.unsure ? `<p class="note">不確かな点: ${esc(o.unsure)}</p>` : "") +
          membersTable(o) +
          noticesOf(o) +
          untitledOf(o) +
          `</div>`,
      );
    }
    h.push(`</div>`);
  }

  h.push(`<h2>4. 設定</h2>`);
  const settings = counts.flatMap((c) => c.settings.map((st) => ({ scope: c.scope, st })));
  if (!settings.length) h.push(`<p class="mute">設定はない</p>`);
  else {
    h.push(`<ul>`);
    for (const { scope, st } of settings) {
      const key = st.key ? ` ・ <code>${esc(st.key)}</code>` : "";
      const where = st.where ? ` ・ <code>${esc(st.where)}</code>` : "";
      h.push(`<li><b>${esc(st.name)}</b> — ${esc(st.what)}${key}${where} <span class="mute">（${esc(scopeTitle.get(scope) ?? scope)}）</span></li>`);
    }
    h.push(`</ul>`);
  }

  h.push(`<h2>5. 生成の記録</h2>`);
  h.push(`<p class="mute">生成: ${esc(record.at)}${record.sha ? ` ／ sha ${esc(record.sha)}` : ""}</p>`);
  if (record.stats) h.push(`<ul>${statsLines(record.stats).map((l) => `<li>${esc(l)}</li>`).join("")}</ul>`);
  h.push(`<table><thead><tr><th>範囲</th><th>ランナー</th><th>時刻</th></tr></thead><tbody>`);
  for (const s of skeleton.scopes) {
    const c = counts.find((x) => x.scope === s.id);
    h.push(`<tr><td>${esc(s.title)}</td><td>${esc(c?.run?.runner ?? "—")}</td><td>${esc(c?.run?.at ?? "—")}</td></tr>`);
  }
  h.push(`</tbody></table>`);

  return (
    `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${esc(skeleton.title ?? "全体像 — 構成とアウトプット")}</title>${STYLE}</head><body><main>` +
    `<h1>${esc(skeleton.title ?? "全体像 — 構成とアウトプット")}</h1>` +
    h.join("\n") +
    `</main></body></html>\n`
  );
}
