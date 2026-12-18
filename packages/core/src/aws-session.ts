import type { RunnerId, StopRecord } from "@switchboard/protocol";
import { isAwsAuthText } from "./login.ts";
import type { TurnEnd } from "./tasks/state.ts";
import type { StopReport } from "./stops.ts";

/** The stop a Bedrock Task records when its AWS session is gone (`awsSessionStop`); the id the Ask batch reads. */
export const AWS_SESSION_STOP = "aws-session";

/** A stop's record id: the Task's id, a slash, then the stop's id (`TaskManager.recordStop`). */
export const awsSessionStopId = (taskId: string) => `${taskId}/${AWS_SESSION_STOP}`;

/** Whether the record is the AWS session stop of the Task it belongs to. */
export const isAwsSessionStop = (s: Pick<StopRecord, "id" | "work">) => s.id === awsSessionStopId(s.work.taskId);

/** What a Task is sent once its runner's AWS login has exited 0: the person logged in again, the work goes on. */
export const AWS_RESUME_TEXT = "利用者が AWS にログインし直しました。続けてください。";

/**
 * Whether a Bedrock turn ended on the AWS session's loss: an error end whose text is one of the AWS credential texts. A
 * limit, a timeout or a refused model is not (see `AWS_AUTH_TEXT`).
 */
export function awsSessionEnded(turn: TurnEnd): boolean {
  return turn.end.status === "error" && [turn.end.summary, ...turn.errors].some((text) => isAwsAuthText(text));
}

/**
 * The stop record for a lost AWS session. `evidence` is a fixed sentence, never the AWS text itself: that text can name
 * the profile, and the account id and profile names are not written into a stop.
 */
export function awsSessionStop(runner: RunnerId, state: StopReport["state"], actions: StopReport["actions"] = []): StopReport {
  return {
    id: AWS_SESSION_STOP,
    op: "aws.login",
    target: runner,
    reason: "auth",
    evidence: `${runner} の Bedrock のターンが AWS の資格情報の切れで終わった`,
    safety: "before-effect",
    conditions: [],
    actions,
    state,
  };
}

export interface AwsResumeDeps {
  /** The Tasks of the runner's AWS batch as the screen lists them: waiting on their open `aws-session` stop, not running. */
  waiting: (runner: RunnerId) => Promise<string[]>;
  send: (taskId: string, text: string, opts: { answers: (s: StopRecord) => boolean; going: () => void; sent: () => void }) => Promise<unknown>;
  /** Read again right before the hand-over: the Task is not running and still waits on this runner's open `aws-session` stop. */
  stillWaiting: (taskId: string, runner: RunnerId) => boolean;
  /** The Task's `aws-session` stop as last recorded (for the attempt count). */
  stopOf: (taskId: string) => StopRecord | undefined;
  recordStop: (taskId: string, report: StopReport) => unknown;
}

/** The Task moved on (it runs, or its stop was answered or replaced) between the list and the hand-over: nothing is sent. */
class AwsStopMoved extends Error {}

/**
 * The runner's AWS login exited 0 (the only caller: its relay's done): each Task of that runner waiting on its
 * `aws-session` stop is sent on, and its stop is marked resolved when the text is handed over (`sent`; a reply held for the
 * Task's background processes is marked when it is flushed, and not at all when it is dropped). A send that fails leaves the
 * stop waiting with the failure as an action, and the others still go on. Nothing else starts a resume.
 */
export async function resumeAwsSession(deps: AwsResumeDeps, runner: RunnerId): Promise<string[]> {
  const sent: string[] = [];
  for (const taskId of await deps.waiting(runner)) {
    const attempt = (deps.stopOf(taskId)?.actions.length ?? 0) + 1;
    try {
      await deps.send(taskId, AWS_RESUME_TEXT, {
        answers: (s) => s.id === awsSessionStopId(taskId),
        going: () => {
          if (!deps.stillWaiting(taskId, runner)) throw new AwsStopMoved();
        },
        sent: () => void deps.recordStop(taskId, awsSessionStop(runner, "resolved", [{ attempt, at: Date.now(), what: "AWS のログインが済み、続きを送りました", ok: true }])),
      });
    } catch (e) {
      if (e instanceof AwsStopMoved) continue;
      await deps.recordStop(taskId, awsSessionStop(runner, "waiting", [{ attempt, at: Date.now(), what: "AWS のログインのあとで続きを送れませんでした", ok: false }]));
      continue;
    }
    sent.push(taskId);
  }
  return sent;
}
