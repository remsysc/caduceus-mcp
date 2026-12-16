#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { parseCliArgs } from "./cli/args.ts";
import type { CliCommand } from "./cli/args.ts";
import { runDoctor } from "./cli/doctor.ts";
import { formatHelpText } from "./cli/help.ts";
import { runSetup } from "./cli/setup.ts";
import { ConfigError, loadConfig } from "./domain/config.ts";
import type { CaduceusConfig } from "./domain/types.ts";
import {
  createCaduceusDependencies,
  createCaduceusServer,
  readPackageVersion,
} from "./mcp/server.ts";

export { formatHelpText, parseCliArgs };
export type { CliCommand };

async function runServeServer(env: NodeJS.ProcessEnv): Promise<number> {
  let config: CaduceusConfig;
  try {
    config = loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`caduceus-mcp failed: ${error.message}\n`);
      return 1;
    }
    throw error;
  }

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

export async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const command = parseCliArgs(argv);
  switch (command.kind) {
    case "version":
      process.stdout.write(`${readPackageVersion()}\n`);
      return 0;
    case "help":
      process.stdout.write(formatHelpText(readPackageVersion(), command.topic));
      return 0;
    case "error":
      process.stderr.write(`${command.message}\n${command.hint}\n`);
      return 1;
    case "doctor":
      return runDoctor(command, { env });
    case "setup":
      return runSetup(command, { env });
    case "serve":
      return runServeServer(env);
    default: {
      const _exhaustive: never = command;
      throw new Error(`Unsupported CLI command: ${JSON.stringify(_exhaustive)}`);
    }
  }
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

function normalizePathForCompare(filePath: string): string {
  return process.platform === "win32" ? filePath.toLowerCase() : filePath;
}

function isMainModule(): boolean {
  const entryPath = resolveEntryPath();
  if (entryPath === undefined) {
    return false;
  }
  return normalizePathForCompare(entryPath) === normalizePathForCompare(resolveModulePath());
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
