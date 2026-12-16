import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { ConfigError, loadConfig } from "../domain/config.ts";
import type { CaduceusConfig } from "../domain/types.ts";
import { OllamaEmbeddingProvider } from "../embeddings/ollama.ts";
import { openDatabase } from "../storage/db.ts";

import type {
  CaduceusEnvKey,
  McpClientId,
  ServerLaunchMode,
  SetupCommand,
} from "./args.ts";
import { CONFIG_ENV_KEYS } from "./args.ts";
import {
  buildClientConfigArtifact,
  buildServerEntry,
  mergeMcpServersConfig,
  resolveDefaultClientConfigPath,
  STARTUP_RULES_SNIPPET,
} from "./clients.ts";
import type { ClientConfigArtifact, MergeAction, McpServerEntry } from "./clients.ts";

export type StorageAction = "created" | "exists" | "would-create" | "migrated" | "would-migrate";

export type StorageReport = {
  dataDir: StorageAction;
  skillsDir: StorageAction;
  memoryFile: StorageAction;
  userFile: StorageAction;
  database: StorageAction;
};

export type OllamaStatus = "ready" | "unavailable" | "skipped";

export type ConfigAction =
  | "created"
  | "updated"
  | "unchanged"
  | "would-create"
  | "would-update"
  | "not-written";

export type SetupReport = {
  ok: true;
  dryRun: boolean;
  client: McpClientId;
  mode: ServerLaunchMode;
  name: string;
  paths: {
    dataDir: string;
    skillsDir: string;
    entryScriptPath: string;
  };
  storage: StorageReport;
  ollama: OllamaStatus;
  config: {
    ollamaUrl: string;
    embedModel: string;
    env: Record<string, string>;
  };
  configPath: string | null;
  configAction: ConfigAction;
  artifact: ClientConfigArtifact;
  nextSteps: string[];
  rulesSnippet?: string;
};

export type SetupRuntimeDeps = {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  homeDir?: string;
  platform?: NodeJS.Platform;
  entryScriptPath?: string;
  checkOllama?: (config: CaduceusConfig) => Promise<boolean>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
};

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function expandTilde(input: string, homeDir: string): string {
  if (input === "~") {
    return homeDir;
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(homeDir, input.slice(2));
  }
  return input;
}

export function resolveEntryScriptPath(moduleUrl: string): string {
  const moduleDir = path.dirname(fileURLToPath(moduleUrl));
  return path.resolve(moduleDir, "..", "..", "dist", "index.js");
}

function defaultMigrationsDir(): string {
  return path.join(import.meta.dirname, "..", "storage", "migrations");
}

function configValueForEnvKey(key: CaduceusEnvKey, config: CaduceusConfig): string {
  switch (key) {
    case "CADUCEUS_DATA_DIR":
      return config.dataDir;
    case "CADUCEUS_SKILLS_DIR":
      return config.skillsDir;
    case "CADUCEUS_OLLAMA_URL":
      return config.ollamaUrl;
    case "CADUCEUS_EMBED_MODEL":
      return config.embedModel;
    case "CADUCEUS_GLOBAL_MEMORY_LIMIT":
      return String(config.charLimits.globalMemory);
    case "CADUCEUS_GLOBAL_USER_LIMIT":
      return String(config.charLimits.globalUser);
    case "CADUCEUS_PROJECT_MEMORY_LIMIT":
      return String(config.charLimits.projectMemory);
    default: {
      const _exhaustive: never = key;
      throw new Error(`Unsupported environment key: ${String(_exhaustive)}`);
    }
  }
}

function buildCustomEnv(mergedEnv: NodeJS.ProcessEnv, config: CaduceusConfig): Record<string, string> {
  const customEnv: Record<string, string> = {};
  for (const key of CONFIG_ENV_KEYS) {
    const raw = mergedEnv[key];
    if (raw === undefined || raw.trim().length === 0) {
      continue;
    }
    customEnv[key] = configValueForEnvKey(key, config);
  }
  return customEnv;
}

function ensureDirectory(directory: string, dryRun: boolean): StorageAction {
  if (fs.existsSync(directory)) {
    return "exists";
  }
  if (dryRun) {
    return "would-create";
  }
  fs.mkdirSync(directory, { recursive: true });
  return "created";
}

function ensureFile(filePath: string, dryRun: boolean): StorageAction {
  if (fs.existsSync(filePath)) {
    return "exists";
  }
  if (dryRun) {
    return "would-create";
  }
  try {
    fs.writeFileSync(filePath, "", { encoding: "utf8", flag: "wx" });
    return "created";
  } catch (error) {
    if (isErrnoCode(error, "EEXIST")) {
      return "exists";
    }
    throw error;
  }
}

