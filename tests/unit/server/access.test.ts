// Who may use the server: on the server every person is either an admin or a user (server/directory/users.ts,
// people.ts: added by their GitHub or Google account before their first sign-in too), group rules
// (server/directory/access.ts: a Google Workspace organization by the hd claim, a GitHub organization), and Anyone can
// sign in (`anyone_sign_in`) for everyone else. Document shares (by person or "*") decide what someone can do on a
// document; users share with anyone with the link only while public sharing is on. On an in-memory database with D1's
// migrations.

import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { Directory, groupOf, type Vouched } from "../../../server/directory/index.ts";
import { resolve } from "../../../server/identity/accounts.ts";
import { memory } from "../../helpers/memory-sql.ts";
import { quietConsole } from "../../helpers/quiet.ts";

quietConsole();

const ADMIN = { login: "koomen", admin: true };
// As each provider's sign-in gives them (server/identity/providers.ts): Google's Workspace (its hd claim; none: a
// personal account), GitHub's organizations (null: not asked, so those of the last sign-in stand).
const google = (sub: string, email: string, hd: string | null = null, verified = true): Vouched => ({
  provider: "google",
  subject: sub,
  handle: email,
  name: null,
  emails: [{ email, verified }],
  groups: hd ? [groupOf("workspace", hd)] : [],
});
const github = (id: number, login: string, orgs: string[] | null = null): Vouched => ({
  provider: "github",
  subject: String(id),
  handle: login,
  name: null,
  emails: [],
  groups: orgs?.map((o) => groupOf("github_org", o)) ?? null,
});
/** The pretend GitHub's public users API: every login is an account (its id from its length and first letter), but no-such-*. */
const lookup = async (_provider: string, login: string) =>
  login.startsWith("no-such-") ? null : { subject: String(1000 + login.length * 100 + login.charCodeAt(0)), handle: login };
const fresh = () => new Directory(memory(), { admins: ["koomen"], providers: ["github", "google"], lookup });
/** An account someone made at their first sign-in (no explicit individual access of its own). */
const joined = (dir: Directory, name: string, v: Vouched) => dir.identities.createAccount(name, v);
/** A server whose users share with anyone with the link: public sharing is on. */
const sharing = async (dir: Directory) => (await dir.setPublicSharing(ADMIN, true), dir);

test("who may sign in: admin, explicit user access, matching group rule, or Anyone can sign in", async () => {
  const dir = fresh();
  await joined(dir, "dee", github(1, "dee", ["acme"]));
  expect(await dir.users.allowed("dee")).toBe(false);
  await dir.rules.add(ADMIN, { kind: "github_org", value: "acme" });
  expect(await dir.users.allowed("dee")).toBe(true);
  await dir.setAnyoneSignIn(ADMIN, true);
  expect(await dir.users.allowed("dee")).toBe(true);
  await dir.setAnyoneSignIn(ADMIN, false);
  await dir.users.setRole(ADMIN, "dee", "user");
  expect((await dir.users.get("dee"))?.access).toBe(true);
  expect(await dir.users.allowed("dee")).toBe(true);
  // Explicit access cleared: their account stays, and their groups decide.
  await dir.users.add(ADMIN, "dee", { access: false });
  expect((await dir.users.get("dee"))?.access).toBe(false);
  expect(await dir.users.allowed("dee")).toBe(true);
  // Remove the group rule: nothing lets them in now.
  await dir.rules.remove(ADMIN, (await dir.rules.list(ADMIN))[0].id);
  expect(await dir.users.allowed("dee")).toBe(false);
  expect(await dir.users.allowed("koomen")).toBe(true);
});

test("Anyone can sign in: off by default, on lets every account in, off refuses accounts with no own access or group", async () => {
  const dir = fresh();
  const pat = github(20, "pat");
  await joined(dir, "pat", pat);
  const at = async (on: boolean) => {
    await dir.setAnyoneSignIn(ADMIN, on);
    return [await dir.anyoneSignIn(), await dir.users.allowed("pat"), await dir.mayJoin(github(21, "new"))];
  };
  expect(await dir.anyoneSignIn()).toBe(false);
  expect(await at(false)).toEqual([false, false, false]);
  expect(await at(true)).toEqual([true, true, true]);
  // Back off: the account that open sign-in let in signs in nowhere, at once.
  expect(await at(false)).toEqual([false, false, false]);
  expect((await resolve(dir, pat, { join: false })).kind).toBe("refused");
  await expect(dir.setAnyoneSignIn({ login: "pat" }, true)).rejects.toThrow("Only an admin");
  expect(await dir.anyoneSignIn()).toBe(false);
});

