import { createContext } from "react";
import { viewPath } from "./route.ts";

/**
 * Where an Issue number in the Backlog screen goes: the app's page for it (`/backlog/<workspace>/<number>`), also for a
 * repository with no GitHub URL; a PR (`/pull/<n>`) has no page here and stays on GitHub.
 */
export function issueLinkTarget(p: { workspaceId: string; number: number; url: string }): { kind: "app"; path: string } | { kind: "github"; href: string } {
  if (/\/pull\/\d+$/.test(p.url)) return { kind: "github", href: p.url };
  return { kind: "app", path: viewPath({ name: "issue", workspaceId: p.workspaceId, number: p.number }) };
}

/** Opens an Issue's page in the app; App.tsx provides it, so the links do not each take a callback. */
export const OpenIssue = createContext<(workspaceId: string, number: number) => void>(() => {});
