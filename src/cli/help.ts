import { DEFAULT_CHAR_LIMITS } from "../domain/config.ts";

import type { HelpTopic } from "./args.ts";

const TOOLS = [
  ["memory_read", "Read global memory, the user profile, and project memory."],
  ["memory_mutate", "Add, replace, or remove one memory entry."],
  ["session_ingest", "Index thread messages for session search."],
  ["session_search", "Search indexed thread messages."],
  ["skill_manage", "List, read, create, patch, delete, or record skill use."],
] as const;

const CLIENTS = [
  ["t3", "T3 Code, registered through the t3_mcp_server_update tool."],
  ["claude-desktop", "Claude Desktop, using claude_desktop_config.json."],
  ["claude-code", "Claude Code, using .mcp.json or claude mcp add."],
  ["cursor", "Cursor, using ~/.cursor/mcp.json."],
  ["codex", "Codex, using codex mcp add or ~/.codex/config.toml."],
  ["generic", "Any MCP client that reads a JSON mcpServers file."],
] as const;

function formatEnvVar(name: string, description: string, defaultValue: string): string {
  return `  ${name.padEnd(32)}${description} (default ${defaultValue})`;
}

function rootHelp(version: string): string {
  return [
    `caduceus-mcp ${version}`,
    "",
    "Local MCP server for bounded curated memory, SQLite session search, and skill management.",
    "",
    "Usage:",
    "  caduceus-mcp                   Start the MCP stdio server",
    "  caduceus-mcp serve             Start the MCP stdio server",
    "  caduceus-mcp setup [options]   Configure an MCP client and initialize storage",
    "  caduceus-mcp doctor [options]  Diagnose an installation",
    "  caduceus-mcp <command> --help  Show command options",
    "",
    "Commands:",
    "  serve    Start the MCP stdio server. This is the default with no arguments.",
    "  setup    Print or write MCP client configuration and initialize storage.",
    "  doctor   Check Node, config, storage, migrations, skills, and Ollama.",
    "",
    "Global flags:",
    "  -v, --version   Print the version and exit",
    "  -h, --help      Print help and exit",
    "",
    "Examples:",
    "  caduceus-mcp",
    "  caduceus-mcp setup --client t3",
    "  caduceus-mcp setup --client claude-desktop --write",
    "  caduceus-mcp doctor",
    "",
    'Run "caduceus-mcp <command> --help" for command options.',
    "",
  ].join("\n");
}

function serveHelp(version: string): string {
  return [
    `caduceus-mcp ${version} serve`,
    "",
    "Start the MCP stdio server. Clients launch this command and exchange JSON-RPC over stdin and stdout.",
    "",
    "Usage:",
    "  caduceus-mcp",
    "  caduceus-mcp serve",
    "",
    "Options:",
    "  -h, --help   Print this help and exit",
    "",
    "Environment variables:",
    formatEnvVar("CADUCEUS_DATA_DIR", "Directory for MEMORY.md, USER.md, projects, and memory.db", "~/.caduceus-mcp"),
    formatEnvVar("CADUCEUS_SKILLS_DIR", "Directory containing skill folders", "~/.agents/skills"),
    formatEnvVar("CADUCEUS_OLLAMA_URL", "Ollama base URL", "http://127.0.0.1:11434"),
    formatEnvVar("CADUCEUS_EMBED_MODEL", "Ollama embedding model", "qwen3-embedding:0.6b"),
    formatEnvVar(
      "CADUCEUS_GLOBAL_MEMORY_LIMIT",
      "Character cap for MEMORY.md",
      String(DEFAULT_CHAR_LIMITS.globalMemory),
    ),
    formatEnvVar(
      "CADUCEUS_GLOBAL_USER_LIMIT",
      "Character cap for USER.md",
      String(DEFAULT_CHAR_LIMITS.globalUser),
    ),
    formatEnvVar(
      "CADUCEUS_PROJECT_MEMORY_LIMIT",
      "Character cap for project MEMORY.md",
      String(DEFAULT_CHAR_LIMITS.projectMemory),
    ),
    "",
    "MCP tools:",
    ...TOOLS.map(([name, description]) => `  ${name.padEnd(16)}${description}`),
    "",
    "Examples:",
    "  caduceus-mcp",
    "  CADUCEUS_DATA_DIR=/data/caduceus caduceus-mcp",
    "  caduceus-mcp setup --client t3 --print-rules",
    "",
    'Run "caduceus-mcp setup --help" to configure a client.',
    "",
  ].join("\n");
}

