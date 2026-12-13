-- A person's own templates (server/directory/lists.ts): the documents they marked with "Make this a template".
-- Each row is one person's; it gives nobody access to the document, and goes with it.
-- A row says the document is a template. It does not say what a document was made from.

CREATE TABLE person_templates (
  login TEXT NOT NULL,
  doc_id TEXT NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  added INTEGER NOT NULL,
  PRIMARY KEY (login, doc_id)
);
