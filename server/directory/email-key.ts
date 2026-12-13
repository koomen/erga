// The one key an email address is matched by (a share, a person an admin added, a verified address of an account),
// while the rows keep the address as it was typed or as the provider gave it, to show.
//
//   gmail.com and googlemail.com: one mailbox for every spelling of its local part with or without dots, and
//   googlemail.com is gmail.com (ann.lee@googlemail.com and annlee@gmail.com are one person). A "+tag" stays part
//   of the key: Google's sign-in never vouches for a tagged form, and a share to one must not reach more than its
//   sender typed.
//   Any other domain: lowercase only. Dots there name different people (ann.lee@example.com is not
//   annlee@example.com).
//
// The rows hold an address lowercased as JavaScript lowercases it (vouchedEmails, personHandle, shareLogin); SQLite's
// lower() changes only ASCII letters, so the two keys agree on what is stored, not on raw text.
//
// `emailKeySql` is the same key in SQL, of a column, for a query to match stored rows with no column of its own; the
// expression index on permissions (server/migrations/0018_email_keys.sql) is this text exactly.
//
// Trap: change both together, and the migration's index with a new one: the oracle
// (dev/oracles/security/email-key-laws.ts) holds them equal.

const GMAIL = new Set(["gmail.com", "googlemail.com"]);

/** The key `address` matches by (above). */
export function emailKey(address: string): string {
  const a = address.toLowerCase();
  const at = a.indexOf("@");
  return GMAIL.has(a.slice(at + 1)) ? `${a.slice(0, at).replaceAll(".", "")}@gmail.com` : a;
}

/** `emailKey` of a column, in SQL. */
export const emailKeySql = (column: string): string =>
  `(CASE WHEN substr(lower(${column}), instr(${column}, '@') + 1) IN ('gmail.com', 'googlemail.com') THEN replace(substr(lower(${column}), 1, instr(${column}, '@') - 1), '.', '') || '@gmail.com' ELSE lower(${column}) END)`;
