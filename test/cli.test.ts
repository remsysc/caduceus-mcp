import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";

import { readPackageVersion } from "../src/mcp/server.ts";
import { parseCliArgs, runCli } from "../src/index.ts";
import type { CliCommand, DoctorCommand, SetupCommand } from "../src/cli/args.ts";
import {
  buildClientConfigArtifact,
  buildServerEntry,
  mergeMcpServersConfig,
  resolveDefaultClientConfigPath,
  STARTUP_RULES_SNIPPET,
} from "../src/cli/clients.ts";
import type { McpServerEntry } from "../src/cli/clients.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import type { DoctorRuntimeDeps } from "../src/cli/doctor.ts";
import { formatHelpText } from "../src/cli/help.ts";
import { runSetup } from "../src/cli/setup.ts";
import type { SetupRuntimeDeps } from "../src/cli/setup.ts";

const tempDirs: string[] = [];
const migrationsDir = path.join(import.meta.dirname, "..", "src", "storage", "migrations");
const distEntry = path.join(import.meta.dirname, "..", "dist", "index.js");
const distReady = fs.existsSync(distEntry);

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "caduceus-mcp-cli-"));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type Workspace = {
  root: string;
  dataDir: string;
  skillsDir: string;
  env: NodeJS.ProcessEnv;
};

function makeWorkspace(): Workspace {
  const root = makeTempDir();
  const dataDir = path.join(root, "data");
  const skillsDir = path.join(root, "skills");
  return {
    root,
    dataDir,
    skillsDir,
    env: {
      CADUCEUS_DATA_DIR: dataDir,
      CADUCEUS_SKILLS_DIR: skillsDir,
    },
  };
}

function expectError(command: CliCommand): { message: string; hint: string } {
  assert.equal(command.kind, "error");
  if (command.kind !== "error") {
    throw new Error("expected an error command");
  }
  return command;
}

function setupCommand(args: readonly string[]): SetupCommand {
  const command = parseCliArgs(["setup", ...args]);
  if (command.kind !== "setup") {
    throw new Error(`expected setup command, received ${command.kind}`);
  }
  return command;
}

function doctorCommand(args: readonly string[]): DoctorCommand {
  const command = parseCliArgs(["doctor", ...args]);
  if (command.kind !== "doctor") {
    throw new Error(`expected doctor command, received ${command.kind}`);
  }
  return command;
}

type CapturedRun = {
  code: number;
  stdout: string;
  stderr: string;
};

async function captureSetup(
  command: SetupCommand,
  workspace: Workspace,
  overrides: Partial<SetupRuntimeDeps> = {},
): Promise<CapturedRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const deps: SetupRuntimeDeps = {
    env: workspace.env,
    cwd: workspace.root,
    homeDir: workspace.root,
    platform: "linux",
    entryScriptPath: "/opt/caduceus-mcp/dist/index.js",
    checkOllama: async () => true,
    stdout: (text) => {
      stdout.push(text);
    },
    stderr: (text) => {
      stderr.push(text);
    },
    ...overrides,
  };
  const code = await runSetup(command, deps);
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

async function captureDoctor(
  command: DoctorCommand,
  overrides: Partial<DoctorRuntimeDeps> = {},
): Promise<CapturedRun> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runDoctor(command, {
    nodeVersion: "26.15.0",
    migrationsDir,
    checkOllama: async () => true,
    stdout: (text) => {
      stdout.push(text);
    },
    stderr: (text) => {
      stderr.push(text);
    },
    ...overrides,
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join("") };
}

type JsonReport = Record<string, unknown>;

function parseJson(stdout: string): JsonReport {
  const parsed: unknown = JSON.parse(stdout);
  assert.ok(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed));
  return parsed as JsonReport;
}

function listTree(root: string): string[] {
  return fs
    .readdirSync(root, { recursive: true })
    .map((entry) => String(entry))
    .sort();
}

function checksByName(report: JsonReport): Map<string, Record<string, unknown>> {
  const checks = report["checks"];
  assert.ok(Array.isArray(checks));
  const map = new Map<string, Record<string, unknown>>();
  for (const check of checks) {
    assert.ok(typeof check === "object" && check !== null);
    const record = check as Record<string, unknown>;
    map.set(String(record["name"]), record);
  }
  return map;
}

