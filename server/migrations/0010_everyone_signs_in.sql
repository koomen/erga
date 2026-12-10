-- A share with "*" was with anyone who had the document's address, signed in or not. From now "*" is everyone who can
-- sign in to this server (server/directory/model.ts, ANYONE), which is another promise: the shares made under the old
-- one go, and their owners make the ones they want.

DELETE FROM permissions WHERE login = '*';
