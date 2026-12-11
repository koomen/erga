-- A person's list has the documents whose share link they hold (server/directory/lists.ts): found by their login.

CREATE INDEX link_visits_by_login ON link_visits (login);
