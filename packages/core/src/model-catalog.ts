/**
 * The model tables the installed CLIs carry: claude — the table embedded in the installed executable;
 * codex — `codex debug models --bundled`, the table shipped in the binary (without `--bundled` it refreshes over the
 * network, so the flag is always given). Local data only: no vendor API, no API key. Read by
 * `scripts/check-models.ts` and by the settings screen's 「CLI の表を読む」 (GET /api/settings/model-candidates), only
 * when asked: the claude executable is about 240 MB.
 */
import { realpathSync } from "node:fs";
import type { ModelOption } from "@switchboard/protocol";

export type CatalogRunner = "claude" | "codex";

/**
 * Ids a person has looked at and left out of the bundled lists (CLAUDE_MODELS / CODEX_MODELS) on purpose (2026-10-30,
 * claude 2.1.312 / codex-cli 0.166.0). The settings' 載せない list of a runner that has none saved yet.
 */
export const SHIPPED_HIDDEN_MODELS: Record<CatalogRunner, string[]> = {
  claude: [
    "claude-3-5-haiku", "claude-3-5-sonnet", "claude-3-7-sonnet",
    "claude-fable-5",
    "claude-mythos-5", "claude-mythos-5-1",
    "claude-opus-4-0", "claude-opus-4-1", "claude-opus-4-5", "claude-opus-4-6", "claude-opus-4-7", "claude-opus-4-8", "claude-opus-5",
    "claude-sonnet-4-0", "claude-sonnet-4-5", "claude-sonnet-4-6", "claude-sonnet-5",
  ],
  codex: ["gpt-6.1-terra", "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna", "gpt-5.5"],
};

/**
 * A Claude model id as the executable carries it: `claude-<family>-<major>[-<minor>]` (`claude-opus-5-5`) with any
 * family name, so a new family shows as `unseen` without a code change; or the older
 * `claude-<major>-<minor>-<family>` (`claude-3-5-haiku`), whose families are fixed because nothing new uses that form
 * (with any name it would run into the next packed string: `claude-3-5-sonnetclaude`). The first group is the id: a
 * date suffix after it (`claude-haiku-4-5-20251001`) is matched but left out. The lookahead stops a longer id being
 * read short (`claude-opus-4-1` is not read as `claude-opus-4`), and a major of at most two digits keeps a date out
 * (`claude-code-20250219`). A non-model string of the same shape (`claude-desktop-3`) is put in 載せない once.
 */
const CLAUDE_ID = /(claude-(?:[a-z]+-\d{1,2}(?:-\d)?|\d-\d-(?:opus|sonnet|haiku)))(?:-\d{8})?(?!\d|-\d)/g;

/** "Opus 5.5" for claude-opus-5-5, "Haiku 3.5" for claude-3-5-haiku. */
function claudeLabel(id: string): string {
  const parts = id.slice("claude-".length).split("-");
  const family = /^\d/.test(parts[0]!) ? parts.pop()! : parts.shift()!;
  return `${family[0]!.toUpperCase()}${family.slice(1)} ${parts.join(".")}`;
}

/**
 * The Claude model ids the executable carries, once each in the order first seen. Since 2.1.35x the executable no
 * longer holds its model table as source text (`{id:"claude-opus-5-5",family:"opus",display_name:"Opus 5.5"}`), only
 * the ids as strings, so the ids are what is read and the label is made from the id. An id the executable mentions
 * only in its help text also counts: such ids are put in 載せない once, like any model left out on purpose.
 */
export function claudeCatalog(text: string): ModelOption[] {
  const seen = new Map<string, ModelOption>();
  for (const [, id] of text.matchAll(CLAUDE_ID)) if (!seen.has(id!)) seen.set(id!, { value: id!, label: claudeLabel(id!) });
  return [...seen.values()];
}

/**
 * The executable's model ids, scanned chunk by chunk: the executable is about 350 MB, and one string of it got the
 * script OOM-killed on a 3.8 GB host. The tail of each chunk is carried into the next, and an id ending near the
 * chunk's end waits for the next one, so an id cut in two is neither lost nor read short (`claude-opus-5` of
 * `claude-opus-5-5`).
 */
export async function claudeTableText(file: string): Promise<string> {
  const found = new Set<string>();
  let carry = "";
  for await (const chunk of Bun.file(file).stream()) {
    const text = carry + Buffer.from(chunk).toString("latin1");
    for (const m of text.matchAll(CLAUDE_ID)) if (m.index! + m[0].length <= text.length - 16) found.add(m[1]!);
    carry = text.slice(-64);
  }
  for (const [, id] of carry.matchAll(CLAUDE_ID)) found.add(id!);
  return [...found].join("\n");
}

/** The models of `codex debug models --bundled` the CLI offers (`visibility: "list"`; `"hide"` is internal). */
export function codexCatalog(json: string): ModelOption[] {
  const models = (JSON.parse(json) as { models?: { slug?: unknown; display_name?: unknown; visibility?: unknown }[] }).models ?? [];
  return models
    .filter((m) => m.visibility === "list" && typeof m.slug === "string")
    .map((m) => ({ value: m.slug as string, label: typeof m.display_name === "string" && m.display_name ? m.display_name : (m.slug as string) }));
}

/** The CLI's models that are neither listed nor hidden, in the table's order. */
export function modelCandidates(catalog: ModelOption[], listed: string[], hidden: string[]): ModelOption[] {
  return catalog.filter((m) => !listed.includes(m.value) && !hidden.includes(m.value));
}

/** Where each CLI's table comes from. null = the CLI is not installed. */
export interface Readers {
  claude(): Promise<string | null>;
  codex(): Promise<string | null>;
}

/**
 * How long `codex debug models --bundled` may take (it answers in about 0.04 s). Shorter than Bun's idleTimeout (120 s),
 * so the settings request answers with the reason instead of being closed, and the morning check-models ends.
 */
export const CODEX_CATALOG_TIMEOUT_MS = 30_000;

/** The installed CLIs found on `path` (the process's PATH unless given). `timeoutMs` is shortened only by tests. */
export function hostReaders(path = process.env.PATH ?? "", timeoutMs = CODEX_CATALOG_TIMEOUT_MS): Readers {
  return {
    async claude() {
      const bin = Bun.which("claude", { PATH: path });
      return bin ? claudeTableText(realpathSync(bin)) : null;
    },
    async codex() {
      const bin = Bun.which("codex", { PATH: path });
      if (!bin) return null;
      const p = Bun.spawn([bin, "debug", "models", "--bundled"], { stdout: "pipe", stderr: "pipe" });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), timeoutMs); });
      // The pipes are part of the read: a child the CLI left behind may hold them open after the CLI exits.
      const read = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
      const done = await Promise.race([read, limit]);
      clearTimeout(timer);
      if (done === "timeout") {
        p.kill("SIGKILL");
        await p.exited;
        throw new Error(`codex debug models --bundled did not answer within ${timeoutMs / 1000}s`);
      }
      const [out, err, code] = done;
      if (code !== 0) throw new Error(`codex debug models --bundled exited ${code}: ${err.trim()}`);
      return out;
    },
  };
}
