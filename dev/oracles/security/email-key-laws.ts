// Erga Oracle: an email address is matched by its key (server/directory/email-key.ts), everywhere a grant meets a
// sign-in. It holds the fix of a bug: Gmail ignores dots in the local part and googlemail.com is gmail.com, but an
// invite or a share to ann.lee@gmail.com never reached the person who signs in as annlee@gmail.com (and the reverse).
// Now a share, an invite and an account's verified address match by the key; another domain's dots, and a "+tag",
// stay apart (a grant reaches no more than its sender typed); a waiting share keeps its first spelling, to show; and
// the key's SQL (a query's, and the index's in server/migrations/0018_email_keys.sql) is the key in TypeScript.
//
// Survivors: none.
//
// The real Directory on the real schema: an admin invites one spelling, an account signs in with another, the owner
// shares (and unshares) with several, and then someone signs in for the first time with a Google account. Setup's row
// that keeps an account (people.ts, `keeps`) is matched by the key too. directory.ts's share and claimShares are
// covered here, not owned (the data oracle owns directory.ts).

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
import { readFileSync } from "node:fs";
import { Directory, type Vouched } from "../../../server/directory/index.ts";
import { emailKey, emailKeySql } from "../../../server/directory/email-key.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass } from "../index.ts";

const ADDRESSES = [
  "ann.lee@gmail.com",
  "annlee@gmail.com",
  "Ann.Lee@GMail.com",
  "an.n.lee@googlemail.com",
  "annlee@googlemail.com",
  "ann.lee+x@gmail.com",
  "ann.lee@example.com",
  "annlee@example.com",
  "AnnLee@Example.com",
  "bo@gmail.com",
  "Zoë.Lee@GMail.com",
] as const;
const Addr = Schema.Literals(ADDRESSES);
const Share = Schema.Struct({ to: Addr, role: Schema.Literals(["viewer", "editor", "none"]) });
const HistorySchema = Schema.Struct({
  rule: Schema.Literals(["anyone", "people"]),
  invite: Addr,
  again: Addr,
  other: Addr,
  kept: Addr,
  shares: Schema.Tuple([Share, Share, Share]),
  signIn: Addr,
});
type History = typeof HistorySchema.Type;

/** The spec of the key: Gmail's mailbox, any other address as it is, lowercase. */
const key = (a: string) => {
  const [local, domain] = a.toLowerCase().split("@");
  return domain == "gmail.com" || domain == "googlemail.com" ? `${local.split(".").join("")}@gmail.com` : `${local}@${domain}`;
};
const ADMIN = { login: "koomen", admin: true };
const google = (subject: string, email: string): Vouched => ({
  provider: "google",
  subject,
  handle: email.toLowerCase(),
  name: null,
  emails: [{ email: email.toLowerCase(), verified: true }],
  groups: [],
});

function model(h: History) {
  // An invite to an address an account has verified, or that keeps an account (setup's row), gives that account the
  // role: nobody waits. A second spelling of one who waits is the same person, as first typed.
  const invited = new Map<string, string>();
  for (const a of [h.invite, h.again])
    if (key(a) != key(h.other) && key(a) != key(h.kept) && !invited.has(key(a))) invited.set(key(a), a.toLowerCase());
  const rows = new Map<string, { shown: string; role: string }>();
  let bo: string | null = null;
  const shares = h.shares.map((s) => {
    const k = key(s.to);
    if (k == key(h.other)) {
      bo = s.role == "none" ? null : s.role;
      return "ok";
    }
    if (s.role == "none") {
      rows.delete(k);
      return "ok";
    }
    if (h.rule == "people" && !invited.has(k)) return "refused";
    rows.set(k, { shown: rows.get(k)?.shown ?? s.to.toLowerCase(), role: s.role });
    return "ok";
  });
  const person = invited.has(key(h.signIn));
  const may = h.rule == "anyone" || person;
  const ann = may ? (rows.get(key(h.signIn))?.role ?? null) : null;
  if (may) rows.delete(key(h.signIn));
  return {
    keys: ADDRESSES.map(key),
    people: [...invited.values()].sort(),
    keeps: key(h.kept) == key(h.signIn) ? "cy" : null,
    index: true,
    shares,
    person,
    may,
    ann,
    bo,
    waiting: [...rows.values()].map((r) => r.shown).sort(),
  };
}

