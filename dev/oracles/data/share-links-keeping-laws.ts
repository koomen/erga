// What the database keeps of a share link, and the servers that keep none (server/directory/links.ts): fixed cases
// on the real directory, on an in-memory database. The links' holders and roles: share-links-laws.ts.

import * as Effect from "effect/Effect";
import { KeyBox } from "../../../server/directory/api-keys.ts";
import { Directory } from "../../../server/directory/directory.ts";
import { NO_LINK_SHARING, NO_ORGANIZATION } from "../../../server/directory/model.ts";
import { SETTINGS } from "../../../server/directory/settings.ts";
import { NotAllowed } from "../../../server/directory/users.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, pass } from "../index.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`share link: ${msg}`);
}

const KEEPING = ["sealed", "no-key", "fixed-off", "switched", "one-batch", "signed-out", "owner-and-roles"] as const;
const ADMIN = { login: "admin", admin: true };

async function keeping(kind: (typeof KEEPING)[number]): Promise<void> {
  const sql = memory();
  const ADA = { login: "ada" };
  const told: string[] = [];
  const dir = new Directory(sql, {
    admins: ["admin"],
    local: true,
    defaults: { public_sharing: true },
    credentialSecret: "a-secret",
    permissionsChanged: async (id) => void told.push(id),
  });
  for (const id of ["aaaaaaaa", "bbbbbbbb"]) await dir.add({ id, owner: "ada", title: id, created: 1 });
  const doc = (await dir.get("aaaaaaaa"))!;
  const rows = () => sql.all<{ doc_id: string; hash: string; iv: string; data: string }>("SELECT * FROM share_links ORDER BY doc_id");
  if (kind == "sealed") {
    await Effect.runPromise(dir.share(ADA, "aaaaaaaa", "/s", "viewer"));
    await Effect.runPromise(dir.share(ADA, "bbbbbbbb", "/s", "viewer"));
    const [t, u] = [(await dir.links.token("aaaaaaaa"))!, (await dir.links.token("bbbbbbbb"))!];
    // 32 random bytes, base64url, another for each link: nothing of the owner or the title.
    assert(/^[A-Za-z0-9_-]{43}$/.test(t) && /^[A-Za-z0-9_-]{43}$/.test(u) && t != u, "a token is 32 random bytes of its own");
    await dir.openLink({ login: "bo" }, t);
    // No table has a token, the changelog and the visits neither: the hash finds the document, and is the token's SHA-256.
    for (const { name } of await sql.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'"))
      assert(!JSON.stringify(await sql.all(`SELECT * FROM ${name}`)).includes(t), `${name} keeps the token`);
    const [row, other] = await rows();
    const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))];
    assert(row.hash == sha.map((b) => b.toString(16).padStart(2, "0")).join(""), "the hash is the token's SHA-256");
    // Sealed for this use and this document: the server's key for another use opens nothing, nor another server's
    // key, nor one document's row as another's.
    assert((await new KeyBox("a-secret", "erga-share-links").open("aaaaaaaa", row)) == t, "the server's key opens it");
    assert((await new KeyBox("a-secret", "erga-credentials").open("aaaaaaaa", row)) == null, "another use's key opens nothing");
    assert(
      (await new Directory(sql, { credentialSecret: "another" }).links.token("aaaaaaaa")) == null,
      "another server's key opens nothing"
    );
    await sql.run("UPDATE share_links SET iv = ?1, data = ?2 WHERE doc_id = 'aaaaaaaa'", other.iv, other.data);
    assert((await dir.links.token("aaaaaaaa")) == null, "one document's row opens nothing as another's");
    // A deleted document takes its link and its visits with it.
    await dir.remove("aaaaaaaa");
    assert((await rows()).length == 1 && (await sql.all("SELECT * FROM link_visits")).length == 0, "a deleted document's link is gone");
  } else if (kind == "no-key") {
    await Effect.runPromise(dir.share(ADA, "aaaaaaaa", "/s", "viewer"));
    const t = await dir.links.token("aaaaaaaa");
    // A server with no key reads none (and says so with null), and keeps none: it says why, and changes nothing.
    const bare = new Directory(sql, { local: true, defaults: { public_sharing: true } });
    assert((await bare.links.token("aaaaaaaa")) === null && (await bare.links.token("bbbbbbbb")) === null, "no key reads no link");
    for (const [id, reset] of [
      ["bbbbbbbb", false],
      ["aaaaaaaa", true],
    ] as const) {
      const said = await Effect.runPromise(bare.share(ADA, id, "/s", "editor", { reset })).then(
        () => null,
        (e) => e
      );
      assert(
        said instanceof NotAllowed &&
          said.message == "This server has no SECRETS_KEY to keep a share link with: bun deploy/setup.ts makes it.",
        `no key makes no link: ${said}`
      );
    }
    assert((await dir.links.token("aaaaaaaa")) == t && (await dir.role("aaaaaaaa", "/s")) == "viewer", "the refused reset changed nothing");
    assert((await dir.role("bbbbbbbb", "/s")) == null && (await rows()).length == 1, "the refused link made nothing");
  } else if (kind == "fixed-off") {
    // Where the deploy fixes sharing by link off, no switch deleted the links: one made before gives nothing, by the
    // directory's own read or by a host's copy.
    await Effect.runPromise(dir.share(ADA, "aaaaaaaa", "/s", "editor"));
    await dir.openLink({ login: "bo" }, (await dir.links.token("aaaaaaaa"))!);
    assert((await dir.access({ login: "bo" }, doc)) == "editor", "bo holds the link");
    const fixed = new Directory(sql, { locked: { public_sharing: false }, credentialSecret: "a-secret" });
    assert((await fixed.access({ login: "bo" }, doc)) == null, "fixed off: the link gives nothing");
    assert((await fixed.decide({ login: "bo" }, doc, [{ login: "/s", role: "editor" }])) == null, "fixed off: nor by a host's copy");
    assert((await fixed.openAs({ login: "bo" }, "ada", doc.slug))?.role == null, "fixed off: nor by the address");
    // While it is fixed off the link opens for nobody, and nobody comes to hold it.
    assert((await fixed.openLink({ login: "cy" }, (await dir.links.token("aaaaaaaa"))!)) == null, "fixed off: the link opens nothing");
    assert((await dir.links.holders("aaaaaaaa")).join() == "bo", "fixed off: nobody comes to hold it");
    // The lock gone, with no switch between: who held it before holds it, and who tried it meanwhile does not.
    const free = new Directory(sql, { local: true, defaults: { public_sharing: true }, credentialSecret: "a-secret" });
    assert((await free.access({ login: "bo" }, doc)) == "editor" && (await free.access({ login: "cy" }, doc)) == null, "the lock gone");
  } else if (kind == "switched") {
    // The admin's switch, with a second isolate that remembers the setting from before it.
    await Effect.runPromise(dir.share(ADA, "aaaaaaaa", "/s", "editor"));
    const t = (await dir.links.token("aaaaaaaa"))!;
    await dir.openLink({ login: "bo" }, t);
    const [link] = await rows();
    // The same value again is no switch: the link, its permission and its holder stay.
    await Effect.runPromise(dir.setPublicSharing(ADMIN, true));
    assert((await dir.links.token("aaaaaaaa")) == t && (await dir.access({ login: "bo" }, doc)) == "editor", "on while on keeps the link");
    // Nor is another setting's change one: only the switch of sharing by link deletes links, as its own words say.
    await Effect.runPromise(dir.config.set(ADMIN, "feedback", false));
    assert(
      (await dir.links.token("aaaaaaaa")) == t && (await dir.links.holders("aaaaaaaa")).join() == "bo",
      "another setting keeps the link"
    );
    assert(SETTINGS.public_sharing.values?.includes("Every share link is deleted at each change of this setting"), "the setting says so");
    const other = new Directory(sql, { admins: ["admin"], local: true, defaults: { public_sharing: true }, credentialSecret: "a-secret" });
    assert(await other.sharing(), "the other isolate remembers that users may share by link");
    await Effect.runPromise(dir.setPublicSharing(ADMIN, false));
    assert(
      (await rows()).length == 0 && (await dir.role("aaaaaaaa", "/s")) == null && told.includes("aaaaaaaa"),
      "the off deletes the link"
    );
    // The other isolate reads the setting fresh where it would share by link, and where a link opens.
    const refusal = (e: unknown) => (e instanceof NotAllowed ? e.message : `${e}`);
    assert(
      (await Effect.runPromise(other.share(ADA, "bbbbbbbb", "/s", "viewer")).then(() => null, refusal)) == NO_LINK_SHARING,
      "after the off, another isolate's share by link is refused"
    );
    assert((await rows()).length == 0 && (await other.role("bbbbbbbb", "/s")) == null, "and makes nothing");
    // The share with everyone is no link: made now, and no switch takes it away. Who may sign in decides it, read fresh
    // too: an isolate that remembers the listed people makes none once anyone may.
    await Effect.runPromise(other.share(ADA, "bbbbbbbb", "*", "viewer"));
    assert(await other.org(), "the other isolate remembers that not everyone may sign in");
    await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
    assert(
      (await Effect.runPromise(other.share(ADA, "bbbbbbbb", "*", "editor")).then(() => null, refusal)) == NO_ORGANIZATION &&
        (await Effect.runPromise(other.share(ADA, "aaaaaaaa", "*", "viewer")).then(() => null, refusal)) == NO_ORGANIZATION,
      "once anyone may sign in, another isolate's share with everyone is refused"
    );
    assert((await dir.role("bbbbbbbb", "*")) == "viewer" && (await dir.role("aaaaaaaa", "*")) == null, "and changes nothing");
    await Effect.runPromise(dir.setSignIn(ADMIN, "people"));
    // A link that a write left behind the off all the same (put back by hand, with its holder and its permission):
    // while off it opens nothing and nobody comes to hold it, and the on deletes it as the off does.
    await sql.run("INSERT INTO share_links (doc_id, hash, iv, data) VALUES (?1, ?2, ?3, ?4)", link.doc_id, link.hash, link.iv, link.data);
    await sql.run("INSERT INTO link_visits (doc_id, login, opened) VALUES ('aaaaaaaa', 'bo', 1)");
    await sql.run("INSERT INTO permissions (doc_id, login, role, granted) VALUES ('aaaaaaaa', '/s', 'editor', 1)");
    assert(
      (await other.openLink({ login: "cy" }, t)) == null && (await dir.links.holders("aaaaaaaa")).join() == "bo",
      "off: it opens nothing"
    );
    assert((await dir.access({ login: "bo" }, doc)) == null, "off: it gives nothing");
    told.length = 0;
    await Effect.runPromise(dir.setPublicSharing(ADMIN, true));
    assert((await rows()).length == 0 && (await sql.all("SELECT * FROM link_visits")).length == 0, "the on deletes what is left");
    assert((await dir.role("aaaaaaaa", "/s")) == null && told.join() == "aaaaaaaa", "with its permission, and its host hears");
    assert((await dir.role("bbbbbbbb", "*")) == "viewer", "the on leaves the share with everyone, as the off did");
    assert(
      (await dir.openLink({ login: "bo" }, t)) == null && (await dir.access({ login: "bo" }, doc)) == null,
      "on again brings none back"
    );
  } else if (kind == "one-batch") {
    // The links go in the batch that writes the switch: a database that fails the delete fails the switch, and a host
    // that can't be told changes nothing of it.
    await Effect.runPromise(dir.share(ADA, "aaaaaaaa", "/s", "editor"));
    await dir.openLink({ login: "bo" }, (await dir.links.token("aaaaaaaa"))!);
    const failing = Object.assign(Object.create(sql), {
      batch: async (statements: Parameters<typeof sql.batch>[0]) => {
        if (statements.some(([q]) => q == "DELETE FROM share_links")) throw new Error("the database is down");
        return sql.batch(statements);
      },
    });
    const down = new Directory(failing, {
      admins: ["admin"],
      local: true,
      defaults: { public_sharing: true },
      credentialSecret: "a-secret",
    });
    const said = await Effect.runPromise(down.setPublicSharing(ADMIN, false)).then(
      () => null,
      (e: Error) => e.message
    );
    assert(said == "the database is down" && (await dir.sharing({ fresh: true })), "a failed delete fails the switch");
    const deaf = new Directory(sql, {
      admins: ["admin"],
      local: true,
      defaults: { public_sharing: true },
      credentialSecret: "a-secret",
      permissionsChanged: async () => {
        throw new Error("no host answers");
      },
    });
    assert((await Effect.runPromise(deaf.setPublicSharing(ADMIN, false))) === false, "a host that can't be told does not fail the switch");
    assert((await rows()).length == 0 && (await sql.all("SELECT * FROM link_visits")).length == 0, "and the links are gone");
    assert((await dir.access({ login: "bo" }, doc)) == null, "and give nothing");
  } else if (kind == "signed-out") {
    // Reading by a link with no sign-in is the admins' own switch: off as a server starts, set only while users may
    // share by link, and off again in the write of each switch of that (so no on of it brings signed-out reading back).
    const stored = () => dir.config.stored("signed_out_links");
    const set = (on: boolean, by = ADMIN, d = dir) => Effect.runPromise(d.config.set(by, "signed_out_links", on)).then((e) => e.value);
    const refused = (p: Promise<unknown>) =>
      p.then(
        () => null,
        (e: Error) => e.message
      );
    assert(!(await dir.signedOutLinks()) && SETTINGS.signed_out_links.default === false, "a server starts with it off");
    assert((await refused(set(true, { ...ADA, admin: false }))) != null && (await stored()) == null, "only an admin sets it");
    assert((await set(true)) === true && (await dir.signedOutLinks()), "an admin turns it on");
    const other = new Directory(sql, { admins: ["admin"], local: true, defaults: { public_sharing: true }, credentialSecret: "a-secret" });
    assert(await other.signedOutLinks(), "another isolate reads it");
    // With single sign-on the gate stops everyone who isn't signed in: it is off, whatever the row says.
    const sso = new Directory(sql, {
      admins: ["admin"],
      providers: ["sso"],
      defaults: { public_sharing: true },
      credentialSecret: "a-secret",
    });
    assert((await sso.sharing()) && !(await sso.signedOutLinks({ fresh: true })), "single sign-on: off, whatever is stored");
    // Where the deploy fixes sharing by link off it counts nothing; the lock gone, with no switch between, it is back.
    const fixed = new Directory(sql, { locked: { public_sharing: false }, credentialSecret: "a-secret" });
    assert(!(await fixed.signedOutLinks()) && (await stored()) == "true", "fixed off: it counts nothing");
    // The same value again, or another setting's change, is no switch.
    await Effect.runPromise(dir.setPublicSharing(ADMIN, true));
    await Effect.runPromise(dir.config.set(ADMIN, "feedback", false));
    assert(await dir.signedOutLinks({ fresh: true }), "no switch keeps it");
    // The off of sharing by link turns it off in the same write, and the version says so.
    await Effect.runPromise(dir.setPublicSharing(ADMIN, false));
    assert((await stored()) == null && !(await dir.signedOutLinks()), "the off of sharing by link turns it off");
    const [version] = (await Effect.runPromise(dir.config.history(ADMIN, { limit: 1 }))).versions;
    assert(
      JSON.stringify(version.changes) ==
        '[{"key":"public_sharing","from":true,"to":false},{"key":"signed_out_links","from":true,"to":false,"reset":true}]',
      `one version says both: ${JSON.stringify(version.changes)}`
    );
    assert(!(await other.signedOutLinks({ fresh: true })), "the other isolate, asked afresh, has it off");
    // While users may not share by link it can't be turned on (off is no change), and nothing is stored.
    assert(
      (await refused(set(true))) == "signed_out_links is set only while public_sharing is true." && (await stored()) == null,
      "off: it can't be turned on"
    );
    assert((await set(false)) === false, "off: turning it off is fine");
    // A row that a write left behind the off all the same counts nothing, and the on deletes it as the off does.
    await sql.run("INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('signed_out_links', 'true', 1, 'admin')");
    assert(!(await dir.signedOutLinks({ fresh: true })), "off: a row left behind counts nothing");
    await Effect.runPromise(dir.setPublicSharing(ADMIN, true));
    assert((await stored()) == null && !(await dir.signedOutLinks({ fresh: true })), "on again brings it back for nobody");
    // Sharing by link turned off in another isolate: this one, which remembers it on, asks the database before it sets
    // the switch; and an off with no row of the switch writes a version of the one change.
    await Effect.runPromise(other.setPublicSharing(ADMIN, false));
    assert((await refused(set(true))) == "signed_out_links is set only while public_sharing is true.", "off elsewhere: refused here");
    const [alone] = (await Effect.runPromise(dir.config.history(ADMIN, { limit: 1 }))).versions;
    assert(
      JSON.stringify(alone.changes) == '[{"key":"public_sharing","from":true,"to":false}]',
      `one change: ${JSON.stringify(alone.changes)}`
    );
    await Effect.runPromise(other.setPublicSharing(ADMIN, true));
    // The row goes in the batch that writes the switch: a database that fails its delete fails the switch.
    await set(true);
    const failing = Object.assign(Object.create(sql), {
      batch: async (statements: Parameters<typeof sql.batch>[0]) => {
        if (statements.some(([q, k]) => q.startsWith("DELETE FROM server_config") && k == "signed_out_links"))
          throw new Error("the database is down");
        return sql.batch(statements);
      },
    });
    const down = new Directory(failing, {
      admins: ["admin"],
      local: true,
      defaults: { public_sharing: true },
      credentialSecret: "a-secret",
    });
    assert(
      (await refused(Effect.runPromise(down.setPublicSharing(ADMIN, false)))) == "the database is down" &&
        (await dir.sharing({ fresh: true })),
      "a failed delete fails the switch"
    );
    // The link a browser opened signed out is its document's alone: named with another document it opens nothing, and
    // nobody holds either by it.
    await Effect.runPromise(dir.share(ADA, "aaaaaaaa", "/s", "viewer"));
    const held = (await dir.links.find((await dir.links.token("aaaaaaaa"))!))!;
    assert((await dir.links.open({ ...held, doc: "bbbbbbbb" }, "bo")) == null, "another document's name opens nothing");
    assert((await dir.links.holders("aaaaaaaa")).length + (await dir.links.holders("bbbbbbbb")).length == 0, "and nobody holds it");
    assert((await dir.links.open(held, "bo"))?.id == "aaaaaaaa" && (await dir.links.holders("aaaaaaaa")).join() == "bo", "its own opens");
  } else {
    // A role is one of the three; the owner's own permission is not the link's to give; and each refusal makes nothing.
    for (const role of ["owner", "admin", ""])
      assert(
        (await Effect.runPromise(dir.share(ADA, "aaaaaaaa", "/s", role as "editor")).then(
          () => null,
          (e) => e
        )) instanceof NotAllowed,
        `the role "${role}" is refused`
      );
    assert((await rows()).length == 0 && (await dir.role("aaaaaaaa", "/s")) == null, "a refused role makes no link");
    // The links' address, /s, is no document's: no address can be "s" (so a name under /s is a link or nothing).
    const named = await dir.rename("bbbbbbbb", { slug: "s" }, null).then(
      () => null,
      (e: Error) => e.message
    );
    assert(named == '"s" is reserved: pick another address.', `a document takes the address "s": ${named}`);
    // The link is no person: no request for access is answered by it, and no list hears of it as someone's.
    await Effect.runPromise(dir.requests.ask("aaaaaaaa", "bo"));
    told.length = 0;
    await Effect.runPromise(dir.share(ADA, "aaaaaaaa", "/s", "viewer"));
    assert((await dir.requests.state("aaaaaaaa", "bo")) == "asked", "the link answers no request");
    assert(told.join() == "aaaaaaaa", "the host hears of the link once");
  }
}