test("Google Workspace: the hd claim, never the email's domain; a personal account never matches", async () => {
  const dir = fresh();
  await dir.rules.add(ADMIN, { kind: "workspace", value: "Example.com" });
  expect((await dir.rules.list(ADMIN)).some((r) => r.kind == "workspace" && r.value == "example.com")).toBe(true);
  expect(await dir.mayJoin(google("g1", "a@example.com", "example.com"))).toBe(true);
  // The email says example.com, but no hd: a personal account (or another Workspace's alias). No.
  expect(await dir.mayJoin(google("g2", "a@example.com"))).toBe(false);
  expect(await dir.mayJoin(google("g3", "a@gmail.com"))).toBe(false);
  expect(await dir.mayJoin(github(4, "gh", ["example.com"]))).toBe(false);
  await joined(dir, "eve", google("g1", "eve@example.com", "example.com"));
  expect(await dir.users.allowed("eve")).toBe(true);
  // Her account leaves the Workspace (Google gives no hd now): her next sign-in records it, and she's refused.
  expect((await resolve(dir, google("g1", "eve@example.com"), { join: false })).kind).toBe("refused");
});

test("GitHub organizations: as GitHub answered at each sign-in, recorded on the identity", async () => {
  const dir = fresh();
  await dir.rules.add(ADMIN, { kind: "github_org", value: "acme" });
  expect(await dir.mayJoin(github(1, "fay", ["acme", "other"]))).toBe(true);
  expect(await dir.mayJoin(github(2, "gus", ["other"]))).toBe(false);
  expect(await dir.mayJoin(github(3, "hal", null))).toBe(false);
  await joined(dir, "fay", github(1, "fay", ["acme"]));
  expect(await resolve(dir, github(1, "fay", ["acme"]), { join: false })).toEqual({ kind: "in", login: "fay" });
  expect((await resolve(dir, github(1, "fay", []), { join: false })).kind).toBe("refused");
  expect((await dir.identities.find("github", "1"))?.groups).toEqual([]);
});

test("users added before their first sign-in: a GitHub account by its id, a Google account by its verified email, then its sub", async () => {
  const dir = fresh();
  const join = async (name: string, v: Vouched) => {
    const { may, person } = await dir.joining(v);
    expect(may).toBe(true);
    return dir.identities.createAccount(name, v, person ? { role: person.role, waited: person.id } : {});
  };
  // GitHub: the login resolved to GitHub's id now; a login GitHub doesn't know is refused.
  const { person: jo } = await dir.addUser(ADMIN, { provider: "github", handle: "Jo" }, "user");
  expect(jo).toMatchObject({ provider: "github", handle: "jo", subject: (await lookup("github", "jo"))!.subject, role: "user" });
  await expect(dir.addUser(ADMIN, { provider: "github", handle: "no-such-person" }, "user")).rejects.toThrow("GitHub has no account");
  // The id matches, whatever the login is now; the login on another account (it changed hands) doesn't.
  expect(await dir.mayJoin(github(9999, "jo"))).toBe(false);
  await join("joanna", github(Number(jo!.subject), "jo-renamed"));
  expect(await dir.users.allowed("joanna")).toBe(true);
  expect((await dir.users.get("joanna"))?.access).toBe(true);
  expect(await dir.people.list(ADMIN)).toEqual([]);
  // Google: the verified email, at the first sign-in; then only that sub.
  await dir.addUser(ADMIN, { provider: "google", handle: "ida@example.com" }, "user");
  expect(await dir.mayJoin(google("g-ida", "ida@example.com", null, false))).toBe(false);
  expect(await dir.mayJoin({ ...github(5, "ida"), emails: [{ email: "ida@example.com", verified: true }] })).toBe(false);
  expect(await dir.mayJoin(google("g-ida", "ida@example.com"))).toBe(true);
  expect(await dir.mayJoin(google("g-other", "ida@example.com"))).toBe(false);
  await join("ida", google("g-ida", "ida@example.com"));
  expect(await dir.users.allowed("ida")).toBe(true);
  // Adding the account of someone who's a user already gives them the role.
  expect((await dir.addUser(ADMIN, { provider: "google", handle: "ida@example.com" }, "admin")).user?.role).toBe("admin");
  expect((await dir.addUser(ADMIN, { provider: "github", handle: "jo-renamed" }, "user")).person?.handle).toBe("jo-renamed");
  // A bootstrap admin (DEV_LOGIN) is one already: said, not refused.
  expect((await dir.addUser(ADMIN, { provider: "github", handle: "koomen" }, "user")).note).toBe("koomen is already an admin.");
  // A role for someone waiting changes; removed, they can't join.
  const { person: kai } = await dir.addUser(ADMIN, { provider: "github", handle: "kai" }, "user");
  expect((await dir.people.setRole(ADMIN, kai!.id, "admin")).role).toBe("admin");
  await dir.people.remove(ADMIN, kai!.id);
  expect(await dir.mayJoin(github(Number(kai!.subject), "kai"))).toBe(false);
  await expect(dir.addUser({ login: "joanna" }, { provider: "github", handle: "lee" }, "user")).rejects.toThrow("Only an admin");
});

