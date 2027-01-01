// test-reads: docs/design/schedule-samples.md ops-kit/src/secrets.ts
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ANSWER_ON_RECORD } from "../../../ops-kit/src/ask-line.ts";
import { findSecrets } from "../../../ops-kit/src/secrets.ts";
import { Db, SAMPLES_BEFORE_THE_LIST } from "./db.ts";
import { addSamples, ensureSecretScan, PROVISIONED_KEY, SAMPLE_TITLE_PREFIX, SAMPLES_DOC, SAMPLES_KEY, SCHEDULE_SAMPLES, type ScheduleSample } from "./scheduleSamples.ts";
import { Scheduler } from "./scheduler.ts";
import { TaskManager } from "./tasks/manager.ts";

let home: string;
let db: Db;
let scheduler: Scheduler;
let metaId: string;
const managers: TaskManager[] = [];
const newScheduler = () => {
  const tasks = new TaskManager(db, new Map(), () => undefined, { idleMs: 0 });
  managers.push(tasks);
  return new Scheduler(db, tasks);
};

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "sb-samples-"));
  db = new Db(join(home, "db.sqlite"));
  mkdirSync(join(home, "meta"));
  metaId = db.upsertWorkspace({ name: "meta", path: join(home, "meta"), kind: "meta" }).id;
  scheduler = newScheduler();
});
afterEach(async () => {
  for (const m of managers.splice(0)) await m.shutdown();
  db.close();
  rmSync(home, { recursive: true, force: true });
});

const ONE: ScheduleSample[] = [{ id: "one", title: "一つ目", cron: "0 9 1 * *", runner: "claude", prompt: "一つ目をしてください。" }];
const TWO: ScheduleSample[] = [...ONE, { id: "two", title: "二つ目", cron: "0 9 2 * *", runner: "codex", prompt: "二つ目をしてください。" }];

test("samples: each is added once to the workspace, disabled, as a prompt schedule with （サンプル） at the head of its title", () => {
  const added = addSamples(db, scheduler, metaId, TWO);
  expect(added.map((s) => ({ title: s.title, enabled: s.enabled, action: s.action, runner: s.runner, workspaceId: s.workspaceId, prompt: s.prompt, cron: s.cron }))).toEqual([
    { title: "（サンプル）一つ目", enabled: false, action: "prompt", runner: "claude", workspaceId: metaId, prompt: "一つ目をしてください。", cron: "0 9 1 * *" },
    { title: "（サンプル）二つ目", enabled: false, action: "prompt", runner: "codex", workspaceId: metaId, prompt: "二つ目をしてください。", cron: "0 9 2 * *" },
  ]);
  expect(db.getSetting<string[]>(SAMPLES_KEY, [])).toEqual(["one", "two"]);
  expect(addSamples(db, scheduler, metaId, TWO)).toEqual([]);
  expect(scheduler.list()).toHaveLength(2);
});

test("samples: one the person deleted is not put back, and a sample added to the list later is the only one the next call adds", () => {
  const [first] = addSamples(db, scheduler, metaId, ONE);
  scheduler.remove(first!.id);
  expect(addSamples(db, scheduler, metaId, ONE)).toEqual([]);
  expect(scheduler.list()).toHaveLength(0);
  expect(addSamples(db, scheduler, metaId, TWO).map((s) => s.title)).toEqual(["（サンプル）二つ目"]);
  expect(scheduler.list()).toHaveLength(1);
});

test("samples: one that cannot be added is not recorded, so the next call tries it again; the others are in", () => {
  const bad: ScheduleSample[] = [{ ...ONE[0]!, cron: "not a cron" }, TWO[1]!];
  expect(addSamples(db, scheduler, metaId, bad).map((s) => s.title)).toEqual(["（サンプル）二つ目"]);
  expect(db.getSetting<string[]>(SAMPLES_KEY, [])).toEqual(["two"]);
  expect(addSamples(db, scheduler, metaId, TWO).map((s) => s.title)).toEqual(["（サンプル）一つ目"]);
});

