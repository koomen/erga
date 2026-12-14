// The directory on an in-memory SQLite database, with the
// same migrations D1 gets: slugs, history, following, permissions and who
// may; the server's users and admins and settings.

import * as Effect from "effect/Effect";
import { expect, test } from "bun:test";
import { ConfigError, Directory, NotAllowed, parseDeployed, SETTINGS } from "../../../server/directory/index.ts";
import { NameError } from "../../../document/model/names.ts";
import { slugify } from "../../../document/model/pages.ts";
import { memory } from "../../helpers/memory-sql";

/** A directory on a fresh in-memory database. */
const fresh = (opts: ConstructorParameters<typeof Directory>[1] = {}, sql = memory()) => new Directory(sql, opts);
const doc = (id: string, title: string, extra = {}) => ({ id, owner: "Ada", title, created: 1, expires: 100, ...extra });

test("slugify", () => {
  expect(slugify("Field & notes, 2026")).toBe("field-notes-2026");
  expect(slugify("Crème brûlée’s recipe")).toBe("creme-brulees-recipe");
  expect(slugify("  ---  ")).toBe("");
  const long = slugify("word ".repeat(30));
  expect(long.length).toBeLessThanOrEqual(60);
  expect(long.endsWith("-")).toBe(false);
});

test("a name that never reads back as it was written ends after a few looks, with the reason", async () => {
  const sql = memory();
  const dir = fresh({}, sql);
  await dir.add(doc("aaaaaaaa", "Plan"));
  // (Half an emoji: bun:sqlite reads these bytes back as other text, so a write onto the row as read finds no row.)
  await sql.run("UPDATE documents SET title = CAST(x'78EDA0BD' AS TEXT) WHERE id = 'aaaaaaaa'");
  await expect(dir.edited("aaaaaaaa", { modified: 5, pageTitle: "Thesis" })).rejects.toThrow("four looks");
  await expect(dir.rename("aaaaaaaa", { slug: "mine" }, null)).rejects.toBeInstanceOf(NameError);
});

test("slugs are unique per owner, follow the title, and leave history behind", async () => {
  const dir = fresh();
  expect((await dir.add(doc("aaaaaaaa", "Plan"))).doc.slug).toBe("plan");
  expect((await dir.add(doc("bbbbbbbb", "Plan"))).doc.slug).toBe("plan-2");
  // Another owner may have the same slug.
  expect((await dir.add({ ...doc("cccccccc", "Plan"), owner: "bo" })).doc.slug).toBe("plan");
  // Adding again changes nothing.
  expect((await dir.add(doc("aaaaaaaa", "Other"))).added).toBe(false);

  const r = await dir.edited("aaaaaaaa", { modified: 5, pageTitle: "Launch plan" });
  expect(r?.renamed).toBe(true);
  expect(r?.doc).toMatchObject({ title: "Launch plan", slug: "launch-plan", modified: 5, expires: null });
  expect((await dir.locate("ada", "plan"))?.via).toBe("history");
  expect((await dir.locate("ADA", "aaaaaaaa"))?.via).toBe("id");
  expect((await dir.locate("ada", "launch-plan"))?.via).toBe("slug");

  // A set title stops following; a set slug stays when the title changes.
  await dir.rename("aaaaaaaa", { title: "Mine" }, "Launch plan");
  expect((await dir.edited("aaaaaaaa", { modified: 6, pageTitle: "Heading" }))?.doc.title).toBe("Mine");
  await dir.rename("aaaaaaaa", { slug: "keep" }, null);
  expect((await dir.rename("aaaaaaaa", { title: "Changed" }, null)).doc.slug).toBe("keep");
  // Explicit: taken and reserved are refused; an old slug (history) can be taken over.
  await expect(dir.rename("bbbbbbbb", { slug: "keep" }, null)).rejects.toBeInstanceOf(NameError);
  await expect(dir.rename("bbbbbbbb", { slug: "docs" }, null)).rejects.toBeInstanceOf(NameError);
  expect((await dir.rename("bbbbbbbb", { slug: "launch-plan" }, null)).doc.slug).toBe("launch-plan");
  expect((await dir.locate("ada", "launch-plan"))?.doc.id).toBe("bbbbbbbb");
  // Empty goes back to following.
  expect((await dir.rename("aaaaaaaa", { title: "", slug: "" }, "From heading")).doc).toMatchObject({
    title: "From heading",
    slug: "from-heading",
    titleSet: false,
    slugSet: false,
  });
  // An automatic slug never takes another document's id.
  expect((await dir.add(doc("dddddddd", "aaaaaaaa"))).doc.slug).toBe("aaaaaaaa-2");
});

