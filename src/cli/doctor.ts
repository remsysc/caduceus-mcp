import fs from "node:fs";
import type { Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { ConfigError, loadConfig } from "../domain/config.ts";
import { countCharacters } from "../domain/memory.ts";
import type { CaduceusConfig } from "../domain/types.ts";
import { OllamaEmbeddingProvider } from "../embeddings/ollama.ts";

import type { DoctorCommand } from "./args.ts";

export type DoctorCheckStatus = "ok" | "warn" | "fail";

export type DoctorCheck = {
  name: string;
  status: DoctorCheckStatus;
  detail: string;
  fix?: string;
};

export type DoctorReport = {
  ok: boolean;
  checks: DoctorCheck[];
};

export type DoctorRuntimeDeps = {
  env?: NodeJS.ProcessEnv;
  nodeVersion?: string;
  platform?: NodeJS.Platform;
  migrationsDir?: string;
  checkOllama?: (config: CaduceusConfig) => Promise<boolean>;
  now?: () => Date;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
};

const MIN_NODE_MAJOR = 26;

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

function defaultMigrationsDir(): string {
  return path.join(import.meta.dirname, "..", "storage", "migrations");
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

function checkNode(nodeVersion: string): DoctorCheck {
  const normalized = nodeVersion.replace(/^v/, "");
  const majorRaw = normalized.split(".")[0] ?? "";
  const major = Number.parseInt(majorRaw, 10);
  if (!Number.isSafeInteger(major)) {
    return {
      name: "node",
      status: "fail",
      detail: `cannot parse Node version: ${nodeVersion}`,
      fix: "Install Node.js 26 or newer from https://nodejs.org.",
    };
  }
  if (major < MIN_NODE_MAJOR) {
    return {
      name: "node",
      status: "fail",
      detail: `Node.js ${normalized} is older than the required major version ${MIN_NODE_MAJOR}`,
      fix: "Install Node.js 26 or newer from https://nodejs.org.",
    };
  }
  return { name: "node", status: "ok", detail: `Node.js ${normalized}` };
}

function directoryPermissionFix(
  dirPath: string,
  mode: "rw" | "r",
  platform: NodeJS.Platform,
): string {
  if (platform === "win32") {
    const access = mode === "rw" ? "read and write" : "read";
    return `Grant your user account ${access} permissions on ${dirPath}.`;
  }
  return mode === "rw" ? `chmod u+rwx ${dirPath}` : `chmod u+rx ${dirPath}`;
}

function checkDataDir(dataDir: string, platform: NodeJS.Platform): DoctorCheck {
  let stats: Stats;
  try {
    stats = fs.statSync(dataDir);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return {
        name: "data_dir",
        status: "warn",
        detail: `${dataDir} does not exist`,
        fix: "caduceus-mcp setup",
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      name: "data_dir",
      status: "fail",
      detail: `${dataDir} cannot be inspected: ${message}`,
      fix: "caduceus-mcp setup",
    };
  }
  if (!stats.isDirectory()) {
    return {
      name: "data_dir",
      status: "fail",
      detail: `${dataDir} is not a directory`,
      fix: "Remove the file or choose another CADUCEUS_DATA_DIR.",
    };
  }
  try {
    fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK);
  } catch {
    return {
      name: "data_dir",
      status: "fail",
      detail: `${dataDir} is not readable and writable`,
      fix: directoryPermissionFix(dataDir, "rw", platform),
    };
  }
  return { name: "data_dir", status: "ok", detail: dataDir };
}

function checkMemoryFiles(config: CaduceusConfig): DoctorCheck {
  const entries = [
    {
      name: "MEMORY.md",
      filePath: path.join(config.dataDir, "MEMORY.md"),
      limit: config.charLimits.globalMemory,
    },
    {
      name: "USER.md",
      filePath: path.join(config.dataDir, "USER.md"),
      limit: config.charLimits.globalUser,
    },
  ];
  const missing: string[] = [];
  const details: string[] = [];
  let overLimit = false;
  for (const entry of entries) {
    let content: string;
    try {
      content = fs.readFileSync(entry.filePath, "utf8");
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) {
        missing.push(entry.name);
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      return {
        name: "memory_files",
        status: "fail",
        detail: `${entry.name} cannot be read: ${message}`,
        fix: "caduceus-mcp setup",
      };
    }
    const used = countCharacters(content);
    if (used > entry.limit) {
      overLimit = true;
    }
    details.push(`${entry.name} ${used}/${entry.limit} characters`);
  }
  if (missing.length > 0) {
    const summary = details.length > 0 ? `; ${details.join("; ")}` : "";
    return {
      name: "memory_files",
      status: "warn",
      detail: `missing ${missing.join(", ")}${summary}`,
      fix: "caduceus-mcp setup",
    };
  }
  if (overLimit) {
    return {
      name: "memory_files",
      status: "warn",
      detail: `${details.join("; ")}; a file exceeds its character cap`,
      fix: "Trim the file or raise the matching CADUCEUS_*_LIMIT value.",
    };
  }
  return { name: "memory_files", status: "ok", detail: details.join("; ") };
}

function checkDatabase(dbPath: string, migrationsDir: string, now: () => Date): DoctorCheck[] {
  if (!fs.existsSync(dbPath)) {
    return [{
      name: "database",
      status: "warn",
      detail: `${dbPath} does not exist`,
      fix: "caduceus-mcp setup",
    }, {
      name: "sessions",
      status: "warn",
      detail: "no session index (database does not exist)",
      fix: "caduceus-mcp setup",
    }];
  }
  const total = countMigrationFiles(migrationsDir);
  let applied = 0;
  let sessions: DoctorCheck;
  let db: DatabaseSync | undefined;
  const snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), "caduceus-mcp-doctor-"));
  try {
    const snapshotPath = path.join(snapshotDir, "memory.db");
    fs.copyFileSync(dbPath, snapshotPath);
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
      fs.copyFileSync(walPath, `${snapshotPath}-wal`);
    }
    db = new DatabaseSync(snapshotPath, { readOnly: true });
    const row = db.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get();
    const value = row === undefined ? 0 : Number(row["count"]);
    applied = Number.isFinite(value) ? value : 0;
    const sessionRow = db
      .prepare(
        "SELECT COUNT(DISTINCT thread_id) AS threads, COUNT(*) AS messages, MAX(created_at) AS latest FROM messages",
      )
      .get();
    const threads = Number(sessionRow?.["threads"] ?? 0);
    const messages = Number(sessionRow?.["messages"] ?? 0);
    const latest = String(sessionRow?.["latest"] ?? "");
    const parsedLatest = Date.parse(latest);
    if (messages === 0) {
      sessions = {
        name: "sessions",
        status: "warn",
        detail: "0 threads, 0 messages indexed",
        fix: "Ingest threads with session_ingest or configure the curator schedule.",
      };
    } else if (
      Number.isFinite(parsedLatest) &&
      now().getTime() - parsedLatest > 48 * 60 * 60 * 1000
    ) {
      sessions = {
        name: "sessions",
        status: "warn",
        detail: `${threads} threads, ${messages} messages indexed; latest message ${latest} is older than 48h`,
        fix: "Run session_ingest or check your scheduled curator task.",
      };
    } else {
      sessions = {
        name: "sessions",
        status: "ok",
        detail: `${threads} threads, ${messages} messages indexed; latest message ${latest}`,
      };
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [{
      name: "database",
      status: "fail",
      detail: `${dbPath} cannot be read: ${message}`,
      fix: "Move the database aside or run caduceus-mcp setup on a fresh CADUCEUS_DATA_DIR.",
    }, { name: "sessions", status: "fail", detail: `${dbPath} cannot be read: ${message}`, fix: "Move the database aside or run caduceus-mcp setup on a fresh CADUCEUS_DATA_DIR." }];
  } finally {
    if (db !== undefined) {
      try {
        db.close();
      } catch {
        void 0;
      }
    }
    fs.rmSync(snapshotDir, { recursive: true, force: true });
  }
  if (applied < total) {
    return [{
      name: "database",
      status: "warn",
      detail: `${applied} of ${total} migrations applied to ${dbPath}`,
      fix: "caduceus-mcp setup",
    }, sessions];
  }
  return [{
    name: "database",
    status: "ok",
    detail: `all ${total} migrations applied to ${dbPath}`,
  }, sessions];
}

