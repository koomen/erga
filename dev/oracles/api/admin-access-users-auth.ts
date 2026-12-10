// Admin Access, Users, and Sign-in page laws for dev/oracles/api/admin-pages-laws.ts.
// Pure helpers — never calls defineOracle().

import { Schema } from "effect";
import { accessPage, accessRows } from "../../../server/admin/access.ts";
import { authPage, authRows, authSettingsRows, usernamesRow } from "../../../server/admin/auth.ts";
import { adminsRows, adminsSection, peopleList, peopleRows } from "../../../server/admin/users.ts";
import { Directory, LOCAL_DEFAULTS, type ConfigEntry, SETTINGS, SIGN_IN_KEY } from "../../../server/directory/index.ts";
import { toWeb } from "../../../server/http.ts";
import { authOps, type AuthStatus, type SignInStatus, type UsernameFacts } from "../../../server/identity/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { ROOT, server, signIn } from "../../../tests/helpers/app.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { gateOrgName } from "./admin-access-signin-checks.ts";
import { disposeServer } from "./fixtures.ts";

export const AccessUsersProbeSchema = Schema.Struct({
  scenario: Schema.Literals([
    "oauth_users_and_access",
    "single_admin_and_bootstrap",
    "gate_mode_access_and_rows",
    "live_rows_forget_and_filter",
  ]),
});
export type AccessUsersProbe = typeof AccessUsersProbeSchema.Type;

export const AuthPageProbeSchema = Schema.Struct({
  scenario: Schema.Literals([
    "usernames_radio_rules",
    "oauth_cards_page_pending_off",
    "oauth_cards_deploy_uneditable_dev",
    "gate_mode_and_oidc_issuer",
    "auth_live_rows",
  ]),
});
export type AuthPageProbe = typeof AuthPageProbeSchema.Type;

export type CheckResult = { ok: true } | { ok: false; err: string };
const ok = (): CheckResult => ({ ok: true });
const fail = (err: string): CheckResult => ({ ok: false, err });

function mustContain(haystack: string, needles: readonly string[], label: string): CheckResult | null {
  for (const n of needles) {
    if (!haystack.includes(n)) return fail(`${label}: missing ${JSON.stringify(n)}`);
  }
  return null;
}

function mustNotContain(haystack: string, needles: readonly string[], label: string): CheckResult | null {
  for (const n of needles) {
    if (haystack.includes(n)) return fail(`${label}: unexpected ${JSON.stringify(n)}`);
  }
  return null;
}

const GATE_SIGN_IN = {
  mode: "gate",
  at: "inside",
  sso: {} as Extract<Platform["signIn"], { mode: "gate"; at: "inside" }>["sso"],
  devLogin: null,
  encryptionKey: "local:secret",
} as const satisfies Platform["signIn"];

/** One list's rows on the Access page: the `<ol>` whose live view is `view` (people, admins). */
function listOf(body: string, view: "people" | "admins"): string {
  const at = body.indexOf(`data-live-view="${view}"`);
  return at < 0 ? "" : body.slice(at, body.indexOf("</ol>", at));
}

