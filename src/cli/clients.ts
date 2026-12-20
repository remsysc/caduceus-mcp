import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { McpClientId, ServerLaunchMode } from "./args.ts";

export const STARTUP_RULES_SNIPPET =
  'Before starting work, call the caduceus-mcp tool memory_read with scope "all" and the current projectId (the repository or workspace folder name, for example caduceus-mcp). Treat the returned entries as durable user preferences and project facts. Before asking the user to repeat context, call session_search. Save only durable facts with memory_mutate. Do not store transient task detail. When applying a skill from the configured skills directory, call skill_manage with action "record_use" (or action "read" with recordUse: true).';

export type McpServerEntry = {
  command: string;
  args: string[];
  env?: Record<string, string>;
};

export type BuildServerEntryOptions = {
  mode: ServerLaunchMode;
  entryScriptPath: string;
  customEnv: Record<string, string>;
  platform?: NodeJS.Platform;
};

export type ClientConfigPathContext = {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  homeDir: string;
  cwd: string;
};

export type T3ServerEntry = {
  enabled: true;
  command: string;
  args: string[];
  env?: Record<string, string>;
};

export type T3ToolPayload = {
  name: string;
  server: T3ServerEntry;
};

export type ClientConfigArtifact =
  | {
      kind: "t3-tool";
      client: "t3";
      tool: "t3_mcp_server_update";
      payload: T3ToolPayload;
    }
  | {
      kind: "mcp-servers-json";
      client: "claude-desktop" | "claude-code" | "cursor" | "generic";
      configPath?: string;
      snippet: { mcpServers: Record<string, McpServerEntry> };
      cliCommand?: string;
    }
  | { kind: "codex-toml"; client: "codex"; cliCommand: string; toml: string };

export type BuildClientConfigArtifactInput = {
  client: McpClientId;
  name: string;
  entry: McpServerEntry;
  configPath?: string;
  platform?: NodeJS.Platform;
};

export type MergeAction = "created" | "updated" | "unchanged";

export type MergeMcpServersResult = {
  action: MergeAction;
  content: string;
};

const TOML_BARE_KEY = /^[A-Za-z0-9_-]+$/;
const SHELL_SAFE = /^[A-Za-z0-9_./:@%+,-]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function buildServerEntry(options: BuildServerEntryOptions): McpServerEntry {
  const platform = options.platform ?? process.platform;
  const base: McpServerEntry =
    options.mode === "npx"
      ? platform === "win32"
        ? { command: "cmd", args: ["/c", "npx", "-y", "caduceus-mcp"] }
        : { command: "npx", args: ["-y", "caduceus-mcp"] }
      : { command: "node", args: [options.entryScriptPath] };
  if (Object.keys(options.customEnv).length === 0) {
    return base;
  }
  return { ...base, env: { ...options.customEnv } };
}

export function resolveDefaultClientConfigPath(
  client: McpClientId,
  context: ClientConfigPathContext,
): string | undefined {
  const pathApi = context.platform === "win32" ? path.win32 : path.posix;
  switch (client) {
    case "claude-desktop": {
      if (context.platform === "darwin") {
        return pathApi.join(
          context.homeDir,
          "Library",
          "Application Support",
          "Claude",
          "claude_desktop_config.json",
        );
      }
      if (context.platform === "win32") {
        const appData =
          context.env["APPDATA"] || pathApi.join(context.homeDir, "AppData", "Roaming");
        return pathApi.join(appData, "Claude", "claude_desktop_config.json");
      }
      const configHome =
        context.env["XDG_CONFIG_HOME"] || pathApi.join(context.homeDir, ".config");
      return pathApi.join(configHome, "Claude", "claude_desktop_config.json");
    }
    case "claude-code":
      return pathApi.join(context.cwd, ".mcp.json");
    case "cursor":
      return pathApi.join(context.homeDir, ".cursor", "mcp.json");
    case "t3":
    case "codex":
    case "generic":
      return undefined;
    default: {
      const _exhaustive: never = client;
      throw new Error(`Unsupported MCP client: ${String(_exhaustive)}`);
    }
  }
}

function toT3ServerEntry(entry: McpServerEntry): T3ServerEntry {
  if (entry.env === undefined || Object.keys(entry.env).length === 0) {
    return { enabled: true, command: entry.command, args: [...entry.args] };
  }
  return { enabled: true, command: entry.command, args: [...entry.args], env: { ...entry.env } };
}

