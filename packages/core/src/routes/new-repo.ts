import { existsSync, mkdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { NewRepoInput } from "@switchboard/protocol";
import { buildNewRepoPrompt, newRepoTitle } from "../feedback.ts";
import type { Routes, ServerContext } from "../server/context.ts";

/** The routes under /api/new-repo. */
export function newRepoRoutes(sc: Pick<ServerContext, "deviceAuths" | "screenLook" | "bad" | "cfg" | "db" | "startMetaTask" | "json">): Routes {
  return {
    "/api/new-repo": {
      POST: async (req, srv) => {
        const parsed = NewRepoInput.safeParse(await req.json().catch(() => null));
        if (!parsed.success) return sc.bad(parsed.error.message);
        const { name } = parsed.data;
        // a plain folder name: the pattern has no "/", but "." and ".." would name the parent or the place itself
        if (name === "." || name === "..") return sc.bad("name must be a folder name");
        const { reposDir, releaseOnly, repoRoot } = sc.cfg;
        // Release only: the Task runs in the new repository's own folder, outside the release folders the next update replaces
        const dir = join(reposDir, name);
        if (releaseOnly) {
          if (!existsSync(reposDir)) return sc.bad(`${reposDir} がありません`, 409);
          // as "GitHub から追加" does: an existing folder of the same name is never written over
          if (existsSync(dir)) return sc.bad(`${dir} は既にあります。上書きしません`, 409);
          mkdirSync(dir);
        }
        const r = await sc.startMetaTask({
          kind: "new-repo",
          title: newRepoTitle(name),
          prompt: buildNewRepoPrompt({ ...parsed.data, when: new Date(), skill: join(repoRoot, ".claude/skills/new-repo/SKILL.md"), place: reposDir }),
          ...(releaseOnly ? { cwd: dir } : {}),
        });
        if ("task" in r && (await sc.screenLook(req, srv))) sc.deviceAuths.arm(r.task.id);
        if ("task" in r) return sc.json(r.task, 201);
        // a start refused before the Task was saved leaves an empty folder that would block the same name next time;
        // a Task saved and then failed (its runner did not start) keeps it, so it can be continued there
        if (releaseOnly && !sc.db.listTasks().some((t) => t.cwd === dir)) rmdirSync(dir);
        return sc.bad(r.error, r.status);
      },
    },
  };
}
