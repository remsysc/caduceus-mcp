import assert from "node:assert/strict";
import http from "node:http";
import { describe, test } from "node:test";

import type { SessionMessage } from "../src/domain/types.ts";
import {
  DEFAULT_OLLAMA_TIMEOUT_MS,
  OllamaEmbeddingProvider,
  QWEN3_QUERY_INSTRUCTION,
  formatOllamaQueryInput,
} from "../src/embeddings/ollama.ts";
import { openDatabase } from "../src/storage/db.ts";
import { SessionIndex } from "../src/storage/session-index.ts";

type MockModel = { name?: string; model?: string };

type MockState = {
  mode: "ok" | "status500" | "hang";
  tagsStatus: number;
  models: MockModel[];
  requests: { path: string; body: unknown }[];
  embed: (text: string) => number[];
};

type MockServer = {
  url: string;
  state: MockState;
  close: () => Promise<void>;
};

function semanticEmbed(text: string): number[] {
  const lowered = text.toLowerCase();
  if (lowered.includes("kitten") || lowered.includes("feline") || lowered.includes("cat")) {
    return [1, 0, 0, 0];
  }
  if (
    lowered.includes("deploy") ||
    lowered.includes("database") ||
    lowered.includes("migration")
  ) {
    return [0, 1, 0, 0];
  }
  return [0, 0, 1, 0];
}

async function startMockServer(): Promise<MockServer> {
  const state: MockState = {
    mode: "ok",
    tagsStatus: 200,
    models: [{ name: "qwen3-embedding:0.6b" }],
    requests: [],
    embed: semanticEmbed,
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let parsed: unknown = undefined;
      if (raw.length > 0) {
        try {
          parsed = JSON.parse(raw);
        } catch {
          parsed = undefined;
        }
      }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      state.requests.push({ path: pathname, body: parsed });
      if (pathname === "/api/tags") {
        res.statusCode = state.tagsStatus;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ models: state.models }));
        return;
      }
      if (pathname === "/api/embed") {
        if (state.mode === "hang") {
          return;
        }
        if (state.mode === "status500") {
          res.statusCode = 500;
          res.end("embedding backend failed");
          return;
        }
        const body = parsed as { input?: unknown } | undefined;
        const inputs = Array.isArray(body?.input) ? body.input : [];
        const embeddings = inputs.map((input) => state.embed(String(input)));
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ embeddings }));
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("mock server did not bind to a TCP port");
  }
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    state,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

