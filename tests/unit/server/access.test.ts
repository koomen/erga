// Who may use the server: on the server every person is either an admin or a user (server/directory/users.ts,
// people.ts: added by their GitHub or Google account before their first sign-in too). Admins always sign in; a user
// only by the one rule that is set (the setting `sign_in`, Directory.maySignIn): anyone; the members of the one group
// (server/directory/access.ts: a Google Workspace organization by the hd claim, or a GitHub organization); or the
// listed people. Document shares (by person or "*") decide what someone can do on a document; users share with anyone
// with the link only while public sharing is on. On an in-memory database with D1's migrations (what the migrations
// make of a server that was: access-migrations.test.ts).

import { expect, test } from "bun:test";
import { allTools, runTool } from "../../../agents/tools.ts";
import {
  Directory,
  groupOf,
  type RuleKind,
  SIGN_IN_KEY,
  SIGN_IN_RULES,
  type SignInRule,
  type UserRole,
  type Vouched,
} from "../../../server/directory/index.ts";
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
/** The one group whose members sign in, and the rule that makes it decide. */
const group = async (dir: Directory, kind: RuleKind, value: string) => {
  const rule = await dir.rules.set(ADMIN, { kind, value });
  await dir.setSignIn(ADMIN, "group");
  return rule;
};
/** The changelog's lines for the group, oldest first: what happened, and to which group. */
const groupLog = async (dir: Directory) =>
  (await dir.config.history(ADMIN, { limit: 100 })).versions
    .reverse()
    .flatMap((v) => v.changes)
    .filter((c) => c.key == "access")
    .map((c) => `${c.access?.event} ${c.access?.kind}:${c.access?.value}`);

test("who may sign in: admins always; a user only by the one rule that is set: anyone, the group's members, or the listed people", async () => {
  const dir = fresh();
  // dee is in the group and not listed; lu is listed and outside the group; mo is both; pat is neither. ann is an
  // admin outside the group, with an account; koomen is the server's own admin (no account yet).
  await joined(dir, "dee", github(1, "dee", ["acme"]));
  await joined(dir, "lu", github(2, "lu", ["other"]));
  await joined(dir, "mo", github(3, "mo", ["acme"]));
  await joined(dir, "pat", github(4, "pat"));
  await joined(dir, "ann", github(5, "ann", ["other"]));
  await dir.users.setRole(ADMIN, "lu", "user");
  await dir.users.setRole(ADMIN, "mo", "user");
  await dir.users.setRole(ADMIN, "ann", "admin");
  expect([(await dir.users.get("lu"))?.access, (await dir.users.get("dee"))?.access, (await dir.users.get("ann"))?.access]).toEqual([
    true,
    false,
    false,
  ]);
  await dir.rules.set(ADMIN, { kind: "github_org", value: "acme" });
  const PEOPLE = ["dee", "lu", "mo", "pat", "ann", "koomen"];
  const under = async (rule: SignInRule) => {
    await dir.setSignIn(ADMIN, rule);
    const may = await Promise.all(PEOPLE.map((login) => dir.users.allowed(login)));
    return PEOPLE.filter((_, i) => may[i]);
  };
  // As a server starts: the listed people. The group is set, and lets nobody in: its member dee stays out.
  expect(await dir.signIn()).toBe("people");
  expect(await under("people")).toEqual(["lu", "mo", "ann", "koomen"]);
  // The group: its members only. Being listed lets nobody in: lu stays out.
  expect(await under("group")).toEqual(["dee", "mo", "ann", "koomen"]);
  expect(await under("anyone")).toEqual(PEOPLE);
  // A rule that is no longer set lets nobody in, at once: each change decides alone, in any order.
  for (const rule of ["group", "people", "anyone", "people", "group"] as const)
    expect(await under(rule)).toEqual(
      { anyone: PEOPLE, group: ["dee", "mo", "ann", "koomen"], people: ["lu", "mo", "ann", "koomen"] }[rule]
    );
  // Under the group, a place on the list changes nothing either way: mo, taken off it, is still in; pat, put on it, still out.
  await dir.users.add(ADMIN, "mo", { access: false });
  await dir.users.setRole(ADMIN, "pat", "user");
  expect(await under("group")).toEqual(["dee", "mo", "ann", "koomen"]);
  // Another group takes its place: the members of the group before it are out, the new one's are in.
  await dir.rules.set(ADMIN, { kind: "github_org", value: "other" });
  expect(await under("group")).toEqual(["lu", "ann", "koomen"]);
  // An admin made a user is a listed person (setRole): out under the group they aren't in, in under people.
  await dir.rules.set(ADMIN, { kind: "github_org", value: "acme" });
  await dir.users.setRole(ADMIN, "ann", "user");
  expect(await under("group")).toEqual(["dee", "mo", "koomen"]);
  expect(await under("people")).toEqual(["lu", "pat", "ann", "koomen"]);
});

