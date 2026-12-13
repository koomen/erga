// A document's share link through the server's API, as the pages and the agents call it (share_document, and a link
// as a tool's `document`), on the tests' server with its gate and hosts: wired into ops-docs-files-laws.ts.
// The link shows a document to whoever opens it, so each answer that has it, and each person it opens for, is checked.

import * as Effect from "effect/Effect";
import { Directory } from "../../../server/directory/directory.ts";
import { approvalDocument, OperationError, OPERATIONS, runOperation, type Caller } from "../../../server/operations/index.ts";
import { VIA } from "../../../shared/attribution.ts";
import { SSO } from "../../../shared/sign-in.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { mint, ROOT, runTool, server, signIn, tool } from "../../../tests/helpers/app.ts";
import { disposeServer } from "./fixtures.ts";

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`share link: ${msg}`);
}
const same = (a: unknown, b: unknown, msg: string) => assert(JSON.stringify(a) == JSON.stringify(b), `${msg}: ${JSON.stringify(a)}`);
const op = (name: string) => OPERATIONS.find((o) => o.name == name)!;

export async function runShareLinkChecks(): Promise<void> {
  const s = server();
  try {
    const [ada, bob, cy, dee] = await Promise.all(["ada", "bob", "cy", "dee"].map((l) => signIn(s, l)));
    const doc = (await s.dir.add({ id: "doclnk11", owner: "ada", title: "Plan", slug: "plan", created: 1000 })).doc;
    await s.platform.docs.create(doc, { "index.html": "<h1>Plan</h1>" }, "index.html", { expires: null });
    const as = (who: { cookie: string }, name: string, args: Record<string, unknown>) => runTool(s, name, args, { cookie: who.cookie });
    const page = async (who: { cookie: string }) => (await s.fetch("/ada/plan", { headers: { Cookie: who.cookie } })).status;
    const link = async () => `${ROOT}/s/#${await s.dir.links.token(doc.id)}`;
    /** The document's row on someone's list (/documents): none, or with or without their archive of it. */
    const listed = async (who: { cookie: string }) => {
      const html = await (await s.fetch("/documents", { headers: { Cookie: who.cookie } })).text();
      const row = html.split(/<li[ >]/).find((li) => li.includes(`data-live="doc:${doc.id}"`));
      return row == null ? "no row" : row.includes('data-op="archive_document"') ? "row, archive" : "row";
    };

    // 1. The owner's page makes the link and reads it back; the link is no person in the list.
    const made = await as(ada, "share_document", { document: "plan", login: "/s", role: "viewer" });
    const first = await link();
    assert(/^http:\/\/localhost\/s\/#[A-Za-z0-9_-]{43}$/.test(first), "a token of 32 random bytes");
    assert(made.status == 200 && made.result.link == first, "share_document answers the link");
    same(
      made.result.permissions.map((p: { login: string; role: string }) => `${p.login}:${p.role}`),
      ["ada:owner", "/s:viewer"],
      "the link's permission"
    );
    same(made.result.notUsers, [], "the link is not someone who can't sign in");
    assert(!("anyoneWithLink" in made.result), "the answer has no word of anyone with the link");
    assert((await as(ada, "ls", { document: "plan" })).result.access.link == first, "ls answers the link to its owner's page");
    /** How many share links the server has, as an admin reads it (people). */
    const links = async () =>
      (
        (await runOperation(op("people"), {}, { dir: s.dir, who: { login: "tester", admin: true }, platform: s.platform })) as {
          shareLinks: number;
        }
      ).shareLinks;
    assert((await links()) == 1, "an admin reads how many share links there are");

    // Preparing a question cannot give the caller the access conferred by opening a link.
    const before = await s.dir.links.holders(doc.id);
    const review = await Effect.runPromise(
      approvalDocument({ dir: s.dir, who: { login: "cy" }, origin: ROOT }, first, "share_document")
    ).catch((e) => e);
    assert(review instanceof OperationError && review.status === 400, "ask for a document reference instead of following a link");
    same(await s.dir.links.holders(doc.id), before, "review acquires no link");
    // 2. No agent's answer has it: the owner's own agent, with the same origin, reads the permission and no token.
    const agent: Caller = { dir: s.dir, who: { login: "ada", via: VIA.agent }, origin: ROOT, platform: s.platform };
    const token = first.slice(first.indexOf("#") + 1);
    const read = (await runOperation(op("share_document"), { document: "plan", login: "/s", role: "viewer" }, agent)) as {
      permissions: { login: string }[];
    };
    same(
      read.permissions.map((p) => p.login),
      ["ada", "/s"],
      "an agent reads the link's permission"
    );
    assert(!JSON.stringify(read).includes(token) && !("link" in read), "an agent's answer has no link");
    // Nor the answer of any other agent of the owner: one with their token, and one that looks at their page.
    for (const via of [VIA.agent, VIA.token("my agent"), VIA.view])
      for (const [name, args] of [
        ["ls", { document: "plan" }],
        ["share_document", { document: "plan", login: "/s", role: "viewer" }],
      ] as const) {
        const seen = await runOperation(op(name), args, { ...agent, who: { login: "ada", via } });
        assert(!JSON.stringify(seen).includes(token), `${name} answers no link to ${via}`);
      }
    // Through the API, with a token the owner made on the page: the same, for each tool that reads the document.
    const theirs = await mint(s, ada.cookie, { label: "my agent", scope: "documents" });
    assert(theirs.token, `the owner's token: ${theirs.error}`);
    for (const [name, args] of [
      ["ls", { document: "plan" }],
      ["list_documents", {}],
      ["share_document", { document: "plan", login: "/s", role: "viewer" }],
      ["whoami", {}],
    ] as const) {
      const r = await tool(s, theirs.token, name, args);
      assert(r.ok && !r.text.includes(token), `${name} with a token answers no link: ${r.status} ${r.text.slice(0, 200)}`);
    }
    const bare = (await runOperation(
      op("share_document"),
      { document: "plan", login: "/s", role: "viewer" },
      {
        dir: s.dir,
        who: { login: "ada" },
        platform: s.platform,
      }
    )) as object;
    assert(!("link" in bare), "with no origin there is no link to answer");
    assert((await link()) == first, "the same role again keeps the same link");

    // 3. It opens for whoever sends it, signed in: they hold its role at the document's own address, at once.
    assert((await as(bob, "ls", { document: "/ada/plan" })).status == 403 && (await page(bob)) == 403, "not shared with bob");
    const opened = await as(bob, "ls", { document: first });
    assert(opened.status == 200 && opened.result.address == "/ada/plan" && opened.result.canEdit === false, "the link opens the document");
    assert((await page(bob)) == 200 && (await as(bob, "ls", { document: "/ada/plan" })).status == 200, "bob holds the role");
    assert((await as(cy, "ls", { document: ` /s/#${token} ` })).result?.address == "/ada/plan", "as an address");
    assert((await as(cy, "ls", { document: `/s#${token}` })).result?.address == "/ada/plan", "with no slash");
    same(await s.dir.links.holders(doc.id), ["bob", "cy"], "who holds the link");
    // Whoever holds it has the document on their list, with no archive of theirs; nobody else has it.
    same([await listed(bob), await listed(cy), await listed(dee)], ["row", "row", "no row"], "the holders' lists");
    // (A link that is still stored while users may not share by link gives its holder nothing: the switch counts as
    // the database has it, also before the links are deleted with it.)
    const sharingStored = async (on: boolean) => {
      await s.sql.run(
        `INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('public_sharing', '${on}', 1, 'ada')`
      );
      s.dir.config.forget();
    };
    await sharingStored(false);
    same(
      [await s.dir.access({ login: "bob" }, doc), await s.dir.access({ login: "ada" }, doc)],
      [null, "owner"],
      "a stored link counts nothing while link sharing is off"
    );
    await sharingStored(true);
    assert((await s.dir.access({ login: "bob" }, doc)) == "viewer", "and counts again with it");
    assert((await as(bob, "share_document", { document: first, llm_api: true })).status == 403, "a viewer by the link edits nothing");

    // 4. A link that is none: the same words whatever was wrong, with no token in them. Another document's page with
    // a fragment is no link.
    const wrong = { status: 404, error: "That share link doesn't work: it was reset or turned off, or it isn't whole." };
    const said = async (document: string, who = bob) => {
      const r = await as(who, "ls", { document });
      return { status: r.status, error: r.error };
    };
    same(await said(`/s/#${token.slice(0, 42)}_`), wrong, "a wrong token");
    same(await said("/s/#"), wrong, "no token");
    // Every other spelling of a link opens it or is refused: no answer repeats the token. One with a query before
    // the "#" (a mail program's, local development's ?user=), or with this server's host in another case, opens.
    for (const document of [
      `${ROOT}/s/?utm_source=mail#${token}`,
      `/s/?user=bob#${token}`,
      `HTTP://LOCALHOST/s/#${token}`,
      `//localhost/s#${token}`,
    ])
      assert((await as(bob, "ls", { document })).result?.address == "/ada/plan", `${document.replace(token, "…")} opens the link`);
    // Another server's link, a token in the path, and another case name no link here: nobody comes to hold one.
    for (const document of [`https://other.example/s/#${token}`, `/S/#${token}`, `/s/%23${token}`, `/s/${token}`, `/s/plan#${token}`])
      same(await said(document, ada), wrong, `${document.replace(token, "…")} is no link`);
    for (const document of [`localhost/s/#${token}`, `/ada/s/#${token}`, `/ada/nothing?t=1#${token}`, `/ada/nothing#${token}`]) {
      const r = await said(document);
      assert(r.status == 404 && r.error!.startsWith(`There's no document "`), `${document.replace(token, "…")} is no document`);
      assert(!r.error!.includes(token), "a refusal repeats no fragment");
    }
    same(await s.dir.links.holders(doc.id), ["bob", "cy"], "no other spelling made a holder");
    // A document token reaches its one document: a link opens nothing for it, and it holds none.
    const only: Caller = { dir: s.dir, who: { login: "dee", onlyDoc: "docother" }, origin: ROOT, platform: s.platform };
    const refused = await runOperation(op("ls"), { document: first }, only).then(
      () => null,
      (e: { status: number; message: string }) => ({ status: e.status, error: e.message })
    );
    same(refused, wrong, "a document token opens no link");
    same(await s.dir.links.holders(doc.id), ["bob", "cy"], "and holds none");

    // 4b. A change of the link is a change for each person who holds it: the pages kept for them at the edge go. A
    // person's share is a change for that person alone, and a username is no address to look up.
    const gone: string[] = [];
    const lookedUp: string[] = [];
    const spy: Caller = {
      who: { login: "ada" },
      origin: ROOT,
      dir: Object.assign(Object.create(Object.getPrototypeOf(s.dir)), s.dir, {
        identities: Object.assign(Object.create(Object.getPrototypeOf(s.dir.identities)), s.dir.identities, {
          loginsOf: async (email: string) => (lookedUp.push(email), s.dir.identities.loginsOf(email)),
        }),
      }),
      platform: {
        ...s.platform,
        edge: {
          ...s.platform.edge,
          cache: {
            match: async () => undefined,
            put: async () => {},
            delete: async (k: Request | string) => (gone.push(decodeURIComponent(typeof k == "string" ? k : k.url)), true),
          },
        },
      } as unknown as Caller["platform"],
    };
    const keptFor = (login: string) => gone.some((k) => k.endsWith(`?who={"login":"${login}"}`));
    // (The login in another spelling: it is read as the share reads it.)
    await runOperation(op("share_document"), { document: "plan", login: " @/S", role: "viewer" }, spy);
    assert(keptFor("bob") && keptFor("cy") && lookedUp.length == 0, "the link's holders' kept pages go");
    gone.length = 0;
    await runOperation(op("share_document"), { document: "plan", login: "cy", role: "viewer" }, spy);
    assert(keptFor("cy") && !keptFor("bob") && lookedUp.length == 0, "a person's share is theirs alone, with no address looked up");

    // 5. reset_link: with a person's share it changes nothing; with the link's role it makes another link, and whoever
    // held the old one is out at once, at the page too.
    await as(ada, "share_document", { document: "plan", login: "cy", role: "viewer", reset_link: true });
    assert((await link()) == first, "reset_link with a person's share keeps the link");
    // A reset keeps the role the link has, whatever role comes with it (a dialog left open may be behind), and needs none.
    const again = await as(ada, "share_document", { document: "plan", login: "/s", role: "editor", reset_link: true });
    assert(again.result.link == (await link()) && again.result.link != first, "a new link");
    same([await listed(bob), await listed(cy)], ["no row", "row, archive"], "off bob's list; cy's share by name stays, with its archive");
    assert((await s.dir.role(doc.id, "/s")) == "viewer", "a reset keeps the link's role, whatever role came with it");
    const plain = await as(ada, "share_document", { document: "plan", login: " /S", reset_link: true });
    assert(plain.status == 200 && plain.result.link == (await link()) && plain.result.link != again.result.link, "a reset needs no role");
    const kept = await as(ada, "share_document", { document: "plan", login: "/s", role: "none", reset_link: true });
    assert(
      kept.status == 200 && kept.result.link != plain.result.link && (await s.dir.role(doc.id, "/s")) == "viewer",
      "nor does none turn it off"
    );
    assert((await page(bob)) == 403 && (await as(bob, "ls", { document: "/ada/plan" })).status == 403, "bob is out");
    same(await said(first), wrong, "the old link opens nothing");
    assert((await page(cy)) == 200, "cy's own share stays");

    // 6. Turned off: no link to read; and where the server lets nobody share by link, the link is refused. A share
    // with everyone is no link: made all the same.
    await as(bob, "ls", { document: await link() });
    assert((await page(bob)) == 200, "bob holds the new link");
    const off = await as(ada, "share_document", { document: "plan", login: "/s", role: "none" });
    assert(off.status == 200 && !("link" in off.result) && (await page(bob)) == 403 && (await links()) == 0, "the link is off");
    // With no link there is nothing to reset: refused, and no link is made (a dialog that is behind turns none on).
    const none = await as(ada, "share_document", { document: "plan", login: "/s", role: "editor", reset_link: true });
    assert(none.status == 409 && none.error!.startsWith("This document has no share link to reset"), "no link, no reset");
    assert((await links()) == 0 && (await s.dir.role(doc.id, "/s")) == null, "and none is made");
    await Effect.runPromise(s.dir.setPublicSharing({ login: "tester", admin: true }, false));
    const [byLink, byStar] = await Promise.all(
      ["/s", "*"].map((login) => as(ada, "share_document", { document: "plan", login, role: "viewer" }))
    );
    assert(byLink.status == 403 && byLink.error!.startsWith("Link sharing is off on this server"), `refused while off: ${byLink.error}`);
    assert(byStar.status == 200 && (await s.dir.role(doc.id, "*")) == "viewer" && (await links()) == 0, "everyone: made, and no link");
    await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, "*", null));

    // 7. An agent asks its person before it shares by the link, and not before it turns the link off.
    const asks = (args: Record<string, unknown>) => op("share_document").asks!({ document: "/ada/plan", ...args });
    assert(asks({ login: "/s", role: "editor" }) == "Share /ada/plan with anyone who has its share link (editor)", "asks for the link");
    assert(asks({ login: "/s", role: "none" }) === null, "turning it off asks nothing");
    assert(
      asks({ login: "*", role: "viewer" }) == "Share /ada/plan with everyone who can sign in to this server (viewer)",
      "asks for everyone"
    );
    for (const more of [{ role: "editor" }, { role: "none" }, {}])
      assert(
        asks({ login: " /S", reset_link: true, ...more }) == "Reset /ada/plan's share link: the old link stops working",
        "a reset asks"
      );
    assert(asks({ login: "cy", role: "viewer", reset_link: true }) === null, "reset_link with a person asks nothing");
    // In every spelling that the share reads as the link or as everyone: each one makes the share, so each one asks.
    await Effect.runPromise(s.dir.setPublicSharing({ login: "tester", admin: true }, true));
    for (const [login, read] of [
      [" /s", "/s"],
      ["/s ", "/s"],
      ["@/s", "/s"],
      ["/S", "/s"],
      [" *", "*"],
      ["@*", "*"],
    ]) {
      await runOperation(op("share_document"), { document: "plan", login, role: "editor" }, { ...agent, who: { login: "ada" } });
      assert((await s.dir.role(doc.id, read)) == "editor", `"${login}" shares as ${read}`);
      assert(
        asks({ login, role: "editor" }) ==
          `Share /ada/plan with ${read == "/s" ? "anyone who has its share link" : "everyone who can sign in to this server"} (editor)`,
        `"${login}" asks first`
      );
      assert(asks({ login, role: "none" }) === null, `"${login}" off asks nothing`);
      await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, read, null));
    }
    // Where the login is the link or everyone, the question names that, also with add_user (which lets no "*" sign in).
    for (const add_user of [true, false]) {
      assert(
        asks({ login: "*", role: "editor", add_user }) == "Share /ada/plan with everyone who can sign in to this server (editor)",
        "everyone, add_user"
      );
      assert(
        asks({ login: " /S", role: "viewer", add_user }) == "Share /ada/plan with anyone who has its share link (viewer)",
        "the link, with add_user"
      );
      assert(
        asks({ login: "/s", reset_link: true, add_user }) == "Reset /ada/plan's share link: the old link stops working",
        "a reset, with add_user"
      );
    }
    assert(
      asks({ login: "bob", role: "viewer", add_user: true }) == "Let bob sign in to this server, and share /ada/plan with them",
      "a person with add_user asks as before"
    );

    // 8. A list that is behind changes nothing: a change of the link's role, or of everyone's, that names the role the
    // list shows (from_role) is refused where the share has another role now, or is off; so a share that was turned
    // off elsewhere is not made again by a lower role chosen in a list from before.
    const roles = async () => [await s.dir.role(doc.id, "/s"), await s.dir.role(doc.id, "*"), await links()];
    const share = (args: Record<string, unknown>) => as(ada, "share_document", { document: "plan", ...args });
    await share({ login: "/s", role: "editor" });
    await share({ login: "*", role: "editor" });
    same(await roles(), ["editor", "editor", 1], "the list's two shares");
    await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, "/s", null));
    await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, "*", null));
    for (const [login, what] of [
      ["/s", "the share link"],
      [" /S", "the share link"],
      ["*", "the share with everyone"],
      ["@*", "the share with everyone"],
    ]) {
      const behind = await share({ login, role: "viewer", from_role: "editor" });
      assert(
        behind.status == 409 && behind.error == `Changed elsewhere: ${what} is off now. Nothing changed.`,
        `a list that is behind lowers "${login}": ${behind.status} ${behind.error}`
      );
    }
    same(await roles(), [null, null, 0], "and makes no share again");
    // The list that shows none makes one; one that shows none where there is one changes nothing.
    assert((await share({ login: "/s", role: "viewer", from_role: "none" })).status == 200, "from none makes the link");
    assert((await share({ login: "*", role: "viewer", from_role: "none" })).status == 200, "from none shares with everyone");
    const made8 = await link();
    const twice = await share({ login: "/s", role: "editor", from_role: "none" });
    assert(
      twice.status == 409 && twice.error == "Changed elsewhere: the share link is viewer now. Nothing changed.",
      `from none where there is one: ${twice.error}`
    );
    assert((await share({ login: "*", role: "none", from_role: "editor" })).status == 409, "nor turns off from another role");
    same(await roles(), ["viewer", "viewer", 1], "nothing changed");
    // The role it has: the change goes through, and the link stays the same link.
    assert((await share({ login: "/s", role: "commenter", from_role: "viewer" })).status == 200, "from the role it has");
    assert((await share({ login: "*", role: "none", from_role: "viewer" })).status == 200, "everyone off, from the role it has");
    same([...(await roles()), (await link()) == made8], ["commenter", null, 1, true], "changed");
    // A reset from a list that is behind is refused the same way; a person's share takes no from_role.
    const stale = await share({ login: "/s", reset_link: true, from_role: "editor" });
    assert(stale.status == 409 && (await link()) == made8, "a reset from a list that is behind resets nothing");
    assert((await share({ login: "cy", role: "viewer", from_role: "editor" })).status == 200, "a person's share reads no from_role");
    // A link's permission that a failed write left with no link: there is nothing to reset, and a reset makes none.
    // (Another document's link is not this one's.)
    await s.dir.add({ id: "doclnk22", owner: "ada", title: "Other", slug: "other", created: 1000 });
    await Effect.runPromise(s.dir.share({ login: "ada" }, "doclnk22", "/s", "viewer"));
    await s.sql.run("DELETE FROM share_links WHERE doc_id = ?1", doc.id);
    const orphan = await share({ login: "/s", reset_link: true });
    assert(orphan.status == 409 && orphan.error!.startsWith("This document has no share link to reset"), "no link, no reset");
    assert((await links()) == 1 && (await s.dir.links.token(doc.id)) == null, "and none is made");

    // 9. Reading by a link signed out is the admins' switch: people and the owner's ls answer it, only an admin
    // sets it, only while users may share by link, and each switch of that turns it off.
    const admin: Caller = { dir: s.dir, who: { login: "tester", admin: true }, platform: s.platform };
    type Everyone = { publicSharing: boolean; signedOutLinks: boolean; organization: { name: string | null } | null; before?: boolean };
    const access = (args: Record<string, unknown>, by = admin) =>
      runOperation(op("set_access"), args, by).then(
        (r) => r as Everyone,
        (e: { status?: number; message: string }) => `${e.status}: ${e.message}`
      );
    const now = async () => [
      ((await runOperation(op("people"), {}, admin)) as Everyone).signedOutLinks,
      (await as(ada, "ls", { document: "plan" })).result.access.signedOutLinks,
      await s.dir.config.stored("signed_out_links"),
    ];
    same(await now(), [false, false, null], "a server starts with signed-out reading off");
    assert((await as(ada, "set_access", { action: "signed_out", on: true })).status == 403, "no user turns it on");
    same(await access({ action: "signed_out", on: 1 }), "400: signed_out needs on: true or false.", "on is true or false");
    same(
      await access({ action: "signed_out", on: true }),
      { signIn: "people", publicSharing: true, signedOutLinks: true, organization: { name: null }, before: false },
      "on"
    );
    same(await now(), [true, true, "true"], "people and ls answer it");
    same(
      await access({ action: "signed_out", on: false }),
      { signIn: "people", publicSharing: true, signedOutLinks: false, organization: { name: null }, before: true },
      "off"
    );
    await access({ action: "signed_out", on: true });
    same(
      await access({ action: "public", on: false }),
      { signIn: "people", publicSharing: false, signedOutLinks: false, organization: { name: null }, before: true },
      "off with it"
    );
    same(await now(), [false, false, null], "the off of sharing by link turns it off");
    const whileOn = "400: signed_out_links is set only while public_sharing is true.";
    same(await access({ action: "signed_out", on: true }), whileOn, "not while users may not share by link");
    const byKey = await runOperation(op("set_setting"), { key: "signed_out_links", value: true }, admin).then(
      () => null,
      (e: Error) => e.message
    );
    assert(byKey == whileOn.slice(5), `nor by the setting's key: ${byKey}`);
    await access({ action: "public", on: true });
    same(await now(), [false, false, null], "on again leaves it off");
    const words = (args: Record<string, unknown>) => op("set_access").asks!(args);
    assert(
      words({ action: "signed_out", on: true }) ==
        "Let people who aren't signed in view each document that has a share link, with the link" &&
        words({ action: "signed_out", on: false }) == "Stop people who aren't signed in from opening share links",
      "an agent asks its admin in these words"
    );
    // With single sign-on nobody opens a document before they sign in: it can't be turned on, by either tool.
    const ssoSql = memory();
    const sso = new Directory(ssoSql, { admins: ["ada"], providers: [SSO], defaults: { public_sharing: true } });
    const there: Caller = { dir: sso, who: { login: "ada", admin: true } };
    const no = "With single sign-on, nobody opens a document before they sign in. Nothing changed.";
    same(await access({ action: "signed_out", on: true }, there), `409: ${no}`, "single sign-on refuses it");
    const key = await runOperation(op("set_setting"), { key: "signed_out_links", value: true }, there).then(
      () => null,
      (e: Error) => e.message
    );
    assert(key == no && (await sso.config.stored("signed_out_links")) == null, `single sign-on refuses the key too: ${key}`);
    // (Only that key: another setting is set there as anywhere.)
    const feedback = await runOperation(op("set_setting"), { key: "feedback", value: true }, there).then(
      () => sso.config.stored("feedback"),
      (e: Error) => e.message
    );
    assert(feedback == "true", `single sign-on sets another setting: ${feedback}`);
    same(
      await access({ action: "signed_out", on: false }, there),
      { signIn: "anyone", publicSharing: true, signedOutLinks: false, organization: { name: null }, before: false },
      "off is no change there"
    );
    // (Single sign-on is an organization with no name of its own, until the admins give it one.)
    await runOperation(op("set_setting"), { key: "organization_name", value: "Example Org" }, there);
    same(
      ((await runOperation(op("people"), {}, there)) as { organization: unknown }).organization,
      { name: "Example Org" },
      "single sign-on: the admins' name for it"
    );
    // (Also where the rule that was set before single sign-on let anyone in: the provider decides now.)
    await ssoSql.run(`INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('sign_in', '"anyone"', 1, 'ada')`);
    sso.config.forget();
    same(
      [await sso.config.get("sign_in"), ((await runOperation(op("people"), {}, there)) as { organization: unknown }).organization],
      ["anyone", { name: "Example Org" }],
      "single sign-on is an organization whatever the rule set before it says"
    );
    // (Nor does a group that was set before single sign-on name it.)
    await ssoSql.run(`INSERT INTO access_rules (kind, value, created) VALUES ('workspace', 'old.example.com', 1)`);
    sso.rules.forget();
    await runOperation(op("set_setting"), { key: "organization_name", reset: true }, there);
    same(
      [
        (await sso.rules.all()).map((r) => r.value),
        ((await runOperation(op("people"), {}, there)) as { organization: unknown }).organization,
      ],
      [["old.example.com"], { name: null }],
      "single sign-on with no name: everyone on this server, whatever group was set before it"
    );

    // 10. A share with everyone ("*") is with everyone who can sign in to this server: signed in, at the document's
    // address, with its role; never signed out; whatever link sharing says. Where anyone may sign in there is no
    // such share: refused, and one made before counts nothing until not everyone may sign in again.
    const out = async () => (await s.fetch("/ada/plan", { headers: { Cookie: "erga_signed_out=1" }, redirect: "manual" })).status;
    const org = async () => [
      ((await runOperation(op("people"), {}, admin)) as Everyone).organization,
      // (Asked as the operation: under a group ada, no member of it, has no session to ask with.)
      ((await runOperation(op("ls"), { document: doc.id }, { ...admin, who: { login: "ada" } })) as { access: Everyone }).access
        .organization,
    ];
    const rule = (r: string) => runOperation(op("set_access"), { action: "sign_in", rule: r, proceed: true }, admin);
    await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, "/s", null));
    await Effect.runPromise(s.dir.share({ login: "ada" }, doc.id, "cy", null));
    assert((await page(cy)) == 403 && (await out()) == 302, "before: not cy's, and nobody's signed out");
    const all = await share({ login: "*", role: "editor" });
    assert(all.status == 200 && !("link" in all.result), `shared with everyone: ${all.status} ${all.error}`);
    const cys = await s.fetch("/ada/plan", { headers: { Cookie: cy.cookie } });
    assert(cys.status == 200 && (await cys.text()).includes('name="erga-base"'), "cy, signed in, opens it with the role (editor)");
    assert((await out()) == 302, "signed out it opens for nobody");
    assert(
      (await s.fetch(`/d/${doc.id}/files/index.html`, { headers: { Cookie: "erga_signed_out=1", "x-erga-parent-fetch": "1" } })).status ==
        401,
      "nor its files"
    );
    same(await org(), [{ name: null }, { name: null }], "the listed people: everyone on this server");
    // Link sharing off: the share stays and counts (it is no link).
    await Effect.runPromise(s.dir.setPublicSharing({ login: "tester", admin: true }, false));
    assert((await page(cy)) == 200 && (await s.dir.role(doc.id, "*")) == "editor", "link sharing off changes nothing of it");
    await Effect.runPromise(s.dir.setPublicSharing({ login: "tester", admin: true }, true));
    // Anyone may sign in: the share counts nothing, is not deleted, and none is made; the answers say there is none.
    await rule("anyone");
    assert((await page(cy)) == 403 && (await s.dir.role(doc.id, "*")) == "editor", "anyone signs in: it counts nothing, and stays");
    same(await org(), [null, null], "no organization where anyone signs in");
    const open = await share({ login: "*", role: "viewer" });
    assert(
      open.status == 403 &&
        open.error ==
          "This server lets anyone sign in, so a document can't be shared with everyone on it. Share it with people by their login, or by its share link." &&
        (await s.dir.role(doc.id, "*")) == "editor",
      `refused where anyone signs in: ${open.status} ${open.error}`
    );
    // A group decides: it counts again, and the organization has the group's name, or the admins' own for it.
    await runOperation(op("set_access"), { action: "group", kind: "workspace", value: "example.org", proceed: true }, admin);
    await rule("group");
    assert((await s.dir.role(doc.id, "*")) == "editor", "the share is as it was");
    same(await org(), [{ name: "example.org" }, { name: "example.org" }], "a group: its own name");
    await runOperation(op("set_setting"), { key: "organization_name", value: "  Example   Org " }, admin);
    same(await org(), [{ name: "Example Org" }, { name: "Example Org" }], "the admins' name for it");
    const long = await runOperation(op("set_setting"), { key: "organization_name", value: "x".repeat(61) }, admin).then(
      () => null,
      (e: Error) => e.message
    );
    assert(long?.includes("60 characters"), `a name of 61 characters: ${long}`);
    const notText = await Effect.runPromise(s.dir.config.set(admin.who, "organization_name", 5)).then(
      () => null,
      (e: Error) => e.message
    );
    assert(notText?.includes("must be a string"), `a name that is no text: ${notText}`);
    assert((await Effect.runPromise(s.dir.config.set(admin.who, "organization_name", null))).value === "", "null is no name");
    await runOperation(op("set_setting"), { key: "organization_name", value: "Example Org" }, admin);
    // (Asked as the operation: under a group ada, no member of it, has no session to ask with.)
    const odd = await runOperation(
      op("share_document"),
      { document: doc.id, login: "a b", role: "viewer" },
      { ...admin, who: { login: "ada" } }
    ).then(
      () => null,
      (e: Error) => e.message
    );
    assert(
      odd == `"a b" isn't a username or an email address (or "*" for everyone who can sign in to this server).`,
      `a login that is none: ${odd}`
    );
    await rule("people");
    same(await org(), [{ name: null }, { name: null }], "the listed people: everyone on this server, whatever the name");
    // (cy came in while the server let everyone in, as a new local server does; now cy is one of the listed people.)
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "cy", "user"));
    const counts = await page(await signIn(s, "cy"));
    assert(counts == 200, `and the share counts again: ${counts}`);
    await rule("group");
    same(await org(), [{ name: "Example Org" }, { name: "Example Org" }], "a group again: the name is kept");
    await runOperation(op("set_setting"), { key: "organization_name", reset: true }, admin);
    same(await org(), [{ name: "example.org" }, { name: "example.org" }], "no name: the group's own again");
    await runOperation(op("set_access"), { action: "group", proceed: true }, admin);
    same(await org(), [{ name: null }, { name: null }], "no group yet: everyone on this server");
    // (What an agent reads of the two settings says so.)
    const says = async (key: string) => (await Effect.runPromise(s.dir.config.entry(key))).values ?? "";
    assert(
      (await says("public_sharing")).includes("A share with everyone on this server is no link: it stays.") &&
        (await says("organization_name")).includes('says "Everyone in <name>"'),
      "the settings' own words for an agent"
    );
    // Another isolate, with its own memory of the settings, which is a moment behind: anyone may sign in now, and link
    // sharing is off. It refuses a share with everyone, and a link, by what the database says, not by what it remembers.
    const isolate = async () => {
      const dir = new Directory(s.sql, {
        admins: ["tester"],
        local: true,
        defaults: { public_sharing: true },
        credentialSecret: "a-secret",
      });
      assert((await dir.org()) && (await dir.sharing()), "the other isolate knows an organization, and link sharing");
      return dir;
    };
    // (One isolate for each share: a fresh read of one setting brings its memory of the others up to date.)
    const behind = [await isolate(), await isolate()];
    await rule("anyone");
    await runOperation(op("set_setting"), { key: "public_sharing", value: false }, admin);
    for (const dir of behind) assert((await dir.org()) && (await dir.sharing()), "its memory is behind");
    const shares = (dir: Directory, login: string) =>
      Effect.runPromise(dir.share({ login: "ada" }, doc.id, login, "viewer")).then(
        () => "made",
        (e: Error) => e.message
      );
    same(
      [await shares(behind[0], "*"), await shares(behind[1], "/s")],
      [
        "This server lets anyone sign in, so a document can't be shared with everyone on it. Share it with people by their login, or by its share link.",
        "Link sharing is off on this server: a document has no share link. Share it with people by their login. An admin can turn link sharing on, on the Access page.",
      ],
      "an isolate that is behind refuses both by the database"
    );
    await runOperation(op("set_setting"), { key: "public_sharing", value: true }, admin);
    // Where anyone may sign in, taking the share away is still fine.
    await rule("anyone");
    await runOperation(op("share_document"), { document: doc.id, login: "*", role: "none" }, { ...admin, who: { login: "ada" } });
    assert((await s.dir.role(doc.id, "*")) == null, "taken away where anyone signs in");
  } finally {
    await disposeServer(s);
  }
}