describe("parseCliArgs", () => {
  test("returns serve when no arguments are provided", () => {
    assert.deepEqual(parseCliArgs([]), { kind: "serve" });
    assert.deepEqual(parseCliArgs(["serve"]), { kind: "serve" });
  });

  test("resolves version and root help", () => {
    assert.deepEqual(parseCliArgs(["--version"]), { kind: "version" });
    assert.deepEqual(parseCliArgs(["-v"]), { kind: "version" });
    assert.deepEqual(parseCliArgs(["--help"]), { kind: "help", topic: "root" });
    assert.deepEqual(parseCliArgs(["-h"]), { kind: "help", topic: "root" });
    assert.deepEqual(parseCliArgs(["help"]), { kind: "help", topic: "root" });
  });

  test("resolves layered help for every topic", () => {
    for (const topic of ["serve", "setup", "doctor"] as const) {
      assert.deepEqual(parseCliArgs(["help", topic]), { kind: "help", topic });
      assert.deepEqual(parseCliArgs([topic, "--help"]), { kind: "help", topic });
      assert.deepEqual(parseCliArgs([topic, "-h"]), { kind: "help", topic });
    }
  });

  test("uses setup defaults", () => {
    assert.deepEqual(parseCliArgs(["setup"]), {
      kind: "setup",
      client: "generic",
      mode: "npx",
      name: "caduceus-mcp",
      write: false,
      dryRun: false,
      skipOllama: false,
      printRules: false,
      json: false,
      envOverrides: {},
    });
  });

  test("parses every setup flag with space and equals forms", () => {
    const command = setupCommand([
      "--client=t3",
      "--mode",
      "local",
      "--name=caduceus",
      "--config=/tmp/mcp.json",
      "--write",
      "--dry-run",
      "--skip-ollama",
      "--print-rules",
      "--json",
      "--data-dir=/data/caduceus",
      "--skills-dir",
      "/data/skills",
      "--ollama-url=http://localhost:11434",
      "--embed-model=mxbai-embed",
    ]);
    assert.deepEqual(command, {
      kind: "setup",
      client: "t3",
      mode: "local",
      name: "caduceus",
      configPath: "/tmp/mcp.json",
      write: true,
      dryRun: true,
      skipOllama: true,
      printRules: true,
      json: true,
      envOverrides: {
        CADUCEUS_DATA_DIR: "/data/caduceus",
        CADUCEUS_SKILLS_DIR: "/data/skills",
        CADUCEUS_OLLAMA_URL: "http://localhost:11434",
        CADUCEUS_EMBED_MODEL: "mxbai-embed",
      },
    });
  });

  test("defaults setup name to caduceus-mcp and accepts a custom name", () => {
    assert.equal(setupCommand([]).name, "caduceus-mcp");
    assert.equal(setupCommand(["--name", "team-memory"]).name, "team-memory");
  });

  test("rejects an empty or whitespace server name", () => {
    const empty = expectError(parseCliArgs(["setup", "--name="]));
    assert.match(empty.message, /--name/);
    assert.match(empty.hint, /caduceus-mcp setup --client t3/);
    const spaced = expectError(parseCliArgs(["setup", "--name", "two words"]));
    assert.match(spaced.message, /whitespace/);
    assert.match(spaced.hint, /caduceus-mcp setup --help/);
  });

  test("rejects invalid clients and modes with actionable hints", () => {
    const client = expectError(parseCliArgs(["setup", "--client", "vscode"]));
    assert.match(client.message, /Invalid --client value: vscode/);
    assert.match(client.message, /claude-desktop/);
    assert.match(client.hint, /Try "caduceus-mcp setup --client t3"/);
    assert.match(client.hint, /Run "caduceus-mcp setup --help" for usage\./);

    const mode = expectError(parseCliArgs(["setup", "--mode", "docker"]));
    assert.match(mode.message, /Invalid --mode value: docker/);
    assert.match(mode.message, /npx, local/);
  });

  test("rejects unknown flags, unknown commands, and missing values", () => {
    const unknownFlag = expectError(parseCliArgs(["--nope"]));
    assert.equal(unknownFlag.message, "Unknown option: --nope");
    assert.match(unknownFlag.hint, /Run "caduceus-mcp --help" for usage\./);

    const unknownCommand = expectError(parseCliArgs(["frobnicate"]));
    assert.match(unknownCommand.message, /Unknown command: frobnicate/);

    const missingValue = expectError(parseCliArgs(["setup", "--client"]));
    assert.match(missingValue.message, /requires a value/);
    assert.match(missingValue.hint, /caduceus-mcp setup --client t3/);

    const unknownSetup = expectError(parseCliArgs(["setup", "--nope"]));
    assert.match(unknownSetup.message, /Unknown option for setup: --nope/);
    assert.match(unknownSetup.hint, /caduceus-mcp setup --help/);

    const unknownDoctor = expectError(parseCliArgs(["doctor", "--nope"]));
    assert.match(unknownDoctor.message, /Unknown option for doctor: --nope/);
    assert.match(unknownDoctor.hint, /Run "caduceus-mcp doctor --help" for usage\./);

    const unknownServe = expectError(parseCliArgs(["serve", "--nope"]));
    assert.match(unknownServe.message, /Unknown option for serve: --nope/);
    assert.match(unknownServe.hint, /Run "caduceus-mcp serve --help" for usage\./);
  });

  test("rejects values on boolean setup flags", () => {
    const command = expectError(parseCliArgs(["setup", "--write=true"]));
    assert.match(command.message, /does not take a value/);
  });

  test("parses doctor flags", () => {
    assert.deepEqual(parseCliArgs(["doctor"]), {
      kind: "doctor",
      json: false,
      skipOllama: false,
    });
    assert.deepEqual(parseCliArgs(["doctor", "--json", "--skip-ollama"]), {
      kind: "doctor",
      json: true,
      skipOllama: true,
    });
  });
});

