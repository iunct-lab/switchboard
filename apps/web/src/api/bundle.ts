import type { BundleHold, Task } from "@switchboard/protocol";
import { req } from "./request.ts";

/** The calls of this group; `api` (index.ts) holds every group's. */
export const bundleApi = {
  /** The holds bundles of work have put on the daemon, one per workspace; empty when there is none. */
  bundleHolds: () => req<BundleHold[]>("/api/bundle"),
  /** Starts a bundle: the Task that does it (201); 409 = a bundle is under way. */
  startBundle: (workspaceId: string, pbis: number[]) => req<Task>("/api/bundle", { method: "POST", body: JSON.stringify({ workspaceId, pbis }) }),
  /** Ends the hold of the bundle's Task and no other: `restored` are the schedules turned back on. */
  releaseBundle: (taskId: string) => req<{ released: boolean; restored: string[] }>(`/api/bundle?taskId=${encodeURIComponent(taskId)}`, { method: "DELETE" }),
};
