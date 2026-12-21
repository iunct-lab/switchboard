// test-reads: none
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_MODELS } from "@switchboard/adapter-claude";
import { CODEX_MODELS } from "@switchboard/adapter-codex";
import { CODEX_CATALOG_TIMEOUT_MS, claudeCatalog, claudeTableText, codexCatalog, hostReaders, modelCandidates, SHIPPED_HIDDEN_MODELS } from "./model-catalog.ts";

// Excerpts of what the CLIs carry (claude 2.1.353's packed strings, codex-cli 0.159.2's `debug models --bundled`).
const CLAUDE_TABLE =
  "sdk-pyclaude-haiku-5-5claude-sonnet-5-5AZURE_POD_IDENTITY_AUTHORITY_HOSTclaude-opus-5-5AZURE_TENANT_ID" +
  "anthropic.claude-opus-4-1-20250805-v1:0claude-3-7-sonnetclaude-sonnet-5[1m]claude-haiku-5-5us.anthropic.claude-opus-5-5" +
  "claude-code claude-api";
const CODEX_JSON = JSON.stringify({
  models: [
    { slug: "gpt-6.1-sol", display_name: "GPT-6.1 Sol", visibility: "list" },
    { slug: "gpt-6-astra", display_name: "GPT-6 Astra", visibility: "list" },
    { slug: "gpt-6-sol", visibility: "list" },
    { slug: "codex-auto-review", display_name: "Auto review", visibility: "hide" },
  ],
});

describe("model-catalog", () => {
  test("claudeCatalog reads each model id once from the packed strings, base ids of dated ones, with a label made from the id", () => {
    expect(claudeCatalog(CLAUDE_TABLE)).toEqual([
      { value: "claude-haiku-5-5", label: "Haiku 5.5" },
      { value: "claude-sonnet-5-5", label: "Sonnet 5.5" },
      { value: "claude-opus-5-5", label: "Opus 5.5" },
      { value: "claude-opus-4-1", label: "Opus 4.1" },
      { value: "claude-3-7-sonnet", label: "Sonnet 3.7" },
      { value: "claude-sonnet-5", label: "Sonnet 5" },
    ]);
    // a family the code has never named reads too; a date is not a version
    expect(claudeCatalog("xclaude-nova-1-2claude-code-20250219claude-3-5-sonnetclaude-opus-5").map((m) => m.value)).toEqual(["claude-nova-1-2", "claude-3-5-sonnet", "claude-opus-5"]);
    expect(claudeCatalog("claude-nova-1-2")).toEqual([{ value: "claude-nova-1-2", label: "Nova 1.2" }]);
    // the table of CLIs before 2.1.35x still reads
    expect(claudeCatalog('[{id:"claude-opus-5-5",family:"opus",display_name:"Opus 5.5"}]')).toEqual([{ value: "claude-opus-5-5", label: "Opus 5.5" }]);
    expect(claudeCatalog("no table here")).toEqual([]);
  });

  test("codexCatalog keeps the listed models with their display_name (else the slug) and drops hidden ones", () => {
    expect(codexCatalog(CODEX_JSON)).toEqual([
      { value: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { value: "gpt-6-astra", label: "GPT-6 Astra" },
      { value: "gpt-6-sol", label: "gpt-6-sol" },
    ]);
  });

  test("modelCandidates leaves out the listed and the hidden ids, in the table's order", () => {
    expect(modelCandidates(codexCatalog(CODEX_JSON), ["gpt-6-sol"], ["gpt-6.1-sol"])).toEqual([{ value: "gpt-6-astra", label: "GPT-6 Astra" }]);
    expect(modelCandidates([], ["gpt-6-sol"], [])).toEqual([]);
  });

  test("SHIPPED_HIDDEN_MODELS and the bundled lists do not share an id", () => {
    for (const m of CLAUDE_MODELS) expect(SHIPPED_HIDDEN_MODELS.claude).not.toContain(m.value);
    for (const m of CODEX_MODELS) expect(SHIPPED_HIDDEN_MODELS.codex).not.toContain(m.value);
  });

  test("claudeTableText finds ids cut by a chunk boundary of a large file, not read short", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchboard.model-catalog."));
    try {
      const file = join(dir, "claude");
      const entry = (id: string) => `AZURE_TENANT_ID${id}AZURE_CLIENT_ID`;
      writeFileSync(file, "\0".repeat(3_000_000));
      let first = 0;
      for await (const c of Bun.file(file).stream()) {
        first = c.length;
        break;
      }
      // One id cut in two by the first chunk boundary (its first part also an id, claude-opus-5), one well inside a later chunk.
      const head = "\0".repeat(first - 15 - 13) + entry("claude-opus-5-5");
      writeFileSync(file, head + "\0".repeat(1_000_000) + entry("claude-haiku-4-5") + "\0".repeat(1_000_000));
      expect(claudeCatalog(await claudeTableText(file)).map((m) => m.value)).toEqual(["claude-opus-5-5", "claude-haiku-4-5"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hostReaders: codex is asked with --bundled (no network refresh), a CLI not on PATH reads as null, a failing codex throws", async () => {
    const dir = mkdtempSync(join(tmpdir(), "switchboard.model-catalog."));
    try {
      const argv = join(dir, "argv");
      writeFileSync(join(dir, "codex"), `#!/bin/sh\necho "$*" > "${argv}"\necho '${CODEX_JSON}'\n`);
      chmodSync(join(dir, "codex"), 0o755);
      const read = hostReaders(dir);
      expect(codexCatalog((await read.codex())!).length).toBe(3);
      expect(readFileSync(argv, "utf8").trim()).toBe("debug models --bundled");
      expect(await read.claude()).toBeNull();
      expect(await hostReaders(join(dir, "no-such-dir")).codex()).toBeNull();
      writeFileSync(join(dir, "codex"), `#!/bin/sh\necho boom >&2\nexit 3\n`);
      await expect(read.codex()).rejects.toThrow("codex debug models --bundled exited 3: boom");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hostReaders: a codex that does not answer is stopped at the limit and the read fails with the limit", async () => {
    // The limit ends before Bun's idleTimeout (120 s) would close the settings request with no reason shown.
    expect(CODEX_CATALOG_TIMEOUT_MS).toBeLessThan(120_000);
    const dir = mkdtempSync(join(tmpdir(), "switchboard.model-catalog."));
    try {
      const pidfile = join(dir, "pid");
      writeFileSync(join(dir, "codex"), `#!/bin/sh\necho $$ > "${pidfile}"\nexec sleep 60\n`);
      chmodSync(join(dir, "codex"), 0o755);
      const started = Date.now();
      await expect(hostReaders(dir, 200).codex()).rejects.toThrow("codex debug models --bundled did not answer within 0.2s");
      expect(Date.now() - started).toBeLessThan(2_000);
      const pid = Number(readFileSync(pidfile, "utf8").trim());
      expect(() => process.kill(pid, 0)).toThrow();
      // A codex that exits while a child it left keeps the output open is held to the same limit.
      writeFileSync(join(dir, "codex"), `#!/bin/sh\nsleep 60 &\necho $! > "${pidfile}"\nexit 0\n`);
      try {
        const before = Date.now();
        await expect(hostReaders(dir, 200).codex()).rejects.toThrow("did not answer within 0.2s");
        expect(Date.now() - before).toBeLessThan(2_000);
      } finally {
        process.kill(Number(readFileSync(pidfile, "utf8").trim()), "SIGKILL");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
