import type { CustomRunner, RunnerId, RunnerInfo } from "@switchboard/protocol";
import { t } from "./i18n.ts";
import { common } from "./i18n/common.ts";

/** The runners the daemon registered, in the order it lists them. */
/** `keep` is a value already saved (a schedule's runner): it stays selectable even when the daemon no longer lists it. */
export function listedRunners(runners: RunnerInfo[] | undefined, keep?: RunnerId): RunnerId[] {
  const out: RunnerId[] = runners ? runners.map((r) => r.id) : ["claude", "codex"];
  if (keep && !out.includes(keep)) out.push(keep);
  return out;
}

/**
 * The runners a 並走 can run on: detected, and not the Task's own (`primary`). A connection added in Settings is a runner like the others. The one place
 * the choices of the common 並走 default and of each kind's 並走 are made, so the two cannot disagree.
 */
export function shadowCandidates(listed: RunnerId[], runnerOk: Set<RunnerId>, primary?: RunnerId): RunnerId[] {
  return listed.filter((r) => runnerOk.has(r) && r !== primary);
}

/** The ledger's runners: the listed ones, then any runner with a record that is not listed (one the daemon no longer lists), first seen first. */
export function ledgerRunners(listed: RunnerId[], recorded: RunnerId[]): RunnerId[] {
  const out = [...listed];
  for (const r of recorded) if (!out.includes(r)) out.push(r);
  return out;
}

const BUILTIN_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex" };
/** The labels the daemon last listed (a custom runner's own name), so a pill far from /api/health can show it too. */
const knownLabels = new Map<string, string>();
export function rememberRunnerLabels(runners: RunnerInfo[] | undefined) {
  for (const r of runners ?? []) if (r.label) knownLabels.set(r.id, r.label);
}

/** The name to show for a runner: the daemon's label, else the built-in name, else the id (a runner only a newer daemon knows). */
export function runnerLabel(id: string, info?: Pick<RunnerInfo, "label">): string {
  return info?.label ?? knownLabels.get(id) ?? BUILTIN_LABELS[id] ?? id;
}

/** A runner added in Settings (`custom:<name>`): the one place the kind is read, from the id's shape. It has no usage limit to resume from. */
export const isAdkRunner = (id: string) => id.startsWith("custom:");

/** The class a runner's pill and bars carry: a built-in's own id, `added` for every connection added in Settings (a `custom:` id cannot be a CSS class). */
export const runnerClass = (id: string): string => (isAdkRunner(id) ? "added" : id);

/** The fields of a server being added in Settings, as typed. */
export type CustomRunnerDraft = { port: CustomRunner["port"]; name: string; label: string; url: string; app: string; tokenEnv: string; sendWorkspaceMcp: boolean; artifactSkipPrefix: string };

/** The kind's name on screen (the protocol names, not a sentence). */
export const PORT_LABEL: Record<CustomRunner["port"], string> = { adk: "ADK", agui: "AG-UI" };

/**
 * What to tell the person before they add an AG-UI server, as keys the screen words.
 * `request`: the text leaves this machine. `token`: the Task's Workspace MCP token goes with it. `confirm`: always.
 */
export function aguiNotices(d: Pick<CustomRunnerDraft, "url" | "sendWorkspaceMcp">): ("request" | "token" | "confirm")[] {
  const url = d.url.trim();
  return [...(url !== "" && sendsOffHost(url) ? (["request"] as const) : []), ...(d.sendWorkspaceMcp ? (["token"] as const) : []), "confirm"];
}

/** The sentence after an abort on a `custom:` runner: Switchboard only closes the connection, and cannot say the server stopped. */
export function abortNote(runner: string, status: "ok" | "error" | "aborted"): string | undefined {
  return status === "aborted" && isAdkRunner(runner) ? t(common.customAborted) : undefined;
}

/**
 * The entry a draft adds, or why it cannot be added (the same rules as `CustomRunner` in the protocol, said in words).
 * An empty token variable name is no token.
 */
export function customRunnerFromDraft(d: CustomRunnerDraft, saved: CustomRunner[]): { entry: CustomRunner } | { error: string } {
  const name = d.name.trim();
  const label = d.label.trim() || name;
  const url = d.url.trim();
  const app = d.app.trim();
  const adk = d.port === "adk";
  const tokenEnv = d.tokenEnv.trim();
  const skipPrefix = d.artifactSkipPrefix.trim();
  if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(name)) return { error: t(common.runnerNameRule) };
  if (saved.some((r) => r.name === name)) return { error: t(common.runnerExists, { name }) };
  if (!/^https?:\/\/[^/]/.test(url) || !URL.canParse(url)) return { error: t(common.runnerUrlRule) };
  if (adk && !app) return { error: t(common.runnerAppMissing) };
  if (tokenEnv && !/^[A-Z_][A-Z0-9_]*$/.test(tokenEnv)) return { error: t(common.runnerTokenEnvRule) };
  // an ADK URL is a base the adapter adds routes to; an AG-UI URL is the endpoint itself, posted to as written
  const base = { name, label, url: adk ? url.replace(/\/+$/, "") : url, ...(tokenEnv ? { tokenEnv } : {}) };
  return { entry: adk ? { port: "adk", ...base, app, ...(skipPrefix ? { artifactSkipPrefix: skipPrefix } : {}) } : { port: "agui", ...base, sendWorkspaceMcp: d.sendWorkspaceMcp } };
}

/** The request and its attachments leave this machine when the server is not on loopback. */
export function sendsOffHost(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return !(h === "localhost" || h === "[::1]" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h));
  } catch {
    return true;
  }
}