describe("formatHelpText", () => {
  test("root help lists commands, global flags, and examples", () => {
    const text = formatHelpText("9.9.9");
    assert.match(text, /caduceus-mcp 9\.9\.9/);
    assert.match(text, /Usage:/);
    assert.match(text, /serve/);
    assert.match(text, /setup/);
    assert.match(text, /doctor/);
    assert.match(text, /-v, --version/);
    assert.match(text, /-h, --help/);
    assert.match(text, /caduceus-mcp setup --client t3/);
    assert.match(text, /caduceus-mcp setup --client claude-desktop --write/);
    assert.match(text, /caduceus-mcp doctor/);
    assert.match(text, /caduceus-mcp <command> --help/);
    assert.doesNotMatch(text, /\u2014/);
  });

  test("serve help lists environment variables and all five tools", () => {
    const text = formatHelpText("9.9.9", "serve");
    for (const name of [
      "CADUCEUS_DATA_DIR",
      "CADUCEUS_SKILLS_DIR",
      "CADUCEUS_OLLAMA_URL",
      "CADUCEUS_EMBED_MODEL",
      "CADUCEUS_GLOBAL_MEMORY_LIMIT",
      "CADUCEUS_GLOBAL_USER_LIMIT",
      "CADUCEUS_PROJECT_MEMORY_LIMIT",
    ]) {
      assert.match(text, new RegExp(name));
    }
    for (const tool of [
      "memory_read",
      "memory_mutate",
      "session_ingest",
      "session_search",
      "skill_manage",
    ]) {
      assert.match(text, new RegExp(tool));
    }
    assert.match(text, /qwen3-embedding:0\.6b/);
  });

  test("setup help lists options, clients, and examples", () => {
    const text = formatHelpText("9.9.9", "setup");
    for (const option of [
      "--client",
      "--mode",
      "--name",
      "--config",
      "--write",
      "--dry-run",
      "--skip-ollama",
      "--print-rules",
      "--json",
      "--data-dir",
      "--skills-dir",
      "--ollama-url",
      "--embed-model",
    ]) {
      assert.match(text, new RegExp(option.replace("--", "--")));
    }
    for (const client of ["t3", "claude-desktop", "claude-code", "cursor", "codex", "generic"]) {
      assert.match(text, new RegExp(client));
    }
    assert.match(text, /--mode local/);
    assert.match(text, /--config \/path\/to\/mcp\.json --dry-run/);
  });

  test("doctor help lists options, checks, exit codes", () => {
    const text = formatHelpText("9.9.9", "doctor");
    assert.match(text, /--json/);
    assert.match(text, /--skip-ollama/);
    assert.match(text, /node/);
    assert.match(text, /data_dir/);
    assert.match(text, /memory_files/);
    assert.match(text, /database/);
    assert.match(text, /sessions/);
    assert.match(text, /skills_dir/);
    assert.match(text, /ollama/);
    assert.match(text, /Exit codes:/);
  });
});

