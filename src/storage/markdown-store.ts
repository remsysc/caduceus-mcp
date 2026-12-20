import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import type { Stats } from "node:fs";
import path from "node:path";

import { DEFAULT_CHAR_LIMITS } from "../domain/config.ts";
import {
  applyMemoryMutation,
  computeSha256,
  countCharacters,
  resolveScopeCharLimit,
  validateProjectId,
} from "../domain/memory.ts";
import type {
  CaduceusConfig,
  MemoryMutation,
  MemoryResult,
  MemoryScope,
} from "../domain/types.ts";

export type MarkdownMemoryStoreOptions = {
  dataDir: string;
  charLimits?: CaduceusConfig["charLimits"];
  lockTimeoutMs?: number;
  staleLockMs?: number;
};

type LockRecord = {
  pid?: unknown;
  acquiredAt?: unknown;
};

const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_STALE_LOCK_MS = 30000;
const MIN_BACKOFF_MS = 2;
const MAX_BACKOFF_MS = 8;

function hasErrorCode(error: unknown, code: string): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  return (error as { code?: unknown }).code === code;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !hasErrorCode(error, "ESRCH");
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

async function readFileOrEmpty(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return "";
    }
    throw error;
  }
}

async function unlinkIfPresent(filePath: string): Promise<void> {
  try {
    await fs.unlink(filePath);
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) {
      throw error;
    }
  }
}

export class MarkdownMemoryStore {
  private readonly dataDir: string;
  private readonly charLimits: CaduceusConfig["charLimits"];
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;

  constructor(options: MarkdownMemoryStoreOptions) {
    this.dataDir = options.dataDir;
    this.charLimits = options.charLimits ?? DEFAULT_CHAR_LIMITS;
    this.lockTimeoutMs = options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
    this.staleLockMs = options.staleLockMs ?? DEFAULT_STALE_LOCK_MS;
  }

  async read(scope: MemoryScope): Promise<Extract<MemoryResult, { ok: true }>> {
    const charsLimit = resolveScopeCharLimit(scope, this.charLimits);
    const targetPath = this.resolvePath(scope);
    const content = await readFileOrEmpty(targetPath);
    return {
      ok: true,
      charsUsed: countCharacters(content),
      charsLimit,
      sha256: computeSha256(content),
      content,
    };
  }

  async listProjectIds(): Promise<string[]> {
    const projectsRoot = path.resolve(this.dataDir, "projects");
    let entries: string[];
    try {
      entries = await fs.readdir(projectsRoot);
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) {
        return [];
      }
      throw error;
    }

    const realProjectsRoot = await fs.realpath(projectsRoot);
    const projectIds: string[] = [];

    for (const name of entries) {
      if (!validateProjectId(name)) {
        continue;
      }
      const candidatePath = path.join(projectsRoot, name, "MEMORY.md");
      let realTargetPath: string;
      try {
        realTargetPath = await fs.realpath(candidatePath);
      } catch (error) {
        if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) {
          continue;
        }
        throw error;
      }
      if (!realTargetPath.startsWith(`${realProjectsRoot}${path.sep}`)) {
        continue;
      }
      let stats: Stats;
      try {
        stats = await fs.stat(realTargetPath);
      } catch (error) {
        if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) {
          continue;
        }
        throw error;
      }
      if (!stats.isFile()) {
        continue;
      }
      projectIds.push(name);
    }

    return projectIds.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  }

  async mutate(mutation: MemoryMutation): Promise<MemoryResult> {
    const charsLimit = resolveScopeCharLimit(mutation.scope, this.charLimits);
    let targetPath: string;
    try {
      targetPath = this.resolvePath(mutation.scope);
    } catch (error) {
      return {
        ok: false,
        code: "INVALID_INPUT",
        charsUsed: 0,
        charsLimit,
        sha256: computeSha256(""),
        message: error instanceof Error ? error.message : "Invalid memory scope",
      };
    }

    await fs.mkdir(path.dirname(targetPath), { recursive: true });
    const lockPath = `${targetPath}.lock`;
    await this.acquireLock(lockPath);

    let tmpPath: string | undefined;
    try {
      const currentContent = await readFileOrEmpty(targetPath);
      const currentChars = countCharacters(currentContent);
      const currentSha256 = computeSha256(currentContent);

      if (mutation.expectedSha256 !== undefined && mutation.expectedSha256 !== currentSha256) {
        return {
          ok: false,
          code: "CONFLICT",
          charsUsed: currentChars,
          charsLimit,
          sha256: currentSha256,
          message: "Memory file changed since expectedSha256",
        };
      }

      const result = applyMemoryMutation(currentContent, mutation, charsLimit);
      if (!result.ok) {
        return result;
      }

      tmpPath = `${targetPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
      await fs.writeFile(tmpPath, result.content, "utf8");
      await fs.rename(tmpPath, targetPath);
      tmpPath = undefined;
      return result;
    } catch (error) {
      if (tmpPath !== undefined) {
        await unlinkIfPresent(tmpPath);
      }
      throw error;
    } finally {
      await unlinkIfPresent(lockPath);
    }
  }

  private resolvePath(scope: MemoryScope): string {
    switch (scope.kind) {
      case "global-memory":
        return path.join(this.dataDir, "MEMORY.md");
      case "global-user":
        return path.join(this.dataDir, "USER.md");
      case "project-memory": {
        if (!validateProjectId(scope.projectId)) {
          throw new Error(`Invalid projectId: ${scope.projectId}`);
        }
        const projectsRoot = path.resolve(this.dataDir, "projects");
        const targetPath = path.resolve(projectsRoot, scope.projectId, "MEMORY.md");
        if (!targetPath.startsWith(`${projectsRoot}${path.sep}`)) {
          throw new Error(`Invalid projectId escapes projects root: ${scope.projectId}`);
        }
        return targetPath;
      }
      default: {
        const _exhaustive: never = scope;
        throw new Error(`Unsupported memory scope: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  private async acquireLock(lockPath: string): Promise<void> {
    const deadline = Date.now() + this.lockTimeoutMs;
    for (;;) {
      try {
        const handle = await fs.open(lockPath, "wx");
        try {
          await handle.writeFile(
            JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }),
            "utf8",
          );
        } finally {
          await handle.close();
        }
        return;
      } catch (error) {
        if (!hasErrorCode(error, "EEXIST")) {
          throw error;
        }
        const lockState = await this.inspectLock(lockPath);
        if (lockState === "missing") {
          continue;
        }
        if (lockState === "stale") {
          await unlinkIfPresent(lockPath);
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out acquiring memory lock at ${lockPath}`);
        }
        await delay(MIN_BACKOFF_MS + Math.random() * (MAX_BACKOFF_MS - MIN_BACKOFF_MS));
      }
    }
  }

  private async inspectLock(lockPath: string): Promise<"missing" | "stale" | "live"> {
    let stats: Stats;
    try {
      stats = await fs.stat(lockPath);
    } catch (error) {
      if (hasErrorCode(error, "ENOENT")) {
        return "missing";
      }
      throw error;
    }
    if (Date.now() - stats.mtimeMs > this.staleLockMs) {
      return "stale";
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(lockPath, "utf8"));
    } catch {
      return "live";
    }
    if (typeof parsed !== "object" || parsed === null) {
      return "live";
    }
    const record = parsed as LockRecord;
    if (typeof record.acquiredAt === "number" && Date.now() - record.acquiredAt > this.staleLockMs) {
      return "stale";
    }
    if (typeof record.pid === "number" && !isProcessAlive(record.pid)) {
      return "stale";
    }
    return "live";
  }
}
