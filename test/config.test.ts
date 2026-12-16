import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";

import { ConfigError, DEFAULT_CHAR_LIMITS, loadConfig } from "../src/domain/config.ts";

const home = os.homedir();

function expectConfigError(env: NodeJS.ProcessEnv): void {
  assert.throws(
    () => loadConfig(env),
    (error: unknown) => error instanceof ConfigError,
  );
}

describe("loadConfig defaults", () => {
  test("resolves default directories under the home directory", () => {
    const config = loadConfig({});
    assert.equal(config.dataDir, path.join(home, ".caduceus-mcp"));
    assert.equal(config.skillsDir, path.join(home, ".agents", "skills"));
  });

  test("resolves default ollama url and embedding model", () => {
    const config = loadConfig({});
    assert.equal(config.ollamaUrl, "http://127.0.0.1:11434");
    assert.equal(config.embedModel, "qwen3-embedding:0.6b");
  });

  test("resolves default character limits", () => {
    const config = loadConfig({});
    assert.deepEqual(config.charLimits, {
      globalMemory: 2200,
      globalUser: 1375,
      projectMemory: 2200,
    });
    assert.deepEqual(DEFAULT_CHAR_LIMITS, config.charLimits);
  });
});

describe("loadConfig overrides", () => {
  test("expands tilde paths and resolves absolute overrides", () => {
    const config = loadConfig({
      CADUCEUS_DATA_DIR: "~/caduceus-data",
      CADUCEUS_SKILLS_DIR: "/tmp/caduceus-skills/",
    });
    assert.equal(config.dataDir, path.join(home, "caduceus-data"));
    assert.equal(config.skillsDir, path.resolve("/tmp/caduceus-skills"));
  });

  test("expands a bare tilde to the home directory", () => {
    const config = loadConfig({ CADUCEUS_DATA_DIR: "~" });
    assert.equal(config.dataDir, path.resolve(home));
  });

  test("expands Windows backslash tilde paths", () => {
    const config = loadConfig({ CADUCEUS_DATA_DIR: "~\\caduceus-data" });
    assert.equal(config.dataDir, path.join(home, "caduceus-data"));
  });

  test("normalizes trailing slashes on the ollama url", () => {
    const config = loadConfig({ CADUCEUS_OLLAMA_URL: "http://localhost:11434///" });
    assert.equal(config.ollamaUrl, "http://localhost:11434");
  });

  test("keeps a non root path on the ollama url without trailing slash", () => {
    const config = loadConfig({ CADUCEUS_OLLAMA_URL: "https://example.test/ollama/" });
    assert.equal(config.ollamaUrl, "https://example.test/ollama");
  });

  test("trims the embedding model", () => {
    const config = loadConfig({ CADUCEUS_EMBED_MODEL: "  nomic-embed-text  " });
    assert.equal(config.embedModel, "nomic-embed-text");
  });

  test("accepts positive integer character limits", () => {
    const config = loadConfig({
      CADUCEUS_GLOBAL_MEMORY_LIMIT: "5000",
      CADUCEUS_GLOBAL_USER_LIMIT: "1000",
      CADUCEUS_PROJECT_MEMORY_LIMIT: "3000",
    });
    assert.deepEqual(config.charLimits, {
      globalMemory: 5000,
      globalUser: 1000,
      projectMemory: 3000,
    });
  });
});

describe("loadConfig invalid ollama url", () => {
  test("rejects a value that does not parse", () => {
    expectConfigError({ CADUCEUS_OLLAMA_URL: "not-a-url" });
  });

  test("rejects a non http protocol", () => {
    expectConfigError({ CADUCEUS_OLLAMA_URL: "ftp://localhost:11434" });
  });
});

describe("loadConfig empty values", () => {
  test("rejects an empty embedding model", () => {
    expectConfigError({ CADUCEUS_EMBED_MODEL: "" });
  });

  test("rejects a whitespace only embedding model", () => {
    expectConfigError({ CADUCEUS_EMBED_MODEL: "   " });
  });

  test("rejects empty directory overrides", () => {
    expectConfigError({ CADUCEUS_DATA_DIR: "" });
    expectConfigError({ CADUCEUS_DATA_DIR: "   " });
    expectConfigError({ CADUCEUS_SKILLS_DIR: "" });
    expectConfigError({ CADUCEUS_SKILLS_DIR: "   " });
  });
});

describe("loadConfig invalid character limits", () => {
  const invalidValues = ["0", "-10", "12.5", "abc"];
  const limitVars = [
    "CADUCEUS_GLOBAL_MEMORY_LIMIT",
    "CADUCEUS_GLOBAL_USER_LIMIT",
    "CADUCEUS_PROJECT_MEMORY_LIMIT",
  ];

  for (const name of limitVars) {
    for (const value of invalidValues) {
      test(`rejects ${name}=${value}`, () => {
        expectConfigError({ [name]: value });
      });
    }
  }
});
