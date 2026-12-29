import { WorkspaceSkillInput, type WorkspaceSkill } from "@switchboard/protocol";
import type { Routes, ServerContext } from "../server/context.ts";
import { checkSkill, fixedSkillNames, SKILL_NAME, skillSamples, workspaceSkillView, writeSkillFiles } from "../workspace-skills.ts";

/** The routes under /api/skills: the samples, and the skills added to a workspace (of any kind). */
export function skillsRoutes(sc: Pick<ServerContext, "db" | "cfg" | "json" | "bad" | "logOp" | "broadcast">): Routes {
  const metaPath = () => sc.db.listWorkspaces().find((w) => w.kind === "meta")!.path;
  return {
    "/api/skills/samples": {
      GET: () => sc.json(skillSamples(metaPath())),
    },
    "/api/skills/:workspace": {
      GET: (req) => {
        const ws = sc.db.getWorkspace(String(req.params.workspace));
        if (!ws) return sc.bad("workspace not found", 404);
        const samples = skillSamples(metaPath());
        return sc.json(sc.db.listWorkspaceSkills(ws.id).map((row) => workspaceSkillView(row, samples)) satisfies WorkspaceSkill[]);
      },
    },
    /** PUT adds or replaces the skill of that name (the only way one is saved, so an unusable one never is); DELETE takes it off. */
    "/api/skills/:workspace/:name": {
      PUT: async (req, srv) => {
        const parsed = WorkspaceSkillInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        const ws = sc.db.getWorkspace(String(req.params.workspace)); // read after the body: it may have been removed meanwhile
        if (!ws) return sc.bad("workspace not found", 404);
        const name = String(req.params.name);
        const { sample, files } = parsed.data;
        const samples = skillSamples(metaPath());
        const of = samples.find((s) => s.name === sample);
        if (files === null && !of) return sc.bad("サンプルが Git にありません");
        // a changed one keeps its sample's name as a label, which may be gone from Git by now
        if (sample !== null && !SKILL_NAME.test(sample)) return sc.bad("サンプルの名前が不正です");
        const effective = files ?? of!.files;
        const refused = checkSkill(name, effective, fixedSkillNames(metaPath()));
        if (refused) return sc.bad(refused);
        sc.db.putWorkspaceSkill({ workspaceId: ws.id, name, sample, files, at: Date.now() });
        writeSkillFiles(sc.cfg.home, sc.db);
        sc.logOp(req, srv, "workspace.skill.save", { detail: { path: ws.path, name, chars: Object.values(effective).reduce((n, t) => n + t.length, 0) } });
        sc.broadcast({ type: "workspaces.updated" });
        return sc.json(workspaceSkillView(sc.db.listWorkspaceSkills(ws.id).find((r) => r.name === name)!, samples));
      },
      DELETE: (req, srv) => {
        const ws = sc.db.getWorkspace(String(req.params.workspace));
        const name = String(req.params.name);
        if (!ws || !sc.db.deleteWorkspaceSkill(ws.id, name)) return sc.bad("not found", 404);
        writeSkillFiles(sc.cfg.home, sc.db);
        sc.logOp(req, srv, "workspace.skill.remove", { detail: { path: ws.path, name } });
        sc.broadcast({ type: "workspaces.updated" });
        return sc.json({ ok: true });
      },
    },
  };
}
