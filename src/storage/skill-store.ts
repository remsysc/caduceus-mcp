import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  readlink,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { lintSkillMarkdown, validateSkillName } from "../domain/skill-lint.ts";

export type SkillStoreErrorCode =
  | "INVALID_NAME"
  | "PATH_TRAVERSAL"
  | "INVALID_FRONTMATTER"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "INVALID_PATCH";

export class SkillStoreError extends Error {
  readonly code: SkillStoreErrorCode;

  constructor(code: SkillStoreErrorCode, message: string) {
    super(message);
    this.name = "SkillStoreError";
    this.code = code;
  }
}

export type SkillSummary = {
  name: string;
  description: string;
  useCount: number;
  lastUsedAt: string | null;
  updatedAt: string;
  isStale: boolean;
};

export type SkillDocument = {
  name: string;
  description: string;
  content: string;
  useCount: number;
  lastUsedAt: string | null;
};

export type SkillListOptions = {
  staleDays?: number;
  now?: Date;
};

export type SkillStoreOptions = {
  skillsDir: string;
  db: DatabaseSync;
};

type UsageRecord = {
  useCount: number;
  lastUsedAt: string | null;
};

type ContainedPath = {
  realPath: string;
  stats: Stats;
};

type ScannedSkill = {
  name: string;
  description: string;
  mtimeMs: number;
};

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

function isMissingError(error: unknown): boolean {
  return isErrnoCode(error, "ENOENT") || isErrnoCode(error, "ENOTDIR");
}

export class SkillStore {
  readonly skillsDir: string;
  readonly db: DatabaseSync;

  constructor(options: SkillStoreOptions) {
    this.skillsDir = options.skillsDir;
    this.db = options.db;
  }

  async list(options?: SkillListOptions): Promise<SkillSummary[]> {
    const root = await this.resolveRoot(false);
    if (root === null) {
      return [];
    }
    let entries: string[];
    try {
      entries = await readdir(root);
    } catch (error) {
      if (isMissingError(error)) {
        return [];
      }
      throw error;
    }
    const scanned: ScannedSkill[] = [];
    for (const entryName of entries) {
      if (!validateSkillName(entryName)) {
        continue;
      }
      try {
        const dir = await this.resolveSkillDir(root, entryName);
        if (dir === null) {
          continue;
        }
        const file = await this.resolveSkillFile(root, dir.path);
        if (file === null) {
          continue;
        }
        const content = await readFile(file.path, "utf8");
        const lint = lintSkillMarkdown(content);
        if (!lint.ok) {
          continue;
        }
        scanned.push({
          name: lint.frontmatter.name,
          description: lint.frontmatter.description,
          mtimeMs: file.stats.mtimeMs,
        });
      } catch {
        continue;
      }
    }
    const usageRows = this.db
      .prepare("SELECT skill_name, use_count, last_used_at FROM skill_usage")
      .all();
    const usageByName = new Map<string, UsageRecord>();
    for (const row of usageRows) {
      const key = String(row["skill_name"]);
      const rawLastUsed = row["last_used_at"];
      usageByName.set(key, {
        useCount: Number(row["use_count"]),
        lastUsedAt:
          rawLastUsed === null || rawLastUsed === undefined ? null : String(rawLastUsed),
      });
    }
    const now = options?.now ?? new Date();
    const staleDays = options?.staleDays;
    const cutoffMs =
      staleDays !== undefined ? now.getTime() - staleDays * 86_400_000 : 0;
    const summaries: SkillSummary[] = scanned.map((skill) => {
      const usage = usageByName.get(skill.name);
      const useCount = usage?.useCount ?? 0;
      const lastUsedAt = usage?.lastUsedAt ?? null;
      let isStale = false;
      if (staleDays !== undefined) {
        let referenceTimeMs = skill.mtimeMs;
        if (lastUsedAt !== null) {
          const parsed = Date.parse(lastUsedAt);
          if (Number.isFinite(parsed)) {
            referenceTimeMs = parsed;
          }
        }
        isStale = referenceTimeMs < cutoffMs;
      }
      return {
        name: skill.name,
        description: skill.description,
        useCount,
        lastUsedAt,
        updatedAt: new Date(skill.mtimeMs).toISOString(),
        isStale,
      };
    });
    summaries.sort((left, right) => {
      if (left.name < right.name) {
        return -1;
      }
      if (left.name > right.name) {
        return 1;
      }
      return 0;
    });
    return summaries;
  }

  async read(name: string): Promise<SkillDocument> {
    this.assertValidName(name);
    const root = await this.requireRoot();
    const dir = await this.requireSkillDir(root, name);
    const file = await this.requireSkillFile(root, dir.path, name);
    const content = await readFile(file.path, "utf8");
    const lint = lintSkillMarkdown(content);
    if (!lint.ok) {
      throw new SkillStoreError("INVALID_FRONTMATTER", lint.errors.join("; "));
    }
    const usage = this.readUsage(name);
    return {
      name: lint.frontmatter.name,
      description: lint.frontmatter.description,
      content,
      useCount: usage.useCount,
      lastUsedAt: usage.lastUsedAt,
    };
  }

