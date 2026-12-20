import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import { loadConfig } from "../src/domain/config.ts";
import type { CaduceusConfig, SessionMessage } from "../src/domain/types.ts";
import type { QueryEmbeddingProvider } from "../src/embeddings/provider.ts";
import { formatHelpText, parseCliArgs, runCli } from "../src/index.ts";
import {
  createCaduceusDependencies,
  createCaduceusServer,
  readPackageVersion,
} from "../src/mcp/server.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "caduceus-mcp-server-"));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(): CaduceusConfig {
  const root = makeTempDir();
  return {
    dataDir: path.join(root, "data"),
    skillsDir: path.join(root, "skills"),
    ollamaUrl: "http://127.0.0.1:11434",
    embedModel: "stub-embed",
    charLimits: {
      globalMemory: 2200,
      globalUser: 1375,
      projectMemory: 2200,
    },
  };
}

function vectorFor(text: string): Float32Array {
  const lower = text.toLowerCase();
  return Float32Array.from([
    lower.includes("alpha") ? 1 : 0,
    lower.includes("beta") ? 1 : 0,
    lower.includes("gamma") ? 1 : 0,
  ]);
}

function makeStubProvider(): QueryEmbeddingProvider {
  return {
    model: "stub-embed",
    async isAvailable() {
      return true;
    },
    async embed(texts) {
      return texts.map((text) => vectorFor(text));
    },
    async embedQuery(text) {
      return vectorFor(text);
    },
  };
}

function makeBrokenProvider(): QueryEmbeddingProvider {
  return {
    model: "stub-embed",
    async isAvailable() {
      return false;
    },
    async embed() {
      throw new Error("embedding backend unavailable");
    },
    async embedQuery() {
      throw new Error("embedding backend unavailable");
    },
  };
}

type Harness = {
  client: Client;
  deps: ReturnType<typeof createCaduceusDependencies>;
  close: () => Promise<void>;
};

async function startServer(
  provider: QueryEmbeddingProvider = makeStubProvider(),
): Promise<Harness> {
  const deps = createCaduceusDependencies(makeConfig(), provider);
  const server = createCaduceusServer(deps);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "caduceus-test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return {
    client,
    deps,
    close: async () => {
      await client.close();
      await server.close();
      deps.db.close();
    },
  };
}

type ToolOutcome = {
  isError: boolean;
  payload: Record<string, unknown>;
  text: string;
};

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolOutcome> {
  const result = await client.callTool({ name, arguments: args });
  const blocks = result.content as { type: string; text?: string }[];
  const text = blocks[0]?.text ?? "";
  let payload: Record<string, unknown> = {};
  if (text.length > 0) {
    try {
      payload = JSON.parse(text) as Record<string, unknown>;
    } catch {
      payload = {};
    }
  }
  return { isError: result.isError === true, payload, text };
}

function sessionMessages(): SessionMessage[] {
  const texts = [
    "We discussed alpha release planning",
    "The beta branch needs a review",
    "Gamma metrics look stable",
    "Alpha rollout begins next week",
    "Beta rollback plan is documented",
    "Gamma dashboards were updated",
  ];
  return texts.map((text, position) => ({
    threadId: "thread-1",
    projectId: "demo-proj",
    title: "Release planning",
    position,
    role: position % 2 === 0 ? "user" : "assistant",
    text,
    createdAt: `2026-01-0${position + 1}T00:00:00.000Z`,
  }));
}

function skillContent(name: string, description: string): string {
  return [
    "---",
    `name: ${name}`,
    `description: ${description}`,
    "---",
    "",
    `# ${name}`,
    "",
    "Use this skill.",
    "",
  ].join("\n");
}

