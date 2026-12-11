-- The editor's files (/_erga/, named by their hash) of the releases of the last day, as base64, put here by each
-- deploy before the Worker that names them (deploy/hosts/cloudflare/deployer/release-files.ts): while a release rolls
-- out, the version that answers a file of the other's answers it from here (server/pages/assets.ts, serveAsset).

CREATE TABLE release_files (
  path TEXT PRIMARY KEY,
  body TEXT NOT NULL,
  at INTEGER NOT NULL
);