describe("client configuration", () => {
  const baseEntry: McpServerEntry = {
    command: "npx",
    args: ["-y", "caduceus-mcp"],
  };

  test("buildServerEntry supports npx, local, platforms, and custom env", () => {
    assert.deepEqual(
      buildServerEntry({
        mode: "npx",
        entryScriptPath: "/x/index.js",
        customEnv: {},
        platform: "linux",
      }),
      { command: "npx", args: ["-y", "caduceus-mcp"] },
    );
    assert.deepEqual(
      buildServerEntry({
        mode: "npx",
        entryScriptPath: "/x/index.js",
        customEnv: {},
        platform: "darwin",
      }),
      { command: "npx", args: ["-y", "caduceus-mcp"] },
    );
    assert.deepEqual(
      buildServerEntry({
        mode: "npx",
        entryScriptPath: "C:\\caduceus\\dist\\index.js",
        customEnv: {},
        platform: "win32",
      }),
      { command: "cmd", args: ["/c", "npx", "-y", "caduceus-mcp"] },
    );
    assert.deepEqual(
      buildServerEntry({
        mode: "local",
        entryScriptPath: "/opt/app/dist/index.js",
        customEnv: { CADUCEUS_DATA_DIR: "/data" },
        platform: "win32",
      }),
      {
        command: "node",
        args: ["/opt/app/dist/index.js"],
        env: { CADUCEUS_DATA_DIR: "/data" },
      },
    );
  });

  test("resolveDefaultClientConfigPath covers every client and platform", () => {
    const linux = {
      platform: "linux" as const,
      env: {},
      homeDir: "/tmp/tester-home",
      cwd: "/tmp/workspace",
    };
    assert.equal(
      resolveDefaultClientConfigPath("claude-desktop", linux),
      "/tmp/tester-home/.config/Claude/claude_desktop_config.json",
    );
    assert.equal(
      resolveDefaultClientConfigPath("claude-code", linux),
      "/tmp/workspace/.mcp.json",
    );
    assert.equal(
      resolveDefaultClientConfigPath("cursor", linux),
      "/tmp/tester-home/.cursor/mcp.json",
    );
    assert.equal(resolveDefaultClientConfigPath("t3", linux), undefined);
    assert.equal(resolveDefaultClientConfigPath("codex", linux), undefined);
    assert.equal(resolveDefaultClientConfigPath("generic", linux), undefined);

    assert.equal(
      resolveDefaultClientConfigPath("claude-desktop", {
        ...linux,
        platform: "darwin",
      }),
      "/tmp/tester-home/Library/Application Support/Claude/claude_desktop_config.json",
    );
    assert.equal(
      resolveDefaultClientConfigPath("claude-desktop", {
        platform: "win32",
        env: { APPDATA: "C:\\Users\\tester\\AppData\\Roaming" },
        homeDir: "C:\\Users\\tester",
        cwd: "C:\\work\\project",
      }),
      "C:\\Users\\tester\\AppData\\Roaming\\Claude\\claude_desktop_config.json",
    );
    assert.equal(
      resolveDefaultClientConfigPath("claude-desktop", {
        platform: "win32",
        env: {},
        homeDir: "C:\\Users\\tester",
        cwd: "C:\\work\\project",
      }),
      "C:\\Users\\tester\\AppData\\Roaming\\Claude\\claude_desktop_config.json",
    );
    assert.equal(
      resolveDefaultClientConfigPath("cursor", {
        platform: "win32",
        env: {},
        homeDir: "C:\\Users\\tester",
        cwd: "C:\\work\\project",
      }),
      "C:\\Users\\tester\\.cursor\\mcp.json",
    );
    assert.equal(
      resolveDefaultClientConfigPath("claude-code", {
        platform: "win32",
        env: {},
        homeDir: "C:\\Users\\tester",
        cwd: "C:\\work\\project",
      }),
      "C:\\work\\project\\.mcp.json",
    );
    assert.equal(
      resolveDefaultClientConfigPath("claude-desktop", {
        ...linux,
        env: { XDG_CONFIG_HOME: "/tmp/xdg" },
      }),
      "/tmp/xdg/Claude/claude_desktop_config.json",
    );
  });

  test("buildClientConfigArtifact describes T3 Code registration", () => {
    const artifact = buildClientConfigArtifact({
      client: "t3",
      name: "caduceus",
      entry: { command: "node", args: ["/opt/app/dist/index.js"], env: { A: "b" } },
    });
    assert.equal(artifact.kind, "t3-tool");
    if (artifact.kind !== "t3-tool") {
      return;
    }
    assert.equal(artifact.tool, "t3_mcp_server_update");
    assert.deepEqual(artifact.payload, {
      name: "caduceus",
      server: {
        enabled: true,
        command: "node",
        args: ["/opt/app/dist/index.js"],
        env: { A: "b" },
      },
    });
  });

  test("buildClientConfigArtifact produces JSON snippets and Claude Code CLI", () => {
    const artifact = buildClientConfigArtifact({
      client: "claude-code",
      name: "caduceus-mcp",
      entry: baseEntry,
      configPath: "/tmp/workspace/.mcp.json",
    });
    assert.equal(artifact.kind, "mcp-servers-json");
    if (artifact.kind !== "mcp-servers-json") {
      return;
    }
    assert.equal(artifact.configPath, "/tmp/workspace/.mcp.json");
    assert.deepEqual(artifact.snippet, {
      mcpServers: { "caduceus-mcp": baseEntry },
    });
    assert.match(artifact.cliCommand ?? "", /^claude mcp add caduceus-mcp -- npx -y caduceus-mcp$/);

    const generic = buildClientConfigArtifact({
      client: "generic",
      name: "caduceus-mcp",
      entry: baseEntry,
    });
    assert.equal(generic.kind, "mcp-servers-json");
    if (generic.kind !== "mcp-servers-json") {
      return;
    }
    assert.equal(generic.configPath, undefined);
    assert.equal(generic.cliCommand, undefined);
  });

  test("buildClientConfigArtifact produces quoted Codex TOML across platforms", () => {
    const artifact = buildClientConfigArtifact({
      client: "codex",
      name: "team memory",
      platform: "linux",
      entry: {
        command: "node",
        args: ["/opt/app/dist/index.js"],
        env: { CADUCEUS_DATA_DIR: "/data with space" },
      },
    });
    assert.equal(artifact.kind, "codex-toml");
    if (artifact.kind !== "codex-toml") {
      return;
    }
    assert.match(artifact.toml, /\[mcp_servers\."team memory"\]/);
    assert.match(artifact.toml, /command = "node"/);
    assert.match(artifact.toml, /args = \["\/opt\/app\/dist\/index\.js"\]/);
    assert.match(artifact.toml, /\[mcp_servers\."team memory"\.env\]/);
    assert.match(artifact.toml, /CADUCEUS_DATA_DIR = "\/data with space"/);
    assert.match(
      artifact.cliCommand,
      /^codex mcp add 'team memory' --env CADUCEUS_DATA_DIR='\/data with space' -- node /,
    );

    const winArtifact = buildClientConfigArtifact({
      client: "codex",
      name: "caduceus-mcp",
      platform: "win32",
      entry: {
        command: "cmd",
        args: ["/c", "npx", "-y", "caduceus-mcp"],
        env: { CADUCEUS_DATA_DIR: "C:\\Users\\Test User\\.caduceus-mcp" },
      },
    });
    assert.equal(winArtifact.kind, "codex-toml");
    if (winArtifact.kind !== "codex-toml") {
      return;
    }
    assert.match(
      winArtifact.cliCommand,
      /^codex mcp add caduceus-mcp --env CADUCEUS_DATA_DIR="C:\\Users\\Test User\\\.caduceus-mcp" -- cmd \/c npx -y caduceus-mcp$/,
    );
  });

  test("mergeMcpServersConfig creates, updates, and preserves siblings", () => {
    const created = mergeMcpServersConfig(undefined, "caduceus-mcp", baseEntry);
    assert.equal(created.action, "created");
    assert.ok(created.content.endsWith("\n"));
    assert.deepEqual(JSON.parse(created.content), {
      mcpServers: { "caduceus-mcp": baseEntry },
    });

    const unchanged = mergeMcpServersConfig(created.content, "caduceus-mcp", baseEntry);
    assert.equal(unchanged.action, "unchanged");
    assert.equal(unchanged.content, created.content);

    const existing = JSON.stringify({
      theme: "dark",
      mcpServers: { other: { command: "node", args: ["other.js"] } },
    });
    const updated = mergeMcpServersConfig(existing, "caduceus-mcp", baseEntry);
    assert.equal(updated.action, "updated");
    const parsed: unknown = JSON.parse(updated.content);
    assert.ok(typeof parsed === "object" && parsed !== null);
    const root = parsed as { theme?: unknown; mcpServers?: Record<string, unknown> };
    assert.equal(root.theme, "dark");
    assert.deepEqual(root.mcpServers?.["other"], { command: "node", args: ["other.js"] });
    assert.deepEqual(root.mcpServers?.["caduceus-mcp"], baseEntry);
  });

  test("mergeMcpServersConfig rejects malformed or non-object config", () => {
    assert.throws(() => mergeMcpServersConfig("{", "caduceus-mcp", baseEntry), /not valid JSON/);
    assert.throws(() => mergeMcpServersConfig("[]", "caduceus-mcp", baseEntry), /root must be a JSON object/);
    assert.throws(
      () => mergeMcpServersConfig(JSON.stringify({ mcpServers: [] }), "caduceus-mcp", baseEntry),
      /"mcpServers" value must be a JSON object/,
    );
  });

  test("startup rules snippet names the durable memory tools", () => {
    assert.match(STARTUP_RULES_SNIPPET, /memory_read/);
    assert.match(STARTUP_RULES_SNIPPET, /repository or workspace folder name/);
    assert.match(STARTUP_RULES_SNIPPET, /session_search/);
    assert.match(STARTUP_RULES_SNIPPET, /memory_mutate/);
    assert.match(STARTUP_RULES_SNIPPET, /skill_manage/);
  });
});

