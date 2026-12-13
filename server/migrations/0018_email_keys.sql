-- A share that waits under an address is found by the address's key (server/directory/email-key.ts): Gmail's dots and googlemail.com
-- match one mailbox. The index is that key's SQL (emailKeySql("login")), so a sign-in's claim of its shares reads no
-- whole table. The rows keep the address as typed.
CREATE INDEX permissions_by_email_key ON permissions ((CASE WHEN substr(lower(login), instr(login, '@') + 1) IN ('gmail.com', 'googlemail.com') THEN replace(substr(lower(login), 1, instr(login, '@') - 1), '.', '') || '@gmail.com' ELSE lower(login) END));