test("samples: the list is the monthly check and the thirteen general ones, with ids and titles of their own", () => {
  expect(SCHEDULE_SAMPLES.map((s) => s.title)).toEqual([
    "床・天井・壁の点検", "評価の週報", "レビュー指摘の傾向", "動向からの案", "依存の更新", "公開リポジトリへの同期",
    "止まった理由", "バックログの棚卸し", "定期実行の見直し", "ルーブリックの校正", "AWS の費用の週報", "確認中の PBI をまとめて確かめる",
    "全体像の生成", "入った変更の日報",
  ]);
  expect(new Set(SCHEDULE_SAMPLES.map((s) => s.id)).size).toBe(SCHEDULE_SAMPLES.length);
  const added = addSamples(db, scheduler, metaId);
  expect(added).toHaveLength(14);
  expect(added.every((s) => !s.enabled && s.title.startsWith(SAMPLE_TITLE_PREFIX) && s.action === "prompt")).toBe(true);
});

test("samples: the outline sample runs once a week, on Monday at 05:30, under the id it has always had", () => {
  const outline = SCHEDULE_SAMPLES.find((s) => s.id === "outline-daily");
  expect(outline?.cron).toBe("30 5 * * 1");
  const [added] = addSamples(db, scheduler, metaId, [outline!]);
  expect(added).toMatchObject({ title: "（サンプル）全体像の生成", cron: "30 5 * * 1" });
  expect(db.getSetting<string[]>(SAMPLES_KEY, [])).toEqual(["outline-daily"]);
});