test("the sign-in rule: people as a server starts; anyone lets every account in, and any other rule refuses at once whom it doesn't name; admins only", async () => {
  const dir = fresh();
  const pat = github(20, "pat");
  await joined(dir, "pat", pat);
  const at = async (rule: SignInRule) => {
    expect(await dir.setSignIn(ADMIN, rule)).toBe(rule);
    return [await dir.signIn(), await dir.users.allowed("pat"), await dir.mayJoin(github(21, "new"))];
  };
  expect([...SIGN_IN_RULES].sort()).toEqual(["anyone", "group", "people"]);
  expect(await dir.signIn()).toBe("people");
  expect(await dir.defaultRules()).toBe(true);
  expect(await at("people")).toEqual(["people", false, false]);
  expect(await at("anyone")).toEqual(["anyone", true, true]);
  expect(await dir.defaultRules()).toBe(false);
  // Back to the listed people: the account that open sign-in let in signs in nowhere, at once.
  expect(await at("people")).toEqual(["people", false, false]);
  expect((await resolve(dir, pat, { join: false })).kind).toBe("refused");
  // The group, with no group set: nobody but an admin.
  await at("anyone");
  expect(await at("group")).toEqual(["group", false, false]);
  expect(await dir.users.allowed("koomen")).toBe(true);
  expect(await dir.defaultRules()).toBe(false);
  // Only an admin sets it, and only to one of the three.
  await expect(dir.setSignIn({ login: "pat" }, "anyone")).rejects.toThrow("Only an admin");
  await expect(dir.setSignIn(ADMIN, "everyone" as SignInRule)).rejects.toThrow("anyone, group, people");
  await expect(dir.setSignIn(ADMIN, true as unknown as SignInRule)).rejects.toThrow("anyone, group, people");
  expect(await dir.signIn()).toBe("group");
  // A group alone, while the rule is people, is not the rules a server starts with.
  await dir.setSignIn(ADMIN, "people");
  expect(await dir.defaultRules()).toBe(true);
  await dir.rules.set(ADMIN, { kind: "github_org", value: "acme" });
  expect(await dir.defaultRules()).toBe(false);
});

test("single sign-on: the provider decides, so the rule reads anyone whatever is stored, everyone it admits signs in, and the rule can't be set", async () => {
  const sql = memory();
  // The same database, as a server with its own sign-in left it: the listed people only.
  await new Directory(sql, { admins: ["koomen"], providers: ["github"] }).setSignIn(ADMIN, "people");
  const dir = new Directory(sql, { admins: ["koomen"], providers: ["sso"] });
  const pat: Vouched = { provider: "sso", subject: "s-pat", handle: "pat@example.com", name: null, emails: [], groups: [] };
  expect(await dir.config.get("sign_in")).toBe("people");
  expect(await dir.signIn()).toBe("anyone");
  expect(await dir.mayJoin(pat)).toBe(true);
  await joined(dir, "pat", pat);
  expect((await dir.users.get("pat"))?.access).toBe(false);
  expect(await dir.users.allowed("pat")).toBe(true);
  for (const rule of SIGN_IN_RULES) await expect(dir.setSignIn(ADMIN, rule)).rejects.toThrow("With single sign-on");
  // The tools too: not the rule, not its default, not the group.
  const run = (name: string, args: Record<string, unknown>) => runTool(allTools().find((t) => t.name == name)!, args, { dir, who: ADMIN });
  for (const [name, args] of [
    ["set_access", { action: "sign_in", rule: "anyone" }],
    ["set_access", { action: "group", kind: "workspace", value: "example.com" }],
    ["set_access", { action: "group" }],
    ["set_setting", { key: "sign_in", value: "anyone" }],
    ["set_setting", { key: "sign_in", reset: true }],
  ] as const)
    await expect(run(name, args)).rejects.toThrow("With single sign-on");
  expect([await dir.config.get("sign_in", { fresh: true }), await dir.rules.all({ fresh: true })]).toEqual(["people", []]);
});

test("joining, with no account yet: an invited admin always; a user by the rule that is set alone", async () => {
  const dir = fresh();
  await dir.rules.set(ADMIN, { kind: "github_org", value: "acme" });
  // Invited as an admin and as a user, both outside the group; a member of the group, not invited; and a stranger.
  const { person: boss } = await dir.people.addUser(ADMIN, { provider: "github", handle: "boss" }, "admin");
  const { person: jo } = await dir.people.addUser(ADMIN, { provider: "github", handle: "jo" }, "user");
  const WHO: Record<string, Vouched> = {
    boss: github(Number(boss!.subject), "boss", ["other"]),
    jo: github(Number(jo!.subject), "jo", ["other"]),
    member: github(31, "member", ["acme"]),
    stranger: github(32, "stranger", []),
  };
  const invited: Record<string, UserRole> = { boss: "admin", jo: "user" };
  const under = async (rule: SignInRule) => {
    await dir.setSignIn(ADMIN, rule);
    const out: string[] = [];
    for (const [name, v] of Object.entries(WHO)) {
      const { may, person } = await dir.joining(v);
      // The invite is theirs where it lets them in, and gives the role; refused, it waits on.
      expect(person?.role ?? null).toBe((may && invited[name]) || null);
      expect(await dir.mayJoin(v)).toBe(may);
      if (may) out.push(name);
    }
    return out;
  };
  expect(await under("people")).toEqual(["boss", "jo"]);
  // The group: the invited user outside it does not join; the invited admin does.
  expect(await under("group")).toEqual(["boss", "member"]);
  expect(await under("anyone")).toEqual(["boss", "jo", "member", "stranger"]);
  // The invite taken away: the admin-to-be is a stranger again.
  await dir.people.remove(ADMIN, boss!.id);
  delete invited.boss;
  expect(await under("group")).toEqual(["member"]);
  // No group at all: under the group nobody joins but an invited admin.
  await dir.rules.clear(ADMIN);
  expect(await under("group")).toEqual([]);
  await dir.people.setRole(ADMIN, jo!.id, "admin");
  invited.jo = "admin";
  expect(await under("group")).toEqual(["jo"]);
  // Joined so, they sign in as the admin they were invited as.
  const login = await dir.identities.createAccount("jo", WHO.jo, { role: "admin", waited: jo!.id });
  expect(await dir.users.allowed(login)).toBe(true);
});

