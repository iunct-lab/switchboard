/**
 * A fake GitHub for the backlog's send and import tests: its Issues, Project items and every write; `fail`
 * answers a call instead of it (after carrying it out when `after`). `now` = the time its answers are dated.
 * `fail` with `field`: the mutation of an item's fields is carried out but for that field, which is answered as GitHub
 * answers one alias it refused (200, `errors[].path` = the alias).
 */
import type { GhRunner } from "./backlog-gh.ts";

export type Issue = { node_id: string; number: number; title: string; body: string; state: string; stateReason?: string | null; labels: string[]; parent: number | null; milestone?: number | null; closedAt?: string | null; comments: Array<{ node_id: string; body: string; created_at: string }> };

/** The Project's Status options; option `o<n>` is the n-th. */
const STATUS = ["Backlog", "Ready", "In progress", "In review", "Done"];
type FieldDef = { id: string; name: string; dataType: string; options?: Array<{ id: string; name: string }> };

export function fakeGithub(now: () => number) {
  const issues = new Map<number, Issue>([
    [12, { node_id: "I_12", number: 12, title: "PBI", body: "本文", state: "OPEN", labels: ["type:pbi", "needs-decision"], parent: null, comments: [] }],
    [3, { node_id: "I_3", number: 3, title: "親", body: "", state: "OPEN", labels: ["type:pbi"], parent: null, comments: [] }],
  ]);
  const milestones = [{ number: 7, title: "Phase 2" }];
  const items = new Map<string, { issue: string; fields: Record<string, string | number | null> }>([["PVTI_I_12", { issue: "I_12", fields: { Status: "Backlog" } }]]);
  const writes: string[] = [];
  const fail: Array<{ match: (a: string[]) => boolean; status: number; headers?: string; after?: boolean; stderr?: string; field?: string }> = [];
  // the Project's fields (a test adds its own)
  const fields: FieldDef[] = [{ id: "F_s", name: "Status", dataType: "SINGLE_SELECT", options: STATUS.map((name, n) => ({ id: `o${n + 1}`, name })) }, { id: "F_sp", name: "Story Points", dataType: "NUMBER" }];
  // an item's fields as a read asks for them: one alias each (`f0: fieldValueByName(name:$n0)`)
  const read = (q: string, v: Record<string, any>) => Object.fromEntries([...q.matchAll(/(f\d+): fieldValueByName\(name:\$(n\d+)\)/g)].map(([, alias, name]) => [alias, items.get(v.i)?.fields[v[name!]] != null ? { name: items.get(v.i)!.fields[v[name!]] } : null]));
  // GitHub's edit history: who wrote which field to what, when (`deleted`: the revision's content is gone)
  const history: Array<{ issue: number; by: string; at: string; field: string; value?: unknown; deleted?: boolean }> = [];
  // autoAdd: the Project's own auto-add puts a new Issue in it, and an add of one already there is refused as GitHub does
  // next: the number GitHub gives the next Issue made (0 = 100 + how many it has)
  // private: what `repos/acme/app` answers as the repository's visibility
  const state = { viewer: "me", historyNext: false, editsNext: false, wrote: new Set<string>(), autoAdd: false, next: 0, private: true };
  // Issue artifacts by Issue number: the name, and what `gh issue artifact create` was given (a file path or a URL)
  const artifacts = new Map<number, Array<{ name: string; from: string }>>();
  const artifactCalls: string[][] = [];
  const ok = (body: unknown) => ({ code: 0, stdout: `HTTP/2.0 200 OK\ncontent-type: application/json\ndate: ${new Date(now()).toUTCString()}\n\n${JSON.stringify(body)}`, stderr: "" });
  const byId = (id: string) => [...issues.values()].find((i) => i.node_id === id)!;
  const gh: GhRunner = async (args) => {
    const v: Record<string, any> = {};
    for (let k = 0; k < args.length; k++) if (args[k] === "-f" || args[k] === "-F") {
      const [key, ...rest] = args[k + 1]!.split("=");
      const val = rest.join("=");
      if (key!.endsWith("[]")) (v[key!.slice(0, -2)] ??= []).push(val);
      else v[key!] = args[k] === "-F" && /^\d+$/.test(val) ? Number(val) : val;
    }
    const method = args.includes("-X") ? args[args.indexOf("-X") + 1]! : "GET";
    const f = fail.findIndex((x) => x.match(args));
    const failure = f >= 0 ? fail.splice(f, 1)[0]! : null;
    const answer = (body: unknown) => (failure ? { code: 1, stdout: `HTTP/2.0 ${failure.status} X\ncontent-type: application/json\n${failure.headers ?? ""}\n{}`, stderr: failure.stderr ?? `HTTP ${failure.status}` } : ok(body));
    // `gh issue artifact list|create <n> -R <repo> …` (gh's own subcommand, no HTTP headers in its output)
    if (args[0] === "issue" && args[1] === "artifact") {
      artifactCalls.push(args);
      const lost = () => ({ code: 1, stdout: "", stderr: failure!.stderr ?? `HTTP ${failure!.status}: X (https://api.github.com/graphql)` });
      if (failure && !failure.after) return lost();
      const n = Number(args[3]);
      if (args[2] === "list") return failure ? lost() : { code: 0, stdout: JSON.stringify((artifacts.get(n) ?? []).map((a) => ({ name: a.name }))), stderr: "" };
      const rest = args.slice(6);
      const named = rest.indexOf("--name");
      const [from, name] = named >= 0 ? [rest[0]!, rest[named + 1]!] : [rest[0]!.slice(0, rest[0]!.lastIndexOf("#")), rest[0]!.slice(rest[0]!.lastIndexOf("#") + 1)];
      // the real gh checks the name and answers on stdout (stderr empty)
      if (!/^[\p{L}\p{N}]([\p{L}\p{N} ._-]*[\p{L}\p{N}])?$/u.test(name)) return { code: 1, stdout: `failed\t${name}\t${from}\tname must start and end with a letter or number and contain only letters, numbers, spaces, periods, hyphens, and underscores\n`, stderr: "" };
      artifacts.set(n, [...(artifacts.get(n) ?? []), { name, from }]);
      writes.push(`artifact create ${n} ${name}`);
      return failure ? lost() : { code: 0, stdout: `created\t1\t${name}\t${from}\t\n`, stderr: "" };
    }
    if (failure && !failure.after && !failure.field) return answer(null);
    const path = args[1]!;
    if (path === "repos/acme/app") return answer({ full_name: "acme/app", private: state.private });
    const q: string = v.query ?? "";
    // the mutation of an item's fields, one alias each: carried out alias by alias, one write for each
    const aliases = q.startsWith("mutation") ? [...q.matchAll(/(w\d+): (update|clear)ProjectV2ItemFieldValue\(input:\{ projectId:\$p, itemId:\$i, fieldId:\$(f\d+)(?:, value:\{ \w+: \$(v\d+) \})?/g)] : [];
    if (aliases.length) {
      const refused: Array<{ type: string; message: string; path: string[] }> = [];
      const data: Record<string, unknown> = {};
      for (const [, alias, kind, f, value] of aliases) {
        const def = fields.find((x) => x.id === v[f!])!;
        if (failure?.field === def.name) {
          refused.push({ type: "UNPROCESSABLE", message: `${def.name} cannot be written`, path: [alias!] });
          data[alias!] = null;
          continue;
        }
        writes.push(`${kind}ProjectV2ItemFieldValue ${def.name}`);
        if (kind === "clear") delete items.get(v.i)!.fields[def.name];
        else items.get(v.i)!.fields[def.name] = def.options ? def.options.find((o) => o.id === v[value!])!.name : v[value!];
        data[alias!] = { projectV2Item: { id: v.i } };
      }
      if (refused.length) return { code: 1, stdout: `HTTP/2.0 200 OK\ncontent-type: application/json\n\n${JSON.stringify({ data, errors: refused })}`, stderr: `gh: ${refused[0]!.message}` };
      return answer({ data });
    }
    // a new Issue's steps after it is made, one alias each (`parent`, `item`): a refused step is answered under its alias
    const steps = q.startsWith("mutation") ? [...q.matchAll(/(parent|item): (addSubIssue|addProjectV2ItemById)\(/g)] : [];
    if (steps.length) {
      const refused: Array<{ type: string; message: string; path: string[] }> = [];
      const data: Record<string, unknown> = {};
      for (const [, alias, kind] of steps) {
        const id = `PVTI_${v.c}`;
        if (kind === "addProjectV2ItemById" && state.autoAdd && items.has(id)) {
          refused.push({ type: "UNPROCESSABLE", message: "Content already exists in this project", path: [alias!] });
          data[alias!] = null;
          continue;
        }
        writes.push(kind!);
        if (kind === "addSubIssue") byId(v.c).parent = byId(v.pa).number;
        else items.set(id, items.get(id) ?? { issue: v.c, fields: {} });
        data[alias!] = kind === "addSubIssue" ? { issue: { id: v.pa } } : { item: { id } };
      }
      if (refused.length) return { code: 1, stdout: `HTTP/2.0 200 OK\ncontent-type: application/json\n\n${JSON.stringify({ data, errors: refused })}`, stderr: `gh: ${refused[0]!.message}` };
      return answer({ data });
    }
    if (method !== "GET" || q.startsWith("mutation")) writes.push(q ? q.slice(10, q.indexOf("(input")) : `${method} ${path}`);
    // the fields written since the last read after a write
    if (method === "PATCH") state.wrote.add(Object.keys(v)[0] ?? "");
    if (path === "graphql") {
      if (q.includes("timelineItems")) {
        // the read after a write: the Issue's fields (or the item's field), the history since $s, the viewer
        const i = issues.get(v.n);
        const since = String(v.s ?? "");
        const ev = (e: (typeof history)[number], node: Record<string, unknown>) => ({ actor: { login: e.by }, createdAt: e.at, ...node });
        const events = history.filter((e) => e.issue === v.n && e.at >= since && e.field !== "body").map((e) =>
          e.field === "title" ? ev(e, { __typename: "RenamedTitleEvent", currentTitle: e.value })
          : e.field === "state" ? ev(e, { __typename: e.value === "CLOSED" ? "ClosedEvent" : "ReopenedEvent" })
          : e.field === "stateReason" ? ev(e, { __typename: "ClosedEvent", stateReason: e.value })
          : e.field.startsWith("label:") ? ev(e, { __typename: e.value ? "LabeledEvent" : "UnlabeledEvent", label: { name: e.field.slice("label:".length) } })
          : e.field === "milestone" ? ev(e, e.value === null ? { __typename: "DemilestonedEvent" } : { __typename: "MilestonedEvent", milestoneTitle: e.value })
          : e.field === "parent" ? ev(e, e.value === null ? { __typename: "ParentIssueRemovedEvent" } : { __typename: "ParentIssueAddedEvent", parent: { number: e.value } })
          : ev(e, { __typename: "ProjectV2ItemStatusChangedEvent", status: e.value, project: { id: e.value === "Other" ? "P_other" : "P_1" } }));
        // GitHub lists the content edits newest first, the body's whole life (no `since` on them)
        const edits = history.filter((e) => e.issue === v.n && e.field === "body").reverse().map((e) => ({ editedAt: e.at, editor: { login: e.by }, diff: e.deleted ? null : e.value, deletedAt: e.deleted ? e.at : null }));
        // the body's content edits are asked only by the read after a write of the body (with other fields or alone)
        if (q.includes("userContentEdits") && !state.wrote.has("body")) throw new Error(`the body's edits were asked after a write of ${[...state.wrote].join(", ") || "nothing"}`);
        state.wrote.clear();
        const issue = i && { id: i.node_id, title: i.title, body: i.body, state: i.state, stateReason: i.stateReason ?? null, closedAt: i.closedAt ?? null, milestone: milestones.find((m) => m.number === i.milestone) ?? null, parent: i.parent && { id: issues.get(i.parent)!.node_id, number: i.parent }, labels: { nodes: i.labels.map((name) => ({ name })) },
          timelineItems: { pageInfo: { hasNextPage: state.historyNext }, nodes: events }, userContentEdits: { pageInfo: { hasNextPage: state.editsNext }, nodes: edits } };
        return answer({ data: { viewer: { login: state.viewer }, repository: { issue }, node: v.i ? read(q, v) : null } });
      }
      // what a new Issue's steps are read from: its parent and items now, and the id of the Issue to put it under
      if (q.includes("... on Issue{ parent{ id number } projectItems")) {
        const i = byId(v.c);
        const parent = v.n === undefined ? undefined : issues.get(v.n);
        return answer({ data: { node: { parent: i.parent ? { id: issues.get(i.parent)!.node_id, number: i.parent } : null, projectItems: { nodes: [...items].filter(([, x]) => x.issue === v.c).map(([id]) => ({ id, project: { id: "P_1" } })) } }, ...(v.n === undefined ? {} : { repository: { issue: parent ? { id: parent.node_id } : null } }) } });
      }
      if (q.includes("issue(number:$n)")) {
        const i = issues.get(v.n);
        return answer({ data: { repository: { issue: i && { id: i.node_id, title: i.title, body: i.body, state: i.state, stateReason: i.stateReason ?? null, milestone: milestones.find((m) => m.number === i.milestone) ?? null, parent: i.parent && { id: issues.get(i.parent)!.node_id, number: i.parent }, labels: { nodes: i.labels.map((name) => ({ name })) } } }, ...(v.i ? { node: read(q, v) } : {}) } });
      }
      if (q.includes("projectV2(number:$p)")) return answer({ data: { repositoryOwner: { projectV2: { id: "P_1", fields: { nodes: fields } } } } });
      if (q.includes("addProjectV2ItemById")) {
        const id = `PVTI_${v.c}`;
        if (state.autoAdd && items.has(id)) return { code: 1, stdout: `HTTP/2.0 200 OK\ncontent-type: application/json\n\n${JSON.stringify({ data: { addProjectV2ItemById: null }, errors: [{ type: "UNPROCESSABLE", message: "Content already exists in this project" }] })}`, stderr: "gh: Content already exists in this project" };
        items.set(id, items.get(id) ?? { issue: v.c, fields: {} });
        return answer({ data: { addProjectV2ItemById: { item: { id } } } });
      }
      if (q.includes("projectItems")) return answer({ data: { node: { projectItems: { nodes: [...items].filter(([, i]) => i.issue === v.c).map(([id]) => ({ id, project: { id: "P_1" } })) } } } });
      if (q.includes("deleteProjectV2Item")) return items.delete(v.i), answer({ data: {} });
      if (q.includes("deleteIssueComment")) return [...issues.values()].forEach((i) => (i.comments = i.comments.filter((c) => c.node_id !== v.i))), answer({ data: {} });
      if (q.includes("removeSubIssue")) return (byId(v.c).parent = null), answer({ data: {} });
      if (q.includes("addSubIssue")) return (byId(v.c).parent = byId(v.p).number), answer({ data: {} });
      if (q.includes("... on Issue{ node_id")) {
        const i = byId(v.i);
        return answer({ data: { node: { ...i, html_url: `https://github.com/acme/app/issues/${i.number}`, created_at: "2026-10-08T00:00:00Z", updated_at: "2026-10-08T00:00:00Z" } } });
      }
      if (q.includes("fieldValueByName")) return answer({ data: { node: read(q, v) } });
    }
    if (path.startsWith("repos/acme/app/milestones")) return answer(milestones);
    const m = /^repos\/acme\/app\/issues(?:\/(\d+))?(\/comments|\/labels(?:\/(.+))?)?(?:\?(.*))?$/.exec(path)!;
    if (!m) throw new Error(`fake GitHub: no answer for ${args.join(" ").slice(0, 300)}`);
    const n = Number(m[1]);
    if (!m[1] && method === "POST") {
      const number = state.next ? state.next++ : issues.size + 100;
      const i: Issue = { node_id: `I_${number}`, number, title: v.title, body: v.body, state: "OPEN", labels: v.labels ?? [], parent: null, comments: [] };
      issues.set(i.number, i);
      if (state.autoAdd) items.set(`PVTI_${i.node_id}`, { issue: i.node_id, fields: {} });
      return answer({ ...i, html_url: `https://github.com/acme/app/issues/${i.number}`, created_at: "2026-10-08T00:00:00Z", updated_at: "2026-10-08T00:00:00Z" });
    }
    if (!m[1]) return answer([...issues.values()]);
    if (m[2] === "/comments" && method === "POST") {
      const c = { node_id: `IC_${n}_${issues.get(n)!.comments.length}`, body: v.body, created_at: "2026-10-08T00:00:00Z" };
      issues.get(n)!.comments.push(c);
      return answer(c);
    }
    if (m[2] === "/comments") return answer(issues.get(n)!.comments);
    if (m[2]?.startsWith("/labels")) {
      const i = issues.get(n)!;
      i.labels = method === "POST" ? [...i.labels, ...v.labels] : i.labels.filter((l) => l !== decodeURIComponent(m[3]!));
      return answer([]);
    }
    // a close is completed unless its state_reason says otherwise; one opened again is REOPENED (as GitHub answers it)
    if (method === "PATCH") Object.assign(issues.get(n)!, v.state ? { state: v.state.toUpperCase(), stateReason: v.state === "closed" ? String(v.state_reason ?? "completed").toUpperCase() : "REOPENED" } : "milestone" in v ? { milestone: v.milestone === "null" ? null : v.milestone } : v);
    return answer({});
  };
  return { gh, issues, items, writes, fail, history, state, artifacts, artifactCalls, fields };
}

