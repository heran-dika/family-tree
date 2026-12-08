CREATE TABLE tree_links (
  id TEXT PRIMARY KEY,
  viewer_tree TEXT NOT NULL REFERENCES family_trees(id), viewer_person TEXT NOT NULL REFERENCES people(id),
  source_tree TEXT NOT NULL REFERENCES family_trees(id), source_person TEXT NOT NULL REFERENCES people(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','revoked')),
  requested_by TEXT NOT NULL,
  UNIQUE (viewer_tree, viewer_person, source_tree),
  CHECK (viewer_tree <> source_tree)
);
CREATE TABLE link_access (
  id TEXT PRIMARY KEY,
  link_id TEXT NOT NULL REFERENCES tree_links(id),
  account_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')),
  expires_at TEXT,
  UNIQUE (link_id, account_id)
);
