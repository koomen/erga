// The Access page's Sign-in choice as it is rendered, for dev/oracles/api/admin-pages-laws.ts.
// Pure helpers — never calls defineOracle().

import * as Effect from "effect/Effect";
import { accessOrgRows, accessPage, accessRows } from "../../../server/admin/access.ts";
import { adminsRows, adminsSection, peopleList, peopleRows } from "../../../server/admin/users.ts";
import { Directory, LOCAL_DEFAULTS, SIGN_IN_KEY } from "../../../server/directory/index.ts";
import { toWeb } from "../../../server/http.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { ROOT, server } from "../../../tests/helpers/app.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import type { CheckResult } from "./admin-access-users-auth.ts";
import { disposeServer } from "./fixtures.ts";

const fail = (err: string): CheckResult => ({ ok: false, err });
const session: Session = { login: "ada", name: "Ada", admin: true };
const admin = { login: "ada", admin: true };

/** One option of the choice: from its `data-rule` to the next option's (or the choices' end). */
function choice(body: string, rule: string): string {
  const at = body.indexOf(`data-rule="${rule}">`);
  const end = body.indexOf(`data-rule="`, at + 1);
  return at < 0 ? "" : body.slice(at, end < 0 ? body.indexOf(`id="signin-hint"`, at) : end);
}

/** A user's row on the page: from its `<li>` to the end of it. */
function rowOf(html: string, login: string): string {
  const from = html.indexOf(`<li data-login="${login}"`);
  return from < 0 ? "" : html.slice(from, html.indexOf("</li>", from) + 5);
}

/** An open page's row of a list is the row a reload shows: null if each of `keys` is, else what differs. */
async function liveRowsAreThePages(
  platform: Platform,
  of: "people" | "admins",
  keys: string[],
  label: string
): Promise<CheckResult | null> {
  const page = await (of == "people" ? peopleList : adminsSection)(platform, session);
  const live = await Effect.runPromise((of == "people" ? peopleRows : adminsRows)(platform, session, keys, ROOT));
  for (const k of keys) {
    const row = live[k];
    if (!row) return fail(`${label}: no live row for ${k}`);
    if (!page.includes(row.html)) return fail(`${label}: the live row of ${k} is not the page's row: ${row.html}`);
  }
  return null;
}

/**
 * With single sign-on the Organization name is on the Access page (`body`) with it, in its words there, and its live
 * row is the page's row: null, else what differs.
 */
export async function gateOrgName(platform: Platform, body: string): Promise<CheckResult | null> {
  for (const want of [
    `<ol class="rows settings org-name" data-settings data-live-kind="setting" data-live-view="access-org"`,
    `<p class="desc">Optional label for Share dialogs (defaults to “Everyone on this server”)</p>`,
    `id="set-organization_name" aria-label="Organization name" data-kind="text" placeholder="Everyone on this server"`,
    // (And no switch for reading signed out: the gate stops everyone who isn't signed in.)
    `<p class="desc">This server&#39;s SSO gate requires sign-in on every document</p></div>\n    <div class="value"><span class="unit">Blocked by SSO</span></div>`,
  ])
    if (!body.includes(want)) return fail(`gate accessPage: missing ${want}`);
  if (body.includes("defaults to your group name")) return fail("gate accessPage: the Organization name in a group's words");
  if (body.includes(`id="signed-out-links"`)) return fail("gate accessPage: a switch for reading signed out");
  const row = (await Effect.runPromise(accessOrgRows(platform, session, ["setting:organization_name"], ROOT)))["setting:organization_name"];
  if (!row || !body.includes(row.html.trim())) return fail("gate mode: the Organization name's live row is not the page's row");
  return null;
}

/** A server with these sign-in providers, ada its admin and carol a listed user. `locked`: what the deploy fixes. */
async function withProviders<T>(
  providers: string[],
  run: (s: ReturnType<typeof server>) => Promise<T>,
  locked?: Record<string, unknown>
): Promise<T> {
  const s = server({ providers, ...(locked ? { locked } : {}) });
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
    await s.dir.users.signedIn("carol", "Carol", { create: true });
    await s.sql.run("UPDATE users SET access = 'user', role = 'user' WHERE login = 'carol'");
    return await run(s);
  } finally {
    await disposeServer(s);
  }
}