test("document roles are never capped by server role: a regular user owns and edits documents shared with them", async () => {
  const dir = fresh();
  await dir.setAnyoneSignIn(ADMIN, true);
  await joined(dir, "kit", google("g-kit", "kit@example.com"));
  await dir.add({ id: "aaaaaaaa", owner: "kit", title: "Plan", created: 1, expires: null });
  expect(await dir.access({ login: "kit" }, (await dir.get("aaaaaaaa"))!)).toBe("owner");
  await dir.users.setRole(ADMIN, "kit", "user");
  expect(await dir.access({ login: "kit" }, (await dir.get("aaaaaaaa"))!)).toBe("owner");
});

test("maySignIn evaluates group rules and open sign-in in parallel, and short-circuits for explicit user access", async () => {
  const sql = memory(),
    dir = new Directory(sql, { admins: ["koomen"] });
  await dir.setAnyoneSignIn(ADMIN, true);
  await joined(dir, "kit", google("g-kit", "kit@example.com"));
  await joined(dir, "lee", google("g-lee", "lee@example.com"));
  await dir.users.setRole(ADMIN, "lee", "user");
  // A second server on the same database, so nothing is remembered yet; each read waits a moment, as D1's do.
  let open = 0,
    most = 0,
    reads = 0;
  const slow = {
    ...sql,
    all: async <T>(q: string, ...p: Parameters<typeof sql.all>[1][]) => {
      reads++;
      most = Math.max(most, ++open);
      await new Promise((r) => setTimeout(r, 0));
      open--;
      return sql.all<T>(q, ...p);
    },
  };
  const cold = new Directory(slow, { admins: ["koomen"] });
  // Account without explicit access evaluates group rules and anyone_sign_in in parallel.
  expect(await cold.users.allowed("kit")).toBe(true);
  expect(most).toBeGreaterThanOrEqual(2);
  // Account with explicit user access short-circuits after reading its user row once.
  reads = 0;
  expect(await cold.users.allowed("lee")).toBe(true);
  expect(reads).toBe(1);
});

test("the rules' own rules: admins only; groups only; values checked; explicit access cleared revokes admission", async () => {
  const dir = fresh();
  await expect(dir.rules.add({ login: "bo" }, { kind: "workspace", value: "example.com" })).rejects.toThrow("Only an admin");
  expect(await dir.rules.list(ADMIN)).toEqual([]);
  await expect(dir.rules.add(ADMIN, { kind: "everybody", value: "" })).rejects.toThrow("isn't a kind of rule");
  await expect(dir.rules.add(ADMIN, { kind: "account", value: "ada" })).rejects.toThrow("isn't a kind of rule");
  await expect(dir.rules.add(ADMIN, { kind: "workspace", value: "not a domain" })).rejects.toThrow("isn't a domain");
  await expect(dir.addUser(ADMIN, { provider: "google", handle: "1+x@users.noreply.github.com" }, "user")).rejects.toThrow(
    "isn't an account's email address"
  );
  const org = await dir.rules.add(ADMIN, { kind: "github_org", value: "acme" });
  expect(org.value).toBe("acme");
  await dir.rules.remove(ADMIN, org.id);
  expect((await dir.rules.list(ADMIN)).some((r) => r.kind == "github_org")).toBe(false);
  await dir.users.add(ADMIN, "lu");
  expect(await dir.users.allowed("lu")).toBe(true);
  // Explicit access taken away, with no rule for them: they may not sign in.
  await dir.users.add(ADMIN, "lu", { access: false });
  expect(await dir.users.allowed("lu")).toBe(false);
  expect((await dir.users.get("lu"))?.access).toBe(false);
  await expect(dir.users.setRole(ADMIN, "nobody", "user")).rejects.toThrow("isn't a user");
  await expect(dir.users.setRole(ADMIN, "koomen", "user")).rejects.toThrow("DEV_LOGIN");
});

