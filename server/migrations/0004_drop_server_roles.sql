-- erga: destructive
-- Drop server-wide read/write roles: people.role becomes ('admin','user'), access_rules drops access, users.access and server_config anyone_access migrate.

UPDATE users SET access = 'user' WHERE access IN ('read', 'write');

CREATE TABLE people_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  subject TEXT,
  handle TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'user')),
  created INTEGER NOT NULL,
  added_by TEXT,
  added_via TEXT,
  login TEXT,
  UNIQUE (provider, handle)
);
INSERT INTO people_new (id, provider, subject, handle, role, created, added_by, added_via, login)
SELECT id, provider, subject, handle, CASE role WHEN 'admin' THEN 'admin' ELSE 'user' END, created, added_by, added_via, login
FROM people;
DROP TABLE people;
ALTER TABLE people_new RENAME TO people;
CREATE INDEX people_subject ON people (provider, subject);

CREATE TABLE access_rules_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('workspace', 'github_org')),
  value TEXT NOT NULL DEFAULT '',
  created INTEGER NOT NULL,
  added_by TEXT,
  added_via TEXT,
  UNIQUE (kind, value)
);
INSERT INTO access_rules_new (id, kind, value, created, added_by, added_via)
SELECT id, kind, value, created, added_by, added_via
FROM access_rules
WHERE kind IN ('workspace', 'github_org') AND access != 'none';
DROP TABLE access_rules;
ALTER TABLE access_rules_new RENAME TO access_rules;

INSERT OR REPLACE INTO server_config (key, value, updated, updated_by, updated_via)
SELECT 'anyone_sign_in',
  CASE WHEN value IN ('"read"', '"write"') THEN 'true' ELSE 'false' END,
  updated, updated_by, updated_via
FROM server_config
WHERE key = 'anyone_access';

INSERT OR REPLACE INTO server_config (key, value, updated, updated_by, updated_via)
SELECT 'public_sharing', 'false', updated, updated_by, updated_via
FROM server_config
WHERE key = 'anyone_access' AND value = '"none"';

DELETE FROM server_config WHERE key = 'anyone_access';
