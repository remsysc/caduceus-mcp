import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { buildFtsQuery, computeWindowRange } from "../domain/search.ts";
import type {
  SessionMessage,
  SessionMessageRole,
  SessionSearchMode,
  SessionSearchQuery,
} from "../domain/types.ts";

export type SessionIngestResult = {
  ingested: number;
  inserted: number;
  updated: number;
  unchanged: number;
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

export function computeMessageContentSha256(
  message: Pick<SessionMessage, "title" | "role" | "text">,
): string {
  return createHash("sha256")
    .update(`${message.title}\u0000${message.role}\u0000${message.text}`, "utf8")
    .digest("hex");
}

export class SessionIndex {
  readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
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

  search(query: SessionSearchQuery): SessionSearchResult {
    if (query.threadId !== undefined && query.aroundPosition !== undefined) {
      return this.searchWindow(query, query.threadId, query.aroundPosition);
    }
    return this.searchFts(query);
  }

  countMessages(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS count FROM messages").get();
    if (row === undefined) {
      return 0;
    }
    return Number(row["count"]);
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

  private searchFts(query: SessionSearchQuery): SessionSearchResult {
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
    params.push(resolveLimit(query.limit));
    const sql = `SELECT messages.thread_id AS thread_id, messages.project_id AS project_id, messages.title AS title, messages.position AS position, messages.role AS role, messages.text AS text, messages.created_at AS created_at, bm25(messages_fts) AS score FROM messages_fts JOIN messages ON messages.id = messages_fts.rowid WHERE ${clauses.join(" AND ")} ORDER BY bm25(messages_fts) ASC, messages.created_at DESC, messages.position ASC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params);
    const hits = rows.map((row) => mapRow(row, -Number(row["score"])));
    return { hits, modeUsed: "fts", degradedToFts: false, total: hits.length };
  }
}
