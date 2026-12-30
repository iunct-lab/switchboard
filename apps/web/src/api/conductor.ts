import type { ConductorRead, Task, TaskStatus } from "@switchboard/protocol";
import { req } from "./request.ts";

/** The calls of this group; `api` (index.ts) holds every group's. */
export const conductorApi = {
  /** The conductor's Task, if the first message has made it. A read: it starts no turn. */
  conductor: () => req<ConductorRead & { status: TaskStatus; since: number | null; exchanges: number }>("/api/conductor"),
  /** The person saw the conversation up to its event `seq`. */
  readConductor: (seq: number) => req<ConductorRead>("/api/conductor/read", { method: "POST", body: JSON.stringify({ seq }) }),
  /** The person's "start a new topic": the next session is handed nothing of what was said before. It starts no turn. */
  cutConductor: () => req<{ ok: true }>("/api/conductor/cut", { method: "POST" }),
  /** The person's message from the screen; the first one makes the Task. */
  sendConductor: (text: string, attachmentIds?: string[]) => req<Task>("/api/conductor/send", { method: "POST", body: JSON.stringify({ text, attachmentIds }) }),
};
