// How many times a document's view asks the database (server/documents/view.ts): a reader's options come with the
// document's row, a view kept a moment ago asks nothing (but a share link's reader, signed out: asked each time), and
// the session and the row are asked for at the same time.

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import { Directory, type Param, type Sql } from "../../../server/directory/index.ts";
import { documentRoutes, forgetDecisions } from "../../../server/documents/index.ts";
import { respond } from "../../../server/http.ts";
import { signInCookiesFor } from "../../../server/identity/caller.ts";
import { gated, sessionOf } from "../../../server/identity/index.ts";
import { OPERATIONS, runOperation } from "../../../server/operations/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { linkReader } from "../../helpers/link-reader";
import { memory } from "../../helpers/memory-sql";

/** A server with a quiet document of ada's (`id`, its own address in each test: the views kept are the module's), which bo views; its database counts its reads. */
async function server(id: string) {
  const sql = memory();
  const seen = { reads: 0, queries: [] as string[] };
  const counted: Sql = { ...sql, all: <T>(q: string, ...p: Param[]) => (seen.reads++, seen.queries.push(q), sql.all<T>(q, ...p)) };
  const dir = new Directory(counted, { admins: ["root"], defaults: { public_sharing: true }, credentialSecret: "a-secret" });
  const root = { login: "root", admin: true };
  for (const login of ["ada", "bo"]) await Effect.runPromise(dir.users.add(root, login));
  const { doc } = await dir.add({ id, owner: "ada", title: `Plan ${id}`, created: 1, expires: null });
  await Effect.runPromise(dir.share({ login: "ada" }, doc.id, "bo", "viewer"));
  let session: (request: Request) => Promise<Session | null> = async (request) => {
    const login = new URL(request.url).searchParams.get("user");
    return login && (await dir.users.signedIn(login)) ? { login, name: login } : null;
  };
  const platform = {
    sessionOf: (request: Request) => session(request),
    directory: dir,
    secret: "secret-".repeat(6),
    dev: () => false,
    pagesDomain: () => "erga-pages.test",
    signIn: { mode: "oauth" },
    deploy: { cloudflare: false },
    edge: { cache: null, background: (work: Promise<unknown>) => void work.catch(() => {}) },
    docs: {
      // The document's host decides on its own copy of the permissions: no question to the database.
      view: async (_id: string, who: { login: string } | null) => ({
        role: !who || who.login == "bo" ? "viewer" : null,
        name: null,
        test: false,
        ver: "v1",
        file: "index.html",
        canonical: "",
        quiet: true,
      }),
    },
  } as unknown as Platform;
  const view = (path: string) => respond(documentRoutes, new Request(`https://erga.test${path}`), platform);
  return {
    seen,
    dir,
    doc,
    view,
    root,
    platform,
    sessionIs: (f: typeof session) => {
      session = f;
    },
  };
}

test("a reader's view asks for the document one time, and a second view a moment later asks nothing", async () => {
  const { seen, dir, doc, view } = await server("viewone1");
  // bo's account and the settings are remembered from another page.
  await dir.users.signedIn("bo");
  await dir.config.get("feedback");
  seen.reads = 0;
  const first = await view(`/ada/${doc.slug}?user=bo`);
  expect([first.status, seen.reads]).toEqual([200, 1]);
  seen.reads = 0;
  expect([(await view(`/ada/${doc.slug}?user=bo`)).status, seen.reads]).toEqual([200, 0]);
});

test("signed out, a share with everyone opens nothing; a share link's reader is asked each time, and no view of theirs is kept", async () => {
  const { seen, dir, doc, view, root, platform } = await server("viewtwo2");
  const at = `/ada/${doc.slug}`;
  expect((await view(at)).status).toBe(302);
  await Effect.runPromise(dir.share({ login: "ada" }, doc.id, "*", "viewer"));
  forgetDecisions(doc.id);
  expect((await view(at)).status).toBe(302);
  const Cookie = await linkReader(platform, "https://erga.test", doc.id, "ada", "root");
  const read = () => respond(documentRoutes, new Request(`https://erga.test${at}`, { headers: { Cookie } }), platform);
  expect((await read()).status).toBe(200);
  seen.reads = 0;
  expect([(await read()).status, seen.reads > 0]).toEqual([200, true]);
  // Nothing was kept for nobody: with no cookie the address still asks for a sign-in.
  expect((await view(at)).status).toBe(302);
  // The server stops link sharing: the reader is out at the next request.
  await Effect.runPromise(dir.config.set(root, "public_sharing", false));
  expect((await read()).status).toBe(302);
});

