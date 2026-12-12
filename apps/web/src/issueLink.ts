import { createContext } from "react";
import { viewPath } from "./route.ts";

/** An Issue or PR as a link needs it: its workspace (null when the row has none), its number when the caller has it, its url. */
export type IssueRef = { workspaceId: string | null; number?: number; url: string };

/**
 * Where an Issue in the Backlog screen goes: the app's page for it (`/backlog/<workspace>/<number>`) when the workspace and
 * the number are both known (the number is the caller's, else the url's `/issues/<n>`), also for a repository with no
 * GitHub URL; anything else stays on GitHub (a PR has no page here; with no workspace the app cannot name the page).
 */
export function issueLinkTarget(p: IssueRef): { kind: "app"; path: string; workspaceId: string; number: number } | { kind: "github"; href: string } {
  if (/\/pull\/\d+$/.test(p.url)) return { kind: "github", href: p.url };
  const fromUrl = /\/issues\/(\d+)$/.exec(p.url);
  const number = p.number ?? (fromUrl ? Number(fromUrl[1]) : undefined);
  if (p.workspaceId === null || number === undefined) return { kind: "github", href: p.url };
  return { kind: "app", path: viewPath({ name: "issue", workspaceId: p.workspaceId, number }), workspaceId: p.workspaceId, number };
}

/** Opens an Issue's page in the app; App.tsx provides it, so the links do not each take a callback. */
export const OpenIssue = createContext<(workspaceId: string, number: number) => void>(() => {});
