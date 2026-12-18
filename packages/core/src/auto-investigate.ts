import { TaskStatus, type AutoInvestigate, type Workspace } from "@switchboard/protocol";
import type { ReleaseState } from "./promotion.ts";
import { archiveProblem, type ArchiveProblem } from "./archive-status.ts";
import { autoInvestigateTitle, buildInvestigatePrompt } from "./feedback.ts";
import { decidesNothing } from "./machine.ts";
import { SETTINGS_KEY } from "./server/helpers.ts";
import type { ServerContext } from "./server/context.ts";
import { TERMINAL } from "./task-status.ts";

/** How often the daemon looks for a new error when `autoInvestigate` is on. */
export const AUTO_INVESTIGATE_MS = 5 * 60_000;

/** The title's prefix of an investigation the daemon started; a button's 「調査: 」 does not count as one. */
const AUTO_PREFIX = "調査（自動）:";

export interface DueInvestigation {
  /** The error's text: the prompt's fenced data and the title's source. */
  text: string;
  /** Where the error came from, as the prompt's 出典 names it. */
  what: string;
  /** When the error was recorded, epoch ms. */
  at: number;
}

/**
 * The newest error that is new since the setting's `since` and the place the daemon has read to (`seenAt`), or null. The
 * errors are a failed promotion (`ok: false` in sb-rescue's history, dated by its `ts`) and a failed archive run. A row
 * without `ts` cannot be dated and is left out.
 */
export function dueInvestigation({ settings, history, archive }: { settings: AutoInvestigate; history: ReleaseState["history"]; archive: ArchiveProblem | null }): DueInvestigation | null {
  if (!settings.enabled || settings.since === null) return null;
  const floor = Math.max(settings.since, settings.seenAt ?? 0);
  const found: DueInvestigation[] = [];
  for (const h of history) {
    if (h.ok || typeof h.ts !== "number") continue;
    found.push({ text: `${h.action} ${(h.to ?? "-").slice(0, 7)}: ${h.reason}`, what: "昇格", at: h.ts });
  }
  if (archive?.kind === "failed") {
    found.push({ text: `アーカイブ（sb-archive）が終了コード ${archive.detail ?? "?"} で失敗した。journalctl -u sb-archive で原因を見る`, what: "アーカイブ", at: archive.at });
  }
  let newest: DueInvestigation | null = null;
  for (const f of found) if (f.at > floor && (!newest || f.at > newest.at)) newest = f;
  return newest;
}

/** Whether an investigation the daemon started is still going: any state short of ended, in the Task rows. */
function autoInvestigationRunning(db: ServerContext["db"]): boolean {
  return TaskStatus.options.some((status) => !TERMINAL.has(status) && db.listTasksByStatus(status).some((t) => t.title.startsWith(AUTO_PREFIX)));
}

/**
 * One look at the errors: starts one investigation Task for the newest new error, when the setting is on, no investigation
 * the daemon started is still going, and this daemon decides things (`decidesNothing`: a candidate and a work machine do not).
 * The place read to is saved before the start, so a start that fails is not tried again for the same error (it is logged).
 */
export async function checkAutoInvestigate(sc: Pick<ServerContext, "db" | "settings" | "releaseStatus" | "cfg" | "metaWorkspace" | "startMetaTask" | "backlogReads" | "upstreamFor">): Promise<void> {
  if (decidesNothing(sc.cfg)) return;
  if (!sc.settings().autoInvestigate.enabled || autoInvestigationRunning(sc.db)) return;
  const release = await sc.releaseStatus();
  const due = dueInvestigation({ settings: sc.settings().autoInvestigate, history: release.managed ? release.history : [], archive: archiveProblem(sc.cfg.home) });
  const meta: Workspace | undefined = sc.metaWorkspace();
  if (!due || !meta) return;
  const saved = sc.settings();
  // the same rule as the button's investigation: without developSelf the permanent fix is the person's to file upstream
  const upstream = sc.backlogReads(meta) ? undefined : sc.upstreamFor(meta, "");
  sc.db.setSetting(SETTINGS_KEY, { ...saved, autoInvestigate: { ...saved.autoInvestigate, seenAt: due.at } });
  const r = await sc.startMetaTask({
    kind: "investigate",
    ws: meta,
    title: autoInvestigateTitle(due.text),
    prompt: (runner) => buildInvestigatePrompt({ text: due.text, when: new Date(), upstream, runner, auto: { what: due.what, at: due.at } }),
  });
  if ("error" in r) console.error(`[auto-investigate] the investigation did not start: ${r.error}`);
}

/** The timer that runs `checkAutoInvestigate`; none where the daemon decides nothing. Stops with `clearInterval`. */
export function startAutoInvestigate(sc: Parameters<typeof checkAutoInvestigate>[0], everyMs: number): NodeJS.Timeout | null {
  if (decidesNothing(sc.cfg)) return null;
  let checking = false;
  const timer = setInterval(() => {
    if (checking) return;
    checking = true;
    void checkAutoInvestigate(sc)
      .catch((e) => console.error(`[auto-investigate] check failed: ${String((e as Error)?.message ?? e)}`))
      .finally(() => { checking = false; });
  }, everyMs);
  timer.unref();
  return timer;
}
