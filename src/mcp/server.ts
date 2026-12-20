import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ZodError } from "zod";

import { validateProjectId } from "../domain/memory.ts";
import type {
  CaduceusConfig,
  MemoryMutation,
  MemoryScope,
  SessionMessage,
  SessionSearchQuery,
} from "../domain/types.ts";
import { OllamaEmbeddingProvider } from "../embeddings/ollama.ts";
import type { QueryEmbeddingProvider } from "../embeddings/provider.ts";
import { openDatabase } from "../storage/db.ts";
import { MarkdownMemoryStore } from "../storage/markdown-store.ts";
import { SessionIndex } from "../storage/session-index.ts";
import { SkillStore, SkillStoreError } from "../storage/skill-store.ts";
import {
  memoryMutateInputSchema,
  memoryMutateInputShape,
  memoryReadInputSchema,
  memoryReadInputShape,
  sessionIngestInputSchema,
  sessionIngestInputShape,
  sessionSearchInputSchema,
  sessionSearchInputShape,
  skillManageInputSchema,
  skillManageInputShape,
  type MemoryMutateInput,
  type MemoryReadInput,
} from "./schemas.ts";

export type CaduceusServerDeps = {
  config: CaduceusConfig;
  memoryStore: MarkdownMemoryStore;
  sessionIndex: SessionIndex;
  skillStore: SkillStore;
  db: DatabaseSync;
  version?: string;
};

type ToolResult = {
  content: { type: "text"; text: string }[];
  isError?: boolean;
};

type MemoryReadEntry = {
  scope: "global-memory" | "global-user" | "project-memory";
  projectId?: string;
  content: string;
  charsUsed: number;
  charsLimit: number;
  sha256: string;
};

export function readPackageVersion(): string {
  const raw = fs.readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (
    typeof parsed === "object" &&
    parsed !== null &&
    typeof (parsed as { version?: unknown }).version === "string"
  ) {
    return (parsed as { version: string }).version;
  }
  throw new Error("package.json is missing a string version field");
}

export function createCaduceusDependencies(
  config: CaduceusConfig,
  embeddingProvider?: QueryEmbeddingProvider,
): CaduceusServerDeps {
  const db = openDatabase(path.join(config.dataDir, "memory.db"));
  const memoryStore = new MarkdownMemoryStore({
    dataDir: config.dataDir,
    charLimits: config.charLimits,
  });
  const provider =
    embeddingProvider ??
    new OllamaEmbeddingProvider({ baseUrl: config.ollamaUrl, model: config.embedModel });
  const sessionIndex = new SessionIndex(db, provider);
  const skillStore = new SkillStore({ skillsDir: config.skillsDir, db });
  return { config, memoryStore, sessionIndex, skillStore, db };
}

function jsonResult(payload: unknown, isError = false): ToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    isError,
  };
}

function validationFailure(error: ZodError): ToolResult {
  return jsonResult(
    {
      ok: false,
      code: "VALIDATION_ERROR",
      message: error.issues.map((issue) => issue.message).join("; "),
      issues: error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    },
    true,
  );
}

function toMemoryScope(
  scope: "global-memory" | "global-user" | "project-memory",
  projectId: string | undefined,
): MemoryScope {
  if (scope === "project-memory") {
    if (projectId === undefined) {
      throw new Error("projectId is required for project-memory scope");
    }
    return { kind: "project-memory", projectId };
  }
  return { kind: scope };
}

function buildMutation(input: MemoryMutateInput): MemoryMutation {
  const scope = toMemoryScope(input.scope, input.projectId);
  const expected =
    input.expectedSha256 === undefined ? {} : { expectedSha256: input.expectedSha256 };
  if (input.action === "add") {
    return { action: "add", scope, text: input.text ?? "", ...expected };
  }
  if (input.action === "replace") {
    return {
      action: "replace",
      scope,
      oldText: input.oldText ?? "",
      newText: input.newText ?? "",
      ...expected,
    };
  }
  return { action: "remove", scope, oldText: input.oldText ?? "", ...expected };
}

