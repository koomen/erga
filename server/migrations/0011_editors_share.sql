-- Whether a document's editors may share it (server/directory/model.ts, mayShare): its owner's switch, on at the start.

ALTER TABLE documents ADD COLUMN editors_share INTEGER NOT NULL DEFAULT 1;