async function capture(
  run: () => Promise<number>,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const originalOut = process.stdout.write;
  const originalErr = process.stderr.write;
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrChunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    const code = await run();
    return { code, stdout: stdoutChunks.join(""), stderr: stderrChunks.join("") };
  } finally {
    process.stdout.write = originalOut;
    process.stderr.write = originalErr;
  }
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("mcp server tools", () => {
  test("tools/list exposes all five tools", async () => {
    const harness = await startServer();
    try {
      const { tools } = await harness.client.listTools();
      const names = tools.map((tool) => tool.name).sort();
      assert.deepEqual(names, [
        "memory_mutate",
        "memory_read",
        "session_ingest",
        "session_search",
        "skill_manage",
      ]);
      for (const tool of tools) {
        assert.ok(tool.description !== undefined && tool.description.length > 0);
      }
    } finally {
      await harness.close();
    }
  });

  test("memory_mutate and memory_read round-trip", async () => {
    const harness = await startServer();
    try {
      const add = await callTool(harness.client, "memory_mutate", {
        action: "add",
        scope: "global-memory",
        text: "Prefer pnpm over npm.",
      });
      assert.equal(add.isError, false);
      assert.equal(add.payload["ok"], true);
      assert.equal(add.payload["charsUsed"], 21);

      const read = await callTool(harness.client, "memory_read", { scope: "global-memory" });
      assert.equal(read.isError, false);
      const scopes = read.payload["scopes"] as { scope: string; content: string }[];
      assert.equal(scopes.length, 1);
      assert.equal(scopes[0]?.scope, "global-memory");
      assert.equal(scopes[0]?.content, "Prefer pnpm over npm.");

      const all = await callTool(harness.client, "memory_read", { scope: "all" });
      assert.equal(all.isError, false);
      const allScopes = all.payload["scopes"] as { scope: string }[];
      assert.deepEqual(
        allScopes.map((entry) => entry.scope),
        ["global-memory", "global-user"],
      );

      const project = await callTool(harness.client, "memory_read", {
        scope: "all",
        projectId: "demo-proj",
      });
      const projectScopes = project.payload["scopes"] as { scope: string }[];
      assert.deepEqual(
        projectScopes.map((entry) => entry.scope),
        ["global-memory", "global-user", "project-memory"],
      );
    } finally {
      await harness.close();
    }
  });

  test("memory_mutate returns capacity and conflict errors", async () => {
    const harness = await startServer();
    try {
      const oversized = await callTool(harness.client, "memory_mutate", {
        action: "add",
        scope: "global-memory",
        text: "x".repeat(3000),
      });
      assert.equal(oversized.isError, true);
      assert.equal(oversized.payload["ok"], false);
      assert.equal(oversized.payload["code"], "CAPACITY_EXCEEDED");

      const added = await callTool(harness.client, "memory_mutate", {
        action: "add",
        scope: "global-user",
        text: "Name: Rem",
      });
      assert.equal(added.isError, false);

      const conflict = await callTool(harness.client, "memory_mutate", {
        action: "add",
        scope: "global-user",
        text: "Name: Other",
        expectedSha256: "0".repeat(64),
      });
      assert.equal(conflict.isError, true);
      assert.equal(conflict.payload["code"], "CONFLICT");
    } finally {
      await harness.close();
    }
  });

  test("memory_mutate rejects invalid input at the boundary", async () => {
    const harness = await startServer();
    try {
      const missingProject = await callTool(harness.client, "memory_mutate", {
        action: "add",
        scope: "project-memory",
        text: "note",
      });
      assert.equal(missingProject.isError, true);
      assert.equal(missingProject.payload["code"], "VALIDATION_ERROR");

      const missingText = await callTool(harness.client, "memory_mutate", {
        action: "add",
        scope: "global-memory",
      });
      assert.equal(missingText.isError, true);
      assert.equal(missingText.payload["code"], "VALIDATION_ERROR");

      const missingReplacement = await callTool(harness.client, "memory_mutate", {
        action: "replace",
        scope: "global-memory",
        oldText: "a",
      });
      assert.equal(missingReplacement.isError, true);
      assert.equal(missingReplacement.payload["code"], "VALIDATION_ERROR");

      const badProject = await callTool(harness.client, "memory_read", {
        scope: "project-memory",
        projectId: "../escape",
      });
      assert.equal(badProject.isError, true);
      assert.equal(badProject.payload["code"], "INVALID_INPUT");
    } finally {
      await harness.close();
    }
  });

  test("session_ingest and session_search work over fts and windows", async () => {
    const harness = await startServer();
    try {
      const ingest = await callTool(harness.client, "session_ingest", {
        messages: sessionMessages(),
        embed: false,
      });
      assert.equal(ingest.isError, false);
      assert.equal(ingest.payload["ingested"], 6);
      assert.equal(ingest.payload["inserted"], 6);

      const reingest = await callTool(harness.client, "session_ingest", {
        messages: sessionMessages(),
        embed: false,
      });
      assert.equal(reingest.payload["unchanged"], 6);

      const fts = await callTool(harness.client, "session_search", {
        query: "alpha",
        mode: "fts",
      });
      assert.equal(fts.isError, false);
      assert.equal(fts.payload["modeUsed"], "fts");
      assert.equal(fts.payload["degradedToFts"], false);
      const hits = fts.payload["hits"] as { text: string; position: number }[];
      assert.ok(hits.length >= 2);
      assert.match(hits[0]?.text ?? "", /alpha/i);

      const window = await callTool(harness.client, "session_search", {
        threadId: "thread-1",
        aroundPosition: 2,
        windowSize: 2,
      });
      assert.equal(window.isError, false);
      const windowHits = window.payload["hits"] as { position: number }[];
      assert.deepEqual(
        windowHits.map((hit) => hit.position),
        [0, 1, 2, 3, 4],
      );

      const emptyQuery = await callTool(harness.client, "session_search", { query: "   " });
      assert.equal(emptyQuery.isError, true);
      assert.equal(emptyQuery.payload["code"], "VALIDATION_ERROR");
    } finally {
      await harness.close();
    }
  });

  test("session_search uses hybrid mode with embeddings", async () => {
    const harness = await startServer();
    try {
      const ingest = await callTool(harness.client, "session_ingest", {
        messages: sessionMessages(),
        embed: true,
      });
      assert.equal(ingest.isError, false);
      assert.equal(ingest.payload["embedded"], 6);
      assert.equal(ingest.payload["embeddingDegraded"], false);

      const hybrid = await callTool(harness.client, "session_search", {
        query: "alpha",
        mode: "hybrid",
      });
      assert.equal(hybrid.isError, false);
      assert.equal(hybrid.payload["modeUsed"], "hybrid");
      assert.equal(hybrid.payload["degradedToFts"], false);
      const hits = hybrid.payload["hits"] as { text: string }[];
      assert.ok(hits.length >= 1);
    } finally {
      await harness.close();
    }
  });

  test("session_search falls back to fts when embeddings fail", async () => {
    const harness = await startServer(makeBrokenProvider());
    try {
      const ingest = await callTool(harness.client, "session_ingest", {
        messages: sessionMessages(),
        embed: false,
      });
      assert.equal(ingest.isError, false);

      const hybrid = await callTool(harness.client, "session_search", {
        query: "beta",
        mode: "hybrid",
      });
      assert.equal(hybrid.isError, false);
      assert.equal(hybrid.payload["modeUsed"], "fts");
      assert.equal(hybrid.payload["degradedToFts"], true);
      const hits = hybrid.payload["hits"] as { text: string }[];
      assert.ok(hits.length >= 1);
    } finally {
      await harness.close();
    }
  });

  test("session_ingest rejects an empty message list", async () => {
    const harness = await startServer();
    try {
      const result = await callTool(harness.client, "session_ingest", { messages: [] });
      assert.equal(result.isError, true);
    } finally {
      await harness.close();
    }
  });

  test("skill_manage covers the full lifecycle", async () => {
    const harness = await startServer();
    try {
      const created = await callTool(harness.client, "skill_manage", {
        action: "create",
        name: "demo-skill",
        content: skillContent("demo-skill", "Demo skill for tests"),
      });
      assert.equal(created.isError, false);
      assert.equal(created.payload["ok"], true);

      const read = await callTool(harness.client, "skill_manage", {
        action: "read",
        name: "demo-skill",
      });
      assert.equal(read.isError, false);
      const readSkill = read.payload["skill"] as { content: string; description: string };
      assert.equal(readSkill.description, "Demo skill for tests");
      assert.match(readSkill.content, /Use this skill\./);

      const patched = await callTool(harness.client, "skill_manage", {
        action: "patch",
        name: "demo-skill",
        oldText: "Use this skill.",
        newText: "Use this skill carefully.",
      });
      assert.equal(patched.isError, false);
      const patchedSkill = patched.payload["skill"] as { content: string };
      assert.match(patchedSkill.content, /Use this skill carefully\./);

      const used = await callTool(harness.client, "skill_manage", {
        action: "record_use",
        name: "demo-skill",
      });
      assert.equal(used.isError, false);
      assert.equal(used.payload["useCount"], 1);

      const listed = await callTool(harness.client, "skill_manage", {
        action: "list",
        staleDays: 14,
      });
      assert.equal(listed.isError, false);
      const skills = listed.payload["skills"] as {
        name: string;
        useCount: number;
        isStale: boolean;
      }[];
      assert.equal(skills.length, 1);
      assert.equal(skills[0]?.name, "demo-skill");
      assert.equal(skills[0]?.useCount, 1);
      assert.equal(skills[0]?.isStale, false);

      const deleted = await callTool(harness.client, "skill_manage", {
        action: "delete",
        name: "demo-skill",
      });
      assert.equal(deleted.isError, false);
      assert.equal(deleted.payload["deleted"], true);

      const empty = await callTool(harness.client, "skill_manage", { action: "list" });
      const emptySkills = empty.payload["skills"] as unknown[];
      assert.deepEqual(emptySkills, []);
    } finally {
      await harness.close();
    }
  });

  test("skill_manage read leaves usage unchanged by default and records when recordUse is true", async () => {
    const harness = await startServer();
    try {
      await callTool(harness.client, "skill_manage", {
        action: "create",
        name: "tracked-skill",
        content: skillContent("tracked-skill", "Tracked skill for read usage tests"),
      });

      const pureRead = await callTool(harness.client, "skill_manage", {
        action: "read",
        name: "tracked-skill",
      });
      assert.equal(pureRead.isError, false);
      const pureSkill = pureRead.payload["skill"] as {
        name: string;
        useCount: number;
        lastUsedAt: string | null;
      };
      assert.equal(pureSkill.name, "tracked-skill");
      assert.equal(pureSkill.useCount, 0);
      assert.equal(pureSkill.lastUsedAt, null);

      const usedAt = "2026-03-01T12:00:00.000Z";
      const recordedRead = await callTool(harness.client, "skill_manage", {
        action: "read",
        name: "tracked-skill",
        recordUse: true,
        usedAt,
      });
      assert.equal(recordedRead.isError, false);
      const recordedSkill = recordedRead.payload["skill"] as {
        name: string;
        useCount: number;
        lastUsedAt: string | null;
      };
      assert.equal(recordedSkill.name, "tracked-skill");
      assert.equal(recordedSkill.useCount, 1);
      assert.equal(recordedSkill.lastUsedAt, usedAt);

      const listed = await callTool(harness.client, "skill_manage", { action: "list" });
      assert.equal(listed.isError, false);
      const skills = listed.payload["skills"] as {
        name: string;
        useCount: number;
        lastUsedAt: string | null;
      }[];
      assert.equal(skills.length, 1);
      assert.equal(skills[0]?.useCount, 1);
      assert.equal(skills[0]?.lastUsedAt, usedAt);

      const subsequentRead = await callTool(harness.client, "skill_manage", {
        action: "read",
        name: "tracked-skill",
      });
      assert.equal(subsequentRead.isError, false);
      const subsequentSkill = subsequentRead.payload["skill"] as {
        useCount: number;
        lastUsedAt: string | null;
      };
      assert.equal(subsequentSkill.useCount, 1);
      assert.equal(subsequentSkill.lastUsedAt, usedAt);
    } finally {
      await harness.close();
    }
  });

  test("skill_manage rejects path traversal and invalid input", async () => {
    const harness = await startServer();
    try {
      const traversal = await callTool(harness.client, "skill_manage", {
        action: "read",
        name: "../escape",
      });
      assert.equal(traversal.isError, true);
      assert.equal(traversal.payload["ok"], false);
      assert.equal(traversal.payload["code"], "PATH_TRAVERSAL");

      const missingContent = await callTool(harness.client, "skill_manage", {
        action: "create",
        name: "missing-content",
      });
      assert.equal(missingContent.isError, true);
      assert.equal(missingContent.payload["code"], "VALIDATION_ERROR");

      const missingName = await callTool(harness.client, "skill_manage", {
        action: "read",
      });
      assert.equal(missingName.isError, true);
      assert.equal(missingName.payload["code"], "VALIDATION_ERROR");
    } finally {
      await harness.close();
    }
  });
});