function quoteShell(value: string, platform: NodeJS.Platform): string {
  if (SHELL_SAFE.test(value)) {
    return value;
  }
  if (platform === "win32") {
    return `"${value.replaceAll('"', '\\"')}"`;
  }
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function formatEnvArgs(
  entry: McpServerEntry,
  flag: string,
  platform: NodeJS.Platform,
): string[] {
  if (entry.env === undefined) {
    return [];
  }
  return Object.entries(entry.env).map(
    ([key, value]) => `${flag} ${key}=${quoteShell(value, platform)}`,
  );
}

function formatCommandParts(entry: McpServerEntry, platform: NodeJS.Platform): string[] {
  return [entry.command, ...entry.args].map((part) => quoteShell(part, platform));
}

function buildClaudeCodeCliCommand(
  name: string,
  entry: McpServerEntry,
  platform: NodeJS.Platform,
): string {
  return [
    "claude",
    "mcp",
    "add",
    quoteShell(name, platform),
    ...formatEnvArgs(entry, "-e", platform),
    "--",
    ...formatCommandParts(entry, platform),
  ].join(" ");
}

function buildCodexCliCommand(
  name: string,
  entry: McpServerEntry,
  platform: NodeJS.Platform,
): string {
  return [
    "codex",
    "mcp",
    "add",
    quoteShell(name, platform),
    ...formatEnvArgs(entry, "--env", platform),
    "--",
    ...formatCommandParts(entry, platform),
  ].join(" ");
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function tomlKey(value: string): string {
  if (TOML_BARE_KEY.test(value)) {
    return value;
  }
  return tomlString(value);
}

function formatCodexToml(name: string, entry: McpServerEntry): string {
  const table = `mcp_servers.${tomlKey(name)}`;
  const lines = [`[${table}]`, `command = ${tomlString(entry.command)}`];
  lines.push(`args = [${entry.args.map(tomlString).join(", ")}]`);
  if (entry.env !== undefined && Object.keys(entry.env).length > 0) {
    lines.push("", `[${table}.env]`);
    for (const [key, value] of Object.entries(entry.env)) {
      lines.push(`${tomlKey(key)} = ${tomlString(value)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function buildClientConfigArtifact(input: BuildClientConfigArtifactInput): ClientConfigArtifact {
  const platform = input.platform ?? process.platform;
  switch (input.client) {
    case "t3":
      return {
        kind: "t3-tool",
        client: "t3",
        tool: "t3_mcp_server_update",
        payload: { name: input.name, server: toT3ServerEntry(input.entry) },
      };
    case "codex":
      return {
        kind: "codex-toml",
        client: "codex",
        cliCommand: buildCodexCliCommand(input.name, input.entry, platform),
        toml: formatCodexToml(input.name, input.entry),
      };
    case "claude-desktop":
    case "claude-code":
    case "cursor":
    case "generic": {
      const artifact: Extract<ClientConfigArtifact, { kind: "mcp-servers-json" }> = {
        kind: "mcp-servers-json",
        client: input.client,
        snippet: { mcpServers: { [input.name]: input.entry } },
      };
      if (input.configPath !== undefined) {
        artifact.configPath = input.configPath;
      }
      if (input.client === "claude-code") {
        artifact.cliCommand = buildClaudeCodeCliCommand(input.name, input.entry, platform);
      }
      return artifact;
    }
    default: {
      const _exhaustive: never = input.client;
      throw new Error(`Unsupported MCP client: ${String(_exhaustive)}`);
    }
  }
}

function parseRootConfig(existingContent: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(existingContent);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Existing MCP config is not valid JSON: ${message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error("Existing MCP config root must be a JSON object");
  }
  return parsed;
}

export function mergeMcpServersConfig(
  existingContent: string | undefined,
  serverName: string,
  entry: McpServerEntry,
): MergeMcpServersResult {
  let root: Record<string, unknown> = {};
  let parsedExisting = false;
  if (existingContent !== undefined && existingContent.trim().length > 0) {
    root = parseRootConfig(existingContent);
    parsedExisting = true;
  }

  const rawServers = root["mcpServers"];
  if (rawServers !== undefined && !isPlainObject(rawServers)) {
    throw new Error('Existing "mcpServers" value must be a JSON object');
  }
  const servers: Record<string, unknown> = rawServers ?? {};
  const current = servers[serverName];

  if (parsedExisting && isDeepStrictEqual(current, entry)) {
    return { action: "unchanged", content: existingContent ?? "" };
  }

  const nextRoot: Record<string, unknown> = {
    ...root,
    mcpServers: { ...servers, [serverName]: entry },
  };
  return {
    action: existingContent === undefined ? "created" : "updated",
    content: `${JSON.stringify(nextRoot, null, 2)}\n`,
  };
}
