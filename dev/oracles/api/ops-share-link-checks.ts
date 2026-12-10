// A document's share link through the server's API, as the pages and the agents call it (share_document, and a link
// as a tool's `document`), on the tests' server with its gate and hosts: wired into api-ops-docs-files.oracle.test.ts.
// The link shows a document to whoever opens it, so each answer that has it, and each person it opens for, is checked.

import { Directory } from "../../../server/directory/directory.ts";
import { OPERATIONS, runOperation, type Caller } from "../../../server/operations/index.ts";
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
    const [ada, bob, cy] = await Promise.all(["ada", "bob", "cy"].map((l) => signIn(s, l)));
    const doc = (await s.dir.add({ id: "doclnk11", owner: "ada", title: "Plan", slug: "plan", created: 1000 })).doc;
    await s.platform.docs.create(doc, { "index.html": "<h1>Plan</h1>" }, "index.html", { expires: null });
    const as = (who: { cookie: string }, name: string, args: Record<string, unknown>) => runTool(s, name, args, { cookie: who.cookie });
    const page = async (who: { cookie: string }) => (await s.fetch("/ada/plan", { headers: { Cookie: who.cookie } })).status;
    const link = async () => `${ROOT}/s/#${await s.dir.links.token(doc.id)}`;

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
    assert(made.result.anyoneWithLink === false, "the link is no share with anyone");
    assert((await as(ada, "ls", { document: "plan" })).result.access.link == first, "ls answers the link to its owner's page");
    /** How many share links the server has, as an admin reads it (people). */
    const links = async () =>
      (
        (await runOperation(op("people"), {}, { dir: s.dir, who: { login: "tester", admin: true }, platform: s.platform })) as {
          shareLinks: number;
        }
      ).shareLinks;
    assert((await links()) == 1, "an admin reads how many share links there are");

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

    // 6. Turned off: no link to read; and where the server lets nobody share by link, the link is refused as "*" is.
    await as(bob, "ls", { document: await link() });
    assert((await page(bob)) == 200, "bob holds the new link");
    const off = await as(ada, "share_document", { document: "plan", login: "/s", role: "none" });
    assert(off.status == 200 && !("link" in off.result) && (await page(bob)) == 403 && (await links()) == 0, "the link is off");
    // With no link there is nothing to reset: refused, and no link is made (a dialog that is behind turns none on).
    const none = await as(ada, "share_document", { document: "plan", login: "/s", role: "editor", reset_link: true });
    assert(none.status == 409 && none.error!.startsWith("This document has no share link to reset"), "no link, no reset");
    assert((await links()) == 0 && (await s.dir.role(doc.id, "/s")) == null, "and none is made");
    await s.dir.setPublicSharing({ login: "tester", admin: true }, false);
    const [byLink, byStar] = await Promise.all(
      ["/s", "*"].map((login) => as(ada, "share_document", { document: "plan", login, role: "viewer" }))
    );
    assert(byLink.status == 403 && byLink.error == byStar.error && byLink.error!.startsWith("Public sharing is off"), "refused while off");

    // 7. An agent asks its person before it shares by the link, and not before it turns the link off.
    const asks = (args: Record<string, unknown>) => op("share_document").asks!({ document: "/ada/plan", ...args });
    assert(asks({ login: "/s", role: "editor" }) == "Share /ada/plan with anyone who has its share link (editor)", "asks for the link");
    assert(asks({ login: "/s", role: "none" }) === null, "turning it off asks nothing");
    assert(asks({ login: "*", role: "viewer" }) == "Share /ada/plan with anyone who has the link (viewer)", "asks for anyone");
    for (const more of [{ role: "editor" }, { role: "none" }, {}])
      assert(
        asks({ login: " /S", reset_link: true, ...more }) == "Reset /ada/plan's share link: the old link stops working",
        "a reset asks"
      );
    assert(asks({ login: "cy", role: "viewer", reset_link: true }) === null, "reset_link with a person asks nothing");
    // In every spelling that the share reads as the link or as anyone: each one makes the share, so each one asks.
    await s.dir.setPublicSharing({ login: "tester", admin: true }, true);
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
      assert(asks({ login, role: "editor" })?.startsWith("Share /ada/plan with anyone who has "), `"${login}" asks first`);
      assert(asks({ login, role: "none" }) === null, `"${login}" off asks nothing`);
      await s.dir.share({ login: "ada" }, doc.id, read, null);
    }
    // Where the login is the link or anyone, the question names that, also with add_user (which lets no "*" sign in).
    for (const add_user of [true, false]) {
      assert(asks({ login: "*", role: "editor", add_user }) == "Share /ada/plan with anyone who has the link (editor)", "anyone, add_user");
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

    // 8. A list that is behind changes nothing: a change of the link's role, or of anyone's, that names the role the
    // list shows (from_role) is refused where the share has another role now, or is off; so a share that was turned
    // off elsewhere is not made again by a lower role chosen in a list from before.
    const roles = async () => [await s.dir.role(doc.id, "/s"), await s.dir.role(doc.id, "*"), await links()];
    const share = (args: Record<string, unknown>) => as(ada, "share_document", { document: "plan", ...args });
    await share({ login: "/s", role: "editor" });
    await share({ login: "*", role: "editor" });
    same(await roles(), ["editor", "editor", 1], "the list's two shares");
    await s.dir.share({ login: "ada" }, doc.id, "/s", null);
    await s.dir.share({ login: "ada" }, doc.id, "*", null);
    for (const [login, what] of [
      ["/s", "the share link"],
      [" /S", "the share link"],
      ["*", "the share with anyone"],
      ["@*", "the share with anyone"],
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
    assert((await share({ login: "*", role: "viewer", from_role: "none" })).status == 200, "from none shares with anyone");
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
    assert((await share({ login: "*", role: "none", from_role: "viewer" })).status == 200, "anyone off, from the role it has");
    same([...(await roles()), (await link()) == made8], ["commenter", null, 1, true], "changed");
    // A reset from a list that is behind is refused the same way; a person's share takes no from_role.
    const stale = await share({ login: "/s", reset_link: true, from_role: "editor" });
    assert(stale.status == 409 && (await link()) == made8, "a reset from a list that is behind resets nothing");
    assert((await share({ login: "cy", role: "viewer", from_role: "editor" })).status == 200, "a person's share reads no from_role");
    // A link's permission that a failed write left with no link: there is nothing to reset, and a reset makes none.
    // (Another document's link is not this one's.)
    await s.dir.add({ id: "doclnk22", owner: "ada", title: "Other", slug: "other", created: 1000 });
    await s.dir.share({ login: "ada" }, "doclnk22", "/s", "viewer");
    await s.sql.run("DELETE FROM share_links WHERE doc_id = ?1", doc.id);
    const orphan = await share({ login: "/s", reset_link: true });
    assert(orphan.status == 409 && orphan.error!.startsWith("This document has no share link to reset"), "no link, no reset");
    assert((await links()) == 1 && (await s.dir.links.token(doc.id)) == null, "and none is made");

    // 9. Reading by a link signed out is the admins' switch: people and the owner's ls answer it, only an admin
    // sets it, only while users may share by link, and each switch of that turns it off.
    const admin: Caller = { dir: s.dir, who: { login: "tester", admin: true }, platform: s.platform };
    type Everyone = { publicSharing: boolean; signedOutLinks: boolean; before?: boolean };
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
      { signIn: "people", publicSharing: true, signedOutLinks: true, before: false },
      "on"
    );
    same(await now(), [true, true, "true"], "people and ls answer it");
    same(
      await access({ action: "signed_out", on: false }),
      { signIn: "people", publicSharing: true, signedOutLinks: false, before: true },
      "off"
    );
    await access({ action: "signed_out", on: true });
    same(
      await access({ action: "public", on: false }),
      { signIn: "people", publicSharing: false, signedOutLinks: false, before: true },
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
    const sso = new Directory(memory(), { admins: ["ada"], providers: [SSO], defaults: { public_sharing: true } });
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
      { signIn: "anyone", publicSharing: true, signedOutLinks: false, before: false },
      "off is no change there"
    );
  } finally {
    await disposeServer(s);
  }
}
