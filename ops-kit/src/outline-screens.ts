/**
 * The figures of the outputs' cards: the structure of a screen, drawn from the parts, the wordings and the buttons the repository's
 * details name. A part is a box, a wording and a button are lines, and a part is drawn inside the one that places it, at the place
 * of the line that does. Only the order of the lines and the nesting are shown, not the layout of the screen. With no parts in the
 * details, each file of a screen is one flat part.
 */
import { basename } from "node:path";
import type { OutlineDetails } from "./outline-details.ts";

export const esc = (s: unknown): string => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** A line of a part. `key`: what a mark names it by; a button has none. */
export type Item = { key?: string; line: number; text: string; button: boolean; when?: string };
export type Part = { key: string; file: string; name: string; items: Item[]; uses: { line: number; part: Part }[] };
/** One screen. `whole`: what is inside is drawn (else the parts it places are only named). `keys`: what a mark can name in it. */
export type Frame = { part: Part; whole: boolean; keys: Set<string> };
/** What is emphasized: the key of a wording or of a part, with the numbers shown beside a wording. */
export type Marks = Map<string, number[]>;

export const headKey = (h: { file: string; line: number; text: string }): string => `${h.file}:${h.line}:${h.text}`;

/** The table of the parts. A wording or a button belongs to the smallest part whose lines hold it, else to the file's first. */
export function partsOf(screens: OutlineDetails["screens"]): Part[] {
  const files = screens.map((screen) => {
    const given = screen.parts.length ? screen.parts : [{ name: basename(screen.file), line: 1, end: Number.MAX_SAFE_INTEGER, uses: [] }];
    return { screen, given, parts: given.map((p): Part => ({ key: `${screen.file}#${p.name}#${p.line}`, file: screen.file, name: p.name, items: [], uses: [] })) };
  });
  const named = new Map<string, Part>();
  for (const f of files) for (const p of f.parts) if (!named.has(`${p.file}#${p.name}`)) named.set(`${p.file}#${p.name}`, p);
  for (const { screen, given, parts } of files) {
    const items: Item[] = [
      ...screen.heads.map((h): Item => ({ key: headKey({ ...h, file: screen.file }), line: h.line, text: h.text, button: false, when: h.when })),
      ...screen.actions.map((a): Item => ({ line: a.line, text: a.text, button: true })),
    ].sort((a, b) => a.line - b.line);
    for (const item of items) {
      const holding = given.map((p, i) => ({ p, i })).filter(({ p }) => p.line <= item.line && item.line <= p.end);
      parts[holding.sort((a, b) => a.p.end - a.p.line - (b.p.end - b.p.line))[0]?.i ?? 0]!.items.push(item);
    }
    given.forEach((p, i) => {
      parts[i]!.uses = p.uses.flatMap((u) => {
        const part = named.get(`${u.file}#${u.name}`);
        return part ? [{ line: u.line, part }] : [];
      });
    });
  }
  return files.flatMap((f) => f.parts);
}

/** The part and all it places, without what is already in `seen`. */
function under(part: Part, seen: Set<Part>): Part[] {
  if (seen.has(part)) return [];
  seen.add(part);
  return [part, ...part.uses.flatMap((u) => under(u.part, seen))];
}
const keysOf = (parts: Part[]): Set<string> => new Set(parts.flatMap((p) => [p.key, ...p.items.flatMap((i) => i.key ?? [])]));

/** The frames: the parts nothing else places (their children are only named), and each part one of those places, with all inside. */
export function framesOf(parts: Part[]): Frame[] {
  const placed = new Set(parts.flatMap((p) => p.uses.filter((u) => u.part !== p).map((u) => u.part)));
  const roots = parts.filter((p) => !placed.has(p));
  const reached = new Set<Part>();
  for (const r of roots) under(r, reached);
  // parts that only place one another have no such part above them: the first of them stands for one
  for (const p of parts)
    if (!reached.has(p)) {
      roots.push(p);
      under(p, reached);
    }
  const frames = new Map<Part, Frame>();
  for (const r of roots) {
    if (!frames.has(r)) frames.set(r, { part: r, whole: false, keys: keysOf([r]) });
    for (const { part } of r.uses) if (part !== r) frames.set(part, { part, whole: true, keys: keysOf(under(part, new Set())) });
  }
  return [...frames.values()];
}

/**
 * The frames that show every mark: each time the one that adds the most, the smaller of two that add the same. `others` names the
 * frames that were not picked and hold a mark too.
 */
export function pickFrames(frames: Frame[], marked: Iterable<string>): { picked: Frame[]; others: string[] } {
  const all = [...marked];
  let left = all;
  const picked: Frame[] = [];
  while (left.length) {
    const best = frames
      .map((f) => ({ f, adds: left.filter((k) => f.keys.has(k)).length }))
      .filter((x) => x.adds)
      .sort((a, b) => b.adds - a.adds || a.f.keys.size - b.f.keys.size)[0];
    if (!best) break;
    picked.push(best.f);
    left = left.filter((k) => !best.f.keys.has(k));
  }
  const others = frames.filter((f) => !picked.includes(f) && all.some((k) => f.keys.has(k))).map((f) => f.part.name);
  return { picked, others: [...new Set(others)] };
}