  async create(name: string, content: string): Promise<SkillDocument> {
    this.assertValidName(name);
    const lint = lintSkillMarkdown(content);
    if (!lint.ok) {
      throw new SkillStoreError("INVALID_FRONTMATTER", lint.errors.join("; "));
    }
    if (lint.frontmatter.name !== name) {
      throw new SkillStoreError(
        "INVALID_FRONTMATTER",
        `Frontmatter name "${lint.frontmatter.name}" does not match skill name "${name}"`,
      );
    }
    const root = await this.resolveRoot(true);
    if (root === null) {
      throw new SkillStoreError("NOT_FOUND", `Skills directory is unavailable: ${this.skillsDir}`);
    }
    const dirPath = path.resolve(root, name);
    if (!this.isInside(root, dirPath)) {
      throw new SkillStoreError("PATH_TRAVERSAL", `Skill path escapes skills directory: ${name}`);
    }
    const skillFilePath = path.join(dirPath, "SKILL.md");
    const dirInfo = await this.assertPathContained(root, dirPath);
    if (dirInfo !== null) {
      if (!dirInfo.stats.isDirectory()) {
        throw new SkillStoreError("ALREADY_EXISTS", `Skill already exists: ${name}`);
      }
      const existingFile = await this.assertPathContained(root, skillFilePath);
      if (existingFile !== null) {
        throw new SkillStoreError("ALREADY_EXISTS", `Skill already exists: ${name}`);
      }
    } else {
      await mkdir(dirPath, { recursive: false });
    }
    await this.writeAtomic(skillFilePath, content);
    this.db
      .prepare(
        "INSERT OR IGNORE INTO skill_usage(skill_name, use_count, last_used_at, created_at) VALUES (?, 0, NULL, ?)",
      )
      .run(name, new Date().toISOString());
    return {
      name,
      description: lint.frontmatter.description,
      content,
      useCount: 0,
      lastUsedAt: null,
    };
  }

  async patch(name: string, oldText: string, newText: string): Promise<SkillDocument> {
    this.assertValidName(name);
    const root = await this.requireRoot();
    const dir = await this.requireSkillDir(root, name);
    const file = await this.requireSkillFile(root, dir.path, name);
    if (oldText.length === 0) {
      throw new SkillStoreError("INVALID_PATCH", "oldText must not be empty");
    }
    const content = await readFile(file.path, "utf8");
    const firstMatch = content.indexOf(oldText);
    if (firstMatch === -1) {
      throw new SkillStoreError("INVALID_PATCH", "oldText was not found in skill content");
    }
    let matchCount = 0;
    let cursor = 0;
    while (cursor <= content.length - oldText.length) {
      const found = content.indexOf(oldText, cursor);
      if (found === -1) {
        break;
      }
      matchCount += 1;
      if (matchCount > 1) {
        throw new SkillStoreError("INVALID_PATCH", "oldText matches more than once");
      }
      cursor = found + 1;
    }
    const patched =
      content.slice(0, firstMatch) + newText + content.slice(firstMatch + oldText.length);
    const lint = lintSkillMarkdown(patched);
    if (!lint.ok) {
      throw new SkillStoreError("INVALID_FRONTMATTER", lint.errors.join("; "));
    }
    if (lint.frontmatter.name !== name) {
      throw new SkillStoreError(
        "INVALID_FRONTMATTER",
        `Frontmatter name "${lint.frontmatter.name}" does not match skill name "${name}"`,
      );
    }
    await this.writeAtomic(file.path, patched);
    const usage = this.readUsage(name);
    return {
      name,
      description: lint.frontmatter.description,
      content: patched,
      useCount: usage.useCount,
      lastUsedAt: usage.lastUsedAt,
    };
  }

  async delete(name: string): Promise<{ deleted: true; name: string }> {
    this.assertValidName(name);
    const root = await this.requireRoot();
    const dir = await this.requireSkillDir(root, name);
    await rm(dir.path, { recursive: true, force: false });
    this.db.prepare("DELETE FROM skill_usage WHERE skill_name = ?").run(name);
    return { deleted: true, name };
  }

  async recordUse(
    name: string,
    usedAt?: string,
  ): Promise<{ name: string; useCount: number; lastUsedAt: string }> {
    this.assertValidName(name);
    const root = await this.requireRoot();
    const dir = await this.requireSkillDir(root, name);
    await this.requireSkillFile(root, dir.path, name);
    const lastUsedAt = usedAt ?? new Date().toISOString();
    this.db
      .prepare(
        "INSERT INTO skill_usage(skill_name, use_count, last_used_at, created_at) VALUES (?, 1, ?, ?) ON CONFLICT(skill_name) DO UPDATE SET use_count = skill_usage.use_count + 1, last_used_at = excluded.last_used_at",
      )
      .run(name, lastUsedAt, new Date().toISOString());
    const usage = this.readUsage(name);
    return {
      name,
      useCount: usage.useCount,
      lastUsedAt: usage.lastUsedAt ?? lastUsedAt,
    };
  }