function countMigrationFiles(migrationsDir: string): number {
  try {
    return fs.readdirSync(migrationsDir).filter((file) => file.endsWith(".sql")).length;
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return 0;
    }
    throw error;
  }
}

function countAppliedMigrations(dbPath: string): number | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get();
    if (row === undefined) {
      return 0;
    }
    const count = Number(row["count"]);
    return Number.isFinite(count) ? count : 0;
  } catch {
    return undefined;
  } finally {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        void 0;
      }
    }
  }
}

function countAppliedMigrationsFromSnapshot(dbPath: string): number | undefined {
  const snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), "caduceus-mcp-setup-dry-run-"));
  try {
    const snapshotPath = path.join(snapshotDir, "memory.db");
    fs.copyFileSync(dbPath, snapshotPath);
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      fs.copyFileSync(walPath, `${snapshotPath}-wal`);
    }
    return countAppliedMigrations(snapshotPath);
  } catch {
    return undefined;
  } finally {
    fs.rmSync(snapshotDir, { recursive: true, force: true });
  }
}

function ensureDatabase(dbPath: string, migrationsDir: string, dryRun: boolean): StorageAction {
  const total = countMigrationFiles(migrationsDir);
  const existed = fs.existsSync(dbPath);
  if (dryRun) {
    if (!existed) {
      return "would-create";
    }
    const applied = countAppliedMigrationsFromSnapshot(dbPath) ?? total;
    return applied < total ? "would-migrate" : "exists";
  }
  const appliedBefore = existed ? countAppliedMigrations(dbPath) : undefined;
  let db: DatabaseSync | undefined;
  try {
    db = openDatabase(dbPath, migrationsDir);
  } finally {
    if (db !== undefined) {
      db.close();
    }
  }
  if (!existed) {
    return "created";
  }
  if (appliedBefore !== undefined && appliedBefore < total) {
    return "migrated";
  }
  return "exists";
}

function initializeStorage(config: CaduceusConfig, dryRun: boolean): StorageReport {
  const migrationsDir = defaultMigrationsDir();
  const memoryFile = path.join(config.dataDir, "MEMORY.md");
  const userFile = path.join(config.dataDir, "USER.md");
  const dbPath = path.join(config.dataDir, "memory.db");
  const dataDir = ensureDirectory(config.dataDir, dryRun);
  const skillsDir = ensureDirectory(config.skillsDir, dryRun);
  const memoryAction = ensureFile(memoryFile, dryRun);
  const userAction = ensureFile(userFile, dryRun);
  const database = ensureDatabase(dbPath, migrationsDir, dryRun);
  return {
    dataDir,
    skillsDir,
    memoryFile: memoryAction,
    userFile: userAction,
    database,
  };
}

function toConfigAction(action: MergeAction, dryRun: boolean): ConfigAction {
  switch (action) {
    case "created":
      return dryRun ? "would-create" : "created";
    case "updated":
      return dryRun ? "would-update" : "updated";
    case "unchanged":
      return "unchanged";
    default: {
      const _exhaustive: never = action;
      throw new Error(`Unsupported merge action: ${String(_exhaustive)}`);
    }
  }
}

