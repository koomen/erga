-- The packages of Typst's registry that the instance keeps (server/directory/packages.ts): for each, the blob that is
-- its archive. The server fetched it one time, for the first paper that named it (server/pages/packages.ts), and every
-- document's paper has it from there. `spec`: "preview/cetz-0.3.1".

CREATE TABLE packages (
  spec TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  size INTEGER NOT NULL
);
