-- Sign-in is one rule (the setting sign_in: anyone, group or people) in place of three that each let a person in.
-- A server takes the first that applied: anyone could sign in; else its first group, the one group now; else its
-- listed people, the default. A second group goes: one group is the rule.

INSERT OR REPLACE INTO server_config (key, value, updated, updated_by, updated_via)
SELECT 'sign_in', '"anyone"', updated, updated_by, updated_via
FROM server_config
WHERE key = 'anyone_sign_in' AND value = 'true';

INSERT OR IGNORE INTO server_config (key, value, updated, updated_by, updated_via)
SELECT 'sign_in', '"group"', created, added_by, added_via
FROM access_rules
ORDER BY id
LIMIT 1;

DELETE FROM access_rules WHERE id NOT IN (SELECT MIN(id) FROM access_rules);

DELETE FROM server_config WHERE key = 'anyone_sign_in';
