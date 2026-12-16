#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { loadConfig } from "./domain/config.ts";
import {
  createCaduceusDependencies,
  createCaduceusServer,
  readPackageVersion,
} from "./mcp/server.ts";

export type CliCommand =
  | { kind: "version" }
  | { kind: "help" }
  | { kind: "serve" }
  | { kind: "unknown"; flag: string };

export function parseCliArgs(argv: readonly string[]): CliCommand {
  for (const arg of argv) {
    if (arg === "--version" || arg === "-v") {
      return { kind: "version" };
    }
    if (arg === "--help" || arg === "-h") {
      return { kind: "help" };
    }
    return { kind: "unknown", flag: arg };
  }
  return { kind: "serve" };
}

export function formatHelpText(version: string): string {
  return [
    `caduceus-mcp ${version}`,
    "",
    "Usage:",
    "  caduceus-mcp",
    "  caduceus-mcp --version",
    "  caduceus-mcp --help",
    "",
    "Flags:",
    "  -v, --version   Print the version and exit",
    "  -h, --help      Print this help and exit",
    "",
    "Environment:",
    "  CADUCEUS_DATA_DIR              Directory for MEMORY.md, USER.md, projects, and memory.db",
    "  CADUCEUS_SKILLS_DIR            Directory containing skill folders",
    "  CADUCEUS_OLLAMA_URL            Ollama base URL (default http://127.0.0.1:11434)",
    "  CADUCEUS_EMBED_MODEL           Ollama embedding model (default qwen3-embedding:0.6b)",
    "  CADUCEUS_GLOBAL_MEMORY_LIMIT   Character cap for MEMORY.md (default 2200)",
    "  CADUCEUS_GLOBAL_USER_LIMIT     Character cap for USER.md (default 1375)",
    "  CADUCEUS_PROJECT_MEMORY_LIMIT  Character cap for project MEMORY.md (default 2200)",
    "",
    "Tools:",
    "  memory_read      Read global memory, user profile, and project memory",
    "  memory_mutate    Add, replace, or remove a memory entry",
    "  session_ingest   Index thread messages for search",
    "  session_search   Search indexed thread messages",
    "  skill_manage     List, read, create, patch, delete, or record skill use",
    "",
    "Run without flags to start the MCP stdio server.",
    "",
  ].join("\n");
}

export async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const command = parseCliArgs(argv);
  if (command.kind === "version") {
    process.stdout.write(`${readPackageVersion()}\n`);
    return 0;
  }
  if (command.kind === "help") {
    process.stdout.write(formatHelpText(readPackageVersion()));
    return 0;
  }
  if (command.kind === "unknown") {
    process.stderr.write(
      `Unknown option: ${command.flag}\nRun "caduceus-mcp --help" for usage.\n`,
    );
    return 1;
  }

  const config = loadConfig(env);
  const deps = createCaduceusDependencies(config);
  const server = createCaduceusServer(deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = (): void => {
    void (async () => {
      try {
        await server.close();
      } catch {
        void 0;
      }
      try {
        deps.db.close();
      } catch {
        void 0;
      }
      process.exit(0);
    })();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  return 0;
}

function resolveEntryPath(): string | undefined {
  const argvPath = process.argv[1];
  if (argvPath === undefined || argvPath.length === 0) {
    return undefined;
  }
  try {
    return realpathSync(argvPath);
  } catch {
    return path.resolve(argvPath);
  }
}

function resolveModulePath(): string {
  const modulePath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(modulePath);
  } catch {
    return path.resolve(modulePath);
  }
}

function isMainModule(): boolean {
  const entryPath = resolveEntryPath();
  if (entryPath === undefined) {
    return false;
  }
  return entryPath === resolveModulePath();
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`caduceus-mcp failed: ${message}\n`);
      process.exitCode = 1;
    },
  );
}
