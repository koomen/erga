-- erga: destructive
-- The index of the key a waiting share is found by (server/directory/email-key.ts) is made again for the key that also drops a Gmail "+tag". The Worker before runs on it: its own queries read the table whole, which only slows them.
DROP INDEX permissions_by_email_key;

CREATE INDEX permissions_by_email_key ON permissions ((CASE WHEN substr(lower(login), instr(login, '@') + 1) IN ('gmail.com', 'googlemail.com') THEN replace(substr(substr(lower(login), 1, instr(login, '@') - 1), 1, instr(substr(lower(login), 1, instr(login, '@') - 1) || '+', '+') - 1), '.', '') || '@gmail.com' ELSE lower(login) END));
