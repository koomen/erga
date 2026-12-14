// The tools every agent has (the server's operations), on an in-memory directory:
// one set for every agent, admin tools only with admin power (never the editor's agent's), a setting the deploy
// locks seen but not changed, users managed as an admin can, sharing by a document's owner, and the editor's agent
// working in another document.

import * as Effect from "effect/Effect";
import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { Directory, LOCAL_DEFAULTS, type Who } from "../../../server/directory/index.ts";
import { agentTools, allTools, documentTools, documentToolsHere, jsonSchemaOf, opsOf, runTool, toolsFor } from "../../../agents/tools";
import { KINDS } from "../../../contracts/tools/index";
import { type Caller, OPERATIONS, OperationError } from "../../../server/operations/index.ts";
import { VIA } from "../../../shared/attribution";
import type { Platform } from "../../../server/platform";
import { makeHome } from "../../../server/documents/index.ts";
import { newDocDialog, templateById } from "../../../server/pages/templates.ts";
import { person, runTool as overHttp, server } from "../../helpers/app";
import { memory } from "../../helpers/memory-sql";

function fresh(opts: ConstructorParameters<typeof Directory>[1] = {}): Directory {
  const sql = memory();
  return new Directory(sql, opts);
}

const tool = (name: string) => allTools().find((t) => t.name == name)!;
const run = (ctx: Caller, name: string, args: Record<string, unknown> = {}) => runTool(tool(name), args, ctx) as Promise<any>;
const failure = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    return e as OperationError;
  }
  throw new Error("it didn't fail");
};

test("admin tools are offered to admins only, and refused to anyone else", async () => {
  const dir = fresh({ admins: ["root"] });
  await Effect.runPromise(dir.users.add({ login: "root", admin: true }, "bo"));
  const names = async (who: Who) => (await toolsFor({ dir, who, here: "aaaaaaaa" })).map((t) => t.name);
  const ops = async (who: Who) => (await toolsFor({ dir, who, here: "aaaaaaaa" })).flatMap(opsOf);
  expect(await names({ login: "root", admin: true })).toEqual(KINDS.map((k) => k.name));
  expect(await ops({ login: "root", admin: true })).toContain("set_setting");
  expect(await names({ login: "bo" })).toEqual(["skill", "documents", "read", "edit", "page"]);
  expect((await ops({ login: "bo" })).sort()).toEqual(
    [...OPERATIONS.filter((o) => !o.admin).map((o) => o.name), ...documentTools().map((t) => t.name)].sort()
  );
  const e = await failure(run({ dir, who: { login: "bo" } }, "settings"));
  expect(e).toBeInstanceOf(OperationError);
  expect(e.status).toBe(403);
  // A person's own agent gets the same, as its loop runs them.
  const bo = { dir, who: { login: "bo" }, here: "aaaaaaaa" };
  expect(agentTools(await toolsFor(bo, true), bo).map((t) => t.name)).toEqual(await names({ login: "bo" }));
  const root = { dir, who: { login: "root", admin: true } };
  const forRoot = agentTools(await toolsFor(root, true), root);
  const out = await forRoot.find((t) => t.name == "settings")!.execute("x", {});
  expect(JSON.parse((out.content[0] as { text: string }).text).settings.map((e: { key: string }) => e.key)).toContain(
    "delete_docs_after_hours"
  );
});

test("settings: set, a number given as a string, bad values explained, reset, locked ones refused", async () => {
  const dir = fresh({ admins: ["root"] });
  const root = { dir, who: { login: "root", admin: true } };
  expect((await run(root, "set_setting", { key: "delete_docs_after_hours", value: 48 })).value).toBe(48);
  const set = await run(root, "set_setting", { key: "delete_docs_after_hours", value: "12" });
  expect([set.value, set.source, set.updatedBy, set.locked]).toEqual([12, "set", "root", false]);
  let e = await failure(run(root, "set_setting", { key: "delete_docs_after_hours", value: -1 }));
  expect([e.status, /whole number/.test(e.message)]).toEqual([400, true]);
  e = await failure(run(root, "set_setting", { key: "nope", value: 1 }));
  expect([e.status, e.message.includes("delete_docs_after_hours")]).toEqual([400, true]);
  // Never: null, or "null" / "never" as a model may send it.
  for (const value of [null, "null", "never"])
    expect((await run(root, "set_setting", { key: "delete_docs_after_hours", value })).value).toBeNull();
  expect((await run(root, "set_setting", { key: "delete_docs_after_hours", reset: true })).source).toBe("default");

  const locked = fresh({ admins: ["root"], locked: { delete_docs_after_hours: 6 } });
  const lroot = { dir: locked, who: { login: "root", admin: true } };
  const entry = (await run(lroot, "settings")).settings.find((e: { key: string }) => e.key == "delete_docs_after_hours");
  expect([entry.value, entry.source, entry.locked]).toEqual([6, "locked", true]);
  e = await failure(run(lroot, "set_setting", { key: "delete_docs_after_hours", value: 10 }));
  expect([e.status, /fixed by the deploy/.test(e.message)]).toEqual([403, true]);
  e = await failure(run(lroot, "set_setting", { key: "delete_docs_after_hours", reset: true }));
  expect(e.status).toBe(403);
});