test("suggestions: the Workspace domains and GitHub organizations of people who signed in here", async () => {
  const dir = fresh();
  await joined(dir, "mo", google("g-mo", "mo@example.com", "example.com"));
  await joined(dir, "ned", github(7, "ned", ["acme", "zeta"]));
  expect(await dir.rules.suggestions(ADMIN)).toEqual({ workspaces: ["example.com"], orgs: ["acme", "zeta"] });
});

test("a GitHub sign-in's organizations: active memberships only, as the pretend GitHub answers the person's token; no answer when it can't", async () => {
  const { mockGithub } = await import("../../mocks/github-mock");
  const { memberships } = await import("../../../server/identity/providers");
  const gh = mockGithub({
    app: { slug: "erga-editor", clientId: "Iv1.x", clientSecret: "s" },
    origin: "https://gh.test",
    callback: "https://erga.test/_edge/callback",
    orgs: ["Acme", "other"],
  });
  gh.state.tokens.push({ token: "ghu_ada", kind: "user", login: "ada" });
  const real = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
    gh
      .fetch(
        new Request(
          new URL(String(input instanceof Request ? input.url : input).replace("https://gh.test/api", "https://gh.test/__github/api")),
          init
        )
      )
      .then((r) => r ?? new Response("", { status: 404 }))) as typeof fetch;
  try {
    expect(await memberships("https://gh.test/api", "ghu_ada")).toEqual(["acme", "other"]);
    expect(await memberships("https://gh.test/api", "ghu_unknown")).toBeNull();
  } finally {
    globalThis.fetch = real;
  }
});

test("Add user: GitHub's rate limit is said as such; with the sign-in app, a pasted profile URL is added", async () => {
  const { mockGithub, mockGithubId } = await import("../../mocks/github-mock");
  const { PROVIDERS } = await import("../../../server/identity/providers");
  // The pretend GitHub refuses a rate-limited-* login as GitHub does a server's IP that used up its 60 lookups an hour
  // (a reported bug: Add user said "GitHub didn't answer … status 403"), unless the sign-in app's values come with it.
  const APP = { clientId: "Iv1.mockgithubapp0", secret: "mock-github-client-secret" };
  const gh = mockGithub({
    app: { slug: "erga-editor", clientId: APP.clientId, clientSecret: APP.secret },
    origin: "https://gh.test",
    callback: "https://erga.test/_edge/callback",
  });
  let app: typeof APP | null = null;
  const dir = new Directory(memory(), {
    admins: ["koomen"],
    providers: ["github"],
    lookup: (_provider, login) => PROVIDERS.github.lookup!("https://gh.test", app, login),
  });
  const login = "rate-limited-4f9a1c07";
  const real = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) =>
    gh
      .fetch(
        new Request(
          new URL(String(input instanceof Request ? input.url : input).replace("https://gh.test/api", "https://gh.test/__github/api")),
          init
        )
      )
      .then((r) => r ?? new Response("", { status: 404 }))) as typeof fetch;
  try {
    // No app that GitHub knows: refused, and the answer says why and until when.
    await expect(dir.addUser(ADMIN, { provider: "github", handle: login }, "user")).rejects.toThrow(
      "GitHub's rate limit stops this lookup until 2030-01-01 12:34 UTC: try again then."
    );
    expect(await dir.people.list(ADMIN)).toEqual([]);
    // The app in use: the lookup is the app's. Their profile's URL, pasted: they wait for their first sign-in, by their login.
    app = APP;
    const { person } = await dir.addUser(ADMIN, { provider: "github", handle: `https://github.com/${login}` }, "user");
    expect(person).toMatchObject({ provider: "github", handle: login, subject: String(mockGithubId(login)), role: "user" });
    expect((await dir.people.list(ADMIN)).map((p) => p.handle)).toEqual([login]);
  } finally {
    globalThis.fetch = real;
  }
});