/** The width of a figure, the height of one of its lines, and the space inside a box, in pixels. */
const WIDTH = 320;
const LINE = 18;
const PAD = 6;
/** The text sizes of a line and of a condition; a unit of width is 0.6 of the size. */
const SIZE = 12;
const SMALL = 10;

/** A letter counts as one unit when it is narrow, else two (capitals and the widest small letters too). */
const unitsOf = (c: string): number => (/^[ -~｡-ﾟ]$/.test(c) && !/^[A-Zmw@%&]$/.test(c) ? 1 : 2);
export const widthOf = (text: string, size: number): number => [...text].reduce((n, c) => n + unitsOf(c), 0) * size * 0.6;
/** The text, cut with `…` when it is wider than `width`. */
function fit(text: string, width: number, size: number): string {
  if (widthOf(text, size) <= width) return text;
  let cut = "";
  for (const c of text) {
    if (widthOf(`${cut}${c}…`, size) > width) break;
    cut += c;
  }
  return `${cut}…`;
}

/** The SVG of one frame. A part with no mark inside is a line of its name; a part is drawn open once, also when it is placed again. */
export function screenSvg(frame: Frame, marks: Marks): string {
  const out: string[] = [];
  const drawn = new Set<Part>();
  const text = (x: number, y: number, s: string, cls = "") => out.push(`<text${cls && ` class="${cls}"`} x="${x}" y="${y}">${esc(s)}</text>`);
  const rect = (cls: string, x: number, y: number, w: number, h: number) => `<rect class="${cls}" x="${x}" y="${y}" width="${Math.ceil(w)}" height="${h}" rx="4"/>`;
  // false for a part already drawn: nothing is under it that is not
  const holdsMark = (p: Part) => [...keysOf(under(p, new Set(drawn)))].some((k) => marks.has(k));

  const item = (it: Item, x: number, y: number, w: number): number => {
    const numbers = it.key === undefined ? undefined : marks.get(it.key);
    const when = numbers && it.when ? `条件: ${it.when}` : "";
    const height = when ? LINE + SMALL + 4 : LINE;
    if (numbers) out.push(rect("on", x, y + 1, w, height - 2));
    let at = x + 3;
    if (numbers?.length) {
      const label = numbers.join(",");
      const badge = Math.max(14, widthOf(label, SMALL) + 6);
      out.push(rect("no", at, y + 2, badge, 14));
      out.push(`<text class="no" x="${at + Math.ceil(badge) / 2}" y="${y + 13}" text-anchor="middle">${label}</text>`);
      at += Math.ceil(badge) + 4;
    }
    const shown = fit(it.text, x + w - at - (it.button ? 14 : 3), SIZE);
    if (it.button) out.push(rect("btn", at, y + 2, widthOf(shown, SIZE) + 10, 14));
    text(it.button ? at + 5 : at, y + 13, shown);
    if (when) text(x + 3, y + LINE + SMALL, fit(when, w - 6, SMALL), "when");
    return y + height;
  };

  const box = (part: Part, x: number, y: number, w: number, title: string): number => {
    drawn.add(part);
    const at = out.push("") - 1;
    const inner = { x: x + PAD, w: w - PAD * 2 };
    text(inner.x, y + 14, fit(title, inner.w, SIZE), "name");
    let next = y + LINE;
    let folded: string[] = [];
    const flush = () => {
      if (!folded.length) return;
      text(inner.x + 3, next + 13, fit(`▸ ${[...new Set(folded)].join("・")}`, inner.w - 3, SIZE), "folded");
      next += LINE;
      folded = [];
    };
    const entries = [...part.items.map((i) => ({ line: i.line, item: i, child: undefined })), ...part.uses.map((u) => ({ line: u.line, item: undefined, child: u.part }))].sort((a, b) => a.line - b.line);
    for (const e of entries) {
      if (e.item) {
        flush();
        next = item(e.item, inner.x, next, inner.w);
      } else if (frame.whole && holdsMark(e.child!)) {
        flush();
        next = box(e.child!, inner.x, next + 2, inner.w, e.child!.name) + 2;
      } else folded.push(e.child!.name);
    }
    flush();
    const height = next - y + PAD;
    out[at] = rect(marks.has(part.key) ? "part on" : "part", x, y, w, height);
    return y + height;
  };

  const { name, file } = frame.part;
  const height = box(frame.part, 1, 1, WIDTH - 2, name === basename(file) ? name : `${name}　${basename(file)}`) + 1;
  return `<svg class="scr" width="${WIDTH}" height="${height}" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="${esc(`画面の構造 ${name}`)}">${out.join("")}</svg>`;
}
