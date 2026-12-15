-- When the server fetched each package (server/directory/packages.ts): it fetches so many new ones an hour and no more
-- (server/pages/packages.ts). A package kept before this has no time, and counts in no hour.

ALTER TABLE packages ADD COLUMN at INTEGER NOT NULL DEFAULT 0;
