-- Who opened, signed in, a document that is shared with everyone on the server (server/directory/links.ts, seen): it
-- is on their list while that share stands. Taking the share away deletes them.

CREATE TABLE everyone_visits (
  doc_id TEXT NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  login TEXT NOT NULL,
  opened INTEGER NOT NULL,
  PRIMARY KEY (doc_id, login)
);
CREATE INDEX everyone_visits_by_login ON everyone_visits (login);
