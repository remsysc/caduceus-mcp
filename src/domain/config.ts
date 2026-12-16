import os from "node:os";
import path from "node:path";

import type { CaduceusConfig } from "./types.ts";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const DEFAULT_CHAR_LIMITS = {
  globalMemory: 2200,
  globalUser: 1375,
  projectMemory: 2200,
} as const;

const DEFAULT_DATA_DIR_NAME = ".caduceus-mcp";
const DEFAULT_SKILLS_DIR_SEGMENTS = [".agents", "skills"] as const;
const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const DEFAULT_EMBED_MODEL = "qwen3-embedding:0.6b";
const POSITIVE_INTEGER = /^\d+$/;

function readString(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[name];
}

function resolveDir(raw: string | undefined, fallback: string, name: string): string {
  if (raw === undefined) {
    return fallback;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new ConfigError(`${name} must not be empty`);
  }
  let expanded = trimmed;
  if (expanded === "~") {
    expanded = os.homedir();
  } else if (expanded.startsWith("~/") || expanded.startsWith("~\\")) {
    expanded = path.join(os.homedir(), expanded.slice(2));
  }
  return path.resolve(expanded);
}

function resolveOllamaUrl(raw: string | undefined): string {
  const value = (raw ?? DEFAULT_OLLAMA_URL).trim();
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`CADUCEUS_OLLAMA_URL is not a valid URL: ${value}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(
      `CADUCEUS_OLLAMA_URL must use http or https, received: ${parsed.protocol}`,
    );
  }
  return parsed.toString().replace(/\/+$/, "");
}

function resolveEmbedModel(raw: string | undefined): string {
  const value = (raw ?? DEFAULT_EMBED_MODEL).trim();
  if (value.length === 0) {
    throw new ConfigError("CADUCEUS_EMBED_MODEL must not be empty");
  }
  return value;
}

function resolveCharLimit(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined) {
    return fallback;
  }
  if (!POSITIVE_INTEGER.test(raw)) {
    throw new ConfigError(`${name} must be a positive integer, received: ${raw}`);
  }
  const limit = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new ConfigError(`${name} must be a positive integer, received: ${raw}`);
  }
  return limit;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): CaduceusConfig {
  const home = os.homedir();
  return {
    dataDir: resolveDir(
      readString(env, "CADUCEUS_DATA_DIR"),
      path.join(home, DEFAULT_DATA_DIR_NAME),
      "CADUCEUS_DATA_DIR",
    ),
    skillsDir: resolveDir(
      readString(env, "CADUCEUS_SKILLS_DIR"),
      path.join(home, ...DEFAULT_SKILLS_DIR_SEGMENTS),
      "CADUCEUS_SKILLS_DIR",
    ),
    ollamaUrl: resolveOllamaUrl(readString(env, "CADUCEUS_OLLAMA_URL")),
    embedModel: resolveEmbedModel(readString(env, "CADUCEUS_EMBED_MODEL")),
    charLimits: {
      globalMemory: resolveCharLimit(
        readString(env, "CADUCEUS_GLOBAL_MEMORY_LIMIT"),
        DEFAULT_CHAR_LIMITS.globalMemory,
        "CADUCEUS_GLOBAL_MEMORY_LIMIT",
      ),
      globalUser: resolveCharLimit(
        readString(env, "CADUCEUS_GLOBAL_USER_LIMIT"),
        DEFAULT_CHAR_LIMITS.globalUser,
        "CADUCEUS_GLOBAL_USER_LIMIT",
      ),
      projectMemory: resolveCharLimit(
        readString(env, "CADUCEUS_PROJECT_MEMORY_LIMIT"),
        DEFAULT_CHAR_LIMITS.projectMemory,
        "CADUCEUS_PROJECT_MEMORY_LIMIT",
      ),
    },
  };
}
