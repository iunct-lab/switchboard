import type { AgentEvent, ConductorRead, ConductorWatchReply, NotifyRuleList, NudgeList, Task, TaskStatus } from "@switchboard/protocol";
import { req } from "./request.ts";

/** The calls of this group; `api` (index.ts) holds every group's. */
export const conductorApi = {
  /** The conductor's Task, if the first message has made it. A read: it starts no turn. */
  conductor: () => req<ConductorRead & { status: TaskStatus; since: number | null; exchanges: number }>("/api/conductor"),
  /** What the person is told moved, and how many of those are unread. A read. */
  nudges: () => req<NudgeList>("/api/conductor/nudges"),
  /** The person opened these. */
  readNudges: (ids: string[]) => req<NudgeList>("/api/conductor/nudges/read", { method: "POST", body: JSON.stringify({ ids }) }),
  /** The person is done with these. */
  closeNudges: (ids: string[]) => req<NudgeList>("/api/conductor/nudges/done", { method: "POST", body: JSON.stringify({ ids }) }),
  /** What the conductor watches, and when it last looked around. A read. */
  watch: () => req<ConductorWatchReply>("/api/conductor/watch"),
  /** How the person asked to be told. A read. */
  rules: () => req<NotifyRuleList>("/api/conductor/rules"),
  /** The person takes one of those away; what is left comes back. */
  deleteRule: (id: string) => req<NotifyRuleList>(`/api/conductor/rules/${encodeURIComponent(id)}`, { method: "DELETE" }),
  /** The person saw the conversation up to its event `seq`. */
  readConductor: (seq: number) => req<ConductorRead>("/api/conductor/read", { method: "POST", body: JSON.stringify({ seq }) }),
  /** The person's press on a proposal of a patrol, named by its record alone. `ok: false` = refused or failed: it may be pressed again. */
  runProposal: (seq: number, index: number) => req<Extract<AgentEvent, { t: "conduct.result" }>>("/api/conductor/proposals", { method: "POST", body: JSON.stringify({ seq, index }) }),
  /** The person's "start a new topic": the next session is handed nothing of what was said before. It starts no turn. */
  cutConductor: () => req<{ ok: true }>("/api/conductor/cut", { method: "POST" }),
  /** The person's message from the screen; the first one makes the Task. */
  sendConductor: (text: string, attachmentIds?: string[]) => req<Task>("/api/conductor/send", { method: "POST", body: JSON.stringify({ text, attachmentIds }) }),
};
