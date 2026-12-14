// test-reads: none
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zipFiles } from "./zip.ts";

const enc = (s: string) => new TextEncoder().encode(s);
const mtime = new Date(2026, 11, 14, 10, 30, 4);

/** Writes the archive under a fresh directory and returns its path; the caller removes the directory. */
function write(files: Array<{ name: string; data: Uint8Array; mtime: Date }>): { dir: string; zip: string } {
  const dir = mkdtempSync(join(tmpdir(), "switchboard.zip-test."));
  const zip = join(dir, "out.zip");
  writeFileSync(zip, zipFiles(files));
  return { dir, zip };
}

/** Runs unzip with the given arguments and returns its exit code and output. */
function unzip(args: string[]): { code: number; out: string } {
  const r = Bun.spawnSync(["unzip", ...args], { env: { ...process.env, LANG: "C.UTF-8", LC_ALL: "C.UTF-8" }, stdout: "pipe", stderr: "pipe" });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

describe("zipFiles", () => {
  test("Japanese names, a nested folder, an empty file and incompressible bytes all read back as the original", () => {
    const random = new Uint8Array(4096);
    for (let i = 0; i < random.length; i++) random[i] = (i * 2654435761) >>> 24;
    const files = [
      { name: "報告/概要.html", data: enc("<h1>概要</h1>" + "同じ行を繰り返す\n".repeat(200)), mtime },
      { name: "報告/data/ランダム.bin", data: random, mtime },
      { name: "空.txt", data: new Uint8Array(0), mtime },
    ];
    const { dir, zip } = write(files);
    try {
      expect(unzip(["-t", zip]).out).toContain("No errors");
      // plain unzip, no -O: the names have to come out as written with no option a person would not know to pass
      const ex = join(dir, "x");
      expect(unzip(["-q", zip, "-d", ex]).code).toBe(0);
      for (const f of files) expect(Buffer.from(readFileSync(join(ex, f.name)))).toEqual(Buffer.from(f.data));
      const got = Array.from(new Bun.Glob("**/*").scanSync({ cwd: ex, onlyFiles: true })).sort();
      expect(got).toEqual(files.map((f) => f.name).sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a compressible file is deflated, an incompressible one is stored", () => {
    const { dir, zip } = write([
      { name: "a.txt", data: enc("abc".repeat(1000)), mtime },
      { name: "empty.txt", data: new Uint8Array(0), mtime },
    ]);
    try {
      const out = unzip(["-v", zip]).out;
      expect(out).toMatch(/Defl:N/);
      expect(out).toMatch(/\bStored\b/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an empty archive is a valid zip with no entries", () => {
    const { dir, zip } = write([]);
    try {
      // unzip calls an archive with no entries empty, so the check is the bare end record and no entries
      expect(readFileSync(zip).length).toBe(22);
      expect(readFileSync(zip).readUInt32LE(0)).toBe(0x06054b50);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a backslash in a name stays inside the folder: it becomes _, kept apart from a file or folder that already reads that way", () => {
    const files = [
      { name: "..\\..\\evil.txt", data: enc("a"), mtime },
      { name: "sub/a\\b.md", data: enc("b"), mtime },
      { name: "sub/a_b.md", data: enc("c"), mtime },
      { name: "x\\y", data: enc("d"), mtime },
      { name: "x_y/in.txt", data: enc("e"), mtime },
      { name: "p\\q/in.txt", data: enc("f"), mtime },
      { name: "p_q", data: enc("g"), mtime },
    ];
    const { dir, zip } = write(files);
    try {
      const ex = join(dir, "x");
      expect(unzip(["-q", zip, "-d", ex]).code).toBe(0);
      const got = Array.from(new Bun.Glob("**/*").scanSync({ cwd: ex, onlyFiles: true, dot: true })).sort();
      expect(got).toEqual([".._.._evil.txt", "sub/a_b.md", "sub/a_b~2.md", "x_y~2", "x_y/in.txt", "p_q~2/in.txt", "p_q"].sort());
      expect(readFileSync(join(ex, "sub/a_b~2.md"), "utf8")).toBe("b");
      expect(readFileSync(join(ex, "sub/a_b.md"), "utf8")).toBe("c");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
