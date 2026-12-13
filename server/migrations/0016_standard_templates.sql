-- The server's standard templates that are documents (server/directory/lists.ts): New's dialog shows them to everyone
-- on the server, and each of them can make a copy, with no access to the document. An admin who may share the document
-- adds it (`by`); an admin or its owner takes it off. A row goes with its document. The built-in templates that an
-- admin took off the standard list are a setting (templates_off).

CREATE TABLE standard_templates (
  doc_id TEXT PRIMARY KEY REFERENCES documents (id) ON DELETE CASCADE,
  added INTEGER NOT NULL,
  by TEXT NOT NULL
);
