import { z } from "zod";
import { EventEnvelope, PermissionDecision } from "./events.ts";
import { ConductorRead } from "./model/conductor.ts";
import { DeviceAuthView, Task, TeleportProgress, TerminalStatus } from "./model/task.ts";

/** Client → daemon over WebSocket. REST covers the rest (see core/server.ts). */
export const ClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("task.send"), taskId: z.string(), text: z.string() }),
  z.object({ type: z.literal("permission.respond"), taskId: z.string(), id: z.string(), decision: PermissionDecision }),
  z.object({ type: z.literal("task.abort"), taskId: z.string() }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

/** Daemon → client. */
export const ServerMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("hello"), version: z.string() }),
  z.object({ type: z.literal("event"), env: EventEnvelope }),
  z.object({ type: z.literal("task.updated"), task: Task }),
  z.object({ type: z.literal("knowledge.updated"), count: z.number() }),
  /** Self-dev checks finished for a task (the Brief refetches). */
  z.object({ type: z.literal("checks.updated"), taskId: z.string(), ok: z.boolean() }),
  /** Evals: the task's judge row changed; the screen reads `GET /api/tasks/:id/evals` again. */
  z.object({ type: z.literal("evals.updated"), taskId: z.string() }),
  /** Workspaces were registered or their settings changed; the screen reads `GET /api/workspaces` again. */
  z.object({ type: z.literal("workspaces.updated") }),
  /** A Task's approval wait came or went. Not an event: never stored, so the code stays out of the log. */
  z.object({ type: z.literal("task.deviceAuth"), taskId: z.string(), auth: DeviceAuthView.nullable() }),
  /** "Continue locally" moved on for a Cloud Task; null when it was cleared. Not an event: never stored. */
  z.object({ type: z.literal("task.teleport"), taskId: z.string(), progress: TeleportProgress.nullable() }),
  /** Claude Code in the Task's terminal changed state; null when it or the shell ended. Not an event: never stored. */
  z.object({ type: z.literal("task.terminal"), taskId: z.string(), status: TerminalStatus.nullable() }),
  /** Right after hello: every Task whose terminal has a Claude Code status now. What is, not a change. */
  z.object({ type: z.literal("task.terminals"), terminals: z.record(z.string(), TerminalStatus) }),
  /** Right after hello, and each time the read position of the conductor's conversation moves on. */
  z.object({ type: z.literal("conductor.read"), read: ConductorRead }),
  /** The nudges or their unread count changed; the screen reads `GET /api/conductor/nudges` again. */
  z.object({ type: z.literal("nudges.updated"), unread: z.number() }),
  /** The daemon is about to re-exec itself; clients should expect the socket to drop and reconnect. */
  z.object({ type: z.literal("daemon.restarting") }),
  z.object({ type: z.literal("error"), message: z.string() }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

/** What removing a workspace would do, for the confirmation: the copy's reach, what it would lose, and Tasks running there. */
export type WorkspaceRemoval = { name: string; path: string; copy: { deletable: boolean; reason?: string }; dirty: boolean; unpushed: boolean; running: number };