test("a new document's row takes three trips to the database: what is asked together counts as one", async () => {
  const sql = memory();
  // A trip: database calls that start while none is under way. Calls made at the same time share one.
  let under = 0,
    trips = 0;
  const trip = async <T>(call: () => Promise<T>): Promise<T> => {
    if (!under++) trips++;
    try {
      // (The in-memory database answers in the same tick: a real one is a round trip away.)
      await Promise.resolve();
      return await call();
    } finally {
      under--;
    }
  };
  const dir = fresh(
    {},
    {
      ...sql,
      all: (q, ...p) => trip(() => sql.all(q, ...p)),
      run: (q, ...p) => trip(() => sql.run(q, ...p)),
      batch: (b) => trip(() => sql.batch(b)),
    }
  );
  expect((await dir.add(doc("aaaaaaaa", "Plan"))).doc.slug).toBe("plan");
  // Its checks (the id, the id as a slug, a free slug) together; the write; the row as stored.
  expect(trips).toBe(3);
});

test("the list, removal and who may", async () => {
  const dir = fresh();
  await dir.add(doc("aaaaaaaa", "One"));
  expect((await dir.lists.list("ada")).map((d) => d.id)).toEqual(["aaaaaaaa"]);
  const one = (await dir.get("aaaaaaaa"))!;
  // The owner may do anything; nobody else anything, until it's shared.
  for (const action of ["open", "edit", "rename", "delete", "share"] as const)
    expect(await dir.may({ login: "ada" }, action, one)).toBe(true);
  for (const action of ["open", "edit", "rename", "delete", "share"] as const)
    expect(await dir.may({ login: "bo" }, action, one)).toBe(false);
  expect(await dir.may(null, "open", one)).toBe(false);
  await dir.remove("aaaaaaaa");
  expect(await dir.get("aaaaaaaa")).toBeNull();
  expect(await dir.lists.list("ada")).toEqual([]);
});

test("the archive is each person's own: off their list, on their archived list, and back", async () => {
  const dir = fresh({ admins: ["root"] });
  await Effect.runPromise(dir.users.add({ login: "root", admin: true }, "bo"));
  await dir.add(doc("aaaaaaaa", "One"));
  await dir.add(doc("bbbbbbbb", "Two"));
  await Effect.runPromise(dir.share({ login: "ada" }, "aaaaaaaa", "bo", "viewer"));
  const ids = async (login: string, archived = false) =>
    (await dir.lists.list(login, { view: archived ? "archived" : "documents" })).map((d) => d.id).sort();
  await Effect.runPromise(dir.lists.archive("aaaaaaaa", "Ada", true));
  expect([await ids("ada"), await ids("ada", true)]).toEqual([["bbbbbbbb"], ["aaaaaaaa"]]);
  // Bo's list keeps it: Ada's archive is hers.
  expect([await ids("bo"), await ids("bo", true)]).toEqual([["aaaaaaaa"], []]);
  // A live list asks for rows by id: an archived one is off /documents and on /documents/archived.
  expect((await dir.lists.list("ada", { ids: ["aaaaaaaa"] })).length).toBe(0);
  expect((await dir.lists.list("ada", { ids: ["aaaaaaaa"], view: "archived" })).length).toBe(1);
  await Effect.runPromise(dir.lists.archive("aaaaaaaa", "ada", false));
  expect([await ids("ada"), await ids("ada", true)]).toEqual([["aaaaaaaa", "bbbbbbbb"], []]);
  // Only a document on your list, by your own permission.
  await expect(Effect.runPromise(dir.lists.archive("aaaaaaaa", "cy", true))).rejects.toBeInstanceOf(NotAllowed);
  // A scratch document is on its own list only (/documents/scratch), until it's saved.
  await dir.add({ ...doc("cccccccc", "Loose"), scratch: true, expires: 5 });
  const scratch = async () => (await dir.lists.list("ada", { view: "scratch" })).map((d) => [d.id, d.expires]);
  expect([await ids("ada"), await ids("ada", true), await scratch()]).toEqual([["aaaaaaaa", "bbbbbbbb"], [], [["cccccccc", 5]]]);
  await dir.keep("cccccccc");
  expect([await ids("ada"), await scratch()]).toEqual([["aaaaaaaa", "bbbbbbbb", "cccccccc"], []]);
});