test("the session and the document's row are asked for at the same time", async () => {
  const { seen, doc, view, sessionIs } = await server("viewthr3");
  // The session answers only after the row was asked for: in sequence, it never would.
  sessionIs(async () => {
    for (let i = 0; i < 50 && !seen.queries.some((q) => q.includes("slug_history")); i++) await new Promise((r) => setTimeout(r, 1));
    return seen.queries.some((q) => q.includes("slug_history")) ? { login: "bo", name: "bo" } : null;
  });
  expect((await view(`/ada/${doc.slug}`)).status).toBe(200);
});

test("deleting and recreating a document at the same slug evicts both isolate memory and edge cache", async () => {
  const sql = memory();
  const dir = new Directory(sql, { admins: ["root"], defaults: { public_sharing: true }, credentialSecret: "a-secret" });
  await Effect.runPromise(dir.users.add({ login: "root", admin: true }, "ada", { role: "admin" }));
  const edgeStore = new Map<string, Response>();
  const bg: Promise<unknown>[] = [];
  const alive = new Set<string>();
  const session: Session = { login: "ada", name: "Ada", admin: true };
  const platform = {
    sessionOf: async () => session,
    directory: dir,
    secret: "secret-".repeat(6),
    dev: () => false,
    deploy: { app: "erga.test", domains: [], version: null, deployer: null },
    pagesDomain: () => "erga-pages.test",
    signIn: { mode: "oauth", devLogin: null, encryptionKey: null },
    edge: {
      cache: {
        match: async (k: string) => edgeStore.get(k)?.clone(),
        put: async (k: string, r: Response) => {
          edgeStore.set(k, r.clone());
        },
        delete: async (k: string) => edgeStore.delete(k),
      },
      background: (work: Promise<unknown>) => {
        bg.push(work.catch(() => {}));
      },
      siteRecheckMs: 0,
    },
    docs: {
      create: async (doc: { id: string }) => {
        alive.add(doc.id);
        return true;
      },
      delete: async (doc: { id: string }) => {
        alive.delete(doc.id);
        await dir.remove(doc.id);
        return true;
      },
      view: async (id: string) =>
        alive.has(id) ? { role: "owner", name: null, ver: `v-${id}`, file: "index.html", canonical: "", quiet: true } : null,
    },
  } as unknown as Platform;

  const caller = {
    dir,
    who: { login: "ada", admin: true },
    name: "Ada",
    origin: "https://erga.test",
    platform,
  };
  const callOp = (name: string, args: Record<string, unknown>) => runOperation(OPERATIONS.find((o) => o.name == name)!, args, caller);
  const first = (await callOp("create_document", { title: "Same Slug", slug: "same-slug", files: { "index.html": "<h1>A</h1>" } })) as {
    id: string;
    address: string;
  };
  const r1 = await respond(documentRoutes, new Request(`https://erga.test${first.address}`), platform);
  await Promise.all(bg.splice(0));
  expect(r1.status).toBe(200);
  expect(await r1.text()).toContain(`meta name="erga-doc" content="${first.id}"`);
  expect(edgeStore.size).toBeGreaterThan(0);

  // Delete the first document, then immediately create a second document at the exact same slug.
  await callOp("delete_document", { document: first.id });
  // Stale edge-cache entry for the deleted document must be evicted so other isolates cannot serve it either.
  expect(edgeStore.size).toBe(0);

  const second = (await callOp("create_document", { title: "Same Slug", slug: "same-slug", files: { "index.html": "<h1>B</h1>" } })) as {
    id: string;
    address: string;
  };
  expect(second.address).toBe(first.address);
  expect(second.id).not.toBe(first.id);

  const r2 = await respond(documentRoutes, new Request(`https://erga.test${second.address}`), platform);
  expect(r2.status).toBe(200);
  const html2 = await r2.text();
  expect(html2).toContain(`meta name="erga-doc" content="${second.id}"`);
  expect(html2).not.toContain(`meta name="erga-doc" content="${first.id}"`);

  // Even when a previous doc expired out-of-band (leaving a stale edge entry), creating a new doc at the same slug evicts it.
  await Promise.all(bg.splice(0));
  expect(edgeStore.size).toBeGreaterThan(0);
  alive.delete(second.id);
  await dir.remove(second.id);
  const third = (await callOp("create_document", { title: "Same Slug", slug: "same-slug", files: { "index.html": "<h1>C</h1>" } })) as {
    id: string;
    address: string;
  };
  expect(edgeStore.size).toBe(0);
  const r3 = await respond(documentRoutes, new Request(`https://erga.test${third.address}`), platform);
  expect(await r3.text()).toContain(`meta name="erga-doc" content="${third.id}"`);
});