  private assertValidName(name: string): void {
    if (
      name.includes("..") ||
      path.isAbsolute(name) ||
      name.includes("/") ||
      name.includes("\\")
    ) {
      throw new SkillStoreError(
        "PATH_TRAVERSAL",
        `Skill name contains disallowed path characters: ${name}`,
      );
    }
    if (!validateSkillName(name)) {
      throw new SkillStoreError("INVALID_NAME", `Invalid skill name: ${name}`);
    }
  }

  private isInside(root: string, target: string): boolean {
    const relative = path.relative(root, target);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  }

  private async resolveRoot(createIfMissing: boolean): Promise<string | null> {
    try {
      return await realpath(this.skillsDir);
    } catch (error) {
      if (!isMissingError(error)) {
        throw error;
      }
      if (!createIfMissing) {
        return null;
      }
      await mkdir(this.skillsDir, { recursive: true });
      return await realpath(this.skillsDir);
    }
  }

  private async requireRoot(): Promise<string> {
    const root = await this.resolveRoot(false);
    if (root === null) {
      throw new SkillStoreError("NOT_FOUND", `Skills directory does not exist: ${this.skillsDir}`);
    }
    return root;
  }

  private async assertPathContained(root: string, target: string): Promise<ContainedPath | null> {
    if (!this.isInside(root, target)) {
      throw new SkillStoreError("PATH_TRAVERSAL", `Path escapes skills directory: ${target}`);
    }
    let linkInfo: Stats;
    try {
      linkInfo = await lstat(target);
    } catch (error) {
      if (isMissingError(error)) {
        return null;
      }
      throw error;
    }
    let resolved: string;
    try {
      resolved = await realpath(target);
    } catch (error) {
      if (isMissingError(error) && linkInfo.isSymbolicLink()) {
        const linkTarget = await readlink(target);
        resolved = path.resolve(path.dirname(target), linkTarget);
        if (!this.isInside(root, resolved)) {
          throw new SkillStoreError(
            "PATH_TRAVERSAL",
            `Symlink escapes skills directory: ${target}`,
          );
        }
        return null;
      }
      if (isMissingError(error)) {
        return null;
      }
      throw error;
    }
    if (!this.isInside(root, resolved)) {
      throw new SkillStoreError(
        "PATH_TRAVERSAL",
        `Resolved path escapes skills directory: ${target}`,
      );
    }
    const resolvedStats = await stat(resolved);
    return { realPath: resolved, stats: resolvedStats };
  }

  private async resolveSkillDir(
    root: string,
    name: string,
  ): Promise<{ path: string; realPath: string } | null> {
    const candidate = path.resolve(root, name);
    const info = await this.assertPathContained(root, candidate);
    if (info === null || !info.stats.isDirectory()) {
      return null;
    }
    return { path: candidate, realPath: info.realPath };
  }

  private async resolveSkillFile(
    root: string,
    dirPath: string,
  ): Promise<{ path: string; realPath: string; stats: Stats } | null> {
    const candidate = path.join(dirPath, "SKILL.md");
    const info = await this.assertPathContained(root, candidate);
    if (info === null || !info.stats.isFile()) {
      return null;
    }
    return { path: candidate, realPath: info.realPath, stats: info.stats };
  }

  private async requireSkillDir(
    root: string,
    name: string,
  ): Promise<{ path: string; realPath: string }> {
    const dir = await this.resolveSkillDir(root, name);
    if (dir === null) {
      throw new SkillStoreError("NOT_FOUND", `Skill not found: ${name}`);
    }
    return dir;
  }

  private async requireSkillFile(
    root: string,
    dirPath: string,
    name: string,
  ): Promise<{ path: string; realPath: string; stats: Stats }> {
    const file = await this.resolveSkillFile(root, dirPath);
    if (file === null) {
      throw new SkillStoreError("NOT_FOUND", `Skill not found: ${name}`);
    }
    return file;
  }

  private readUsage(name: string): UsageRecord {
    const row = this.db
      .prepare("SELECT use_count, last_used_at FROM skill_usage WHERE skill_name = ?")
      .get(name);
    if (row === undefined) {
      return { useCount: 0, lastUsedAt: null };
    }
    const rawLastUsed = row["last_used_at"];
    return {
      useCount: Number(row["use_count"]),
      lastUsedAt:
        rawLastUsed === null || rawLastUsed === undefined ? null : String(rawLastUsed),
    };
  }

  private async writeAtomic(filePath: string, content: string): Promise<void> {
    const tempPath = path.join(
      path.dirname(filePath),
      `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(tempPath, content, { encoding: "utf8", flag: "wx" });
      await rename(tempPath, filePath);
    } catch (error) {
      try {
        await rm(tempPath, { force: true });
      } catch {
        void 0;
      }
      throw error;
    }
  }
}