test("sharing: editors, viewers and anyone with the link", async () => {
  // Users can share content publicly here (anyone with the link): the Access page's switch.
  const dir = fresh({ defaults: { public_sharing: true }, admins: ["root"] });
  // Bo and Cy may sign in here (a share goes only to someone who may).
  for (const l of ["bo", "cy"]) await Effect.runPromise(dir.users.add({ login: "root", admin: true }, l));
  const one = (await dir.add(doc("aaaaaaaa", "One"))).doc;
  // An editor may open, edit and rename, and share while the owner lets editors; a viewer only open; neither deletes.
  await Effect.runPromise(dir.share({ login: "ada" }, one.id, "Bo", "editor"));
  await Effect.runPromise(dir.share({ login: "ada" }, one.id, "cy", "viewer"));
  const can = async (login: string) =>
    Promise.all((["open", "edit", "rename", "delete", "share"] as const).map((a) => dir.may({ login }, a, one)));
  expect(await can("bo")).toEqual([true, true, true, false, true]);
  expect(await can("cy")).toEqual([true, false, false, false, false]);
  await Effect.runPromise(dir.setEditorsShare({ login: "ada" }, one, false));
  expect(await can("bo")).toEqual([true, true, true, false, false]);
  await Effect.runPromise(dir.setEditorsShare({ login: "ada" }, one, true));
  expect(await dir.access({ login: "dee" }, one)).toBeNull();
  // Shared documents are on the list of whoever they're shared with, with their role.
  expect((await dir.lists.list("bo")).map((d) => [d.id, d.role])).toEqual([["aaaaaaaa", "editor"]]);
  // And each listed document says to its owner who it's shared with.
  expect((await dir.lists.list("ada")).map((d) => d.shares.people.length)).toEqual([2]);
  // Only the owner may share, and the owner's own permission can't change.
  await expect(Effect.runPromise(dir.share({ login: "bo" }, one.id, "dee", "editor"))).rejects.toBeInstanceOf(NotAllowed);
  await expect(Effect.runPromise(dir.share({ login: "ada" }, one.id, "ada", "viewer"))).rejects.toBeInstanceOf(NotAllowed);
  await expect(Effect.runPromise(dir.share({ login: "ada" }, one.id, "dee", "owner" as never))).rejects.toBeInstanceOf(NotAllowed);
  // Anyone with the link: everyone signed in gets at least that; someone's own better role stands.
  await Effect.runPromise(dir.share({ login: "ada" }, one.id, "*", "viewer"));
  expect(await dir.access({ login: "dee" }, one)).toBe("viewer");
  expect(await dir.access({ login: "bo" }, one)).toBe("editor");
  await Effect.runPromise(dir.share({ login: "ada" }, one.id, "*", "editor"));
  expect(await dir.access({ login: "cy" }, one)).toBe("editor");
  expect((await dir.permissions(one.id)).map((p) => [p.login, p.role])).toEqual([
    ["ada", "owner"],
    ["*", "editor"],
    ["bo", "editor"],
    ["cy", "viewer"],
  ]);
  // Taking it away.
  await Effect.runPromise(dir.share({ login: "ada" }, one.id, "*", null));
  await Effect.runPromise(dir.share({ login: "ada" }, one.id, "bo", null));
  expect(await dir.access({ login: "bo" }, one)).toBeNull();
  expect(await dir.access({ login: "dee" }, one)).toBeNull();
  // A document made shared with everyone (local development's on disk).
  const disk = (await dir.add(doc("dddddddd", "Disk", { everyone: "editor" }))).doc;
  expect(await dir.may({ login: "anyone" }, "edit", disk)).toBe(true);
  expect(await dir.may({ login: "anyone" }, "delete", disk)).toBe(false);
});