test("parent-fetch /d/<id>/files/* loads doc+permissions in 1 query overlapped with sessionOf; a share link's reader, signed out, asks no view", async () => {
  const sql = memory();
  const seen = { reads: 0, queries: [] as string[] };
  const counted: Sql = { ...sql, all: <T>(q: string, ...p: Param[]) => (seen.reads++, seen.queries.push(q), sql.all<T>(q, ...p)) };
  const dir = new Directory(counted, { admins: ["root"], defaults: { public_sharing: true }, credentialSecret: "a-secret" });
  const root = { login: "root", admin: true };
  await Effect.runPromise(dir.users.add(root, "ada", { role: "user" }));
  await Effect.runPromise(dir.users.add(root, "bo", { role: "user" }));
  const { doc } = await dir.add({ id: "pffile01", owner: "ada", title: "Deck", created: 1, expires: null });
  await Effect.runPromise(dir.share({ login: "ada" }, doc.id, "bo", "viewer"));
  await Effect.runPromise(dir.share({ login: "ada" }, doc.id, "*", "viewer"));
  await dir.users.signedIn("bo");

  let viewCalls = 0;
  let fetchCalls = 0;
  let sessionImpl: (req: Request) => Promise<Session | null> = async () => ({ login: "bo", name: "Bo" });
  const platform = {
    sessionOf: (req: Request) => sessionImpl(req),
    directory: dir,
    secret: "secret-".repeat(6),
    dev: () => false,
    pagesDomain: () => "erga-pages.test",
    signIn: { mode: "oauth" },
    deploy: { cloudflare: false },
    edge: { cache: null, background: (work: Promise<unknown>) => void work.catch(() => {}) },
    docs: {
      view: async () => {
        viewCalls++;
        return { role: "viewer", name: null, ver: "v1", file: "index.html", canonical: "", quiet: true };
      },
      fetch: async () => {
        fetchCalls++;
        return new Response("body{color:black}", { status: 200, headers: { "Content-Type": "text/css; charset=utf-8" } });
      },
    },
  } as unknown as Platform;

  const pfReq = (rel: string, cookie: Record<string, string> = {}) =>
    respond(
      documentRoutes,
      new Request(`https://erga.test/d/${doc.id}/files/${rel}`, {
        headers: { "X-Erga-Parent-Fetch": "1", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty", ...cookie },
      }),
      platform
    );

  // 1. Signed-in file request overlaps directory.load(id) with sessionOf and uses exactly 1 directory query.
  seen.reads = 0;
  seen.queries.length = 0;
  sessionImpl = async () => {
    for (let i = 0; i < 50 && !seen.queries.some((q) => q.includes("p_login")); i++) await new Promise((r) => setTimeout(r, 1));
    return seen.queries.some((q) => q.includes("p_login")) ? { login: "bo", name: "Bo" } : null;
  };
  const signedRes = await pfReq("style.css");
  expect([signedRes.status, seen.reads]).toEqual([200, 1]);

  // 2. Signed out, the share with everyone opens no file (401 without calling the document). A share link's reader's
  //    file reads make 0 docs.view calls and 1 docs.fetch call each.
  sessionImpl = async () => null;
  expect([(await pfReq("style.css")).status, viewCalls, fetchCalls]).toEqual([401, 0, 1]);
  const reader = { Cookie: await linkReader(platform, "https://erga.test", doc.id, "ada", "root") };
  for (const rel of ["index.html", "style.css", "logo.png"]) {
    const prevFetch = fetchCalls;
    const r = await pfReq(rel, reader);
    expect([r.status, viewCalls, fetchCalls]).toEqual([200, 0, prevFetch + 1]);
  }

  // 3. The link turned off cuts the reader's file access off immediately (401 without calling the document).
  await Effect.runPromise(dir.share({ login: "ada" }, doc.id, "/s", null));
  const prevFetch = fetchCalls;
  const revoked = await pfReq("style.css", reader);
  expect([revoked.status, viewCalls, fetchCalls]).toEqual([401, 0, prevFetch]);
});

test("cold isolate Identities.find hydrates Users, maySignIn short-circuits explicit user access, and signedIn writes last_seen in background", async () => {
  const sql = memory();
  const root = { login: "root", admin: true };
  const setup = new Directory(sql, { admins: ["root"] });
  await Effect.runPromise(setup.users.add(root, "bob", { role: "user" }));
  const recent = Date.now() - 10_000;
  await sql.run("UPDATE users SET last_seen = ?2 WHERE login = ?1", "bob", recent);
  await sql.run("INSERT INTO identities (provider, subject, login, handle, created) VALUES ('github', '42', 'bob', 'bob', 1)");

  // Fresh isolate (empty caches) with bob seen 10s ago: find + signedIn = 1 SQL read, 0 writes.
  const seen = { reads: 0, writes: 0 };
  const counted: Sql = {
    all: <T>(q: string, ...p: Param[]) => (seen.reads++, sql.all<T>(q, ...p)),
    run: (q: string, ...p: Param[]) => (seen.writes++, sql.run(q, ...p)),
    batch: (s) => ((seen.writes += s.length), sql.batch(s)),
  };
  const cold = new Directory(counted, { admins: ["root"] });
  const id = await cold.identities.find("github", "42");
  expect(id?.login).toBe("bob");
  const bg: Promise<unknown>[] = [];
  const u = await cold.users.signedIn("bob", null, { background: (w) => bg.push(w) });
  expect(u?.login).toBe("bob");
  expect(await cold.users.allowed("bob")).toBe(true);
  expect([seen.reads, seen.writes, bg.length]).toEqual([1, 0, 0]);

  // Fresh isolate with bob's last_seen > 5 minutes ago: 1 SQL read (no re-SELECT), last_seen written in background.
  const oldSeen = Date.now() - 10 * 60_000;
  await sql.run("UPDATE users SET last_seen = ?2 WHERE login = ?1", "bob", oldSeen);
  seen.reads = 0;
  seen.writes = 0;
  const cold2 = new Directory(counted, { admins: ["root"] });
  await cold2.identities.find("github", "42");
  const u2 = await cold2.users.signedIn("bob", null, { background: (w) => bg.push(w) });
  expect(u2?.lastSeen).toBeGreaterThan(oldSeen);
  expect([seen.reads, bg.length]).toEqual([1, 1]);
  await Promise.all(bg);
  const [row] = await sql.all<{ last_seen: number }>("SELECT last_seen FROM users WHERE login = 'bob'");
  expect(row.last_seen).toBeGreaterThan(oldSeen);

  // The rule that came with the identity is what the isolate knows, with no query; a change here is known at once.
  seen.reads = 0;
  expect([await cold2.signIn(), seen.reads]).toEqual(["people", 0]);
  await Effect.runPromise(cold2.setSignIn(root, "anyone"));
  expect(await cold2.signIn()).toBe("anyone");
  await cold2.identities.find("github", "42");
  await Effect.runPromise(cold2.config.reset(root, "sign_in"));
  expect(await cold2.signIn()).toBe("people");
});

test("SSO gated() asks the database once for a request (1 identities.find, in sessionOf()); a sign-out ends that sign-in at once, and a new one is in", async () => {
  const sql = memory();
  const seen = { reads: 0, identityReads: 0 };
  const counted: Sql = {
    ...sql,
    all: <T>(q: string, ...p: Param[]) => {
      seen.reads++;
      if (q.includes("FROM identities")) seen.identityReads++;
      return sql.all<T>(q, ...p);
    },
  };
  const dir = new Directory(counted, { admins: ["root"] });
  const root = { login: "root", admin: true };
  await Effect.runPromise(dir.users.add(root, "bob", { role: "user" }));
  await sql.run("UPDATE users SET last_seen = ?2 WHERE login = ?1", "bob", Date.now());
  await sql.run(
    "INSERT INTO identities (provider, subject, login, handle, created) VALUES ('sso', 'sub-bob', 'bob', 'bob@example.com', 1)"
  );

  const secret = "test-sso-secret-1234567890-abcdef";
  const platform = {
    secret,
    directory: dir,
    dev: () => false,
    deploy: { app: "erga.example", domains: [], version: "test", deployer: null },
    pagesDomain: () => "erga-pages.example",
    edge: { cache: null, background: (w: Promise<unknown>) => void w.catch(() => {}), siteRecheckMs: 5000 },
    signIn: {
      mode: "gate" as const,
      at: "inside" as const,
      sso: {
        idp: { sso: { authorize: "https://idp.example/auth", client: "c1", scope: "openid email" } },
        exchange: async () => null,
      },
      devLogin: null,
      encryptionKey: null,
    },
    sessionOf: (r: Request) => sessionOf(platform, r),
  } as unknown as Platform;

  const url = new URL("https://erga.example/documents");
  const cookieHeader = (await signInCookiesFor(platform, url, { p: "sso", sub: "sub-bob", email: "bob@example.com", name: "Bob" }))
    .map((c) => c.split(";")[0])
    .join("; ");
  seen.reads = 0;
  seen.identityReads = 0;
  const req = new Request(url, { headers: { Cookie: cookieHeader } });
  const app = async (upstreamReq: Request) => {
    const sess = await platform.sessionOf(upstreamReq);
    return new Response(sess ? sess.login : "anon", { status: sess ? 200 : 401 });
  };
  const res = await gated(platform, req, app);
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("bob");
  // Budget: the gate asks the database nothing, and sessionOf() executes identities.find once (it hydrates Users and
  // short-circuits write access).
  expect([seen.identityReads, seen.reads]).toEqual([1, 1]);

  // Bob's sign-out (in another browser) ends this sign-in at the very next request through gated(): the app hears him
  // as nobody.
  const removedAt = Date.now();
  await dir.users.endSessions("bob", removedAt);
  const blocked = await gated(platform, req, app);
  expect([blocked.status, await blocked.text()]).toEqual([401, "anon"]);
  // It bans nobody: a sign-in made after it is in, at once.
  while (Date.now() <= removedAt);
  const again = (await signInCookiesFor(platform, url, { p: "sso", sub: "sub-bob", email: "bob@example.com", name: "Bob" }))
    .map((c) => c.split(";")[0])
    .join("; ");
  const back = await gated(platform, new Request(url, { headers: { Cookie: again } }), app);
  expect([back.status, await back.text()]).toEqual([200, "bob"]);
});

test("cross-isolate sign-out, role demotion, a role taken away, and a share link turned off take effect immediately on another isolate with warm caches", async () => {
  const sql = memory();
  const root = { login: "root", admin: true };
  // Separate Directory instances simulate two independent Worker isolates sharing one D1 database.
  const isoA = new Directory(sql, { admins: ["root"], defaults: { public_sharing: true }, credentialSecret: "a-secret" });
  const isoB = new Directory(sql, { admins: ["root"], defaults: { public_sharing: true }, credentialSecret: "a-secret" });

  await Effect.runPromise(isoA.users.add(root, "ada", { role: "admin" }));
  await Effect.runPromise(isoA.users.add(root, "bob", { role: "admin" }));
  await sql.run("UPDATE users SET last_seen = ?2 WHERE login = ?1", "bob", Date.now());
  await sql.run(
    "INSERT INTO identities (provider, subject, login, handle, created) VALUES ('sso', 'sub-bob', 'bob', 'bob@example.com', 1)"
  );
  const { doc } = await isoA.add({ id: "xiso0001", owner: "ada", title: "Shared", created: 1, expires: null });
  await Effect.runPromise(isoA.share({ login: "ada" }, doc.id, "bob", "editor"));

  // Warm Isolate B's caches: Users.known.
  await isoB.identities.find("sso", "sub-bob");
  expect(await isoB.users.isAdmin("bob")).toBe(true);

  let viewCalls = 0;
  let fetchCalls = 0;
  const platB = {
    sessionOf: async () => null,
    directory: isoB,
    secret: "secret-".repeat(6),
    dev: () => false,
    pagesDomain: () => "erga-pages.test",
    signIn: { mode: "oauth" },
    deploy: { cloudflare: false },
    edge: { cache: null, background: (w: Promise<unknown>) => void w.catch(() => {}) },
    docs: {
      view: async () => {
        viewCalls++;
        return { role: "viewer", name: null, ver: "v1", file: "index.html", canonical: "", quiet: true };
      },
      fetch: async () => {
        fetchCalls++;
        return new Response("body{}", { status: 200, headers: { "Content-Type": "text/css; charset=utf-8" } });
      },
    },
  } as unknown as Platform;

  // A browser that opened the document's share link signed out (on Isolate B).
  const Cookie = await linkReader(platB, "https://erga.test", doc.id, "ada", "root");
  const pfB = () =>
    respond(
      documentRoutes,
      new Request(`https://erga.test/d/${doc.id}/files/style.css`, {
        headers: { "X-Erga-Parent-Fetch": "1", "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty", Cookie },
      }),
      platB
    );

  // The link reader's file read on Isolate B makes 0 docs.view calls and 1 docs.fetch call.
  expect((await pfB()).status).toBe(200);
  expect([viewCalls, fetchCalls]).toEqual([0, 1]);

  // 1. Role demotion on Isolate A (admin -> user, no sign-out) is seen immediately on Isolate B's next Identities.find.
  await Effect.runPromise(isoA.users.setRole(root, "bob", "user"));
  await isoB.identities.find("sso", "sub-bob");
  expect(await isoB.users.isAdmin("bob")).toBe(false);

  // 2. A sign-out on Isolate A is seen immediately on Isolate B's next Identities.find (0 ms, no 10s stale cache): bob's
  //    sessions ended, and he may sign in as before. His explicit access taken away on Isolate A: Isolate B lets him in no more.
  await isoA.users.endSessions("bob");
  const found = await isoB.identities.find("sso", "sub-bob");
  expect(found!.sessionsEnded).toBeGreaterThan(0);
  expect(await isoB.users.allowed("bob")).toBe(true);
  await Effect.runPromise(isoA.users.add(root, "bob", { access: false }));
  await isoB.identities.find("sso", "sub-bob");
  expect(await isoB.users.allowed("bob")).toBe(false);
  expect(await isoB.users.signedIn("bob")).toBeNull();

  // 3. The share link turned off on Isolate A -> Isolate B refuses 401 immediately with 0 DO calls.
  await Effect.runPromise(isoA.share({ login: "ada" }, doc.id, "/s", null));
  const vBeforeDirect = viewCalls;
  const fBeforeDirect = fetchCalls;
  expect([(await pfB()).status, viewCalls, fetchCalls]).toEqual([401, vBeforeDirect, fBeforeDirect]);
});

test("settings asked for at the same moment share one read of the table; a fresh ask or a change reads again, and a read from before a change is not kept", async () => {
  const sql = memory();
  let reads = 0;
  // The next read of the table waits for this (one read only).
  let held: Promise<void> | null = null;
  const counted: Sql = {
    ...sql,
    all: async <T>(q: string, ...p: Param[]) => {
      if (q != "SELECT * FROM server_config") return sql.all<T>(q, ...p);
      reads++;
      const rows = await sql.all<T>(q, ...p);
      const wait = held;
      held = null;
      await wait;
      return rows;
    },
  };
  const dir = new Directory(counted, { admins: ["root"] });
  const config = dir.config;
  reads = 0;
  await Promise.all([config.get("public_sharing"), config.get("public_sharing"), config.get("sign_in")]);
  expect(reads).toBe(1);
  config.forget();
  await Promise.all([config.get("public_sharing", { fresh: true }), config.get("public_sharing")]);
  expect(reads).toBe(2);
  // A read still on its way when an admin changes a setting: the change answers with the new value, and the old read,
  // when it ends, isn't what's remembered.
  config.forget();
  let letGo = () => {};
  held = new Promise((r) => (letGo = r));
  const old = config.get("public_sharing");
  expect((await Effect.runPromise(config.set({ login: "root", admin: true }, "public_sharing", true))).value).toBe(true);
  letGo();
  expect(await old).toBe(false);
  expect(await config.get("public_sharing")).toBe(true);
});
