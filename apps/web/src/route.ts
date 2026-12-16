import type { View } from "./screen.ts";

/**
 * Each screen's URL: a Task, a Workspace's terminal and every header tab open from their own path, so a reload, a second tab and the
 * browser's back / forward keep the place. `/approvals` is the PWA's start_url. Only the screen is in the URL —
 * an open artifact and Insights' report / artifacts are not; a pinned report opened as a page is (`/insights/p/<id>`).
 * The daemon answers an unknown path with index.html.
 */
const PATHS = {
  home: "/",
  ledger: "/ledger",
  evals: "/insights",
  schedules: "/schedules",
  backlog: "/backlog",
  resources: "/resources",
  approvals: "/approvals",
  settings: "/settings",
} as const satisfies Record<Exclude<View["name"], "task" | "terminal" | "issue" | "change">, string>;

const TASK = "/task/";
const TERMINAL = "/terminal/";
const ISSUE = "/backlog/";
const INSIGHTS_PAGE = "/insights/p/";

/** The one path segment after a prefix, decoded; null when it is empty, has more segments or a malformed %-escape. */
function idAfter(path: string, prefix: string): string | null {
  const raw = path.slice(prefix.length);
  if (!raw || raw.includes("/")) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** `<workspace id>/<number>` after `/backlog/`: exactly two segments, the second a whole number from 1; anything else is no page. */
function issueAfter(path: string): { workspaceId: string; number: number } | null {
  const parts = path.slice(ISSUE.length).split("/");
  if (parts.length !== 2 || !parts[0] || !/^[1-9]\d*$/.test(parts[1]!)) return null;
  const number = Number(parts[1]);
  if (!Number.isSafeInteger(number)) return null;
  try {
    return { workspaceId: decodeURIComponent(parts[0]), number };
  } catch {
    return null;
  }
}

/** `<workspace id>/changes/<n>` after `/backlog/`: a local change (`L<n>`) as a page; anything else is no page. */
function changeAfter(path: string): { workspaceId: string; number: number } | null {
  const parts = path.slice(ISSUE.length).split("/");
  if (parts.length !== 3 || !parts[0] || parts[1] !== "changes" || !/^[1-9]\d*$/.test(parts[2]!)) return null;
  const number = Number(parts[2]);
  if (!Number.isSafeInteger(number)) return null;
  try {
    return { workspaceId: decodeURIComponent(parts[0]), number };
  } catch {
    return null;
  }
}

export function viewPath(v: View): string {
  if (v.name === "task") return `${TASK}${encodeURIComponent(v.id)}`;
  if (v.name === "terminal") return `${TERMINAL}${encodeURIComponent(v.workspaceId)}`;
  if (v.name === "issue") return `${ISSUE}${encodeURIComponent(v.workspaceId)}/${v.number}`;
  if (v.name === "change") return `${ISSUE}${encodeURIComponent(v.workspaceId)}/changes/${v.number}`;
  if (v.name === "evals" && v.page) return `${INSIGHTS_PAGE}${encodeURIComponent(v.page)}`;
  return PATHS[v.name];
}

/** The screen a path opens, or null for a path that is not one (the caller falls back to Home). */
export function viewFromPath(pathname: string): View | null {
  const path = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  if (path.startsWith(TASK)) {
    const id = idAfter(path, TASK);
    return id === null ? null : { name: "task", id };
  }
  if (path.startsWith(TERMINAL)) {
    const workspaceId = idAfter(path, TERMINAL);
    return workspaceId === null ? null : { name: "terminal", workspaceId };
  }
  if (path.startsWith(ISSUE)) {
    const change = changeAfter(path);
    if (change) return { name: "change", ...change };
    const issue = issueAfter(path);
    return issue === null ? null : { name: "issue", ...issue };
  }
  if (path.startsWith(INSIGHTS_PAGE)) {
    const page = idAfter(path, INSIGHTS_PAGE);
    return page === null ? null : { name: "evals", page };
  }
  const name = (Object.keys(PATHS) as (keyof typeof PATHS)[]).find((k) => PATHS[k] === path);
  return name ? ({ name } as View) : null;
}

/**
 * The path the address bar should get for the screen now shown, or null when it already shows that screen: the
 * Task's artifact, a trailing slash and Insights' scope are the same screen, and a screen popstate brought back is not
 * pushed again. A path that is no screen gets the shown screen's path.
 */
export function pathToWrite(v: View, pathname: string): string | null {
  const path = viewPath(v);
  const shown = viewFromPath(pathname);
  return shown && viewPath(shown) === path ? null : path;
}
