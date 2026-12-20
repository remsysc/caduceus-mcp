import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { computeSha256 } from "../src/domain/memory.ts";
import { MarkdownMemoryStore } from "../src/storage/markdown-store.ts";
import type { MemoryScope } from "../src/domain/types.ts";

const STORE_MODULE_URL = new URL("../src/storage/markdown-store.ts", import.meta.url).href;
const STORE_MODULE_PATH = fileURLToPath(STORE_MODULE_URL);
const GLOBAL_MEMORY: MemoryScope = { kind: "global-memory" };

async function makeTempDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "caduceus-store-"));
}

async function listFiles(directory: string): Promise<string[]> {
  try {
    return (await fs.readdir(directory)).sort();
  } catch {
    return [];
  }
}

async function runChild(scriptPath: string, env: NodeJS.ProcessEnv): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("exit", (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      reject(new Error(`child exited with ${code}: ${stderr}`));
    });
  });
}

async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid;
  await new Promise<void>((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", () => resolve());
  });
  assert.ok(pid !== undefined);
  return pid;
}

const CHILD_SCRIPT = `
const { MarkdownMemoryStore } = await import(process.env.CADUCEUS_STORE_MODULE);
const store = new MarkdownMemoryStore({ dataDir: process.env.CADUCEUS_DATA_DIR });
const result = await store.mutate({
  action: "add",
  scope: { kind: "global-memory" },
  text: process.env.CADUCEUS_ENTRY,
});
if (!result.ok) {
  process.stderr.write(String(result.message));
  process.exit(1);
}
`;

describe("MarkdownMemoryStore read", () => {
  test("returns empty content and the scope limit for a missing file", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    const result = await store.read(GLOBAL_MEMORY);
    assert.deepEqual(result, {
      ok: true,
      charsUsed: 0,
      charsLimit: 2200,
      sha256: computeSha256(""),
      content: "",
    });
  });

  test("resolves the global-user limit", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    const result = await store.read({ kind: "global-user" });
    assert.equal(result.charsLimit, 1375);
    assert.equal(result.charsUsed, 0);
  });

  test("reads back previously written content with its digest", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "remember this" });
    const result = await store.read(GLOBAL_MEMORY);
    assert.equal(result.content, "remember this");
    assert.equal(result.charsUsed, 13);
    assert.equal(result.sha256, computeSha256("remember this"));
    const raw = await fs.readFile(path.join(dataDir, "MEMORY.md"), "utf8");
    assert.equal(raw, "remember this");
  });
});

describe("MarkdownMemoryStore mutate", () => {
  test("writes global memory to MEMORY.md and cleans up locks and temp files", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    const result = await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "first" });
    assert.equal(result.ok, true);
    assert.deepEqual(await listFiles(dataDir), ["MEMORY.md"]);
  });

  test("writes global user memory to USER.md", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    await store.mutate({ action: "add", scope: { kind: "global-user" }, text: "preference" });
    assert.deepEqual(await listFiles(dataDir), ["USER.md"]);
    assert.equal(await fs.readFile(path.join(dataDir, "USER.md"), "utf8"), "preference");
  });

  test("appends entries in order", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "one" });
    await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "two" });
    await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "three" });
    const result = await store.read(GLOBAL_MEMORY);
    assert.equal(result.content, "one\ntwo\nthree");
  });

  test("accepts exactly 1375 characters for global user memory", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    const result = await store.mutate({
      action: "add",
      scope: { kind: "global-user" },
      text: "a".repeat(1375),
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.charsUsed, 1375);
    assert.equal(result.charsLimit, 1375);
  });

  test("rejects 1376 characters with CAPACITY_EXCEEDED and leaves the file untouched", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    const result = await store.mutate({
      action: "add",
      scope: { kind: "global-user" },
      text: "a".repeat(1376),
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "CAPACITY_EXCEEDED");
    assert.equal(result.charsUsed, 0);
    assert.equal(result.charsLimit, 1375);
    assert.equal(result.sha256, computeSha256(""));
    assert.deepEqual(await listFiles(dataDir), []);
  });

  test("accepts exactly 2200 characters for global memory", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    const result = await store.mutate({
      action: "add",
      scope: GLOBAL_MEMORY,
      text: "b".repeat(2200),
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.charsUsed, 2200);
  });

  test("honors overridden character limits", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({
      dataDir,
      charLimits: { globalMemory: 5, globalUser: 5, projectMemory: 5 },
    });
    const result = await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "abcdef" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "CAPACITY_EXCEEDED");
    assert.equal(result.charsLimit, 5);
  });

  test("counts multi-byte emoji against the limit by code point", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({
      dataDir,
      charLimits: { globalMemory: 3, globalUser: 3, projectMemory: 3 },
    });
    const result = await store.mutate({
      action: "add",
      scope: GLOBAL_MEMORY,
      text: "😀😀😀",
    });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.charsUsed, 3);
  });
});