function makeMessage(overrides: Partial<SessionMessage> = {}): SessionMessage {
  return {
    threadId: "thread-a",
    projectId: "project-1",
    title: "Session",
    position: 0,
    role: "user",
    text: "hello",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("OllamaEmbeddingProvider", () => {
  test("sends Qwen3 query instruction only for embedQuery", async () => {
    const server = await startMockServer();
    try {
      assert.equal(DEFAULT_OLLAMA_TIMEOUT_MS, 3000);
      assert.equal(
        formatOllamaQueryInput("qwen3-embedding:0.6b", "hello"),
        `${QWEN3_QUERY_INSTRUCTION}hello`,
      );
      assert.equal(formatOllamaQueryInput("nomic-embed-text", "hello"), "hello");
      const provider = new OllamaEmbeddingProvider({
        baseUrl: server.url,
        model: "qwen3-embedding:0.6b",
      });
      const queryVector = await provider.embedQuery("feline companion");
      assert.equal(queryVector.length, 4);
      await provider.embed(["kitten purrs softly", "database migration"]);
      const embedRequests = server.state.requests.filter((request) => request.path === "/api/embed");
      assert.equal(embedRequests.length, 2);
      const queryBody = embedRequests[0]?.body as { model: string; input: string[] };
      assert.equal(queryBody.model, "qwen3-embedding:0.6b");
      assert.deepEqual(queryBody.input, [`${QWEN3_QUERY_INSTRUCTION}feline companion`]);
      const documentBody = embedRequests[1]?.body as { model: string; input: string[] };
      assert.deepEqual(documentBody.input, ["kitten purrs softly", "database migration"]);
      assert.equal(documentBody.input.some((text) => text.includes("Instruct:")), false);
    } finally {
      await server.close();
    }
  });

  test("isAvailable matches model names with :latest normalization and handles failures", async () => {
    const server = await startMockServer();
    try {
      const provider = new OllamaEmbeddingProvider({
        baseUrl: server.url,
        model: "qwen3-embedding:0.6b",
      });
      server.state.models = [{ name: "qwen3-embedding:0.6b" }];
      assert.equal(await provider.isAvailable(), true);
      server.state.models = [{ model: "qwen3-embedding:0.6b:latest" }];
      assert.equal(await provider.isAvailable(), true);
      server.state.models = [{ name: "nomic-embed-text:latest" }];
      assert.equal(await provider.isAvailable(), false);
      server.state.tagsStatus = 500;
      assert.equal(await provider.isAvailable(), false);
    } finally {
      await server.close();
    }
    const unreachable = new OllamaEmbeddingProvider({
      baseUrl: "http://127.0.0.1:1",
      model: "qwen3-embedding:0.6b",
      timeoutMs: 100,
    });
    assert.equal(await unreachable.isAvailable(), false);
  });

  test("falls back to FTS5 on timeout and HTTP 500 without uncaught errors", async () => {
    const server = await startMockServer();
    try {
      const db = openDatabase(":memory:");
      const messages = [
        makeMessage({ position: 0, text: "kitten purrs on the windowsill" }),
        makeMessage({ position: 1, role: "assistant", text: "deploy the database migration" }),
      ];
      const provider = new OllamaEmbeddingProvider({
        baseUrl: server.url,
        model: "qwen3-embedding:0.6b",
        timeoutMs: 50,
      });
      const index = new SessionIndex(db, provider);
      index.ingest(messages);
      server.state.mode = "hang";
      const timedOutHybrid = await index.searchAsync({
        query: "kitten",
        mode: "hybrid",
        limit: 10,
      });
      assert.equal(timedOutHybrid.modeUsed, "fts");
      assert.equal(timedOutHybrid.degradedToFts, true);
      assert.equal(timedOutHybrid.hits.length, 1);
      assert.equal(timedOutHybrid.hits[0]?.position, 0);
      const timedOutSemantic = await index.searchAsync({
        query: "kitten",
        mode: "semantic",
        limit: 10,
      });
      assert.equal(timedOutSemantic.modeUsed, "fts");
      assert.equal(timedOutSemantic.degradedToFts, true);
      assert.equal(timedOutSemantic.hits.length, 1);
      server.state.mode = "status500";
      const failedHybrid = await index.searchAsync({
        query: "database",
        mode: "hybrid",
        limit: 10,
      });
      assert.equal(failedHybrid.modeUsed, "fts");
      assert.equal(failedHybrid.degradedToFts, true);
      assert.equal(failedHybrid.hits.length, 1);
      assert.equal(failedHybrid.hits[0]?.position, 1);
      const noProvider = new SessionIndex(db);
      const degraded = await noProvider.searchAsync({
        query: "kitten",
        mode: "hybrid",
        limit: 10,
      });
      assert.equal(degraded.modeUsed, "fts");
      assert.equal(degraded.degradedToFts, true);
      assert.equal(degraded.hits.length, 1);
      db.close();
    } finally {
      await server.close();
    }
  });

  test("content-hash cache skips unchanged messages and re-embeds changed text", async () => {
    const db = openDatabase(":memory:");
    const calls: string[][] = [];
    const provider = {
      model: "qwen3-embedding:0.6b",
      async isAvailable() {
        return true;
      },
      async embed(texts: readonly string[]) {
        calls.push([...texts]);
        return texts.map((text) => Float32Array.from(semanticEmbed(text)));
      },
    };
    const index = new SessionIndex(db, provider);
    const messages = [
      makeMessage({ position: 0, text: "kitten purrs" }),
      makeMessage({ position: 1, role: "assistant", text: "database migration" }),
    ];
    const first = await index.ingestWithEmbeddings(messages);
    assert.equal(first.embedded, 2);
    assert.equal(first.embeddingsSkipped, 0);
    assert.equal(first.embeddingDegraded, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.length, 2);
    const second = await index.ingestWithEmbeddings(messages);
    assert.equal(second.embedded, 0);
    assert.equal(second.embeddingsSkipped, 2);
    assert.equal(second.embeddingDegraded, false);
    assert.equal(calls.length, 1);
    const changed = makeMessage({ position: 0, text: "feline companion naps" });
    const third = await index.ingestWithEmbeddings([changed]);
    assert.equal(third.ingested, 1);
    assert.equal(third.updated, 1);
    assert.equal(third.embedded, 1);
    assert.equal(third.embeddingsSkipped, 0);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1], ["feline companion naps"]);
    db.close();
  });

  test("synonym query ranks the semantic match first in hybrid and semantic modes", async () => {
    const server = await startMockServer();
    try {
      const db = openDatabase(":memory:");
      const provider = new OllamaEmbeddingProvider({
        baseUrl: server.url,
        model: "qwen3-embedding:0.6b",
      });
      const index = new SessionIndex(db, provider);
      const messages = [
        makeMessage({ position: 0, text: "The kitten purrs softly on the windowsill" }),
        makeMessage({
          position: 1,
          role: "assistant",
          text: "Deploy the database migration to production",
        }),
        makeMessage({
          position: 2,
          text: "The kitten naps in the afternoon sun",
          createdAt: "2026-01-01T00:00:02.000Z",
        }),
      ];
      const ingest = await index.ingestWithEmbeddings(messages);
      assert.equal(ingest.embedded, 3);
      assert.equal(ingest.embeddingDegraded, false);
      server.state.requests.length = 0;
      const hybrid = await index.searchAsync({
        query: "feline companion",
        mode: "hybrid",
        limit: 5,
      });
      assert.equal(hybrid.modeUsed, "hybrid");
      assert.equal(hybrid.degradedToFts, false);
      assert.equal(hybrid.hits.length, 3);
      assert.equal(hybrid.hits[0]?.position, 0);
      const embedRequests = server.state.requests.filter((request) => request.path === "/api/embed");
      assert.equal(embedRequests.length, 1);
      const queryBody = embedRequests[0]?.body as { input: string[] };
      assert.deepEqual(queryBody.input, [`${QWEN3_QUERY_INSTRUCTION}feline companion`]);
      server.state.requests.length = 0;
      const semantic = await index.searchAsync({
        query: "feline companion",
        mode: "semantic",
        limit: 5,
      });
      assert.equal(semantic.modeUsed, "semantic");
      assert.equal(semantic.degradedToFts, false);
      assert.equal(semantic.hits[0]?.position, 0);
      assert.equal(semantic.hits[1]?.position, 2);
      const semanticRequests = server.state.requests.filter(
        (request) => request.path === "/api/embed",
      );
      assert.equal(semanticRequests.length, 1);
      const semanticBody = semanticRequests[0]?.body as { input: string[] };
      assert.equal(semanticBody.input.length, 1);
      db.close();
    } finally {
      await server.close();
    }
  });
});