export async function checkAccessAndUsers(p: AccessUsersProbe): Promise<CheckResult> {
  if (p.scenario == "oauth_users_and_access") {
    const s = server({ locked: { sign_in: "group" } });
    try {
      await signIn(s, "ada");
      await s.dir.users.signedIn("ada", "Ada Lovelace", { create: true });
      await s.sql.run("UPDATE users SET avatar = 'https://example.com/ada.png' WHERE login = 'ada'");
      await s.dir.users.signedIn("bob", "Bob Group", { create: true });
      await s.dir.users.signedIn("carol", "carol", { create: true });
      await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
      await s.sql.run(
        "UPDATE users SET access = 'user', added_by = 'ada', added_via = 'their agent', created = 1700000000000, last_seen = 1700003600000 WHERE login = 'carol'"
      );
      await s.sql.run("UPDATE users SET access = NULL, role = 'user' WHERE login = 'bob'");
      await s.sql.run("UPDATE users SET last_seen = NULL WHERE login = 'ada'");
      await s.sql.run(
        "INSERT INTO identities (login, provider, subject, handle, groups, created, last_used) VALUES ('carol', 'google', 'g-1', 'carol@example.com', '[]', 1700000000000, 1700000000000)"
      );
      // (carol signs in with two providers' accounts.)
      await s.sql.run(
        "INSERT INTO identities (login, provider, subject, handle, groups, created, last_used) VALUES ('carol', 'github', 'gh-9', 'carol-gh', '[]', 1700000000000, 1700000000000)"
      );
      await s.sql.run(
        "INSERT INTO identities (login, provider, subject, handle, groups, created, last_used) VALUES ('ada', 'github', 'gh-1', 'ada', '[\"workspace:acme.example.com\",\"github_org:acme-org\"]', 1700000000000, 1700000000000)"
      );

      const admin = { login: "ada", admin: true };
      // The one group: a second group takes the first one's place.
      await s.dir.rules.set(admin, { kind: "github_org", value: "acme-org" });
      await s.dir.rules.set(admin, { kind: "workspace", value: "acme.example.com" });
      const invited = await s.dir.people.add(admin, { provider: "google", handle: "dan@example.com", subject: null }, "user");
      // Second invited person with null added_by to exercise fallback "an admin": an admin, so in the admins' list.
      await s.sql.run(
        "INSERT INTO people (provider, handle, subject, role, created, added_by, added_via) VALUES ('github', 'eve-dev', '999', 'admin', 1700000000000, NULL, NULL)"
      );

      const session: Session = { login: "Ada", name: "Ada Lovelace", admin: true };
      const resp = toWeb(await accessPage(s.platform, session));
      if (resp.status != 200) return fail(`accessPage status ${resp.status}`);
      if (resp.headers.get("cache-control") != "no-store") return fail("accessPage missing no-store");
      const body = await resp.text();

      const err =
        mustContain(
          body,
          [
            `<main class="admin-main" id="admin-panes" data-section="access" data-me="ada">`,
            `<h2 id="page-head">Access</h2>`,
            // Sign-in: one choice of three, the one that is set checked; the deploy fixed it, so every option is off.
            `<section class="signin" aria-labelledby="signin-head">`,
            `<h3 class="sub-head" id="signin-head">Sign-in</h3>`,
            `<div class="choices" role="radiogroup" aria-labelledby="signin-head">`,
            `<div class="choice" data-rule="anyone">`,
            `<input type="radio" name="sign-in" value="anyone" disabled title="Fixed by the deploy"><span class="what">Let anyone sign in</span>`,
            `<div class="choice on" data-rule="group">`,
            `<input type="radio" name="sign-in" value="group" checked disabled title="Fixed by the deploy"><span class="what">Only people in this group</span>`,
            `<div class="choice" data-rule="people">`,
            `<input type="radio" name="sign-in" value="people" disabled title="Fixed by the deploy"><span class="what">Only these people</span>`,
            `<p class="hint" id="signin-hint" role="status"></p>`,
            // The one group's field, with no button: it saves as it changes.
            `<form class="add-rule">`,
            `<option value="workspace" data-placeholder="example.com" selected>Google Workspace</option>`,
            `<option value="github_org" data-placeholder="my-org">GitHub org</option>`,
            `<input class="input" name="value" list="suggest-workspace" value="acme.example.com" placeholder="example.com"`,
            `<datalist id="suggest-workspace"><option value="acme.example.com"></datalist>`,
            `<datalist id="suggest-github_org"><option value="acme-org"></datalist>`,
            `<p class="hint" id="rules-hint" role="status"></p>`,
            // The hidden live state: the rule that is set, and the group.
            `<ol hidden class="signin-state" data-live-kind="signin" data-live-view="access" data-live-order="asc" data-live-at="`,
            `<li hidden data-live="signin:rule" data-sort="0" data-rule="group" data-kind="workspace" data-value="acme.example.com"></li>`,
            // The listed people, under their option.
            `<div class="choice-body"><div class="users-section"><form class="add-user" data-role="user">`,
            `<option value="github" data-placeholder="a GitHub login">GitHub</option>`,
            `<option value="google" data-placeholder="someone@example.com">Google</option>`,
            `placeholder="a GitHub login"`,
            `<button class="new">Add user</button>`,
            `<ol class="rows users" data-live-kind="user person" data-live-view="people" data-live-order="asc" data-live-at="`,
            // The admins, a section of their own.
            `<section class="users-section admins" aria-labelledby="admins-head">`,
            `<h3 class="sub-head" id="admins-head">Admins</h3>`,
            `<p class="lede">Admins can always sign in</p>`,
            `<form class="add-user" data-role="admin">`,
            `<button class="new">Add admin</button>`,
            `<ol class="rows users" data-live-kind="user person" data-live-view="admins" data-live-order="asc" data-live-at="`,
            // Sharing: the public-sharing row alone.
            `<section class="everyone" aria-labelledby="public-head">`,
            `<h3 class="sub-head" id="public-head">Sharing</h3>`,
            `data-live="setting:public_sharing" data-sort="1"`,
            `id="public-sharing"`,
            `<p class="hint" id="public-hint" role="status"></p>`,
          ],
          "oauth accessPage"
        ) ??
        mustNotContain(
          body,
          [
            `data-login="bob"`,
            `data-gated="1"`,
            `This server's sign-in has no groups.`,
            `<span class="note">carol</span>`,
            `GitHub ada`,
            `You&#39;re last admin`,
            `The last admin`,
            // One group: the group before it is gone, and no row lists groups.
            `value="acme-org" placeholder`,
            `data-live="rule:`,
            // A row has Remove alone: no role to choose.
            `<select class="role"`,
            `<option value="user"`,
            `<option value="admin"`,
            // What the page no longer has.
            `Managed by SSO`,
            `setting:anyone_sign_in`,
            `id="anyone-sign-in"`,
            `Anyone can sign in`,
            `Published sites`,
            `The general public`,
            `<button class="new">Add group</button>`,
          ],
          "oauth accessPage"
        );
      if (err) return err;

      // Each list holds its own people only: the listed users and the invited users; the admins and the invited admins.
      const people = listOf(body, "people"),
        admins = listOf(body, "admins");
      const errLists =
        mustContain(
          people,
          [
            `data-login="carol" data-live="user:carol" data-sort="carol"`,
            `GitHub carol-gh, Google carol@example.com · Added by ada, via their agent`,
            `Joined <time class="joined"`,
            `<button type="button" class="act remove" aria-label="Remove carol" title="Remove from the list">`,
            `data-person="${invited.id}" class="waiting" data-live="person:${invited.id}" data-sort="~google:dan@example.com"`,
            `<span class="title handle">dan@example.com</span><span class="badge">invited</span>`,
            `Google · Added by ada`,
            `<button type="button" class="act remove" aria-label="Remove Google dan@example.com" title="Remove the invite">`,
          ],
          "oauth people list"
        ) ??
        mustNotContain(
          people,
          [`data-login="ada"`, `data-login="tester"`, `eve-dev`, `from the admins`, ` disabled`],
          "oauth people list"
        ) ??
        mustContain(
          admins,
          [
            `data-login="ada" data-live="user:ada" data-sort="ada"`,
            `<span class="note">Ada Lovelace</span><span class="badge">you</span>`,
            `<time class="seen never" title="Never signed in">—</time>`,
            `<button type="button" class="act remove" aria-label="Remove ada from the admins" title="Remove from the admins">`,
            `data-login="tester" data-live="user:tester" data-sort="tester" title="The dev server&#39;s own admin (DEV_LOGIN)"`,
            `title="DEV_LOGIN">GitHub · Admin by the dev server`,
            `<button type="button" class="act remove" aria-label="Remove tester from the admins" title="Remove from the admins" disabled>`,
            `class="waiting" data-live="person:${invited.id + 1}" data-sort="~github:eve-dev"`,
            `GitHub · Added by an admin`,
            `<button type="button" class="act remove" aria-label="Remove GitHub eve-dev" title="Remove the invite">`,
          ],
          "oauth admins list"
        ) ??
        mustNotContain(admins, [`data-login="carol"`, `dan@example.com`, `Remove from the list`], "oauth admins list");
      if (errLists) return errLists;

      // Toggle public_sharing on and off to verify checked/On vs Off
      await s.dir.config.set(admin, "public_sharing", true);
      const htmlOn = await toWeb(await accessPage(s.platform, session)).text();
      if (
        !htmlOn.includes(
          `id="public-sharing" checked><span class="track" aria-hidden="true"></span><span class="state" aria-hidden="true">On</span>`
        )
      )
        return fail("public_sharing=true did not render checked On");
      await s.dir.config.set(admin, "public_sharing", false);
      const htmlOff = await toWeb(await accessPage(s.platform, session)).text();
      if (
        !htmlOff.includes(
          `id="public-sharing"><span class="track" aria-hidden="true"></span><span class="state" aria-hidden="true">Off</span>`
        )
      )
        return fail("public_sharing=false did not render Off");

      return ok();
    } finally {
      await disposeServer(s);
    }
  }

  if (p.scenario == "single_admin_and_bootstrap") {
    // Only one admin (no bootstrap admins): check both "You're last admin" (me=true) and "The last admin" (me=false),
    // plus server with email-only provider (google) where user has no identity row.
    const s = server({ providers: ["google"] });
    try {
      const sql = memory();
      await sql.run("INSERT INTO users (login, name, role, created, access) VALUES ('ada', 'Ada', 'admin', 0, 'user')");
      await sql.run("INSERT INTO users (login, name, role, created, access) VALUES ('cy', 'Cy', 'user', 0, 'user')");
      const soloDir = new Directory(sql, {
        admins: [],
        local: true,
        defaults: LOCAL_DEFAULTS,
        credentialSecret: "local:secret",
        providers: ["google"],
      });
      const soloPlatform: Platform = { ...s.platform, directory: soloDir };

      const selfSession: Session = { login: "ada", name: "Ada", admin: true };
      const htmlSelf = await adminsSection(soloPlatform, selfSession);
      const errSelf =
        mustContain(
          htmlSelf,
          [
            `placeholder="someone@example.com"`,
            `data-login="ada" data-live="user:ada" data-sort="ada" title="You&#39;re last admin: make someone else an admin first"`,
            `<button type="button" class="act remove" aria-label="Remove ada from the admins" title="Remove from the admins" disabled>`,
          ],
          "single admin self"
        ) ?? mustNotContain(htmlSelf, [`· Joined `, `GitHub`, `<select class="role"`, `<option value="admin"`], "single admin self");
      if (errSelf) return errSelf;

      // An admin is in the admins' list alone, also one who was listed before: the people's list has no row of theirs.
      const htmlPeople = await peopleList(soloPlatform, selfSession);
      const errPeople =
        mustContain(
          htmlPeople,
          [
            `<div class="users-section"><form class="add-user" data-role="user">`,
            `<button class="new">Add user</button>`,
            `data-live-view="people"`,
            `data-login="cy" data-live="user:cy" data-sort="cy">`,
          ],
          "single admin people"
        ) ?? mustNotContain(htmlPeople, [`data-login="ada"`, ` disabled`, `last admin`], "single admin people");
      if (errPeople) return errPeople;

      // Another viewer session (not ada) viewing ada as the sole admin -> "The last admin"
      const otherSession: Session = { login: "tester", name: "Tester", admin: true };
      const origMust = soloDir.users.mustAdmin.bind(soloDir.users);
      (soloDir.users as { mustAdmin: typeof origMust }).mustAdmin = async () => {};
      const htmlOther = await adminsSection(soloPlatform, otherSession);
      if (!htmlOther.includes(`data-sort="ada" title="The last admin: make someone else an admin first"`))
        return fail("expected 'The last admin' message when another viewer sees sole admin");
      if (!htmlOther.includes(`title="Remove from the admins" disabled>`))
        return fail("the last admin's Remove must be off for another viewer");
      if (htmlOther.includes(`<span class="badge">you</span>`)) return fail("unexpected 'you' badge for non-matching session");

      return ok();
    } finally {
      await disposeServer(s);
    }
  }

  if (p.scenario == "gate_mode_access_and_rows") {
    const s = server({ providers: ["sso"] });
    try {
      (s.platform as { signIn: Platform["signIn"] }).signIn = GATE_SIGN_IN;
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
      await s.dir.config.set({ login: "ada", admin: true }, "public_sharing", true);

      const session: Session = { login: "ada", name: "Ada", admin: true };
      const body = await toWeb(await accessPage(s.platform, session)).text();
      const err =
        mustContain(
          body,
          [
            // Single sign-on decides who is in: one row says so, in place of the choice.
            `<section class="signin" aria-labelledby="signin-head">`,
            `<li class="setting"><div class="about"><p class="key">Single sign-on</p></div><div class="value"><span class="unit">Managed by SSO</span></div></li>`,
            `<section class="users-section admins" aria-labelledby="admins-head">`,
            `data-login="ada" data-live="user:ada"`,
            `Users can share via link`,
            `id="public-sharing" checked`,
          ],
          "gate accessPage"
        ) ??
        mustNotContain(
          body,
          [
            `<form class="add-rule">`,
            `name="sign-in"`,
            `class="choices"`,
            `signin-state`,
            `data-gated`,
            `data-live="signin:rule"`,
            `This server's sign-in has no groups.`,
            `data-live-view="people"`,
            `Add user`,
            `id="anyone-sign-in"`,
            `setting:anyone_sign_in`,
            `The general public`,
            `Published sites`,
          ],
          "gate accessPage"
        );
      if (err) return err;

      // accessRows in gate mode MUST keep the sign-in's state as null and render gated public_sharing
      const rows = await accessRows(
        s.platform,
        session,
        [SIGN_IN_KEY, "setting:sign_in", "setting:public_sharing", "rule:workspace:missing.example.com"],
        ROOT
      );
      if (rows[SIGN_IN_KEY] !== null) return fail("gate mode accessRows returned a non-null sign-in state");
      if (rows["setting:sign_in"] !== null) return fail("gate mode accessRows returned non-null setting:sign_in");
      if (rows["rule:workspace:missing.example.com"] !== null) return fail("missing rule returned non-null");
      const pub = rows["setting:public_sharing"];
      if (!pub || pub.sort != 1 || !body.includes(pub.html) || !pub.html.includes("Users can share via link"))
        return fail("gate mode accessRows public_sharing mismatch");
      const org = await gateOrgName(s.platform, body);
      if (org) return org;

      return ok();
    } finally {
      await disposeServer(s);
    }
  }

  // live_rows_forget_and_filter
  const s = server();
  try {
    const admin = { login: "ada", admin: true };
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    await s.dir.users.signedIn("carol", "Carol", { create: true });
    await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
    await s.sql.run("UPDATE users SET access = NULL, role = 'user' WHERE login = 'bob'");
    await s.sql.run("UPDATE users SET access = 'user', role = 'user' WHERE login = 'carol'");
    const invited = await s.dir.people.add(admin, { provider: "github", handle: "frank-dev", subject: "4242" }, "user");
    const invitedAdmin = await s.dir.people.add(admin, { provider: "github", handle: "grace-dev", subject: "4343" }, "admin");

    const session: Session = { login: "ada", name: "Ada", admin: true };
    // As a server starts: only the listed people, no group, so the group's field is empty and the state row names none.
    const start = await toWeb(await accessPage(s.platform, session)).text();
    const errStart =
      mustContain(
        start,
        [
          `<div class="choice" data-rule="anyone">`,
          `<input type="radio" name="sign-in" value="anyone"><span class="what">Let anyone sign in</span>`,
          `<div class="choice" data-rule="group">`,
          `<input type="radio" name="sign-in" value="group"><span class="what">Only people in this group</span>`,
          `<div class="choice on" data-rule="people">`,
          `<input type="radio" name="sign-in" value="people" checked><span class="what">Only these people</span>`,
          `<option value="workspace" data-placeholder="example.com" selected>Google Workspace</option>`,
          `<input class="input" name="value" list="suggest-workspace" value="" placeholder="example.com"`,
          `<li hidden data-live="signin:rule" data-sort="0" data-rule="people" data-kind="" data-value=""></li>`,
        ],
        "default accessPage"
      ) ?? mustNotContain(start, [`Fixed by the deploy`, `Managed by SSO`], "default accessPage");
    if (errStart) return errStart;

    // Prime rules cache via rules.list, then set the group directly in SQL so rules.forget() is strictly required!
    await s.dir.rules.list(admin);
    await s.sql.run("INSERT INTO access_rules (kind, value, created, added_by) VALUES ('github_org', 'fresh-org', 1700000000000, 'ada')");
    // Prime config cache, then flip sign_in & public_sharing directly in SQL so { fresh: true } is strictly required!
    await s.dir.config.entry("sign_in");
    const sharedBefore = (await s.dir.config.entry("public_sharing")).value === true;
    await s.sql.run(
      "INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('sign_in', '\"group\"', 1700000000000, 'ada')"
    );
    await s.sql.run(
      `INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('public_sharing', '${!sharedBefore}', 1700000000000, 'ada')`
    );

    const aRows = await accessRows(
      s.platform,
      session,
      [SIGN_IN_KEY, "rule:github_org:fresh-org", "setting:sign_in", "setting:public_sharing"],
      ROOT
    );
    const state = aRows[SIGN_IN_KEY];
    if (
      !state ||
      state.sort != 0 ||
      state.html != `<li hidden data-live="signin:rule" data-sort="0" data-rule="group" data-kind="github_org" data-value="fresh-org"></li>`
    )
      return fail(`accessRows did not forget its caches and pick up the fresh rule and group: ${JSON.stringify(state)}`);
    if (aRows["rule:github_org:fresh-org"] !== null) return fail("a group has no row of its own: its key should be null");
    if (aRows["setting:sign_in"] !== null) return fail("the sign_in setting has no row of its own: its key should be null");
    if (
      !aRows["setting:public_sharing"] ||
      aRows["setting:public_sharing"].sort != 1 ||
      aRows["setting:public_sharing"].html.includes(`id="public-sharing" checked`) != !sharedBefore
    )
      return fail("accessRows did not fetch fresh public_sharing");

    // The page, with a GitHub organization as the group: its kind is the one selected, with its own suggestions.
    const withOrg = await toWeb(await accessPage(s.platform, session)).text();
    const errOrg = mustContain(
      withOrg,
      [
        `<div class="choice on" data-rule="group">`,
        `<input type="radio" name="sign-in" value="group" checked><span class="what">`,
        `<option value="workspace" data-placeholder="example.com">Google Workspace</option>`,
        `<option value="github_org" data-placeholder="my-org" selected>GitHub org</option>`,
        `<input class="input" name="value" list="suggest-github_org" value="fresh-org" placeholder="my-org"`,
      ],
      "github_org accessPage"
    );
    if (errOrg) return errOrg;

    // The group taken away while it decides: the state names the rule, and no group.
    await s.dir.rules.clear(admin);
    const cleared = (await accessRows(s.platform, session, [SIGN_IN_KEY], ROOT))[SIGN_IN_KEY];
    if (cleared?.html != `<li hidden data-live="signin:rule" data-sort="0" data-rule="group" data-kind="" data-value=""></li>`)
      return fail(`accessRows did not show the group taken away: ${JSON.stringify(cleared)}`);

    // peopleRows and adminsRows: each list answers its own rows, and null for a row of the other list, an account
    // that isn't listed (it came in through the group or while anyone signs in), and unknown keys.
    const keys = ["user:ada", "user:bob", "user:carol", "user:nobody", `person:${invited.id}`, `person:${invitedAdmin.id}`, "person:99999"];
    const pRows = await peopleRows(s.platform, session, keys, ROOT);
    const dRows = await adminsRows(s.platform, session, keys, ROOT);
    if (Object.keys(pRows).sort().join() != [...keys].sort().join() || Object.keys(dRows).sort().join() != [...keys].sort().join())
      return fail("peopleRows/adminsRows must answer every key that was asked for, and no other");
    if (!dRows["user:ada"] || dRows["user:ada"].sort != "ada" || !dRows["user:ada"].html.includes(`data-login="ada"`))
      return fail("adminsRows missing user:ada");
    if (pRows["user:ada"] !== null) return fail("peopleRows must return null for an admin");
    if (!pRows["user:carol"] || pRows["user:carol"].sort != "carol" || !pRows["user:carol"].html.includes(`data-login="carol"`))
      return fail("peopleRows missing the listed user carol");
    if (dRows["user:carol"] !== null) return fail("adminsRows must return null for a listed user");
    if (pRows["user:bob"] !== null || dRows["user:bob"] !== null) return fail("an account that isn't listed has a row in neither list");
    if (pRows["user:nobody"] !== null || dRows["user:nobody"] !== null) return fail("an unknown user has a row in neither list");
    const pRow = pRows[`person:${invited.id}`];
    if (!pRow || pRow.sort != "~github:frank-dev" || !pRow.html.includes(`data-person="${invited.id}"`))
      return fail("peopleRows missing invited person row");
    if (dRows[`person:${invited.id}`] !== null) return fail("adminsRows must return null for an invited user");
    const dRow = dRows[`person:${invitedAdmin.id}`];
    if (!dRow || dRow.sort != "~github:grace-dev" || !dRow.html.includes(`data-person="${invitedAdmin.id}"`))
      return fail("adminsRows missing invited admin row");
    if (pRows[`person:${invitedAdmin.id}`] !== null) return fail("peopleRows must return null for an invited admin");
    if (pRows["person:99999"] !== null || dRows["person:99999"] !== null) return fail("an unknown person has a row in neither list");

    // Taken off the list, a user's row goes from the people's list (and comes to no other).
    await s.dir.users.unlist(admin, "carol");
    const after = await peopleRows(s.platform, session, ["user:carol"], ROOT);
    if (after["user:carol"] !== null || (await adminsRows(s.platform, session, ["user:carol"], ROOT))["user:carol"] !== null)
      return fail("an unlisted user keeps a row");
    // An admin who stops being one comes to the listed people.
    await s.dir.users.setRole(admin, "carol", "admin");
    await s.dir.users.setRole(admin, "carol", "user");
    if (!(await peopleRows(s.platform, session, ["user:carol"], ROOT))["user:carol"]) return fail("a former admin must be a listed person");
    if ((await adminsRows(s.platform, session, ["user:carol"], ROOT))["user:carol"] !== null)
      return fail("a former admin keeps an admins' row");

    return ok();
  } finally {
    await disposeServer(s);
  }
}