test("the list of people: unlist takes a user off it, and under people they sign in no more; an admin is refused", async () => {
  const dir = fresh();
  await joined(dir, "lu", github(2, "lu", ["acme"]));
  await dir.users.setRole(ADMIN, "lu", "user");
  await dir.users.add(ADMIN, "ann", { role: "admin" });
  expect(await dir.users.allowed("lu")).toBe(true);
  await expect(dir.users.unlist({ login: "lu" }, "lu")).rejects.toThrow("Only an admin");
  await expect(dir.users.unlist(ADMIN, "nobody")).rejects.toThrow("nobody isn't a user");
  await expect(dir.users.unlist(ADMIN, "ann")).rejects.toThrow("ann is an admin: admins can always sign in. Change their role first.");
  await expect(dir.users.unlist(ADMIN, "koomen")).rejects.toThrow("koomen is an admin");
  expect([(await dir.users.get("ann"))?.access, await dir.users.allowed("lu")]).toEqual([true, true]);
  // Off the list: the account stays, a user as before, and it signs in no more, at once.
  const off = await dir.users.unlist(ADMIN, "Lu");
  expect(off).toMatchObject({ login: "lu", role: "user", access: false });
  expect(await dir.users.get("lu")).toMatchObject({ login: "lu", role: "user", access: false });
  expect(await dir.users.allowed("lu")).toBe(false);
  expect((await resolve(dir, github(2, "lu", ["acme"]), { join: false })).kind).toBe("refused");
  expect((await dir.identities.find("github", "2"))?.login).toBe("lu");
  // The changelog has it, under the admin.
  const { versions } = await dir.config.history(ADMIN, { limit: 1 });
  expect(versions[0]).toMatchObject({ by: "koomen", changes: [{ key: "user", user: { login: "lu", event: "removed" } }] });
  // Not a ban: the group they are in lets them in while it is the rule, and listed again they are in under people.
  await group(dir, "github_org", "acme");
  expect(await dir.users.allowed("lu")).toBe(true);
  await dir.setSignIn(ADMIN, "people");
  expect(await dir.users.allowed("lu")).toBe(false);
  await dir.users.setRole(ADMIN, "lu", "user");
  expect(await dir.users.allowed("lu")).toBe(true);
  // Off the list twice is off the list.
  await dir.users.unlist(ADMIN, "lu");
  expect((await dir.users.unlist(ADMIN, "lu")).access).toBe(false);
});

test("one group at most: set takes the place of the group before it, clear takes it away, and the changelog has each", async () => {
  // The open Access page hears each change of the group, by the one key of who can sign in.
  const heard: string[] = [];
  const dir = new Directory(memory(), {
    admins: ["koomen"],
    providers: ["github", "google"],
    news: async (news) => void heard.push(...news.map((n) => n.key).filter((k) => !k.startsWith("change:"))),
  });
  const take = () => heard.splice(0);
  // (How a new account gets its username depends on the group: its row on the Sign-in page hears it too.)
  const HEARD = [SIGN_IN_KEY, "setting:usernames"];
  const now = async () => (await dir.rules.all({ fresh: true })).map((r) => `${r.kind}:${r.value}`);
  // Nothing to take away: nothing happens, and nothing is said.
  await dir.rules.clear(ADMIN);
  expect([await now(), await groupLog(dir), take()]).toEqual([[], [], []]);
  const acme = await dir.rules.set(ADMIN, { kind: "github_org", value: "@Acme " });
  expect(acme).toMatchObject({ kind: "github_org", value: "acme", addedBy: "koomen" });
  expect([await now(), await groupLog(dir)]).toEqual([["github_org:acme"], ["added github_org:acme"]]);
  expect(take()).toEqual(HEARD);
  // The same group again: the rule it is, and no change.
  expect(await dir.rules.set(ADMIN, { kind: "github_org", value: "ACME" })).toEqual(acme);
  expect([await now(), await groupLog(dir), take()]).toEqual([["github_org:acme"], ["added github_org:acme"], []]);
  // Another group: it is the one group, and the log has the one that went and the one that came.
  const org = await dir.rules.set(ADMIN, { kind: "workspace", value: "Example.com" });
  expect(org).toMatchObject({ kind: "workspace", value: "example.com" });
  expect(org.id).not.toBe(acme.id);
  expect(await dir.rules.list(ADMIN)).toEqual([org]);
  expect(await now()).toEqual(["workspace:example.com"]);
  expect(await groupLog(dir)).toEqual(["added github_org:acme", "removed github_org:acme", "added workspace:example.com"]);
  expect(take()).toEqual(HEARD);
  // A group that is refused changes nothing: the group before it stays.
  await expect(dir.rules.set(ADMIN, { kind: "workspace", value: "not a domain" })).rejects.toThrow("isn't a domain");
  await expect(dir.rules.set({ login: "bo" }, { kind: "github_org", value: "acme" })).rejects.toThrow("Only an admin");
  expect([await now(), take()]).toEqual([["workspace:example.com"], []]);
  // Taken away: no group, and while the group is the rule only admins sign in.
  await dir.setSignIn(ADMIN, "group");
  expect(take()).toEqual(["setting:sign_in", ...HEARD]);
  await joined(dir, "eve", google("g-eve", "eve@example.com", "example.com"));
  await dir.users.setRole(ADMIN, "eve", "user");
  take();
  expect([await dir.users.allowed("eve"), await dir.mayJoin(google("g-new", "new@example.com", "example.com"))]).toEqual([true, true]);
  await expect(dir.rules.clear({ login: "eve" })).rejects.toThrow("Only an admin");
  expect(await dir.rules.clear(ADMIN)).toBeUndefined();
  expect(await now()).toEqual([]);
  expect(await groupLog(dir)).toEqual([
    "added github_org:acme",
    "removed github_org:acme",
    "added workspace:example.com",
    "removed workspace:example.com",
  ]);
  expect(take()).toEqual(HEARD);
  expect([await dir.users.allowed("eve"), await dir.mayJoin(google("g-new", "new@example.com", "example.com"))]).toEqual([false, false]);
  expect(await dir.users.allowed("koomen")).toBe(true);
  expect(await dir.signIn()).toBe("group");
  // A group set again: its members are in again.
  await dir.rules.set(ADMIN, { kind: "workspace", value: "example.com" });
  expect(await dir.users.allowed("eve")).toBe(true);
});

