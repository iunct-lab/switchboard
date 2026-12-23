/**
 * The origins of the responses the usage-log scan booked (runner, entry point, whether a Task was named, the folder's
 * shape), and the one request Switchboard files for each: the start that wrote no ledger row is what is to be fixed.
 * An origin is filed once for good. The record is `filed` of the setting `usageLog`, saved before the start, so neither a
 * start that fails nor a request that was closed leads to a second one.
 */

import { homedir } from "node:os";
import { type LoggedResponse, UNNAMED_TASK_ID } from "@switchboard/protocol";
import type { ServerContext } from "./server/context.ts";

/** A folder with its random and numbered parts folded and cut to four segments; the home folder is `~`. */
export function cwdShape(cwd: string | null, userHome = homedir()): string {
  if (!cwd) return "(なし)";
  let path = cwd === userHome || cwd.startsWith(`${userHome}/`) ? `~${cwd.slice(userHome.length)}` : cwd;
  // no user name leaves in a path: another home, and the home written with dashes inside a folder's name
  path = path.replace(/^\/(home|Users)\/[^/]+/, "/$1/*").replaceAll(userHome.replace(/[^A-Za-z0-9]/g, "-"), "-~").replace(/-(home|Users)-[^-/]+/g, "-$1-*");
  const segments = path.split("/").map((s) =>
    s
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "*")
      .replace(/(?<=.)\.[A-Za-z0-9]{6,10}$/, ".*")
      .replace(/(?<=.)-(?=[a-z]*[A-Z0-9])[A-Za-z0-9]{6}$/, "-*") // mkdtemp's `<name>-XXXXXX`; one that came out all small letters reads as a word
      .replace(/(?<![A-Za-z0-9])(?=[0-9a-f]*[0-9])[0-9a-f]{6,}(?![A-Za-z0-9])/g, "*")
      .replace(/[0-9]+/g, "#"),
  );
  return segments.slice(0, path.startsWith("/") ? 5 : 4).join("/");
}

export function originKey(r: { runner: string; entrypoint: string; named: boolean; cwd: string | null }, userHome?: string): string {
  return `${r.runner}|${r.entrypoint || "(空)"}|${r.named ? "名指せる" : "名指せない"}|${cwdShape(r.cwd, userHome)}`;
}

/** What one pass booked of one origin. */
export interface OriginSummary {
  key: string;
  runner: string;
  entrypoint: string;
  named: boolean;
  shape: string;
  /** One of the sessions, as the example to look up. */
  session: string;
  first: number;
  last: number;
  responses: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export function summarizeOrigins(booked: ReadonlyArray<{ response: LoggedResponse; taskId: string }>, userHome?: string): OriginSummary[] {
  const out = new Map<string, OriginSummary>();
  for (const { response: r, taskId } of booked) {
    const named = taskId !== UNNAMED_TASK_ID;
    const key = originKey({ runner: r.runner, entrypoint: r.entrypoint, named, cwd: r.cwd }, userHome);
    let o = out.get(key);
    if (!o) {
      o = { key, runner: r.runner, entrypoint: r.entrypoint || "(空)", named, shape: cwdShape(r.cwd, userHome), session: r.session, first: r.ts, last: r.ts, responses: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      out.set(key, o);
    }
    o.first = Math.min(o.first, r.ts);
    o.last = Math.max(o.last, r.ts);
    o.responses++;
    o.input += r.usage.inputTokens;
    o.output += r.usage.outputTokens;
    o.cacheRead += r.usage.cacheReadTokens;
    o.cacheWrite += r.usage.cacheWriteTokens;
  }
  return [...out.values()];
}

/** The request's text. The first line is the title's source. */
export function originText(o: OriginSummary): string {
  return `Ledger の数え漏れ: ${o.runner} ${o.entrypoint} ${o.shape}

どの経路も Ledger に書かなかったランナーの利用量を、ランナー自身の記録から拾った。どの起動が書いていないかを調べて、起動した所が自分で書くように直したい。

- ランナー: ${o.runner}
- エントリポイント: ${o.entrypoint}
- Task: ${o.named ? "名指せる" : "名指せない"}
- 作業フォルダの形: ${o.shape}
- 最初の応答: ${new Date(o.first).toISOString()}
- 最後の応答: ${new Date(o.last).toISOString()}
- 応答: ${o.responses}
- トークン: 入力 ${o.input} / 出力 ${o.output} / キャッシュ読み ${o.cacheRead} / キャッシュ書き ${o.cacheWrite}
- セッションの例: ${o.session}`;
}

interface Filed {
  at: number;
  taskId?: string;
}

/** Saves one origin's record beside what the setting already holds (`since`). */
function saveFiled(db: ServerContext["db"], key: string, entry: Filed) {
  const saved = db.getSetting<{ filed?: Record<string, Filed> } | null>("usageLog", null);
  db.setSetting("usageLog", { ...saved, filed: { ...saved?.filed, [key]: entry } });
}

/**
 * Starts a request Task for each origin that has none yet, one after another. The check and the save have no await
 * between them, so two passes at once do not file one origin twice. Where the request goes upstream no Task is made and
 * the origin is only recorded.
 */
export async function fileOrigins(sc: Pick<ServerContext, "db" | "startRequestTask">, origins: readonly OriginSummary[], now = Date.now()): Promise<void> {
  for (const o of origins) {
    if (sc.db.getSetting<{ filed?: Record<string, Filed> } | null>("usageLog", null)?.filed?.[o.key]) continue;
    try {
      saveFiled(sc.db, o.key, { at: now });
      const r = await sc.startRequestTask({ text: originText(o), auto: { what: "ランナーの記録から拾った利用量" } });
      if ("task" in r) saveFiled(sc.db, o.key, { at: now, taskId: r.task.id });
      else if ("error" in r) console.error(`usage-log: the request for ${o.key} did not start: ${r.error}`);
    } catch (e) {
      console.error(`usage-log: the request for ${o.key} did not start: ${(e as Error).message}`);
    }
  }
}
