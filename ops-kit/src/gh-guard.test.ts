// test-reads: ops-kit/bin/gh
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { backlogWrite, bodiesOf, GUARD_MARK, mergeWrite, realCommand, writeTargetOf, mergeHeadOf, plainMergeOf } from "./gh-guard.ts";

const GUARD = join(import.meta.dir, "../bin/gh");
const code = ["QWJK", "ZRTP"].join("-");
const secret = `承認をお願いします: https://d.example/?user_code=${code}`;
let dir: string;
let log: string;
let awsConfig: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "ops-kit.gh-guard."));
  log = join(dir, "called.json");
  // a made-up AWS config, so that the host's own is never read
  awsConfig = join(dir, "aws-config");
  writeFileSync(awsConfig, "[default]\n[profile x-admin]\n[sso-session y-session]\n");
  // the gh behind the guard: records what it was given and answers with its own exit code
  writeFileSync(join(dir, "gh"), `#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), stdin: await Bun.stdin.text() }));\nconsole.log("from gh");\nprocess.exit(3);\n`);
  chmodSync(join(dir, "gh"), 0o755);
});
afterAll(() => rmSync(dir, { recursive: true }));

// outside the app's Task unless `env` says otherwise: a Task running these tests has BACKLOG_URL
function run(argv: string[], stdin = "", awsConfigFile = awsConfig, env: Record<string, string | undefined> = { BACKLOG_URL: undefined }) {
  if (existsSync(log)) rmSync(log);
  // cwd: a directory with no ops.config.json above it, so that this checkout's publicSync plays no part
  const p = Bun.spawnSync([GUARD, ...argv], { cwd: dir, env: { ...process.env, ...env, AWS_CONFIG_FILE: awsConfigFile, PATH: `${dirname(GUARD)}:${dir}:${process.env.PATH}` }, stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString(), called: existsSync(log) ? (JSON.parse(readFileSync(log, "utf8")) as { argv: string[]; stdin: string }) : null };
}

describe("ops-kit/bin/gh", () => {
  test("the stop for a value names one way to get an approval: device-auth where the app gave its address, the conversation otherwise", () => {
    const argv = ["issue", "comment", "1", "--body", secret];
    const withUrl = run(argv, "", awsConfig, { BACKLOG_URL: undefined, DEVICE_AUTH_URL: "http://127.0.0.1:1/device-auth" });
    expect(withUrl.code).toBe(1);
    expect(withUrl.err).toContain("device-auth -- <command> で動かします");
    expect(withUrl.err).not.toContain("Task の会話で聞いて");
    expect(withUrl.err).not.toContain("DEVICE_AUTH_URL");
    const without = run(argv, "", awsConfig, { BACKLOG_URL: undefined, DEVICE_AUTH_URL: undefined });
    expect(without.code).toBe(1);
    expect(without.err).toContain("値を出さずに Task の会話で聞いて止めます");
    expect(without.err).not.toContain("device-auth");
  });

  test("a write whose text holds a value stops before gh: exit 1, the kind and the line, never the value", () => {
    const file = join(dir, "body.md");
    writeFileSync(file, `## 判断待ち\n${secret}\n`);
    const writes = [
      ["issue", "comment", "1", "-R", "o/r", "--body", secret],
      ["issue", "comment", "1", `--body=${secret}`],
      ["issue", "create", "-t", `コード ${code}`, "-b", "本文"],
      ["issue", "edit", "1", "--body-file", file],
      ["pr", "create", "--title", "題", "-F", file],
      ["pr", "comment", "1", "-b", secret],
      ["pr", "edit", "1", "-F", file],
      ["pr", "review", "1", "--comment", "-b", secret],
      ["api", "repos/o/r/issues/1/comments", "-f", `body=${secret}`],
      ["api", "repos/o/r/issues/1/comments", "-F", `body=@${file}`],
      ["api", "-X", "PATCH", "repos/o/r/issues/comments/1", "--input", file],
    ];
    for (const argv of writes) {
      const r = run(argv);
      expect({ argv, code: r.code, called: r.called }).toEqual({ argv, code: 1, called: null });
      expect(r.err).toMatch(/approval-url|device-code/);
      expect(r.err + r.out).not.toContain("QWJK");
    }
    const body = "A".repeat(40);
    for (const [kind, value] of [
      ["anthropic-token", `${"sk"}-ant-oat01-${body}`],
      ["openai-key", `${"sk"}-proj-${body}${"T3Blbk"}FJ${body}`],
    ] as const) {
      const r = run(["issue", "comment", "1", "--body", `一行目\n${value}`]);
      expect({ kind, code: r.code, called: r.called }).toEqual({ kind, code: 1, called: null });
      expect(r.err).toContain(`${kind}、2 行目`);
      expect(r.err + r.out).not.toContain(body);
    }
  }, 30_000); // time assumption (a flake): 13 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  test("a name of the host's AWS config stops a write, by kind and line only; without the name it passes", () => {
    const file = join(dir, "named.md");
    writeFileSync(file, "一行目\naws sso login --profile x-admin\n");
    for (const argv of [["issue", "comment", "1", "--body", "セッション y-session"], ["issue", "comment", "1", "--body-file", file]]) {
      const r = run(argv);
      expect({ argv, code: r.code, called: r.called }).toEqual({ argv, code: 1, called: null });
      expect(r.err).toContain("aws-profile");
      expect(r.err + r.out).not.toMatch(/x-admin|y-session/);
    }
    expect(run(["issue", "comment", "1", "--body-file", file]).err).toContain("aws-profile、2 行目");
    expect(run(["issue", "comment", "1", "--body", "名前の無い本文"])).toMatchObject({ code: 3, called: { argv: ["issue", "comment", "1", "--body", "名前の無い本文"] } });
    // a host without the config does not know the name
    expect(run(["issue", "comment", "1", "--body", "セッション y-session"], "", join(dir, "none"))).toMatchObject({ code: 3 });
  });

  test("an account id of the host's AWS config stops a write written bare, by kind only; without the config it passes", () => {
    const id = ["8642", "9753", "1086"].join("");
    const config = join(dir, "aws-config-account");
    writeFileSync(config, `[profile x-admin]\nsso_account_id = ${id}\n`);
    const r = run(["issue", "comment", "1", "--body", `メモ ${id}`], "", config);
    expect(r).toMatchObject({ code: 1, called: null });
    expect(r.err).toContain("account-id");
    expect(r.err + r.out).not.toContain(id);
    expect(run(["issue", "comment", "1", "--body", `メモ ${id}`])).toMatchObject({ code: 3 });
  });

  test("the standard input is read as the text too", () => {
    for (const argv of [["issue", "comment", "1", "--body-file", "-"], ["api", "graphql", "--input", "-"], ["api", "x", "-F", "body=@-"]]) {
      expect(run(argv, secret)).toMatchObject({ code: 1, called: null });
    }
  });

  test("a review that `ops-kit pr post-review` sends stops before gh when a comment holds a value, from a file and from the standard input", () => {
    const review = (body: string) => JSON.stringify({ commit_id: "abc", event: "COMMENT", body: "[claude] review の指摘 1 件", comments: [{ path: "a.ts", line: 3, side: "RIGHT", body }] });
    const path = "repos/{owner}/{repo}/pulls/7/reviews";
    const file = join(dir, "review.json");
    writeFileSync(file, review(`[claude] - [nit] \`a.ts:3\` ${secret}`));
    for (const [argv, stdin] of [[["api", path, "--include", "--method", "POST", "--input", file], ""], [["api", path, "--include", "--method", "POST", "--input", "-"], review(`[claude] ${secret}`)]] as const) {
      const r = run([...argv], stdin);
      expect({ code: r.code, called: r.called }).toEqual({ code: 1, called: null });
      expect(r.err + r.out).not.toContain("QWJK");
    }
    writeFileSync(file, review("[claude] - [nit] `a.ts:3` fine"));
    expect(run(["api", path, "--include", "--method", "POST", "--input", file]).code).toBe(3);
  });

  test("the replies that `ops-kit pr reply-threads` sends stop before gh when a reply variable holds a value; the bodies are read from the variables of the request", () => {
    const request = (reply: string) => JSON.stringify({
      query: "mutation($t0:ID!,$b0:String!){ r0: addPullRequestReviewThreadReply(input:{ pullRequestReviewThreadId: $t0, body: $b0 }){ comment{ databaseId } } s0: resolveReviewThread(input:{ threadId: $t0 }){ thread{ isResolved } } }",
      variables: { t0: "PRRT_x", b0: reply },
    });
    const argv = ["api", "graphql", "--include", "--input", "-"];
    const r = run(argv, request(`修正: ${secret}`));
    expect({ code: r.code, called: r.called }).toEqual({ code: 1, called: null });
    expect(r.err + r.out).not.toContain("QWJK");
    expect(bodiesOf(argv, () => request(`修正: ${secret}`), true)?.some((b) => b.text.includes("user_code"))).toBe(true);
    const fine = run(argv, request("修正: abc1234"));
    expect({ code: fine.code, stdin: fine.called?.stdin }).toEqual({ code: 3, stdin: request("修正: abc1234") });
  });

  test("a write without a value, and a read, reach gh unchanged: arguments, standard input, exit code, output", () => {
    const file = join(dir, "fine.md");
    writeFileSync(file, "着手: 枝 `sb/1-x`\n承認 URL `?user_code=…` は書かない\n");
    for (const argv of [["issue", "comment", "1", "-R", "o/r", "--body-file", file], ["issue", "view", "1", "--json", "body"], ["pr", "list"], ["api", "repos/o/r/issues/1"], ["stack", "submit", "--auto"], ["issue", "comment", "1"]]) {
      expect({ argv, r: run(argv) }).toEqual({ argv, r: { code: 3, out: "from gh\n", err: "", called: { argv, stdin: "" } } });
    }
    const piped = "レビュー: codex 2 件\n";
    expect(run(["pr", "comment", "1", "--body-file", "-"], piped)).toMatchObject({ code: 3, called: { argv: ["pr", "comment", "1", "--body-file", "-"], stdin: piped } });
    // a read that names a value on its command line is not a write
    expect(run(["issue", "list", "--search", `コード ${code}`]).code).toBe(3);
    // a body file that is not there: gh says so
    expect(run(["issue", "comment", "1", "--body-file", join(dir, "none.md")]).code).toBe(3);
  }, 30_000); // time assumption (a flake): 9 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  test("close merge release gist: the closing comment, the merge body and subject, the release title and notes stop before gh", () => {
    const file = join(dir, "notes.md");
    writeFileSync(file, `## 変更\n${secret}\n`);
    const writes: [string[], string?][] = [];
    for (const close of [["issue", "close", "1"], ["pr", "close", "1"]]) {
      writes.push([[...close, "--comment", secret]], [[...close, `--comment=${secret}`]], [[...close, "-c", secret]], [[...close, `-c${secret}`]]);
    }
    writes.push(
      [["pr", "close", "1", "-dc", secret]],
      [["pr", "merge", "1", "-sb", secret]],
      [["pr", "merge", "1", "-F", file]],
      [["pr", "merge", "1", "-F", "-"], secret],
      [["pr", "merge", "1", "-t", `コード ${code}`]],
      [["release", "create", "v1", "-n", secret]],
      [["release", "new", "v1", "--notes-file", file]],
      [["release", "create", "v1", "-dp", "-F", "-"], secret],
      [["release", "edit", "v1", "-t", `コード ${code}`]],
      [["release", "edit", "v1", "--tag", "v2", "--notes", secret]],
      [["issue", "--body", "close", "create", "--title", secret]],
      [["pr", "-R", "o/r", "--body", "close", "merge", "1", "--subject", secret]],
    );
    for (const [argv, stdin] of writes) {
      const r = run(argv, stdin);
      expect({ argv, code: r.code, called: r.called }).toEqual({ argv, code: 1, called: null });
      expect(r.err + r.out).not.toContain("QWJK");
    }
  }, 30_000); // time assumption (a flake): 20 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  test("close merge release gist: without a value the command reaches gh unchanged", () => {
    const piped = "マージ: 2 件の Task\n";
    for (const [argv, stdin] of [
      [["pr", "close", "1", "-d", "-c", "ok"], ""],
      [["issue", "close", "1", "-r", "not planned"], ""],
      [["issue", "close", "1", "--duplicate-of", "2", "-c", "重複"], ""],
      [["pr", "merge", "1", "-F", "-"], piped],
      [["pr", "merge", "1", "--rebase", "--match-head-commit", "abc", "-t", "題"], ""],
      [["release", "create", "v1", "--notes-start-tag", "v0", "-n", "ok"], ""],
      [["release", "edit", "v1", "--draft=false", "-F", "-"], piped],
    ] as [string[], string][]) {
      expect({ argv, r: run(argv, stdin) }).toEqual({ argv, r: { code: 3, out: "from gh\n", err: "", called: { argv, stdin } } });
    }
  });

  test("close merge release gist: gist files, a piped standard input and the description stop before gh", () => {
    const gists = join(dir, "gists");
    mkdirSync(gists, { recursive: true });
    const bad = join(gists, "bad.md");
    mkdirSync(join(dir, "hidden"), { recursive: true });
    writeFileSync(join(dir, "hidden", ".note.md"), `${secret}\n`);
    const ok = join(dir, "ok.txt");
    writeFileSync(bad, `メモ\n${secret}\n`);
    writeFileSync(ok, "hello\n");
    for (const [argv, stdin] of [
      [["gist", "create", bad], ""],
      [["gist", "create", "-p", ok, bad], ""],
      [["gist", "new", "-"], secret],
      [["gist", "create"], secret],
      [["gist", "create", "-f", "x.md"], secret],
      [["gist", "create", join(gists, "*.md")], ""],
      [["gist", "create", join(dir, "hidden", "*.md")], ""],
      [["gist", "create", ok, "-d", secret], ""],
      [["gist", "edit", "abc", bad], ""],
      [["gist", "edit", "abc", "--add", bad], ""],
      [["gist", "edit", "abc", "-d", secret], ""],
    ] as [string[], string][]) {
      const r = run(argv, stdin);
      expect({ argv, code: r.code, called: r.called }).toEqual({ argv, code: 1, called: null });
      expect(r.err + r.out).not.toContain("QWJK");
    }
  }, 30_000); // time assumption (a flake): 11 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  test("close merge release gist: a gist without a value reaches gh unchanged", () => {
    const ok = join(dir, "ok.txt");
    writeFileSync(ok, "hello\n");
    for (const [argv, stdin] of [
      [["gist", "create", ok, "-d", "ok"], ""],
      [["gist", "create"], "print('hi')\n"],
      [["gist", "edit", "abc", "-f", "hello.py", ok], ""],
    ] as [string[], string][]) {
      expect({ argv, r: run(argv, stdin) }).toEqual({ argv, r: { code: 3, out: "from gh\n", err: "", called: { argv, stdin } } });
    }
  });

  test("no gh behind the guard: exit 127", () => {
    const p = Bun.spawnSync([process.execPath, GUARD, "issue", "list"], { env: { PATH: dirname(GUARD) }, stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(127);
  });
});

