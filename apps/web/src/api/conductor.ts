import type { Task, TaskStatus } from "@switchboard/protocol";
import { req } from "./request.ts";

/** The calls of this group; `api` (index.ts) holds every group's. */
export const conductorApi = {
  /** The conductor's Task, if the first message has made it. A read: it starts no turn. */
  conductor: () => req<{ taskId: string | null; status: TaskStatus }>("/api/conductor"),
  /** The person's message from the screen; the first one makes the Task. */
  sendConductor: (text: string, attachmentIds?: string[]) => req<Task>("/api/conductor/send", { method: "POST", body: JSON.stringify({ text, attachmentIds }) }),
};
