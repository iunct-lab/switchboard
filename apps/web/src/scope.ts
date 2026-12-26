import { createContext } from "react";
import type { Ask, PendingApproval, Workspace } from "@switchboard/protocol";
import { needsTotal, workspaceChips, workspaceKey } from "./asks.ts";
import { t } from "./i18n.ts";
import { app } from "./i18n/app.ts";
import { stallAskOf } from "./queueStall.ts";
import { shownWorkspaces } from "./workspaceList.ts";

/** Which Workspace every screen shows: its id, or null for all of them. */
export type Scope = string | null;

export const SCOPE_KEY = "switchboard.scope";
/** The URL's query that names the scope: a Workspace's id, or `all`. */
const PARAM = "ws";
const ALL = "all";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** The saved scope; null (all) when nothing is saved or the browser refuses to read. */
export function loadScope(store: Store): Scope {
  try {
    return store.getItem(SCOPE_KEY) || null;
  } catch {
    return null;
  }
}

/** Saves the scope (all removes the key). A browser that refuses to store it keeps the scope for this page only. */
export function saveScope(store: Store, scope: Scope): void {
  try {
    if (scope === null) store.removeItem(SCOPE_KEY);
    else store.setItem(SCOPE_KEY, scope);
  } catch {
    // nothing to do: the scope is still held by the page
  }
}

/** The scope the URL names: undefined when it names none (the saved one is read), null for `ws=all`. */
export function scopeFromSearch(search: string): Scope | undefined {
  const v = new URLSearchParams(search).get(PARAM);
  return v === null || v === "" ? undefined : v === ALL ? null : v;
}

/** The query with the scope written into `ws` and every other parameter kept. */
export function searchWithScope(search: string, scope: Scope): string {
  const q = new URLSearchParams(search);
  q.set(PARAM, scope ?? ALL);
  return `?${q.toString()}`;
}

/** A screen's path with the current URL's scope carried over (only `ws`), for a move made outside App's own history writes. */
export function pathKeepingScope(path: string, search: string): string {
  const v = new URLSearchParams(search).get(PARAM);
  return v ? `${path}?${new URLSearchParams({ [PARAM]: v }).toString()}` : path;
}

/** The scope when the Workspaces are known: an id that is not registered is all. Until they are read (`loaded` false) nothing changes, so a saved scope is not lost to an empty first list. */
export function resolveScope(scope: Scope, workspaces: Workspace[], loaded: boolean): Scope {
  if (!loaded || scope === null) return scope;
  return workspaces.some((w) => w.id === scope) ? scope : null;
}

export type ScopeOption = { id: Scope; name: string; count: number; /** the Workspace's directory (absent for all) */ path?: string; /** the Workspace of Switchboard itself */ self?: boolean; /** the Workspace does not use the development flow (marked in the list) */ devFlowOff?: boolean };

/** The scope's choices: all first (the whole 要対応), then each shown Workspace in order with its own 要対応. */
export function scopeOptions(workspaces: Workspace[], asks: Ask[] | null, approvals: PendingApproval[], fallback: number, releaseOnly = false): ScopeOption[] {
  const counts = new Map((asks ? workspaceChips(asks) : []).map((c) => [c.key, c.count]));
  return [
    { id: null, name: t(app.scopeAll), count: needsTotal(asks, approvals, fallback) },
    ...shownWorkspaces(workspaces, releaseOnly).map((w) => ({ id: w.id, name: w.name, count: counts.get(w.id) ?? 0, path: w.path, self: w.kind === "meta", ...(w.devFlow === false ? { devFlowOff: true } : {}) })),
  ];
}

/**
 * Picks a Workspace as the scope from a row's Workspace name (`WorkspaceTag`). App provides it only while the scope is all:
 * a picked scope already narrows every row, so the names do not take a press then. null = the names are not pressable.
 * `ids` are the Workspaces the header offers: a name outside them (one the header hides) stays a plain tag, so its row still opens.
 */
export const PickScope = createContext<{ ids: ReadonlySet<string>; pick: (workspaceId: string) => void } | null>(null);

export const tasksInScope = <T extends { workspaceId: string | null }>(tasks: T[], scope: Scope): T[] => (scope === null ? tasks : tasks.filter((x) => x.workspaceId === scope));

export const asksInScope = (asks: Ask[], scope: Scope): Ask[] => (scope === null ? asks : asks.filter((a) => workspaceKey(a) === scope));

/**
 * The stalled queue's notice while the scope is a Workspace, which `asksInScope` leaves out (the queue is every Workspace's,
 * so the notice names none); null while the scope is all, where the notice is among the questions.
 */
export const stallOutsideScope = (asks: Ask[], scope: Scope): Ask | null => (scope === null ? null : stallAskOf(asks));

/** The approvals of the scope's Tasks; one whose Task is not in the list is left out while the scope is a Workspace. */
export function approvalsInScope(approvals: PendingApproval[], tasks: Array<{ id: string; workspaceId: string | null }>, scope: Scope): PendingApproval[] {
  if (scope === null) return approvals;
  const own = new Set(tasks.filter((x) => x.workspaceId === scope).map((x) => x.id));
  return approvals.filter((a) => own.has(a.taskId));
}
