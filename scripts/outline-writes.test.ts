// test-reads: scripts/ ops-kit/src/ packages/ apps/web/src/ aws/ rescue/ container/ .github/workflows/
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { buildDetails } from "./outline-details.ts";
import { writesOf } from "./outline-writes.ts";

const root = mkdtempSync(join(tmpdir(), "outline-writes."));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Puts the files and answers what is read from them as `file:line to`. */
function read(files: Record<string, string[]>): string[] {
  for (const [file, lines] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), `${lines.join("\n")}\n`);
  }
  return writesOf(root, Object.keys(files)).map((w) => `${w.file}:${w.line} ${w.to}`);
}

const at = (file: string, ...to: [number, string][]) => to.map(([line, what]) => `${file}:${line} ${what}`);

test("a file write of node:fs and Bun, with the expression of its path", () => {
  const got = read({
    "a.ts": [
      'import { appendFileSync, copyFileSync, renameSync, writeFileSync } from "node:fs";',
      'writeFileSync(join(dir, "a.json"), text);',
      "appendFileSync(log, line);",
      "renameSync(draft, path);",
      "copyFileSync(from, `${to}/x`);",
      "await Bun.write(out, page);",
      "await Bun.write(Bun.stderr, text);",
      "fs.writeFileSync(",
      "  somethingThatIsFarTooLongToBeShownOnAFigure(withOne, argument, andAnother, andAnotherAgain),",
      "  text,",
      ");",
      "tasks.rename(id, title);",
    ],
    "b.ts": ['import { statSync } from "node:fs";', "export class Tasks {", "  rename(id: string, title: string) {}", "}"],
  });
  expect(got).toEqual(
    at("a.ts", [2, 'マシンのファイル: join(dir, "a.json")'], [3, "マシンのファイル: log"], [4, "マシンのファイル: path"], [5, "マシンのファイル: `${to}/x`"], [6, "マシンのファイル: out"], [8, "マシンのファイル"]),
  );
});

test("gh: the commands and the API calls that write, and none that reads", () => {
  const got = read({
    "a.ts": [
      'await run(["gh", "issue", "comment", n, "-R", repo, "--body", body]);',
      'await run(["gh", "pr", "view", n, "--json", "state"]);',
      'await run(["gh", "pr", "create", "-R", repo]);',
      'await gh.run(["release", "upload", tag, file]);',
      'await gh(["api", "-X", "POST", `repos/${repo}/issues/${n}/comments`, "-f", `body=${body}`]);',
      'await gh(["api", "-X", "GET", `repos/${repo}/pulls`, "-f", "state=open"]);',
      'await gh(["api", `repos/${repo}/pulls/${n}`]);',
      'await call(gh, [repo(`/issues/${n}`), "-X", "PATCH", "-f", "state=closed"]);',
      'await gh(["api", "graphql", "-f", "query=query { viewer { login } }"]);',
      'await gh.graphql("mutation($i:ID!){ deleteIssueComment(input:{id:$i}){ clientMutationId } }", { i });',
      'await gh.api(`repos/${repo}/labels`, { method: "POST", body });',
      'await gh.api(`repos/${repo}/labels?per_page=100`);',
      "await gh([group, verb, ...rest]);",
      'const KINDS = ["issue", "comment", "project-item"];',
    ],
    "b.sh": ['gh pr close "$PR_URL"', 'n="$(gh pr view 1 --json number -q .number)"', "gh release create v1 \\", '  --title "v1"', 'echo "open it with gh pr create"'],
    ".github/workflows/c.yml": ["    - run: gh issue close 1", "    - run: gh issue view 1", "      name: gh pr merge is not run here"],
  });
  expect(got).toEqual([
    ...at("a.ts", [1, "GitHub の Issue"], [3, "GitHub の PR"], [4, "GitHub の Release"], [5, "GitHub の Issue"], [8, "GitHub の Issue"], [10, "GitHub"], [11, "GitHub"]),
    ...at("b.sh", [1, "GitHub の PR"], [3, "GitHub の Release"]),
    ...at(".github/workflows/c.yml", [1, "GitHub の Issue"]),
  ]);
});

test("gh: a subcommand that only reads is no write, also one of a group that is seldom used", () => {
  const got = read({
    "a.sh": ["gh secret list", "gh project field-list 1 --owner o", "gh config get editor", "gh gist view abc", "gh issue develop 1 --list", "gh secret set NAME --body x", "gh project item-edit --id x", "gh workflow run ci.yml", "gh issue artifact list 1", "gh issue artifact create 1 a.html"],
    "b.sh": ["gh api --hostname github.com graphql -f query='query { viewer { login } }'", "gh api --cache 1h -X POST repos/o/r/issues/1/comments -f body=x"],
  });
  expect(got).toEqual([...at("a.sh", [6, "GitHub"], [7, "GitHub"], [8, "GitHub"], [10, "GitHub の Issue"]), ...at("b.sh", [2, "GitHub の Issue"])]);
});

test("a shell file: what looks like a here-document hides none of the writes after it", () => {
  const got = read({
    "a.sh": ['grep -q ok <<<"ready"', "git push origin main"],
    "b.sh": ["mask=$((1<<bits))", "git push origin main", "((mask = (1 << bits) - 1))", "git push origin main"],
    "c.sh": ['x="$( (git push origin main) )"', "cat <<EOF", "git push", "EOF", "git push origin main"],
  });
  expect(got).toEqual([...at("a.sh", [2, "git の push"]), ...at("b.sh", [2, "git の push"], [4, "git の push"]), ...at("c.sh", [1, "git の push"], [5, "git の push"])]);
});