function setupHelp(version: string): string {
  return [
    `caduceus-mcp ${version} setup`,
    "",
    "Print or write MCP client configuration and initialize storage. Storage setup is idempotent and never overwrites memory files.",
    "",
    "Usage:",
    "  caduceus-mcp setup [options]",
    "",
    "Options:",
    "  --client <id>             Target client: t3, claude-desktop, claude-code, cursor, codex, generic (default generic)",
    "  --mode <mode>             Launch mode: npx or local (default npx)",
    "  --name <server-name>      Server key in the generated config (default caduceus-mcp)",
    "  --config <path>           Config file path override for the target client",
    "  --write                   Write the client config file atomically",
    "  --dry-run                 Report actions without creating or modifying files",
    "  --skip-ollama             Skip the Ollama availability check",
    "  --print-rules             Print the startup rules snippet for agent instructions",
    "  --json                    Print a machine-readable JSON report",
    "  --data-dir <path>         Set CADUCEUS_DATA_DIR for the generated config",
    "  --skills-dir <path>       Set CADUCEUS_SKILLS_DIR for the generated config",
    "  --ollama-url <url>        Set CADUCEUS_OLLAMA_URL for the generated config",
    "  --embed-model <model>     Set CADUCEUS_EMBED_MODEL for the generated config",
    "  -h, --help                Print this help and exit",
    "",
    "Supported clients:",
    ...CLIENTS.map(([id, description]) => `  ${id.padEnd(16)}${description}`),
    "",
    "Examples:",
    "  caduceus-mcp setup --client t3",
    "  caduceus-mcp setup --client t3 --mode local",
    "  caduceus-mcp setup --client claude-desktop --write",
    "  caduceus-mcp setup --client cursor --write",
    "  caduceus-mcp setup --client claude-code --write",
    "  caduceus-mcp setup --client codex",
    "  caduceus-mcp setup --client generic --config /path/to/mcp.json --dry-run",
    "  caduceus-mcp setup --client claude-desktop --write --json",
    "",
    'Run "caduceus-mcp doctor" to verify the installation.',
    "",
  ].join("\n");
}

function doctorHelp(version: string): string {
  return [
    `caduceus-mcp ${version} doctor`,
    "",
    "Diagnose an installation without modifying files, directories, or databases.",
    "",
    "Usage:",
    "  caduceus-mcp doctor [options]",
    "",
    "Options:",
    "  --json          Print a machine-readable JSON report",
    "  --skip-ollama   Skip the Ollama availability check",
    "  -h, --help      Print this help and exit",
    "",
    "Checks performed:",
    "  node          Node.js major version is at least 26",
    "  config        CADUCEUS_* environment values parse correctly",
    "  data_dir      Data directory exists, is a directory, and is readable and writable",
    "  memory_files  MEMORY.md and USER.md exist and stay within their character caps",
    "  database      memory.db opens in read-only mode and all migrations are applied",
    "  sessions      messages table is readable and reports indexed session freshness",
    "  skills_dir    Skills directory is readable and skill folders contain SKILL.md",
    "  ollama        Ollama responds and serves the configured embedding model",
    "",
    "Exit codes:",
    "  0   Healthy, or warnings only",
    "  1   A required check failed",
    "",
    "Examples:",
    "  caduceus-mcp doctor",
    "  caduceus-mcp doctor --skip-ollama",
    "  caduceus-mcp doctor --json",
    "",
  ].join("\n");
}

export function formatHelpText(version: string, topic: HelpTopic = "root"): string {
  switch (topic) {
    case "root":
      return rootHelp(version);
    case "serve":
      return serveHelp(version);
    case "setup":
      return setupHelp(version);
    case "doctor":
      return doctorHelp(version);
    default: {
      const _exhaustive: never = topic;
      throw new Error(`Unsupported help topic: ${String(_exhaustive)}`);
    }
  }
}