export async function checkSignInChoice(): Promise<CheckResult> {
  // One provider: the group's kinds are that provider's only, and the handle's field asks for what it takes.
  const github = await withProviders(["github"], async (s) => {
    const page = await toWeb(await accessPage(s.platform, session)).text();
    const group = choice(page, "group");
    if (!group.includes(`<option value="github_org"`) || group.includes(`<option value="workspace"`))
      return fail("with GitHub alone the group is a GitHub organization, and no other kind");
    if (group.includes(`<datalist id="suggest-workspace">`)) return fail("a kind that the sign-in doesn't give has no suggestions");
    if (!group.includes(`class="choice-body"`) || !choice(page, "people").includes(`class="choice-body"`))
      return fail("the group and the listed people each show what they need under the option");
    if (!choice(page, "anyone") || choice(page, "anyone").includes("choice-body")) return fail("anyone needs nothing under its option");

    // Sharing, on a server with its own sign-in: the setting's own words, and a switch that works.
    if (
      !page.includes(
        `title="public_sharing">Users can share via link</label><p class="desc">Allow users to share with unguessable /s/ links; turning this off deletes all existing share links</p>`
      ) ||
      !/<input type="checkbox" role="switch" id="public-sharing"( checked)?><span class="track"/.test(page)
    )
      return fail("the sharing switch says what it does, and is not fixed");

    // The Organization name is with the group that it names, under that option alone; it saves as a setting's row
    // does, and an open page's row is the row a reload shows, with what was set meanwhile. For an admin only.
    const named = `<label class="key" for="set-organization_name" title="organization_name">Organization name</label>`;
    for (const want of [
      `<ol class="rows settings org-name" data-settings data-live-kind="setting" data-live-view="access-org"`,
      `data-key="organization_name" data-control="typed" data-live="setting:organization_name" data-sort="0"`,
      named,
      `<p class="desc">Shown in Share dialogs (defaults to your group name)</p>`,
      `id="set-organization_name" aria-label="Organization name" data-kind="text" placeholder="example.com"`,
    ])
      if (!group.includes(want)) return fail(`the group's option has the Organization name: ${want}`);
    if (page.split(named).length != 2) return fail("the Organization name is on the page once, under the group");
    await Effect.runPromise(s.dir.config.set(admin, "organization_name", "Example <Org>"));
    const orgRows = await Effect.runPromise(
      accessOrgRows(s.platform, session, ["setting:organization_name", "setting:public_sharing"], ROOT)
    );
    const orgRow = orgRows["setting:organization_name"];
    if (Object.keys(orgRows).length != 1 || !orgRow || orgRow.sort != 0 || !orgRow.html.includes(`value="Example &lt;Org&gt;"`))
      return fail(`the Organization name's live row has what was set, and no other row: ${JSON.stringify(orgRows)}`);
    if (!choice(await toWeb(await accessPage(s.platform, session)).text(), "group").includes(orgRow.html.trim()))
      return fail("the Organization name's live row is the page's row");
    if (Object.keys(await Effect.runPromise(accessOrgRows(s.platform, session, ["setting:public_sharing"], ROOT))).length)
      return fail("the Organization name's view answers no other setting");
    const carols = await Effect.runPromise(
      accessOrgRows(s.platform, { login: "carol", name: "Carol", admin: false }, ["setting:organization_name"], ROOT)
    ).then(
      () => "answered",
      (e: Error) => e.constructor.name
    );
    if (carols != "NotAllowed") return fail(`the Organization name's live row is an admin's only: ${carols}`);

    // The switch for reading signed out shows what is set, and works only while users share by link: off and disabled
    // else, whatever was set, and it says why. (Its live row, which the page's row is.)
    const stored = (key: string, on: boolean) =>
      s.sql.run(`INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('${key}', '${on}', 1, 'ada')`);
    const says = "View only without signing in; commenting and editing always require sign-in";
    for (const [sharing, set, attrs, state, desc] of [
      [true, true, " checked", "On", says],
      [true, false, "", "Off", says],
      [false, true, " disabled", "Off", "Disabled while link sharing is off"],
    ] as const) {
      await stored("public_sharing", sharing);
      await stored("signed_out_links", set);
      const row =
        (await Effect.runPromise(accessRows(s.platform, session, ["setting:signed_out_links"], ROOT)))["setting:signed_out_links"]?.html ??
        "";
      for (const want of [
        `title="signed_out_links">People who aren&#39;t signed in can open share links</label><p class="desc">${desc}</p>`,
        `id="signed-out-links"${attrs}><span class="track" aria-hidden="true"></span><span class="state" aria-hidden="true">${state}</span>`,
      ])
        if (!row.includes(want)) return fail(`signed-out reading, link sharing ${sharing}, set ${set}: no ${want} in ${row}`);
      s.dir.config.forget();
      if (!(await toWeb(await accessPage(s.platform, session)).text()).includes(row))
        return fail(`signed-out reading, link sharing ${sharing}, set ${set}: the live row is not the page's row`);
    }

    const people = await peopleList(s.platform, session);
    const admins = await adminsSection(s.platform, session);
    // ada: an admin among two, whom nobody added and who never signed in. Her row says none of what isn't so.
    await s.sql.run("UPDATE users SET last_seen = NULL, added_by = NULL WHERE login = 'ada'");
    const adaRow = rowOf(await adminsSection(s.platform, session), "ada");
    if (!adaRow.includes(`<time class="seen never" title="Never signed in">—</time>`)) return fail("ada's row: never seen");
    for (const no of ["Added by", "DEV_LOGIN", " disabled", `<time class="seen" `])
      if (adaRow.includes(no)) return fail(`ada's row: unexpected ${no}`);
    for (const [name, html] of [
      ["people", people],
      ["admins", admins],
    ])
      if (!html.includes(`name="handle" placeholder="a GitHub login"`)) return fail(`${name}: the handle's field asks for a GitHub login`);
    if (!people.includes(`<div class="labels" aria-hidden="true">`)) return fail("the listed people have the columns' labels");
    if (admins.includes(`class="labels"`)) return fail("the admins have no columns' labels");
    // A row that can be removed says nothing on hover.
    if (!people.includes(`<li data-login="carol" data-live="user:carol" data-sort="carol">`) || !admins.includes(`data-sort="ada">`))
      return fail("a row that can be removed has no title");

    // carol's row says when she joined and when she was last seen; an open page's rows are the rows a reload shows,
    // for an account and for someone who waits, in each list.
    await s.sql.run("UPDATE users SET created = 1700000000000, last_seen = 1700003600000 WHERE login = 'carol'");
    const waitsUser = await Effect.runPromise(s.dir.people.add(admin, { provider: "github", handle: "dan-dev", subject: "71" }, "user"));
    const waitsAdmin = await Effect.runPromise(s.dir.people.add(admin, { provider: "github", handle: "eve-dev", subject: "72" }, "admin"));
    const dated = await peopleList(s.platform, session);
    if (
      !dated.includes(`· Joined <time class="joined" datetime="2023-11-14T22:13:20.000Z">`) ||
      !dated.includes(`<time class="seen" datetime="2023-11-14T23:13:20.000Z">`)
    )
      return fail("a listed user's row says when they joined and were last seen");
    const same =
      (await liveRowsAreThePages(s.platform, "people", ["user:carol", `person:${waitsUser.id}`], "people")) ??
      (await liveRowsAreThePages(s.platform, "admins", ["user:ada", `person:${waitsAdmin.id}`], "admins"));
    if (same) return same;

    // Only what was asked for is answered, each as the database has it now.
    const state = await Effect.runPromise(accessRows(s.platform, session, [SIGN_IN_KEY], ROOT));
    if (Object.keys(state).join() != SIGN_IN_KEY) return fail("accessRows answered the sharing row, which was not asked for");
    const onlyPublic = await Effect.runPromise(accessRows(s.platform, session, ["setting:public_sharing"], ROOT));
    if (Object.keys(onlyPublic).join() != "setting:public_sharing")
      return fail("accessRows answered the sign-in's state, which was not asked for");
    const before = (await Effect.runPromise(s.dir.config.entry("public_sharing"))).value === true;
    await s.sql.run(
      `INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('public_sharing', '${!before}', 1700000000000, 'ada')`
    );
    const sharing = (await Effect.runPromise(accessRows(s.platform, session, ["setting:public_sharing"], ROOT)))["setting:public_sharing"];
    if (!sharing || sharing.html.includes(`id="public-sharing" checked`) != !before)
      return fail("accessRows read the sharing setting from memory, not afresh");
    return null;
  });
  if (github) return github;

  // What the deploy fixes: the sharing switch is off to the hand, and says why.
  const fixedByDeploy = await withProviders(
    ["github"],
    async (s) =>
      (await toWeb(await accessPage(s.platform, session)).text()).includes(
        `id="public-sharing" checked disabled title="Fixed by the deploy"><span class="track"`
      )
        ? null
        : fail("a sharing setting that the deploy fixes shows a switch that is off to the hand"),
    { public_sharing: true }
  );
  if (fixedByDeploy) return fixedByDeploy;

  // A sign-in that gives no groups: the option says so, and has no field.
  const none = await withProviders(["oidc"], async (s) => {
    const group = choice(await toWeb(await accessPage(s.platform, session)).text(), "group");
    if (!group.includes(`<p class="note">This server's sign-in has no groups.</p>`) || group.includes(`class="add-rule"`))
      return fail("a sign-in with no groups shows a note in place of the group's field");
    return null;
  });
  if (none) return none;

  // One admin only: the last admin's lock is the admin's alone, and a listed user's Remove stays on.
  const solo = server();
  try {
    const sql = memory();
    await sql.run(
      "INSERT INTO users (login, name, role, created, access) VALUES ('ada', 'Ada', 'admin', 0, 'user'), ('carol', 'Carol', 'user', 0, 'user')"
    );
    const directory = new Directory(sql, {
      admins: [],
      local: true,
      defaults: LOCAL_DEFAULTS,
      credentialSecret: "local:secret",
      providers: ["github"],
    });
    const people = await peopleList({ ...solo.platform, directory }, session);
    if (!people.includes(`data-sort="carol">`) || !people.includes(`aria-label="Remove carol" title="Remove from the list">`))
      return fail("with one admin, a listed user's row is not locked");
    // A second admin: nobody is the last one, on the page and in an open page's rows.
    await sql.run("INSERT INTO users (login, name, role, created, access) VALUES ('bea', 'Bea', 'admin', 0, 'user')");
    const two = await adminsSection({ ...solo.platform, directory }, session);
    if (two.includes("last admin") || two.includes(" disabled")) return fail("with two admins nobody is locked");
    const sameTwo = await liveRowsAreThePages({ ...solo.platform, directory }, "admins", ["user:ada", "user:bea"], "two admins");
    if (sameTwo) return sameTwo;
  } finally {
    await disposeServer(solo);
  }

  // Google alone: a Workspace domain, and the group that is set fills the field.
  return (
    (await withProviders(["google"], async (s) => {
      await Effect.runPromise(s.dir.rules.set(admin, { kind: "workspace", value: "example.com" }));
      const group = choice(await toWeb(await accessPage(s.platform, session)).text(), "group");
      if (!group.includes(`<option value="workspace"`) || group.includes(`<option value="github_org"`))
        return fail("with Google alone the group is a Workspace domain, and no other kind");
      if (!group.includes(`name="value" list="suggest-workspace" value="example.com"`))
        return fail("the group that is set fills the field");
      return null;
    })) ?? { ok: true }
  );
}