defineOracle<History, History, ReturnType<typeof model>>({
  id: "security.email-key",
  owns: ["server/directory/email-key.ts", "server/directory/people.ts", "server/directory/sharee.ts", "server/directory/identities.ts"],
  law: {
    id: "email-key-matches-gmail-only",
    statement:
      "An invite, a document share and an account's verified address match by the address's key: for gmail.com and googlemail.com, any spelling of the local part with or without dots, either domain; never across different local parts elsewhere, nor across a +tag. A waiting share keeps its first spelling. The key's SQL equals the key, and is the migration's index.",
    authority: "server/directory/email-key.ts",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  states: ["gmail-dots-match", "googlemail-match", "other-domain-dots-apart", "tag-apart", "invited-twice", "kept-by-spelling"],
  histories: {
    fixedSeeds: [91, 92],
    runs: 40,
    fixed: [
      {
        name: "invite-dotted-sign-in-undotted",
        enters: ["gmail-dots-match", "invited-twice"],
        history: {
          rule: "people",
          invite: "ann.lee@gmail.com",
          again: "Ann.Lee@GMail.com",
          other: "bo@gmail.com",
          kept: "bo@gmail.com",
          shares: [
            { to: "ann.lee@gmail.com", role: "viewer" },
            { to: "Ann.Lee@GMail.com", role: "editor" },
            { to: "annlee@example.com", role: "viewer" },
          ],
          signIn: "annlee@gmail.com",
        },
      },
      {
        name: "googlemail-share-reaches-the-gmail-account",
        enters: ["googlemail-match"],
        history: {
          rule: "anyone",
          invite: "bo@gmail.com",
          again: "bo@gmail.com",
          other: "ann.lee@gmail.com",
          kept: "bo@gmail.com",
          shares: [
            { to: "an.n.lee@googlemail.com", role: "editor" },
            { to: "annlee@gmail.com", role: "none" },
            { to: "annlee@googlemail.com", role: "viewer" },
          ],
          signIn: "annlee@googlemail.com",
        },
      },
      {
        name: "setup-keeps-an-account-by-another-spelling",
        enters: ["kept-by-spelling", "googlemail-match"],
        history: {
          rule: "people",
          invite: "an.n.lee@googlemail.com",
          again: "Zoë.Lee@GMail.com",
          other: "bo@gmail.com",
          kept: "annlee@googlemail.com",
          shares: [
            { to: "Zoë.Lee@GMail.com", role: "editor" },
            { to: "ann.lee@example.com", role: "viewer" },
            { to: "ann.lee@gmail.com", role: "viewer" },
          ],
          signIn: "ann.lee@gmail.com",
        },
      },
      {
        name: "another-domain-keeps-its-dots",
        enters: ["other-domain-dots-apart"],
        history: {
          rule: "people",
          invite: "ann.lee@example.com",
          again: "ann.lee@example.com",
          other: "bo@gmail.com",
          kept: "bo@gmail.com",
          shares: [
            { to: "AnnLee@Example.com", role: "viewer" },
            { to: "ann.lee@example.com", role: "viewer" },
            { to: "annlee@example.com", role: "editor" },
          ],
          signIn: "annlee@example.com",
        },
      },
      {
        name: "a-tag-is-another-address",
        enters: ["tag-apart"],
        history: {
          rule: "anyone",
          invite: "ann.lee+x@gmail.com",
          again: "ann.lee+x@gmail.com",
          other: "bo@gmail.com",
          kept: "bo@gmail.com",
          shares: [
            { to: "ann.lee+x@gmail.com", role: "editor" },
            { to: "annlee@gmail.com", role: "viewer" },
            { to: "bo@gmail.com", role: "viewer" },
          ],
          signIn: "annlee@gmail.com",
        },
      },
    ],
  },
  model,
  reached: (h) => {
    const s = new Set<string>();
    const all = [h.invite, h.other, h.signIn, ...h.shares.map((x) => x.to)];
    const meet = (p: (a: string, b: string) => boolean) => all.some((a) => all.some((b) => a != b && p(a.toLowerCase(), b.toLowerCase())));
    if (meet((a, b) => a.endsWith("@gmail.com") && b.endsWith("@gmail.com") && key(a) == key(b))) s.add("gmail-dots-match");
    if (meet((a, b) => a.endsWith("@googlemail.com") && b.endsWith("@gmail.com") && key(a) == key(b))) s.add("googlemail-match");
    if (meet((a, b) => a.endsWith("@example.com") && b.endsWith("@example.com") && key(a) != key(b))) s.add("other-domain-dots-apart");
    if (meet((a, b) => a.includes("+") && key(a.replace(/\+[^@]*/, "")) == key(b))) s.add("tag-apart");
    if (h.invite != h.again && key(h.invite) == key(h.again)) s.add("invited-twice");
    if (h.kept != h.signIn && key(h.kept) == key(h.signIn)) s.add("kept-by-spelling");
    return s;
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const sql = memory();
        const dir = new Directory(sql, { admins: ["koomen"], providers: ["google"] });
        const run = <A, E>(e: Effect.Effect<A, E>) => Effect.runPromise(e);
        const sqlKey = (a: string) => sql.db.query(`SELECT ${emailKeySql("?1")} AS k`).get(a) as { k: string };
        const migration = readFileSync(new URL("../../../server/migrations/0018_email_keys.sql", import.meta.url), "utf8");
        const agree = ADDRESSES.map((a) => a.toLowerCase()).every((a) => emailKey(a) == sqlKey(a).k);
        observe("keys", agree ? ADDRESSES.map((a) => emailKey(a.toLowerCase())) : "the SQL key differs");
        observe("index", migration.includes(`ON permissions (${emailKeySql("login")})`));
        await run(dir.setSignIn(ADMIN, h.rule));
        await run(dir.users.add(ADMIN, "ada"));
        await run(dir.identities.createAccount("bo", google("g-bo", h.other), { role: "user" }));
        await run(dir.users.add(ADMIN, "cy"));
        await sql.run(
          "INSERT INTO people (provider, handle, role, created, added_via, login) VALUES ('google', ?1, 'user', 1, 'bun erga setup', 'cy')",
          h.kept.toLowerCase()
        );
        for (const a of [h.invite, h.again]) await run(dir.people.addUser(ADMIN, { provider: "google", handle: a }, "user"));
        observe("people", (await run(dir.people.list(ADMIN))).map((p) => p.handle).sort());
        await dir.add({ id: "keydoc01", owner: "ada", title: "Notes", created: 1, expires: null });
        const shares: string[] = [];
        for (const s of h.shares)
          shares.push(
            await run(dir.share({ login: "ada" }, "keydoc01", s.to, s.role == "none" ? null : s.role)).then(
              () => "ok",
              () => "refused"
            )
          );
        observe("shares", shares);
        const ann = google("g-ann", h.signIn);
        observe("keeps", (await dir.people.keeps(ann))?.login ?? null);
        const { may, person } = await dir.joining(ann);
        observe("joining", { person: !!person, may });
        if (may) {
          await run(dir.identities.createAccount("ann", ann, person ? { role: person.role, waited: person.id } : {}));
          await dir.claimShares("ann", ann);
        }
        const doc = (await dir.get("keydoc01"))!;
        observe("roles", {
          ann: may ? await dir.access({ login: "ann" }, doc) : null,
          bo: await dir.access({ login: "bo" }, doc),
        });
        observe(
          "waiting",
          (await dir.permissions("keydoc01"))
            .map((p) => p.login)
            .filter((l) => l.includes("@"))
            .sort()
        );
      },
    },
  ],
  check: (_h, trace, e) => {
    const at = (c: string) => trace.find((t) => t.checkpoint == c)?.value;
    const law = "email-key-matches-gmail-only";
    return (
      differs(law, "keys", at("keys"), e.keys) ??
      differs(law, "index", at("index"), e.index) ??
      differs(law, "people", at("people"), e.people) ??
      differs(law, "keeps", at("keeps"), e.keeps) ??
      differs(law, "shares", at("shares"), e.shares) ??
      differs(law, "joining", at("joining"), { person: e.person, may: e.may }) ??
      differs(law, "roles", at("roles"), { ann: e.ann, bo: e.bo }) ??
      differs(law, "waiting", at("waiting"), e.waiting) ??
      pass
    );
  },
});