function toSearchQuery(input: {
  query: string;
  projectId?: string;
  threadId?: string;
  aroundPosition?: number;
  windowSize: number;
  mode: "hybrid" | "fts" | "semantic";
  limit: number;
}): SessionSearchQuery {
  return {
    query: input.query,
    windowSize: input.windowSize,
    mode: input.mode,
    limit: input.limit,
    ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
    ...(input.aroundPosition === undefined ? {} : { aroundPosition: input.aroundPosition }),
  };
}

async function readMemoryScope(
  deps: CaduceusServerDeps,
  scope: MemoryScope,
): Promise<MemoryReadEntry> {
  const result = await deps.memoryStore.read(scope);
  const entry: MemoryReadEntry = {
    scope: scope.kind,
    content: result.content,
    charsUsed: result.charsUsed,
    charsLimit: result.charsLimit,
    sha256: result.sha256,
  };
  if (scope.kind === "project-memory") {
    entry.projectId = scope.projectId;
  }
  return entry;
}

async function collectMemory(
  deps: CaduceusServerDeps,
  input: MemoryReadInput,
): Promise<MemoryReadEntry[]> {
  if (input.scope === "all") {
    const entries = [
      await readMemoryScope(deps, { kind: "global-memory" }),
      await readMemoryScope(deps, { kind: "global-user" }),
    ];
    if (input.projectId !== undefined) {
      entries.push(
        await readMemoryScope(deps, {
          kind: "project-memory",
          projectId: input.projectId,
        }),
      );
    }
    return entries;
  }
  return [await readMemoryScope(deps, toMemoryScope(input.scope, input.projectId))];
}