describe("MarkdownMemoryStore project memory", () => {
  test("writes project memory under projects/<projectId>/MEMORY.md", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    const scope: MemoryScope = { kind: "project-memory", projectId: "my-project" };
    const result = await store.mutate({ action: "add", scope, text: "project note" });
    assert.equal(result.ok, true);
    const target = path.join(dataDir, "projects", "my-project", "MEMORY.md");
    assert.equal(await fs.readFile(target, "utf8"), "project note");
    const read = await store.read(scope);
    assert.equal(read.content, "project note");
    assert.equal(read.charsLimit, 2200);
  });

  test("rejects path traversal project ids on mutate without touching disk", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    for (const projectId of ["../escape", "a/b", "..", "."]) {
      const result = await store.mutate({
        action: "add",
        scope: { kind: "project-memory", projectId },
        text: "nope",
      });
      assert.equal(result.ok, false, projectId);
      if (result.ok) return;
      assert.equal(result.code, "INVALID_INPUT", projectId);
      assert.equal(result.charsLimit, 2200, projectId);
    }
    assert.deepEqual(await listFiles(dataDir), []);
  });

  test("rejects path traversal project ids on read", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    await assert.rejects(() => store.read({ kind: "project-memory", projectId: "../escape" }));
  });
});

describe("MarkdownMemoryStore listProjectIds", () => {
  test("returns an empty array when projects directory does not exist", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    assert.deepEqual(await store.listProjectIds(), []);
  });

  test("returns valid project ids sorted lexicographically and skips dirs without MEMORY.md", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    await store.mutate({
      action: "add",
      scope: { kind: "project-memory", projectId: "zeta-app" },
      text: "zeta",
    });
    await store.mutate({
      action: "add",
      scope: { kind: "project-memory", projectId: "alpha-app" },
      text: "alpha",
    });
    await fs.mkdir(path.join(dataDir, "projects", "empty-dir"), { recursive: true });
    await fs.mkdir(path.join(dataDir, "projects", "dir-with-memory-dir", "MEMORY.md"), {
      recursive: true,
    });
    await fs.writeFile(path.join(dataDir, "projects", "stray-file"), "ignored");
    assert.deepEqual(await store.listProjectIds(), ["alpha-app", "zeta-app"]);
  });

  test("skips invalid entry names and symlinks escaping projects root", async () => {
    const dataDir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    const projectsRoot = path.join(dataDir, "projects");
    await store.mutate({
      action: "add",
      scope: { kind: "project-memory", projectId: "valid-proj" },
      text: "valid",
    });

    await fs.mkdir(path.join(projectsRoot, ".hidden"), { recursive: true });
    await fs.writeFile(path.join(projectsRoot, ".hidden", "MEMORY.md"), "hidden");
    await fs.mkdir(path.join(projectsRoot, "invalid name"), { recursive: true });
    await fs.writeFile(path.join(projectsRoot, "invalid name", "MEMORY.md"), "invalid");

    const outsideProject = path.join(outsideDir, "escaped-dir");
    await fs.mkdir(outsideProject, { recursive: true });
    await fs.writeFile(path.join(outsideProject, "MEMORY.md"), "escaped");
    await fs.symlink(outsideProject, path.join(projectsRoot, "symlink-dir"));

    const outsideFile = path.join(outsideDir, "outside-MEMORY.md");
    await fs.writeFile(outsideFile, "escaped file");
    await fs.mkdir(path.join(projectsRoot, "symlink-file"), { recursive: true });
    await fs.symlink(outsideFile, path.join(projectsRoot, "symlink-file", "MEMORY.md"));

    assert.deepEqual(await store.listProjectIds(), ["valid-proj"]);
  });
});

describe("MarkdownMemoryStore optimistic concurrency", () => {
  test("succeeds when expectedSha256 matches the current digest", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    const first = await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "one" });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    const second = await store.mutate({
      action: "add",
      scope: GLOBAL_MEMORY,
      text: "two",
      expectedSha256: first.sha256,
    });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.equal(second.content, "one\ntwo");
  });

  test("returns CONFLICT without mutating when expectedSha256 is stale", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "one" });
    const target = path.join(dataDir, "MEMORY.md");
    const before = await fs.readFile(target, "utf8");
    const result = await store.mutate({
      action: "add",
      scope: GLOBAL_MEMORY,
      text: "two",
      expectedSha256: computeSha256("some other content"),
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "CONFLICT");
    assert.equal(result.charsUsed, 3);
    assert.equal(result.charsLimit, 2200);
    assert.equal(result.sha256, computeSha256("one"));
    assert.equal(await fs.readFile(target, "utf8"), before);
  });

  test("returns CONFLICT for a replace with a stale digest", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "one" });
    const result = await store.mutate({
      action: "replace",
      scope: GLOBAL_MEMORY,
      oldText: "one",
      newText: "two",
      expectedSha256: computeSha256(""),
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "CONFLICT");
    assert.equal(await fs.readFile(path.join(dataDir, "MEMORY.md"), "utf8"), "one");
  });
});

