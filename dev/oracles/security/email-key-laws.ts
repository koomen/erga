// Erga Oracle: an email address is matched by its key (server/directory/email-key.ts), everywhere a grant meets a
// sign-in. It holds the fix of two bugs: Gmail ignores dots and a "+tag" in the local part and googlemail.com is
// gmail.com, but an invite or a share to ann.lee@gmail.com never reached the person who signs in as annlee@gmail.com,
// nor one to ann.lee+x@gmail.com (Google vouches only for the untagged form), and the reverse.
// Now a share, an invite and an account's verified address match by the key; another domain's dots and "+tag" stay
// apart, and a tag only drops, never joins (annlee+x is not annleex): a grant reaches only the mailbox its sender's
// mail would; a waiting share keeps its first spelling, to show; and the key's SQL (a query's, and the index's, last
// made in server/migrations/0019_email_keys_plus.sql, which the claim of shares reads) is the key in TypeScript.
//
// Survivors: in the paths that match by the key, five faults that change nothing: an empty list's early return
// (people.ts `waiting` and `keeps`, directory.ts `claimShares` twice: `IN ()` finds nothing anyway), and share's
// `to.includes("@")` made always true (a username's key is the username). The rest of those paths, and all of
// email-key.ts, are caught: here, or the admin filter of `waits` and the noreply filter by the data oracles.
//
// The real Directory on the real schema: an admin invites one spelling, an account signs in with another, the owner
// shares (and unshares) with several, and then someone signs in for the first time with a Google account. Setup's row
// that keeps an account (people.ts, `keeps`) is matched by the key too. directory.ts's share and claimShares are
// covered here, not owned (the data oracle owns directory.ts).

import * as Effect from "effect/Effect";
import { Arbitrary, Schema } from "effect";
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
  "Ann.Lee+X@GoogleMail.com",
  "annleex@gmail.com",
  "ann.lee+x@example.com",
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

/** The spec of the key: Gmail's mailbox (no dots, nothing from a "+"), any other address as it is, lowercase. */
const key = (a: string) => {
  const [local, domain] = a.toLowerCase().split("@");
  return domain == "gmail.com" || domain == "googlemail.com"
    ? `${local.replace(/\+.*/, "").split(".").join("")}@gmail.com`
    : `${local}@${domain}`;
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
  // Whom each invite reached: the account that verified the address first (bo), else the one that keeps it (cy).
  const invites = [h.invite, h.again].map((a) => (key(a) == key(h.other) ? "bo" : key(a) == key(h.kept) ? "cy" : "waits"));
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
    invites,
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
      "An invite, a document share and an account's verified address match by the address's key: for gmail.com and googlemail.com, any spelling of the local part with or without dots or a +tag, either domain, and never a different mailbox (annlee+x is not annleex); never across different local parts elsewhere, a +tag there included. A waiting share keeps its first spelling. The key's SQL equals the key, and is the index that the claim of shares reads.",
    authority: "server/directory/email-key.ts",
  },
  arbitrary: Arbitrary.schema(HistorySchema),
  states: [
    "gmail-dots-match",
    "googlemail-match",
    "other-domain-dots-apart",
    "gmail-tag-match",
    "other-domain-tag-apart",
    "invited-twice",
    "kept-by-spelling",
  ],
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
        name: "a-gmail-tag-is-the-same-mailbox",
        enters: ["gmail-tag-match", "invited-twice"],
        history: {
          rule: "people",
          invite: "ann.lee+x@gmail.com",
          again: "Ann.Lee+X@GoogleMail.com",
          other: "annleex@gmail.com",
          kept: "bo@gmail.com",
          shares: [
            { to: "ann.lee+x@gmail.com", role: "editor" },
            { to: "annleex@gmail.com", role: "viewer" },
            { to: "Ann.Lee+X@GoogleMail.com", role: "viewer" },
          ],
          signIn: "annlee@gmail.com",
        },
      },
      {
        name: "signed-in-tagged-claims-the-untagged",
        enters: ["gmail-tag-match", "kept-by-spelling"],
        history: {
          rule: "people",
          invite: "annlee@gmail.com",
          again: "bo@gmail.com",
          other: "bo@gmail.com",
          kept: "Ann.Lee@GMail.com",
          shares: [
            { to: "an.n.lee@googlemail.com", role: "editor" },
            { to: "annleex@gmail.com", role: "viewer" },
            { to: "bo@gmail.com", role: "viewer" },
          ],
          signIn: "ann.lee+x@gmail.com",
        },
      },
      {
        name: "another-domain-keeps-its-tag",
        enters: ["other-domain-tag-apart"],
        history: {
          rule: "people",
          invite: "ann.lee+x@example.com",
          again: "ann.lee+x@example.com",
          other: "bo@gmail.com",
          kept: "bo@gmail.com",
          shares: [
            { to: "ann.lee+x@example.com", role: "editor" },
            { to: "ann.lee@example.com", role: "viewer" },
            { to: "annlee@example.com", role: "viewer" },
          ],
          signIn: "ann.lee@example.com",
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
    if (meet((a, b) => a.includes("+") && b.endsWith("@gmail.com") && key(a) == key(b))) s.add("gmail-tag-match");
    if (meet((a, b) => a.includes("+") && a.endsWith("@example.com") && a.replace(/\+[^@]*/, "") == b)) s.add("other-domain-tag-apart");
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
        const agree = ADDRESSES.map((a) => a.toLowerCase()).every((a) => emailKey(a) == sqlKey(a).k);
        observe("keys", agree ? ADDRESSES.map((a) => emailKey(a.toLowerCase())) : "the SQL key differs");
        // The claim of shares (directory.ts) reads the index the migrations leave: SQLite takes an expression index only
        // for the very expression it holds, so it is the key's SQL.
        const plan = sql.db.query(`EXPLAIN QUERY PLAN SELECT doc_id FROM permissions WHERE ${emailKeySql("login")} IN (?1)`).all("x") as {
          detail: string;
        }[];
        observe(
          "index",
          plan.some((p) => p.detail.includes("permissions_by_email_key"))
        );
        await run(dir.setSignIn(ADMIN, h.rule));
        await run(dir.users.add(ADMIN, "ada"));
        await run(dir.identities.createAccount("bo", google("g-bo", h.other), { role: "user" }));
        await run(dir.users.add(ADMIN, "cy"));
        await sql.run(
          "INSERT INTO people (provider, handle, role, created, added_via, login) VALUES ('google', ?1, 'user', 1, 'bun erga setup', 'cy')",
          h.kept.toLowerCase()
        );
        const invites: string[] = [];
        for (const a of [h.invite, h.again]) {
          const r = await run(dir.people.addUser(ADMIN, { provider: "google", handle: a }, "user"));
          invites.push(r.user?.login ?? (r.person ? "waits" : "none"));
        }
        observe("invites", invites);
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
        // Her sign-in vouches for a second address too, one nobody typed: each match reads a list of keys.
        const ann = {
          ...google("g-ann", h.signIn),
          emails: [...google("", h.signIn).emails, { email: "zed.ray@example.org", verified: true }],
        };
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
      differs(law, "invites", at("invites"), e.invites) ??
      differs(law, "keeps", at("keeps"), e.keeps) ??
      differs(law, "shares", at("shares"), e.shares) ??
      differs(law, "joining", at("joining"), { person: e.person, may: e.may }) ??
      differs(law, "roles", at("roles"), { ann: e.ann, bo: e.bo }) ??
      differs(law, "waiting", at("waiting"), e.waiting) ??
      pass
    );
  },
});
