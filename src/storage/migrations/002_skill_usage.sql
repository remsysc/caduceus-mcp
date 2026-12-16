CREATE TABLE IF NOT EXISTS skill_usage (
  skill_name TEXT PRIMARY KEY,
  use_count INTEGER NOT NULL DEFAULT 0,
  last_used_at TEXT,
  created_at TEXT NOT NULL
);
