import type { Workspace } from "@switchboard/protocol";

/** The workspaces a list or a picker offers. A Release install keeps one meta row only as the home of the skills and the schedules, so it is not offered. */
export function shownWorkspaces(workspaces: Workspace[], releaseOnly: boolean): Workspace[] {
  return releaseOnly ? workspaces.filter((w) => w.kind !== "meta") : workspaces;
}

/** The workspaces that use the development flow (the default): the ones a Backlog list or a Backlog-bound choice offers. A 「使わない」 workspace is left out. */
export function devFlowWorkspaces(workspaces: Workspace[]): Workspace[] {
  return workspaces.filter((w) => w.devFlow !== false);
}

/** Where the instruction form's 「自分で書いて保存」 may keep an Issue: none when the chosen Workspace does not use the development flow, else the ones that do (自動 = ""). */
export function saveIssueWorkspaces(workspaces: Workspace[], current: string): Workspace[] {
  return workspaces.find((w) => w.id === current)?.devFlow === false ? [] : devFlowWorkspaces(workspaces);
}

/** Whether the header shows the Backlog tab: not while the scope is one Workspace that does not use the development flow. */
export function backlogTabShown(scope: string | null, workspaces: Workspace[]): boolean {
  return scope === null || workspaces.find((w) => w.id === scope)?.devFlow !== false;
}