describe("backlog: in the app's Task an Issue of the workspace is not written with gh", () => {
  const task = { BACKLOG_URL: "http://127.0.0.1:1/api/backlog", GH_REPO: "acme/app" };

  test("an Issue write of the workspace stops before gh: exit 1, and the ops-kit backlog command to use", () => {
    for (const [argv, instead] of [
      [["issue", "edit", "5", "--body", "x"], "edit"],
      [["issue", "comment", "5", "-R", "acme/app", "--body", "x"], "comment"],
      [["issue", "close", "5", "--repo=ACME/App"], "edit --state closed"],
      [["issue", "reopen", "https://github.com/acme/app/issues/5"], "edit --state open"],
      [["issue", "-R", "github.com/acme/app", "create", "-t", "t", "-b", "b"], "create"],
      [["-R", "acme/app", "issue", "edit", "5", "--body", "x"], "edit"],
    ] as const) {
      const r = run([...argv], "", awsConfig, task);
      expect([argv, r.code, r.called]).toEqual([argv, 1, null]);
      expect(r.err).toContain(`acme/app のバックログ（Issue・コメント・ラベル・Project）に直接書きません。ops-kit backlog ${instead} を使ってください`);
    }
  });

  test("another repository's Issue, a pull request, a read and gh api reach gh", () => {
    for (const argv of [
      ["issue", "comment", "5", "-R", "acme/public", "--body", "x"],
      ["issue", "close", "https://github.com/acme/public/issues/5", "--reason", "completed"],
      ["issue", "edit", "--add-label", "bug", "https://github.com/acme/public/issues/5"],
      ["issue", "close", "--", "https://github.com/acme/public/issues/5"],
      ["-R", "acme/public", "issue", "comment", "5", "--body", "x"],
      ["pr", "comment", "5", "--body", "x"],
      ["issue", "view", "5"],
    ]) expect([argv, run(argv, "", awsConfig, task).called?.argv]).toEqual([argv, argv]);
  }, 30_000); // time assumption (a flake): 7 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  test("a body that is the URL of another repository's Issue does not name the repository written to", () => {
    expect(run(["issue", "comment", "5", "--body", "https://github.com/acme/public/issues/9"], "", awsConfig, task)).toMatchObject({ code: 1, called: null });
    expect(backlogWrite(["issue", "comment", "5", "-b", "-Racme/public"])).toEqual({ instead: "ops-kit backlog comment", repo: null });
    expect(backlogWrite(["issue", "edit", "5", "--add-label", "https://github.com/acme/public/issues/9"])).toEqual({ instead: "ops-kit backlog edit", repo: null });
  });

  test("without GH_REPO the workspace is the checkout's origin, as ops-kit backlog reads it", () => {
    const repo = mkdtempSync(join(tmpdir(), "ops-kit.gh-guard.origin."));
    try {
      Bun.spawnSync(["git", "init", "-q", repo]);
      Bun.spawnSync(["git", "-C", repo, "remote", "add", "origin", "https://github.com/acme/app.git"]);
      const at = (argv: string[]) => Bun.spawnSync([GUARD, ...argv], { cwd: repo, env: { ...process.env, BACKLOG_URL: task.BACKLOG_URL, GH_REPO: undefined, AWS_CONFIG_FILE: awsConfig, PATH: `${dirname(GUARD)}:${dir}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
      const stopped = at(["issue", "comment", "5", "--body", "x"]);
      expect([stopped.exitCode, stopped.stderr.toString()]).toEqual([1, expect.stringContaining("acme/app のバックログ（Issue・コメント・ラベル・Project）に直接書きません")]);
      expect(at(["issue", "comment", "5", "-R", "acme/public", "--body", "x"]).exitCode).toBe(3);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("without BACKLOG_URL an Issue write reaches gh as before", () => {
    expect(run(["issue", "edit", "5", "--body", "x"], "", awsConfig, { BACKLOG_URL: undefined, GH_REPO: "acme/app" }).called?.argv).toEqual(["issue", "edit", "5", "--body", "x"]);
  });

  describe("whatever form the write takes", () => {
    const file = (name: string, text: string) => {
      const path = join(dir, name);
      writeFileSync(path, text);
      return path;
    };
    // each write of the backlog, and the ops-kit command the stop names
    const stops = (): Array<[string[], string]> => [
      [["api", "repos/acme/app/issues", "-f", "title=t"], "ops-kit backlog create"],
      [["api", "-X", "PATCH", "repos/acme/app/issues/5", "-f", "state=closed"], "ops-kit backlog edit"],
      [["api", "repos/acme/app/issues/5/comments", "-f", "body=x"], "ops-kit backlog comment"],
      [["api", "-X", "DELETE", "repos/acme/app/issues/comments/9"], "ops-kit backlog comment（コメントの編集・削除は無いので"],
      [["api", "-X", "POST", "repos/acme/app/issues/5/labels", "-f", "labels[]=bug"], "ops-kit backlog edit --add-label / --remove-label"],
      [["api", "-X", "DELETE", "repos/acme/app/issues/5/labels/bug"], "ops-kit backlog edit --add-label / --remove-label"],
      [["api", "repos/acme/app/labels", "-f", "name=x"], "ops-kit sync-labels"],
      [["api", "--method=patch", "/repos/acme/app/issues/5", "--input", file("patch.json", '{"body":"x"}')], "ops-kit backlog edit"],
      [["api", "-X", "POST", "repos/{owner}/{repo}/issues/5/comments", "-f", "body=x"], "ops-kit backlog comment"],
      [["api", "graphql", "-f", 'query=mutation{addProjectV2ItemById(input:{projectId:"P",contentId:"I"}){item{id}}}'], "ops-kit backlog set / triage"],
      [["api", "graphql", "-f", "query=mutation($p:ID!){updateProjectV2ItemFieldValue(input:{projectId:$p}){clientMutationId}}", "-f", "p=P"], "ops-kit backlog set / triage"],
      [["api", "graphql", "-f", 'query=mutation { addSubIssue(input:{issueId:"A",subIssueId:"B"}) { issue { id } } }'], "ops-kit backlog edit --parent / --no-parent"],
      [["api", "graphql", "--input", file("mutation.json", JSON.stringify({ query: 'mutation { addComment(input:{subjectId:"I",body:"x"}) { clientMutationId } }' }))], "ops-kit backlog comment"],
      [["project", "item-edit", "--id", "x", "--project-id", "y", "--field-id", "z", "--text", "v"], "ops-kit backlog set / triage"],
      [["project", "item-add", "1", "--owner", "acme", "--url", "https://github.com/acme/app/issues/5"], "ops-kit backlog set / triage"],
      [["project", "item-delete", "1", "--owner", "acme", "--id", "x"], "ops-kit backlog set / triage"],
      [["api", "-X", "POST", "repos/acme/app/issues/5/sub_issues", "-F", "sub_issue_id=1"], "ops-kit backlog edit --parent / --no-parent"],
      [["api", "-X", "POST", "repos/:owner/:repo/issues/5/comments", "-f", "body=x"], "ops-kit backlog comment"],
      // a label's definition, in every form
      [["label", "create", "x", "--color", "fff"], "ops-kit sync-labels"],
      [["label", "edit", "x", "--name", "y", "-R", "acme/app"], "ops-kit sync-labels"],
      [["label", "delete", "x", "--yes"], "ops-kit sync-labels"],
      [["label", "clone", "acme/public", "--repo", "acme/app"], "ops-kit sync-labels"],
      [["api", "graphql", "-f", 'query=mutation{createLabel(input:{repositoryId:"R",name:"x",color:"fff"}){label{id}}}'], "ops-kit sync-labels"],
      [["api", "graphql", "-f", 'query=mutation{updateLabel(input:{id:"L",name:"y"}){label{id}}}'], "ops-kit sync-labels"],
      [["api", "graphql", "-f", 'query=mutation{deleteLabel(input:{id:"L"}){clientMutationId}}'], "ops-kit sync-labels"],
    ];
    // deleting or moving an Issue, which ops-kit backlog has no command for, in every form
    const removals = (): string[][] => [
      ["issue", "delete", "5", "--yes"],
      ["issue", "delete", "https://github.com/acme/app/issues/5", "--yes"],
      ["issue", "transfer", "5", "acme/public"],
      ["issue", "transfer", "https://github.com/acme/app/issues/5", "acme/public"],
      ["api", "-X", "POST", "repos/acme/app/issues/5/transfer", "-f", "new_owner=acme"],
      ["api", "graphql", "-f", 'query=mutation{transferIssue(input:{issueId:"I",repositoryId:"R"}){issue{id}}}'],
      ["api", "graphql", "-f", 'query=mutation{deleteIssue(input:{issueId:"I"}){clientMutationId}}'],
    ];

    test("gh api's REST, a graphql mutation and gh project item-* on the workspace stop before gh, with the command to use and the one-time way out", () => {
      for (const [argv, instead] of stops()) {
        const r = run(argv, "", awsConfig, task);
        expect([argv, r.code, r.called]).toEqual([argv, 1, null]);
        expect(r.err).toContain("acme/app のバックログ（Issue・コメント・ラベル・Project）に直接書きません。");
        expect(r.err).toContain(instead);
        expect(r.err).toContain("その 1 回だけ env -u BACKLOG_URL gh … で書けます");
        expect(r.err).not.toContain("で書いてよい");
      }
    }, 30_000); // time assumption (a flake): 25 guard processes in turn, over the 5 s default under load (5013 ms failed; docs/design/perf.md "Test flakiness")

    test("deleting or moving an Issue stops before gh, and says the write is to be made with env -u BACKLOG_URL gh, without the broken-only way out", () => {
      for (const argv of removals()) {
        const r = run(argv, "", awsConfig, task);
        expect([argv, r.code, r.called]).toEqual([argv, 1, null]);
        expect(r.err).toContain("acme/app のバックログ（Issue・コメント・ラベル・Project）に直接書きません。");
        expect(r.err).toContain("その操作は ops-kit backlog に無いので、env -u BACKLOG_URL gh … で書いてよい");
        expect([argv, r.err.includes("壊れている")]).toEqual([argv, false]);
      }
    });

    test("locking and pinning an Issue reach gh in every form (the app does not sync them)", () => {
      for (const argv of [
        ["issue", "lock", "5", "--reason", "resolved"],
        ["issue", "unlock", "5"],
        ["issue", "pin", "5"],
        ["issue", "unpin", "https://github.com/acme/app/issues/5"],
        ["api", "-X", "PUT", "repos/acme/app/issues/5/lock", "-f", "lock_reason=resolved"],
        ["api", "-X", "DELETE", "repos/acme/app/issues/5/lock"],
        ["api", "graphql", "-f", 'query=mutation{lockLockable(input:{lockableId:"I"}){clientMutationId}}'],
        ["api", "graphql", "-f", 'query=mutation{unlockLockable(input:{lockableId:"I"}){clientMutationId}}'],
        ["api", "graphql", "-f", 'query=mutation{pinIssue(input:{issueId:"I"}){issue{id}}}'],
        ["api", "graphql", "-f", 'query=mutation{unpinIssue(input:{issueId:"I"}){issue{id}}}'],
      ]) expect([argv, run(argv, "", awsConfig, task).called?.argv]).toEqual([argv, argv]);
    }, 30_000); // time assumption (a flake): 10 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

    test("the repository of a removal is the Issue's, and of a label's definition only -R / --repo", () => {
      expect(backlogWrite(["issue", "transfer", "5", "https://github.com/acme/public/issues/1"])?.repo).toBeNull();
      expect(backlogWrite(["issue", "transfer", "https://github.com/acme/app/issues/5", "acme/public"])?.repo).toBe("acme/app");
      expect(backlogWrite(["label", "clone", "acme/app"])).toEqual({ instead: expect.stringContaining("ops-kit sync-labels"), repo: null });
      // a label's description that starts with -R names no repository
      for (const flag of ["--description", "-d", "--name", "-n", "--color", "-c"]) expect([flag, backlogWrite(["label", "create", "x", flag, "-Racme/public"])?.repo]).toEqual([flag, null]);
      expect(run(["label", "create", "x", "--description", "-Racme/public"], "", awsConfig, task)).toMatchObject({ code: 1, called: null });
      expect(backlogWrite(["label", "list", "-R", "acme/app"])).toBeNull();
    });

    test("a query, a read, a pull request, git, contents, a release, creating a Project and another repository's Issue reach gh", () => {
      for (const argv of [
        ["api", "graphql", "-f", "query=query{viewer{login}}"],
        ["api", "repos/acme/app/issues/5"],
        ["api", "-X", "GET", "repos/acme/app/issues/comments", "-f", "since=x"],
        ["pr", "comment", "5", "--body", "x"],
        ["api", "-X", "POST", "repos/acme/app/git/refs", "-f", "ref=x", "-f", "sha=y"],
        ["api", "-X", "PUT", "repos/acme/app/contents/a.png", "--input", file("upload.json", '{"content":"eA=="}')],
        ["api", "-X", "POST", "repos/acme/app/releases", "-f", "tag_name=v1"],
        ["api", "-X", "POST", "repos/acme/app/pulls/5/comments", "-f", "body=x"],
        ["api", "graphql", "-f", 'query=mutation{createProjectV2(input:{ownerId:"O",title:"t"}){projectV2{id}}}'],
        ["api", "repos/acme/public/issues/5/comments", "-f", "body=x"],
        ["project", "field-list", "1", "--owner", "acme"],
        ["label", "list"],
        ["label", "create", "x", "-R", "acme/public"],
        ["issue", "delete", "5", "-R", "acme/public", "--yes"],
      ]) expect([argv, run(argv, "", awsConfig, task).called?.argv]).toEqual([argv, argv]);
    }, 30_000); // time assumption (a flake): 14 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

    test("without BACKLOG_URL every one of them reaches gh", () => {
      for (const argv of [...stops().map(([a]) => a), ...removals()]) expect([argv, run(argv, "", awsConfig, { BACKLOG_URL: undefined, GH_REPO: "acme/app" }).called?.argv]).toEqual([argv, argv]);
    }, 30_000); // time assumption (a flake): 32 guard processes in turn, over the 5 s default under load (5004 ms failed; docs/design/perf.md "Test flakiness")

    test("the way out: with BACKLOG_URL taken away the write reaches gh, and a secret in it still stops", () => {
      const argv = ["api", "repos/acme/app/issues/5/comments", "-f", "body=x"];
      expect(run(argv, "", awsConfig, { BACKLOG_URL: undefined, GH_REPO: "acme/app" }).called?.argv).toEqual(argv);
      const secretWrite = run(["api", "repos/acme/app/issues/5/comments", "-f", `body=${secret}`], "", awsConfig, { BACKLOG_URL: undefined, GH_REPO: "acme/app" });
      expect([secretWrite.code, secretWrite.called]).toEqual([1, null]);
      expect(secretWrite.err).toContain("投稿を止めました");
    });

    test("backlogWrite names the repository of a REST path, none for {owner}/{repo}, graphql and gh project", () => {
      expect(backlogWrite(["api", "-X", "PATCH", "repos/Acme/App/issues/5", "-f", "state=closed"])?.repo).toBe("Acme/App");
      expect(backlogWrite(["api", "repos/{owner}/{repo}/issues", "-f", "title=t"])?.repo).toBeNull();
      expect(backlogWrite(["api", "graphql", "-f", "query=mutation{closeIssue(input:{issueId:\"I\"}){clientMutationId}}"], ["mutation{closeIssue(input:{issueId:\"I\"}){clientMutationId}}"])).toEqual({ instead: "ops-kit backlog edit --state closed / open", repo: null });
      // the mutation is read from the texts gh-guard read, not from argv: an unread file says nothing
      expect(backlogWrite(["api", "graphql", "--input", "unread.json"], [])).toBeNull();
      expect(backlogWrite(["api", "repos/acme/app/issues/5/comments"])).toBeNull();
    });
  });
});

describe("backlog: the repositories the app syncs", () => {
  // the fake app runs in its own process: the guard is run with spawnSync, which holds this one's event loop
  let server: ReturnType<typeof Bun.spawn>;
  let port = 0;
  let askedLog: string;
  const asked = () => (existsSync(askedLog) ? readFileSync(askedLog, "utf8").length : 0);
  beforeAll(async () => {
    askedLog = join(dir, "asked.log");
    const syncs = [{ workspaceId: "ws_a", backlog: "github", repository: "acme/app" }, { workspaceId: "ws_o", backlog: "github", repository: "acme/other" }, { workspaceId: "ws_l", backlog: "local", repository: null }];
    const code = `const { appendFileSync } = require("node:fs"); const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => { if (new URL(req.url).pathname === "/api/github/wait") return Response.json({ until: null }); if (new URL(req.url).pathname === "/api/ops/github-calls") return new Response(null, { status: 202 }); appendFileSync(${JSON.stringify(askedLog)}, "."); return Response.json({ syncs: ${JSON.stringify(syncs)}, items: [] }); } }); console.log(s.port);`;
    server = Bun.spawn([process.execPath, "-e", code], { stdout: "pipe", stderr: "inherit" });
    const reader = (server.stdout as ReadableStream<Uint8Array>).getReader();
    port = Number(new TextDecoder().decode((await reader.read()).value).trim());
    reader.releaseLock();
  });
  afterAll(() => server.kill());
  const task = () => ({ BACKLOG_URL: `http://127.0.0.1:${port}/api/backlog`, BACKLOG_TOKEN_FILE: undefined, GH_REPO: "acme/app" });

  test("a backlog write to another repository the app syncs stops, naming it and its workspace", () => {
    for (const argv of [
      ["issue", "comment", "5", "-R", "acme/other", "--body", "x"],
      ["api", "repos/ACME/Other/issues/5/comments", "-f", "body=x"],
    ]) {
      const r = run(argv, "", awsConfig, task());
      expect([argv, r.code, r.called]).toEqual([argv, 1, null]);
      expect(r.err).toContain(`${argv[0] === "api" ? "ACME/Other" : "acme/other"} のバックログ（Issue・コメント・ラベル・Project）に直接書きません`);
      expect(r.err).toContain("--workspace ws_o");
    }
    // a write ops-kit backlog has no command for names no --workspace
    const labels = run(["api", "repos/acme/other/labels", "-f", "name=x"], "", awsConfig, task());
    expect([labels.code, labels.err.includes("ops-kit sync-labels"), labels.err.includes("--workspace")]).toEqual([1, true, false]);
  });

  test("a repository the app does not know reaches gh; a read and a pull request do not ask the app", () => {
    for (const argv of [
      ["issue", "comment", "5", "-R", "acme/unknown", "--body", "x"],
      ["api", "repos/acme/unknown/issues/5/comments", "-f", "body=x"],
    ]) expect([argv, run(argv, "", awsConfig, task()).called?.argv]).toEqual([argv, argv]);
    const before = asked();
    for (const argv of [["issue", "view", "5", "-R", "acme/other"], ["pr", "comment", "5", "-R", "acme/other", "--body", "x"], ["issue", "edit", "5", "--body", "x"]]) run(argv, "", awsConfig, task());
    expect(asked()).toBe(before);
  });

  test("the app out of reach: the workspace still stops, another repository goes on with one line saying it was not judged", () => {
    const down = { BACKLOG_URL: "http://127.0.0.1:1/api/backlog", BACKLOG_TOKEN_FILE: undefined, GH_REPO: "acme/app" };
    const other = run(["issue", "comment", "5", "-R", "acme/other", "--body", "x"], "", awsConfig, down);
    expect(other.called?.argv).toEqual(["issue", "comment", "5", "-R", "acme/other", "--body", "x"]);
    expect(other.err).toContain("gh-guard: アプリに届かない（か 5 秒で答えない）ので、同期しているほかのリポジトリは判定していません");
    expect(run(["issue", "comment", "5", "--body", "x"], "", awsConfig, down)).toMatchObject({ code: 1, called: null });
  });

  test("without BACKLOG_URL another synced repository and the workspace reach gh", () => {
    for (const argv of [["issue", "comment", "5", "-R", "acme/other", "--body", "x"], ["issue", "comment", "5", "--body", "x"]]) expect(run(argv, "", awsConfig, { ...task(), BACKLOG_URL: undefined }).called?.argv).toEqual(argv);
  });
});

// Synthetic names only: acme/widget is published, acme/widget-dev is its development repository, someone/widget a fork.
describe("public copy: a write from a clone that still writes to its public copy stops before gh", () => {
  let tree: string;
  let fake: string;
  let calls: string;
  beforeAll(() => {
    tree = mkdtempSync(join(tmpdir(), "ops-kit.gh-guard.public."));
    writeFileSync(join(tree, "ops.config.json"), JSON.stringify({ publicSync: { target: "acme/widget" } }));
    mkdirSync(join(tree, "sub"));
    // the gh behind the guard: records every call, answers `repo view` with FAKE_DEFAULT
    fake = join(tree, "bin");
    mkdirSync(fake);
    calls = join(tree, "calls.jsonl");
    writeFileSync(join(fake, "gh"), `#!/usr/bin/env bun\nconst fs = require("node:fs");\nconst argv = process.argv.slice(2);\nfs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(argv) + "\\n");\nif (argv[0] === "repo" && argv[1] === "view") console.log(process.env.FAKE_DEFAULT ?? "");\n`);
    chmodSync(join(fake, "gh"), 0o755);
  });
  afterAll(() => rmSync(tree, { recursive: true, force: true }));

  function gh(argv: string[], env: Record<string, string | undefined> = {}, cwd = join(tree, "sub")) {
    if (existsSync(calls)) rmSync(calls);
    const p = Bun.spawnSync([GUARD, ...argv], { cwd, env: { ...process.env, BACKLOG_URL: undefined, GH_REPO: undefined, ...env, AWS_CONFIG_FILE: awsConfig, PATH: `${dirname(GUARD)}:${fake}:${process.env.PATH}` }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const called = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : [];
    return { code: p.exitCode, err: p.stderr.toString(), called };
  }
  const VIEW = ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"];
  const WRITES = [
    ["issue", "create", "-t", "x", "-b", "x"],
    ["issue", "comment", "1", "-b", "x"],
    ["issue", "edit", "1", "--add-label", "bug"],
    ["issue", "close", "1"],
    ["pr", "create", "-t", "x", "-b", "x"],
    ["pr", "comment", "1", "-b", "x"],
    ["label", "create", "x"],
    ["api", "-X", "POST", "repos/{owner}/{repo}/issues", "-f", "title=x"],
    ["api", "repos/{owner}/{repo}/issues", "-f", "title=x"],
    ["api", "graphql", "-f", "query=mutation { addComment(input: {}) { clientMutationId } }"],
  ];

  test("the default is the public copy: every write stops, named or not; only repo view reaches gh", () => {
    for (const argv of [...WRITES, ...WRITES.filter((a) => a[0] !== "api").map((a) => [...a, "-R", "acme/widget"]), ["api", "-X", "PATCH", "repos/acme/widget/issues/1", "-f", "state=closed"], ["issue", "close", "https://github.com/acme/widget/issues/1"]]) {
      const r = gh(argv, { FAKE_DEFAULT: "acme/widget" });
      expect([argv, r.code, r.called]).toEqual([argv, 1, [VIEW]]);
      expect(r.err).toContain("gh-guard: 投稿を止めました");
      expect(r.err).toContain("gh repo set-default");
      expect(r.err).toContain("GH_REPO");
    }
  }, 30_000); // time assumption (a flake): 19 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  test("the default is the public copy: a write named elsewhere and a read reach gh; a read asks nothing", () => {
    for (const argv of [["issue", "comment", "1", "-R", "someone/widget", "-b", "x"], ["api", "-X", "POST", "repos/someone/widget/issues", "-f", "title=x"]]) {
      expect([argv, gh(argv, { FAKE_DEFAULT: "acme/widget" }).called]).toEqual([argv, [argv]]);
    }
    for (const argv of [["issue", "view", "1"], ["pr", "list"], ["api", "repos/acme/widget/issues"], ["api", "-X", "GET", "repos/acme/widget/issues", "-f", "state=open"], ["api", "graphql", "-f", "query={ viewer { login } }"], ["label", "list"]]) {
      const r = gh(argv, { FAKE_DEFAULT: "acme/widget" });
      expect([argv, r.code, r.called]).toEqual([argv, 0, [argv]]);
    }
  });

  test("the development repository writes to the public copy by name: the sync PR, the reply and the close reach gh", () => {
    for (const argv of [["pr", "create", "-R", "acme/widget", "-t", "x", "-b", "x"], ["issue", "comment", "3", "-R", "acme/widget", "-b", "受け取った"], ["issue", "close", "3", "-R", "acme/widget", "--reason", "completed"]]) {
      expect([argv, gh(argv, { FAKE_DEFAULT: "acme/widget-dev" }).called]).toEqual([argv, [VIEW, argv]]);
    }
  });

  test("GH_REPO: the public copy stops without asking gh; elsewhere, a write not named goes there without asking", () => {
    const stopped = gh(["issue", "comment", "1", "-b", "x"], { GH_REPO: "acme/widget" });
    expect([stopped.code, stopped.called]).toEqual([1, []]);
    expect(gh(["issue", "comment", "1", "-b", "x"], { GH_REPO: "someone/widget", FAKE_DEFAULT: "acme/widget" }).called).toEqual([["issue", "comment", "1", "-b", "x"]]);
  });

  test("GH_REPO elsewhere does not change gh repo view: -R naming the public copy still asks it", () => {
    // a clone as taken (origin = the public copy) with GH_REPO set: `-R "$(gh repo view …)"` names the public copy
    const named = ["issue", "create", "-R", "acme/widget", "-t", "x", "-b", "x"];
    const stopped = gh(named, { GH_REPO: "someone/widget", FAKE_DEFAULT: "acme/widget" });
    expect([stopped.code, stopped.called]).toEqual([1, [VIEW]]);
    const before = gh(["issue", "-R", "acme/widget", "create", "-t", "x", "-b", "x"], { GH_REPO: "someone/widget", FAKE_DEFAULT: "acme/widget" });
    expect([before.code, before.called]).toEqual([1, [VIEW]]);
    expect(stopped.err).toContain("git remote add");
    expect(gh(named, { GH_REPO: "acme/widget-dev", FAKE_DEFAULT: "acme/widget-dev" }).called).toEqual([VIEW, named]);
  });

  test("a tree without publicSync: every write reaches gh without repo view", () => {
    for (const argv of WRITES) expect([argv, gh(argv, { FAKE_DEFAULT: "acme/widget" }, dir).called]).toEqual([argv, [argv]]);
  }, 30_000); // time assumption (a flake): 10 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  describe("noWrite: a clone marked ops-kit.noWrite", () => {
    let foreign: string;
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: foreign, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    beforeAll(() => {
      foreign = mkdtempSync(join(tmpdir(), "ops-kit.gh-guard.foreign."));
      git("init", "-q");
      git("remote", "add", "upstream", "https://github.com/someone/widget.git");
      git("config", "--add", "ops-kit.noWrite", "someone/widget");
    });
    afterAll(() => rmSync(foreign, { recursive: true, force: true }));
    const stops = (argv: string[], env: Record<string, string> = {}) => {
      const r = gh(argv, env, foreign);
      expect([argv, r.code, r.called.filter((c) => c[0] !== "repo")]).toEqual([argv, 1, []]);
      expect(r.err).toContain("gh-guard: 投稿を止めました");
      expect(r.err).toContain("ops-kit.noWrite");
    };

    test("noWrite: every write to the default stops", () => {
      for (const argv of WRITES) stops(argv, { FAKE_DEFAULT: "someone/widget" });
    }, 30_000); // time assumption (a flake): 10 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

    test("noWrite: a write naming nothing stops when gh cannot say the default", () => {
      for (const argv of WRITES) stops(argv, { FAKE_DEFAULT: "" });
    }, 30_000); // time assumption (a flake): 10 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

    test("noWrite: a write naming the mark stops, even when the default is elsewhere or gh repo view answers nothing", () => {
      for (const argv of [["issue", "create", "-R", "someone/widget", "-t", "x", "-b", "x"], ["issue", "comment", "https://github.com/someone/widget/issues/1", "-b", "x"], ["api", "-X", "POST", "repos/Someone/Widget/issues", "-f", "title=x"]]) {
        stops(argv, { FAKE_DEFAULT: "me/widget" });
        stops(argv, { FAKE_DEFAULT: "" });
      }
      stops(["issue", "comment", "1", "-b", "x"], { GH_REPO: "someone/widget" });
      // a switch (`pr close -d`: delete the branch) takes no value: the -R after it still names the mark
      stops(["pr", "close", "5", "-d", "-R", "someone/widget"], { GH_REPO: "me/widget", FAKE_DEFAULT: "me/widget" });
    }, 30_000); // time assumption (a flake): 8 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

    test("noWrite: a write naming nothing reaches gh when the default is elsewhere", () => {
      for (const argv of WRITES) expect([argv, gh(argv, { FAKE_DEFAULT: "me/widget" }, foreign).called]).toEqual([argv, [VIEW, argv]]);
    }, 30_000); // time assumption (a flake): 10 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

    test("noWrite: gh api with a full URL names the mark too", () => {
      stops(["api", "https://api.github.com/repos/someone/widget/issues/1/comments", "-f", "body=x"], { FAKE_DEFAULT: "me/widget" });
      stops(["api", "-X", "PATCH", "repos/someone/widget?x=1", "-f", "description=x"], { FAKE_DEFAULT: "me/widget" });
    });

    test("noWrite: a write named elsewhere and a read reach gh", () => {
      const own = ["issue", "create", "-R", "me/widget", "-t", "x", "-b", "x"];
      expect(gh(own, { FAKE_DEFAULT: "someone/widget" }, foreign).called).toEqual([own]);
      for (const argv of [["issue", "view", "1"], ["pr", "list"], ["api", "repos/someone/widget/issues"]]) expect(gh(argv, { FAKE_DEFAULT: "someone/widget" }, foreign).called).toEqual([argv]);
    });

    test("noWrite: the mark is on the clone; the same write from an unmarked tree reaches gh", () => {
      const argv = ["issue", "create", "-R", "someone/widget", "-t", "x", "-b", "x"];
      expect(gh(argv, { FAKE_DEFAULT: "someone/widget" }, dir).called).toEqual([argv]);
    });
  });

  test("writeTargetOf: the named repository, GH_REPO, or null; null for a read", () => {
    expect(writeTargetOf(["-R", "acme/widget", "issue", "comment", "1", "-b", "x"], {})).toEqual({ repo: "acme/widget" });
    expect(writeTargetOf(["issue", "comment", "1", "--repo=acme/widget"], { GH_REPO: "x/y" })).toEqual({ repo: "acme/widget" });
    expect(writeTargetOf(["issue", "-R", "acme/widget", "create", "-t", "x"], { GH_REPO: "x/y" })).toEqual({ repo: "acme/widget" });
    expect(writeTargetOf(["pr", "--repo=acme/widget", "comment", "1", "-b", "x"], {})).toEqual({ repo: "acme/widget" });
    expect(writeTargetOf(["pr", "merge", "https://github.com/acme/widget/pull/4"], {})).toEqual({ repo: "acme/widget" });
    expect(writeTargetOf(["issue", "edit", "1", "-b", "https://github.com/acme/widget/issues/9"], {})).toEqual({ repo: null });
    expect(writeTargetOf(["release", "create", "v1"], { GH_REPO: "acme/widget" })).toEqual({ repo: "acme/widget" });
    expect(writeTargetOf(["api", "--method=DELETE", "/repos/acme/widget/labels/x"], {})).toEqual({ repo: "acme/widget" });
    expect(writeTargetOf(["api", "graphql", "-F", "query=@q.graphql"], {})).toEqual({ repo: null });
    expect(writeTargetOf(["api", "repos/{owner}/{repo}/issues", "-f", "title=x"], { GH_REPO: "someone/widget" })).toEqual({ repo: "someone/widget" });
    for (const argv of [["issue", "list"], ["pr", "checks", "1"], ["release", "download", "v1"], ["api", "repos/acme/widget"], ["api", "-XHEAD", "repos/acme/widget"], ["repo", "view"], ["issue"], []]) {
      expect([argv, writeTargetOf(argv, {})]).toEqual([argv, null]);
    }
  });
});

