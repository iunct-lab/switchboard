/**
 * `backlog queue`'s answer: where the named PBIs stand in the queue the app gives back after its `place` request. The
 * named PBIs must stand as one block, in the order named, at the end asked for. A PBI on the other side of the block
 * that did not move is printed with why: the app moves the PBIs whose Task is not working, so it stays where it is.
 */
export const QUEUE_USAGE = "backlog queue <issue>... (--first|--last) [--workspace <id>]";

export interface QueuePlace {
  workspaceId: string;
  number: number;
}

export type QueueReport = { ok: true; lines: string[] } | { ok: false; notPlaced: number[] };

export function queuePlaceReport(items: QueuePlace[], named: QueuePlace[], at: "first" | "last"): QueueReport {
  const same = (a: QueuePlace, b: QueuePlace) => a.workspaceId === b.workspaceId && a.number === b.number;
  const found = named.map((n) => items.findIndex((i) => same(i, n)));
  // a named PBI missing from the answer is the one not placed; otherwise the block starts where the first named PBI
  // stands and each next one must stand right after the one before
  const missing = named.filter((_, k) => found[k]! < 0).map((n) => n.number);
  if (missing.length) return { ok: false, notPlaced: missing };
  const start = found[0]!;
  const notPlaced = named.filter((_, k) => found[k] !== start + k).map((n) => n.number);
  if (notPlaced.length) return { ok: false, notPlaced };
  const from = start;
  const to = start + named.length - 1;
  const position = named.length > 1 ? `キューの ${from + 1}〜${to + 1} 番目` : `キューの ${from + 1} 番目`;
  const left = at === "first" ? items.slice(0, from) : items.slice(to + 1);
  const side = at === "first" ? "前" : "後ろ";
  return { ok: true, lines: [`${position}: ${named.map((n) => `#${n.number}`).join(" ")}`, ...left.map((i) => `${side}に動かない行: #${i.number}（工程 Task が動いている）`)] };
}