function writeFileAtomic(targetPath: string, content: string): void {
  const tempPath = path.join(
    path.dirname(targetPath),
    `.${path.basename(targetPath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", flag: "wx" });
    fs.renameSync(tempPath, targetPath);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      void 0;
    }
    throw error;
  }
}

function codexConfigPathHint(platform: NodeJS.Platform): string {
  return platform === "win32" ? "%USERPROFILE%\\.codex\\config.toml" : "~/.codex/config.toml";
}

function validateWriteCompatibility(
  command: SetupCommand,
  platform: NodeJS.Platform,
  stderr: (text: string) => void,
): boolean {
  if (!command.write) {
    return true;
  }
  if (command.client === "t3") {
    stderr(
      [
        "caduceus-mcp setup cannot write T3 Code configuration to disk.",
        "T3 Code registers MCP servers through the t3_mcp_server_update tool instead of editing settings.json.",
        'Run "caduceus-mcp setup --client t3" and pass the printed payload to t3_mcp_server_update.',
        "",
      ].join("\n"),
    );
    return false;
  }
  if (command.client === "codex") {
    stderr(
      [
        "caduceus-mcp setup cannot write Codex configuration automatically.",
        `Codex uses "codex mcp add" or ${codexConfigPathHint(platform)}.`,
        'Run "caduceus-mcp setup --client codex" to print the command and TOML, then apply it manually.',
        "",
      ].join("\n"),
    );
    return false;
  }
  if (command.client === "generic" && command.configPath === undefined) {
    stderr(
      [
        "caduceus-mcp setup --client generic --write requires --config <path>.",
        'Run "caduceus-mcp setup --client generic --write --config /path/to/mcp.json".',
        "",
      ].join("\n"),
    );
    return false;
  }
  return true;
}

type SetupReportCore = Omit<SetupReport, "nextSteps">;

function buildNextSteps(report: SetupReportCore, platform: NodeJS.Platform): string[] {
  const steps: string[] = [];
  switch (report.artifact.kind) {
    case "t3-tool":
      steps.push(
        "Call t3_mcp_server_update with the payload above, or ask your T3 Code agent to add the server.",
      );
      break;
    case "codex-toml":
      steps.push(
        `Run "${report.artifact.cliCommand}" or add the TOML block to ${codexConfigPathHint(platform)}.`,
      );
      break;
    case "mcp-servers-json": {
      const target = report.configPath ?? "your MCP client config";
      switch (report.configAction) {
        case "created":
        case "updated":
          steps.push(`Config written to ${target}. Restart the client to load the server.`);
          break;
        case "would-create":
        case "would-update":
          steps.push(`Rerun without --dry-run and with --write to update ${target}.`);
          break;
        case "unchanged":
          steps.push(`Config at ${target} already matches. Restart the client if needed.`);
          break;
        case "not-written":
          steps.push(`Add the snippet to ${target}, then restart the client.`);
          if (report.artifact.cliCommand !== undefined) {
            steps.push(`Or register it with "${report.artifact.cliCommand}".`);
          }
          break;
        default: {
          const _exhaustive: never = report.configAction;
          throw new Error(`Unsupported config action: ${String(_exhaustive)}`);
        }
      }
      break;
    }
    default: {
      const _exhaustive: never = report.artifact;
      throw new Error(`Unsupported artifact: ${JSON.stringify(_exhaustive)}`);
    }
  }
  if (report.ollama === "unavailable") {
    steps.push(`Run "ollama pull ${report.config.embedModel}" to enable semantic search.`);
  }
  steps.push('Run "caduceus-mcp doctor" to verify the installation.');
  return steps;
}

function formatArtifact(artifact: ClientConfigArtifact): string[] {
  switch (artifact.kind) {
    case "t3-tool":
      return [
        "T3 Code registration payload:",
        JSON.stringify(artifact.payload, null, 2),
      ];
    case "codex-toml":
      return [
        "Codex CLI:",
        artifact.cliCommand,
        "",
        "Codex config.toml:",
        artifact.toml.trimEnd(),
      ];
    case "mcp-servers-json": {
      const lines = ["MCP client config:", JSON.stringify(artifact.snippet, null, 2)];
      if (artifact.cliCommand !== undefined) {
        lines.push("", "Claude Code CLI:", artifact.cliCommand);
      }
      return lines;
    }
    default: {
      const _exhaustive: never = artifact;
      throw new Error(`Unsupported artifact: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

function formatPlainReport(report: SetupReport): string {
  const lines = [
    "caduceus-mcp setup",
    `client: ${report.client}`,
    `mode: ${report.mode}`,
    `name: ${report.name}`,
    `dry run: ${report.dryRun ? "yes" : "no"}`,
    `dataDir: ${report.paths.dataDir}`,
    `skillsDir: ${report.paths.skillsDir}`,
    `entryScriptPath: ${report.paths.entryScriptPath}`,
    "",
    "storage:",
    `  dataDir: ${report.storage.dataDir}`,
    `  skillsDir: ${report.storage.skillsDir}`,
    `  MEMORY.md: ${report.storage.memoryFile}`,
    `  USER.md: ${report.storage.userFile}`,
    `  memory.db: ${report.storage.database}`,
    "",
    `ollama: ${report.ollama}`,
    `configPath: ${report.configPath ?? "none"}`,
    `configAction: ${report.configAction}`,
    "",
    ...formatArtifact(report.artifact),
    "",
  ];
  if (report.ollama === "unavailable") {
    lines.push(
      `Ollama is unavailable. Session search falls back to FTS5 until you run "ollama pull ${report.config.embedModel}".`,
      "",
    );
  }
  if (report.rulesSnippet !== undefined) {
    lines.push("Startup rules:", report.rulesSnippet, "");
  }
  lines.push("Next steps:");
  for (const [index, step] of report.nextSteps.entries()) {
    lines.push(`  ${index + 1}. ${step}`);
  }
  lines.push("");
  return lines.join("\n");
}

function writeStderr(stderr: (text: string) => void, message: string): void {
  stderr(message.endsWith("\n") ? message : `${message}\n`);
}

export async function runSetup(
  command: SetupCommand,
  deps: SetupRuntimeDeps = {},
): Promise<number> {
  const baseEnv = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const homeDir = deps.homeDir ?? os.homedir();
  const platform = deps.platform ?? process.platform;
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const entryScriptPath = deps.entryScriptPath ?? resolveEntryScriptPath(import.meta.url);
  const checkOllama =
    deps.checkOllama ??
    ((config: CaduceusConfig) =>
      new OllamaEmbeddingProvider({ baseUrl: config.ollamaUrl, model: config.embedModel }).isAvailable());

  const mergedEnv: NodeJS.ProcessEnv = { ...baseEnv, ...command.envOverrides };

  let config: CaduceusConfig;
  try {
    config = loadConfig(mergedEnv);
  } catch (error) {
    if (error instanceof ConfigError) {
      writeStderr(stderr, `caduceus-mcp setup failed: ${error.message}`);
      writeStderr(stderr, 'Run "caduceus-mcp setup --help" for usage.');
      return 1;
    }
    throw error;
  }

  if (!validateWriteCompatibility(command, platform, stderr)) {
    return 1;
  }

  let storage: StorageReport;
  try {
    storage = initializeStorage(config, command.dryRun);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    writeStderr(stderr, `caduceus-mcp setup failed to initialize storage: ${message}`);
    return 1;
  }

  let ollama: OllamaStatus;
  if (command.skipOllama) {
    ollama = "skipped";
  } else {
    try {
      ollama = (await checkOllama(config)) ? "ready" : "unavailable";
    } catch {
      ollama = "unavailable";
    }
  }

  const customEnv = buildCustomEnv(mergedEnv, config);
  const entry: McpServerEntry = buildServerEntry({
    mode: command.mode,
    entryScriptPath,
    customEnv,
    platform,
  });

  const targetConfigPath =
    command.configPath === undefined
      ? resolveDefaultClientConfigPath(command.client, { platform, env: mergedEnv, homeDir, cwd })
      : path.resolve(cwd, expandTilde(command.configPath, homeDir));

  const artifact = buildClientConfigArtifact({
    client: command.client,
    name: command.name,
    entry,
    platform,
    ...(targetConfigPath === undefined ? {} : { configPath: targetConfigPath }),
  });

  let configAction: ConfigAction = "not-written";
  if (command.write) {
    if (targetConfigPath === undefined) {
      writeStderr(stderr, `caduceus-mcp setup cannot resolve a config path for client ${command.client}.`);
      writeStderr(stderr, 'Run "caduceus-mcp setup --help" for usage.');
      return 1;
    }
    let existingContent: string | undefined;
    try {
      existingContent = fs.existsSync(targetConfigPath)
        ? fs.readFileSync(targetConfigPath, "utf8")
        : undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeStderr(stderr, `caduceus-mcp setup cannot read ${targetConfigPath}: ${message}`);
      return 1;
    }
    let merged: { action: MergeAction; content: string };
    try {
      merged = mergeMcpServersConfig(existingContent, command.name, entry);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeStderr(stderr, `caduceus-mcp setup cannot update ${targetConfigPath}: ${message}`);
      return 1;
    }
    if (!command.dryRun && merged.action !== "unchanged") {
      try {
        fs.mkdirSync(path.dirname(targetConfigPath), { recursive: true });
        writeFileAtomic(targetConfigPath, merged.content);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        writeStderr(stderr, `caduceus-mcp setup cannot write ${targetConfigPath}: ${message}`);
        return 1;
      }
    }
    configAction = toConfigAction(merged.action, command.dryRun);
  }

  const reportCore: SetupReportCore = {
    ok: true,
    dryRun: command.dryRun,
    client: command.client,
    mode: command.mode,
    name: command.name,
    paths: {
      dataDir: config.dataDir,
      skillsDir: config.skillsDir,
      entryScriptPath,
    },
    storage,
    ollama,
    config: {
      ollamaUrl: config.ollamaUrl,
      embedModel: config.embedModel,
      env: customEnv,
    },
    configPath: targetConfigPath ?? null,
    configAction,
    artifact,
    ...(command.printRules ? { rulesSnippet: STARTUP_RULES_SNIPPET } : {}),
  };
  const report: SetupReport = { ...reportCore, nextSteps: buildNextSteps(reportCore, platform) };

  if (command.json) {
    stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    stdout(formatPlainReport(report));
  }
  return 0;
}