describe("merge: a Task's merge goes through the merge gate (mergeGate of ops.config.json)", () => {
  const cases: string[][] = [
    ["pr", "merge", "12", "--rebase"],
    ["pr", "merge", "-R", "x/y", "https://github.com/x/y/pull/12", "--rebase"],
    ["stack", "merge", "12", "--rebase", "-y"],
    ["api", "-X", "PUT", "repos/x/y/pulls/12/merge"],
    ["api", "-X", "PUT", "repos/x/y/pulls/12/merge-async"],
  ];
  // a fake app that answers the grant of PR 12 only, and records what it was asked
  // the head the person saw when they gave the grant of PR 12, and the head the PR has now (the fake gh's answer to `pr view`)
  const GRANTED_HEAD = "a".repeat(40);
  async function inTree(mergeGate: string | undefined, env: Record<string, string | undefined>, argv: string[], appDown = false, config: object = {}, headNow: string | null = GRANTED_HEAD, headLater?: string, noWrite?: string) {
    const tree = mkdtempSync(join(tmpdir(), "ops-kit.gh-guard.merge."));
    const asked: string[] = [];
    // the ops of the records that reached the app, in order
    const sent: string[] = [];
    const app = appDown ? null : Bun.serve({ port: 0, fetch: (req) => { if (new URL(req.url).pathname === "/api/github/wait") return Response.json({ until: null }); if (new URL(req.url).pathname === "/api/ops/github-calls") return req.json().then((m) => (sent.push((m as { op: string }).op), new Response(null, { status: 202 }))); const u = new URL(req.url); asked.push(u.pathname + u.search); return Response.json({ granted: u.searchParams.get("target") === "12" && u.searchParams.get("kind") === "merge" && u.searchParams.get("taskId") === "t1" && u.searchParams.get("repo") === "acme/app" && u.searchParams.get("head") === GRANTED_HEAD }); } });
    try {
      const fake = join(tree, "bin");
      mkdirSync(fake);
      const calls = join(tree, "calls.jsonl");
      // the read of the PR's head, and of its state, base and default branch (FAKE_PR_BASE), and of the PR's registered stack (FAKE_STACK; "fail" fails either read), are
      // answered and kept apart (only for PR 12 of acme/app, the PR the merge names: a read of another lands in `calls`):
      // `ran` is whether anything else reached gh
      writeFileSync(join(fake, "gh"), `#!/usr/bin/env bun\nconst a = process.argv.slice(2);\nif (a[0] === "api" && a[1] === "repos/acme/app/pulls/12" && a.join(" ").includes(".base.repo.default_branch")) { const b = process.env.FAKE_PR_BASE ?? "open main main"; if (b === "fail") process.exit(1); console.log(b); process.exit(0); }\nif (a[0] === "api" && a[1] === "repos/acme/app/stacks?pull_request=12") { const b = process.env.FAKE_STACK ?? "[]"; if (b === "fail") process.exit(1); console.log(b); process.exit(0); }\nif (a.includes("headRefOid")) { ${headNow === null ? "process.exit(1);" : headLater === undefined ? `console.log(${JSON.stringify(headNow)}); process.exit(0);` : `const f = ${JSON.stringify(join(tree, "reads"))}; const fs = require("node:fs"); const n = fs.existsSync(f) ? 1 : 0; fs.writeFileSync(f, "x"); console.log(n ? ${JSON.stringify(headLater)} : ${JSON.stringify(headNow)}); process.exit(0);`} }\nrequire("node:fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify(a) + "\\n");\n`);
      chmodSync(join(fake, "gh"), 0o755);
      writeFileSync(join(tree, "ops.config.json"), JSON.stringify(mergeGate === undefined ? config : { ...config, mergeGate }));
      if (noWrite) for (const args of [["init", "-q"], ["config", "--add", "ops-kit.noWrite", noWrite]]) Bun.spawnSync(["git", ...args], { cwd: tree });
      const p = Bun.spawn([GUARD, ...argv], { cwd: tree, env: { ...process.env, GH_REPO: undefined, OPS_KIT_TASK_ID: "t1", BACKLOG_URL: `http://127.0.0.1:${app?.port ?? 1}/api/backlog`, OPS_MERGE_GATE_PR: undefined, OPS_PUBLIC_SYNC_PR: undefined, GH_HOST: undefined, OPS_KIT_GH_RECORDED: undefined, ...env, AWS_CONFIG_FILE: awsConfig, PATH: `${dirname(GUARD)}:${fake}:${process.env.PATH}` }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [code, err] = [await p.exited, await new Response(p.stderr).text()];
      return { code, err, asked, sent, ran: existsSync(calls), calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]) : [] };
    } finally {
      app?.stop(true);
      rmSync(tree, { recursive: true, force: true });
    }
  }

  test("pr merge, stack merge and a PUT of pulls/<n>/merge stop with exit 1 before gh when no mark and no grant stand", async () => {
    for (const argv of cases.map((c) => c.map((a) => a.replace("12", "13")))) {
      const r = await inTree("scripts/merge-gate.ts", {}, argv);
      expect([argv, r.code, r.ran]).toEqual([argv, 1, false]);
      expect(r.err).toContain("merge-gate.ts");
    }
  });

  test("graphql mergePullRequest stops; a graphql write that is not a merge goes on", async () => {
    const merge = await inTree("scripts/merge-gate.ts", {}, ["api", "graphql", "-f", "query=mutation { mergePullRequest(input: {pullRequestId: \"x\"}) { clientMutationId } }"]);
    expect([merge.code, merge.ran, merge.asked]).toEqual([1, false, []]);
    expect(merge.err).toContain("前段がどの PR のマージか読めない");
    const other = await inTree("scripts/merge-gate.ts", {}, ["api", "graphql", "-f", "query=mutation { addReaction(input: {}) { clientMutationId } }"]);
    expect([other.code, other.ran]).toEqual([0, true]);
  });

  test("OPS_MERGE_GATE_PR does not let a merge through: the variable is no mark, so a merge of the PR it names stops like any other, and only the app's record of the person's grant lets one go", async () => {
    // the variable names the PR it is merging: in each of the three ways to write a merge it stops, with the app down and with the app up but holding no grant of that PR
    for (const argv of cases) {
      const down = await inTree("scripts/merge-gate.ts", { OPS_MERGE_GATE_PR: "12" }, argv, true);
      expect([argv, down.code, down.ran]).toEqual([argv, 1, false]);
    }
    for (const argv of cases.map((c) => c.map((a) => a.replace("12", "13")))) {
      const r = await inTree("scripts/merge-gate.ts", { OPS_MERGE_GATE_PR: "13", GH_REPO: "acme/app" }, argv);
      expect([argv, r.code, r.ran]).toEqual([argv, 1, false]);
    }
    // with the grant of the PR the variable is still not what lets it through: the app is asked, and it is the app's record that does
    const grant = `/api/merge-grants?taskId=t1&repo=acme%2Fapp&kind=merge&target=12&head=${GRANTED_HEAD}`;
    const pr = await inTree("scripts/merge-gate.ts", { OPS_MERGE_GATE_PR: "12", GH_REPO: "acme/app" }, ["pr", "merge", "12", "--rebase"]);
    expect([pr.code, pr.asked]).toEqual([0, [grant]]);
    const api = await inTree("scripts/merge-gate.ts", { OPS_MERGE_GATE_PR: "12" }, ["api", "-X", "PUT", "repos/acme/app/pulls/12/merge", "-f", `sha=${GRANTED_HEAD}`]);
    expect([api.code, api.asked]).toEqual([0, [grant]]);
    // gh stack merge cannot carry a head: no grant lets it through, and the variable no longer does
    const stack = await inTree("scripts/merge-gate.ts", { OPS_MERGE_GATE_PR: "12", GH_REPO: "acme/app" }, ["stack", "merge", "12", "--rebase", "-y"]);
    expect([stack.code, stack.ran, stack.asked]).toEqual([1, false, []]);
  }, 30_000); // time assumption (a flake): 13 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  test("a grant of the PR in the Task's conversation goes through (asked with the task, the repository written to, kind and PR); another PR's does not", async () => {
    const ok = await inTree("scripts/merge-gate.ts", { GH_REPO: "acme/app" }, ["pr", "merge", "12", "--rebase"]);
    expect([ok.code, ok.ran, ok.asked]).toEqual([0, true, [`/api/merge-grants?taskId=t1&repo=acme%2Fapp&kind=merge&target=12&head=${GRANTED_HEAD}`]]);
    // GitHub is told to merge only the head the grant was checked for
    expect(ok.calls).toEqual([["pr", "merge", "-R", "acme/app", "--match-head-commit", GRANTED_HEAD, "12", "--rebase"]]);
    const no = await inTree("scripts/merge-gate.ts", { GH_REPO: "acme/app" }, ["pr", "merge", "14"]);
    expect([no.code, no.ran]).toEqual([1, false]);
  });

  test("granted merge: only a merge that carries the head goes", async () => {
    const moved = "b".repeat(40);
    const env = { GH_REPO: "acme/app" };
    // gh stack merge and graphql cannot name a head: stopped before the app is asked, with the way that works shown
    const stack = await inTree("scripts/merge-gate.ts", env, ["stack", "merge", "12"]);
    expect([stack.code, stack.ran, stack.asked, stack.err]).toEqual([1, false, [], expect.stringContaining("--rebase --match-head-commit <head>")]);
    expect(stack.err).toContain("gh stack merge は head を GitHub に渡せない");
    expect(stack.err).toContain("merge-async -f sha=<head>");
    // a gh api merge goes only with a body `sha` that is the granted head; none, another, or a body from --input stops
    const api = ["api", "-X", "PUT", "repos/acme/app/pulls/12/merge"];
    for (const extra of [[], ["-f", `sha=${moved}`], ["-f", "sha=abc"], ["-f", `sha=${GRANTED_HEAD.toUpperCase()}`], ["--input", "body.json"], ["-f", `sha=${GRANTED_HEAD}`, "-f", `sha=${moved}`]]) {
      const r = await inTree("scripts/merge-gate.ts", env, [...api, ...extra]);
      expect([extra, r.code, r.ran]).toEqual([extra, 1, false]);
    }
    expect((await inTree("scripts/merge-gate.ts", env, api)).err).toContain("-f sha=<head>");
    for (const extra of [["-f", `sha=${GRANTED_HEAD}`], [`--raw-field=sha=${GRANTED_HEAD}`], ["--raw-field", `sha=${GRANTED_HEAD}`]]) {
      const ok = await inTree("scripts/merge-gate.ts", env, [...api, ...extra, "-f", "merge_method=rebase"], false, {}, moved);
      // gh receives the body as written, and the head is not read: the grant was checked for the head the body names
      expect([extra, ok.code, ok.calls, ok.asked]).toEqual([extra, 0, [[...api, ...extra, "-f", "merge_method=rebase"]], [`/api/merge-grants?taskId=t1&repo=acme%2Fapp&kind=merge&target=12&head=${GRANTED_HEAD}`]]);
    }
    // the stack's merge: PUT …/merge-async goes the same way, and only with a body `sha` that is the granted head
    const async = ["api", "-X", "PUT", "repos/acme/app/pulls/12/merge-async"];
    for (const extra of [["-f", `sha=${GRANTED_HEAD}`], [`--raw-field=sha=${GRANTED_HEAD}`]]) {
      const ok = await inTree("scripts/merge-gate.ts", env, [...async, ...extra, "-f", "merge_method=rebase"], false, {}, moved);
      expect([extra, ok.code, ok.calls, ok.asked]).toEqual([extra, 0, [[...async, ...extra, "-f", "merge_method=rebase"]], [`/api/merge-grants?taskId=t1&repo=acme%2Fapp&kind=merge&target=12&head=${GRANTED_HEAD}`]]);
    }
    // it also merges the unmerged PRs below the one it names: only the bottom one (its base the default branch) goes, and a
    // PR above another, one that is not open, or one whose base cannot be read stops before gh, after the grant
    for (const base of ["open sb/lower main", "closed main main", "fail", ""]) {
      const r = await inTree("scripts/merge-gate.ts", { ...env, FAKE_PR_BASE: base }, [...async, "-f", `sha=${GRANTED_HEAD}`, "-f", "merge_method=rebase"]);
      expect([base, r.code, r.ran]).toEqual([base, 1, false]);
      expect(r.err).toContain("最下段");
    }
    expect((await inTree("scripts/merge-gate.ts", { ...env, FAKE_PR_BASE: "open sb/lower main" }, [...async, "-f", `sha=${GRANTED_HEAD}`])).err).toContain("既定の枝 main ではありません");
    // the stack GitHub has registered is read apart from the base: an unmerged PR before it there, two stacks, a stack
    // without it, or a read that fails stops even when the base is the default branch; one merged below goes
    const stackOf = (below: object) => JSON.stringify([{ number: 1, pull_requests: [below, { number: 12, merged_at: null }] }]);
    for (const st of [stackOf({ number: 11, merged_at: null }), JSON.stringify([{ pull_requests: [{ number: 12 }] }, { pull_requests: [{ number: 11 }, { number: 12 }] }]), JSON.stringify([{ pull_requests: [{ number: 11 }] }]), "fail", "not json"]) {
      const r = await inTree("scripts/merge-gate.ts", { ...env, FAKE_STACK: st }, [...async, "-f", `sha=${GRANTED_HEAD}`]);
      expect([st, r.code, r.ran]).toEqual([st, 1, false]);
      expect(r.err).toContain("最下段");
    }
    expect((await inTree("scripts/merge-gate.ts", { ...env, FAKE_STACK: stackOf({ number: 11, merged_at: null }) }, [...async, "-f", `sha=${GRANTED_HEAD}`])).err).toContain("#11");
    const merged = await inTree("scripts/merge-gate.ts", { ...env, FAKE_STACK: stackOf({ number: 11, merged_at: "2026-11-26T00:00:00Z" }) }, [...async, "-f", `sha=${GRANTED_HEAD}`]);
    expect([merged.code, merged.calls]).toEqual([0, [[...async, "-f", `sha=${GRANTED_HEAD}`]]]);
    // none, another, a typed field, or a body from --input stops before gh
    for (const extra of [[], ["-f", `sha=${moved}`], ["-f", "sha=abc"], ["-F", `sha=${GRANTED_HEAD}`], ["--field", `sha=${GRANTED_HEAD}`], ["--input", "body.json"], ["-f", "merge_method=rebase"]]) {
      const r = await inTree("scripts/merge-gate.ts", env, [...async, ...extra]);
      expect([extra, r.code, r.ran]).toEqual([extra, 1, false]);
    }
    const noSha = await inTree("scripts/merge-gate.ts", env, async);
    expect(noSha.asked).toEqual([]);
    expect(noSha.err).toContain("merge-async");
    expect(noSha.err).toContain("-f sha=<head>");
    // a shape the guard cannot read as gh does (a flag's value, a group of short flags, a flag before `api`) stops before the app is asked
    for (const argv of [["pr", "merge", "12", "--subject", `--match-head-commit=${GRANTED_HEAD}`], ["pr", "merge", "12", "-dt", `--match-head-commit=${GRANTED_HEAD}`], ["-R", "acme/app", ...api, "-f", `sha=${GRANTED_HEAD}`]]) {
      const r = await inTree("scripts/merge-gate.ts", env, argv, false, {}, moved);
      expect([argv, r.code, r.ran, r.asked, r.err]).toEqual([argv, 1, false, [], expect.stringContaining("決まった形")]);
    }
    // another host: the grant, kept by owner/name of github.com, is not that host's; github.com itself goes
    const ghe = await inTree("scripts/merge-gate.ts", { ...env, GH_HOST: "ghe.example.com" }, ["pr", "merge", "12"]);
    expect([ghe.code, ghe.ran, ghe.asked, ghe.err]).toEqual([1, false, [], expect.stringContaining("GH_HOST が ghe.example.com")]);
    expect((await inTree("scripts/merge-gate.ts", { ...env, GH_HOST: "github.com" }, ["pr", "merge", "12"])).code).toBe(0);
    const gheApi = await inTree("scripts/merge-gate.ts", { ...env, GH_HOST: "ghe.example.com" }, [...api, "-f", `sha=${GRANTED_HEAD}`]);
    expect([gheApi.code, gheApi.ran, gheApi.asked]).toEqual([1, false, []]);
    // gh fills {owner}/{repo} from its own choice of remote, which the guard cannot follow: it stops before the app is asked
    const placeholder = await inTree("scripts/merge-gate.ts", env, ["api", "-X", "PUT", "repos/{owner}/{repo}/pulls/12/merge", "-f", `sha=${GRANTED_HEAD}`]);
    expect([placeholder.code, placeholder.ran, placeholder.asked]).toEqual([1, false, []]);
    // the write check reads the repository the front names with -R, not the arguments: a switch before -R does not hide it
    const marked = await inTree("scripts/merge-gate.ts", { GH_REPO: "other/x" }, ["pr", "merge", "-r", "-R", "acme/app", "12"], false, {}, GRANTED_HEAD, undefined, "acme/app");
    expect([marked.code, marked.ran, marked.err]).toEqual([1, false, expect.stringContaining("ops-kit.noWrite")]);
    // the other switches of the fixed shape go through the real front too
    const sw = await inTree("scripts/merge-gate.ts", env, ["pr", "merge", "12", "--squash", "-d"]);
    expect([sw.code, sw.calls]).toEqual([0, [["pr", "merge", "-R", "acme/app", "--match-head-commit", GRANTED_HEAD, "12", "--squash", "-d"]]]);
    // a PR named by its github.com URL: the grant is asked for the URL's repository, and gh is told that repository
    const byUrl = await inTree("scripts/merge-gate.ts", { GH_REPO: "o/other" }, ["pr", "merge", "https://github.com/acme/app/pull/12"]);
    expect([byUrl.code, byUrl.calls]).toEqual([0, [["pr", "merge", "-R", "acme/app", "--match-head-commit", GRANTED_HEAD, "https://github.com/acme/app/pull/12"]]]);
    // gh pr merge is told the repository the grant was checked for, whatever gh's own default would be; leading flags keep their place
    const lead = await inTree("scripts/merge-gate.ts", env, ["-R", "acme/app", "pr", "merge", "12", "--rebase"]);
    expect([lead.code, lead.calls]).toEqual([0, [["-R", "acme/app", "pr", "merge", "-R", "acme/app", "--match-head-commit", GRANTED_HEAD, "12", "--rebase"]]]);
    // gh pr merge is given the granted head, whatever the PR's head is after the check
    const pr = await inTree("scripts/merge-gate.ts", env, ["pr", "merge", "12"], false, {}, GRANTED_HEAD, moved);
    expect([pr.code, pr.calls]).toEqual([0, [["pr", "merge", "-R", "acme/app", "--match-head-commit", GRANTED_HEAD, "12"]]]);
  }, 30_000); // time assumption (a flake): about 20 guard processes, 3.7 s alone, over the 5 s default under load (5003 ms failed; docs/design/perf.md "Test flakiness")

  test("the grant holds for the head the PR had when it was given: a commit pushed after it asks again", async () => {
    const moved = "b".repeat(40);
    // the PR has a new head: the same grant does not let it through, in any form of the merge
    for (const argv of [["pr", "merge", "12", "--rebase"], ["api", "-X", "PUT", "repos/acme/app/pulls/12/merge", "-f", `sha=${moved}`]]) {
      const r = await inTree("scripts/merge-gate.ts", { GH_REPO: "acme/app" }, argv, false, {}, moved);
      expect([argv, r.code, r.ran, r.asked, r.err]).toEqual([argv, 1, false, [`/api/merge-grants?taskId=t1&repo=acme%2Fapp&kind=merge&target=12&head=${moved}`], expect.stringContaining("新しいコミットの後は聞き直します")]);
    }
    // the head the command itself names is the one checked (and gh is not given it twice); another head named is refused
    const named = await inTree("scripts/merge-gate.ts", { GH_REPO: "acme/app" }, ["pr", "merge", "12", "--match-head-commit", GRANTED_HEAD], false, {}, moved);
    expect([named.code, named.calls]).toEqual([0, [["pr", "merge", "-R", "acme/app", "12", "--match-head-commit", GRANTED_HEAD]]]);
    const other = await inTree("scripts/merge-gate.ts", { GH_REPO: "acme/app" }, ["pr", "merge", "12", `--match-head-commit=${moved}`]);
    expect([other.code, other.ran]).toEqual([1, false]);
    // the head cannot be read (GitHub does not answer): not granted, and the app is not asked
    const unread = await inTree("scripts/merge-gate.ts", { GH_REPO: "acme/app" }, ["pr", "merge", "12"], false, {}, null);
    expect([unread.code, unread.ran, unread.asked, unread.err]).toEqual([1, false, [], expect.stringContaining("今の head を読めず")]);
  });

  test("the grant is asked for the repository the merge names: the same number of another repository is not granted", async () => {
    for (const argv of [["pr", "merge", "12", "-R", "x/y"], ["pr", "merge", "https://github.com/x/y/pull/12"], ["-R", "x/y", "pr", "merge", "https://github.com/x/y/pull/12"], ["api", "-X", "PUT", "repos/x/y/pulls/12/merge", "-f", `sha=${GRANTED_HEAD}`]]) {
      const r = await inTree("scripts/merge-gate.ts", { GH_REPO: "acme/app" }, argv);
      expect([argv, r.code, r.ran, r.asked, r.err]).toEqual([argv, 1, false, [`/api/merge-grants?taskId=t1&repo=x%2Fy&kind=merge&target=12&head=${GRANTED_HEAD}`], expect.stringContaining(`x/y の PR #12 の head ${GRANTED_HEAD.slice(0, 7)} に利用者の許可文の記録がありません`)]);
    }
    // a URL and -R that name different repositories: gh merges the URL's, so the shape is not read and nothing is asked
    const both = await inTree("scripts/merge-gate.ts", { GH_REPO: "acme/app" }, ["-R", "acme/app", "pr", "merge", "https://github.com/x/y/pull/12"]);
    expect([both.code, both.ran, both.asked, both.err]).toEqual([1, false, [], expect.stringContaining("決まった形")]);
    // no repository named and none readable from the clone: the app is not asked, nothing is granted
    const unknown = await inTree("scripts/merge-gate.ts", {}, ["pr", "merge", "12"]);
    expect([unknown.code, unknown.ran, unknown.asked, unknown.err]).toEqual([1, false, [], expect.stringContaining("書き込み先のリポジトリが読めず")]);
  });

  test("the front's own questions are recorded one each, beside the one record of the Task's command", async () => {
    const env = { GH_REPO: "acme/app" };
    // the PR's head is read for the grant
    const merge = await inTree("scripts/merge-gate.ts", env, ["pr", "merge", "12", "--rebase"]);
    expect([merge.code, merge.sent]).toEqual([0, ["pr view", "pr merge"]]);
    // the bottom of a stack is checked with two reads of the API
    const async = ["api", "-X", "PUT", "repos/acme/app/pulls/12/merge-async", "-f", `sha=${GRANTED_HEAD}`, "-f", "merge_method=rebase"];
    const stacked = await inTree("scripts/merge-gate.ts", env, async);
    expect([stacked.code, stacked.sent]).toEqual([0, ["api rest", "api rest", "api rest"]]);
    // a write from a clone of the public copy asks where it writes
    const pub = { publicSync: { target: "acme/widget" } };
    const write = await inTree(undefined, {}, ["pr", "comment", "1", "-b", "x"], false, pub);
    expect([write.code, write.sent]).toEqual([0, ["repo view", "pr comment"]]);
    // the front's question is its own call even when the caller measures the command
    const measured = await inTree(undefined, { OPS_KIT_GH_RECORDED: "1" }, ["pr", "comment", "1", "-b", "x"], false, pub);
    expect([measured.code, measured.sent]).toEqual([0, ["repo view"]]);
  });

  test("a merge that names no PR (a branch, the current branch) stops; an app that cannot be reached stops", async () => {
    for (const argv of [["pr", "merge", "feature-x"], ["pr", "merge"]]) expect((await inTree("scripts/merge-gate.ts", {}, argv)).code).toBe(1);
    const down = await inTree("scripts/merge-gate.ts", { GH_REPO: "acme/app" }, ["pr", "merge", "12"], true);
    expect([down.code, down.ran, down.err]).toEqual([1, false, expect.stringContaining("アプリに届かず")]);
    // no task id: the app is not asked, and the reason says so
    const noId = await inTree("scripts/merge-gate.ts", { OPS_KIT_TASK_ID: undefined }, ["pr", "merge", "12"]);
    expect([noId.code, noId.ran, noId.asked, noId.err]).toEqual([1, false, [], expect.stringContaining("Task の id（OPS_KIT_TASK_ID）が無く")]);
  });

  test("public-sync's merge of its own sync PR on the public copy (publicSync.target) goes through with its mark; the mark does not let a merge of this repository's PR, another PR or another repository through", async () => {
    const pub = { publicSync: { target: "acme/widget-public" } };
    const mark = { OPS_PUBLIC_SYNC_PR: "acme/widget-public#39" };
    // what public-sync runs, and the same merge in the other forms the front reads
    for (const argv of [["pr", "merge", "39", "-R", "acme/widget-public", "--rebase", "--delete-branch"], ["-R", "Acme/Widget-Public", "pr", "merge", "https://github.com/acme/widget-public/pull/39"], ["api", "-X", "PUT", "repos/acme/widget-public/pulls/39/merge"]]) {
      const r = await inTree("scripts/merge-gate.ts", mark, argv, true, pub);
      expect([argv, r.code, r.ran, r.asked]).toEqual([argv, 0, true, []]);
    }
    // publicSync.target written as a URL with .git is the same repository (public-sync marks it as owner/name)
    for (const target of ["https://github.com/acme/widget-public.git", "Acme/Widget-Public"]) {
      const r = await inTree("scripts/merge-gate.ts", mark, ["pr", "merge", "39", "-R", target], true, { publicSync: { target } });
      expect([target, r.code, r.ran]).toEqual([target, 0, true]);
    }
    const stops = [
      [{}, ["pr", "merge", "39", "-R", "acme/widget-public"], pub], // no mark
      [mark, ["pr", "merge", "39"], pub], // this repository's PR 39 (no -R: the working tree's repository)
      [mark, ["pr", "merge", "39", "-R", "acme/widget"], pub], // the same number on another repository
      [mark, ["pr", "merge", "40", "-R", "acme/widget-public"], pub], // another PR of the public copy
      [mark, ["pr", "merge", "sync/v1.0.0", "-R", "acme/widget-public"], pub], // no number
      [mark, ["pr", "merge", "39", "-R", "acme/widget-public"], {}], // a tree that publishes nowhere
      [mark, ["pr", "merge", "https://github.com/acme/widget/pull/39", "-R", "acme/widget-public"], pub], // gh merges the URL's repository (this one), whatever -R says
      [mark, ["-R", "acme/widget-public", "pr", "merge", "https://github.com/acme/widget/pull/39"], pub], // the same with -R before the group
      [mark, ["stack", "merge", "39", "-R", "acme/widget-public"], pub], // public-sync never merges a stack
    ] as const;
    for (const [env, argv, config] of stops) {
      const r = await inTree("scripts/merge-gate.ts", env, [...argv], true, config);
      expect([argv, r.code, r.ran]).toEqual([argv, 1, false]);
    }
  }, 30_000); // time assumption (a flake): 14 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  test("without mergeGate in the config, or outside the app's Task, a merge reaches gh unchanged; reads and other writes never ask", async () => {
    expect((await inTree(undefined, {}, ["pr", "merge", "13"], true)).ran).toBe(true);
    expect((await inTree("scripts/merge-gate.ts", { BACKLOG_URL: undefined }, ["pr", "merge", "13"])).ran).toBe(true);
    for (const argv of [["pr", "view", "13"], ["pr", "comment", "13", "--body", "x"], ["api", "repos/x/y/pulls/13/merge"]]) {
      const r = await inTree("scripts/merge-gate.ts", {}, argv);
      expect([argv, r.code, r.ran, r.asked]).toEqual([argv, 0, true, []]);
    }
  });

  test("mergeWrite reads the forms: -R before the group, after --, a URL, a branch", () => {
    expect(mergeWrite(["-R", "x/y", "pr", "merge", "12"])).toEqual({ pr: 12 });
    expect(mergeWrite(["pr", "merge", "--", "https://github.com/x/y/pull/9"])).toEqual({ pr: 9 });
    expect(mergeWrite(["pr", "merge", "--subject", "7", "feature"])).toEqual({ pr: null });
    expect(mergeWrite(["pr", "view", "12"])).toBeNull();
    expect(mergeWrite(["api", "repos/x/y/pulls/12/merge"])).toBeNull();
    expect(mergeWrite(["api", "-X", "PUT", "repos/x/y/pulls/12/merge"])).toEqual({ pr: 12 });
    expect(mergeWrite(["api", "-X", "PUT", "repos/x/y/pulls/12/merge-async"])).toEqual({ pr: 12 });
    expect(mergeWrite(["api", "repos/x/y/pulls/12/merge-async/0f3c9a1e-5b7d-4c2a-8e61-9d4b2a7c1f30"])).toBeNull();
    expect(mergeWrite(["api", "-X", "PUT", "repos/x/y/pulls/12/merge-asyncx"])).toBeNull();
  });

  test("plainMergeOf: only the shape the guard reads as gh does", () => {
    const h = "a".repeat(40);
    // the shapes that go
    expect(plainMergeOf(["pr", "merge", "12", "--rebase", "--match-head-commit", h])).toEqual({ pr: 12, repo: null, head: h, stack: false });
    expect(plainMergeOf(["-R", "x/y", "pr", "merge", "12", "-r", "-d"])).toEqual({ pr: 12, repo: "x/y", head: null, stack: false });
    expect(plainMergeOf(["pr", "merge", "-r", "-R", "x/y", "12"])).toEqual({ pr: 12, repo: "x/y", head: null, stack: false });
    expect(plainMergeOf(["pr", "merge", "https://github.com/x/y/pull/9", "--repo=X/Y", `--match-head-commit=${h}`])).toEqual({ pr: 9, repo: "x/y", head: h, stack: false });
    expect(plainMergeOf(["api", "-X", "PUT", "repos/x/y/pulls/12/merge", "-f", `sha=${h}`, "--field=merge_method=rebase"])).toEqual({ pr: 12, repo: "x/y", head: h, stack: false });
    expect(plainMergeOf(["api", "--method=put", "/repos/x/y/pulls/12/merge"])).toEqual({ pr: 12, repo: "x/y", head: null, stack: false });
    for (const argv of [["api", "-XPUT", "repos/x/y/pulls/12/merge", `-fsha=${h}`], ["api", "-XPUT", "repos/x/y/pulls/12/merge", `-f=sha=${h}`], ["api", "-X=PUT", "repos/x/y/pulls/12/merge", "-f", `sha=${h}`]]) expect(plainMergeOf(argv)).toEqual({ pr: 12, repo: "x/y", head: h, stack: false });
    expect(plainMergeOf(["api", "-XPUT", "repos/x/y/pulls/12/merge", "-f", `sha=${h}`])).toEqual({ pr: 12, repo: "x/y", head: h, stack: false });
    expect(plainMergeOf(["api", "-X", "PUT", "repos/x/y/pulls/12/merge", "--raw-field=commit_message=a\nb"])).toEqual({ pr: 12, repo: "x/y", head: null, stack: false });
    expect(plainMergeOf(["api", "-X", "PUT", "repos/x/y/pulls/12/merge-async", "-f", `sha=${h}`, "-f", "merge_method=rebase"])).toEqual({ pr: 12, repo: "x/y", head: h, stack: true });
    // anything else stops: a flag's value, a group of short flags, a URL and -R that differ, two heads, a branch, other fields or flags
    for (const argv of [
      ["pr", "merge", "12", "--subject", `--match-head-commit=${h}`],
      ["pr", "merge", "12", "-dt", `--match-head-commit=${h}`],
      ["pr", "merge", "12", "-b", "x"],
      ["-R", "a/b", "pr", "merge", "https://github.com/x/y/pull/9"],
      ["pr", "merge", "12", "--match-head-commit", h, "--match-head-commit", h],
      ["pr", "merge", "12", "--match-head-commit", h.toUpperCase()],
      ["pr", "merge", "feature"],
      ["pr", "merge", "https://ghe.example.com/x/y/pull/9"],
      ["pr", "merge", "https://github.com/x%2Fz/y/pull/9"],
      ["pr", "merge", "12", "--auto"],
      ["-R", "x/y", "-R", "x/y", "pr", "merge", "12"],
      ["-R", "git@ghe.example.com:x/y", "pr", "merge", "12"],
      ["api", "-X", "PUT", "repos/x/y/pulls/12/merge", "repos/x/y/pulls/13/merge"],
      ["api", "-X", "PUT", "repos/:owner/:repo/pulls/12/merge"],
      ["api", "-X", "PUT", "repos/{owner}/{repo}/pulls/12/merge"],
      ["pr", "merge", "1234567890"],
      ["pr", "merge", "12", "--rebase", "--squash"],
      ["api", "-X", "PUT", "-X", "PUT", "repos/x/y/pulls/12/merge"],
      ["api", "-X", "PUT", "--hostname", "github.com", "repos/x/y/pulls/12/merge"],
      ["pr", "merge", "12", "-r", "-m"],
      ["pr", "merge", "https://github.com/x/y/pull/1234567890"],
      ["api", "-X", "PUT", "repos/x/y/pulls/1234567890/merge"],
      ["api", "-X", "PUT", "repos/x/y/pulls/12/merge", "-F", `sha=${h}`],
      ["api", "-X", "PUT", "repos/x/y/pulls/12/merge", `--field=sha=${h}`],
      ["-R", "-x/y", "pr", "merge", "12"],
      ["api", "-X", "PUT", "repos/x/y/pulls/12/merge?a=b"],
      ["api", "-X", "PUT", "repos/x/y/pulls/12/merge/x"],
      ["api", "-X", "PUT", "https://api.github.com/repos/x/y/pulls/12/merge"],
      ["pr", "merge", "12", "--", "13"],
      ["api", "-X", "PUT", "repos/x/y/pulls/12/merge", "-f", `sha=${h}`, "-f", `sha=${h}`],
      ["api", "-X", "PUT", "repos/x/y/pulls/12/merge", "-f", "body=x"],
      ["api", "-X", "PUT", "repos/x/y/pulls/12/merge", "--input", "b.json"],
      ["api", "-X", "PUT", "repos/x/y/pulls/12/merge", "-H", "x: y"],
      ["api", "-X", "POST", "repos/x/y/pulls/12/merge"],
      ["api", "-X", "PUT", "repos/x/y/pulls/12/merge", "-f", `sha=${h.toUpperCase()}`],
    ]) expect([argv, plainMergeOf(argv)]).toEqual([argv, null]);
  });
});

