export type HelpTopic = "root" | "serve" | "setup" | "doctor";

export const SUPPORTED_MCP_CLIENTS = [
  "t3",
  "claude-desktop",
  "claude-code",
  "cursor",
  "codex",
  "generic",
] as const;

export type McpClientId = (typeof SUPPORTED_MCP_CLIENTS)[number];

export const SUPPORTED_SERVER_LAUNCH_MODES = ["npx", "local"] as const;

export type ServerLaunchMode = (typeof SUPPORTED_SERVER_LAUNCH_MODES)[number];

export const CONFIG_ENV_KEYS = [
  "CADUCEUS_DATA_DIR",
  "CADUCEUS_SKILLS_DIR",
  "CADUCEUS_OLLAMA_URL",
  "CADUCEUS_EMBED_MODEL",
  "CADUCEUS_GLOBAL_MEMORY_LIMIT",
  "CADUCEUS_GLOBAL_USER_LIMIT",
  "CADUCEUS_PROJECT_MEMORY_LIMIT",
] as const;

export type CaduceusEnvKey = (typeof CONFIG_ENV_KEYS)[number];

export const CONFIG_ENV_FLAG_KEYS = [
  "CADUCEUS_DATA_DIR",
  "CADUCEUS_SKILLS_DIR",
  "CADUCEUS_OLLAMA_URL",
  "CADUCEUS_EMBED_MODEL",
] as const;

export type ConfigEnvKey = (typeof CONFIG_ENV_FLAG_KEYS)[number];

export type SetupCommand = {
  kind: "setup";
  client: McpClientId;
  mode: ServerLaunchMode;
  name: string;
  configPath?: string;
  write: boolean;
  dryRun: boolean;
  skipOllama: boolean;
  printRules: boolean;
  json: boolean;
  envOverrides: Partial<Record<ConfigEnvKey, string>>;
};

export type DoctorCommand = {
  kind: "doctor";
  json: boolean;
  skipOllama: boolean;
};

export type CliCommand =
  | { kind: "version" }
  | { kind: "help"; topic: HelpTopic }
  | { kind: "serve" }
  | SetupCommand
  | DoctorCommand
  | { kind: "error"; message: string; hint: string };

const SUPPORTED_CLIENT_LIST = SUPPORTED_MCP_CLIENTS.join(", ");
const SUPPORTED_MODE_LIST = SUPPORTED_SERVER_LAUNCH_MODES.join(", ");
const SERVER_NAME_PATTERN = /^\S+$/;

function isHelpTopic(value: string): value is HelpTopic {
  return value === "serve" || value === "setup" || value === "doctor";
}

function isMcpClientId(value: string): value is McpClientId {
  return SUPPORTED_MCP_CLIENTS.some((client) => client === value);
}

function isServerLaunchMode(value: string): value is ServerLaunchMode {
  return SUPPORTED_SERVER_LAUNCH_MODES.some((mode) => mode === value);
}

function usageHint(topic: HelpTopic): string {
  if (topic === "root") {
    return 'Run "caduceus-mcp --help" for usage.';
  }
  return `Run "caduceus-mcp ${topic} --help" for usage.`;
}

function errorWithHint(message: string, example: string, topic: HelpTopic): CliCommand {
  return {
    kind: "error",
    message,
    hint: `Try "${example}".\n${usageHint(topic)}`,
  };
}

function setupError(message: string): CliCommand {
  return errorWithHint(message, "caduceus-mcp setup --client t3", "setup");
}

function doctorError(message: string): CliCommand {
  return errorWithHint(message, "caduceus-mcp doctor --skip-ollama", "doctor");
}

function serveError(message: string): CliCommand {
  return errorWithHint(message, "caduceus-mcp serve", "serve");
}

function unexpectedArgument(commandName: HelpTopic, token: string): CliCommand {
  if (token.startsWith("-")) {
    return errorWithHint(`Unknown option for ${commandName}: ${token}`, `caduceus-mcp ${commandName}`, commandName);
  }
  return errorWithHint(`Unexpected argument for ${commandName}: ${token}`, `caduceus-mcp ${commandName}`, commandName);
}

