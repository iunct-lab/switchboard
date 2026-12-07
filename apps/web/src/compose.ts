import { FeedbackInput, type Workspace } from "@switchboard/protocol";
import type { FeedbackSource } from "./api/feedback.ts";
import type { FeedbackTarget } from "./feedbackTarget.ts";

/** The longest instruction the API takes: read from its schema (as `RULES_MAX` is), so the screen and the API cannot drift apart. */
export const PROMPT_MAX = FeedbackInput.shape.text.maxLength ?? 0;

/**
 * What 今すぐ始める names as the repository, from what the select shows: "" is 自動 (nothing is sent, the daemon chooses), a listed one
 * is sent with its path, and `extra` (the repository the form was opened for, not in the list yet) is sent by id alone: the daemon looks it up.
 */
export function startTarget(workspaces: Workspace[], extra: FeedbackTarget | null, wsId: string): { workspaceId?: string; cwd?: string } {
  if (!wsId) return {};
  const listed = workspaces.find((w) => w.id === wsId);
  if (listed) return { workspaceId: listed.id, cwd: listed.path };
  return extra?.id === wsId ? { workspaceId: extra.id } : {};
}

/**
 * Where 自分で書いて保存 keeps and saves an Issue, from what the instruction form's repository select shows: "" is 自動, which is the
 * first one listed, so the draft the form reads and the draft 詳細 says is kept are under the same key. "" when none is listed.
 */
export const saveTarget = (workspaces: Workspace[], current: string): string => current || workspaces[0]?.id || "";

/** The attachments 「バックログに積む」 / 「要望にしてすぐ直す」 send: none for cloud, which has no attachment bar to show them in. */
export const fileAttachmentIds = (cloud: boolean, ids: string[]): string[] => (cloud ? [] : ids);

/** What the instruction form hands `api.feedback`, in the order it takes them. */
export type FeedbackArgs = [text: string, attachmentIds: string[], screen: string, mode: "request" | "fix", workspaceId: string | undefined, source: FeedbackSource | undefined];

/**
 * The arguments of 「バックログに積む」(`request`) and 「要望にしてすぐ直す」(`fix`). A request names the repository it is filed in
 * (`null` = 自動: nothing is sent and the daemon files it in Switchboard itself) and where it was drafted from; a fix names
 * the repository it fixes the same way (自動 = Switchboard) and has no source.
 */
export function feedbackArgs(
  how: "request" | "fix",
  s: { text: string; attachmentIds: string[]; screen: string; workspaceId: string | null; source?: FeedbackSource },
): FeedbackArgs {
  return how === "request" ? [s.text, s.attachmentIds, s.screen, "request", s.workspaceId ?? undefined, s.source] : [s.text, s.attachmentIds, s.screen, "fix", s.workspaceId ?? undefined, undefined];
}

/** The name of the repository 「バックログに積む」 files in: the chosen Workspace, and with 自動 (`wsId` empty) Switchboard itself (meta). "" = neither is known. */
export function backlogTargetName(workspaces: Workspace[], wsId: string): string {
  return (wsId ? workspaces.find((w) => w.id === wsId) : workspaces.find((w) => w.kind === "meta"))?.name ?? "";
}

/** What a model / effort select holds: what the person picked once they touched it, else what an untouched form starts with (`initial`). */
export function selectValue(touched: boolean, picked: string, initial: string): string {
  return touched ? picked : initial;
}

/**
 * The one line under the buttons that says what 今すぐ始める and バックログに積む do. When the request for Switchboard itself goes
 * upstream (`feedbackModes(...).upstream`) it says so in the same line, instead of a second paragraph beside a line that names `target`.
 */
export const composeHint = (upstream: boolean, target: string, backlog = true): { kind: "local"; target: string } | { kind: "upstream" } | { kind: "noDevFlow" } =>
  !backlog ? { kind: "noDevFlow" } : upstream ? { kind: "upstream" } : { kind: "local", target };
