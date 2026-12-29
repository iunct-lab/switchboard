import type { Ask, AskAnswerInput, GrantHead, GrantHeadsChanged, Task } from "@switchboard/protocol";
import { readStoredPull } from "../backlog-stored.ts";
import type { Db } from "../db.ts";
import { grantOfChoice } from "../asks.ts";
import { consentCandidates } from "../merge-consent.ts";
import { changeRepoOf, grantHeadKey, type GrantHeads } from "../merge-grants.ts";
import type { ServerContext } from "./context.ts";
import { ownReposOf } from "./merge-consent.ts";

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
const partsOf = (key: string): { repo: string; pr: number } => ({ repo: key.slice(0, key.lastIndexOf("#")), pr: Number(key.slice(key.lastIndexOf("#") + 1)) });

/** The heads read, as the screen takes them. */
export const grantHeadList = (read: GrantHeads): GrantHead[] => Object.entries(read).map(([key, head]) => ({ ...partsOf(key), head }));

/** The numbers the stored read of the workspace's repository knows as an Issue or as a PR that is not open: no PR to grant. A change kept here is an Issue with a `change`, and stays. */
const storedNotOpen = (db: Db, workspaceId: string | null | undefined): { repo: string; numbers: Set<number> } | null => {
  const source = workspaceId ? db.getWorkspaceBacklogSource(workspaceId) : null;
  if (!source) return null;
  const numbers = new Set<number>();
  for (const r of db.listBacklogRecords(source, "issue")) {
    const issue = r.remote as { number?: number; change?: unknown } | null;
    if (issue?.number && !issue.change) numbers.add(issue.number);
  }
  for (const r of db.listBacklogRecords(source, "pull-request")) {
    const pull = r.remote as { number?: number; state?: string } | null;
    if (pull?.number && pull.state !== "OPEN") numbers.add(pull.number);
  }
  return { repo: source.repository.toLowerCase(), numbers };
};

/**
 * The PRs a reply's permission could be for, each with the head it has now: the numbers the Task's last reply, the last
 * message to it, and the question tool's questions of its last turn (and their options' labels) name, as a read of the
 * person's words picks them (`consentCandidates`), of the Task's own repositories. Only the ones whose head can be read.
 */
export const replyGrantHeads = async (sc: Pick<ServerContext, "db" | "originRepoOf" | "grantHeadOf">, task: Pick<Task, "id" | "workspaceId" | "cwd">): Promise<GrantHead[]> => {
  // each text has its own places, as many as a read takes: none pushes another's numbers out. The questions as written,
  // whole (a number in the middle of a long one), and the labels, which a chosen answer puts into the person's words
  const questions = sc.db.lastTurnQuestions(task.id)?.questions ?? [];
  const candidates = [
    ...new Set([
      ...consentCandidates("", sc.db.lastReplyText(task.id) ?? ""),
      ...consentCandidates(sc.db.lastUserText(task.id) ?? "", ""),
      ...questions.flatMap((q) => [...consentCandidates("", q.question), ...q.options.flatMap((o) => consentCandidates(o.label, ""))]),
    ]),
  ];
  if (!candidates.length) return [];
  const notOpen = storedNotOpen(sc.db, task.workspaceId);
  const repos = [...ownReposOf(sc, task), ...(task.workspaceId ? [changeRepoOf(task.workspaceId).toLowerCase()] : [])];
  const asked = repos.flatMap((repo) => candidates.filter((n) => !(notOpen?.repo === repo && notOpen.numbers.has(n))).map((pr) => ({ repo, pr })));
  const read = await Promise.all(asked.map(async (a) => ({ ...a, head: await sc.grantHeadOf(task, a.repo, a.pr).catch(() => null) })));
  return read.filter((h) => h.head);
};

/**
 * The check of a reply's permission sentences against the heads the screen showed (`seen`), with the ones read for it now
 * (`read`): null when every PR read was shown at that head. Else what to answer, and nothing is to be sent or recorded.
 * A head that cannot be read now is not checked: its grant answers for no head.
 */
export const checkSeenHeads = (seen: GrantHead[], read: GrantHeads): GrantHeadsChanged | null => {
  const shown = shownGrantHeads(seen);
  const changes: string[] = [];
  let pushed = false;
  for (const [key, head] of Object.entries(read)) {
    const before = shown[key];
    if (!head || before === head) continue;
    pushed ||= !!before;
    changes.push(before ? `${labelOf(key)}: head ${before.slice(0, 9)} → ${head.slice(0, 9)}` : `${labelOf(key)}: head ${head.slice(0, 9)}（画面で見せていません）`);
  }
  if (!changes.length) return null;
  const error = pushed ? "PR に新しい push がありました" : "許可の付く PR の head を確かめて、もう一度送ってください";
  return { error, changes: [error, ...changes], grantHeads: grantHeadList(read) };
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
