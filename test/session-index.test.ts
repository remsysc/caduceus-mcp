import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, test } from "node:test";

import { buildFtsQuery, computeWindowRange } from "../src/domain/search.ts";
import type { SessionMessage } from "../src/domain/types.ts";
import { openDatabase, runMigrations } from "../src/storage/db.ts";
import {
  computeMessageContentSha256,
  SessionIndex,
} from "../src/storage/session-index.ts";

const MIGRATIONS_DIR = path.join(import.meta.dirname, "..", "src", "storage", "migrations");
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "caduceus-session-index-"));
  tempDirs.push(dir);
  return dir;
}

function openTempDb(): DatabaseSync {
  return openDatabase(path.join(makeTempDir(), "caduceus.sqlite"));
}

function message(overrides: Partial<SessionMessage> = {}): SessionMessage {
  return {
    threadId: "thread-a",
    projectId: "project-1",
    title: "Session title",
    position: 0,
    role: "user",
    text: "hello world",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function positionsOf(result: { hits: { position: number }[] }): number[] {
  return result.hits.map((hit) => hit.position);
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("migrations", () => {
  test("applies pending migrations once per database", () => {
    const db = new DatabaseSync(":memory:");
    const expected = ["001_sessions.sql", "002_skill_usage.sql", "003_embeddings.sql"];
    assert.deepEqual(runMigrations(db, MIGRATIONS_DIR), expected);
    assert.deepEqual(runMigrations(db, MIGRATIONS_DIR), []);
    const rows = db.prepare("SELECT version FROM schema_migrations ORDER BY version ASC").all();
    assert.deepEqual(
      rows.map((row) => String(row["version"])),
      expected,
    );
    db.close();
  });

  test("reopening a database keeps WAL, busy timeout and migration state", () => {
    const dbPath = path.join(makeTempDir(), "nested", "index.sqlite");
    const first = openDatabase(dbPath);
    assert.equal(String(first.prepare("PRAGMA journal_mode").get()?.["journal_mode"]), "wal");
    assert.equal(Number(first.prepare("PRAGMA busy_timeout").get()?.["timeout"]), 5000);
    assert.equal(Number(first.prepare("PRAGMA foreign_keys").get()?.["foreign_keys"]), 1);
    assert.deepEqual(runMigrations(first, MIGRATIONS_DIR), []);
    first.close();

    const second = openDatabase(dbPath);
    assert.equal(
      Number(second.prepare("SELECT COUNT(*) AS count FROM schema_migrations").get()?.["count"]),
      3,
    );
    assert.deepEqual(runMigrations(second, MIGRATIONS_DIR), []);
    second.close();
  });
});

describe("session index ingestion", () => {
  test("double ingest is idempotent and keeps FTS5 synchronized", () => {
    const db = openTempDb();
    const index = new SessionIndex(db);
    const messages = [
      message({ position: 0, text: "alpha beta gamma" }),
      message({
        position: 1,
        role: "assistant",
        text: "delta epsilon",
        createdAt: "2026-01-01T00:00:01.000Z",
      }),
    ];

    const first = index.ingest(messages);
    assert.deepEqual(first, { ingested: 2, inserted: 2, updated: 0, unchanged: 0 });
    const countAfterFirst = index.countMessages();
    const firstMatches = positionsOf(
      index.search({ query: "alpha", mode: "fts", limit: 10 }),
    );

    const second = index.ingest(messages);
    assert.deepEqual(second, { ingested: 2, inserted: 0, updated: 0, unchanged: 2 });
    assert.equal(index.countMessages(), countAfterFirst);
    const secondMatches = positionsOf(
      index.search({ query: "alpha", mode: "fts", limit: 10 }),
    );
    assert.deepEqual(secondMatches, firstMatches);

    const changed = index.ingest([
      message({ position: 0, text: "omega zeta" }),
    ]);
    assert.deepEqual(changed, { ingested: 1, inserted: 0, updated: 1, unchanged: 0 });
    assert.equal(index.search({ query: "alpha", mode: "fts", limit: 10 }).hits.length, 0);
    const updatedHits = index.search({ query: "omega", mode: "fts", limit: 10 });
    assert.equal(updatedHits.hits.length, 1);
    assert.equal(updatedHits.hits[0]?.text, "omega zeta");
    assert.equal(index.countMessages(), 2);

    const moved = index.ingest([
      message({ position: 0, projectId: "project-2", text: "omega zeta" }),
    ]);
    assert.deepEqual(moved, { ingested: 1, inserted: 0, updated: 1, unchanged: 0 });

    assert.doesNotThrow(() => {
      db.exec("INSERT INTO messages_fts(messages_fts) VALUES('integrity-check')");
    });
    db.close();
  });

  test("computeMessageContentSha256 is stable and role sensitive", () => {
    const digest = computeMessageContentSha256({ title: "t", role: "user", text: "x" });
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.equal(digest, computeMessageContentSha256({ title: "t", role: "user", text: "x" }));
    assert.notEqual(
      digest,
      computeMessageContentSha256({ title: "t", role: "assistant", text: "x" }),
    );
  });
});

describe("FTS5 query escaping", () => {
  const hostileQueries = [
    "foo-bar",
    '"unterminated',
    "a:b",
    "AND OR NOT NEAR",
    "(parens)*",
    "***",
    "100%",
    "under_score",
    'say "hi"',
    "",
  ];

  test("buildFtsQuery always yields a safe quoted query or null", () => {
    assert.equal(buildFtsQuery("foo-bar"), '"foo" "bar"');
    assert.equal(buildFtsQuery('"unterminated'), '"unterminated"');
    assert.equal(buildFtsQuery("a:b"), '"a" "b"');
    assert.equal(buildFtsQuery("AND OR NOT NEAR"), '"AND" "OR" "NOT" "NEAR"');
    assert.equal(buildFtsQuery("(parens)*"), '"parens"');
    assert.equal(buildFtsQuery('say "hi"'), '"say" "hi"');
    assert.equal(buildFtsQuery('"foo bar"'), '"foo bar"');
    assert.equal(buildFtsQuery("***"), null);
    assert.equal(buildFtsQuery(""), null);
    for (const raw of hostileQueries) {
      const built = buildFtsQuery(raw);
      if (built !== null) {
        assert.ok(built.length > 0);
      }
    }
  });

  test("search never throws on hostile query syntax", () => {
    const db = openTempDb();
    const index = new SessionIndex(db);
    index.ingest([
      message({
        position: 0,
        text: "foo bar unterminated a b parens say hi AND OR NOT NEAR under_score",
      }),
    ]);
    for (const raw of hostileQueries) {
      const result = index.search({ query: raw, mode: "fts", limit: 5 });
      assert.equal(Array.isArray(result.hits), true);
      assert.equal(result.modeUsed, "fts");
      assert.equal(result.degradedToFts, false);
    }
    assert.equal(index.search({ query: "foo-bar", mode: "fts", limit: 5 }).hits.length, 1);
    assert.equal(index.search({ query: "a:b", mode: "fts", limit: 5 }).hits.length, 1);
    assert.equal(
      index.search({ query: '"unterminated', mode: "fts", limit: 5 }).hits.length,
      1,
    );
    db.close();
  });
});

describe("session search modes", () => {
  test("global discovery, project scoping, in-thread search and windows", () => {
    const db = openTempDb();
    const index = new SessionIndex(db);
    const messages: SessionMessage[] = [
      ...Array.from({ length: 10 }, (_, position) =>
        message({
          threadId: "thread-a",
          projectId: "project-1",
          position,
          text: `common token ${position}`,
          createdAt: `2026-01-01T00:00:0${position}.000Z`,
        }),
      ),
      message({
        threadId: "thread-b",
        projectId: "project-2",
        position: 0,
        text: "common token other thread",
        createdAt: "2026-01-02T00:00:00.000Z",
      }),
    ];
    index.ingest(messages);

    const global = index.search({ query: "common", mode: "fts", limit: 20 });
    assert.equal(global.total, 11);
    assert.equal(global.hits.length, 11);
    assert.equal(global.modeUsed, "fts");
    assert.equal(global.degradedToFts, false);
    assert.ok(global.hits.every((hit) => hit.score > 0));

    const scoped = index.search({
      query: "common",
      projectId: "project-2",
      mode: "fts",
      limit: 20,
    });
    assert.equal(scoped.total, 1);
    assert.equal(scoped.hits[0]?.threadId, "thread-b");

    const inThread = index.search({
      query: "common",
      threadId: "thread-a",
      mode: "fts",
      limit: 20,
    });
    assert.equal(inThread.total, 10);

    const limited = index.search({ query: "common", mode: "fts", limit: 3 });
    assert.equal(limited.hits.length, 3);

    const windowed = index.search({
      query: "common",
      threadId: "thread-a",
      aroundPosition: 4,
      windowSize: 2,
      mode: "fts",
      limit: 20,
    });
    assert.deepEqual(positionsOf(windowed), [2, 3, 4, 5, 6]);
    assert.ok(windowed.hits.every((hit) => hit.score === 1));
    assert.equal(windowed.modeUsed, "fts");
    assert.equal(windowed.degradedToFts, false);

    const clamped = index.search({
      query: "common",
      threadId: "thread-a",
      aroundPosition: 0,
      windowSize: 3,
      mode: "fts",
      limit: 20,
    });
    assert.deepEqual(positionsOf(clamped), [0, 1, 2, 3]);

    const beyond = index.search({
      query: "common",
      threadId: "thread-a",
      aroundPosition: 9,
      windowSize: 100,
      mode: "fts",
      limit: 20,
    });
    assert.equal(beyond.hits.length, 10);

    const scopedWindow = index.search({
      query: "common",
      threadId: "thread-a",
      projectId: "project-2",
      aroundPosition: 4,
      windowSize: 2,
      mode: "fts",
      limit: 20,
    });
    assert.equal(scopedWindow.hits.length, 0);
    db.close();
  });

  test("empty query returns no hits", () => {
    const db = openTempDb();
    const index = new SessionIndex(db);
    index.ingest([message({ position: 0, text: "anything" })]);
    const result = index.search({ query: "***", mode: "fts", limit: 10 });
    assert.deepEqual(result, { hits: [], modeUsed: "fts", degradedToFts: false, total: 0 });
    db.close();
  });
});

describe("computeWindowRange", () => {
  test("clamps and validates its inputs", () => {
    assert.deepEqual(computeWindowRange(4, 2), { minPosition: 2, maxPosition: 6 });
    assert.deepEqual(computeWindowRange(0), { minPosition: 0, maxPosition: 5 });
    assert.deepEqual(computeWindowRange(1, 5), { minPosition: 0, maxPosition: 6 });
    assert.throws(() => computeWindowRange(-1), RangeError);
    assert.throws(() => computeWindowRange(1.5), RangeError);
    assert.throws(() => computeWindowRange(1, -1), RangeError);
    assert.throws(() => computeWindowRange(1, 0.5), RangeError);
  });
});
