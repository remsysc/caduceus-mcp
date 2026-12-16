import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { DEFAULT_RRF_K, rankEmbeddingsByCosine, reciprocalRankFusion } from "../domain/hybrid-rank.ts";
import { buildFtsQuery, computeWindowRange } from "../domain/search.ts";
import type {
  SessionMessage,
  SessionMessageRole,
  SessionSearchMode,
  SessionSearchQuery,
} from "../domain/types.ts";
import { decodeFloat32Vector, encodeFloat32Vector } from "../embeddings/provider.ts";
import type { QueryEmbeddingProvider } from "../embeddings/provider.ts";

export type SessionIngestResult = {
  ingested: number;
  inserted: number;
  updated: number;
  unchanged: number;
};

export type SessionEmbedIngestResult = SessionIngestResult & {
  embedded: number;
  embeddingsSkipped: number;
  embeddingDegraded: boolean;
};

export type SessionSearchHit = {
  threadId: string;
  projectId: string;
  title: string;
  position: number;
  role: SessionMessageRole;
  text: string;
  createdAt: string;
  score: number;
};

export type SessionSearchResult = {
  hits: SessionSearchHit[];
  modeUsed: SessionSearchMode;
  degradedToFts: boolean;
  total: number;
};

const SELECT_COLUMNS =
  "thread_id, project_id, title, position, role, text, created_at";

const INSERT_COLUMNS =
  "thread_id, project_id, title, position, role, text, created_at, content_sha256";

const INSERT_PLACEHOLDERS = "?, ?, ?, ?, ?, ?, ?, ?";

const UPSERT_MESSAGE = `INSERT INTO messages (${INSERT_COLUMNS}) VALUES (${INSERT_PLACEHOLDERS}) ON CONFLICT(thread_id, position) DO UPDATE SET project_id = excluded.project_id, title = excluded.title, role = excluded.role, text = excluded.text, created_at = excluded.created_at, content_sha256 = excluded.content_sha256`;

const EMBED_BATCH_SIZE = 32;

function mapRow(row: Record<string, unknown>, score: number): SessionSearchHit {
  return {
    threadId: String(row["thread_id"]),
    projectId: String(row["project_id"]),
    title: String(row["title"]),
    position: Number(row["position"]),
    role: String(row["role"]) as SessionMessageRole,
    text: String(row["text"]),
    createdAt: String(row["created_at"]),
    score,
  };
}

function resolveLimit(limit: number): number {
  if (!Number.isFinite(limit)) {
    return 1;
  }
  return Math.max(1, Math.trunc(limit));
}

function messageKey(threadId: string, position: number): string {
  return `${threadId}\u0000${position}`;
}

export function computeMessageContentSha256(
  message: Pick<SessionMessage, "title" | "role" | "text">,
): string {
  return createHash("sha256")
    .update(`${message.title}\u0000${message.role}\u0000${message.text}`, "utf8")
    .digest("hex");
}

export class SessionIndex {
  readonly db: DatabaseSync;
  readonly embeddingProvider?: QueryEmbeddingProvider;

  constructor(db: DatabaseSync, embeddingProvider?: QueryEmbeddingProvider) {
    this.db = db;
    this.embeddingProvider = embeddingProvider;
  }