type SplitToken = {
  flag: string;
  inlineValue?: string;
};

function splitToken(token: string): SplitToken {
  if (token.startsWith("--")) {
    const separator = token.indexOf("=");
    if (separator !== -1) {
      return {
        flag: token.slice(0, separator),
        inlineValue: token.slice(separator + 1),
      };
    }
  }
  return { flag: token };
}

type ValueRead =
  | { ok: true; value: string; consumed: boolean }
  | { ok: false; message: string };

function readFlagValue(
  args: readonly string[],
  index: number,
  flag: string,
  inlineValue: string | undefined,
): ValueRead {
  if (inlineValue !== undefined) {
    if (inlineValue.length === 0) {
      return { ok: false, message: `Option ${flag} requires a non-empty value` };
    }
    return { ok: true, value: inlineValue, consumed: false };
  }
  const next = args[index + 1];
  if (next === undefined || next.startsWith("-")) {
    return { ok: false, message: `Option ${flag} requires a value` };
  }
  return { ok: true, value: next, consumed: true };
}

function configEnvKeyForFlag(flag: string): ConfigEnvKey | undefined {
  switch (flag) {
    case "--data-dir":
      return "CADUCEUS_DATA_DIR";
    case "--skills-dir":
      return "CADUCEUS_SKILLS_DIR";
    case "--ollama-url":
      return "CADUCEUS_OLLAMA_URL";
    case "--embed-model":
      return "CADUCEUS_EMBED_MODEL";
    default:
      return undefined;
  }
}

function parseServe(args: readonly string[]): CliCommand {
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      return { kind: "help", topic: "serve" };
    }
  }
  const first = args[0];
  if (first === undefined) {
    return { kind: "serve" };
  }
  return serveError(
    first.startsWith("-") ? `Unknown option for serve: ${first}` : `Unexpected argument for serve: ${first}`,
  );
}

function parseDoctor(args: readonly string[]): CliCommand {
  let json = false;
  let skipOllama = false;
  for (const arg of args) {
    if (arg === "-h" || arg === "--help") {
      return { kind: "help", topic: "doctor" };
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--skip-ollama") {
      skipOllama = true;
      continue;
    }
    return doctorError(
      arg.startsWith("-") ? `Unknown option for doctor: ${arg}` : `Unexpected argument for doctor: ${arg}`,
    );
  }
  return { kind: "doctor", json, skipOllama };
}

function rejectBooleanValue(flag: string, inlineValue: string | undefined): CliCommand | undefined {
  if (inlineValue === undefined) {
    return undefined;
  }
  return setupError(`Option ${flag} does not take a value`);
}

