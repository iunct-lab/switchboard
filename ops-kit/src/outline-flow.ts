/**
 * The figures of how an output outside the screen works, one for each of its files that has a line that writes: what starts the
 * file, the file and the line, where it writes, and the settings of the output, from top to bottom. Read from the details and from
 * the settings of the summary alone; no runner is asked. Red marks what a person should look at: nothing found that starts a file,
 * and no setting for what starts by itself. Details that name no starts draw no such stage and no red.
 */
import type { OutlineDetails } from "./outline-details.ts";
import type { Output } from "./outline-place.ts";
import { esc, widthOf } from "./outline-screens.ts";
import type { Setting } from "./outline-summary.ts";

export type Starter = NonNullable<OutlineDetails["starts"]>[number]["by"][number];
export type FlowRow = {
  file: string;
  /** The first line of the file that writes. */
  line: number;
  /** Where the file writes, each place once with its first line. */
  writes: { line: number; to: string }[];
  /** What starts the file; absent when the details name no starts at all. */
  starters?: Starter[];
  settings: Setting[];
  /** Red: the details name starts, and none for this file. */
  notFound: boolean;
  /** Red: the file starts by itself (a timer, CI or code), and the output has no setting. */
  noSetting: boolean;
};

const KINDS: Record<Starter["kind"], string> = { schedule: "定期", ci: "CI", code: "コード", doc: "文書の手順" };
const ORDER = Object.keys(KINDS);
const BY_ITSELF: Starter["kind"][] = ["schedule", "ci", "code"];

/** The rows of an output, the ones with a red mark first. A file with a timer of the details is started by it. */
export function flowRows(output: Pick<Output, "files">, details: Pick<OutlineDetails, "writes" | "starts" | "timers">, settings: Setting[]): FlowRow[] {
  const rows = output.files.flatMap((file): FlowRow[] => {
    const own = details.writes.filter((w) => w.file === file).sort((a, b) => a.line - b.line);
    if (!own.length) return [];
    const writes = own.filter((w, i) => own.findIndex((x) => x.to === w.to) === i).map(({ line, to }) => ({ line, to }));
    let starters: Starter[] | undefined;
    if (details.starts) {
      const all: Starter[] = [
        ...details.timers.filter((t) => t.file === file).map((t): Starter => ({ kind: "schedule", file, line: t.line })),
        ...details.starts.filter((s) => s.file === file).flatMap((s) => s.by),
      ];
      const seen = new Map(all.map((s) => [`${s.kind}:${s.file}:${s.line}`, s]));
      starters = [...seen.values()].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
    }
    const notFound = starters !== undefined && !starters.length;
    const noSetting = !settings.length && !!starters?.some((s) => BY_ITSELF.includes(s.kind));
    return [{ file, line: own[0]!.line, writes, starters, settings, notFound, noSetting }];
  });
  const red = (r: FlowRow) => Number(r.notFound || r.noSetting);
  return rows.sort((a, b) => red(b) - red(a));
}

/** The width of a figure, the height of one of its lines, the space inside a box, and the text size, in pixels. */
const WIDTH = 320;
const LINE = 18;
const PAD = 6;
const SIZE = 12;
/** How many starts and places written to a box names; the rest is a number. */
const MOST = 3;

/** The text in lines no wider than `width`, broken after a `/` or a space when one is in the second half of the line. */
function wrap(text: string, width: number): string[] {
  const lines: string[] = [];
  let line = "";
  for (const c of text) {
    if (line && widthOf(line + c, SIZE) > width) {
      const after = Math.max(line.lastIndexOf("/"), line.lastIndexOf(" ")) + 1;
      const cut = after > line.length / 2 ? after : line.length;
      lines.push(line.slice(0, cut));
      line = line.slice(cut);
    }
    line += c;
  }
  return [...lines, line];
}

const most = (items: string[]): string[] => (items.length > MOST ? [...items.slice(0, MOST), `ほか ${items.length - MOST} 件`] : items);

export function flowSvg(row: FlowRow): string {
  const out: string[] = [];
  let y = 1;
  const stage = (title: string, items: string[], bad = false): void => {
    if (out.length) {
      out.push(`<text class="name" x="${WIDTH / 2}" y="${y + 13}" text-anchor="middle">↓</text>`);
      y += LINE;
    }
    const lines = items.flatMap((i) => wrap(i, WIDTH - 2 - PAD * 2));
    const height = LINE * (lines.length + 1) + PAD;
    const cls = bad ? ' class="bad"' : "";
    out.push(`<rect${cls} x="1" y="${y}" width="${WIDTH - 2}" height="${height}" rx="4"/>`);
    out.push(`<text class="name" x="${1 + PAD}" y="${y + 14}">${title}</text>`);
    lines.forEach((l, i) => out.push(`<text${cls} x="${1 + PAD}" y="${y + 14 + LINE * (i + 1)}">${esc(l)}</text>`));
    y += height;
  };

  if (row.starters) {
    const named = row.starters.map((s) => `${KINDS[s.kind]} ${s.file}:${s.line}${s.via ? `（経由 ${s.via}）` : ""}`);
    stage("起動元", row.notFound ? ["起動元が見つからない"] : most(named), row.notFound);
  }
  stage("入口", [`${row.file}:${row.line}`]);
  stage("書く先", most(row.writes.map((w) => `${w.to}（${w.line} 行目）`)));
  stage("関わる設定", row.settings.length ? row.settings.map((s) => s.key) : ["設定なし"], row.noSetting);
  return `<svg class="scr flow" width="${WIDTH}" height="${y + 1}" viewBox="0 0 ${WIDTH} ${y + 1}" role="img" aria-label="${esc(`仕組み ${row.file}`)}">${out.join("")}</svg>`;
}