describe("runSetup", () => {
  test("dry run creates nothing", async () => {
    const workspace = makeWorkspace();
    const result = await captureSetup(
      setupCommand(["--client", "t3", "--dry-run", "--json", "--skip-ollama"]),
      workspace,
    );
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const report = parseJson(result.stdout);
    assert.equal(report["ok"], true);
    assert.equal(report["dryRun"], true);
    assert.equal(report["client"], "t3");
    assert.equal(report["mode"], "npx");
    assert.equal(report["configAction"], "not-written");
    const storage = report["storage"] as Record<string, unknown>;
    assert.equal(storage["dataDir"], "would-create");
    assert.equal(storage["skillsDir"], "would-create");
    assert.equal(storage["memoryFile"], "would-create");
    assert.equal(storage["userFile"], "would-create");
    assert.equal(storage["database"], "would-create");
    assert.equal(fs.existsSync(workspace.dataDir), false);
    assert.equal(fs.existsSync(workspace.skillsDir), false);
  });

  test("real setup creates storage and is idempotent", async () => {
    const workspace = makeWorkspace();
    const first = await captureSetup(
      setupCommand(["--client", "t3", "--json", "--skip-ollama"]),
      workspace,
    );
    assert.equal(first.code, 0);
    const firstReport = parseJson(first.stdout);
    const firstStorage = firstReport["storage"] as Record<string, unknown>;
    assert.equal(firstStorage["dataDir"], "created");
    assert.equal(firstStorage["skillsDir"], "created");
    assert.equal(firstStorage["memoryFile"], "created");
    assert.equal(firstStorage["userFile"], "created");
    assert.equal(firstStorage["database"], "created");

    const memoryPath = path.join(workspace.dataDir, "MEMORY.md");
    assert.equal(fs.readFileSync(memoryPath, "utf8"), "");
    assert.ok(fs.existsSync(path.join(workspace.dataDir, "USER.md")));
    assert.ok(fs.existsSync(path.join(workspace.dataDir, "memory.db")));

    fs.writeFileSync(memoryPath, "Keep this preference.", "utf8");
    const second = await captureSetup(
      setupCommand(["--client", "t3", "--json", "--skip-ollama"]),
      workspace,
    );
    assert.equal(second.code, 0);
    const secondReport = parseJson(second.stdout);
    const secondStorage = secondReport["storage"] as Record<string, unknown>;
    assert.equal(secondStorage["dataDir"], "exists");
    assert.equal(secondStorage["skillsDir"], "exists");
    assert.equal(secondStorage["memoryFile"], "exists");
    assert.equal(secondStorage["userFile"], "exists");
    assert.equal(secondStorage["database"], "exists");
    assert.equal(fs.readFileSync(memoryPath, "utf8"), "Keep this preference.");
  });

  test("dry run after setup leaves existing storage untouched", async () => {
    const workspace = makeWorkspace();
    const first = await captureSetup(
      setupCommand(["--client", "t3", "--skip-ollama"]),
      workspace,
    );
    assert.equal(first.code, 0);
    const before = listTree(workspace.dataDir);
    const result = await captureSetup(
      setupCommand(["--client", "t3", "--dry-run", "--json", "--skip-ollama"]),
      workspace,
    );
    assert.equal(result.code, 0);
    const storage = parseJson(result.stdout)["storage"] as Record<string, unknown>;
    assert.equal(storage["database"], "exists");
    assert.deepEqual(listTree(workspace.dataDir), before);
  });

  test("write merges config atomically and stays idempotent", async () => {
    const workspace = makeWorkspace();
    const configPath = path.join(workspace.root, "mcp.json");
    fs.writeFileSync(
      configPath,
      `${JSON.stringify({ editor: { tabSize: 2 } }, null, 2)}\n`,
      "utf8",
    );

    const first = await captureSetup(
      setupCommand([
        "--client",
        "generic",
        "--write",
        "--config",
        configPath,
        "--json",
        "--skip-ollama",
      ]),
      workspace,
    );
    assert.equal(first.code, 0);
    const firstReport = parseJson(first.stdout);
    assert.equal(firstReport["configAction"], "updated");
    assert.equal(firstReport["configPath"], configPath);

    const firstContent = fs.readFileSync(configPath, "utf8");
    const parsed: unknown = JSON.parse(firstContent);
    assert.ok(typeof parsed === "object" && parsed !== null);
    const root = parsed as { editor?: unknown; mcpServers?: Record<string, unknown> };
    assert.deepEqual(root.editor, { tabSize: 2 });
    assert.ok(root.mcpServers?.["caduceus-mcp"] !== undefined);

    const second = await captureSetup(
      setupCommand([
        "--client",
        "generic",
        "--write",
        "--config",
        configPath,
        "--json",
        "--skip-ollama",
      ]),
      workspace,
    );
    assert.equal(second.code, 0);
    assert.equal(parseJson(second.stdout)["configAction"], "unchanged");
    assert.equal(fs.readFileSync(configPath, "utf8"), firstContent);
  });

  test("dry run write reports would-create without touching disk", async () => {
    const workspace = makeWorkspace();
    const configPath = path.join(workspace.root, "nested", "mcp.json");
    const result = await captureSetup(
      setupCommand([
        "--client",
        "generic",
        "--write",
        "--config",
        configPath,
        "--dry-run",
        "--json",
        "--skip-ollama",
      ]),
      workspace,
    );
    assert.equal(result.code, 0);
    assert.equal(parseJson(result.stdout)["configAction"], "would-create");
    assert.equal(fs.existsSync(configPath), false);
    assert.equal(fs.existsSync(path.dirname(configPath)), false);
  });

  test("write is rejected for t3, codex, and generic without a config path", async () => {
    const cases = [
      { args: ["--client", "t3"], pattern: /t3_mcp_server_update/ },
      { args: ["--client", "codex"], pattern: /codex mcp add/ },
      { args: ["--client", "generic"], pattern: /--config/ },
    ];
    for (const testCase of cases) {
      const workspace = makeWorkspace();
      const result = await captureSetup(
        setupCommand([...testCase.args, "--write", "--skip-ollama"]),
        workspace,
      );
      assert.equal(result.code, 1);
      assert.equal(result.stdout, "");
      assert.match(result.stderr, testCase.pattern);
      assert.equal(fs.existsSync(workspace.dataDir), false);
    }
  });

  test("write leaves malformed config untouched and exits non-zero", async () => {
    const workspace = makeWorkspace();
    const configPath = path.join(workspace.root, "mcp.json");
    fs.writeFileSync(configPath, "{ broken", "utf8");
    const result = await captureSetup(
      setupCommand([
        "--client",
        "generic",
        "--write",
        "--config",
        configPath,
        "--skip-ollama",
      ]),
      workspace,
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /not valid JSON/);
    assert.equal(fs.readFileSync(configPath, "utf8"), "{ broken");
  });

  test("invalid config exits non-zero before touching storage", async () => {
    const workspace = makeWorkspace();
    const result = await captureSetup(
      setupCommand(["--client", "t3", "--skip-ollama"]),
      workspace,
      { env: { ...workspace.env, CADUCEUS_OLLAMA_URL: "not-a-url" } },
    );
    assert.equal(result.code, 1);
    assert.match(result.stderr, /CADUCEUS_OLLAMA_URL/);
    assert.equal(fs.existsSync(workspace.dataDir), false);
  });

  test("json output carries paths, config, and next steps", async () => {
    const workspace = makeWorkspace();
    const result = await captureSetup(
      setupCommand(["--client", "claude-desktop", "--json", "--skip-ollama"]),
      workspace,
      { homeDir: workspace.root, platform: "linux" },
    );
    assert.equal(result.code, 0);
    const report = parseJson(result.stdout);
    const paths = report["paths"] as Record<string, unknown>;
    assert.equal(paths["dataDir"], workspace.dataDir);
    assert.equal(paths["skillsDir"], workspace.skillsDir);
    assert.equal(paths["entryScriptPath"], "/opt/caduceus-mcp/dist/index.js");
    const config = report["config"] as Record<string, unknown>;
    assert.equal(config["embedModel"], "qwen3-embedding:0.6b");
    const env = config["env"] as Record<string, unknown>;
    assert.equal(env["CADUCEUS_DATA_DIR"], workspace.dataDir);
    assert.equal(env["CADUCEUS_SKILLS_DIR"], workspace.skillsDir);
    assert.equal(report["ollama"], "skipped");
    assert.equal(report["configPath"], path.join(workspace.root, ".config", "Claude", "claude_desktop_config.json"));
    assert.equal(report["rulesSnippet"], undefined);
    const nextSteps = report["nextSteps"];
    assert.ok(Array.isArray(nextSteps) && nextSteps.length > 0);
  });

  test("print-rules adds the startup snippet to text and json output", async () => {
    const workspace = makeWorkspace();
    const text = await captureSetup(
      setupCommand(["--client", "t3", "--skip-ollama", "--print-rules"]),
      workspace,
    );
    assert.equal(text.code, 0);
    assert.match(text.stdout, /Startup rules:/);
    assert.match(text.stdout, new RegExp("Before starting work"));

    const json = await captureSetup(
      setupCommand(["--client", "t3", "--skip-ollama", "--print-rules", "--json"]),
      workspace,
    );
    assert.equal(parseJson(json.stdout)["rulesSnippet"], STARTUP_RULES_SNIPPET);
  });

  test("local mode points at the built entry script", async () => {
    const workspace = makeWorkspace();
    const result = await captureSetup(
      setupCommand(["--client", "t3", "--mode", "local", "--json", "--skip-ollama"]),
      workspace,
    );
    assert.equal(result.code, 0);
    const artifact = parseJson(result.stdout)["artifact"] as Record<string, unknown>;
    const payload = artifact["payload"] as Record<string, unknown>;
    const server = payload["server"] as Record<string, unknown>;
    assert.equal(server["command"], "node");
    assert.deepEqual(server["args"], ["/opt/caduceus-mcp/dist/index.js"]);
  });

  test("env flags override config and resolve absolute paths", async () => {
    const workspace = makeWorkspace();
    const customData = path.join(workspace.root, "custom-data");
    const result = await captureSetup(
      setupCommand([
        "--client",
        "t3",
        "--data-dir",
        customData,
        "--embed-model",
        "custom-embed",
        "--json",
        "--skip-ollama",
      ]),
      workspace,
    );
    assert.equal(result.code, 0);
    const report = parseJson(result.stdout);
    const config = report["config"] as Record<string, unknown>;
    assert.equal(config["embedModel"], "custom-embed");
    const env = config["env"] as Record<string, unknown>;
    assert.equal(env["CADUCEUS_DATA_DIR"], customData);
    assert.equal(env["CADUCEUS_EMBED_MODEL"], "custom-embed");
    assert.ok(fs.existsSync(path.join(customData, "memory.db")));
  });

  test("plain text output includes summary, snippet, and next steps", async () => {
    const workspace = makeWorkspace();
    const result = await captureSetup(
      setupCommand(["--client", "cursor", "--skip-ollama"]),
      workspace,
      { homeDir: workspace.root, platform: "linux" },
    );
    assert.equal(result.code, 0);
    assert.match(result.stdout, /caduceus-mcp setup/);
    assert.match(result.stdout, /client: cursor/);
    assert.match(result.stdout, /MCP client config:/);
    assert.match(result.stdout, /Next steps:/);
    assert.match(result.stdout, /caduceus-mcp doctor/);
  });

  test("unavailable Ollama adds a pull hint without failing", async () => {
    const workspace = makeWorkspace();
    const result = await captureSetup(
      setupCommand(["--client", "t3"]),
      workspace,
      { checkOllama: async () => false },
    );
    assert.equal(result.code, 0);
    assert.match(result.stdout, /ollama: unavailable/);
    assert.match(result.stdout, /ollama pull qwen3-embedding:0\.6b/);
  });

  test("windows setup wraps npx with cmd /c and prints Windows codex path", async () => {
    const workspace = makeWorkspace();
    const t3 = await captureSetup(
      setupCommand(["--client", "t3", "--dry-run", "--json", "--skip-ollama"]),
      workspace,
      { platform: "win32" },
    );
    assert.equal(t3.code, 0);
    const artifact = parseJson(t3.stdout)["artifact"] as Record<string, unknown>;
    const payload = artifact["payload"] as Record<string, unknown>;
    const server = payload["server"] as Record<string, unknown>;
    assert.equal(server["command"], "cmd");
    assert.deepEqual(server["args"], ["/c", "npx", "-y", "caduceus-mcp"]);

    const codex = await captureSetup(
      setupCommand(["--client", "codex", "--dry-run", "--skip-ollama"]),
      workspace,
      { platform: "win32" },
    );
    assert.equal(codex.code, 0);
    assert.match(codex.stdout, /%USERPROFILE%\\\.codex\\config\.toml/);
  });
});

