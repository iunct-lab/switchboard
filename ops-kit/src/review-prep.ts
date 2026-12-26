/**
 * `ops-kit review-prep <PR> --out <dir>`: the material a main review reads, made by the command instead of by the shell
 * blocks of the skill's "1. 材料を用意する" (cross-runner-review). The result is the same: the PR's head branch cloned
 * into `<dir>`, the dependencies prepared, and under `<dir>/_review/` the files the instruction names. The instruction
 * (`prompt.md`) is not copied: it is read from the skill's heredoc and rendered, so editing the skill changes it.
 * A local change (not a PR) is not handled.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { renderConditions, type Conditions } from "./conditions.ts";
import { addedLines, handledFindings, oldPathHits, oldPathsReport, type Hit, type InlineComment } from "./review-material.ts";

const HEREDOC_OPEN = /^cat > "\$M\/prompt\.md" <<'PROMPT'\s*$/;
const HEREDOC_CLOSE = "PROMPT";

/** The review instruction: the skill's `prompt.md` heredoc rendered with `conds`. Throws when the skill has no such heredoc (a terminated one). */
export function reviewPrompt(skillText: string, conds: Conditions): string {
  const lines = skillText.split("\n");
  const open = lines.findIndex((l) => HEREDOC_OPEN.test(l));
  if (open < 0) throw new Error("スキルに prompt.md の heredoc（cat > \"$M/prompt.md\" <<'PROMPT'）がありません");
  const close = lines.findIndex((l, i) => i > open && l === HEREDOC_CLOSE);
  if (close < 0) throw new Error("スキルの prompt.md の heredoc に終わりの行（PROMPT）がありません");
  return renderConditions(lines.slice(open + 1, close).join("\n"), conds, "cross-runner-review/SKILL.md（prompt.md）").replace(/\n*$/, "\n");
}

/** What the command touches outside the files it writes; the tests answer for it. */
export interface PrepIo {
  /** `gh <args>` (run from the caller's directory); resolves to stdout, throws on failure. */
  gh(args: string[]): Promise<string>;
  /** `git <args>` in `cwd`, synchronously; exit codes not in `ok` throw. */
  git(cwd: string, args: string[], ok?: number[]): string;
  /** A command in `cwd`; never throws for a non-zero exit. */
  run(cwd: string, cmd: string[]): Promise<{ code: number; out: string; err: string }>;
  /** `ops-kit backlog view <n> --fresh`. */
  view(n: number): Promise<string>;
}

export interface PrepOptions {
  pr: number;
  /** The clone's place (`<name>.review<PR>`), decided by the caller. It is emptied first. */
  out: string;
  repo: string;
  /** The skill's text (`reviewPrompt` reads the instruction from it). */
  skillText: string;
  /** The merge gate: the script and the directory it runs in (the repository with the `ops.config.json`); null = none. */
  gate: { dir: string; script: string } | null;
  /** The command that prepares dependencies in the clone, from the repository's own settings; null = none to run. */
  install: string | null;
  /** The caller's directory: `out` may not be it or contain it. */
  cwd?: string;
}

/** The Task a PR closes, read as the skill does: `Closes #N`, else `Refs #N`, else a line `Backlog-Task: N`. */
export function taskOf(prMd: string): number | null {
  const text = prMd.replace(/\r/g, "");
  const m = /Closes #(\d+)/.exec(text) ?? /Refs #(\d+)/.exec(text) ?? /^Backlog-Task: (\d+)$/m.exec(text);
  return m ? Number(m[1]) : null;
}

/** The number a head branch names (`sb/<N>-…`, a bundle's `sb/bundle-<N>-…`), by the same rule the app uses to find a pull request's PBI. */
export function branchIssueOf(headRefName: string): number | null {
  const m = /^sb\/(?:bundle-)?(\d+)-/.exec(headRefName);
  return m ? Number(m[1]) : null;
}

/** Whether the `labels:` line of a `backlog view` output carries `label`. */
function hasLabel(md: string, label: string): boolean {
  const labels = md.split("\n").find((l) => l.startsWith("labels:"));
  return labels !== undefined && labels.split(/[\s,]+/).includes(label);
}

/** Whether a `backlog view` output is a PBI: its `labels:` line carries `type:pbi`. */
export function isPbiView(md: string): boolean {
  return hasLabel(md, "type:pbi");
}

