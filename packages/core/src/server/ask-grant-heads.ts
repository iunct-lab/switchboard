import type { Ask, AskAnswerInput, GrantHead } from "@switchboard/protocol";
import { readStoredPull } from "../backlog-stored.ts";
import type { Db } from "../db.ts";
import { grantOfChoice } from "../asks.ts";
import { grantHeadKey, type GrantHeads } from "../merge-grants.ts";
import type { ServerContext } from "./context.ts";

/**
 * The heads a permission question shows, and the check of a screen answer against them: a merge / answer grant is
 * recorded only for the PR and head the card showed.
 */

/** The head the app stored of an open PR of the workspace's repository (lower case); null = no stored read, not open, or a repository other than `repo` (as a job records it). */
export const storedOpenHead = (db: Db, workspaceId: string, repo: string, pr: number): string | null => {
  const source = db.getWorkspaceBacklogSource(workspaceId);
  if (!source || source.service !== "github" || source.repository.toLowerCase() !== repo.toLowerCase()) return null;
  const stored = readStoredPull(db, { id: workspaceId }, pr);
  return stored?.pull.state === "OPEN" && stored.pull.head ? stored.pull.head.toLowerCase() : null;
};

/**
 * A head read at an answer that was not the one shown, kept in memory so the question shows it: the stored read of a PR
 * can lag behind a push, and has no head at all for a change kept here or another service's. It stands while the stored
 * head is the one it was read over.
 */
export type ShownHeads = Map<string, { stored: string | null; read: string }>;
const shownKey = (workspaceId: string | null | undefined, key: string): string => `${workspaceId ?? ""} ${key}`;

/** A question with the PRs the permission sentences on it name, each with its head: the one stored, or the one read since (`ShownHeads`). */
export const withGrantHeads = (sc: Pick<ServerContext, "db" | "grantPrs" | "shownHeads">, ask: Ask): Ask => {
  if (ask.state !== "open" && ask.state !== "held") return ask;
  const offered = [...ask.choices, ...ask.questions.flatMap((q) => q.options.flatMap((o) => [o.label, o.description ?? ""]))];
  const texts = [ask.grant, ...ask.grants, ...offered, ...offered.map(grantOfChoice)].filter((x): x is string => !!x);
  // where the answer's grants are recorded from, as `answerAsk` routes it: the Task it goes to, else the Issue's workspace
  const toTask = !!ask.task && (ask.kind === "stop" || (!ask.issue && (ask.kind === "approval" || ask.kind === "check")));
  const task = toTask ? sc.db.getTask(ask.task!.id) : null;
  const ws = !task && ask.workspace ? sc.db.getWorkspace(ask.workspace.id) : null;
  const at = task ?? (ws ? { workspaceId: ws.id, cwd: ws.path } : null);
  if (!at) return ask;
  const grantHeads: GrantHead[] = [...sc.grantPrs(at, texts)].map(([key, { repo, target }]) => {
    const stored = at.workspaceId ? storedOpenHead(sc.db, at.workspaceId, repo, target) : null;
    const read = sc.shownHeads.get(shownKey(at.workspaceId, key));
    return { repo, pr: target, head: read && read.stored === stored ? read.read : stored };
  });
  return grantHeads.length ? { ...ask, grantHeads } : ask;
};

/** The heads the card showed, by the key the grants' heads go by. */
export const shownGrantHeads = (seen: AskAnswerInput["seenHeads"]): GrantHeads => Object.fromEntries((seen ?? []).map((h) => [grantHeadKey(h.repo, h.pr), h.head?.toLowerCase() ?? null]));

const labelOf = (key: string): string => {
  const n = key.slice(key.lastIndexOf("#") + 1);
  return key.startsWith("local:") ? `変更 L${n}` : `PR #${n}`;
};

/**
 * The heads a screen answer's grants are recorded for, of the ones read for it now (`read`): a head is kept only when the
 * card showed that PR at it. An answer that does not say what was shown keeps none. `refused` = a PR's head is not the
 * one shown, or the PR was not shown: nothing is to be written, and the question shows the head read (`ShownHeads`).
 */
export const seenGrantHeads = (
  sc: Pick<ServerContext, "db" | "shownHeads">,
  workspaceId: string | null | undefined,
  seen: AskAnswerInput["seenHeads"],
  read: GrantHeads,
): { heads: GrantHeads; refused?: never } | { refused: { error: string; changes: string[] }; heads?: never } => {
  if (!seen) return { heads: Object.fromEntries(Object.keys(read).map((k) => [k, null])) };
  const shown = shownGrantHeads(seen);
  const moved: string[] = [];
  const unshown: string[] = [];
  let pushed = false;
  for (const [key, head] of Object.entries(read)) {
    if (!head) continue;
    const before = shown[key];
    if (before === undefined) unshown.push(`${labelOf(key)} の head を画面で見せていません`);
    else if (before !== head) {
      const [repo, n] = [key.slice(0, key.lastIndexOf("#")), Number(key.slice(key.lastIndexOf("#") + 1))];
      sc.shownHeads.set(shownKey(workspaceId, key), { stored: workspaceId ? storedOpenHead(sc.db, workspaceId, repo, n) : null, read: head });
      pushed ||= before !== null;
      moved.push(`${labelOf(key)}: head ${before ? before.slice(0, 9) : "未取得"} → ${head.slice(0, 9)}`);
    }
  }
  if (!moved.length && !unshown.length) return { heads: read };
  const error = pushed ? "PR に新しい push がありました" : moved.length ? "PR の head を読みました。確かめて、もう一度押してください" : "画面で head を見せていない PR の許可が含まれています。許可の文を外して答えてください（許可は、その PR を出している問いのボタンで答えます）";
  return { refused: { error, changes: [error, ...moved, ...unshown] } };
};
