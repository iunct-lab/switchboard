// test-reads: ops.config.json
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { main } from "./cli.ts";

const WORD = "quuxword";
let repo: string;
let prev: string;
let prevRepo: string | undefined;

const sh = (...cmd: string[]) => {
  const p = Bun.spawnSync(cmd, { cwd: repo, stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`${cmd.join(" ")}: ${p.stderr}`);
};
const write = (rel: string, body: string) => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true });
  writeFileSync(join(repo, rel), body);
};
const commit = () => {
  sh("git", "add", "-A");
  sh("git", "commit", "-qm", "c");
};
const config = (baseline: number) =>
  write("ops.config.json", JSON.stringify({ wordCheck: { wordsFile: "private/words.txt", baseline }, publicSync: { target: "example-org/app-public", include: ["src/", "README.md"], exclude: ["src/internal/"] } }));
/** Runs `word-check` in the repo: the exit code and what was printed. */
const run = async (...args: string[]) => {
  const lines: string[] = [];
  const code = await main(["word-check", ...args], undefined, (s) => lines.push(s), (s) => lines.push(s), undefined, { GH_REPO: "example-org/app" });
  return { code, text: lines.join("\n") };
};

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "word-check.test."));
  prev = process.cwd();
  prevRepo = process.env.GH_REPO;
  process.env.GH_REPO = "example-org/app";
  sh("git", "init", "-q", "-b", "main");
  sh("git", "config", "user.email", "dev@example.com");
  sh("git", "config", "user.name", "dev");
  write("README.md", "hello\n");
  write("src/a.ts", `// ${WORD} once\nexport const a = 1;\n`);
  write("src/internal/b.ts", `// ${WORD} in a file that stays private\n`);
  write("private/words.txt", `# words\n${WORD}\n`);
  process.chdir(repo);
});
afterEach(() => {
  process.chdir(prev);
  if (prevRepo === undefined) delete process.env.GH_REPO;
  else process.env.GH_REPO = prevRepo;
  rmSync(repo, { recursive: true, force: true });
});

test("no config: checks nothing and passes", async () => {
  commit();
  const r = await run();
  expect(r.code).toBe(0);
  expect(r.text).toContain("skipped");
});

test("a config without the words file (a fork, the public copy): checks nothing and passes", async () => {
  config(0);
  rmSync(join(repo, "private/words.txt"));
  commit();
  const r = await run();
  expect(r.code).toBe(0);
  expect(r.text).toContain("skipped");
});

test("at the baseline: passes; the hit in the left-out file is not counted", async () => {
  config(1);
  commit();
  const r = await run();
  expect(r.code).toBe(0);
  expect(r.text).toContain("found 1 = baseline");
});

test("a word in a public file over the baseline: exit 1 with the file and line", async () => {
  config(1);
  commit();
  write("src/a.ts", `// ${WORD} once\nexport const a = 1;\nconst b = "${WORD}";\n`);
  commit();
  const r = await run();
  expect(r.code).toBe(1);
  expect(r.text).toContain(`src/a.ts:3: ${WORD}`);
  expect(r.text).toContain("found 2, baseline 1");
});

test("a word in a path counts", async () => {
  config(1);
  write(`src/${WORD}.ts`, "export {};\n");
  commit();
  const r = await run();
  expect(r.code).toBe(1);
  expect(r.text).toContain(`src/${WORD}.ts: ${WORD}（名前）`);
});

test("fewer hits than the baseline: exit 0 and the way to lower it", async () => {
  config(3);
  commit();
  const r = await run();
  expect(r.code).toBe(0);
  expect(r.text).toContain('set "wordCheck.baseline" to 1 in ops.config.json');
});

test("only what is not committed yet is seen with --worktree", async () => {
  config(1);
  commit();
  write("src/a.ts", `// ${WORD} once\n// ${WORD} again\n`);
  expect((await run()).code).toBe(0);
  const r = await run("--worktree");
  expect(r.code).toBe(1);
  expect(r.text).toContain("found 2, baseline 1");
});

test("a malformed wordCheck is a failure to read (2)", async () => {
  write("ops.config.json", JSON.stringify({ wordCheck: { wordsFile: "private/words.txt" } }));
  commit();
  expect((await run()).code).toBe(2);
});

test("a published file marked export-ignore is still counted", async () => {
  config(1);
  write(".gitattributes", "src/b.ts export-ignore\n");
  write("src/b.ts", `// ${WORD}\n`);
  commit();
  const r = await run();
  expect(r.code).toBe(1);
  expect(r.text).toContain("src/b.ts:1: quuxword");
});