function parseSetup(args: readonly string[]): CliCommand {
  let client: McpClientId = "generic";
  let mode: ServerLaunchMode = "npx";
  let name = "caduceus-mcp";
  let configPath: string | undefined;
  let write = false;
  let dryRun = false;
  let skipOllama = false;
  let printRules = false;
  let json = false;
  const envOverrides: Partial<Record<ConfigEnvKey, string>> = {};

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) {
      break;
    }
    if (token === "-h" || token === "--help") {
      return { kind: "help", topic: "setup" };
    }
    const { flag, inlineValue } = splitToken(token);

    const envKey = configEnvKeyForFlag(flag);
    if (envKey !== undefined) {
      const read = readFlagValue(args, index, flag, inlineValue);
      if (!read.ok) {
        return setupError(read.message);
      }
      if (read.consumed) {
        index += 1;
      }
      envOverrides[envKey] = read.value;
      continue;
    }

    switch (flag) {
      case "--client": {
        const read = readFlagValue(args, index, flag, inlineValue);
        if (!read.ok) {
          return setupError(read.message);
        }
        if (read.consumed) {
          index += 1;
        }
        if (!isMcpClientId(read.value)) {
          return setupError(
            `Invalid --client value: ${read.value}. Expected one of: ${SUPPORTED_CLIENT_LIST}.`,
          );
        }
        client = read.value;
        break;
      }
      case "--mode": {
        const read = readFlagValue(args, index, flag, inlineValue);
        if (!read.ok) {
          return setupError(read.message);
        }
        if (read.consumed) {
          index += 1;
        }
        if (!isServerLaunchMode(read.value)) {
          return setupError(
            `Invalid --mode value: ${read.value}. Expected one of: ${SUPPORTED_MODE_LIST}.`,
          );
        }
        mode = read.value;
        break;
      }
      case "--name": {
        const read = readFlagValue(args, index, flag, inlineValue);
        if (!read.ok) {
          return setupError(read.message);
        }
        if (read.consumed) {
          index += 1;
        }
        if (read.value.trim().length === 0) {
          return setupError("Option --name requires a non-empty server name");
        }
        if (!SERVER_NAME_PATTERN.test(read.value)) {
          return setupError(`Server name must not contain whitespace: ${read.value}`);
        }
        name = read.value;
        break;
      }
      case "--config": {
        const read = readFlagValue(args, index, flag, inlineValue);
        if (!read.ok) {
          return setupError(read.message);
        }
        if (read.consumed) {
          index += 1;
        }
        configPath = read.value;
        break;
      }
      case "--write": {
        const rejection = rejectBooleanValue(flag, inlineValue);
        if (rejection !== undefined) {
          return rejection;
        }
        write = true;
        break;
      }
      case "--dry-run": {
        const rejection = rejectBooleanValue(flag, inlineValue);
        if (rejection !== undefined) {
          return rejection;
        }
        dryRun = true;
        break;
      }
      case "--skip-ollama": {
        const rejection = rejectBooleanValue(flag, inlineValue);
        if (rejection !== undefined) {
          return rejection;
        }
        skipOllama = true;
        break;
      }
      case "--print-rules": {
        const rejection = rejectBooleanValue(flag, inlineValue);
        if (rejection !== undefined) {
          return rejection;
        }
        printRules = true;
        break;
      }
      case "--json": {
        const rejection = rejectBooleanValue(flag, inlineValue);
        if (rejection !== undefined) {
          return rejection;
        }
        json = true;
        break;
      }
      default:
        return unexpectedArgument("setup", token);
    }
  }

  return {
    kind: "setup",
    client,
    mode,
    name,
    write,
    dryRun,
    skipOllama,
    printRules,
    json,
    envOverrides,
    ...(configPath === undefined ? {} : { configPath }),
  };
}

export function parseCliArgs(argv: readonly string[]): CliCommand {
  const first = argv[0];
  if (first === undefined) {
    return { kind: "serve" };
  }

  if (first === "--version" || first === "-v") {
    const extra = argv[1];
    if (extra !== undefined) {
      return errorWithHint(`Unexpected argument after --version: ${extra}`, "caduceus-mcp --version", "root");
    }
    return { kind: "version" };
  }

  if (first === "--help" || first === "-h" || first === "help") {
    const topic = argv[1];
    if (topic !== undefined) {
      if (first !== "help" || argv.length > 2) {
        return errorWithHint(`Unexpected argument after help: ${topic}`, "caduceus-mcp --help", "root");
      }
      if (topic === "root" || isHelpTopic(topic)) {
        return { kind: "help", topic };
      }
      return errorWithHint(`Unknown help topic: ${topic}`, "caduceus-mcp help setup", "root");
    }
    return { kind: "help", topic: "root" };
  }

  const rest = argv.slice(1);
  if (first === "serve") {
    return parseServe(rest);
  }
  if (first === "setup") {
    return parseSetup(rest);
  }
  if (first === "doctor") {
    return parseDoctor(rest);
  }
  if (first.startsWith("-")) {
    return errorWithHint(`Unknown option: ${first}`, "caduceus-mcp --help", "root");
  }
  return errorWithHint(`Unknown command: ${first}`, "caduceus-mcp --help", "root");
}
