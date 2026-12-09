-- A sign-in's refresh token from its issuer, encrypted (server/directory/recheck.ts): the silent re-check of a person
-- who is away asks with it. By the issuer's own name of the person, so that a first sign-in's token is kept before
-- the account is made. `at`: kept, or last answered with a yes. `asked`: when a question with it last started, so
-- that one asks at a time.
CREATE TABLE sign_in_tokens (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  refresh TEXT NOT NULL,
  at INTEGER NOT NULL,
  asked INTEGER,
  PRIMARY KEY (provider, subject)
);