describe("runDoctor", () => {
  test("is read-only on an empty temp directory", async () => {
    const workspace = makeWorkspace();
    const result = await captureDoctor(
      doctorCommand(["--json", "--skip-ollama"]),
      { env: workspace.env },
    );
    assert.equal(result.code, 0);
    assert.equal(result.stderr, "");
    const report = parseJson(result.stdout);
    assert.equal(report["ok"], true);
    const checks = checksByName(report);
    assert.equal(checks.get("node")?.["status"], "ok");
    assert.equal(checks.get("config")?.["status"], "ok");
    assert.equal(checks.get("data_dir")?.["status"], "warn");
    assert.equal(checks.get("memory_files")?.["status"], "warn");
    assert.equal(checks.get("database")?.["status"], "warn");
    assert.equal(checks.get("skills_dir")?.["status"], "warn");
    assert.equal(checks.get("ollama")?.["status"], "ok");
    assert.equal(fs.existsSync(workspace.dataDir), false);
    assert.equal(fs.existsSync(workspace.skillsDir), false);
  });

  test("reports healthy after setup without creating sidecar files", async () => {
    const workspace = makeWorkspace();
    const setup = await captureSetup(
      setupCommand(["--client", "t3", "--skip-ollama"]),
      workspace,
    );
    assert.equal(setup.code, 0);
    const before = listTree(workspace.dataDir);
    const result = await captureDoctor(
      doctorCommand(["--json", "--skip-ollama"]),
      { env: workspace.env },
    );
    assert.equal(result.code, 0);
    const report = parseJson(result.stdout);
    assert.equal(report["ok"], true);
    const checks = checksByName(report);
    for (const name of ["node", "config", "data_dir", "memory_files", "database", "skills_dir", "ollama"]) {
      assert.equal(checks.get(name)?.["status"], "ok");
    }
    assert.deepEqual(listTree(workspace.dataDir), before);
  });

  test("warns when Ollama is unavailable but still exits zero", async () => {
    const workspace = makeWorkspace();
    await captureSetup(setupCommand(["--client", "t3", "--skip-ollama"]), workspace);
    const result = await captureDoctor(
      doctorCommand(["--json"]),
      { env: workspace.env, checkOllama: async () => false },
    );
    assert.equal(result.code, 0);
    const report = parseJson(result.stdout);
    assert.equal(report["ok"], true);
    const ollama = checksByName(report).get("ollama");
    assert.equal(ollama?.["status"], "warn");
    assert.match(String(ollama?.["fix"]), /ollama pull qwen3-embedding:0\.6b/);
    assert.match(String(ollama?.["detail"]), /FTS5/);
  });

  test("fails on invalid config and exits one", async () => {
    const workspace = makeWorkspace();
    const result = await captureDoctor(
      doctorCommand(["--json", "--skip-ollama"]),
      { env: { ...workspace.env, CADUCEUS_OLLAMA_URL: "not-a-url" } },
    );
    assert.equal(result.code, 1);
    const report = parseJson(result.stdout);
    assert.equal(report["ok"], false);
    const checks = checksByName(report);
    assert.equal(checks.size, 2);
    assert.equal(checks.get("config")?.["status"], "fail");
  });

  test("fails on an old Node version and exits one", async () => {
    const workspace = makeWorkspace();
    const result = await captureDoctor(
      doctorCommand(["--json", "--skip-ollama"]),
      { env: workspace.env, nodeVersion: "24.4.0" },
    );
    assert.equal(result.code, 1);
    const report = parseJson(result.stdout);
    assert.equal(report["ok"], false);
    assert.equal(checksByName(report).get("node")?.["status"], "fail");
  });

  test("plain text output summarizes checks", async () => {
    const workspace = makeWorkspace();
    const result = await captureDoctor(
      doctorCommand(["--skip-ollama"]),
      { env: workspace.env },
    );
    assert.equal(result.code, 0);
    assert.match(result.stdout, /caduceus-mcp doctor/);
    assert.match(result.stdout, /summary: \d+ ok, \d+ warn, 0 fail/);
    assert.match(result.stdout, /warn/);
  });

  test("warns when messages table is empty", async () => {
    const workspace = makeWorkspace();
    await captureSetup(setupCommand(["--client", "t3", "--skip-ollama"]), workspace);
    const result = await captureDoctor(
      doctorCommand(["--json", "--skip-ollama"]),
      { env: workspace.env },
    );
    assert.equal(result.code, 0);
    const checks = checksByName(parseJson(result.stdout));
    const sessions = checks.get("sessions");
    assert.equal(sessions?.["status"], "warn");
    assert.equal(sessions?.["detail"], "0 threads, 0 messages indexed");
  });

  test("reports ok when messages are within 48h", async () => {
    const workspace = makeWorkspace();
    await captureSetup(setupCommand(["--client", "t3", "--skip-ollama"]), workspace);
    const db = new DatabaseSync(path.join(workspace.dataDir, "memory.db"));
    try {
      db.prepare(
        "INSERT INTO messages (thread_id, project_id, title, position, role, text, created_at, content_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("t1", "p1", "Title", 0, "user", "hello", "2026-12-20T12:00:00.000Z", "sha1");
      db.prepare(
        "INSERT INTO messages (thread_id, project_id, title, position, role, text, created_at, content_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("t2", "p1", "Title 2", 0, "assistant", "world", "2026-12-21T00:00:00.000Z", "sha2");
    } finally {
      db.close();
    }
    const result = await captureDoctor(
      doctorCommand(["--json", "--skip-ollama"]),
      { env: workspace.env, now: () => new Date("2026-12-21T12:00:00.000Z") },
    );
    assert.equal(result.code, 0);
    const sessions = checksByName(parseJson(result.stdout)).get("sessions");
    assert.equal(sessions?.["status"], "ok");
    assert.equal(
      sessions?.["detail"],
      "2 threads, 2 messages indexed; latest message 2026-12-21T00:00:00.000Z",
    );
  });

  test("warns when latest message is older than 48h", async () => {
    const workspace = makeWorkspace();
    await captureSetup(setupCommand(["--client", "t3", "--skip-ollama"]), workspace);
    const db = new DatabaseSync(path.join(workspace.dataDir, "memory.db"));
    try {
      db.prepare(
        "INSERT INTO messages (thread_id, project_id, title, position, role, text, created_at, content_sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run("t1", "p1", "Old", 0, "user", "old message", "2026-12-18T11:59:59.000Z", "sha1");
    } finally {
      db.close();
    }
    const result = await captureDoctor(
      doctorCommand(["--json", "--skip-ollama"]),
      { env: workspace.env, now: () => new Date("2026-12-21T12:00:00.000Z") },
    );
    assert.equal(result.code, 0);
    const sessions = checksByName(parseJson(result.stdout)).get("sessions");
    assert.equal(sessions?.["status"], "warn");
    assert.match(String(sessions?.["detail"]), /older than 48h/);
  });
});

describe("cli subprocess", () => {
  function runDist(args: readonly string[], env: NodeJS.ProcessEnv): CapturedRun & { status: number | null } {
    const result = spawnSync(process.execPath, [distEntry, ...args], {
      encoding: "utf8",
      env,
    });
    return {
      code: result.status ?? 1,
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
    };
  }

  test("prints version and help", { skip: !distReady }, () => {
    const version = runDist(["--version"], process.env);
    assert.equal(version.code, 0);
    assert.equal(version.stdout, `${readPackageVersion()}\n`);

    const help = runDist(["--help"], process.env);
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Usage:/);
    assert.match(help.stdout, /setup/);

    const setupHelp = runDist(["setup", "--help"], process.env);
    assert.equal(setupHelp.code, 0);
    assert.match(setupHelp.stdout, /--client/);
  });

  test("runs setup dry run and doctor against temp directories", { skip: !distReady }, () => {
    const workspace = makeWorkspace();
    const setup = runDist(
      ["setup", "--client", "t3", "--dry-run", "--json", "--skip-ollama"],
      { ...process.env, ...workspace.env },
    );
    assert.equal(setup.code, 0);
    assert.equal(parseJson(setup.stdout)["dryRun"], true);
    assert.equal(fs.existsSync(workspace.dataDir), false);

    const setupPlain = runDist(
      ["setup", "--client", "t3", "--skip-ollama"],
      { ...process.env, ...workspace.env },
    );
    assert.equal(setupPlain.code, 0);

    const doctor = runDist(
      ["doctor", "--skip-ollama", "--json"],
      { ...process.env, ...workspace.env },
    );
    assert.equal(doctor.code, 0);
    const report = parseJson(doctor.stdout);
    assert.equal(report["ok"], true);
  });

  test("rejects an unknown flag with a hint", { skip: !distReady }, () => {
    const result = runDist(["--nope"], process.env);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Unknown option: --nope/);
    assert.match(result.stderr, /Run "caduceus-mcp --help" for usage\./);
  });
});

describe("runCli directly", () => {
  test("keeps serve as the default with no arguments", async () => {
    const command = parseCliArgs([]);
    assert.equal(command.kind, "serve");
  });

  test("prints help for each topic", async () => {
    const original = process.stdout.write;
    const chunks: string[] = [];
    process.stdout.write = ((chunk: string | Uint8Array) => {
      chunks.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const code = await runCli(["help", "doctor"]);
      assert.equal(code, 0);
    } finally {
      process.stdout.write = original;
    }
    assert.match(chunks.join(""), /Exit codes:/);
  });
});