test("public sharing: off by default, and independent of Anyone can sign in; on, the link opens for people signed in and signed out", async () => {
  const dir = fresh();
  await dir.users.add(ADMIN, "ada");
  await dir.users.add(ADMIN, "cy");
  await dir.add({ id: "aaaaaaaa", owner: "ada", title: "Plan", created: 1, expires: null });
  const doc = (await dir.get("aaaaaaaa"))!;
  const link = () => dir.share({ login: "ada" }, "aaaaaaaa", "*", "viewer");
  expect(await dir.sharing()).toBe(false);
  // Off: the share is refused, for the owner and so for their agent (one operation).
  await expect(link()).rejects.toThrow("Public sharing is off on this server");
  expect((await dir.permissions("aaaaaaaa")).some((p) => p.login == "*")).toBe(false);
  // Can turn public sharing on even while Anyone can sign in is off.
  await dir.setPublicSharing(ADMIN, true);
  await link();
  expect(await dir.isPublic("aaaaaaaa")).toBe(true);
  expect(await dir.access({ login: "cy" }, doc)).toBe("viewer");
  expect(await dir.access(null, doc)).toBe(null);
  // Off again: the share stays, and opens the document for nobody, signed in or not; no new one is made.
  await dir.setPublicSharing(ADMIN, false);
  expect((await dir.permissions("aaaaaaaa")).some((p) => p.login == "*")).toBe(true);
  expect(await dir.isPublic("aaaaaaaa")).toBe(false);
  expect(await dir.access({ login: "cy" }, doc)).toBe(null);
  expect(await dir.decide({ login: "cy" }, doc, [{ login: "*", role: "viewer" }])).toBe(null);
  expect(await dir.access({ login: "ada" }, doc)).toBe("owner");
  await expect(link()).rejects.toThrow("Public sharing is off");
  // On again: it works as before, and toggling anyone_sign_in does not turn it off.
  await dir.setPublicSharing(ADMIN, true);
  await dir.setAnyoneSignIn(ADMIN, true);
  await dir.setAnyoneSignIn(ADMIN, false);
  expect(await dir.sharing()).toBe(true);
  expect(await dir.isPublic("aaaaaaaa")).toBe(true);
  expect(await dir.access({ login: "cy" }, doc)).toBe("viewer");
  // Stopping the share is always allowed.
  await dir.share({ login: "ada" }, "aaaaaaaa", "*", null);
  expect((await dir.permissions("aaaaaaaa")).some((p) => p.login == "*")).toBe(false);
  // Only admins turn it on or off.
  await expect(dir.setPublicSharing({ login: "ada" }, true)).rejects.toThrow("Only an admin");
});

test("public sharing: anyone with the link as an editor gives any signed-in user editor access", async () => {
  const dir = await sharing(fresh());
  await dir.users.add(ADMIN, "ada");
  await dir.add({ id: "bbbbbbbb", owner: "ada", title: "Notes", created: 1, expires: null });
  await dir.share({ login: "ada" }, "bbbbbbbb", "*", "editor");
  await dir.identities.createAccount("dee", google("g-dee", "dee@example.com"));
  await dir.setAnyoneSignIn(ADMIN, true);
  expect(await dir.access({ login: "dee" }, (await dir.get("bbbbbbbb"))!)).toBe("editor");
});