defineOracle<(typeof KEEPING)[number]>({
  id: "data.share-link-keeping",
  owns: ["server/directory/links.ts"],
  law: {
    id: "DATA.SHARE_LINK_KEEPING",
    statement:
      "The database keeps no share link's token: its SHA-256, which finds the document, and the token sealed under the server's key for this use and this document. A server with no key keeps no link and says why; where the deploy fixes sharing by link off, a link made before gives nothing; a refused link makes nothing. Reading by a link signed out is set only while users may share by link, never with single sign-on, and is off again in the write of each switch of sharing by link.",
    authority: "server/directory/links.ts & server/directory/directory.ts",
  },
  histories: { enumerated: KEEPING.map((h) => ({ name: h, history: h })) },
  states: [...KEEPING],
  model: () => ({ ok: true as const }),
  reached: (c) => new Set([c]),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(c, observe) {
        await keeping(c);
        observe("res", { ok: true as const });
      },
    },
  ],
  check: (_c, trace, expected) => differs("DATA.SHARE_LINK_KEEPING", "res", trace[0]?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches-a-failed-keeping-check",
      law: "DATA.SHARE_LINK_KEEPING",
      history: "sealed",
      corrupt: (t) => t.map((o) => ({ ...o, value: { ok: false } })),
    },
  ],
  determinism: true,
});