test("users: who may sign in, bootstrap admins and server roles", async () => {
  const dir = fresh({ admins: ["Root"] });
  const { users } = dir;
  // A bootstrap admin may sign in before they ever have, and gets their row when they do.
  expect(await users.isAdmin("root")).toBe(true);
  expect((await users.get("root"))?.created).toBe(0);
  const root = await users.signedIn("Root", "Rooty McRoot");
  expect(root).toMatchObject({ login: "root", name: "Rooty McRoot", role: "admin", bootstrap: true });
  expect(root!.created).toBeGreaterThan(0);
  expect(root!.lastSeen).toBeGreaterThan(0);
  // Nobody else may, until an admin adds them.
  expect(await users.signedIn("ada", "Ada")).toBeNull();
  expect(await users.allowed("ada")).toBe(false);
  await expect(Effect.runPromise(users.add({ login: "ada" }, "ada"))).rejects.toBeInstanceOf(NotAllowed);
  expect(await Effect.runPromise(users.add({ login: "root", admin: true }, "Ada"))).toMatchObject({
    login: "ada",
    role: "user",
    addedBy: "root",
    lastSeen: null,
  });
  expect(await users.allowed("ada")).toBe(true);
  expect(await users.signedIn("ada", "Ada Lovelace")).toMatchObject({ name: "Ada Lovelace" });
  // Coming back without a name keeps it.
  expect((await users.signedIn("ada"))?.name).toBe("Ada Lovelace");
  expect(await users.get("nobody")).toBeNull();
  expect(await users.isAdmin("ada")).toBe(false);
  // Admins make admins; bootstrap admins can't be demoted here.
  await Effect.runPromise(users.setRole({ login: "root", admin: true }, "ada", "admin"));
  expect(await users.isAdmin("ada")).toBe(true);
  await expect(Effect.runPromise(users.setRole({ login: "ada" }, "root", "user"))).rejects.toBeInstanceOf(NotAllowed);
  await expect(Effect.runPromise(users.add({ login: "ada" }, "not a login!"))).rejects.toBeInstanceOf(NotAllowed);
  // An admin acts only with admin power (a browser session, or an admin-scope token).
  await expect(Effect.runPromise(users.list({ login: "ada" }))).rejects.toThrow(/no admin power/);
  await expect(Effect.runPromise(users.list({ login: "ada", admin: false }))).rejects.toThrow(/no admin power/);
  expect(await users.actsAsAdmin({ login: "ada", admin: true })).toBe(true);
  expect((await Effect.runPromise(users.list({ login: "ada", admin: true }))).map((u) => [u.login, u.role])).toEqual([
    ["ada", "admin"],
    ["root", "admin"],
  ]);
  await expect(Effect.runPromise(users.list({ login: "bo" }))).rejects.toBeInstanceOf(NotAllowed);
  // Their own sign-out ends their sessions, and they may sign in as before. Their role taken away, they may no longer
  // sign in (at once here; within seconds on other isolates).
  await Effect.runPromise(users.setRole({ login: "root", admin: true }, "ada", "user"));
  await users.endSessions("ada", 7);
  expect(await users.allowed("ada")).toBe(true);
  expect((await users.get("ada"))?.ended).toBe(7);
  await Effect.runPromise(users.add({ login: "root", admin: true }, "ada", { access: false }));
  expect(await users.allowed("ada")).toBe(false);
  // Local development makes anyone's row as they come.
  expect(await users.signedIn("bo", "Bo", { create: true })).toMatchObject({ login: "bo", role: "user", addedBy: null });
});

