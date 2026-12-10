-- erga: destructive
-- The silent re-check of a sign-in is gone: its kept tokens go with their table, and its setting's row. The Worker before reads the table only with the re-check on.
DROP TABLE sign_in_tokens;

DELETE FROM server_config WHERE key = 'sign_in_recheck_hours';