describe("the forms gh accepts", () => {
  test("the alias new, a flag before the subcommand, a value attached to its flag, a body that starts like a flag", () => {
    for (const argv of [
      ["issue", "new", "-b", secret],
      ["pr", "new", "--title", "題", "--body", secret],
      ["issue", "-R", "o/r", "comment", "1", "--body", secret],
      ["issue", "--label", "bug", "create", "--body", secret],
      ["issue", "comment", "1", `-b=${secret}`],
      ["issue", "comment", "1", `-b${secret}`],
      ["api", "repos/o/r/issues/1/comments", `-fbody=${secret}`],
      ["api", "repos/o/r/issues/1/comments", `--raw-field=body=${secret}`],
      ["issue", "comment", "1", "--body", `--note=${secret}`],
      ["pr", "review", "1", "-cb", secret],
      ["pr", "create", "-db", secret, "-t", "x"],
      ["pr", "create", "-eb", secret, "-t", "x"],
      ["api", "repos/o/r/issues/1/comments", "-if", `body=${secret}`],
      // the value of a flag this guard does not list is not read as more flags
      ["pr", "create", "-Hfeat", "--body", secret],
      ["pr", "create", "-Bdevelopment", "-b", secret],
      ["issue", "create", "-lb", "-b", secret],
    ]) {
      expect({ argv, r: run(argv) }).toMatchObject({ argv, r: { code: 1, called: null } });
    }
  }, 30_000); // time assumption (a flake): a bun process per form, over the 5 s default under load (5039 ms failed; docs/design/perf.md "Test flakiness")

  test("a body sent as JSON is read string by string, with its own line breaks", () => {
    const file = join(dir, "input.json");
    writeFileSync(file, JSON.stringify({ body: `device code:\n${code}`, labels: ["x"] }));
    const r = run(["api", "repos/o/r/issues", "--input", file]);
    expect(r).toMatchObject({ code: 1, called: null });
    expect(r.err).toContain("device-code、2 行目");
  });

  test("a file that cannot be read does not drop the check of the other texts", () => {
    expect(run(["issue", "create", "--title", "x", "--body", secret, "--body-file", join(dir, "none.md")])).toMatchObject({ code: 1, called: null });
  });

  test("the standard input reaches gh byte for byte", () => {
    if (existsSync(log)) rmSync(log);
    const bytes = new Uint8Array([0xff, 0xfe, 0x00, 0x01, 0x61]);
    const raw = join(dir, "raw.bin");
    writeFileSync(join(dir, "gh-bytes"), `#!/usr/bin/env bun\nawait Bun.write(${JSON.stringify(raw)}, await Bun.stdin.bytes());\n`);
    chmodSync(join(dir, "gh-bytes"), 0o755);
    const bin = join(dir, "bytes");
    mkdirSync(bin, { recursive: true });
    copyFileSync(join(dir, "gh-bytes"), join(bin, "gh"));
    chmodSync(join(bin, "gh"), 0o755);
    const p = Bun.spawnSync([GUARD, "api", "x", "--input", "-"], { env: { ...process.env, PATH: `${dirname(GUARD)}:${bin}:${process.env.PATH}` }, stdin: bytes, stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    expect([...readFileSync(raw)]).toEqual([...bytes]);
  });

  test("a body file that is a pipe is read once and handed on as a file with the same text", () => {
    const p = Bun.spawnSync(["bash", "-c", `"$0" issue comment 1 --body-file <(printf 'hello body\\n'); echo "exit=$?"`, GUARD], { env: { ...process.env, BACKLOG_URL: undefined, PATH: `${dirname(GUARD)}:${dir}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
    expect(p.stdout.toString()).toContain("exit=3");
    const called = JSON.parse(readFileSync(log, "utf8")) as { argv: string[] };
    expect(called.argv.slice(0, 4)).toEqual(["issue", "comment", "1", "--body-file"]);
    expect(called.argv[4]).not.toMatch(/^\/dev\/fd\//);
    // the copy is gone once gh has returned
    expect(existsSync(called.argv[4]!)).toBe(false);
    const stopped = Bun.spawnSync(["bash", "-c", `"$0" issue comment 1 --body-file <(printf '%s\\n' "$1"); echo "exit=$?"`, GUARD, secret], { env: { ...process.env, BACKLOG_URL: undefined, PATH: `${dirname(GUARD)}:${dir}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe" });
    expect(stopped.stdout.toString()).toContain("exit=1");
  });

  test("two checkouts' guards in one PATH: the second is skipped, gh is reached", () => {
    const other = join(dir, "other-kit");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "gh"), readFileSync(GUARD, "utf8"));
    chmodSync(join(other, "gh"), 0o755);
    if (existsSync(log)) rmSync(log);
    const p = Bun.spawnSync([GUARD, "issue", "list"], { env: { ...process.env, PATH: `${dirname(GUARD)}:${other}:${dir}:${process.env.PATH}` }, stdout: "pipe", stderr: "pipe", timeout: 10_000 });
    expect(p.exitCode).toBe(3);
    expect(realCommand("gh", `${dirname(GUARD)}:${other}:${dir}`, GUARD, GUARD_MARK)).toBe(join(dir, "gh"));
  });
});

describe("bodiesOf / realCommand", () => {
  test("the texts of a write; null for what is let through unread", () => {
    const read = (p: string) => (p === "-" ? "in" : p === "none.md" ? null : `file:${p}`);
    const texts = (argv: string[]) => bodiesOf(argv, read)?.map((r) => r.text) ?? null;
    expect(texts(["issue", "create", "-t", "題", "--body-file", "b.md"])).toEqual(["題", "file:b.md"]);
    expect(texts(["issue", "create", "-t", "題", "--body-file", "none.md"])).toEqual(["題"]);
    expect(texts(["api", "x", "-f", "body=a=b", "-F", "n=1", "--field", "t=@-", "-H", "Accept: x", "--jq", ".id"])).toEqual(["a=b", "1", "in"]);
    expect(bodiesOf(["api", "x", "-F", "body=@b.md"], read)).toEqual([{ text: "file:b.md", from: { index: 3, path: "b.md", prefix: "body=@" } }]);
    expect(bodiesOf(["api", "x", "-Fbody=@b.md"], read)).toEqual([{ text: "file:b.md", from: { index: 2, path: "b.md", prefix: "-Fbody=@" } }]);
    expect(texts(["issue", "close", "1", "--comment", "x"])).toEqual(["x"]);
    // one letter means another thing in another subcommand
    expect(texts(["pr", "review", "1", "-c", "-b", "x"])).toEqual(["x"]);
    expect(texts(["pr", "close", "1", "-c", "x"])).toEqual(["x"]);
    expect(texts(["pr", "merge", "1", "-t", "題", "--match-head-commit", "abc", "-A", "a@b"])).toEqual(["題"]);
    expect(texts(["release", "create", "v1", "--notes-start-tag", "v0", "--target", "main", "--generate-notes"])).toBeNull();
    expect(texts(["release", "view", "v1", "-t", "{{.}}"])).toBeNull();
    // the subcommand is found as gh finds it: a name in the value of a flag before it is not the subcommand
    expect(texts(["issue", "--body", "close", "create", "--title", "x"])).toEqual(["close", "x"]);
    expect(texts(["pr", "--body", "close", "merge", "1", "--subject", "x"])).toEqual(["close", "x"]);
    expect(texts(["issue", "list", "--search", "comment", "-t", "x"])).toBeNull();
    // the files of a gist: every argument after create, the one after the id for edit; the standard input only when piped
    expect(texts(["gist", "create", "-p", "a.md", "b.md", "-d", "説明"])).toEqual(["file:a.md", "file:b.md", "説明"]);
    expect(texts(["gist", "edit", "abc", "-r", "x.md", "-f", "y.md", "c.md"])).toEqual(["file:c.md"]);
    expect(texts(["gist", "edit", "abc", "-r", "x.md"])).toBeNull();
    // after `--` an argument that starts with `-` is a file
    expect(texts(["gist", "edit", "abc", "--", "-secret.md"])).toEqual(["file:-secret.md"]);
    expect(texts(["gist", "create", "-d", "x", "--", "-a.md", "--b.md"])).toEqual(["x", "file:-a.md", "file:--b.md"]);
    expect(bodiesOf(["gist", "create"], read, true)).toEqual([{ text: "in" }]);
    expect(bodiesOf(["gist", "create"], read)).toBeNull();
    expect(bodiesOf(["gist", "create", "a.md"], read, true)).toEqual([{ text: "file:a.md", from: { index: 2, path: "a.md", prefix: "" } }]);
    expect(texts(["gist", "list"])).toBeNull();
    expect(texts(["issue", "list", "--search", "x", "-t", "{{.}}"])).toBeNull();
    expect(texts(["repo", "view"])).toBeNull();
    expect(texts([])).toBeNull();
  });

  test("realCommand skips the guard and what cannot be run", () => {
    expect(realCommand("gh", `${dirname(GUARD)}:${dir}`, GUARD, GUARD_MARK)).toBe(join(dir, "gh"));
    expect(realCommand("gh", `${dirname(GUARD)}::/nonexistent`, GUARD, GUARD_MARK)).toBeNull();
  });
});

describe("merge-answer: the gate's yes mark is no longer stopped (the gate reads the person's grant record, not a mark)", () => {
  const HEAD = "0123456789012345678901234567890123456789";
  async function post(argv: string[], opts: { gate?: boolean; down?: boolean; url?: boolean; repo?: boolean } = {}) {
    const tree = mkdtempSync(join(tmpdir(), "ops-kit.gh-guard.answer."));
    const asked: string[] = [];
    const app = opts.down ? null : Bun.serve({ port: 0, fetch: (req) => { if (new URL(req.url).pathname === "/api/ops/github-calls") return new Response(null, { status: 202 }); const u = new URL(req.url); asked.push(u.search); return Response.json({ granted: u.searchParams.get("target") === "12" && u.searchParams.get("kind") === "answer" && u.searchParams.get("repo") === "acme/app" && u.searchParams.get("head") === HEAD }); } });
    try {
      const fake = join(tree, "bin");
      mkdirSync(fake);
      const calls = join(tree, "calls.jsonl");
      writeFileSync(join(fake, "gh"), `#!/usr/bin/env bun\nrequire("node:fs").appendFileSync(${JSON.stringify(calls)}, "x\\n");\n`);
      chmodSync(join(fake, "gh"), 0o755);
      writeFileSync(join(tree, "ops.config.json"), JSON.stringify(opts.gate === false ? {} : { mergeGate: "scripts/merge-gate.ts" }));
      const p = Bun.spawn([GUARD, ...argv], { cwd: tree, env: { ...process.env, GH_REPO: opts.repo === false ? undefined : "acme/app", OPS_KIT_TASK_ID: "t1", BACKLOG_URL: opts.url === false ? undefined : `http://127.0.0.1:${app?.port ?? 1}/api/backlog`, AWS_CONFIG_FILE: awsConfig, PATH: `${dirname(GUARD)}:${fake}:${process.env.PATH}` }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      const [code, err] = [await p.exited, await new Response(p.stderr).text()];
      return { code, err, asked, ran: existsSync(calls) };
    } finally {
      app?.stop(true);
      rmSync(tree, { recursive: true, force: true });
    }
  }
  const mark = `[merge-answer] yes large ${HEAD}`;

  test("a yes mark goes on to gh without a grant and without asking the app; a merge outside the gate still stops", async () => {
    for (const argv of [["pr", "comment", "13", "--body", mark], ["api", "-X", "POST", "repos/x/y/issues/13/comments", "-f", `body=${mark}`], ["pr", "comment", "--body", mark]]) {
      const r = await post(argv);
      // the app is asked about no grant (its only other question here is the list of synced repositories)
      expect([argv, r.code, r.ran, r.asked.some((q) => q.includes("kind="))]).toEqual([argv, 0, true, false]);
    }
    const merge = await post(["pr", "merge", "13", "--rebase"]);
    expect([merge.code, merge.err]).toEqual([1, expect.stringContaining("判定の外でマージするには")]);
  });

  test("the refusal of a merge outside the gate writes its grant line: the PR's number, the other repository's name first", async () => {
    const own = await post(["pr", "merge", "13", "--rebase"]);
    expect(own.err).toContain("停止の grant に書く行: PR #13 を判定の外でマージしてよい");
    const other = await post(["pr", "merge", "5", "-R", "acme/lib", "--rebase"]);
    expect(other.err).toContain("停止の grant に書く行: acme/lib の PR #5 を判定の外でマージしてよい");
  });

  test("mergeHeadOf: the head a merge names, and where gh pr merge takes one", () => {
    const h = "A".repeat(40);
    const api = ["api", "-X", "PUT", "repos/o/a/pulls/12/merge"];
    expect(mergeHeadOf(["pr", "merge", "12", "--match-head-commit", h])).toEqual({ head: h.toLowerCase(), at: 2, carries: true });
    expect(mergeHeadOf(["-R", "o/a", "pr", "merge", `--match-head-commit=${h}`, "12"])).toEqual({ head: h.toLowerCase(), at: 4, carries: true });
    expect(mergeHeadOf(["pr", "merge", "12", "--rebase"])).toEqual({ head: null, at: 2, carries: true });
    // the value of another flag is not the flag; after it, a real flag still counts
    for (const v of ["-t", "--subject", "-b", "--body", "-A", "-R"]) expect(mergeHeadOf(["pr", "merge", "12", v, `--match-head-commit=${h}`]).head).toBeNull();
    expect(mergeHeadOf(["pr", "merge", "12", "-b", "--match-head-commit", "--match-head-commit", h])).toEqual({ head: h.toLowerCase(), at: 2, carries: true });
    expect(mergeHeadOf(["stack", "merge", "12"])).toEqual({ head: null, at: null, carries: false });
    expect(mergeHeadOf(["api", "graphql", "-f", "query=mutation { mergePullRequest }"])).toEqual({ head: null, at: null, carries: false });
    expect(mergeHeadOf(api)).toEqual({ head: null, at: null, carries: true });
    const l = h.toLowerCase();
    for (const f of [["-f", `sha=${l}`], ["-F", `sha=${l}`], ["--field", `sha=${l}`], [`--raw-field=sha=${l}`]]) expect(mergeHeadOf([...api, ...f])).toEqual({ head: l, at: null, carries: true });
    for (const f of [["-f", "sha=abc"], ["-f", `sha=${h}`], ["--input", "b.json"], ["-f", `sha=${l}`, "--input", "b.json"], ["-f", `sha=${l}`, "-f", `sha=${"b".repeat(40)}`]]) expect(mergeHeadOf([...api, ...f]).head).toBeNull();
  });
});

describe("github call: the front tells the app what a Task's gh did", () => {
  let key: string;
  beforeAll(() => {
    key = join(dir, "app-key");
    writeFileSync(key, "k-1\n");
  });
  // the app as a fake: every request it gets is kept; `answer` decides what it says
  const daemon = (answer: (req: Request) => Response | Promise<Response>) => {
    const got: Array<{ url: string; auth: string | null; body: unknown }> = [];
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => (got.push({ url: new URL(req.url).pathname, auth: req.headers.get("authorization"), body: await req.json().catch(() => null) }), answer(req)) });
    return { got, url: `http://127.0.0.1:${server.port}/api/backlog`, stop: () => server.stop(true) };
  };
  const runAsync = async (env: Record<string, string | undefined>, argv = ["pr", "list", "-R", "o/r", "--search", "secret-looking-query"], behind = dir) => {
    const p = Bun.spawn([GUARD, ...argv], { cwd: dir, env: { ...process.env, OPS_KIT_GH_RECORDED: undefined, ...env, AWS_CONFIG_FILE: awsConfig, PATH: `${dirname(GUARD)}:${behind}:${process.env.PATH}` }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code };
  };
  const bare = { BACKLOG_URL: undefined, OPS_KIT_TASK_ID: undefined };

  test("one record reaches the app with the Task's id, its key and the call's fields only; the output and the exit code are gh's", async () => {
    const d = daemon(() => new Response("{}", { status: 202 }));
    try {
      const r = await runAsync({ BACKLOG_URL: d.url, BACKLOG_TOKEN_FILE: key, OPS_KIT_TASK_ID: "task-7" });
      expect(r).toEqual({ out: "from gh\n", err: "", code: 3 });
      expect(d.got.filter((g) => g.url !== "/api/github/wait")).toHaveLength(1);
      expect(d.got.find((g) => g.url === "/api/ops/github-calls")).toMatchObject({ url: "/api/ops/github-calls", auth: "Bearer k-1", body: { op: "pr list", kind: "call", repo: "o/r", ok: false, taskId: "task-7", cost: null, remaining: null } });
      expect(JSON.stringify(d.got.map((g) => g.body))).not.toContain("secret-looking-query");
    } finally {
      d.stop();
    }
  });

  test("an app that is not there, refuses, or does not answer leaves the output and the exit code as they are without the record", async () => {
    const baseline = await runAsync(bare);
    expect(baseline).toEqual({ out: "from gh\n", err: "", code: 3 });
    const gone = daemon(() => new Response("{}"));
    const goneUrl = gone.url;
    gone.stop();
    expect(await runAsync({ BACKLOG_URL: goneUrl, BACKLOG_TOKEN_FILE: key })).toEqual(baseline);
    const refusing = daemon(() => new Response("no", { status: 500 }));
    try {
      expect(await runAsync({ BACKLOG_URL: refusing.url, BACKLOG_TOKEN_FILE: key })).toEqual(baseline);
      expect(refusing.got.map((g) => g.url)).toEqual(["/api/github/wait", "/api/ops/github-calls"]);
    } finally {
      refusing.stop();
    }
    const hanging = daemon(() => new Promise<Response>(() => {}));
    try {
      const started = Date.now();
      expect(await runAsync({ BACKLOG_URL: hanging.url, BACKLOG_TOKEN_FILE: key })).toEqual(baseline);
      expect(Date.now() - started).toBeLessThan(8_000);
    } finally {
      hanging.stop();
    }
    // a key file that cannot be read is the same
    expect(await runAsync({ BACKLOG_URL: "http://127.0.0.1:1/api/backlog", BACKLOG_TOKEN_FILE: join(dir, "none") })).toEqual(baseline);
  }, 30_000); // time assumption (a flake): 5 guard processes in turn, one of them waiting out two 2 s requests to an app that never answers, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  test("a call that ops-kit's own gh already measures (OPS_KIT_GH_RECORDED) is not sent again", async () => {
    const d = daemon(() => new Response("{}", { status: 202 }));
    try {
      expect(await runAsync({ BACKLOG_URL: d.url, BACKLOG_TOKEN_FILE: key, OPS_KIT_GH_RECORDED: "1" })).toEqual({ out: "from gh\n", err: "", code: 3 });
      expect(d.got.filter((g) => g.url !== "/api/github/wait")).toEqual([]);
    } finally {
      d.stop();
    }
  });

  test("a read waits for the app's GitHub wait", async () => {
    const until = Date.now() + 600_000;
    let waiting = true;
    const d = daemon((req) => (new URL(req.url).pathname === "/api/github/wait" && req.method === "GET" ? Response.json(waiting ? { until, reason: "secondary" } : { until: null }) : new Response("{}", { status: 202 })));
    const env = { BACKLOG_URL: d.url, BACKLOG_TOKEN_FILE: key };
    const read = ["pr", "view", "1", "-R", "o/r"];
    const calledGh = () => existsSync(log);
    try {
      // while it waits: the read does not reach gh, and ends with the reason and the time; a write goes
      if (existsSync(log)) rmSync(log);
      const r = await runAsync(env, read);
      expect(r.code).toBe(1);
      expect(r.out).toBe("");
      expect(r.err).toContain(`GitHub の利用制限（secondary）のため ${new Date(until).toISOString()} まで照会しません`);
      expect(calledGh()).toBe(false);
      // a read that never asks GitHub's API (the login kept here, gh's version) goes while it waits
      for (const local of [["auth", "token"], ["--version"], ["pr", "view", "--help"], ["issue", "list", "-h"]]) expect((await runAsync(env, local)).out).toBe("from gh\n");
      // a `-h` that may be a value (after a flag, after `--`) is no help: the read is held
      if (existsSync(log)) rmSync(log);
      for (const held of [["issue", "list", "--search", "-h"], ["search", "issues", "--", "-h"]]) expect((await runAsync(env, held)).code).toBe(1);
      expect(calledGh()).toBe(false);
      const w = await runAsync(env, ["pr", "comment", "1", "-R", "o/r", "-b", "hi"]);
      expect([w.code, w.out]).toEqual([3, "from gh\n"]);
      expect(JSON.parse(readFileSync(log, "utf8")).argv).toEqual(["pr", "comment", "1", "-R", "o/r", "-b", "hi"]);
      // no wait: the read goes, with gh's own output and exit code
      waiting = false;
      expect(await runAsync(env, read)).toEqual({ out: "from gh\n", err: "", code: 3 });
      // the app not reached, or refusing: the same as with no app at all
      const baseline = await runAsync(bare, read);
      const gone = daemon(() => new Response("{}"));
      const goneUrl = gone.url;
      gone.stop();
      expect(await runAsync({ BACKLOG_URL: goneUrl, BACKLOG_TOKEN_FILE: key }, read)).toEqual(baseline);
    } finally {
      d.stop();
    }
  }, 30_000); // time assumption (a flake): 11 guard processes in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  test("a limit a read meets is told to the app as its kind and time only, and gh's stderr and exit code are relayed", async () => {
    const limited = mkdtempSync(join(dir, "limited."));
    writeFileSync(join(limited, "gh"), '#!/bin/sh\necho "first line" >&2\nsleep 0.3\necho "gh: API rate limit exceeded for token ghp_xxx (HTTP 429)" >&2\nexit 1\n', { mode: 0o755 });
    const d = daemon(() => new Response("{}", { status: 202 }));
    try {
      const r = await runAsync({ BACKLOG_URL: d.url, BACKLOG_TOKEN_FILE: key }, ["pr", "view", "1", "-R", "o/r", "--json", "title"], limited);
      expect(r).toEqual({ out: "", err: "first line\ngh: API rate limit exceeded for token ghp_xxx (HTTP 429)\n", code: 1 });
      expect(d.got.filter((g) => g.url === "/api/github/wait" && g.body !== null)).toEqual([expect.objectContaining({ body: { kind: "primary", until: null } })]);
      // a 4xx whose message only has outage-like words is the request's own: nothing is told
      writeFileSync(join(limited, "gh"), '#!/bin/sh\necho "gh: Validation Failed: timeout must be a number (HTTP 422)" >&2\nexit 1\n', { mode: 0o755 });
      const told = d.got.length;
      expect((await runAsync({ BACKLOG_URL: d.url, BACKLOG_TOKEN_FILE: key }, ["pr", "view", "1", "-R", "o/r"], limited)).code).toBe(1);
      expect(d.got.slice(told).filter((g) => g.url === "/api/github/wait" && g.body !== null)).toEqual([]);
    } finally {
      d.stop();
    }
  });

  test("a failed read or write is recorded with its kind, never its text; the output and the exit code are gh's own", async () => {
    const failing = mkdtempSync(join(dir, "failing."));
    const d = daemon(() => new Response("{}", { status: 202 }));
    try {
      for (const [message, failure] of [
        ["gh: API rate limit exceeded for user ID 1 (HTTP 403)", "primary"],
        ["gh: You have exceeded a secondary rate limit (HTTP 403)", "secondary"],
        ["gh: Bad Gateway (HTTP 502)", "transient"],
        ["gh: Bad credentials (HTTP 401)", "auth"],
        ["gh: Not Found (HTTP 404)", null],
      ] as const) {
        writeFileSync(join(failing, "gh"), `#!/bin/sh\necho "partial answer"\necho "${message}" >&2\nexit 4\n`, { mode: 0o755 });
        const own = Bun.spawnSync([join(failing, "gh")], { stdout: "pipe", stderr: "pipe" });
        for (const argv of [["pr", "view", "1", "-R", "o/r"], ["pr", "comment", "1", "-R", "o/r", "-b", "a-body-of-the-comment"]]) {
          const before = d.got.length;
          const r = await runAsync({ BACKLOG_URL: d.url, BACKLOG_TOKEN_FILE: key }, argv, failing);
          expect([message, argv[1], r]).toEqual([message, argv[1], { out: own.stdout.toString(), err: own.stderr.toString(), code: own.exitCode }]);
          const records = d.got.slice(before).filter((g) => g.url === "/api/ops/github-calls").map((g) => g.body as { op: string; failure: string | null });
          expect([message, records.map((m) => [m.op, m.failure])]).toEqual([message, [[`pr ${argv[1]}`, failure]]]);
          for (const text of [message, "a-body-of-the-comment", "partial answer"]) expect(JSON.stringify(records)).not.toContain(text);
        }
      }
    } finally {
      d.stop();
    }
  }, 30_000); // time assumption (a flake): 10 guard processes and 5 runs of the fake gh in turn, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  test("a long stderr reaches a late reader whole, and a gh ended by a signal has the exit code it has without the record", async () => {
    const odd = mkdtempSync(join(dir, "odd."));
    const d = daemon(() => new Response("{}", { status: 202 }));
    const env = { BACKLOG_URL: d.url, BACKLOG_TOKEN_FILE: key };
    const write = ["pr", "comment", "1", "-R", "o/r", "-b", "hi"];
    try {
      writeFileSync(join(odd, "gh"), `#!/usr/bin/env bun\nprocess.stderr.write("x".repeat(3_000_000));\nprocess.exitCode = 1;\n`, { mode: 0o755 });
      const p = Bun.spawn([GUARD, ...write], { cwd: dir, env: { ...process.env, OPS_KIT_GH_RECORDED: undefined, ...env, AWS_CONFIG_FILE: awsConfig, PATH: `${dirname(GUARD)}:${odd}:${process.env.PATH}` }, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
      await Bun.sleep(2_000);
      expect([(await new Response(p.stderr).arrayBuffer()).byteLength, await p.exited]).toEqual([3_000_000, 1]);
      writeFileSync(join(odd, "gh"), "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
      for (const argv of [write, ["pr", "view", "1", "-R", "o/r"]]) expect([argv[1], (await runAsync(env, argv, odd)).code]).toEqual([argv[1], (await runAsync(bare, argv, odd)).code]);
    } finally {
      d.stop();
    }
  }, 30_000); // time assumption (a flake): 5 guard processes in turn and a fixed 2 s wait before the first one's stderr is read, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  test("a process gh leaves behind with stderr open does not hold the front", async () => {
    const left = mkdtempSync(join(dir, "left."));
    const pids = join(left, "pids");
    writeFileSync(join(left, "gh"), `#!/bin/sh\nsleep 20 >/dev/null &\necho $! >> "${pids}"\necho "gh: done" >&2\nexit 2\n`, { mode: 0o755 });
    const d = daemon(() => new Response("{}", { status: 202 }));
    try {
      for (const argv of [["pr", "view", "1", "-R", "o/r"], ["pr", "comment", "1", "-R", "o/r", "-b", "hi"]]) {
        const started = Date.now();
        expect([argv[1], await runAsync({ BACKLOG_URL: d.url, BACKLOG_TOKEN_FILE: key }, argv, left)]).toEqual([argv[1], { out: "", err: "gh: done\n", code: 2 }]);
        expect(Date.now() - started).toBeLessThan(5_000);
      }
    } finally {
      d.stop();
      // the sleeps this test started
      for (const pid of existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n") : []) {
        try {
          process.kill(Number(pid));
        } catch {}
      }
    }
  }, 60_000); // time assumption (a flake): 2 guard processes in turn, each waiting up to 1 s for the stderr a left process holds open, over the 5 s default under load (docs/design/perf.md "Test flakiness")

  test("a process gh leaves behind that writes to stderr without a pause does not hold the front", async () => {
    const noisy = mkdtempSync(join(dir, "noisy."));
    const pids = join(noisy, "pids");
    // it ends by itself after 10 seconds, whatever the front does
    writeFileSync(join(noisy, "gh"), `#!/bin/sh\ntimeout 10 yes </dev/null 1>&2 &\necho $! >> "${pids}"\nexit 2\n`, { mode: 0o755 });
    const d = daemon(() => new Response("{}", { status: 202 }));
    try {
      const started = Date.now();
      const p = Bun.spawn([GUARD, "pr", "comment", "1", "-R", "o/r", "-b", "hi"], { cwd: dir, env: { ...process.env, OPS_KIT_GH_RECORDED: undefined, BACKLOG_URL: d.url, BACKLOG_TOKEN_FILE: key, AWS_CONFIG_FILE: awsConfig, PATH: `${dirname(GUARD)}:${noisy}:${process.env.PATH}` }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      expect(await p.exited).toBe(2);
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      d.stop();
      // the process this test started
      for (const pid of existsSync(pids) ? readFileSync(pids, "utf8").trim().split("\n") : []) {
        try {
          process.kill(Number(pid));
        } catch {}
      }
    }
  }, 30_000);

  test("the front's own question that fails is recorded with its kind", async () => {
    const tree = mkdtempSync(join(dir, "asks."));
    writeFileSync(join(tree, "gh"), `#!/bin/sh\necho "gh: Bad credentials (HTTP 401)" >&2\nexit 1\n`, { mode: 0o755 });
    writeFileSync(join(tree, "ops.config.json"), JSON.stringify({ publicSync: { target: "acme/widget" } }));
    const d = daemon(() => new Response("{}", { status: 202 }));
    try {
      const p = Bun.spawn([GUARD, "pr", "comment", "1", "-b", "hi"], { cwd: tree, env: { ...process.env, OPS_KIT_GH_RECORDED: undefined, GH_REPO: undefined, BACKLOG_URL: d.url, BACKLOG_TOKEN_FILE: key, AWS_CONFIG_FILE: awsConfig, PATH: `${dirname(GUARD)}:${tree}:${process.env.PATH}` }, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      await p.exited;
      const records = d.got.filter((g) => g.url === "/api/ops/github-calls").map((g) => g.body as { op: string; failure: string | null });
      expect(records[0]).toMatchObject({ op: "repo view", failure: "auth" });
    } finally {
      d.stop();
    }
  });
});