test("users: the server always keeps an admin", async () => {
  // No bootstrap admin (a deployed server): the admins are rows, and the last one stays.
  const sql = memory(),
    { users } = fresh({}, sql);
  await sql.run("INSERT INTO users (login, name, role, created) VALUES ('ada', 'Ada', 'admin', 1)");
  await users.signedIn("bo", "Bo", { create: true });
  const ada = { login: "ada", admin: true };
  expect((await Effect.runPromise(users.list(ada))).map((u) => [u.login, u.role])).toEqual([
    ["ada", "admin"],
    ["bo", "user"],
  ]);
  // The last admin can't demote themselves.
  await expect(Effect.runPromise(users.setRole(ada, "ada", "user"))).rejects.toThrow(/You're the last admin/);
  expect(await users.isAdmin("ada")).toBe(true);
  // With a second admin, they may; then that one is the last.
  await Effect.runPromise(users.setRole(ada, "bo", "admin"));
  const bo = { login: "bo", admin: true };
  expect((await Effect.runPromise(users.setRole(ada, "ada", "user"))).role).toBe("user");
  await expect(Effect.runPromise(users.setRole(bo, "bo", "user"))).rejects.toThrow(/You're the last admin/);
  // Bootstrap admins count, signed in or not.
  const boot = fresh({ admins: ["root"] });
  const root = { login: "root", admin: true };
  await Effect.runPromise(boot.users.add(root, "cy", { role: "admin" }));
  expect((await Effect.runPromise(boot.users.setRole({ login: "cy", admin: true }, "cy", "user"))).role).toBe("user");
});

test("server config: defaults, admins set and reset, the deploy locks", async () => {
  const dir = fresh({ admins: ["root"] });
  const admin = { login: "root", admin: true },
    user = { login: "bo" };
  const { config } = dir;
  expect(await config.get("delete_docs_after_hours")).toBe(24);
  expect(await Effect.runPromise(config.entry("delete_docs_after_hours"))).toMatchObject({
    value: 24,
    default: 24,
    source: "default",
    updated: null,
  });
  // Only admins list or change it, and only to a value it takes.
  await expect(Effect.runPromise(config.list(user))).rejects.toBeInstanceOf(NotAllowed);
  await expect(Effect.runPromise(config.set(user, "delete_docs_after_hours", 48))).rejects.toBeInstanceOf(NotAllowed);
  await expect(Effect.runPromise(config.set(admin, "delete_docs_after_hours", "soon"))).rejects.toBeInstanceOf(ConfigError);
  await expect(Effect.runPromise(config.set(admin, "delete_docs_after_hours", 0))).rejects.toBeInstanceOf(ConfigError);
  await expect(Effect.runPromise(config.set(admin, "no_such_key", 1))).rejects.toThrow(/no setting "no_such_key".*delete_docs_after_hours/);
  const set = await Effect.runPromise(config.set(admin, "delete_docs_after_hours", 48));
  expect(set).toMatchObject({ value: 48, source: "set", updatedBy: "root" });
  expect(set.updated).toBeGreaterThan(0);
  expect(await config.get("delete_docs_after_hours")).toBe(48);
  expect((await Effect.runPromise(config.list(admin))).map((e) => [e.key, e.value])).toContainEqual(["delete_docs_after_hours", 48]);
  expect(await Effect.runPromise(config.reset(admin, "delete_docs_after_hours"))).toMatchObject({ value: 24, source: "default" });
  // Locked by the deploy: its value wins, and it can't be changed here.
  const locked = fresh({ admins: ["root"], locked: { delete_docs_after_hours: 2 } });
  expect(await Effect.runPromise(locked.config.entry("delete_docs_after_hours"))).toMatchObject({ value: 2, source: "locked" });
  await expect(Effect.runPromise(locked.config.set(admin, "delete_docs_after_hours", 5))).rejects.toBeInstanceOf(NotAllowed);
  expect(() => fresh({ locked: { delete_docs_after_hours: -1 } })).toThrow(ConfigError);
  expect(() => fresh({ locked: { nope: 1 } })).toThrow(ConfigError);
});

test("sign_in_days: 30 days until an admin sets it, a whole number of days from 1 to 90", async () => {
  const { config } = fresh({ admins: ["root"] });
  const admin = { login: "root", admin: true };
  expect(await config.get("sign_in_days")).toBe(30);
  for (const bad of [0, 91, 1.5, -1, "7", null])
    await expect(Effect.runPromise(config.set(admin, "sign_in_days", bad))).rejects.toBeInstanceOf(ConfigError);
  for (const days of [1, 90]) expect((await Effect.runPromise(config.set(admin, "sign_in_days", days))).value).toBe(days);
  expect((await Effect.runPromise(config.reset(admin, "sign_in_days"))).value).toBe(30);
});

test("server config: each change is a version, with who, when, and from what to what", async () => {
  const dir = fresh({ admins: ["root", "ada"] });
  const root = { login: "Root", admin: true },
    ada = { login: "ada", admin: true },
    user = { login: "bo" };
  const { config } = dir;
  expect(await Effect.runPromise(config.history(root))).toEqual({ versions: [], total: 0 });
  await expect(Effect.runPromise(config.history(user))).rejects.toBeInstanceOf(NotAllowed);

  await Effect.runPromise(config.set(root, "delete_docs_after_hours", 48));
  // The same value again changes nothing, so it makes no version; nor does a refused one.
  await Effect.runPromise(config.set(root, "delete_docs_after_hours", 48));
  await expect(Effect.runPromise(config.set(root, "delete_docs_after_hours", 0))).rejects.toBeInstanceOf(ConfigError);
  await Effect.runPromise(config.set(ada, "delete_docs_after_hours", "never"));
  await Effect.runPromise(config.set(ada, "agent_keys", "own"));
  await Effect.runPromise(config.reset(root, "delete_docs_after_hours"));
  await Effect.runPromise(config.reset(root, "delete_docs_after_hours")); // already the default: no version

  const { versions, total } = await Effect.runPromise(config.history(root));
  expect(total).toBe(4);
  expect(versions.map((v) => [v.n, v.by, v.changes])).toEqual([
    [4, "root", [{ key: "delete_docs_after_hours", from: null, to: 24, reset: true }]],
    [3, "ada", [{ key: "agent_keys", from: "server", to: "own" }]],
    [2, "ada", [{ key: "delete_docs_after_hours", from: 48, to: null }]],
    [1, "root", [{ key: "delete_docs_after_hours", from: 24, to: 48 }]],
  ]);
  for (const v of versions) expect(v.at).toBeGreaterThan(0);
  // Newest first, a page at a time.
  expect((await Effect.runPromise(config.history(root, { limit: 2 }))).versions.map((v) => v.n)).toEqual([4, 3]);
  expect((await Effect.runPromise(config.history(root, { before: 4, limit: 2 }))).versions.map((v) => v.n)).toEqual([3, 2]);
  // Two saves at once (a switch saved twice): one version. Two different ones: each says truly what it changed.
  await Promise.all([
    Effect.runPromise(config.set(root, "agent_keys", "server")),
    Effect.runPromise(config.set(root, "agent_keys", "server")),
  ]);
  await Promise.all([
    Effect.runPromise(config.set(root, "delete_docs_after_hours", 12)),
    Effect.runPromise(config.set(ada, "delete_docs_after_hours", 36)),
    Effect.runPromise(config.reset(root, "delete_docs_after_hours")),
  ]);
  const raced = (await Effect.runPromise(config.history(root))).versions
    .filter((v) => v.n > 4)
    .reverse()
    .map((v) => v.changes[0]);
  expect(raced[0]).toEqual({ key: "agent_keys", from: "own", to: "server" });
  expect(raced.filter((c) => c.key == "agent_keys")).toHaveLength(1);
  const hours = raced.filter((c) => c.key == "delete_docs_after_hours");
  for (let i = 1; i < hours.length; i++) expect(hours[i].from).toEqual(hours[i - 1].to);
  expect(hours[0].from).toBe(24);
  expect<unknown>(hours.at(-1)?.to ?? 24).toBe(await config.get("delete_docs_after_hours"));
  // A locked key can't change, so it makes no version.
  const locked = fresh({ admins: ["root"], locked: { agent_keys: "own" } });
  await expect(Effect.runPromise(locked.config.set(root, "agent_keys", "server"))).rejects.toBeInstanceOf(NotAllowed);
  expect((await Effect.runPromise(locked.config.history(root))).total).toBe(0);
});

test("server config: delete_docs_after_hours can be never (null)", async () => {
  const admin = { login: "root", admin: true };
  const { config } = fresh({ admins: ["root"] });
  expect(await Effect.runPromise(config.set(admin, "delete_docs_after_hours", null))).toMatchObject({
    value: null,
    source: "set",
    default: 24,
  });
  expect(await config.get("delete_docs_after_hours")).toBeNull();
  // "never" (as an agent might put it) is the same; other words aren't.
  await Effect.runPromise(config.set(admin, "delete_docs_after_hours", 5));
  expect(await Effect.runPromise(config.set(admin, "delete_docs_after_hours", " Never "))).toMatchObject({ value: null });
  await expect(Effect.runPromise(config.set(admin, "delete_docs_after_hours", "off"))).rejects.toThrow(
    /whole number from 1 to 8760 \(hours\), or null for never/
  );
  expect(await Effect.runPromise(config.reset(admin, "delete_docs_after_hours"))).toMatchObject({ value: 24, source: "default" });
  // The deploy can lock it to never, too.
  const locked = fresh({ admins: ["root"], locked: { delete_docs_after_hours: null } }).config;
  expect(await Effect.runPromise(locked.entry("delete_docs_after_hours"))).toMatchObject({
    value: null,
    source: "locked",
    locked: true,
    deployed: null,
  });
  expect(parseDeployed('{"delete_docs_after_hours": null}')).toEqual({ delete_docs_after_hours: null });
  expect(parseDeployed('{"delete_docs_after_hours": "never"}')).toEqual({ delete_docs_after_hours: null });
});

test("server config: what the deploy fixes is locked, with its deployed value", async () => {
  const admin = { login: "root", admin: true };
  const sql = memory();
  // Before the deploy locks it, an admin sets it.
  await Effect.runPromise(fresh({ admins: ["root"] }, sql).config.set(admin, "delete_docs_after_hours", 48));
  // Deployed with it fixed: the deployed value wins over the table, everywhere it's read.
  const { config } = fresh({ admins: ["root"], locked: { delete_docs_after_hours: 72 } }, sql);
  expect(config.isLocked("delete_docs_after_hours")).toBe(true);
  expect(await config.get("delete_docs_after_hours")).toBe(72);
  expect(await Effect.runPromise(config.entry("delete_docs_after_hours"))).toEqual({
    key: "delete_docs_after_hours",
    label: SETTINGS.delete_docs_after_hours.label,
    values: SETTINGS.delete_docs_after_hours.values,
    default: 24,
    value: 72,
    source: "locked",
    locked: true,
    deployed: 72,
    updated: null,
    updatedBy: null,
  });
  expect((await Effect.runPromise(config.list(admin))).map((e) => [e.key, e.locked, e.value])).toContainEqual([
    "delete_docs_after_hours",
    true,
    72,
  ]);
  // Nobody changes it here, admin or not, and saying why (for a person or an agent).
  await expect(Effect.runPromise(config.set(admin, "delete_docs_after_hours", 5))).rejects.toThrow(
    /delete_docs_after_hours is fixed by the deploy.*stays 72/
  );
  await expect(Effect.runPromise(config.reset(admin, "delete_docs_after_hours"))).rejects.toThrow(/fixed by the deploy/);
  await expect(Effect.runPromise(config.set({ login: "bo" }, "delete_docs_after_hours", 5))).rejects.toThrow(/admin/i);
  expect(await config.get("delete_docs_after_hours")).toBe(72);
  // Unlocked by a later deploy: what the admin set counts again, and it's theirs to change.
  const after = fresh({ admins: ["root"] }, sql).config;
  expect(await Effect.runPromise(after.entry("delete_docs_after_hours"))).toMatchObject({
    value: 48,
    source: "set",
    locked: false,
    updatedBy: "root",
  });
  expect((await Effect.runPromise(after.entry("delete_docs_after_hours"))).deployed).toBeUndefined();
  expect(await Effect.runPromise(after.reset(admin, "delete_docs_after_hours"))).toMatchObject({
    value: 24,
    source: "default",
    locked: false,
  });
});

test("server config: the deploy's values, from SERVER_CONFIG", () => {
  // The binding is JSON; empty or missing locks nothing.
  expect(parseDeployed(undefined)).toEqual({});
  expect(parseDeployed("")).toEqual({});
  expect(parseDeployed('{"delete_docs_after_hours": 6}')).toEqual({ delete_docs_after_hours: 6 });
  expect(() => parseDeployed("{nope")).toThrow(/isn't JSON/);
  expect(() => parseDeployed("[1]")).toThrow(/must be an object/);
  expect(() => parseDeployed('{"landing": "x"}')).toThrow(/"landing", which isn't a setting.*delete_docs_after_hours/);
  expect(() => parseDeployed('{"delete_docs_after_hours": "soon"}')).toThrow(
    /delete_docs_after_hours to "soon", but it must be a whole number/
  );
});

test("search: an admin finds any of the server's documents by title, owner, address or id; nobody else may", async () => {
  const dir = fresh({ admins: ["ada"] });
  const ada = { login: "ada", admin: true };
  await Effect.runPromise(dir.users.add(ada, "bo", { role: "user" }));
  await dir.add(doc("aaaaaaaa", "Front page", { modified: 10 }));
  await dir.add(doc("bbbbbbbb", "Garden notes", { owner: "bo", modified: 30 }));
  await dir.add(doc("cccccccc", "100% done_now", { owner: "bo", modified: 20 }));
  const ids = async (q: string) => (await Effect.runPromise(dir.lists.search(ada, q))).documents.map((d) => d.id);
  // Nothing typed: the most recently edited first.
  expect(await ids("")).toEqual(["bbbbbbbb", "cccccccc", "aaaaaaaa"]);
  // By title (any case), owner, address (or a URL with it) and id.
  expect(await ids("GARDEN")).toEqual(["bbbbbbbb"]);
  expect(await ids("bo")).toEqual(["bbbbbbbb", "cccccccc"]);
  expect(await ids("/ada/front")).toEqual(["aaaaaaaa"]);
  expect(await ids("https://erga.dev/bo/garden-notes")).toEqual(["bbbbbbbb"]);
  expect(await ids("aaaaaaaa")).toEqual(["aaaaaaaa"]);
  // % and _ are only themselves.
  expect(await ids("0% d")).toEqual(["cccccccc"]);
  expect(await ids("e_n")).toEqual(["cccccccc"]);
  expect(await Effect.runPromise(dir.lists.search(ada, "garden"))).toEqual({
    documents: [{ id: "bbbbbbbb", title: "Garden notes", owner: "bo", address: "/bo/garden-notes" }],
    total: 1,
  });
  // At most `limit` of them; `total`: all that match.
  expect(await Effect.runPromise(dir.lists.search(ada, "", 1))).toMatchObject({ documents: [{ id: "bbbbbbbb" }], total: 3 });
  expect((await Effect.runPromise(dir.lists.search(ada, "bo", 1))).total).toBe(2);
  // Admins only: a user, or an admin without admin power (a documents token), may not.
  await expect(Effect.runPromise(dir.lists.search({ login: "bo" }, ""))).rejects.toThrow(NotAllowed);
  await expect(Effect.runPromise(dir.lists.search({ login: "ada" }, ""))).rejects.toThrow(NotAllowed);
});

// The bug (production): on a server older than /_home, the default homepage was an admin's document first. Its host
// still names that admin as its owner, and decides on its copy of the permissions, whose owner is nobody.
test("the default homepage is every admin's to edit, also where its host names the admin who had it before", async () => {
  const dir = fresh({ admins: ["ada", "root"] });
  await Effect.runPromise(dir.users.add({ login: "ada", admin: true }, "bo", { role: "user" }));
  const host = { id: "aaaaaaaa", owner: "ada" };
  const permissions = [{ login: "-home", role: "owner" as const }];
  expect(await dir.decide({ login: "root", admin: true }, host, permissions)).toBe("editor");
  expect(await dir.decide({ login: "ada", admin: true }, host, permissions)).toBe("editor");
  // Without admin power (a documents token), or not an admin: a viewer.
  expect(await dir.decide({ login: "ada" }, host, permissions)).toBe("viewer");
  expect(await dir.decide({ login: "bo" }, host, permissions)).toBe("viewer");
});