describe("MarkdownMemoryStore locking", () => {
  test("recovers a lockfile with an old mtime", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir, staleLockMs: 1000 });
    const lockPath = path.join(dataDir, "MEMORY.md.lock");
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
    const past = new Date(Date.now() - 60000);
    await fs.utimes(lockPath, past, past);
    const result = await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "recovered" });
    assert.equal(result.ok, true);
    assert.deepEqual(await listFiles(dataDir), ["MEMORY.md"]);
    assert.equal(await fs.readFile(path.join(dataDir, "MEMORY.md"), "utf8"), "recovered");
  });

  test("recovers a lockfile held by a dead pid", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir, staleLockMs: 60000 });
    const pid = await deadPid();
    const lockPath = path.join(dataDir, "MEMORY.md.lock");
    await fs.writeFile(lockPath, JSON.stringify({ pid, acquiredAt: Date.now() }));
    const result = await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "recovered" });
    assert.equal(result.ok, true);
    assert.deepEqual(await listFiles(dataDir), ["MEMORY.md"]);
  });

  test("times out on a fresh lock held by a live process", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir, lockTimeoutMs: 150, staleLockMs: 60000 });
    const lockPath = path.join(dataDir, "MEMORY.md.lock");
    await fs.writeFile(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }));
    await assert.rejects(
      () => store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "blocked" }),
      /Timed out acquiring memory lock/,
    );
    await fs.unlink(lockPath);
    assert.deepEqual(await listFiles(dataDir), []);
  });

  test("serializes concurrent in-process mutations without losing entries", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    const writes = Array.from({ length: 12 }, (_, index) =>
      store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: `entry-${index}` }),
    );
    const results = await Promise.all(writes);
    for (const result of results) {
      assert.equal(result.ok, true);
    }
    const read = await store.read(GLOBAL_MEMORY);
    const lines = read.content.split("\n");
    assert.equal(lines.length, 12);
    assert.deepEqual(
      [...lines].sort(),
      Array.from({ length: 12 }, (_, index) => `entry-${index}`).sort(),
    );
    assert.deepEqual(await listFiles(dataDir), ["MEMORY.md"]);
  });

  test("serializes concurrent multi-process mutations", async () => {
    const dataDir = await makeTempDir();
    const scriptPath = path.join(dataDir, "child.mjs");
    await fs.writeFile(scriptPath, CHILD_SCRIPT);
    const runs = Array.from({ length: 6 }, (_, index) =>
      runChild(scriptPath, {
        CADUCEUS_STORE_MODULE: STORE_MODULE_URL,
        CADUCEUS_DATA_DIR: dataDir,
        CADUCEUS_ENTRY: `child-${index}`,
      }),
    );
    await Promise.all(runs);
    await fs.unlink(scriptPath);
    const store = new MarkdownMemoryStore({ dataDir });
    const read = await store.read(GLOBAL_MEMORY);
    const lines = read.content.split("\n");
    assert.equal(lines.length, 6);
    assert.deepEqual(
      [...lines].sort(),
      Array.from({ length: 6 }, (_, index) => `child-${index}`).sort(),
    );
    assert.deepEqual(await listFiles(dataDir), ["MEMORY.md"]);
  });

  test("the child script module path points at the store implementation", async () => {
    const module = (await import(STORE_MODULE_PATH)) as { MarkdownMemoryStore?: unknown };
    assert.equal(typeof module.MarkdownMemoryStore, "function");
    assert.equal(typeof MarkdownMemoryStore, "function");
  });
});

describe("MarkdownMemoryStore remove and replace on disk", () => {
  test("removes an entry from disk", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "one" });
    await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "two" });
    await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "three" });
    const result = await store.mutate({ action: "remove", scope: GLOBAL_MEMORY, oldText: "two" });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.content, "one\n\nthree");
    assert.equal(await fs.readFile(path.join(dataDir, "MEMORY.md"), "utf8"), "one\n\nthree");
  });

  test("removing the only entry leaves an empty file", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "only" });
    const result = await store.mutate({ action: "remove", scope: GLOBAL_MEMORY, oldText: "only" });
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.content, "");
    assert.equal(await fs.readFile(path.join(dataDir, "MEMORY.md"), "utf8"), "");
  });

  test("returns NOT_FOUND and does not write when the entry is missing", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "one" });
    const result = await store.mutate({ action: "remove", scope: GLOBAL_MEMORY, oldText: "two" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "NOT_FOUND");
    assert.equal(await fs.readFile(path.join(dataDir, "MEMORY.md"), "utf8"), "one");
  });

  test("returns INVALID_INPUT for an ambiguous entry", async () => {
    const dataDir = await makeTempDir();
    const store = new MarkdownMemoryStore({ dataDir });
    await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "one" });
    await store.mutate({ action: "add", scope: GLOBAL_MEMORY, text: "one" });
    const result = await store.mutate({ action: "remove", scope: GLOBAL_MEMORY, oldText: "one" });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.code, "INVALID_INPUT");
    assert.equal(await fs.readFile(path.join(dataDir, "MEMORY.md"), "utf8"), "one\none");
  });
});
