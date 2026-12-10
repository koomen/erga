-- A document's share link, /s/#<token> (server/directory/links.ts): its role is the document's permission under "/s".
-- The token is kept as its SHA-256, which finds the document, and sealed with the server's key (iv, data), so the
-- owner's Share dialog shows the link again. link_visits: who opened the link that is there now, signed in: they hold
-- its role. A reset, or turning the link off, deletes them.

CREATE TABLE share_links (
  doc_id TEXT PRIMARY KEY REFERENCES documents (id) ON DELETE CASCADE,
  hash TEXT NOT NULL UNIQUE,
  iv TEXT NOT NULL,
  data TEXT NOT NULL
);

CREATE TABLE link_visits (
  doc_id TEXT NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  login TEXT NOT NULL,
  opened INTEGER NOT NULL,
  PRIMARY KEY (doc_id, login)
);