function checkSkillsDir(skillsDir: string, platform: NodeJS.Platform): DoctorCheck {
  let stats: Stats;
  try {
    stats = fs.statSync(skillsDir);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) {
      return {
        name: "skills_dir",
        status: "warn",
        detail: `${skillsDir} does not exist`,
        fix: "caduceus-mcp setup",
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    return {
      name: "skills_dir",
      status: "fail",
      detail: `${skillsDir} cannot be inspected: ${message}`,
      fix: "caduceus-mcp setup",
    };
  }
  if (!stats.isDirectory()) {
    return {
      name: "skills_dir",
      status: "fail",
      detail: `${skillsDir} is not a directory`,
      fix: "Remove the file or choose another CADUCEUS_SKILLS_DIR.",
    };
  }
  try {
    fs.accessSync(skillsDir, fs.constants.R_OK);
  } catch {
    return {
      name: "skills_dir",
      status: "fail",
      detail: `${skillsDir} is not readable`,
      fix: directoryPermissionFix(skillsDir, "r", platform),
    };
  }
  let skillCount = 0;
  try {
    const entries = fs.readdirSync(skillsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      if (fs.existsSync(path.join(skillsDir, entry.name, "SKILL.md"))) {
        skillCount += 1;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      name: "skills_dir",
      status: "fail",
      detail: `${skillsDir} cannot be listed: ${message}`,
      fix: directoryPermissionFix(skillsDir, "r", platform),
    };
  }
  return {
    name: "skills_dir",
    status: "ok",
    detail: `${skillCount} skills found in ${skillsDir}`,
  };
}

async function checkOllama(
  config: CaduceusConfig,
  skipOllama: boolean,
  checker: (config: CaduceusConfig) => Promise<boolean>,
): Promise<DoctorCheck> {
  if (skipOllama) {
    return { name: "ollama", status: "ok", detail: "skipped (--skip-ollama)" };
  }
  let available = false;
  try {
    available = await checker(config);
  } catch {
    available = false;
  }
  if (available) {
    return {
      name: "ollama",
      status: "ok",
      detail: `${config.embedModel} is available at ${config.ollamaUrl}`,
    };
  }
  return {
    name: "ollama",
    status: "warn",
    detail: `Ollama is unavailable at ${config.ollamaUrl}; session search falls back to FTS5`,
    fix: `ollama pull ${config.embedModel}`,
  };
}

function formatPlainReport(report: DoctorReport): string {
  const width = report.checks.reduce((max, check) => Math.max(max, check.name.length), 0);
  const lines = ["caduceus-mcp doctor", ""];
  for (const check of report.checks) {
    lines.push(`${check.name.padEnd(width)}  ${check.status.padEnd(4)}  ${check.detail}`);
    if (check.fix !== undefined) {
      lines.push(`${"".padEnd(width)}  fix   ${check.fix}`);
    }
  }
  const okCount = report.checks.filter((check) => check.status === "ok").length;
  const warnCount = report.checks.filter((check) => check.status === "warn").length;
  const failCount = report.checks.filter((check) => check.status === "fail").length;
  lines.push("", `summary: ${okCount} ok, ${warnCount} warn, ${failCount} fail`, "");
  return lines.join("\n");
}

export async function runDoctor(
  command: DoctorCommand,
  deps: DoctorRuntimeDeps = {},
): Promise<number> {
  const env = deps.env ?? process.env;
  const nodeVersion = deps.nodeVersion ?? process.versions.node;
  const platform = deps.platform ?? process.platform;
  const migrationsDir = deps.migrationsDir ?? defaultMigrationsDir();
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const checker =
    deps.checkOllama ??
    ((config: CaduceusConfig) =>
      new OllamaEmbeddingProvider({ baseUrl: config.ollamaUrl, model: config.embedModel }).isAvailable());

  const checks: DoctorCheck[] = [checkNode(nodeVersion)];

  let config: CaduceusConfig;
  try {
    config = loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) {
      checks.push({
        name: "config",
        status: "fail",
        detail: error.message,
        fix: 'Set valid CADUCEUS_* values or unset them. Run "caduceus-mcp serve --help" for defaults.',
      });
      const report: DoctorReport = { ok: false, checks };
      emitReport(report, command.json, stdout);
      return 1;
    }
    throw error;
  }

  checks.push({
    name: "config",
    status: "ok",
    detail: `dataDir=${config.dataDir} skillsDir=${config.skillsDir}`,
  });
  checks.push(checkDataDir(config.dataDir, platform));
  checks.push(checkMemoryFiles(config));
  checks.push(...checkDatabase(path.join(config.dataDir, "memory.db"), migrationsDir, deps.now ?? (() => new Date())));
  checks.push(checkSkillsDir(config.skillsDir, platform));
  checks.push(await checkOllama(config, command.skipOllama, checker));

  const report: DoctorReport = {
    ok: checks.every((check) => check.status !== "fail"),
    checks,
  };
  emitReport(report, command.json, stdout);
  return report.ok ? 0 : 1;
}

function emitReport(
  report: DoctorReport,
  json: boolean,
  stdout: (text: string) => void,
): void {
  if (json) {
    stdout(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  stdout(formatPlainReport(report));
}
