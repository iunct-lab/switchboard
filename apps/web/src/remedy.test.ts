import { describe, expect, test } from "bun:test";
import { RemedyKey } from "@switchboard/protocol";
import { errorKey, pressRemedy, remedyAction, remedyChoices, remedyFor, stoppingTasks } from "./remedy.ts";

describe("errorKey", () => {
  test("the same promotion refusal with another sha and another size is the same key", () => {
    const a = "昇格を却下: 1a2b3c4 — disk full while taking the snapshot (120 MB free)";
    const b = "昇格を却下: 9f8e7d6 — disk full while taking the snapshot (80 MB free)";
    expect(errorKey(a)).toBe(errorKey(b));
  });

  test("the same archive failure at another time with another exit code is the same key", () => {
    const a = "アーカイブに失敗しました 2026-12-10 03:15 exit 1";
    const b = "アーカイブに失敗しました 2026-12-11 22:40 exit 2";
    expect(errorKey(a)).toBe(errorKey(b));
  });

  test("another cause is another key", () => {
    expect(errorKey("昇格を却下: disk full (80 MB free)")).not.toBe(errorKey("昇格を却下: the candidate exited (1)"));
    expect(errorKey("アーカイブに失敗しました exit 1")).not.toBe(errorKey("昇格を却下: disk full (80 MB free)"));
  });

  test("a long line (a refusal with the candidate's output) still gives a key the settings take, and the same one each time", () => {
    const output = Array.from({ length: 30 }, (_, i) => `error: cannot find module "./missing-part" at boot step ${i}`).join("\n");
    const line = `直近: 1a2b3c4 の昇格を却下（今の版のまま） — the candidate exited (1): ${output}`;
    expect(RemedyKey.safeParse(errorKey(line)).success).toBe(true);
    expect(errorKey(line)).toBe(errorKey(line.replace("1a2b3c4", "9f8e7d6")));
  });

  test("two long rejections with the same start and different causes at the end have different keys", () => {
    const boot = Array.from({ length: 12 }, (_, i) => `runner adapter-${"abcdefghijkl"[i]} ok, looked for its command and read its version`).join("\n");
    const line = (cause: string) => `直近: 昇格を却下（今の版のまま） — the candidate exited (1) before it answered: ${boot}\n${cause}`;
    const a = errorKey(line("error: ENOSPC: no space left on device"));
    expect(a).not.toBe(errorKey(line('error: Cannot find module "./missing-part"')));
    expect(RemedyKey.safeParse(a).success).toBe(true);
  });

  test("a word that is only hex letters is kept", () => {
    expect(errorKey("defaced")).toBe("defaced");
  });
});

describe("remedyFor", () => {
  const remedies = { [errorKey("昇格を却下: disk full (80 MB free)")]: "rescue-tmp-clean" as const };

  test("the same key gives the registered operation", () => {
    expect(remedyFor(remedies, "昇格を却下: disk full (120 MB free)")).toBe("rescue-tmp-clean");
  });

  test("another key gives null, and a prototype name is not a remedy", () => {
    expect(remedyFor(remedies, "something else")).toBeNull();
    expect(remedyFor({}, "__proto__")).toBeNull();
  });

  test("the rescue operations are offered only with a rescue page", () => {
    expect(remedyChoices(false)).toEqual(["daemon-restart"]);
    expect(remedyChoices(true)).toEqual(["daemon-restart", "rescue-restart", "rescue-rollback", "rescue-tmp-clean"]);
  });
});

describe("remedyAction", () => {
  test("daemon-restart asks first, naming the Tasks that stop, and sends force only", () => {
    const a = remedyAction("daemon-restart", { rescuePage: null, stopping: [{ title: "PBI の作業", status: "running" }] });
    expect(a).toEqual({ kind: "restart", confirm: expect.stringContaining("PBI の作業"), body: { force: true } });
  });

  test("daemon-restart still asks when no Task runs", () => {
    const a = remedyAction("daemon-restart", { rescuePage: null, stopping: [] });
    expect(a?.kind).toBe("restart");
    expect(a && a.kind === "restart" ? a.confirm : "").not.toBe("");
  });

  test("a rescue operation opens the rescue page at its button, and needs the page", () => {
    const page = "https://d1.example.net/rescue/";
    expect(remedyAction("rescue-tmp-clean", { rescuePage: page, stopping: [] })).toEqual({ kind: "open", url: `${page}#do=tmp-clean` });
    expect(remedyAction("rescue-restart", { rescuePage: page, stopping: [] })).toEqual({ kind: "open", url: `${page}#do=restart` });
    expect(remedyAction("rescue-rollback", { rescuePage: page, stopping: [] })).toEqual({ kind: "open", url: `${page}#do=rollback` });
    expect(remedyAction("rescue-tmp-clean", { rescuePage: null, stopping: [] })).toBeNull();
  });
});

describe("pressRemedy", () => {
  const tasks = [
    { title: "turn", status: "running" as const },
    { title: "asks", status: "waiting" as const },
    { title: "bg", status: "background" as const },
    { title: "done", status: "done" as const },
    { title: "idle", status: "idle" as const },
  ];
  const deps = (confirm: boolean) => {
    const sent: unknown[] = [];
    const asked: string[] = [];
    const opened: string[] = [];
    return {
      sent,
      asked,
      opened,
      d: {
        rescuePage: "https://rescue.example/",
        tasks: async () => tasks,
        confirm: (c: string) => (asked.push(c), confirm),
        restart: async (force: true) => void sent.push({ force }),
        open: (url: string) => void opened.push(url),
      },
    };
  };

  test("the Tasks a restart stops are every working one, a background process too", () => {
    expect(stoppingTasks(tasks).map((x) => x.title)).toEqual(["turn", "asks", "bg"]);
  });

  test("a declined restart sends nothing; the question names the background Task", async () => {
    const x = deps(false);
    expect(await pressRemedy("daemon-restart", x.d)).toBe("declined");
    expect(x.sent).toEqual([]);
    expect(x.asked[0]).toContain("bg");
    expect(x.asked[0]).not.toContain("done");
  });

  test("an accepted restart sends force once", async () => {
    const x = deps(true);
    expect(await pressRemedy("daemon-restart", x.d)).toBe("restarted");
    expect(x.sent).toEqual([{ force: true }]);
  });

  test("a rescue operation opens the page at its button, without asking or restarting", async () => {
    const x = deps(true);
    expect(await pressRemedy("rescue-tmp-clean", x.d)).toBe("opened");
    expect(x.opened).toEqual(["https://rescue.example/#do=tmp-clean"]);
    expect(x.asked).toEqual([]);
    expect(x.sent).toEqual([]);
    expect(await pressRemedy("rescue-restart", { ...x.d, rescuePage: null })).toBe("no-rescue");
  });
});