test("samples: no prompt holds a value of one instance (workspace id, repository owner, port, home path) or a secret", () => {
  for (const s of SCHEDULE_SAMPLES) {
    expect(s.prompt).not.toMatch(/ws_[0-9a-f]|iunct-lab|47831|localhost|127\.0\.0\.1|~\/\.switchboard|\/home\//);
    expect(findSecrets(s.prompt)).toEqual([]);
    expect(s.prompt.length).toBeLessThan(500);
  }
});

test("samples: the section a prompt names is a heading of the samples' document, and so are the two common sections", () => {
  const doc = readFileSync(join(import.meta.dir, "../../..", SAMPLES_DOC), "utf8");
  const headings = new Set([...doc.matchAll(/^#{2,3} (.+)$/gm)].map((m) => m[1]!));
  const named = SCHEDULE_SAMPLES.filter((s) => s.section);
  expect(named).toHaveLength(13);
  for (const s of named) {
    expect(headings.has(s.section!)).toBe(true);
    expect(s.prompt).toContain(`「${s.section}」`);
    expect(s.prompt).toContain(SAMPLES_DOC);
  }
  for (const common of ["How a sample reads the instance", "Where a sample files its request"]) {
    expect(headings.has(common)).toBe(true);
    for (const s of named) expect(s.prompt).toContain(`「${common}」`);
  }
  expect(doc).not.toMatch(/ws_[0-9a-f]{6}|iunct-lab|47831/);
});

function sectionOf(doc: string, title: string): string {
  const start = doc.indexOf(`\n### ${title}\n`);
  expect(start).toBeGreaterThan(-1);
  const next = doc.slice(start + 1).search(/\n#{2,3} /);
  return doc.slice(start, next === -1 ? undefined : start + 1 + next);
}

test("samples: the backlog inventory first carries out the answered questions of earlier runs, leaves the ones it cannot read as an option, and reports both", () => {
  const doc = readFileSync(join(import.meta.dir, "../../..", SAMPLES_DOC), "utf8");
  const inventory = sectionOf(doc, "Backlog inventory");
  expect(inventory).not.toContain("does not close, merge or edit");
  const carry = inventory.indexOf("**Carry out the answers first**");
  expect(carry).toBeGreaterThan(-1);
  expect(carry).toBeLessThan(inventory.indexOf("**Read**"));
  for (const word of ["## 回答", "## 結果", "--state closed", "--remove-label needs-decision", "Priority", "止めた場所"]) expect(inventory).toContain(word);
  // Only the carry-out bullet: the Proposals bullet below also says "split again" and "draft answer".
  const carryOut = inventory.slice(carry, inventory.indexOf("**Read**"));
  for (const word of ["only when the answer reads as one of the question's option letters", "cannot be read as an option letter", "keep as is", "split again", "draft answer"]) expect(carryOut).toContain(word);
  // An answer to another question on the same Issue is not the inventory question's answer.
  for (const word of ["— 問い <time>", "the newest `## 判断待ち` before", "is not an answer to the inventory question"]) expect(carryOut).toContain(word);
  // Only an answer the app has on record is carried out; one that is only a comment on the service is reported.
  for (const word of [`（${ANSWER_ON_RECORD}）`, "（記録なし: 参考）", "it is not carried out, whatever it says", "not recorded by the app"]) expect(carryOut).toContain(word);
  const report = inventory.slice(inventory.indexOf("**Report**"));
  expect(report).toContain("answers carried out");
  expect(report).toContain("not carried out");
});

test("samples: the weekly eval report opens on the outcome conditions and the effect of the hands put in, and the three filing samples point to the one place that says how an already-handled cluster is left out", () => {
  const doc = readFileSync(join(import.meta.dir, "../../..", SAMPLES_DOC), "utf8");
  const section = (title: string): string => sectionOf(doc, title);
  const weekly = section("Weekly eval report");
  for (const word of ["成果の条件", "入れた手の効き目", "kernel-report", "--baseline", "byProcess"]) expect(weekly).toContain(word);
  expect(weekly.indexOf("成果の条件")).toBeLessThan(weekly.indexOf("入れた手の効き目"));
  expect(weekly.indexOf("入れた手の効き目")).toBeLessThan(weekly.indexOf("byProcess"));
  const common = doc.slice(doc.indexOf("\n## Where a sample files its request"), doc.indexOf("\n## Samples for one workspace"));
  expect(common).toContain("扱い中");
  // the search reads the stored records (bodies, close dates, sub-issue states), not a title-only `--search`
  for (const word of ["/api/backlog/records", "body", "closedAt", "subIssues"]) expect(common).toContain(word);
  const searching = ["Weekly eval report", "Why tasks stopped", "Ideas from upstream changes"];
  for (const title of searching) {
    const body = section(title);
    expect(body).toContain("扱い中");
    expect(body).toMatch(/[Ss]earch first, as "Where a sample files its request" says/);
  }
  // only those three leave out an already-handled cluster; the other samples' outlets are unchanged
  const others = [...doc.matchAll(/\n### (.+)\n/g)].map((m) => m[1]!).filter((t) => !searching.includes(t));
  expect(others.length).toBeGreaterThan(0);
  for (const title of others) expect(section(title)).not.toMatch(/[Ss]earch first|扱い中/);
});

test("samples: an unmet line with a provisional value is sorted by cause, and only a fix that is left gets a Task; the others ask the person", () => {
  const doc = readFileSync(join(import.meta.dir, "../../..", SAMPLES_DOC), "utf8");
  const section = sectionOf(doc, "Checking PBIs in one pass").replace(/\s+/g, " ");
  for (const words of [
    "when the line's pass value was provisional and the fix is not what is missing, asks the person",
    "a value with no mark that was set from an expected effect and whose grounds are neither on the line nor in the `決定ログ`",
    "before any Task is cut, read the records and sort the cause into the first of `値か数え方が合っていない`, `狙いは届いている` and `直しが残る` that fits, as that skill defines them",
    "Only `直しが残る` gets the repair Task above. For the other two cut no Task",
    "the options `直す`, `条件を直す` and `効果を認めて閉じる`, the line `**進め方**: 止めて待つ` and the label `needs-decision`",
    "The pass value, the aim of a line, and a way of counting that reads either way change only after the answer",
    "whose answer is not carried out yet is not asked about again",
    "`効果を認めて閉じる` turns the line into one confirmed by the answer (its post-merge mark comes off), ticked with the URL of the answer",
  ]) expect(section).toContain(words);
});

test("samples: a checked line that counts records is read row by row, and an obvious counting error is corrected without asking", () => {
  const doc = readFileSync(join(import.meta.dir, "../../..", SAMPLES_DOC), "utf8");
  const section = sectionOf(doc, "Checking PBIs in one pass").replace(/\s+/g, " ");
  for (const words of [
    "read the rows it counts, not only the number, before deciding that the line is met or unmet",
    "`明らかな誤り` in the `issue-workflow` skill; every line that counts records, provisional or not",
    "what happened before the period, what the line or the PBI says is not a target, or something other than what the line says",
    "without changing the pass value or the aim of the line",
    "Do not ask",
    "the numbers from before and after the change under both the old and the new counting (four numbers) in the `決定ログ`",
    "check the corrected line again, and say so in `## 確認の結果` and in the report",
    "**A correction that is not one to make without asking** (a way of counting that reads either way, so not clearly one of those three errors, or a correction that would change the pass value or the aim of the line; met or not, provisional or not): do not tick the line and cut no Task. Ask with the same `## 判断待ち`",
  ]) expect(section).toContain(words);
  expect(section).not.toContain("The value and the way it is counted change only after the answer");
});

test("samples: a proposal that moves work in time shows the tokens per hour before and after", () => {
  const doc = readFileSync(join(import.meta.dir, "../../..", SAMPLES_DOC), "utf8");
  const common = doc.slice(doc.indexOf("\n## Where a sample files its request"), doc.indexOf("\n## Samples for one workspace"));
  for (const word of ["before and after", "FROM ledger", "what else"]) expect(common).toContain(word);
});

test("samples: the daily report of changes covers every change once, marks a drawn screen as drawn, and writes nothing", () => {
  const doc = readFileSync(join(import.meta.dir, "../../..", SAMPLES_DOC), "utf8");
  const section = sectionOf(doc, "Daily report of changes").replace(/\s+/g, " ");
  // the three reads of the window, every number once, the drawn screen's mark, the empty day, and no write
  for (const word of ["closedAt", "merged_at", "git log --first-parent", "exactly once", "略図（撮った画面ではない）", "変更なし", "files no request", "changes no Issue, pull request, schedule or file of a repository"]) expect(section).toContain(word);
});

test("samples: an instance from before the list (the old flag in its settings) is recorded as holding every sample of that time, and gets none", () => {
  db.setSetting("uiLayers.seeded", true);
  const file = join(home, "db.sqlite");
  db.close();
  db = new Db(file); // the migration reads the flag and leaves it: a release rolled back to would seed the monthly check again without it
  expect(db.getSetting<unknown>("uiLayers.seeded", null)).toBe(true);
  expect(db.getSetting<string[]>(SAMPLES_KEY, [])).toEqual([...SAMPLES_BEFORE_THE_LIST]);
  expect(SAMPLES_BEFORE_THE_LIST).toEqual(SCHEDULE_SAMPLES.slice(0, SAMPLES_BEFORE_THE_LIST.length).map((s) => s.id));
  scheduler = newScheduler();
  expect(addSamples(db, scheduler, metaId, SCHEDULE_SAMPLES.slice(0, SAMPLES_BEFORE_THE_LIST.length))).toEqual([]);
  // a sample the list gets later goes in here as on any instance; a second open changes nothing
  expect(addSamples(db, scheduler, metaId, [...SCHEDULE_SAMPLES.slice(0, SAMPLES_BEFORE_THE_LIST.length), ...ONE]).map((s) => s.title)).toEqual(["（サンプル）一つ目"]);
  db.close();
  db = new Db(file);
  expect(db.getSetting<string[]>(SAMPLES_KEY, [])).toEqual([...SAMPLES_BEFORE_THE_LIST, "one"]);
  expect(db.getSetting<unknown>("uiLayers.seeded", null)).toBe(true);
});

/** Makes the first `setSetting` of `key` (the first whose value `when` takes) throw, as a disk error at the record would. */
function failRecordOnce(key: string, when: (v: unknown) => boolean = () => true) {
  const real = db.setSetting.bind(db);
  let thrown = false;
  db.setSetting = (k: string, v: unknown) => {
    if (k === key && !thrown && when(v)) {
      thrown = true;
      throw new Error("disk I/O error");
    }
    return real(k, v);
  };
}

test("addSamples: a failure to record a sample's id leaves no row, and the next call adds each sample once", () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    failRecordOnce(SAMPLES_KEY);
    expect(addSamples(db, scheduler, metaId, ONE)).toEqual([]);
  } finally {
    console.warn = warn;
  }
  expect(scheduler.list()).toHaveLength(0);
  expect(db.getSetting<string[]>(SAMPLES_KEY, [])).toEqual([]);
  expect(addSamples(db, scheduler, metaId, TWO).map((s) => s.title)).toEqual(["（サンプル）一つ目", "（サンプル）二つ目"]);
  expect(addSamples(db, scheduler, metaId, TWO)).toEqual([]);
  expect(scheduler.list()).toHaveLength(2);
});

test("addSamples: a sample in the middle that fails at its write takes only itself back; the ones before and after it are committed", () => {
  const three: ScheduleSample[] = [...TWO, { id: "three", title: "三つ目", cron: "0 9 3 * *", runner: "claude", prompt: "三つ目をしてください。" }];
  const warn = console.warn;
  console.warn = () => {};
  try {
    failRecordOnce(SAMPLES_KEY, (v) => (v as string[]).includes("two"));
    expect(addSamples(db, scheduler, metaId, three).map((s) => s.title)).toEqual(["（サンプル）一つ目", "（サンプル）三つ目"]);
  } finally {
    console.warn = warn;
  }
  db.close();
  db = new Db(join(home, "db.sqlite"));
  expect(db.listSchedules().map((s) => s.title).sort()).toEqual(["（サンプル）一つ目", "（サンプル）三つ目"]);
  expect(db.getSetting<string[]>(SAMPLES_KEY, [])).toEqual(["one", "three"]);
});

test("addSamples: when SQLite takes the whole transaction back (a full disk), the start goes on with what is stored, and the next call adds the rest", () => {
  const real = db.setSetting.bind(db);
  let full = true;
  db.setSetting = (k: string, v: unknown) => {
    if (full && k === SAMPLES_KEY && (v as string[]).includes("two")) {
      full = false;
      db.sqlite.run("ROLLBACK"); // what SQLite does by itself on a full disk, savepoints included
      throw new Error("database or disk is full");
    }
    return real(k, v);
  };
  const warn = console.warn;
  const warned: string[] = [];
  console.warn = (m: string) => warned.push(m);
  try {
    expect(addSamples(db, scheduler, metaId, TWO)).toEqual([]);
  } finally {
    console.warn = warn;
  }
  expect(warned.join("\n")).toContain("disk is full");
  expect(scheduler.list()).toHaveLength(0);
  expect(addSamples(db, scheduler, metaId, TWO).map((s) => s.title)).toEqual(["（サンプル）一つ目", "（サンプル）二つ目"]);
});

test("ensureSecretScan: a failure to record leaves no row, and the next call adds one scan and records it", () => {
  const warn = console.warn;
  console.warn = () => {};
  try {
    failRecordOnce(PROVISIONED_KEY);
    expect(ensureSecretScan(db, scheduler, metaId)).toBeNull();
  } finally {
    console.warn = warn;
  }
  expect(scheduler.list()).toHaveLength(0);
  expect(db.getSetting<string[]>(PROVISIONED_KEY, [])).toEqual([]);
  expect(ensureSecretScan(db, scheduler, metaId)?.action).toBe("secret-scan");
  expect(db.getSetting<string[]>(PROVISIONED_KEY, [])).toEqual(["secret-scan"]);
  expect(ensureSecretScan(db, scheduler, metaId)).toBeNull();
  expect(scheduler.list().filter((s) => s.action === "secret-scan")).toHaveLength(1);
});