/** Whether a `backlog view` output is a Task: its `labels:` line carries `type:task`. */
export function isTaskView(md: string): boolean {
  return hasLabel(md, "type:task");
}

/** The first `#N` under `## 親 PBI`. */
export function parentOf(taskMd: string): number | null {
  let inside = false;
  for (const l of taskMd.split("\n")) {
    if (/^## 親 PBI/.test(l)) inside = true;
    else if (inside) {
      const m = /#(\d+)/.exec(l);
      if (m) return Number(m[1]);
    }
  }
  return null;
}

/** The request under `## 元要望` in the PBI ("なし…" = none). */
export function requestOf(pbiMd: string): number | null {
  let inside = false;
  for (const l of pbiMd.split("\n")) {
    if (/^## 元要望/.test(l)) inside = true;
    else if (/^## /.test(l)) inside = false;
    else if (inside) {
      if (l.startsWith("なし")) return null;
      const m = /#(\d+)/.exec(l);
      if (m) return Number(m[1]);
    }
  }
  return null;
}

/** The lines from the heading `## Design rules` through `## License` of the README. */
export function designRulesOf(readme: string): string {
  const lines = readme.split("\n");
  const from = lines.findIndex((l) => l.startsWith("## Design rules"));
  if (from < 0) return "";
  const to = lines.findIndex((l, i) => i > from && l.startsWith("## License"));
  return lines.slice(from, to < 0 ? undefined : to + 1).join("\n") + "\n";
}

/** Splits a command line the repository's settings give (`a b "c d"`); the install command has no shell syntax. */
function words(cmd: string): string[] {
  return [...cmd.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
}

/** Makes the material; throws an Error whose message is the one-line reason when it cannot. */
export async function prepareReview(io: PrepIo, o: PrepOptions): Promise<void> {
  const out = resolve(o.out);
  const here = resolve(o.cwd ?? process.cwd());
  if (out === sep || out === here || here.startsWith(out + sep)) throw new Error(`--out ${o.out} は今の作業フォルダを含むので作り直せません`);
  const n = String(o.pr);
  const prompt = reviewPrompt(o.skillText, { mergeGate: o.gate ? "on" : "off" });
  const info = JSON.parse(await io.gh(["pr", "view", n, "-R", o.repo, "--json", "headRefName,baseRefName,number,title,body,url"])) as {
    headRefName: string;
    baseRefName: string;
    number: number;
    title: string;
    body: string;
    url: string;
  };
  const prMd = `# PR #${info.number} ${info.title}\n${info.url}\n\n${info.body}\n`;
  const marked = taskOf(prMd);

  rmSync(out, { recursive: true, force: true });
  await io.gh(["repo", "clone", o.repo, out, "--", "-q", "--branch", info.headRefName]);
  const notes: string[] = [];
  if (o.install === null) notes.push("dependencies: not prepared (the repository's settings give no command)");
  else {
    // like the skill's `|| echo`: a command that fails, or cannot even start, is noted and the material goes on
    const r = await io.run(out, words(o.install)).catch((e: unknown) => ({ code: -1, out: "", err: e instanceof Error ? e.message : String(e) }));
    notes.push(r.code === 0 ? `dependencies: prepared with \`${o.install}\`` : `dependencies: \`${o.install}\` failed (exit ${r.code}): ${r.err.trim().split("\n").at(-1) ?? ""}`);
  }

  // the branch may track `_review/` (files, or links leading out of the clone): drop it whole, so every write lands in a
  // fresh folder of ours and no file the command leaves out stays as the branch wrote it
  const m = join(out, "_review");
  rmSync(m, { recursive: true, force: true });
  mkdirSync(m);
  const put = (name: string, text: string) => writeFileSync(join(m, name), text);
  put("pr.md", prMd);
  put("diff.patch", await io.gh(["pr", "diff", n, "-R", o.repo]));
  let task = marked;
  // the view of `task` when the branch name already had it read, so the issue is not read twice
  let branchMd: string | null = null;
  const fromBranch = marked === null ? branchIssueOf(info.headRefName) : null;
  // why the branch's number gave nothing to read, when a reviewer should know it (a failed read may be a Task that is missing here)
  let unread = "";
  if (fromBranch !== null) {
    const md = await io.view(fromBranch).catch((e: unknown) => {
      unread = `The branch name points at #${fromBranch}, which could not be read (${(e instanceof Error ? e.message : String(e)).split("\n")[0]}).`;
      return "";
    });
    // any other issue (a request, say) is not what the pull request carries out
    if (isTaskView(md) && parentOf(md) === null) unread = `The branch name points at Task #${fromBranch}, which has no parent PBI.`;
    else if (isTaskView(md) || isPbiView(md)) {
      task = fromBranch;
      branchMd = md;
      notes.push(`task: #${fromBranch}, read from the branch name (the description names none)`);
    }
  }
  let pbiMd: string | null = null;
  // null: neither the description nor the branch names a Task or a PBI (a pull request a schedule or a script opened). Its material is made all the same; the reviewer judges the intent by pr.md
  if (task === null) {
    // the prompt names both files, so each holds a line that says why it is empty
    const none = "This pull request names no Task (no `Closes #N`, `Refs #N` or `Backlog-Task: N` in its description, and its branch name gives no Task or PBI to read), so there is no Task and no PBI to read. Judge its intent by `pr.md`.\n" + (unread && `${unread}\n`);
    put("task.md", none);
    put("pbi.md", none);
    notes.push(`task: none (the pull request names no Task)${unread && `. ${unread}`}`);
  } else {
    const taskMd = branchMd ?? (await io.view(task));
    if (isPbiView(taskMd)) {
      // the pull request names a PBI itself (a bundle of its Tasks in one PR): the PBI is the material, there is no Task
      put("task.md", `This pull request names PBI #${task} directly, not a Task. Read the PBI in \`pbi.md\`.\n`);
      pbiMd = taskMd;
      put("pbi.md", pbiMd);
      notes.push(`task: none (the pull request names PBI #${task})`);
    } else {
      put("task.md", taskMd);
      const pbi = parentOf(taskMd);
      if (pbi === null) throw new Error(`Task #${task} の「## 親 PBI」に #N がありません`);
      pbiMd = await io.view(pbi);
      put("pbi.md", pbiMd);
    }
  }
  const readme = join(out, "README.md");
  put("design-rules.md", existsSync(readme) ? designRulesOf(readFileSync(readme, "utf8")) : "");
  const docs = join(out, "docs/design");
  put("design-docs.txt", existsSync(docs) ? readdirSync(docs).sort().join("\n") + "\n" : "");

  const pages = JSON.parse(await io.gh(["api", "--paginate", "--slurp", `repos/${o.repo}/pulls/${n}/comments`])) as InlineComment[][];
  const view = JSON.parse(await io.gh(["pr", "view", n, "-R", o.repo, "--json", "comments"])) as { comments: Array<{ body: string }> };
  const handled = handledFindings(pages.flat(), view.comments.map((c) => c.body), "review");
  if (handled) put("handled.md", handled);

  const base = `origin/${info.baseRefName}`;
  const added = addedLines(io.git(out, ["diff", "-U0", "--no-color", "--no-ext-diff", `${base}...HEAD`]));
  const hitsFor = (ws: string[]): Hit[] => oldPathHits(io.git(out, ["grep", "-n", "-I", "-F", "--no-color", ...ws.flatMap((w) => ["-e", w])], [0, 1]), added);
  const oldPaths = oldPathsReport(prMd, hitsFor).text;
  if (oldPaths) put("old-paths.md", oldPaths + "\n");

  if (o.gate) {
    // like the skill: an empty answer leaves the file out, and the gate's exit code does not stop the material
    const ask = async (flag: string, file: string) => {
      const r = await io.run(o.gate!.dir, ["bun", o.gate!.script, n, flag]);
      if (r.out.trim() !== "") put(file, r.out);
      if (r.code !== 0) notes.push(`merge gate ${flag}: exit ${r.code}`);
      return r.out.trim() !== "";
    };
    await ask("--scope", "scope.md");
    await ask("--viewpoints", "viewpoints.md");
    // read even with no viewpoint now: a fix can bring one, and the follow-up round (step 4) makes only the viewpoints again
    const req = pbiMd === null ? null : requestOf(pbiMd);
    if (req !== null) put("request.md", await io.view(req));
  }
  put("prompt.md", prompt);
  put("prep.md", notes.join("\n") + "\n");
}
