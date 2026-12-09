import { msgs } from "../i18n.ts";

/** The header (`App.tsx`'s `<header className="chrome">`): the tab names are English in both languages (ui-language.md, Rule); the Workspace scope's words follow the language. */
export const app = msgs({
  home: { ja: "Home", en: "Home" },
  task: { ja: "Task", en: "Task" },
  ledger: { ja: "Ledger", en: "Ledger" },
  insights: { ja: "Insights", en: "Insights" },
  backlog: { ja: "Backlog", en: "Backlog" },
  resources: { ja: "Resources", en: "Resources" },
  schedules: { ja: "Schedules", en: "Schedules" },
  settings: { ja: "Settings", en: "Settings" },
  connected: { ja: "daemon connected", en: "daemon connected" },
  offline: { ja: "daemon offline", en: "daemon offline" },
  rescue: { ja: "Rescue", en: "Rescue" },
  scopeAll: { ja: "すべて", en: "All" },
  scopeNeedsTitle: { ja: "要対応", en: "Needs you" },
  scopeLiveTitle: { ja: "進行中の Task", en: "Live Tasks" },
  scopePickTitle: { ja: "{name} だけを見る", en: "Show only {name}" },
  scopeMoreTitle: { ja: "Workspace をすべて表示", en: "Show all Workspaces" },
});
