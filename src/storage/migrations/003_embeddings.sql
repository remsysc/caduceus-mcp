CREATE TABLE IF NOT EXISTS message_embeddings (
  thread_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  model TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector BLOB NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, position, model, content_sha256)
);

CREATE INDEX IF NOT EXISTS idx_message_embeddings_model_thread ON message_embeddings(model, thread_id, position);