  ingest(messages: readonly SessionMessage[]): SessionIngestResult {
    const selectExisting = this.db.prepare(
      "SELECT project_id, created_at, content_sha256 FROM messages WHERE thread_id = ? AND position = ?",
    );
    const insertMessage = this.db.prepare(
      `INSERT INTO messages (${INSERT_COLUMNS}) VALUES (${INSERT_PLACEHOLDERS})`,
    );
    const upsertMessage = this.db.prepare(UPSERT_MESSAGE);
    let inserted = 0;
    let updated = 0;
    let unchanged = 0;
    this.db.exec("BEGIN");
    try {
      for (const message of messages) {
        const sha256 = computeMessageContentSha256(message);
        const existing = selectExisting.get(message.threadId, message.position);
        if (existing === undefined) {
          insertMessage.run(
            message.threadId,
            message.projectId,
            message.title,
            message.position,
            message.role,
            message.text,
            message.createdAt,
            sha256,
          );
          inserted += 1;
          continue;
        }
        const sameSha = String(existing["content_sha256"]) === sha256;
        const sameProject = String(existing["project_id"]) === message.projectId;
        const sameCreatedAt = String(existing["created_at"]) === message.createdAt;
        if (sameSha && sameProject && sameCreatedAt) {
          unchanged += 1;
          continue;
        }
        upsertMessage.run(
          message.threadId,
          message.projectId,
          message.title,
          message.position,
          message.role,
          message.text,
          message.createdAt,
          sha256,
        );
        updated += 1;
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { ingested: messages.length, inserted, updated, unchanged };
  }

  async ingestWithEmbeddings(
    messages: readonly SessionMessage[],
    batchSize = EMBED_BATCH_SIZE,
  ): Promise<SessionEmbedIngestResult> {
    const ingestResult = this.ingest(messages);
    const base: SessionEmbedIngestResult = {
      ...ingestResult,
      embedded: 0,
      embeddingsSkipped: 0,
      embeddingDegraded: false,
    };
    const provider = this.embeddingProvider;
    if (provider === undefined || messages.length === 0) {
      return base;
    }
    const resolveBatchSize = (): number => {
      if (!Number.isFinite(batchSize)) {
        return EMBED_BATCH_SIZE;
      }
      return Math.max(1, Math.trunc(batchSize));
    };
    const effectiveBatchSize = resolveBatchSize();
    const selectCached = this.db.prepare(
      "SELECT 1 AS found FROM message_embeddings WHERE thread_id = ? AND position = ? AND model = ? AND content_sha256 = ?",
    );
    const insertEmbedding = this.db.prepare(
      "INSERT OR REPLACE INTO message_embeddings (thread_id, position, model, content_sha256, dimensions, vector, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const pending: { message: SessionMessage; sha256: string }[] = [];
    const seen = new Set<string>();
    let embedded = 0;
    let embeddingsSkipped = 0;
    for (const message of messages) {
      const sha256 = computeMessageContentSha256(message);
      const cacheKey = `${message.threadId}\u0000${message.position}\u0000${provider.model}\u0000${sha256}`;
      if (seen.has(cacheKey)) {
        embeddingsSkipped += 1;
        continue;
      }
      seen.add(cacheKey);
      const cached = selectCached.get(message.threadId, message.position, provider.model, sha256);
      if (cached !== undefined) {
        embeddingsSkipped += 1;
        continue;
      }
      pending.push({ message, sha256 });
    }
    try {
      for (let offset = 0; offset < pending.length; offset += effectiveBatchSize) {
        const batch = pending.slice(offset, offset + effectiveBatchSize);
        const vectors = await provider.embed(batch.map((item) => item.message.text));
        if (!Array.isArray(vectors) || vectors.length !== batch.length) {
          throw new Error(
            `Embedding provider returned ${Array.isArray(vectors) ? vectors.length : 0} vectors for ${batch.length} inputs`,
          );
        }
        const createdAt = new Date().toISOString();
        this.db.exec("BEGIN");
        try {
          for (let index = 0; index < batch.length; index += 1) {
            const item = batch[index];
            const vector = vectors[index];
            if (item === undefined || vector === undefined) {
              throw new Error("Embedding provider returned an incomplete batch");
            }
            insertEmbedding.run(
              item.message.threadId,
              item.message.position,
              provider.model,
              item.sha256,
              vector.length,
              encodeFloat32Vector(vector),
              createdAt,
            );
            embedded += 1;
          }
          this.db.exec("COMMIT");
        } catch (error) {
          this.db.exec("ROLLBACK");
          throw error;
        }
      }
    } catch {
      return {
        ...ingestResult,
        embedded,
        embeddingsSkipped,
        embeddingDegraded: true,
      };
    }
    return {
      ...ingestResult,
      embedded,
      embeddingsSkipped,
      embeddingDegraded: false,
    };
  }

  search(query: SessionSearchQuery): SessionSearchResult {
    if (query.threadId !== undefined && query.aroundPosition !== undefined) {
      return this.searchWindow(query, query.threadId, query.aroundPosition);
    }
    return this.searchFts(query);
  }

  async searchAsync(query: SessionSearchQuery): Promise<SessionSearchResult> {
    if (query.threadId !== undefined && query.aroundPosition !== undefined) {
      return this.search(query);
    }
    if (query.mode === "fts") {
      return this.search(query);
    }
    const limit = resolveLimit(query.limit);
    const candidatePoolSize = Math.max(limit * 3, 50);
    if (query.query.trim().length === 0) {
      return { hits: [], modeUsed: "fts", degradedToFts: false, total: 0 };
    }
    const ftsHits = this.searchFts(query, candidatePoolSize).hits;
    const provider = this.embeddingProvider;
    if (provider === undefined) {
      const hits = ftsHits.slice(0, limit);
      return { hits, modeUsed: "fts", degradedToFts: true, total: hits.length };
    }
    try {
      const queryVector = provider.embedQuery
        ? await provider.embedQuery(query.query)
        : (await provider.embed([query.query]))[0];
      if (queryVector === undefined) {
        throw new Error("Embedding provider returned no query vector");
      }
      await this.embedMissingForScope(provider, query.projectId, query.threadId);
      const clauses = ["e.model = ?"];
      const params: (string | number)[] = [provider.model];
      if (query.projectId !== undefined) {
        clauses.push("m.project_id = ?");
        params.push(query.projectId);
      }
      if (query.threadId !== undefined) {
        clauses.push("m.thread_id = ?");
        params.push(query.threadId);
      }
      const sql = `SELECT e.thread_id AS thread_id, e.position AS position, e.dimensions AS dimensions, e.vector AS vector, m.project_id AS project_id, m.title AS title, m.role AS role, m.text AS text, m.created_at AS created_at FROM message_embeddings e JOIN messages m ON m.thread_id = e.thread_id AND m.position = e.position AND m.content_sha256 = e.content_sha256 WHERE ${clauses.join(" AND ")}`;
      const rows = this.db.prepare(sql).all(...params);
      const candidates: { key: string; vector: Float32Array }[] = [];
      const metaByKey = new Map<string, Record<string, unknown>>();
      for (const row of rows) {
        const rawBlob = row["vector"];
        if (!(rawBlob instanceof Uint8Array)) {
          continue;
        }
        const dimensions = Number(row["dimensions"]);
        const vector = decodeFloat32Vector(rawBlob, dimensions);
        const key = messageKey(String(row["thread_id"]), Number(row["position"]));
        candidates.push({ key, vector });
        metaByKey.set(key, row);
      }
      const ranked = rankEmbeddingsByCosine(queryVector, candidates, candidatePoolSize);
      if (query.mode === "semantic") {
        const hits: SessionSearchHit[] = [];
        for (const candidate of ranked.slice(0, limit)) {
          const row = metaByKey.get(candidate.key);
          if (row === undefined) {
            continue;
          }
          hits.push(mapRow(row, candidate.score));
        }
        return { hits, modeUsed: "semantic", degradedToFts: false, total: hits.length };
      }
      const ftsByKey = new Map<string, SessionSearchHit>();
      const ftsKeys: string[] = [];
      for (const hit of ftsHits) {
        const key = messageKey(hit.threadId, hit.position);
        if (ftsByKey.has(key)) {
          continue;
        }
        ftsByKey.set(key, hit);
        ftsKeys.push(key);
      }
      const semanticKeys = ranked.map((candidate) => candidate.key);
      const fused = reciprocalRankFusion([ftsKeys, semanticKeys], DEFAULT_RRF_K);
      const hits: SessionSearchHit[] = [];
      for (const candidate of fused.slice(0, limit)) {
        const row = metaByKey.get(candidate.key);
        if (row !== undefined) {
          hits.push(mapRow(row, candidate.score));
          continue;
        }
        const ftsHit = ftsByKey.get(candidate.key);
        if (ftsHit !== undefined) {
          hits.push({ ...ftsHit, score: candidate.score });
        }
      }
      return { hits, modeUsed: "hybrid", degradedToFts: false, total: hits.length };
    } catch {
      const hits = ftsHits.slice(0, limit);
      return { hits, modeUsed: "fts", degradedToFts: true, total: hits.length };
    }
  }

  countMessages(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM messages").get();
    if (row === undefined) {
      return 0;
    }
    return Number(row["count"]);
  }

  private async embedMissingForScope(
    provider: QueryEmbeddingProvider,
    projectId: string | undefined,
    threadId: string | undefined,
  ): Promise<void> {
    const clauses = [
      "NOT EXISTS (SELECT 1 FROM message_embeddings e WHERE e.thread_id = m.thread_id AND e.position = m.position AND e.model = ? AND e.content_sha256 = m.content_sha256)",
    ];
    const params: (string | number)[] = [provider.model];
    if (projectId !== undefined) {
      clauses.push("m.project_id = ?");
      params.push(projectId);
    }
    if (threadId !== undefined) {
      clauses.push("m.thread_id = ?");
      params.push(threadId);
    }
    const sql = `SELECT m.thread_id AS thread_id, m.position AS position, m.text AS text, m.content_sha256 AS content_sha256, m.title AS title, m.role AS role FROM messages m WHERE ${clauses.join(" AND ")} ORDER BY m.thread_id ASC, m.position ASC`;
    const missing = this.db.prepare(sql).all(...params);
    if (missing.length === 0) {
      return;
    }
    const insertEmbedding = this.db.prepare(
      "INSERT OR REPLACE INTO message_embeddings (thread_id, position, model, content_sha256, dimensions, vector, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (let offset = 0; offset < missing.length; offset += EMBED_BATCH_SIZE) {
      const batch = missing.slice(offset, offset + EMBED_BATCH_SIZE);
      const vectors = await provider.embed(batch.map((row) => String(row["text"])));
      if (!Array.isArray(vectors) || vectors.length !== batch.length) {
        throw new Error(
          `Embedding provider returned ${Array.isArray(vectors) ? vectors.length : 0} vectors for ${batch.length} inputs`,
        );
      }
      const createdAt = new Date().toISOString();
      this.db.exec("BEGIN");
      try {
        for (let index = 0; index < batch.length; index += 1) {
          const row = batch[index];
          const vector = vectors[index];
          if (row === undefined || vector === undefined) {
            throw new Error("Embedding provider returned an incomplete batch");
          }
          insertEmbedding.run(
            String(row["thread_id"]),
            Number(row["position"]),
            provider.model,
            String(row["content_sha256"]),
            vector.length,
            encodeFloat32Vector(vector),
            createdAt,
          );
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
  }

  private searchWindow(
    query: SessionSearchQuery,
    threadId: string,
    aroundPosition: number,
  ): SessionSearchResult {
    const { minPosition, maxPosition } = computeWindowRange(
      aroundPosition,
      query.windowSize,
    );
    const clauses = ["thread_id = ?", "position >= ?", "position <= ?"];
    const params: (string | number)[] = [threadId, minPosition, maxPosition];
    if (query.projectId !== undefined) {
      clauses.push("project_id = ?");
      params.push(query.projectId);
    }
    const sql = `SELECT ${SELECT_COLUMNS} FROM messages WHERE ${clauses.join(" AND ")} ORDER BY position ASC`;
    const rows = this.db.prepare(sql).all(...params);
    const hits = rows.map((row) => mapRow(row, 1));
    return { hits, modeUsed: "fts", degradedToFts: false, total: hits.length };
  }

  private searchFts(
    query: SessionSearchQuery,
    limitOverride?: number,
  ): SessionSearchResult {
    const ftsQuery = buildFtsQuery(query.query);
    if (ftsQuery === null) {
      return { hits: [], modeUsed: "fts", degradedToFts: false, total: 0 };
    }
    const clauses = ["messages_fts MATCH ?"];
    const params: (string | number)[] = [ftsQuery];
    if (query.projectId !== undefined) {
      clauses.push("messages.project_id = ?");
      params.push(query.projectId);
    }
    if (query.threadId !== undefined) {
      clauses.push("messages.thread_id = ?");
      params.push(query.threadId);
    }
    params.push(limitOverride ?? resolveLimit(query.limit));
    const sql = `SELECT messages.thread_id AS thread_id, messages.project_id AS project_id, messages.title AS title, messages.position AS position, messages.role AS role, messages.text AS text, messages.created_at AS created_at, bm25(messages_fts) AS score FROM messages_fts JOIN messages ON messages.id = messages_fts.rowid WHERE ${clauses.join(" AND ")} ORDER BY bm25(messages_fts) ASC, messages.created_at DESC, messages.position ASC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params);
    const hits = rows.map((row) => mapRow(row, -Number(row["score"])));
    return { hits, modeUsed: "fts", degradedToFts: false, total: hits.length };
  }
}
