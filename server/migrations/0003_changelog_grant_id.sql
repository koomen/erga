-- Record the acting agent grant id beside `via` in the server changelog.
ALTER TABLE server_config_versions ADD COLUMN grant_id TEXT;