test("a published link is matched on its own text and never followed: one to a left-out file does not stop the check", async () => {
  config(1);
  symlinkSync("internal/b.ts", join(repo, "src/link.md"));
  commit();
  expect(await run()).toEqual({ code: 0, text: "word-check: ok (found 1 = baseline)" });
  // the link's own text holds the word: a hit on the link, not on what it points at
  symlinkSync(`internal/${WORD}`, join(repo, "src/other.md"));
  commit();
  const r = await run();
  expect(r.code).toBe(1);
  expect(r.text).toContain("src/other.md:1: quuxword");
});

test("a settings file that is not JSON, or a named one that is missing, fails instead of passing as skipped", async () => {
  write("ops.config.json", '{ "wordCheck": { "wordsFile": "private/words.txt", "baseline": 0 }, }');
  commit();
  expect((await run()).code).toBe(2);
  const lines: string[] = [];
  expect(await main(["--config", "nowhere.json", "word-check"], undefined, (l) => lines.push(l), (l) => lines.push(l), undefined, { GH_REPO: "example-org/app" })).toBe(2);
});

test("a words file that is a link out of the repository is refused", async () => {
  const outside = mkdtempSync(join(tmpdir(), "word-check.outside."));
  try {
    writeFileSync(join(outside, "w.txt"), `${WORD}\n`);
    config(1);
    rmSync(join(repo, "private/words.txt"));
    symlinkSync(join(outside, "w.txt"), join(repo, "private/words.txt"));
    commit();
    const r = await run();
    expect(r.code).toBe(2);
    expect(r.text).toContain("is not a file inside");
    // a link whose target is missing is not "no words file"
    rmSync(join(outside, "w.txt"));
    expect((await run()).code).toBe(2);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("--source reads the publication rules of that commit, and needs no repository name when nothing is rewritten", async () => {
  config(1);
  commit();
  // the working settings now publish the private folder too: the committed tree is still judged by its own rules
  write("ops.config.json", JSON.stringify({ wordCheck: { wordsFile: "private/words.txt", baseline: 1 }, publicSync: { target: "example-org/app-public", include: ["src/", "README.md"] } }));
  delete process.env.GH_REPO;
  const lines: string[] = [];
  expect(await main(["word-check", "--source", "HEAD"], undefined, (l) => lines.push(l), (l) => lines.push(l), undefined, {})).toBe(0);
  expect(lines.join("\n")).toBe("word-check: ok (found 1 = baseline)");
  expect((await run("--source", "HEAD", "--worktree")).code).toBe(2);
  expect((await run("--source", "--worktree")).code).toBe(2);
});

test("any occurrence in a text file is a hit (an identifier that holds the word, UTF-16 text); the digest of an integrity field and the bytes of an image are not", async () => {
  config(1);
  // a whole value (86 characters and ==) is left out, also where marks stand beside the word
  const value = (mid: string) => `sha512-${mid.padEnd(86, "A")}==`;
  write("src/lock.txt", `"${value(`Qm9vZ${WORD}x1c2`)}"\n"${value(`Qm9v+${WORD}/x1c2`)}"\n`);
  writeFileSync(join(repo, "src/icon.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, ...Buffer.from(` ${WORD} `), 0]));
  commit();
  expect(await run()).toEqual({ code: 0, text: "word-check: ok (found 1 = baseline)" });
  const Word = WORD[0]!.toUpperCase() + WORD.slice(1);
  write("src/c.ts", `const ${WORD}Listed = true;\nconst with${Word} = 1;\nconst ${WORD}2 = "ws_${WORD}";\n`);
  writeFileSync(join(repo, "src/le.txt"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`a\n${WORD}\n`, "utf16le")]));
  writeFileSync(join(repo, "src/be.txt"), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(`${WORD}\n`, "utf16le").swap16()]));
  // what only looks like one: a short run after the prefix is text, a value taken out joins nothing, an odd length is not UTF-16
  write("src/d.ts", `const a = "sha512-${WORD}Signer";\nconst b = "quux${value("x")}word";\n`);
  writeFileSync(join(repo, "src/odd.bin"), new Uint8Array([0xfe, 0xff, 0]));
  commit();
  const r = await run();
  expect(r.code).toBe(1);
  for (const hit of ["src/c.ts:1: quuxword", "src/c.ts:2: quuxword", "src/c.ts:3: quuxword", "src/le.txt:2: quuxword", "src/be.txt:1: quuxword"]) expect(r.text).toContain(hit);
  expect(r.text).toContain("src/d.ts:1: quuxword");
  expect(r.text).not.toContain("src/d.ts:2");
  expect(r.text).not.toContain("lock.txt");
  expect(r.text).not.toContain("icon.png");
});
