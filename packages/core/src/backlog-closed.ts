/** The closed requests and PBIs of the stored backlog, for the screen's list of them: no GitHub call, and no body. */
import type { BacklogIssueData, BacklogProjectItemData, ClosedBacklogRow } from "@switchboard/protocol";
import type { Db } from "./db.ts";
import type { BacklogWorkspace } from "./backlog-gh.ts";
import { shown, storedIssueStates } from "./backlog-stored.ts";

/** A workspace's closed requests and PBIs as stored, with the edits not sent yet on top, in no particular order. */
export function closedRows(db: Db, ws: Pick<BacklogWorkspace, "id" | "name">): ClosedBacklogRow[] {
  const source = db.getWorkspaceBacklogSource(ws.id);
  if (!source) return [];
  const pending = db.listPendingBacklogOperations(source).filter((o) => o.kind === "set");
  // when each close not sent yet was made here (the service has no closing time for it), by the Issue's record
  const closedHere = new Map(pending.filter((o) => o.field === "state" && o.payload === "CLOSED").map((o) => [o.issue, o.createdAt]));
  const member = new Map(pending.filter((o) => o.field === "member").map((o) => [o.target, o.payload]));
  // the Project's items are read once, not once per Issue
  const fields = new Map<number, BacklogProjectItemData["fields"]>();
  for (const r of db.listBacklogRecords(source, "project-item")) {
    // one taken out of the Project by an edit not sent yet is not shown (as shownRecords)
    const v = member.get(r.externalId) === false ? null : (shown(r) as BacklogProjectItemData | null);
    if (v && v.owner.toLowerCase() === source.project.owner.toLowerCase() && v.project === source.project.number) fields.set(v.issue, v.fields);
  }
  const records = db.listBacklogRecords(source, "issue");
  const closedAt = new Map(records.flatMap((r) => (closedHere.has(r.externalId) ? [[((r.remote ?? r.local) as BacklogIssueData).number, new Date(closedHere.get(r.externalId)!).toISOString()] as const] : [])));
  const rows: ClosedBacklogRow[] = [];
  for (const i of storedIssueStates(records).values()) {
    const type = i.labels.includes("type:pbi") ? "pbi" : i.labels.includes("type:request") ? "request" : null;
    if (i.state !== "CLOSED" || !type) continue;
    const { Priority: priority, "Story Points": points } = fields.get(i.number) ?? {};
    rows.push({
      workspaceId: ws.id, workspaceName: ws.name, number: i.number, type, title: i.title,
      dropped: i.stateReason === "NOT_PLANNED" || i.stateReason === "DUPLICATE",
      priority: typeof priority === "string" ? priority : null,
      storyPoints: typeof points === "number" ? points : null,
      createdAt: i.createdAt, closedAt: i.closedAt ?? closedAt.get(i.number) ?? i.updatedAt,
    });
  }
  return rows;
}

/** The rows of the workspaces as one list, the newest closed first (by time: the two forms of a timestamp do not sort as text). */
export const closedBacklogOf = (db: Db, workspaces: Array<Pick<BacklogWorkspace, "id" | "name">>): ClosedBacklogRow[] =>
  workspaces.flatMap((ws) => closedRows(db, ws)).sort((a, b) => Date.parse(b.closedAt) - Date.parse(a.closedAt) || b.number - a.number);
