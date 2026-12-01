/**
 * `ops-kit drive`: a Task of the drive process (`ops-kit/processes/p4-drive.md`) asks the app to carry its PR forward
 * (`POST /api/drive`). The app's address and key are `ops-kit job`'s (the origin of `BACKLOG_URL`, the file `BACKLOG_TOKEN_FILE`
 * names), so only inside the app's Task. The Task waits by ending its turn on a `depends` stop on `pr#<PR>`.
 * exit 0 = done, 1 = refused (usage, the app's 4xx: a Task not started under the drive process too), 2 = cannot tell (no app, not reached, 5xx).
 */
import { resolve } from "node:path";
import { BacklogUnknown, client } from "./backlog-client.ts";

export const DRIVE_USAGE = `  drive <PR> [--gate] [--cwd <dir>]
      進行型（p4-drive）の Task が、PR の後の進行（ローカル CI → レビュー → 判定 → マージ）をアプリに頼む。アプリは進行型で始めていない Task の依頼を断る（1）
      --gate はマージ判定から始める（マージの許可の返事を受けたとき）。--cwd の既定は今の作業フォルダ
      出力は job#<id> の 1 行と、止まりの報告に書く JSON（pr#<PR> の depends）。待たずにそれを書いてターンを終える
      exit 0 = できた、1 = 断られた（使い方の誤り、アプリが断った）、2 = 判定できない（アプリの Task の外、アプリに届かない）`;

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;
export interface DriveIo {
  out: (s: string) => void;
  err: (s: string) => void;
}

class Usage extends Error {}

/** The stop to report after the request: the Task waits on its PR, and the app resumes it when something is left for it to fix. */
export const driveStopExample = (pr: number) =>
  JSON.stringify({ id: `drive-${pr}`, op: "ops-kit drive", target: `PR #${pr}`, reason: "depends", safety: "read-only", evidence: "PR の後の進行をアプリに頼んだ", state: "waiting", conditions: [{ key: `pr#${pr}`, value: "open", met: false }] });

export async function runDrive(argv: string[], env: Record<string, string | undefined>, io: DriveIo, opts: { fetch?: Fetch; cwd?: string } = {}): Promise<number> {
  const args = [...argv];
  try {
    let cwdArg: string | undefined;
    const at = args.indexOf("--cwd");
    if (at >= 0) {
      cwdArg = args[at + 1];
      if (cwdArg === undefined || cwdArg.startsWith("--")) throw new Usage("--cwd に値を渡してください");
      args.splice(at, 2);
    }
    const gate = args.includes("--gate");
    if (gate) args.splice(args.indexOf("--gate"), 1);
    const [prArg, ...extra] = args;
    const pr = Number(prArg);
    if (!Number.isInteger(pr) || pr <= 0 || extra.length) throw new Usage(`使い方:\n${DRIVE_USAGE}`);
    if (!env.BACKLOG_URL) throw new BacklogUnknown("drive: アプリの API の経路がありません（BACKLOG_URL がありません。アプリの Task の中で実行してください）");
    if (!env.OPS_KIT_TASK_ID) throw new BacklogUnknown("drive: Task の id がありません（OPS_KIT_TASK_ID。アプリの Task の中で実行してください）");
    const api = client({ ...env, BACKLOG_URL: `${new URL(env.BACKLOG_URL).origin}/api/drive` }, opts.fetch ?? fetch);
    const started = (await api("POST", "", { taskId: env.OPS_KIT_TASK_ID, pr, cwd: resolve(opts.cwd ?? process.cwd(), cwdArg ?? "."), from: gate ? "gate" : "start" })) as { jobId: number; step: string };
    io.out(`job#${started.jobId}`);
    io.out(`待たずに、止まりの報告（アプリの書式）にこの JSON を書いてターンを終えてください（直すものが出たとき、または判断が要るときにアプリが再開します）:\n${driveStopExample(pr)}`);
    return 0;
  } catch (e) {
    io.err((e as Error).message);
    return e instanceof BacklogUnknown ? 2 : 1;
  }
}