test("the tools, as an admin's agent has them: set_access sets the rule, sets the group, and with no value takes the group away; set_user takes a user off the list", async () => {
  const dir = fresh();
  const run = (name: string, args: Record<string, unknown> = {}, who = ADMIN) =>
    runTool(allTools().find((t) => t.name == name)!, args, { dir, who }) as Promise<any>;
  const refused = (running: Promise<unknown>) =>
    running.then(
      () => null,
      (e: { status: number }) => e.status
    );
  await joined(dir, "dee", github(1, "dee", ["acme"]));
  await joined(dir, "lu", github(2, "lu", []));
  await dir.users.setRole(ADMIN, "lu", "user");
  const state = async () => {
    const { signIn, group } = await run("people");
    return [signIn, group && `${group.kind}:${group.value}`, await dir.users.allowed("dee"), await dir.users.allowed("lu")];
  };
  expect(await state()).toEqual(["people", null, false, true]);
  // The group, then the rule that makes it decide.
  expect(await run("set_access", { action: "group", kind: "github_org", value: "acme" })).toMatchObject({
    kind: "github_org",
    value: "acme",
  });
  expect(await state()).toEqual(["people", "github_org:acme", false, true]);
  expect(await run("set_access", { action: "sign_in", rule: "group" })).toEqual({
    signIn: "group",
    publicSharing: false,
    signedOutLinks: false,
    organization: { name: "acme" },
    before: "people",
  });
  expect(await state()).toEqual(["group", "github_org:acme", true, false]);
  // No value: the group is taken away, and the answer says that there is none. Only admins sign in until one is set.
  expect(await run("set_access", { action: "group" })).toEqual({ group: null });
  expect(await state()).toEqual(["group", null, false, false]);
  expect(await dir.users.allowed("koomen")).toBe(true);
  expect(await groupLog(dir)).toEqual(["added github_org:acme", "removed github_org:acme"]);
  // Again, with none to take: the same answer, and no line more.
  expect(await run("set_access", { action: "group", value: "" })).toEqual({ group: null });
  expect(await groupLog(dir)).toEqual(["added github_org:acme", "removed github_org:acme"]);
  // A user off the list, by their login: under people they sign in no more.
  expect(await run("set_access", { action: "sign_in", rule: "people" })).toMatchObject({ signIn: "people", before: "group" });
  expect(await state()).toEqual(["people", null, false, true]);
  expect(await run("set_user", { action: "remove", login: "lu" })).toMatchObject({ login: "lu", role: "user" });
  expect(await state()).toEqual(["people", null, false, false]);
  expect((await run("people")).users.map((u: { login: string }) => u.login)).toEqual(["koomen"]);
  // None of it without admin power.
  for (const args of [{ action: "sign_in", rule: "anyone" }, { action: "group", kind: "github_org", value: "acme" }, { action: "group" }])
    expect(await refused(run("set_access", args, { login: "lu", admin: false }))).toBe(403);
  expect(await refused(run("set_user", { action: "remove", login: "dee" }, { login: "lu", admin: false }))).toBe(403);
  expect(await state()).toEqual(["people", null, false, false]);
});