test("a share goes only to someone who may sign in, and the page says why not; one made before stays", async () => {
  const dir = fresh();
  await dir.users.add(ADMIN, "ada");
  await dir.add({ id: "cccccccc", owner: "ada", title: "Brief", created: 1, expires: null });
  const shareTo = (login: string) => dir.share({ login: "ada" }, "cccccccc", login, "viewer");
  // Nobody lets them in: refused, saying so.
  await expect(shareTo("nobody@example.net")).rejects.toThrow("nobody@example.net doesn't have access to this Erga server yet");
  await expect(shareTo("nobody")).rejects.toThrow("There's no user nobody on this server");
  // A user with explicit access: yes.
  await dir.identities.createAccount("cal", google("g-cal", "cal@example.com"), { role: "user" });
  await shareTo("cal");
  // By the address their sign-in verified: the share is their account's.
  expect((await shareTo("Cal@Example.com")).map((p) => p.login)).toEqual(["ada", "cal"]);
  // A user without one, whom no group lets in: no.
  await dir.identities.createAccount("bea", google("g-bea", "bea@example.com"));
  await expect(shareTo("bea")).rejects.toThrow("bea doesn't have access");
  // An organization's rule: someone whose last sign-in recorded it, yes; someone else, no.
  await dir.rules.add(ADMIN, { kind: "github_org", value: "acme" });
  await dir.identities.createAccount("dan", github(10, "dan", ["acme"]));
  await shareTo("dan");
  await dir.identities.createAccount("eli", github(11, "eli", ["other"]));
  await expect(shareTo("eli")).rejects.toThrow("eli doesn't have access");
  // Never signed in: no username yet, so by their address, if it may join: a Workspace rule for its domain.
  await expect(shareTo("fox")).rejects.toThrow("Share it with their email address instead");
  await expect(shareTo("gil@example.org")).rejects.toThrow("doesn't have access");
  await dir.rules.add(ADMIN, { kind: "workspace", value: "example.org" });
  await shareTo("gil@example.org");
  // Their first sign-in with that address verified takes it.
  const gil = google("g-gil", "gil@example.org", "example.org");
  await dir.identities.createAccount("gil", gil);
  await dir.claimShares("gil", gil);
  expect((await dir.permissions("cccccccc")).map((p) => p.login)).toEqual(["ada", "cal", "dan", "gil"]);
  expect(await dir.access({ login: "gil" }, (await dir.get("cccccccc"))!)).toBe("viewer");
  // Anyone may sign in: anyone may get a share.
  await dir.setAnyoneSignIn(ADMIN, true);
  await shareTo("fox");
  // Shares made before stay when the rules change (sign-in still checks them).
  await dir.setAnyoneSignIn(ADMIN, false);
  expect((await dir.permissions("cccccccc")).map((p) => p.login)).toContain("fox");
  // Stopping a share is always allowed; so is an admin.
  await dir.share({ login: "ada" }, "cccccccc", "fox", null);
  await shareTo("koomen");
});

test("a share that waits under an address goes only to a sign-in that verified it: never an unverified or noreply one", async () => {
  const dir = fresh();
  await dir.users.add(ADMIN, "ada");
  await dir.add({ id: "dddddddd", owner: "ada", title: "Brief", created: 1, expires: null });
  await dir.setAnyoneSignIn(ADMIN, true);
  for (const to of ["ivy@example.com", "ivy@users.noreply.github.com"]) await dir.share({ login: "ada" }, "dddddddd", to, "viewer");
  const waiting = ["ada", "ivy@example.com", "ivy@users.noreply.github.com"];
  const ivy = (emails: { email: string; verified: boolean }[]): Vouched => ({ ...google("g-ivy", "ivy@example.com"), emails });
  // Her address unverified, and a noreply one (verified, as GitHub gives it): nothing moves.
  const unverified = ivy([
    { email: "ivy@example.com", verified: false },
    { email: "ivy@users.noreply.github.com", verified: true },
  ]);
  await dir.identities.createAccount("ivy", unverified);
  await dir.claimShares("ivy", unverified);
  expect((await dir.permissions("dddddddd")).map((p) => p.login)).toEqual(waiting);
  expect(await dir.access({ login: "ivy" }, (await dir.get("dddddddd"))!)).toBe(null);
  // Verified at her next sign-in: that address's share is hers; the noreply one still waits.
  await dir.claimShares("ivy", ivy([{ email: "ivy@example.com", verified: true }]));
  expect((await dir.permissions("dddddddd")).map((p) => p.login)).toEqual(["ada", "ivy", "ivy@users.noreply.github.com"]);
  expect(await dir.access({ login: "ivy" }, (await dir.get("dddddddd"))!)).toBe("viewer");
});