test("git and aws: what writes, and none of what reads", () => {
  const got = read({
    "a.ts": [
      'git("push", "origin", tag);',
      'git(repo, "tag", "--points-at", sha);',
      'git(repo, "tag", tag, sha);',
      'git(["log", "--oneline"]);',
      'await run(["git", "-c", "user.name=a", "commit", "-qm", "x"]);',
      'await run(["git", "push", "--dry-run", url]);',
      'aws(["iam", "attach-role-policy", "--role-name", name]);',
      'aws(["iam", "list-attached-role-policies", "--role-name", name]);',
      "await d.s3.send(new PutObjectCommand({ Bucket }));",
      "await d.s3.send(new GetObjectCommand({ Bucket }));",
      'const kinds = ["sso", "deploy"];',
    ],
    "b.sh": [
      'aws s3 cp "$OUT/x" "s3://$BUCKET/x"',
      'aws s3 cp "s3://$BUCKET/x" "$OUT/x"',
      "tar -c . | aws s3 cp - \"$DEST/a.tar\"",
      "aws ssm get-parameter --name /x",
      "aws ec2 describe-instances",
      'ERR="$(aws s3api put-object --bucket "$B" 2>&1)" || [[ $ERR == *Failed* ]]',
      "IFS=$'\\t' read -r a b",
      "git -C \"$d\" commit -qm x",
      "git log --oneline",
      "cat <<EOF",
      "git push",
      "EOF",
    ],
    "c.yaml": ["  Commands:", "    - 'aws s3 cp out.zip \"s3://${Data}/out.zip\"'", "  Description: run aws cloudformation deploy by hand"],
  });
  expect(got).toEqual([
    ...at("a.ts", [1, "git の push"], [3, "git のタグ"], [5, "git のコミット"], [7, "AWS: iam"], [9, "AWS: s3"]),
    ...at("b.sh", [1, "AWS: s3"], [3, "AWS: s3"], [6, "AWS: s3"], [8, "git のコミット"]),
    ...at("c.yaml", [2, "AWS: s3"]),
  ]);
});

test("a request that is not a GET, and a notification", () => {
  const got = read({
    "a.ts": [
      'await fetch(`${base}/api/tasks`, { method: "POST", body });',
      'await fetch(url, { method: "GET" });',
      'await api("PATCH", `/${n}`, body);',
      'await call(context, "POST", "/api/settings", body);',
      'type Method = { method: "POST" | "DELETE" };',
      "new Notification(title);",
    ],
    "b.sh": ['curl -fsS -X POST "$url" -d "$body"', 'curl -fsS "$url"', 'curl -fsS -G --data-urlencode "q=x" "$url"', 'curl --get -d "q=x" "$url"', 'curl -fsS -d "$body" "$url"'],
    "c.yml": ['  - "git push origin main"'],
  });
  expect(got).toEqual([
    ...at("a.ts", [1, "HTTP の要求: ${base}/api/tasks"], [3, "HTTP の要求: /${n}"], [4, "HTTP の要求: /api/settings"], [6, "通知"]),
    ...at("b.sh", [1, "HTTP の要求"], [5, "HTTP の要求"]),
    ...at("c.yml", [1, "git の push"]),
  ]);
});

test("comments, the words in a string, tests, fixtures, type declarations and documents are no writes", () => {
  const lines = ['await run(["gh", "pr", "merge", n]);', 'writeFileSync(file, text); // and "git push"'];
  const got = read({
    "a.ts": [
      'import { writeFileSync } from "node:fs";',
      "// writeFileSync(file, text)",
      '/* await run(["gh", "pr", "merge", n]); */',
      "/**",
      ' * git("push", "origin")',
      " */",
      'throw new Error("run gh pr create, then writeFileSync(file) and git push");',
      "const script = `await Bun.write(out, page) && gh pr merge`;",
      "const quote = /writeFileSync\\(/;",
    ],
    "b.sh": ["# gh pr merge 1", "# merge by hand (gh pr merge 1); git push", 'echo "gh pr merge 1; git push"', "  # aws s3 rm s3://x/y"],
    "src/c.test.ts": lines,
    "src/fixtures/d.ts": lines,
    "scripts/e-e2e.ts": lines,
    "src/f.d.ts": lines,
    "docs/g.md": ["gh pr merge 1"],
  });
  expect(got).toEqual([]);
});

test("this repository: the details give the line a script comments on a PR with, and none for the lines that only read it", () => {
  const repo = resolve(import.meta.dir, "..");
  const file = "scripts/post-audit.ts";
  const source = readFileSync(join(repo, file), "utf8").split("\n");
  const writes = buildDetails(repo).writes.filter((w) => w.file === file);
  expect(writes.filter((w) => w.to === "GitHub の PR").map((w) => source[w.line - 1]!.includes('"pr", "comment"'))).toEqual([true]);
  const reads = source.flatMap((l, i) => (l.includes('["gh", "api"') || l.includes('["gh", "pr", "diff"') ? [i + 1] : []));
  expect(reads.length).toBeGreaterThan(0);
  expect(writes.filter((w) => reads.includes(w.line))).toEqual([]);
}, 30_000);