test("Google Workspace: the hd claim, never the email's domain; a personal account never matches", async () => {
  const dir = fresh();
  await group(dir, "workspace", "Example.com");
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

test("an account added by an address it verifies later takes the invite at its next sign-in, where the rule lets it in", async () => {
  const dir = fresh();
  await dir.setSignIn(ADMIN, "anyone");
  // Two accounts whose provider did not verify their address when they came in.
  await joined(dir, "gia", google("g1", "gia@example.com", null, false));
  await joined(dir, "hal", google("g2", "hal@example.com", null, false));
  await dir.setSignIn(ADMIN, "people");
  expect((await resolve(dir, google("g1", "gia@example.com", null, false), { join: false })).kind).toBe("refused");
  // An admin adds each by its address: nobody signs in with it yet, so each waits.
  const { person: gia } = await dir.people.addUser(ADMIN, { provider: "google", handle: "gia@example.com" }, "user");
  const { person: hal } = await dir.people.addUser(ADMIN, { provider: "google", handle: "hal@example.com" }, "admin");
  expect([gia?.role, hal?.role]).toEqual(["user", "admin"]);
  // A sign-in that does not verify the address takes nothing.
  expect((await resolve(dir, google("g1", "gia@example.com", null, false), { join: false })).kind).toBe("refused");
  expect((await dir.people.list(ADMIN)).length).toBe(2);
  // One that does: the account is listed (or an admin), by the admin who added it, and the wait ends.
  expect(await resolve(dir, google("g1", "gia@example.com"), { join: false })).toEqual({ kind: "in", login: "gia" });
  expect(await resolve(dir, google("g2", "hal@example.com"), { join: false })).toEqual({ kind: "in", login: "hal" });
  const [g, h] = [await dir.users.get("gia", { fresh: true }), await dir.users.get("hal", { fresh: true })];
  expect([g?.role, g?.access, g?.addedBy, h?.role, h?.access]).toEqual(["user", true, "koomen", "admin", false]);
  expect(await dir.people.list(ADMIN)).toEqual([]);

  // With the group as the rule, a user's invite does not let an account outside the group in: it waits on.
  await dir.setSignIn(ADMIN, "anyone");
  await joined(dir, "ivy", google("g3", "ivy@example.com", null, false));
  await group(dir, "workspace", "example.org");
  const { person: ivy } = await dir.people.addUser(ADMIN, { provider: "google", handle: "ivy@example.com" }, "user");
  expect((await resolve(dir, google("g3", "ivy@example.com"), { join: false })).kind).toBe("refused");
  expect((await dir.people.list(ADMIN)).map((p) => [p.id, p.subject])).toEqual([[ivy!.id, null]]);
  expect((await dir.users.get("ivy", { fresh: true }))?.access).toBe(false);
});

test("GitHub organizations: as GitHub answered at each sign-in, recorded on the identity", async () => {
  const dir = fresh();
  await group(dir, "github_org", "acme");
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
  const { person: jo } = await dir.people.addUser(ADMIN, { provider: "github", handle: "Jo" }, "user");
  expect(jo).toMatchObject({ provider: "github", handle: "jo", subject: (await lookup("github", "jo"))!.subject, role: "user" });
  await expect(dir.people.addUser(ADMIN, { provider: "github", handle: "no-such-person" }, "user")).rejects.toThrow(
    "GitHub has no account"
  );
  // The id matches, whatever the login is now; the login on another account (it changed hands) doesn't.
  expect(await dir.mayJoin(github(9999, "jo"))).toBe(false);
  await join("joanna", github(Number(jo!.subject), "jo-renamed"));
  expect(await dir.users.allowed("joanna")).toBe(true);
  expect((await dir.users.get("joanna"))?.access).toBe(true);
  expect(await dir.people.list(ADMIN)).toEqual([]);
  // Google: the verified email, at the first sign-in; then only that sub.
  await dir.people.addUser(ADMIN, { provider: "google", handle: "ida@example.com" }, "user");
  expect(await dir.mayJoin(google("g-ida", "ida@example.com", null, false))).toBe(false);
  expect(await dir.mayJoin({ ...github(5, "ida"), emails: [{ email: "ida@example.com", verified: true }] })).toBe(false);
  expect(await dir.mayJoin(google("g-ida", "ida@example.com"))).toBe(true);
  expect(await dir.mayJoin(google("g-other", "ida@example.com"))).toBe(false);
  await join("ida", google("g-ida", "ida@example.com"));
  expect(await dir.users.allowed("ida")).toBe(true);
  // Adding the account of someone who's a user already gives them the role.
  expect((await dir.people.addUser(ADMIN, { provider: "google", handle: "ida@example.com" }, "admin")).user?.role).toBe("admin");
  expect((await dir.people.addUser(ADMIN, { provider: "github", handle: "jo-renamed" }, "user")).person?.handle).toBe("jo-renamed");
  // A bootstrap admin (DEV_LOGIN) is one already: said, not refused.
  expect((await dir.people.addUser(ADMIN, { provider: "github", handle: "koomen" }, "user")).note).toBe("koomen is already an admin.");
  // A role for someone waiting changes; removed, they can't join.
  const { person: kai } = await dir.people.addUser(ADMIN, { provider: "github", handle: "kai" }, "user");
  expect((await dir.people.setRole(ADMIN, kai!.id, "admin")).role).toBe("admin");
  await dir.people.remove(ADMIN, kai!.id);
  expect(await dir.mayJoin(github(Number(kai!.subject), "kai"))).toBe(false);
  await expect(dir.people.addUser({ login: "joanna" }, { provider: "github", handle: "lee" }, "user")).rejects.toThrow("Only an admin");
});

test("document roles are never capped by server role: a regular user owns and edits documents shared with them", async () => {
  const dir = fresh();
  await dir.setSignIn(ADMIN, "anyone");
  await joined(dir, "kit", google("g-kit", "kit@example.com"));
  await dir.add({ id: "aaaaaaaa", owner: "kit", title: "Plan", created: 1, expires: null });
  expect(await dir.access({ login: "kit" }, (await dir.get("aaaaaaaa"))!)).toBe("owner");
  await dir.users.setRole(ADMIN, "kit", "user");
  expect(await dir.access({ login: "kit" }, (await dir.get("aaaaaaaa"))!)).toBe("owner");
});

test("maySignIn reads only what the rule that is set decides with; an admin is in with their own row alone", async () => {
  const sql = memory(),
    dir = new Directory(sql, { admins: ["koomen"] });
  await joined(dir, "kit", github(1, "kit", ["acme"]));
  await joined(dir, "lee", github(2, "lee", ["other"]));
  await joined(dir, "ann", github(3, "ann", []));
  await dir.users.setRole(ADMIN, "lee", "user");
  await dir.users.setRole(ADMIN, "ann", "admin");
  await dir.rules.set(ADMIN, { kind: "github_org", value: "acme" });
  /** What a server that remembers nothing yet reads to decide, by table: each read waits a moment, as D1's do. */
  const cold = async (login: string) => {
    const tables: string[] = [];
    const slow = {
      ...sql,
      all: async <T>(q: string, ...p: Parameters<typeof sql.all>[1][]) => {
        tables.push(/FROM (\w+)/.exec(q)![1]);
        await new Promise((r) => setTimeout(r, 0));
        return sql.all<T>(q, ...p);
      },
    };
    const may = await new Directory(slow, { admins: ["koomen"] }).users.allowed(login);
    return { may, tables: [...new Set(tables)].sort() };
  };
  // An admin: their row, and nothing more, whatever the rule.
  for (const rule of SIGN_IN_RULES) {
    await dir.setSignIn(ADMIN, rule);
    expect(await cold("ann")).toEqual({ may: true, tables: ["users"] });
  }
  // Anyone, and the listed people: the rule, and the row has the rest. No group is read, nor what a sign-in said.
  await dir.setSignIn(ADMIN, "anyone");
  expect(await cold("kit")).toEqual({ may: true, tables: ["server_config", "users"] });
  await dir.setSignIn(ADMIN, "people");
  expect(await cold("lee")).toEqual({ may: true, tables: ["server_config", "users"] });
  expect(await cold("kit")).toEqual({ may: false, tables: ["server_config", "users"] });
  // The group: the group, and the groups their sign-ins said they are in.
  await dir.setSignIn(ADMIN, "group");
  const kit = await cold("kit");
  expect(kit.may).toBe(true);
  expect(kit.tables).toEqual(expect.arrayContaining(["access_rules", "identities", "server_config", "users"]));
  expect((await cold("lee")).may).toBe(false);
});

test("the group's own rules: admins only; a Workspace or a GitHub organization only; values checked", async () => {
  const dir = fresh();
  await expect(dir.rules.set({ login: "bo" }, { kind: "workspace", value: "example.com" })).rejects.toThrow("Only an admin");
  expect(await dir.rules.list(ADMIN)).toEqual([]);
  await expect(dir.rules.list({ login: "bo" })).rejects.toThrow("Only an admin");
  await expect(dir.rules.set(ADMIN, { kind: "everybody", value: "" })).rejects.toThrow("isn't a kind of group");
  await expect(dir.rules.set(ADMIN, { kind: "account", value: "ada" })).rejects.toThrow("isn't a kind of group");
  await expect(dir.rules.set(ADMIN, { kind: "workspace", value: "not a domain" })).rejects.toThrow("isn't a domain");
  await expect(dir.rules.set(ADMIN, { kind: "github_org", value: "not a login" })).rejects.toThrow("isn't a GitHub organization's login");
  await expect(dir.rules.set(ADMIN, { kind: "github_org" })).rejects.toThrow("Give the GitHub organization's login");
  expect(await dir.rules.list(ADMIN)).toEqual([]);
  await expect(dir.people.addUser(ADMIN, { provider: "google", handle: "1+x@users.noreply.github.com" }, "user")).rejects.toThrow(
    "isn't an account's email address"
  );
  const org = await dir.rules.set(ADMIN, { kind: "github_org", value: "acme" });
  expect(org.value).toBe("acme");
  // A Workspace in its place: no organization is the group any more.
  await dir.rules.set(ADMIN, { kind: "workspace", value: "example.com" });
  expect((await dir.rules.list(ADMIN)).some((r) => r.kind == "github_org")).toBe(false);
  await dir.users.add(ADMIN, "lu");
  expect(await dir.users.allowed("lu")).toBe(true);
  // Their place on the list taken away, while the listed people sign in: they may not sign in.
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

test("a GitHub sign-in's organizations: active memberships only, as the pretend GitHub answers the person's token; none when it can't", async () => {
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
    expect(await memberships("https://gh.test/api", "ghu_unknown")).toEqual([]);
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
    await expect(dir.people.addUser(ADMIN, { provider: "github", handle: login }, "user")).rejects.toThrow(
      "GitHub's rate limit stops this lookup until 2030-01-01 12:34 UTC: try again then."
    );
    expect(await dir.people.list(ADMIN)).toEqual([]);
    // The app in use: the lookup is the app's. Their profile's URL, pasted: they wait for their first sign-in, by their login.
    app = APP;
    const { person } = await dir.people.addUser(ADMIN, { provider: "github", handle: `https://github.com/${login}` }, "user");
    expect(person).toMatchObject({ provider: "github", handle: login, subject: String(mockGithubId(login)), role: "user" });
    expect((await dir.people.list(ADMIN)).map((p) => p.handle)).toEqual([login]);
  } finally {
    globalThis.fetch = real;
  }
});

test("link sharing is off by default; a share with everyone on the server needs none, opens for people who signed in only, and counts only while a rule names who signs in", async () => {
  const dir = fresh();
  await dir.users.add(ADMIN, "ada");
  await dir.users.add(ADMIN, "cy");
  await dir.add({ id: "aaaaaaaa", owner: "ada", title: "Plan", created: 1, expires: null });
  const doc = (await dir.get("aaaaaaaa"))!;
  const everyone = () => dir.share({ login: "ada" }, "aaaaaaaa", "*", "viewer");
  const has = async (login: string) => (await dir.permissions("aaaaaaaa")).some((p) => p.login == login);
  expect(await dir.sharing()).toBe(false);
  // Link sharing off: the share link is refused, for the owner and so for their agent (one operation).
  await expect(dir.share({ login: "ada" }, "aaaaaaaa", "/s", "viewer")).rejects.toThrow("Link sharing is off on this server");
  expect(await has("/s")).toBe(false);
  // The share with everyone is made all the same, and link sharing on or off changes nothing for it.
  await everyone();
  for (const on of [false, true, false]) {
    await dir.setPublicSharing(ADMIN, on);
    expect([await dir.org(), await dir.access({ login: "cy" }, doc), await dir.access(null, doc)]).toEqual([true, "viewer", null]);
  }
  // Anyone signs in: the server has no organization. The share stays, and opens the document for nobody; no new one is made.
  await dir.setSignIn(ADMIN, "anyone");
  expect([await dir.org(), await has("*")]).toEqual([false, true]);
  expect(await dir.access({ login: "cy" }, doc)).toBe(null);
  expect(await dir.decide({ login: "cy" }, doc, [{ login: "*", role: "viewer" }])).toBe(null);
  expect(await dir.access({ login: "ada" }, doc)).toBe("owner");
  await expect(everyone()).rejects.toThrow("This server lets anyone sign in");
  // A rule that names who signs in: it counts again, as before.
  for (const rule of ["group", "people"] as const) {
    await dir.setSignIn(ADMIN, rule);
    expect([await dir.org(), await dir.access({ login: "cy" }, doc), await dir.access(null, doc)]).toEqual([true, "viewer", null]);
  }
  // Stopping the share is always allowed.
  await dir.setSignIn(ADMIN, "anyone");
  await dir.share({ login: "ada" }, "aaaaaaaa", "*", null);
  expect(await has("*")).toBe(false);
  // Only admins turn link sharing on or off.
  await expect(dir.setPublicSharing({ login: "ada" }, true)).rejects.toThrow("Only an admin");
});

test("a share with everyone on the server as an editor gives every signed-in user editor access", async () => {
  const dir = fresh();
  await dir.users.add(ADMIN, "ada");
  await dir.add({ id: "bbbbbbbb", owner: "ada", title: "Notes", created: 1, expires: null });
  await dir.share({ login: "ada" }, "bbbbbbbb", "*", "editor");
  await dir.identities.createAccount("dee", google("g-dee", "dee@example.com"));
  expect(await dir.access({ login: "dee" }, (await dir.get("bbbbbbbb"))!)).toBe("editor");
});

test("a share goes only to someone who may sign in by the rule that is set, and the page says why not; one made before stays", async () => {
  const dir = fresh();
  await dir.users.add(ADMIN, "ada");
  await dir.add({ id: "cccccccc", owner: "ada", title: "Brief", created: 1, expires: null });
  const shareTo = (login: string) => dir.share({ login: "ada" }, "cccccccc", login, "viewer");
  const shared = async () => (await dir.permissions("cccccccc")).map((p) => p.login);
  // An admin's own document: what a refusal offers the admin who shares.
  await dir.add({ id: "eeeeeeee", owner: "koomen", title: "Notes", created: 1, expires: null });
  const adminShares = (login: string, o?: { add: boolean }) => dir.share(ADMIN, "eeeeeeee", login, "viewer", o);
  /** What a refusal says, and what it offers an admin to do instead (none: null). */
  const refusal = (sharing: Promise<unknown>) =>
    sharing.then(
      () => null,
      (e: { message: string; offer?: string }) => ({ message: e.message, offer: e.offer ?? null })
    );
  // The listed people sign in (as a server starts). Nobody lets them in: refused, saying so.
  await expect(shareTo("nobody@example.net")).rejects.toThrow(
    "nobody@example.net doesn't have access to this Erga server yet. Ask an admin to add them, then share it again."
  );
  await expect(shareTo("nobody")).rejects.toThrow("There's no user nobody on this server");
  // A listed user: yes.
  await dir.identities.createAccount("cal", google("g-cal", "cal@example.com"), { role: "user" });
  await shareTo("cal");
  // By the address their sign-in verified: the share is their account's.
  expect((await shareTo("Cal@Example.com")).map((p) => p.login)).toEqual(["ada", "cal"]);
  // A user who isn't listed: no.
  await dir.identities.createAccount("bea", google("g-bea", "bea@example.com"));
  await expect(shareTo("bea")).rejects.toThrow("bea doesn't have access");
  // Never signed in: no username yet, so by their address, if it may join: an admin listed it.
  await expect(shareTo("fox")).rejects.toThrow("Share it with their email address instead");
  await expect(shareTo("hal@example.net")).rejects.toThrow("doesn't have access");
  await dir.people.addUser(ADMIN, { provider: "google", handle: "hal@example.net" }, "user");
  await shareTo("hal@example.net");
  // A group that is set lets nobody get a share while the listed people sign in: not its member, not its domain's address.
  await dir.rules.set(ADMIN, { kind: "github_org", value: "acme" });
  await dir.identities.createAccount("dan", github(10, "dan", ["acme"]));
  await expect(shareTo("dan")).rejects.toThrow("dan doesn't have access");
  await dir.rules.set(ADMIN, { kind: "workspace", value: "example.org" });
  await expect(shareTo("gil@example.org")).rejects.toThrow("doesn't have access");
  // To an admin the refusal offers to list them and share; taken, they are listed, and the share is made.
  expect(await refusal(adminShares("bea"))).toEqual({
    message: "bea doesn't have access to this Erga server yet.",
    offer: "Add bea to this server and share",
  });
  expect((await adminShares("bea", { add: true })).map((p) => p.login)).toEqual(["koomen", "bea"]);
  expect((await dir.users.get("bea"))?.access).toBe(true);
  await shareTo("bea");

  // The group's members sign in: an organization's member, as their last sign-in recorded, yes; someone else, no.
  await group(dir, "github_org", "acme");
  await shareTo("dan");
  await dir.identities.createAccount("eli", github(11, "eli", ["other"]));
  const GROUP_ONLY = "Only the members of this server's group can sign in.";
  await expect(shareTo("eli")).rejects.toThrow(`eli doesn't have access to this Erga server yet. ${GROUP_ONLY}`);
  // A listed person outside the group gets no new share, and an address that waits on the list none either. The
  // refusal offers an admin nothing, and adds nobody: a place on the list would let nobody in.
  await dir.identities.createAccount("ned", google("g-ned", "ned@example.com"), { role: "user" });
  await dir.people.addUser(ADMIN, { provider: "google", handle: "ivo@example.net" }, "user");
  const waiting = (await dir.people.list(ADMIN)).map((w) => w.handle);
  for (const to of ["ned", "eli", "ivo@example.net", "nobody@example.net"]) {
    const no = { message: `${to} doesn't have access to this Erga server yet. ${GROUP_ONLY}`, offer: null };
    expect(await refusal(shareTo(to))).toEqual(no);
    expect(await refusal(adminShares(to))).toEqual(no);
    expect(await refusal(adminShares(to, { add: true }))).toEqual(no);
  }
  expect([(await dir.users.get("eli"))?.access, (await dir.people.list(ADMIN)).map((w) => w.handle)]).toEqual([false, waiting]);
  expect((await dir.permissions("eeeeeeee")).map((p) => p.login)).toEqual(["koomen", "bea"]);
  await expect(shareTo("fox")).rejects.toThrow("Share it with their email address instead");
  // An address an admin added as an admin joins whatever the rule (Directory.joining): it gets a share.
  await dir.people.addUser(ADMIN, { provider: "google", handle: "zoe@example.net" }, "admin");
  await shareTo("zoe@example.net");
  await dir.share({ login: "ada" }, "cccccccc", "zoe@example.net", null);
  // The shares made before stay (sign-in still checks them).
  expect(await shared()).toEqual(["ada", "bea", "cal", "dan", "hal@example.net"]);
  // An address joins only when the group is a Workspace with its domain.
  await expect(shareTo("gil@example.org")).rejects.toThrow(`gil@example.org doesn't have access to this Erga server yet. ${GROUP_ONLY}`);
  await dir.rules.set(ADMIN, { kind: "workspace", value: "example.org" });
  await shareTo("gil@example.org");
  await expect(shareTo("gil@example.net")).rejects.toThrow(GROUP_ONLY);
  // Their first sign-in with that address verified takes it.
  const gil = google("g-gil", "gil@example.org", "example.org");
  await dir.identities.createAccount("gil", gil);
  await dir.claimShares("gil", gil);
  expect(await shared()).toEqual(["ada", "bea", "cal", "dan", "gil", "hal@example.net"]);
  expect(await dir.access({ login: "gil" }, (await dir.get("cccccccc"))!)).toBe("viewer");
  // Anyone may sign in: anyone may get a share.
  await dir.setSignIn(ADMIN, "anyone");
  await shareTo("fox");
  await shareTo("eli");
  // Shares made before stay when the rule changes (sign-in still checks them).
  await dir.setSignIn(ADMIN, "people");
  expect(await shared()).toContain("fox");
  // Stopping a share is always allowed; so is an admin, whatever the rule.
  await dir.share({ login: "ada" }, "cccccccc", "fox", null);
  await shareTo("koomen");
  await dir.setSignIn(ADMIN, "group");
  await dir.share({ login: "ada" }, "cccccccc", "eli", null);
  await dir.share({ login: "ada" }, "cccccccc", "koomen", null);
  await shareTo("koomen");
});

test("a share that waits under an address goes only to a sign-in that verified it: never an unverified or noreply one", async () => {
  const dir = fresh();
  await dir.users.add(ADMIN, "ada");
  await dir.add({ id: "dddddddd", owner: "ada", title: "Brief", created: 1, expires: null });
  await dir.setSignIn(ADMIN, "anyone");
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