describe("mcp server resources", () => {
  test("resources/read returns global, user, and project memory", async () => {
    const harness = await startServer();
    try {
      await callTool(harness.client, "memory_mutate", {
        action: "add",
        scope: "global-memory",
        text: "Global fact.",
      });
      await callTool(harness.client, "memory_mutate", {
        action: "add",
        scope: "global-user",
        text: "User fact.",
      });
      await callTool(harness.client, "memory_mutate", {
        action: "add",
        scope: "project-memory",
        projectId: "demo-proj",
        text: "Project fact.",
      });

      const global = await harness.client.readResource({ uri: "memory://global/memory" });
      assert.equal(global.contents.length, 1);
      assert.equal(global.contents[0]?.mimeType, "text/markdown");
      assert.equal(global.contents[0]?.text, "Global fact.");

      const user = await harness.client.readResource({ uri: "memory://global/user" });
      assert.equal(user.contents[0]?.text, "User fact.");

      const project = await harness.client.readResource({
        uri: "memory://project/demo-proj/memory",
      });
      assert.equal(project.contents[0]?.text, "Project fact.");
    } finally {
      await harness.close();
    }
  });

  test("resources/list discovers project memory entries", async () => {
    const harness = await startServer();
    try {
      await callTool(harness.client, "memory_mutate", {
        action: "add",
        scope: "project-memory",
        projectId: "zeta-repo",
        text: "Zeta note.",
      });
      await callTool(harness.client, "memory_mutate", {
        action: "add",
        scope: "project-memory",
        projectId: "alpha-repo",
        text: "Alpha note.",
      });

      const { resources } = await harness.client.listResources();
      const projectResources = resources.filter((resource) =>
        resource.uri.startsWith("memory://project/"),
      );
      assert.deepEqual(projectResources, [
        {
          uri: "memory://project/alpha-repo/memory",
          name: "project-memory:alpha-repo",
          title: "Project memory (alpha-repo)",
          description: "Bounded MEMORY.md for project alpha-repo.",
          mimeType: "text/markdown",
        },
        {
          uri: "memory://project/zeta-repo/memory",
          name: "project-memory:zeta-repo",
          title: "Project memory (zeta-repo)",
          description: "Bounded MEMORY.md for project zeta-repo.",
          mimeType: "text/markdown",
        },
      ]);
    } finally {
      await harness.close();
    }
  });
});

