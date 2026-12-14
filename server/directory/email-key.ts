// The one key an email address is matched by (a share, a person an admin added, a verified address of an account),
// while the rows keep the address as it was typed or as the provider gave it, to show.
//
//   gmail.com and googlemail.com: one mailbox for every spelling of its local part with or without dots, with or
//   without a "+tag" (Gmail delivers ann.lee+news@gmail.com to annlee@gmail.com), and googlemail.com is gmail.com
//   (ann.lee+x@googlemail.com and annlee@gmail.com are one person). Google's sign-in vouches only for the untagged
//   form, so a share to a tagged one is claimed by the base mailbox's owner, the one person its mail reaches.
//   Any other domain: lowercase only. Dots there name different people (ann.lee@example.com is not
//   annlee@example.com), and so may a "+tag": whether a domain delivers ann+x to ann is its mail server's choice,
//   which no sign-in tells (a Google Workspace domain's mail may go to another server, and a Google account may be
//   on any address), so a tag there stays part of the key.
//
// The rows hold an address lowercased as JavaScript lowercases it (vouchedEmails, personHandle, shareLogin); SQLite's
// lower() changes only ASCII letters, so the two keys agree on what is stored, not on raw text.
//
// `emailKeySql` is the same key in SQL, of a column, for a query to match stored rows with no column of its own; the
// expression index on permissions (server/migrations/0019_email_keys_plus.sql) is this text exactly.
//
// Trap: change both together, and the migration's index with a new one: the oracle
// (dev/oracles/security/email-key-laws.ts) holds them equal.

const GMAIL = new Set(["gmail.com", "googlemail.com"]);

/** The key `address` matches by (above). */
export function emailKey(address: string): string {
  const a = address.toLowerCase();
  const at = a.indexOf("@");
  return GMAIL.has(a.slice(at + 1)) ? `${a.slice(0, at).split("+")[0].replaceAll(".", "")}@gmail.com` : a;
}

/** `emailKey` of a column, in SQL: a Gmail local part up to its first "+" (instr of it with a "+" put after it). */
export const emailKeySql = (column: string): string => {
  const local = `substr(lower(${column}), 1, instr(${column}, '@') - 1)`;
  return `(CASE WHEN substr(lower(${column}), instr(${column}, '@') + 1) IN ('gmail.com', 'googlemail.com') THEN replace(substr(${local}, 1, instr(${local} || '+', '+') - 1), '.', '') || '@gmail.com' ELSE lower(${column}) END)`;
};
