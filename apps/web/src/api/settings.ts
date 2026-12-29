import type { CustomRunner, ModelCandidates, RemedyOp, RunnerInfo, Settings, SettingsPatch, SkillSampleInfo, WorkspaceSkill, WorkspaceSkillInput } from "@switchboard/protocol";
import { saveDevelopSelf } from "../composeDetails.ts";
import { req } from "./request.ts";

/**
 * GET / PATCH /api/settings: the saved settings, the runners, and the default of every setting (what the settings screen
 * shows next to a value and what 既定に戻す puts back). `defaults.hiddenModels`: each runner's 載せない list while none is saved.
 */
export type SettingsResponse = Settings & { runners: RunnerInfo[]; defaults: Settings };

/** The calls of this group; `api` (index.ts) holds every group's. */
export const settingsApi = {
  settings: () => req<SettingsResponse>("/api/settings"),
  /** The ADK servers added in Settings; read by the daemon at its next start. */
  customRunners: () => req<CustomRunner[]>("/api/custom-runners"),
  putCustomRunners: (list: CustomRunner[]) => req<CustomRunner[]>("/api/custom-runners", { method: "PUT", body: JSON.stringify(list) }),
  /** Every save of the settings from this browser goes through here, so the browser's copy of 「Switchboard 自体を開発する」 (what Home's first draw starts from) follows it. */
  updateSettings: async (patch: SettingsPatch): Promise<SettingsResponse> => {
    const saved = await req<SettingsResponse>("/api/settings", { method: "PATCH", body: JSON.stringify(patch) });
    if (typeof localStorage !== "undefined" && typeof saved.developSelf === "boolean") saveDevelopSelf(localStorage, saved.developSelf);
    return saved;
  },
  /** 対処の登録・外す (`Settings.remedies`): only this error key is sent; `op` null removes its remedy. */
  setRemedy: (key: string, op: RemedyOp | null) => req<SettingsResponse>("/api/settings", { method: "PATCH", body: JSON.stringify({ remedies: { [key]: op } }) }),
  /** 「CLI の表を読む」: the installed CLIs' models neither listed nor hidden, or why a table could not be read. Reads the tables (the claude executable is about 240 MB), so only on the button. */
  modelCandidates: () => req<ModelCandidates>("/api/settings/model-candidates"),
  /** The sample skills in Git, and the skills added to a workspace (/api/skills). A PUT adds or replaces the skill of that name. */
  skillSamples: () => req<SkillSampleInfo[]>("/api/skills/samples"),
  workspaceSkills: (workspaceId: string) => req<WorkspaceSkill[]>(`/api/skills/${workspaceId}`),
  putWorkspaceSkill: (workspaceId: string, name: string, input: WorkspaceSkillInput) => req<WorkspaceSkill>(`/api/skills/${workspaceId}/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify(input) }),
  deleteWorkspaceSkill: (workspaceId: string, name: string) => req<{ ok: boolean }>(`/api/skills/${workspaceId}/${encodeURIComponent(name)}`, { method: "DELETE" }),
};