export function createCaduceusServer(deps: CaduceusServerDeps): McpServer {
  const server = new McpServer({
    name: "caduceus-mcp",
    version: deps.version ?? readPackageVersion(),
  });

  server.registerTool(
    "memory_read",
    {
      title: "Read curated memory",
      description:
        "Read bounded global memory, global user profile, or project memory. Use scope all to load every global file at session start.",
      inputSchema: memoryReadInputShape,
    },
    async (args) => {
      const parsed = memoryReadInputSchema.safeParse(args);
      if (!parsed.success) {
        return validationFailure(parsed.error);
      }
      try {
        const scopes = await collectMemory(deps, parsed.data);
        return jsonResult({ ok: true, scopes });
      } catch (error) {
        return jsonResult(
          {
            ok: false,
            code: "INVALID_INPUT",
            message: error instanceof Error ? error.message : String(error),
          },
          true,
        );
      }
    },
  );

  server.registerTool(
    "memory_mutate",
    {
      title: "Mutate curated memory",
      description:
        "Add, replace, or remove one entry in global memory, global user profile, or project memory. Returns CAPACITY_EXCEEDED or CONFLICT instead of writing when the file is full or stale.",
      inputSchema: memoryMutateInputShape,
    },
    async (args) => {
      const parsed = memoryMutateInputSchema.safeParse(args);
      if (!parsed.success) {
        return validationFailure(parsed.error);
      }
      const result = await deps.memoryStore.mutate(buildMutation(parsed.data));
      return jsonResult(result, !result.ok);
    },
  );

  server.registerTool(
    "session_ingest",
    {
      title: "Ingest session messages",
      description:
        "Index thread messages into SQLite FTS5 and optionally store Ollama embeddings. Re-ingesting the same thread and position updates rows in place.",
      inputSchema: sessionIngestInputShape,
    },
    async (args) => {
      const parsed = sessionIngestInputSchema.safeParse(args);
      if (!parsed.success) {
        return validationFailure(parsed.error);
      }
      const messages: SessionMessage[] = parsed.data.messages;
      const result = parsed.data.embed
        ? await deps.sessionIndex.ingestWithEmbeddings(messages)
        : deps.sessionIndex.ingest(messages);
      return jsonResult({ ok: true, ...result });
    },
  );

  server.registerTool(
    "session_search",
    {
      title: "Search session history",
      description:
        "Search indexed thread messages with hybrid, FTS5, or semantic mode. Provide threadId and aroundPosition to scroll a position window.",
      inputSchema: sessionSearchInputShape,
    },
    async (args) => {
      const parsed = sessionSearchInputSchema.safeParse(args);
      if (!parsed.success) {
        return validationFailure(parsed.error);
      }
      const result = await deps.sessionIndex.searchAsync(toSearchQuery(parsed.data));
      return jsonResult({ ok: true, ...result });
    },
  );

  server.registerTool(
    "skill_manage",
    {
      title: "Manage procedural skills",
      description:
        "List, read, create, patch, delete, or record use of skills inside the configured skills directory. Supports stale skill discovery through staleDays, and read accepts recordUse: true to record a use atomically.",
      inputSchema: skillManageInputShape,
    },
    async (args) => {
      const parsed = skillManageInputSchema.safeParse(args);
      if (!parsed.success) {
        return validationFailure(parsed.error);
      }
      const input = parsed.data;
      try {
        if (input.action === "list") {
          const skills = await deps.skillStore.list(
            input.staleDays === undefined ? {} : { staleDays: input.staleDays },
          );
          return jsonResult({ ok: true, action: "list", skills });
        }
        if (input.action === "read") {
          const skill = await deps.skillStore.read(input.name ?? "");
          if (input.recordUse) {
            const usage = await deps.skillStore.recordUse(skill.name, input.usedAt);
            return jsonResult({
              ok: true,
              action: "read",
              skill: { ...skill, useCount: usage.useCount, lastUsedAt: usage.lastUsedAt },
            });
          }
          return jsonResult({ ok: true, action: "read", skill });
        }
        if (input.action === "create") {
          const skill = await deps.skillStore.create(input.name ?? "", input.content ?? "");
          return jsonResult({ ok: true, action: "create", skill });
        }
        if (input.action === "patch") {
          const skill = await deps.skillStore.patch(
            input.name ?? "",
            input.oldText ?? "",
            input.newText ?? "",
          );
          return jsonResult({ ok: true, action: "patch", skill });
        }
        if (input.action === "delete") {
          const result = await deps.skillStore.delete(input.name ?? "");
          return jsonResult({ ok: true, action: "delete", ...result });
        }
        const result = await deps.skillStore.recordUse(input.name ?? "", input.usedAt);
        return jsonResult({ ok: true, action: "record_use", ...result });
      } catch (error) {
        if (error instanceof SkillStoreError) {
          return jsonResult({ ok: false, code: error.code, message: error.message }, true);
        }
        throw error;
      }
    },
  );

  server.registerResource(
    "global-memory",
    "memory://global/memory",
    {
      title: "Global memory",
      description: "Bounded global MEMORY.md content.",
      mimeType: "text/markdown",
    },
    async (uri) => {
      const result = await deps.memoryStore.read({ kind: "global-memory" });
      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: result.content }],
      };
    },
  );

  server.registerResource(
    "global-user",
    "memory://global/user",
    {
      title: "Global user profile",
      description: "Bounded global USER.md content.",
      mimeType: "text/markdown",
    },
    async (uri) => {
      const result = await deps.memoryStore.read({ kind: "global-user" });
      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: result.content }],
      };
    },
  );

  const projectMemoryTemplate = new ResourceTemplate("memory://project/{projectId}/memory", {
    list: async () => {
      const projectIds = await deps.memoryStore.listProjectIds();
      return {
        resources: projectIds.map((projectId) => ({
          uri: `memory://project/${projectId}/memory`,
          name: `project-memory:${projectId}`,
          title: `Project memory (${projectId})`,
          description: `Bounded MEMORY.md for project ${projectId}.`,
          mimeType: "text/markdown",
        })),
      };
    },
  });

  server.registerResource(
    "project-memory",
    projectMemoryTemplate,
    {
      title: "Project memory",
      description: "Bounded per-project MEMORY.md content.",
      mimeType: "text/markdown",
    },
    async (uri, variables) => {
      const raw = variables["projectId"];
      const projectId = Array.isArray(raw) ? raw[0] : raw;
      if (projectId === undefined || !validateProjectId(projectId)) {
        throw new Error(`Invalid projectId in resource URI: ${String(raw)}`);
      }
      const result = await deps.memoryStore.read({ kind: "project-memory", projectId });
      return {
        contents: [{ uri: uri.href, mimeType: "text/markdown", text: result.content }],
      };
    },
  );

  return server;
}