describe("cli", () => {
  test("parseCliArgs resolves every top-level form", () => {
    assert.deepEqual(parseCliArgs([]), { kind: "serve" });
    assert.deepEqual(parseCliArgs(["--version"]), { kind: "version" });
    assert.deepEqual(parseCliArgs(["-v"]), { kind: "version" });
    assert.deepEqual(parseCliArgs(["--help"]), { kind: "help", topic: "root" });
    assert.deepEqual(parseCliArgs(["-h"]), { kind: "help", topic: "root" });
    assert.deepEqual(parseCliArgs(["help"]), { kind: "help", topic: "root" });
    assert.deepEqual(parseCliArgs(["help", "setup"]), { kind: "help", topic: "setup" });
    const unknown = parseCliArgs(["--bogus"]);
    assert.equal(unknown.kind, "error");
  });

  test("runCli prints the package version without reading config", async () => {
    const result = await capture(() =>
      runCli(["--version"], { CADUCEUS_OLLAMA_URL: "not-a-url" }),
    );
    assert.equal(result.code, 0);
    assert.equal(result.stdout, `${readPackageVersion()}\n`);
    assert.equal(result.stderr, "");
  });

  test("runCli prints root help text", async () => {
    const result = await capture(() => runCli(["--help"]));
    assert.equal(result.code, 0);
    assert.equal(result.stdout, formatHelpText(readPackageVersion()));
    assert.match(result.stdout, /Usage:/);
    assert.match(result.stdout, /setup/);
    assert.match(result.stdout, /doctor/);
  });

  test("runCli rejects unknown flags with an actionable hint", async () => {
    const result = await capture(() => runCli(["--nope"]));
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Unknown option: --nope/);
    assert.match(result.stderr, /caduceus-mcp --help/);
  });

  test("formatHelpText lists all five tools in serve help", () => {
    const text = formatHelpText("9.9.9", "serve");
    for (const tool of [
      "memory_read",
      "memory_mutate",
      "session_ingest",
      "session_search",
      "skill_manage",
    ]) {
      assert.match(text, new RegExp(tool));
    }
    assert.match(text, /CADUCEUS_DATA_DIR/);
  });
});

describe("config boundary", () => {
  test("loadConfig stays compatible with server wiring", () => {
    const config = loadConfig({
      CADUCEUS_DATA_DIR: "/tmp/caduceus-data",
      CADUCEUS_SKILLS_DIR: "/tmp/caduceus-skills",
      CADUCEUS_OLLAMA_URL: "http://127.0.0.1:11434",
      CADUCEUS_EMBED_MODEL: "qwen3-embedding:0.6b",
    });
    assert.equal(config.dataDir, path.resolve("/tmp/caduceus-data"));
    assert.equal(config.skillsDir, path.resolve("/tmp/caduceus-skills"));
    assert.equal(config.embedModel, "qwen3-embedding:0.6b");
  });
});