test("migration 0004_drop_server_roles converts read/write users, waiting people, group rules, and anyone_access cleanly", async () => {
  const MIGRATIONS = new URL("../../../server/migrations/", import.meta.url).pathname;
  const files = readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith(".sql"))
    .sort();
  const runPre0004 = (anyoneAccess: string | null, publicSharing: string | null) => {
    const db = new Database(":memory:", { strict: true });
    db.exec("PRAGMA foreign_keys = ON");
    for (const f of files) {
      if (f === "0004_drop_server_roles.sql") break;
      db.exec(readFileSync(MIGRATIONS + f, "utf8"));
    }
    db.exec(`
      INSERT INTO users (login, name, role, access, created) VALUES
        ('ada', 'Ada', 'admin', NULL, 1),
        ('bo', 'Bo', 'user', 'read', 2),
        ('cy', 'Cy', 'user', 'write', 3),
        ('dee', 'Dee', 'user', NULL, 4);
      INSERT INTO people (provider, handle, subject, role, created, added_by, login) VALUES
        ('github', 'eve', '101', 'read', 10, 'ada', NULL),
        ('google', 'fay@example.com', NULL, 'write', 11, 'ada', NULL),
        ('google', 'gus@example.com', NULL, 'admin', 12, 'ada', NULL),
        ('sso', 'bo@example.com', NULL, 'read', 13, 'ada', 'bo');
      INSERT INTO access_rules (kind, value, access, created, added_by) VALUES
        ('workspace', 'example.com', 'read', 20, 'ada'),
        ('github_org', 'acme', 'write', 21, 'ada'),
        ('github_org', 'blocked', 'none', 22, 'ada'),
        ('everybody', '', 'read', 23, 'ada');
    `);
    if (anyoneAccess !== null) {
      db.query("INSERT INTO server_config (key, value, updated, updated_by) VALUES ('anyone_access', ?1, 30, 'ada')").run(anyoneAccess);
    }
    if (publicSharing !== null) {
      db.query("INSERT INTO server_config (key, value, updated, updated_by) VALUES ('public_sharing', ?1, 31, 'ada')").run(publicSharing);
    }
    db.exec(readFileSync(`${MIGRATIONS}0004_drop_server_roles.sql`, "utf8"));
    return db;
  };

  // Case 1: anyone_access = "read" -> anyone_sign_in = true, public_sharing preserved
  const dbRead = runPre0004('"read"', "true");
  expect(dbRead.query("SELECT login, role, access FROM users ORDER BY login").all()).toEqual([
    { login: "ada", role: "admin", access: null },
    { login: "bo", role: "user", access: "user" },
    { login: "cy", role: "user", access: "user" },
    { login: "dee", role: "user", access: null },
  ]);
  expect(dbRead.query("SELECT provider, handle, role, login FROM people ORDER BY id").all()).toEqual([
    { provider: "github", handle: "eve", role: "user", login: null },
    { provider: "google", handle: "fay@example.com", role: "user", login: null },
    { provider: "google", handle: "gus@example.com", role: "admin", login: null },
    { provider: "sso", handle: "bo@example.com", role: "user", login: "bo" },
  ]);
  expect(dbRead.query("SELECT kind, value FROM access_rules ORDER BY id").all()).toEqual([
    { kind: "workspace", value: "example.com" },
    { kind: "github_org", value: "acme" },
  ]);
  expect(dbRead.query("SELECT key, value FROM server_config ORDER BY key").all()).toEqual([
    { key: "anyone_sign_in", value: "true" },
    { key: "public_sharing", value: "true" },
  ]);
  // CHECK constraints enforce new schema (rejects old 'read'/'write' roles on people)
  expect(() =>
    dbRead.exec("INSERT INTO people (provider, handle, role, created) VALUES ('google', 'bad@example.com', 'read', 99)")
  ).toThrow();

  // Case 2: anyone_access = "none" with public_sharing = true -> anyone_sign_in = false AND public_sharing = false
  const dbNone = runPre0004('"none"', "true");
  expect(dbNone.query("SELECT key, value FROM server_config ORDER BY key").all()).toEqual([
    { key: "anyone_sign_in", value: "false" },
    { key: "public_sharing", value: "false" },
  ]);

  // Case 3: anyone_access = "public" with public_sharing = true -> anyone_sign_in = false, public_sharing stays true
  const dbPub = runPre0004('"public"', "true");
  expect(dbPub.query("SELECT key, value FROM server_config ORDER BY key").all()).toEqual([
    { key: "anyone_sign_in", value: "false" },
    { key: "public_sharing", value: "true" },
  ]);

  // Case 4: anyone_access = "write" -> anyone_sign_in = true
  const dbWrite = runPre0004('"write"', null);
  expect(dbWrite.query("SELECT key, value FROM server_config ORDER BY key").all()).toEqual([{ key: "anyone_sign_in", value: "true" }]);
});
