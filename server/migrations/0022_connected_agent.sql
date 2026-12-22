-- The connected agent (the setting embedded_agent) is approved by the admin's choice of it, and a person's access to it
-- has no end (server/identity/grants.ts). `agent_service`: the agent that a grant is for, by its OAuth redirect; null:
-- any other agent. The setting now names the agent, in place of "service" and a kind, and its ID for this server takes
-- the place of its connect address, which had the ID at its end.

ALTER TABLE agent_grants ADD COLUMN agent_service TEXT;

UPDATE server_config SET value = '"quartermaster"' WHERE key = 'embedded_agent' AND value = '"service"';

INSERT OR IGNORE INTO server_config (key, value, updated, updated_by, updated_via)
SELECT 'agent_service_connector', '"' || rtrim(substr(value, instr(value, '/keychain/') + 10), '/"') || '"', updated, updated_by, updated_via
FROM server_config
WHERE key = 'agent_service_connect' AND value LIKE '%/keychain/%';

DELETE FROM server_config WHERE key IN ('agent_service_kind', 'agent_service_connect');
