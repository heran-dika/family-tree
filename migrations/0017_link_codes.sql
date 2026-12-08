CREATE TABLE link_codes (code_hash TEXT PRIMARY KEY, tree_id TEXT NOT NULL, person_id TEXT NOT NULL, expires_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0);
