-- Folders on the Documents page (server/directory/folders.ts). A folder is its owner's place on their own list, and a
-- document is in it by folder_documents. A folder shared with people (folder_people) gives each of them its role on
-- every document in it, as that document's own permission: a permission's `folder` is the folder that gives it, and its
-- `own_role` the role the document itself gives that person (null: none), which stays when the folder's part goes.
-- `added_by`: who put a document in a folder. It stays in a shared one only while they, or the folder's owner, may share it.
-- A document's `icon`: its page's own icon (a file of the document, or a small picture), for the list.
CREATE TABLE folders (
  id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  name TEXT NOT NULL
);
CREATE UNIQUE INDEX folders_by_owner ON folders (owner, lower(name));

CREATE TABLE folder_documents (
  folder_id TEXT NOT NULL REFERENCES folders (id) ON DELETE CASCADE,
  doc_id TEXT NOT NULL REFERENCES documents (id) ON DELETE CASCADE,
  added_by TEXT NOT NULL,
  PRIMARY KEY (folder_id, doc_id)
);
CREATE INDEX folder_documents_by_doc ON folder_documents (doc_id);

CREATE TABLE folder_people (
  folder_id TEXT NOT NULL REFERENCES folders (id) ON DELETE CASCADE,
  login TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('editor', 'commenter', 'viewer')),
  PRIMARY KEY (folder_id, login)
);
CREATE INDEX folder_people_by_login ON folder_people (login);

ALTER TABLE permissions ADD COLUMN folder TEXT;
ALTER TABLE permissions ADD COLUMN own_role TEXT;
ALTER TABLE documents ADD COLUMN icon TEXT;