test("users: add by provider account with a role, make admin, demote, take off the list; bootstrap admins and yourself are kept", async () => {
  const dir = fresh({
    admins: ["root"],
    providers: ["github", "google"],
    lookup: (_provider, login) => Effect.succeed(login.startsWith("no-such-") ? null : { subject: String(login.length), handle: login }),
  });
  const root = { dir, who: { login: "root", admin: true } };
  // Before their first sign-in: their GitHub account (its id found) or Google email, and one role.
  const { person } = await run(root, "set_user", { action: "add", provider: "github", handle: "Cy", role: "user" });
  expect(person).toMatchObject({
    waiting: true,
    provider: "github",
    handle: "cy",
    role: "user",
    roleLabel: "User",
    addedBy: "root",
  });
  expect((await run(root, "set_user", { action: "role", person: person.person, role: "admin" })).roleLabel).toBe("Admin");
  expect(
    (await failure(run(root, "set_user", { action: "add", provider: "github", handle: "no-such-one", role: "user" }))).message
  ).toMatch(/GitHub has no account/);
  expect((await run(root, "set_user", { action: "add", provider: "github", handle: "root", role: "admin" })).note).toBe(
    "root is already an admin."
  );
  expect(await run(root, "set_user", { action: "remove", person: person.person })).toEqual({ removed: { person: person.person } });
  await Effect.runPromise(dir.users.add(root.who, "bo", { name: "Bo B" }));
  expect((await run(root, "people")).users.find((u: { login?: string }) => u.login == "bo")).toMatchObject({
    name: "Bo B",
    role: "user",
    roleLabel: "User",
  });
  expect((await run(root, "set_user", { action: "role", login: "bo", role: "admin" })).role).toBe("admin");
  // Bo, an admin now, has the tools.
  expect((await toolsFor({ dir, who: { login: "bo", admin: true } })).some((t) => t.name == "people")).toBe(true);
  // Without admin power (a token without the admin scope), an admin has none of them, and each is refused, saying so.
  expect((await toolsFor({ dir, who: { login: "bo" } })).some((t) => t.name == "people")).toBe(false);
  expect((await failure(run({ dir, who: { login: "bo" } }, "people"))).message).toMatch(/no admin power/);
  expect(
    (await run({ dir, who: { login: "bo", admin: true } }, "people")).users.map(
      (u: { login: string; bootstrap: boolean }) => `${u.login}${u.bootstrap ? "*" : ""}`
    )
  ).toEqual(["bo", "root*"]);
  let e = await failure(run(root, "set_user", { action: "role", login: "root", role: "user" }));
  expect([e.status, /DEV_LOGIN/.test(e.message)]).toEqual([403, true]);
  e = await failure(run(root, "set_user", { action: "role", login: "nobody", role: "user" }));
  expect(e.status).toBe(404);
  // Remove is for a waiting invite (person) or a listed user (login): one of the two. An admin stays: admins always sign in.
  e = await failure(run(root, "set_user", { action: "remove" }));
  expect([e.status, e.message]).toEqual([400, "remove needs person."]);
  e = await failure(run(root, "set_user", { action: "remove", login: "bo" }));
  expect([e.status, e.message]).toEqual([403, "bo is an admin: admins can always sign in. Change their role first."]);
  e = await failure(run(root, "set_user", { action: "remove", login: "root" }));
  expect([e.status, /root is an admin/.test(e.message)]).toEqual([403, true]);
  e = await failure(run(root, "set_user", { action: "remove", login: "nobody" }));
  expect([e.status, e.message]).toEqual([404, "nobody isn't a user."]);
  expect((await dir.users.get("bo"))?.role).toBe("admin");
  e = await failure(run(root, "set_user", { action: "add", provider: "github", handle: "not a login", role: "user" }));
  expect(e.status).toBe(403);
  // "No role" is no role to set.
  e = await failure(run(root, "set_user", { action: "role", login: "bo", role: "none" }));
  expect([e.status, /A user's role is admin/.test(e.message)]).toEqual([403, true]);
  // A user again, Bo is a listed person, and signs in while the listed people do. Taken off the list (remove, by his
  // login), his account stays, off the list, and nothing lets him in. Someone without admin power takes nobody off.
  expect((await run(root, "set_user", { action: "role", login: "bo", role: "user" })).role).toBe("user");
  expect([(await run(root, "people")).signIn, await dir.users.allowed("bo")]).toEqual(["people", true]);
  expect((await failure(run({ dir, who: { login: "bo" } }, "set_user", { action: "remove", login: "bo" }))).status).toBe(403);
  expect(await dir.users.allowed("bo")).toBe(true);
  expect(await run(root, "set_user", { action: "remove", login: "Bo" })).toMatchObject({
    login: "bo",
    name: "Bo B",
    role: "user",
    roleLabel: "User",
    bootstrap: false,
  });
  expect(await dir.users.allowed("bo")).toBe(false);
  expect((await dir.users.get("bo"))?.name).toBe("Bo B");
  expect((await run(root, "people")).users.map((u: { login: string }) => u.login)).toEqual(["root"]);
  expect((await Effect.runPromise(dir.config.history(root.who, { limit: 1 }))).versions[0]).toMatchObject({
    by: "root",
    changes: [{ key: "user", from: null, to: null, user: { login: "bo", event: "removed" } }],
  });
  // Anyone signs in: he is let in, and signs in again, still with no row.
  await run(root, "set_access", { action: "sign_in", rule: "anyone" });
  expect(await dir.users.allowed("bo")).toBe(true);
  expect((await run(root, "people")).users.map((u: { login: string }) => u.login)).toEqual(["root"]);
});

test("access: who can sign in is one rule; the one group set, replaced and taken away; public sharing switched independently; people reads them", async () => {
  const dir = fresh({ admins: ["root"] });
  const root = { dir, who: { login: "root", admin: true } };
  // dee is in the group and not listed; lu is listed and in no group.
  const github = (id: number, login: string, orgs: string[]) => ({
    provider: "github" as const,
    subject: String(id),
    handle: login,
    name: null,
    emails: [],
    groups: orgs.map((o) => `github_org:${o}`),
  });
  await Effect.runPromise(dir.identities.createAccount("dee", github(1, "dee", ["acme"])));
  await Effect.runPromise(dir.identities.createAccount("lu", github(2, "lu", []), { role: "user" }));
  const allowed = async () => [await dir.users.allowed("dee"), await dir.users.allowed("lu"), await dir.users.allowed("root")];
  // As a server starts: the listed people, no group.
  let people = await run(root, "people");
  expect([people.signIn, people.group, people.publicSharing]).toEqual(["people", null, false]);
  expect("rules" in people || "anyoneSignIn" in people).toBe(false);
  expect(people.users.map((u: { login: string }) => u.login)).toEqual(["lu", "root"]);
  // The group: set alone, it lets nobody in; it decides once it is the rule, and then the list lets nobody in.
  const rule = await run(root, "set_access", { action: "group", kind: "github_org", value: "Acme" });
  expect(rule).toMatchObject({ who: "GitHub organization: acme", kind: "github_org", value: "acme", addedBy: "root" });
  people = await run(root, "people");
  expect([people.signIn, people.group]).toEqual(["people", rule]);
  expect(await allowed()).toEqual([false, true, true]);
  expect(await run(root, "set_access", { action: "sign_in", rule: "group" })).toEqual({
    signIn: "group",
    publicSharing: false,
    signedOutLinks: false,
    organization: { name: "acme" },
    before: "people",
  });
  expect(await allowed()).toEqual([true, false, true]);
  // Public sharing and who can sign in are independent.
  expect(await run(root, "set_access", { action: "public", on: true })).toEqual({
    signIn: "group",
    publicSharing: true,
    signedOutLinks: false,
    organization: { name: "acme" },
    before: false,
  });
  expect(await run(root, "set_access", { action: "sign_in", rule: "anyone" })).toEqual({
    signIn: "anyone",
    publicSharing: true,
    signedOutLinks: false,
    organization: null,
    before: "group",
  });
  expect(await allowed()).toEqual([true, true, true]);
  // The setting is the same rule, by its key.
  expect((await run(root, "set_setting", { key: "sign_in", value: "people" })).value).toBe("people");
  people = await run(root, "people");
  expect([people.signIn, people.publicSharing, people.group]).toEqual(["people", true, rule]);
  expect(await allowed()).toEqual([false, true, true]);
  expect((await run(root, "set_setting", { key: "sign_in", value: "Group" })).value).toBe("group");
  expect((await run(root, "set_setting", { key: "sign_in", reset: true })).value).toBe("people");
  let e = await failure(run(root, "set_setting", { key: "sign_in", value: true }));
  expect([e.status, /anyone, group, people/.test(e.message)]).toEqual([400, true]);
  expect((await failure(run(root, "set_setting", { key: "anyone_sign_in", value: true }))).status).toBe(400);
  expect((await run(root, "settings")).settings.find((s: { key: string }) => s.key == "sign_in")).toMatchObject({
    label: "Who can sign in",
    value: "people",
    default: "people",
  });
  for (const args of [
    { action: "sign_in", rule: "everyone" },
    { action: "sign_in", rule: true },
  ]) {
    e = await failure(run(root, "set_access", args));
    expect([e.status, e.message]).toEqual([400, "rule: anyone, group, people."]);
  }
  e = await failure(run(root, "set_access", { action: "sign_in" }));
  expect([e.status, e.message]).toEqual([400, "sign_in needs rule."]);
  expect((await run(root, "people")).signIn).toBe("people");
  // Another group takes the place of the one before it: one group at most. The same again changes nothing.
  const org = await run(root, "set_access", { action: "group", kind: "workspace", value: "example.com" });
  expect(org).toMatchObject({ who: "Google Workspace organization: example.com", kind: "workspace", value: "example.com" });
  expect(await run(root, "set_access", { action: "group", kind: "workspace", value: "Example.com" })).toEqual(org);
  expect([(await run(root, "people")).group, (await dir.rules.all({ fresh: true })).length]).toEqual([org, 1]);
  // A group that is no group is refused, and the group stays.
  e = await failure(run(root, "set_access", { action: "group", kind: "workspace", value: "not a domain" }));
  expect([e.status, /isn't a domain/.test(e.message)]).toEqual([403, true]);
  e = await failure(run(root, "set_access", { action: "group", value: "example.org" }));
  expect([e.status, e.message]).toEqual([400, "group needs kind."]);
  e = await failure(run(root, "set_access", { action: "group", kind: "team", value: "example.org" }));
  expect(e.status).toBe(403);
  expect((await run(root, "people")).group).toEqual(org);
  // No value: no group. While the group is the rule, only admins sign in then.
  await run(root, "set_access", { action: "sign_in", rule: "group" });
  for (const none of [{}, { value: "" }, { value: " " }, { kind: "workspace" }]) {
    expect(await run(root, "set_access", { action: "group", ...none })).toEqual({ group: null });
    expect([(await run(root, "people")).group, (await run(root, "people")).signIn]).toEqual([null, "group"]);
    expect(await allowed()).toEqual([false, false, true]);
    if (!("kind" in none)) await run(root, "set_access", { action: "group", kind: "github_org", value: "acme" });
  }
  // The changelog has each group that came and went, under the admin.
  const log = (await Effect.runPromise(dir.config.history(root.who, { limit: 100 }))).versions
    .reverse()
    .flatMap((v) => v.changes)
    .flatMap((c) => (c.access ? [`${c.access.event} ${c.access.kind}:${c.access.value}`] : []));
  expect(log.slice(0, 4)).toEqual([
    "added github_org:acme",
    "removed github_org:acme",
    "added workspace:example.com",
    "removed workspace:example.com",
  ]);
  expect(log.at(-1)).toBe("removed github_org:acme");
  // The actions that were (add, remove, anyone) are none now; neither is one nobody knows.
  for (const args of [
    { action: "add", kind: "github_org", value: "acme" },
    { action: "remove", id: 1 },
    { action: "anyone", on: true },
    { action: "change", id: 1 },
  ]) {
    e = await failure(run(root, "set_access", args));
    expect([e.status, e.message]).toEqual([400, "action: sign_in, group, public or signed_out."]);
  }
  expect((await run(root, "people")).signIn).toBe("group");
  // Without admin power: none of it.
  for (const args of [{ action: "sign_in", rule: "anyone" }, { action: "group", kind: "github_org", value: "acme" }, { action: "group" }])
    expect((await failure(run({ dir, who: { login: "lu" } }, "set_access", args))).status).toBe(403);
  expect([(await run(root, "people")).signIn, (await run(root, "people")).group]).toEqual(["group", null]);
  expect((await failure(run(root, "set_user", { action: "deploy", login: "root" }))).status).toBe(400);
});

test("sharing: the owner sees and changes who has access; editors change the Document LLM API; the document agent defaults to its document", async () => {
  // Link sharing is on here (the Access page's switch), and the listed people sign in: the server has an organization.
  const dir = fresh({ defaults: LOCAL_DEFAULTS, admins: ["root"] });
  // Bo and Cy may sign in here (a share goes only to someone who may).
  for (const l of ["bo", "cy"]) await Effect.runPromise(dir.users.add({ login: "root", admin: true }, l));
  await dir.add({ id: "aaaaaaaa", owner: "ada", title: "Plan", created: 1 });
  const ada = { dir, who: { login: "ada" } };
  let r = await run(ada, "share_document", { document: "/ada/plan", login: "Bo", role: "editor" });
  expect(r.permissions.map((p: { login: string; role: string }) => `${p.login}:${p.role}`)).toEqual(["ada:owner", "bo:editor"]);
  r = await run({ ...ada, here: "aaaaaaaa" }, "share_document", { login: "*", role: "viewer" });
  expect(r.document.address).toBe("/ada/plan");
  // The Document LLM API, set alone: the answer says who has access too.
  r = await run(ada, "share_document", { document: "plan", llm_api: true });
  expect([r.permissions.length, r.llmApi.on]).toEqual([3, true]);
  // The viewer's bars and the readers' agent are no options: the viewer always has both.
  expect((await failure(run(ada, "share_document", { document: "plan" }))).status).toBe(400);
  // Bo, an editor by name, shares it too (and sees who has access), until the owner turns that off: the switch is the owner's.
  const bo = { dir, who: { login: "bo" } };
  r = await run(bo, "share_document", { document: "aaaaaaaa", login: "cy", role: "viewer" });
  expect([r.permissions.length, r.editorsShare]).toEqual([4, true]);
  await run(bo, "share_document", { document: "aaaaaaaa", login: "cy", role: "none" });
  expect((await failure(run(bo, "share_document", { document: "aaaaaaaa", editors_share: false }))).status).toBe(403);
  r = await run(ada, "share_document", { document: "plan", editors_share: false });
  expect([r.permissions.length, r.editorsShare]).toEqual([3, false]);
  const e = await failure(run(bo, "share_document", { document: "aaaaaaaa", login: "cy", role: "editor" }));
  expect([e.status, e.message]).toEqual([403, "Only the owner can share this document."]);
  // Bo still changes the Document LLM API, and doesn't see who has access; Cy, not shared with, may not.
  r = await run({ dir, who: { login: "bo" } }, "share_document", { document: "aaaaaaaa", llm_api: false });
  expect([r.llmApi.on, "anyoneWithLink" in r, r.organization, r.permissions]).toEqual([false, false, undefined, undefined]);
  expect((await failure(run({ dir, who: { login: "cy" } }, "share_document", { document: "aaaaaaaa", llm_api: true }))).status).toBe(403);
  expect((await failure(run(ada, "share_document", { login: "cy", role: "editor" }))).status).toBe(400);
  expect((await failure(run(ada, "share_document", { document: "/ada/none", login: "cy", role: "editor" }))).status).toBe(404);
  expect((await failure(run(ada, "share_document", { document: "plan", login: "cy" }))).status).toBe(400);
  r = await run(ada, "share_document", { document: "aaaaaaaa", login: "bo", role: "none" });
  expect(r.permissions.map((p: { login: string }) => p.login)).toEqual(["ada", "*"]);
  expect([r.publicSharing, r.organization]).toEqual([true, { name: null }]);
  expect(await dir.access({ login: "cy" }, (await dir.get("aaaaaaaa"))!)).toBe("viewer");
  // Link sharing off: the share link is refused, for a person's page and an agent alike; the share with everyone on the
  // server is another thing, and stays as it is.
  const root = { dir, who: { login: "root", admin: true } };
  await run(root, "set_access", { action: "public", on: false });
  const off = await failure(run(ada, "share_document", { document: "aaaaaaaa", login: "/s", role: "viewer" }));
  expect([off.status, /Link sharing is off on this server/.test(off.message)]).toEqual([403, true]);
  r = await run(ada, "share_document", { document: "aaaaaaaa", login: "*", role: "editor" });
  expect([r.publicSharing, r.organization]).toEqual([false, { name: null }]);
  expect(await dir.access({ login: "cy" }, (await dir.get("aaaaaaaa"))!)).toBe("editor");
  // Anyone signs in: the server has no organization. The share with everyone is refused; the one made before stays, and
  // counts for nothing, until a rule names who signs in again.
  await run(root, "set_access", { action: "sign_in", rule: "anyone" });
  const open = await failure(run(ada, "share_document", { document: "aaaaaaaa", login: "*", role: "viewer" }));
  expect([open.status, /lets anyone sign in/.test(open.message)]).toEqual([403, true]);
  r = await run(ada, "share_document", { document: "aaaaaaaa", llm_api: true });
  expect([r.organization, r.permissions.map((p: { login: string }) => p.login)]).toEqual([null, ["ada", "*"]]);
  expect(await dir.access({ login: "cy" }, (await dir.get("aaaaaaaa"))!)).toBeNull();
  await run(root, "set_access", { action: "sign_in", rule: "people" });
  expect(await dir.access({ login: "cy" }, (await dir.get("aaaaaaaa"))!)).toBe("editor");
  await run(root, "set_access", { action: "sign_in", rule: "anyone" });
  r = await run(ada, "share_document", { document: "aaaaaaaa", login: "*", role: "none" });
  expect(r.permissions.map((p: { login: string }) => p.login)).toEqual(["ada"]);
});

test("the Site template makes a document with two pages that link to each other: from /new's menu and from create_document", async () => {
  const dir = fresh();
  const { platform } = platformOf(dir);
  const read = (f: string) => readFileSync(new URL(`../../../templates/project/${f}`, import.meta.url), "utf8");
  (platform as { templates: Platform["templates"] }).templates = async (folder) =>
    folder == "project" ? { "index.html": read("index.html"), "about.html": read("about.html") } : null;
  const created: string[][] = [];
  platform.docs.create = async (_doc, files) => {
    created.push(Object.keys(files).sort());
    return true;
  };
  expect(templateById("project")!.name).toBe("Site");
  expect(newDocDialog((p) => p)).toContain('data-template="project"');
  expect(read("index.html")).toContain('href="about.html"');
  expect(read("about.html")).toContain('href="index.html"');
  const ada: Caller = { dir, who: { login: "ada" }, platform, origin: "https://erga.test" };
  const r = await run(ada, "create_document", { template: "project" });
  expect(created).toEqual([["about.html", "index.html"]]);
  expect((await dir.get(r.id))?.pages).toBe(2);
});

/** The platform the documents list's tools need, on the in-memory directory: templates, and documents that are only rows. */
function platformOf(dir: Directory) {
  const made: string[] = [];
  const platform = {
    directory: dir,
    templates: async (folder: string) =>
      ({ doc: { "index.html": "<h1>Blank</h1>" }, slides: { "index.html": "<h1>Slides</h1>" } })[folder] ?? null,
    docs: {
      create: async (doc: { id: string }) => {
        made.push(doc.id);
        return true;
      },
      delete: async () => false,
      snapshot: async () => ({ files: { "index.html": "<h1>Copied</h1>" }, index: "index.html" }),
      list: async (owner: string) => (await dir.lists.list(owner)).map((d) => ({ ...d, modified: d.modified ?? d.created })),
    },
  } as unknown as Platform;
  return { platform, made };
}

test("the documents list: the document agent lists, makes (blank, a template, a copy) and deletes the person's documents, as /documents does", async () => {
  const dir = fresh();
  const { platform, made } = platformOf(dir);
  await dir.add({ id: "aaaaaaaa", owner: "ada", title: "Plan", created: 1 });
  await dir.add({ id: "bbbbbbbb", owner: "cy", title: "Secret", created: 1 });
  const ada: Caller = { dir, who: { login: "ada" }, here: "aaaaaaaa", platform, origin: "https://erga.test" };
  let r = await run(ada, "list_documents");
  expect(r.documents.map((d: { address: string; here?: boolean }) => [d.address, !!d.here])).toEqual([["/ada/plan", true]]);
  r = await run(ada, "create_document", { title: "Notes" });
  expect([r.address, made.length]).toEqual(["/ada/notes", 1]);
  r = await run(ada, "create_document", { template: "slides", slug: "deck" });
  expect(r.address).toBe("/ada/deck");
  r = await run(ada, "create_document", { from: "/ada/plan", title: "Plan copy" });
  expect([r.url, r.from]).toEqual(["https://erga.test/ada/plan-copy", "aaaaaaaa"]);
  expect((await failure(run(ada, "create_document", { template: "nope" }))).message).toMatch(/slides/);
  expect((await failure(run(ada, "create_document", { from: "bbbbbbbb" }))).status).toBe(403);
  // limit: that many from the top of the list, 20 when left out; moreDocuments: how many it left out.
  const listed = async (args = {}) => {
    const l = await run(ada, "list_documents", args);
    return [l.documents.map((d: { address: string }) => d.address), l.moreDocuments] as [string[], number];
  };
  const [four, none] = await listed();
  expect([four.length, none]).toEqual([4, 0]);
  expect(await listed({ limit: 3 })).toEqual([four.slice(0, 3), 1]);
  expect((await listed({ limit: 1, query: "plan" }))[1]).toBe(1);
  for (let i = 0; i < 20; i++) await dir.add({ id: `cccccc${String(i).padStart(2, "0")}`, owner: "ada", title: `Old ${i}`, created: 1 });
  expect([(await listed())[0].length, (await listed())[1], (await listed({ limit: 100 }))[1]]).toEqual([20, 4, 0]);
  // Deleting: one of theirs, never the one the agent is in, never someone else's.
  r = await run(ada, "delete_document", { document: "/ada/deck" });
  expect(r.deleted.address).toBe("/ada/deck");
  expect((await listed({ limit: 100 }))[0]).not.toContain("/ada/deck");
  expect((await failure(run(ada, "delete_document", { document: "/ada/plan" }))).status).toBe(409);
  expect((await failure(run(ada, "delete_document", { document: "bbbbbbbb" }))).status).toBe(403);
  expect((await failure(run(ada, "delete_document", {}))).status).toBe(400);
  expect((await toolsFor(ada, true)).flatMap(opsOf)).toContain("delete_document");
});

test("API keys: an admin clears one (the changelog says who), and is never offered a tool to set one", async () => {
  const dir = fresh({ admins: ["root"], credentialSecret: "a-secret-for-the-tests-0123456789" });
  const root = { dir, who: { login: "root", admin: true } };
  await Effect.runPromise(dir.credentials.set(root.who, "anthropic", "sk-ant-api03-test-1234567890abcd"));
  expect((await run(root, "settings")).apiKeys.find((k: { name: string }) => k.name == "anthropic").stored).toBe(true);
  const r = await run(root, "clear_api_key", { name: "anthropic" });
  expect([r.cleared, r.stored]).toEqual(["anthropic", false]);
  const log = await run(root, "settings", { changes: true });
  expect([log.changes[0].by, log.changes[0].changes[0].key, log.changes[0].changes[0].credential]).toEqual([
    "root",
    "ANTHROPIC_API_KEY",
    "cleared",
  ]);
  expect((await failure(run(root, "clear_api_key", { name: "nope" }))).status).toBe(400);
  expect((await failure(run({ dir, who: { login: "bo" } }, "clear_api_key", { name: "anthropic" }))).status).toBe(403);
  expect(
    allTools()
      .map((t) => t.name)
      .filter((n) => /^set_.*key|(make|mint|create|new)_token/.test(n))
  ).toEqual([]);
});

test("one set of tools for every agent: a person's own agent has what they may (an admin's, every operation); an admin token all; a document token none that reach beyond it", async () => {
  const dir = fresh({ admins: ["root"] });
  await Effect.runPromise(dir.users.add({ login: "root", admin: true }, "bo"));
  const names = async (c: Caller) => (await toolsFor(c)).flatMap(opsOf);
  const all = OPERATIONS.map((o) => o.name);
  // A person's own agent: an admin's has admin power (agents/person/sessions.ts), and every operation; the document tools for any document.
  for (const via of [VIA.agent, VIA.token("CI")]) {
    const tools = await names({ dir, who: { login: "root", admin: true, via } });
    for (const op of all) expect(tools).toContain(op);
    expect(tools).toContain("edit");
  }
  // Someone who isn't an admin: their agent has no admin operation, and one asked of it is refused.
  expect(await names({ dir, who: { login: "bo", via: VIA.agent } })).not.toContain("people");
  expect((await failure(run({ dir, who: { login: "bo", via: VIA.agent } }, "people"))).status).toBe(403);
  // A document token: nothing that reaches beyond its document.
  const one = await names({ dir, who: { login: "root", onlyDoc: "aaaaaaaa", via: VIA.token("one") } });
  for (const op of OPERATIONS.filter((o) => o.wide)) expect(one).not.toContain(op.name);
  expect(one).toContain("share_document");
});

test("a person's agent's document tools: the document open on their page, or another named, in its host as their agent, never with admin power", async () => {
  const dir = fresh({ admins: ["root"] });
  await dir.add({ id: "aaaaaaaa", owner: "ada", title: "Plan", created: 1 });
  await dir.add({ id: "bbbbbbbb", owner: "ada", title: "Notes", created: 1 });
  await dir.add({ id: "cccccccc", owner: "cy", title: "Secret", created: 1 });
  const sent: Request[] = [];
  const platform = {
    directory: dir,
    docs: {
      fetch: async (_doc: unknown, r: Request) => {
        sent.push(r);
        return Response.json({ ok: true, content: [{ type: "text", text: "Edited notes.html" }] });
      },
    },
  } as unknown as Platform;
  const agent: Caller = { dir, who: { login: "ada", via: VIA.agent }, name: "Ada", here: "aaaaaaaa", platform };
  const edit = documentToolsHere().find((t) => t.name == "edit")!,
    read = documentToolsHere().find((t) => t.name == "read")!;
  // No document named: the one open on her page (Caller.here), in its host, as her agent.
  await runTool(edit, { path: "index.html", edits: [] }, agent);
  expect(new URL(sent[0].url).pathname).toBe("/api/operations/edit");
  // Another of Ada's, named: there, as her agent.
  const out = await runTool(edit, { document: "/ada/notes", path: "index.html", edits: [] }, agent);
  expect(out).toEqual([{ type: "text", text: "Edited notes.html" }]);
  const r = sent[1];
  expect(new URL(r.url).pathname).toBe("/api/operations/edit");
  expect(JSON.parse(await r.text())).toEqual({ path: "index.html", edits: [] });
  expect(r.headers.get("x-erga-via")).toBeTruthy();
  // Its edits are Ada's, via her agent ("ada, via their agent"), and it has no admin power there.
  expect(JSON.parse(r.headers.get("x-erga-via")!)).toBe(VIA.agent);
  expect(JSON.parse(r.headers.get("x-erga-who")!)).toEqual({ login: "ada", via: VIA.agent });
  expect(JSON.parse(r.headers.get("x-erga-person")!)).toMatchObject({ id: "ada", name: "Ada" });
  // Someone else's, not shared with her: refused, as it would be to her.
  expect((await failure(runTool(read, { document: "cccccccc", path: "index.html" }, agent))).status).toBe(403);
  expect(sent.length).toBe(2);
});

test("an outside agent's wrong call: every missing and unknown argument named at once, with a usage line; a file in the document's address is its path", async () => {
  const dir = fresh();
  await dir.add({ id: "aaaaaaaa", owner: "ada", slug: "plan", title: "Plan", created: 1 });
  const sent: Request[] = [];
  const platform = {
    directory: dir,
    docs: {
      fetch: async (_doc: unknown, r: Request) => {
        sent.push(r);
        return Response.json({ ok: true, content: [{ type: "text", text: "<h1>Plan</h1>" }] });
      },
    },
  } as unknown as Platform;
  const agent: Caller = { dir, who: { login: "ada", via: VIA.agent }, name: "Ada", platform };
  const read = (await toolsFor(agent)).find((t) => t.name == "read")!;
  expect((await failure(runTool(read, { op: "read", file: "index.html" }, agent))).message).toBe(
    'read needs "document", "path". read takes no "file". Usage: read(op="read", document, path, [offset], [limit], [selector], [css_rule], [version]). The skill tool explains documents, paths and ops.'
  );
  // The manual: the skill tool gives it.
  const skill = (await toolsFor(agent)).find((t) => t.name == "skill")!;
  expect(await runTool(skill, {}, agent)).toContain("target documents with `document`");
  // An agent's usual second try: the page's address, with its file.
  await runTool(read, { op: "read", document: "https://erga.test/ada/plan/index.html" }, agent);
  expect(JSON.parse(await sent[0].text())).toEqual({ path: "index.html" });
  // op: its values, listed.
  expect(jsonSchemaOf(read).properties?.op.enum).toEqual([...opsOf(read)]);
});

test("list_documents' all is an admin's: someone else is refused", async () => {
  const dir = fresh({ admins: ["root"] });
  await dir.add({ id: "aaaaaaaa", owner: "ada", title: "Plan", created: 1 });
  // (A signed-in session comes with admin power; the directory says whether its person is an admin.)
  expect((await failure(run({ dir, who: { login: "someone-else", admin: true } }, "list_documents", { all: true }))).status).toBe(403);
  await dir.add({ id: "bbbbbbbb", owner: "ada", title: "Notes", created: 1 });
  const root: Caller = { dir, who: { login: "root", admin: true } };
  const { documents: found, moreDocuments } = await run(root, "list_documents", { all: true });
  expect([found.length, moreDocuments]).toEqual([2, 0]);
  expect((await run(root, "list_documents", { all: true, limit: 1 })).moreDocuments).toBe(1);
  expect(found[0]).toMatchObject({
    address: expect.stringMatching(/^\/[^/]+\/[^/]+$/),
  });
});

// The cases below run on the whole app in memory (tests/helpers/app.ts): real documents, the tools over HTTP.

test("an admin changes the Document LLM API on the default homepage (/_home), which has no owner", async () => {
  const s = server();
  // (The server's scheduled run makes the default homepage.)
  await makeHome(s.platform);
  const on = async () => ((await overHttp(s, "ls", { document: "/_home" })).result?.access as { llmApi?: { on: boolean } })?.llmApi?.on;
  const was = await on();
  expect(was).toBe(false);
  expect((await overHttp(s, "share_document", { document: "/_home", llm_api: !was })).status).toBe(200);
  expect(await on()).toBe(!was);
  // Someone who isn't an admin can't.
  expect((await overHttp(s, "share_document", { document: "/_home", llm_api: was }, { user: "Bo" })).status).toBe(403);
  expect(await on()).toBe(!was);
});

test("an agent makes a scratch document (create_document, scratch) and saves it (save_document), as its person can", async () => {
  const p = await person(server());
  const made = await p.tool<{ id: string; address: string; expires: string }>("create_document", { scratch: true, title: "Notes" });
  expect(made.status).toBe(200);
  const { id, address, expires } = made.result!;
  expect(address).toBe(`/${p.login}/${id}`);
  expect(expires).toContain("unless someone saves it");
  expect(p.row(id, await p.docs())).toBe("(not listed)");
  const saved = await p.tool("save_document", { document: id });
  expect(saved.status).toBe(200);
  expect(saved.result.saved.address).toBe(`/${p.login}/notes`);
  expect(p.row(id, await p.docs())).not.toBe("(not listed)");
  expect((await p.tool("save_document", { document: id })).status).toBe(409);
});

test("ls says who a document is shared with, to its owner only; the list marks it shared, with a share button", async () => {
  const p = await person(server());
  const id = await p.make();
  await p.share(id, "Ada", "viewer");
  type Access = { permissions: { login: string; role: string }[]; notUsers: string[] };
  const sharedWith = (await p.tool<{ access: Access }>("ls", { document: id })).result!.access;
  expect(sharedWith.permissions.map((x) => `${x.login}:${x.role}`)).toEqual([`${p.login}:owner`, "ada:viewer"]);
  expect(Array.isArray(sharedWith.notUsers)).toBe(true);
  const asAda = await p.tool<{ access?: Access }>("ls", { document: id }, "Ada");
  expect([asAda.status, asAda.result?.access]).toEqual([200, undefined]);
  const row = (await p.docs()).split(/<li[ >]/).find((li) => li.includes(`/${p.login}/untitled"`)) ?? "";
  expect(row).toContain(`<button type="button" class="sh share" data-id="${id}"`);
  expect(row).toContain(`aria-label="Sharing: ada. Open Share for `);
});

test("scratch documents follow delete_docs_after_hours: one made while it is 7 goes after 7 hours; while it is never, one is never deleted, and the pages say so", async () => {
  const s = server();
  const p = await person(s);
  /** The setting, set as the admin (the dev login) sets it. */
  const set = async (value: number | null) => (await overHttp(s, "set_setting", { key: "delete_docs_after_hours", value })).status;
  /** A scratch document's id, and its page as its maker gets it. */
  const scratch = async () => {
    const at = (await p.get("/scratch")).headers.get("location") ?? "";
    const id = at.split("/")[2].replace(/\?edit$/, "");
    return { id, page: await (await p.get(at.replace(/\?edit$/, ""))).text() };
  };
  /** When the agent's answer says it goes (create_document's expires), in hours from now; null if it never goes. */
  const madeFor = async () => {
    const made = await p.tool("create_document", { scratch: true });
    const expires = made.result.expires as string | undefined;
    return expires ? Math.round((Date.parse(expires.split(",")[0]) - Date.now()) / 3_600_000) : null;
  };
  expect(await set(7)).toBe(200);
  expect(await p.docs()).toContain(`data-tip="Unsaved scratch documents are deleted in 7h"`);
  expect(await madeFor()).toBe(7);
  expect((await scratch()).page).toContain("Unsaved scratch documents are deleted in 7h");

  expect(await set(null)).toBe(200);
  const docs = await p.docs();
  expect(docs).toContain(`data-tip="Not on your documents list until you save it"`);
  expect(docs).not.toContain("Unsaved scratch documents are deleted");
  expect(await madeFor()).toBe(null);
  const never = await scratch();
  expect(never.page).toContain("Save to your documents list.");
  expect(never.page).not.toContain("Unsaved scratch documents are deleted");
  expect(p.row(never.id, await p.docs())).toBe("(not listed)");
});

test("write's files: the answer names the part of a file that stayed out, and says to read again and retry", async () => {
  const dir = fresh();
  const { platform } = platformOf(dir);
  await dir.add({ id: "aaaaaaaa", owner: "ada", title: "Plan", created: 1 });
  const unapplied = [{ path: "index.html", from: 0, to: 3, line: 2 }];
  platform.docs.write = async () => ({ written: ["index.html"], removed: [], refused: [], unapplied });
  const ada: Caller = { dir, who: { login: "ada" }, here: "aaaaaaaa", platform, origin: "https://erga.test" };
  const r = await run(ada, "write", { document: "aaaaaaaa", files: { "index.html": "<p>one</p>\n<p>two</p>" } });
  expect([r.written, r.unapplied]).toEqual([["index.html"], unapplied]);
  expect(r.note).toContain("index.html line 2 was not applied");
});