function makeAuthStatus(provider: "github" | "google", overrides: Partial<AuthStatus> = {}): AuthStatus {
  return {
    provider,
    origin: ROOT,
    homepageUrl: ROOT,
    callbackUrl: `${ROOT}/auth/${provider}/callback`,
    dev: false,
    inUse: { clientId: null, secretSet: false, secretLast4: null, source: "deploy" },
    deploy: {
      clientId: null,
      secretSet: false,
      idEnv: provider == "github" ? "GITHUB_CLIENT_ID" : "GOOGLE_CLIENT_ID",
      secretEnv: provider == "github" ? "GITHUB_CLIENT_SECRET" : "GOOGLE_CLIENT_SECRET",
    },
    page: null,
    pending: null,
    canStore: true,
    check: { state: "not_set_up", summary: "Not configured yet.", reasons: [], at: 1700000000000 },
    pendingCheck: null,
    setup: null,
    ...overrides,
  };
}

export async function checkAuthPage(p: AuthPageProbe): Promise<CheckResult> {
  if (p.scenario == "usernames_radio_rules") {
    const entryBase: ConfigEntry = {
      key: "usernames",
      label: SETTINGS.usernames.label!,
      description: SETTINGS.usernames.description!,
      value: "email",
      default: "choose",
      source: "set",
      locked: false,
      updated: Date.UTC(2026, 9, 5, 14, 3),
      updatedBy: "ada",
      updatedVia: null,
    };
    // Sign-in isn't limited to one group -> email cannot apply -> ruleNow falls back to "choose", email marked class="choice off" & disabled!
    const noGroupFacts: UsernameFacts = { ways: ["google"], group: null };
    const htmlFallback = usernamesRow(entryBase, noGroupFacts);
    const err1 = mustContain(
      htmlFallback,
      [
        `data-key="usernames" data-control="radio" data-live="setting:usernames" data-sort="-1"`,
        `<input type="radio" name="value" value="choose" checked>`,
        `<label class="choice off"><input type="radio" name="value" value="email" disabled>`,
        `<a href="/admin/access">access limited to</a>`,
        `Set 2026-10-05 14:03 UTC by ada`,
      ],
      "usernamesRow fallback"
    );
    if (err1) return err1;

    // The group is a GitHub organization, or a second provider is on -> email cannot apply either
    for (const facts of [
      { ways: ["google"], group: { kind: "github_org", value: "acme-org" } },
      { ways: ["github", "google"], group: { kind: "workspace", value: "acme.example.com" } },
    ] satisfies UsernameFacts[]) {
      const html = usernamesRow(entryBase, facts);
      if (
        !html.includes(`<input type="radio" name="value" value="choose" checked>`) ||
        !html.includes(`<label class="choice off"><input type="radio" name="value" value="email" disabled>`)
      )
        return fail(`usernamesRow let email apply with ${JSON.stringify(facts)}`);
    }

    // Google only + the one group, a Workspace, decides who signs in -> email applies and is checked, github is disabled
    const singleWsFacts: UsernameFacts = { ways: ["google"], group: { kind: "workspace", value: "acme.example.com" } };
    const htmlApplied = usernamesRow(entryBase, singleWsFacts);
    if (!htmlApplied.includes(`<label class="choice"><input type="radio" name="value" value="email" checked>`))
      return fail("usernamesRow did not check email when facts satisfy it");
    if (!htmlApplied.includes(`<label class="choice off"><input type="radio" name="value" value="github" disabled>`))
      return fail("usernamesRow did not disable github when github provider is off");

    // Locked entry -> ALL radios disabled (including choose!) and Locked badge shown
    const htmlLocked = usernamesRow({ ...entryBase, value: "choose", locked: true, source: "locked" }, singleWsFacts);
    if (!htmlLocked.includes(`<input type="radio" name="value" value="choose" checked disabled>`))
      return fail("locked usernamesRow did not disable checked choose radio");
    if (!htmlLocked.includes(`>Locked</span>`)) return fail("locked usernamesRow missing Locked badge");

    return ok();
  }

  if (p.scenario == "oauth_cards_page_pending_off") {
    const s = server();
    try {
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
      const session: Session = { login: "ada", name: "Ada", admin: true, as: "ada" };

      const status: SignInStatus = {
        mode: "oauth",
        providers: { github: true, google: false },
        apps: {
          github: makeAuthStatus("github", {
            inUse: { clientId: "Ov23liPageId1234", secretSet: true, secretLast4: "9876", source: "page" },
            deploy: { clientId: "Ov23liDeploy999", secretSet: false, idEnv: "GITHUB_CLIENT_ID", secretEnv: "GITHUB_CLIENT_SECRET" },
            page: { clientId: "Ov23liPageId1234", updated: Date.UTC(2026, 9, 5, 14, 3), updatedBy: "ada", updatedVia: "their agent" },
            pending: {
              clientId: "Ov23liPending55",
              updated: Date.UTC(2026, 9, 6, 9, 15),
              updatedBy: "ada",
              updatedVia: null,
              test: { ok: false, at: Date.UTC(2026, 9, 6, 9, 20), error: "Callback <mismatch>" },
            },
            pendingCheck: { state: "working", summary: "GitHub accepts pending app.", reasons: [], at: 1700000000000 },
            check: { state: "working", summary: "GitHub accepts these values.", reasons: ["Ignored when working"], at: 1700000000000 },
            setup: ["Open https://github.com/settings/applications/new and create an app."],
          }),
          google: makeAuthStatus("google", {
            inUse: { clientId: "123.apps.googleusercontent.com", secretSet: true, secretLast4: null, source: "page" },
            deploy: { clientId: null, secretSet: false, idEnv: "GOOGLE_CLIENT_ID", secretEnv: "GOOGLE_CLIENT_SECRET" },
            page: { clientId: "123.apps.googleusercontent.com", updated: Date.UTC(2026, 9, 5, 10, 0), updatedBy: "ada" },
            check: {
              state: "misconfigured",
              summary: "Google rejected secret.",
              reasons: ["Bad secret <1>", "Try again"],
              at: 1700000000000,
            },
            setup: ["Open https://console.cloud.google.com/apis/credentials to create a client."],
          }),
        },
      };

      const body = await toWeb(await authPage(s.platform, session, status)).text();
      const err =
        mustContain(
          body,
          [
            `data-mode="oauth"`,
            `<h3 class="provider-head">OAuth sign-in</h3>`,
            `data-provider="github" data-live="auth:github" data-sort="0"`,
            `<span class="app-state working">Working</span>`,
            `title="To turn this off, turn on Google first."`,
            `data-provider="github" aria-label="Sign-in with GitHub" checked disabled`,
            `<p class="hint provider-hint" role="status">To turn this off, turn on Google first.</p>`,
            `<code class="client-id">Ov23liPageId1234</code><span class="src">set here by ada, via their agent, 2026-10-05 14:03 UTC</span>`,
            `<code class="masked" aria-label="The secret ends in 9876">•••• 9876</code><span class="src">set here</span>`,
            `Remove goes back to the deploy's values: client ID <code>Ov23liDeploy999</code>, with no secret.`,
            `New values wait for a test sign-in.`,
            `Client ID <code>Ov23liPending55</code>, set by ada, 2026-10-06 09:15 UTC. GitHub accepts pending app.`,
            `The last test sign-in failed, 2026-10-06 09:20 UTC: Callback &lt;mismatch&gt;`,
            `/auth/github?app=pending&amp;next=/admin/auth&amp;user=ada`,
            `<button type="button" class="pill discard">Discard</button>`,
            `<button type="button" class="pill replace">Replace</button><button type="button" class="pill clear">Remove</button>`,
            `<form class="configure" method="post" action="/admin/auth?user=ada" hidden>`,
            `<details class="setup"><summary>How to make a new GitHub OAuth app</summary>`,
            `<a href="https://github.com/settings/applications/new" target="_blank" rel="noopener">https://github.com/settings/applications/new</a>`,
            // Google card (off, has clientId, no pending -> offTest shown; misconfigured -> reasons shown; deploy clientId null -> "no client ID")
            `data-provider="google" data-live="auth:google" data-sort="1"`,
            `<span class="app-state misconfigured">Misconfigured</span>`,
            `title="Sign-in with Google: off"`,
            `<span class="state">Off</span>`,
            `<ul class="reasons"><li>Bad secret &lt;1&gt;</li><li>Try again</li></ul>`,
            `Remove goes back to the deploy's values: no client ID.`,
            `Test these values before you turn Google on.`,
            `/auth/google?app=test&amp;next=/admin/auth&amp;user=ada`,
            `data-env="SESSION_SECRET"`,
            `data-env="SECRETS_KEY"`,
            `data-env="GITHUB_CLIENT_SECRET"`,
          ],
          "oauth page+pending+off"
        ) ??
        mustNotContain(
          body,
          [
            `Ignored when working`,
            `Local development does not use these values.`,
            `This server has no SECRETS_KEY`,
            `data-provider="oidc"`,
          ],
          "oauth page+pending+off"
        );
      if (err) return err;
      return ok();
    } finally {
      await disposeServer(s);
    }
  }

  if (p.scenario == "oauth_cards_deploy_uneditable_dev") {
    const s = server();
    try {
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
      const session: Session = { login: "ada", name: "Ada", admin: true };

      const status: SignInStatus = {
        mode: "oauth",
        providers: { github: true, google: true },
        apps: {
          github: makeAuthStatus("github", {
            dev: true,
            canStore: false,
            inUse: { clientId: "Ov23liFromDeploy", secretSet: true, secretLast4: null, source: "deploy" },
            deploy: { clientId: "Ov23liFromDeploy", secretSet: true, idEnv: "GITHUB_CLIENT_ID", secretEnv: "GITHUB_CLIENT_SECRET" },
            pending: {
              clientId: "Ov23liPend",
              updated: Date.UTC(2026, 9, 6, 9, 15),
              updatedBy: "ada",
              test: { ok: true, at: Date.UTC(2026, 9, 6, 9, 20) },
            },
            check: { state: "unknown", summary: "Could not reach GitHub.", reasons: ["Network timeout"], at: 1700000000000 },
          }),
          google: makeAuthStatus("google", {
            canStore: true,
            inUse: { clientId: null, secretSet: false, secretLast4: null, source: "deploy" },
            check: { state: "not_set_up", summary: "Google not set up.", reasons: ["Hidden for not_set_up"], at: 1700000000000 },
            setup: ["Go to https://console.cloud.google.com/apis/credentials now."],
          }),
        },
      };

      const body = await toWeb(await authPage(s.platform, session, status)).text();
      const err =
        mustContain(
          body,
          [
            // Both providers on -> neither switch disabled, empty provider-hint
            `title="Sign-in with GitHub: on"`,
            `title="Sign-in with Google: on"`,
            `<p class="hint provider-hint" role="status"></p>`,
            `<span class="app-state unknown">Unknown</span>`,
            `<ul class="reasons"><li>Network timeout</li></ul>`,
            `<code class="client-id">Ov23liFromDeploy</code><span class="src">from the deploy</span>`,
            `<p class="note">Local development does not use these values.</p>`,
            `<p class="note">This server has no SECRETS_KEY, so only the deploy sets these values.</p>`,
            // Google not_set_up: form NOT hidden, setup <details open>, "How to make its Google OAuth client"
            `<span class="app-state not_set_up">Not set up</span>`,
            `<dt>Client ID</dt><dd><span class="src">Not set</span></dd>`,
            `<dt>Client secret</dt><dd><span class="src">Not set</span></dd>`,
            `<details class="setup" open><summary>How to make its Google OAuth client</summary>`,
            `<form class="configure" method="post" action="/admin/auth">`,
          ],
          "oauth deploy+uneditable+dev"
        ) ??
        mustNotContain(
          body,
          [
            `Hidden for not_set_up`,
            `The last test sign-in failed`,
            `<button type="button" class="pill discard">Discard</button>`,
            `Remove goes back to the deploy's values`,
            `To turn this off`,
          ],
          "oauth deploy+uneditable+dev"
        );
      if (err) return err;
      return ok();
    } finally {
      await disposeServer(s);
    }
  }

  if (p.scenario == "gate_mode_and_oidc_issuer") {
    const s = server();
    try {
      await s.dir.users.signedIn("ada", "Ada", { create: true });
      await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
      const session: Session = { login: "ada", name: "Ada", admin: true };

      // 1. OAuth mode with OIDC issuer configured -> issuer card rendered
      const oidcPlatform = s.platform as { signIn: Platform["signIn"] };
      oidcPlatform.signIn = {
        mode: "oauth",
        apps: { github: { clientId: "", secret: "" }, google: { clientId: "", secret: "" } },
        origins: { github: null, google: null },
        issuer: {
          label: "Acme <SSO>",
          idp: {
            oidc: {
              authorize: "https://id.example.com/oauth2/authorize",
              token: "https://id.example.com/oauth2/token",
              userinfo: "https://id.example.com/oauth2/userinfo",
              clientId: "oidc-id",
              clientSecret: "oidc-secret",
              scope: "openid email profile",
            },
          },
        } as unknown as Extract<Platform["signIn"], { mode: "oauth" }>["issuer"],
        devLogin: "tester",
        encryptionKey: "local:secret",
      };
      const oauthStatus: SignInStatus = {
        mode: "oauth",
        providers: { github: true, google: false },
        apps: { github: makeAuthStatus("github"), google: makeAuthStatus("google") },
      };
      const bodyOidc = await toWeb(await authPage(s.platform, session, oauthStatus)).text();
      const errOidc = mustContain(
        bodyOidc,
        [
          `<section class="provider" data-provider="oidc">`,
          `<h3 class="provider-head">Acme &lt;SSO&gt;</h3><span class="app-state working">On</span>`,
          `An OpenID Connect issuer at https://id.example.com, beside the providers above: its button says “Continue with Acme &lt;SSO&gt;”.`,
          `OIDC_PROVIDER, with the secret OIDC_CLIENT_SECRET`,
        ],
        "oidc issuer card"
      );
      if (errOidc) return errOidc;

      // 2. Gate mode -> Single sign-on mode card, NO provider cards, NO issuer card!
      oidcPlatform.signIn = GATE_SIGN_IN;
      const bodyGate = await toWeb(await authPage(s.platform, session, { mode: "gate" })).text();
      const errGate =
        mustContain(
          bodyGate,
          [
            `data-mode="gate"`,
            `<h3 class="provider-head">Single sign-on</h3>`,
            `A gate in front of this server signs people in with your organization&#39;s sign-in`,
            `The deploy sets the mode.`,
          ],
          "gate authPage"
        ) ?? mustNotContain(bodyGate, [`data-provider="github"`, `data-provider="google"`, `data-provider="oidc"`], "gate authPage");
      if (errGate) return errGate;

      return ok();
    } finally {
      await disposeServer(s);
    }
  }

  // auth_live_rows: authSettingsRows + authRows in oauth and gate modes
  const s = server();
  try {
    await s.dir.users.signedIn("ada", "Ada", { create: true });
    await s.dir.users.signedIn("bob", "Bob", { create: true });
    await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
    const adminSession: Session = { login: "ada", name: "Ada", admin: true };
    const nonAdminSession: Session = { login: "bob", name: "Bob" };

    // authSettingsRows without setting:usernames
    const noUsernames = await authSettingsRows(s.platform, adminSession, ["setting:sign_in_days", "setting:unknown_key"], ROOT);
    if (!noUsernames["setting:sign_in_days"] || noUsernames["setting:sign_in_days"].sort != 0)
      return fail("authSettingsRows missing setting:sign_in_days");
    if (noUsernames["setting:unknown_key"] !== null) return fail("authSettingsRows unknown key should be null");
    if ("setting:usernames" in noUsernames) return fail("authSettingsRows should not include unrequested setting:usernames");

    // authSettingsRows WITH setting:usernames: rejects non-admin, and calls rules.forget() for admin!
    let denied = false;
    try {
      await authSettingsRows(s.platform, nonAdminSession, ["setting:usernames"], ROOT);
    } catch {
      denied = true;
    }
    if (!denied) return fail("authSettingsRows allowed non-admin for setting:usernames");

    // Prime rules cache, enable Google-only via authOps, let only the group sign in, insert the Workspace group in SQL
    // -> rules.forget() makes email selectable
    await s.sql.run(
      "INSERT INTO identities (login, provider, subject, handle, groups, created, last_used) VALUES ('ada', 'google', 'g-ada', 'ada@example.com', '[]', 1700000000000, 1700000000000)"
    );
    await s.dir.rules.list({ login: "ada", admin: true });
    await s.dir.setSignIn({ login: "ada", admin: true }, "group");
    await authOps(s.platform, ROOT).setProvider({ login: "ada", admin: true }, "google", true);
    await authOps(s.platform, ROOT).setProvider({ login: "ada", admin: true }, "github", false);
    // (With no group yet, email can't apply.)
    await s.dir.rules.list({ login: "ada", admin: true });
    const noGroup = (await authSettingsRows(s.platform, adminSession, ["setting:usernames"], ROOT))["setting:usernames"];
    if (!noGroup?.html.includes(`<label class="choice off"><input type="radio" name="value" value="email" disabled>`))
      return fail("authSettingsRows offered email with no group set");
    await s.dir.rules.list({ login: "ada", admin: true });
    await s.sql.run(
      "INSERT INTO access_rules (kind, value, created, added_by) VALUES ('workspace', 'acme.example.com', 1700000000000, 'ada')"
    );
    const withUsernames = await authSettingsRows(s.platform, adminSession, ["setting:usernames", "setting:sign_in_days"], ROOT);
    const uRow = withUsernames["setting:usernames"];
    if (!uRow || uRow.sort != -1 || !uRow.html.includes(`<label class="choice"><input type="radio" name="value" value="email">`))
      return fail("authSettingsRows did not forget rules cache for setting:usernames");
    if (!withUsernames["setting:sign_in_days"] || withUsernames["setting:sign_in_days"].sort != 0)
      return fail("authSettingsRows missing setting:sign_in_days");
    // The group stays, but no longer decides who signs in: email can't apply any more.
    await s.dir.setSignIn({ login: "ada", admin: true }, "people");
    const listed = (await authSettingsRows(s.platform, adminSession, ["setting:usernames"], ROOT))["setting:usernames"];
    if (!listed?.html.includes(`<label class="choice off"><input type="radio" name="value" value="email" disabled>`))
      return fail("authSettingsRows offered email while the listed people, not the group, sign in");

    // authRows in OAuth mode
    const oauthRows = await authRows(s.platform, adminSession, ["auth:github", "auth:google", "auth:bogus"], ROOT);
    if (
      !oauthRows["auth:github"] ||
      oauthRows["auth:github"].sort != 0 ||
      !oauthRows["auth:github"].html.includes(`data-provider="github"`)
    )
      return fail("authRows oauth github mismatch");
    if (
      !oauthRows["auth:google"] ||
      oauthRows["auth:google"].sort != 1 ||
      !oauthRows["auth:google"].html.includes(`data-provider="google"`)
    )
      return fail("authRows oauth google mismatch");
    if (oauthRows["auth:bogus"] !== null) return fail("authRows bogus provider must be null");

    // authRows in gate mode -> all provider rows null
    (s.platform as { signIn: Platform["signIn"] }).signIn = GATE_SIGN_IN;
    const gateRows = await authRows(s.platform, adminSession, ["auth:github", "auth:google"], ROOT);
    if (gateRows["auth:github"] !== null || gateRows["auth:google"] !== null)
      return fail("authRows in gate mode must return null for all providers");

    return ok();
  } finally {
    await disposeServer(s);
  }
}
