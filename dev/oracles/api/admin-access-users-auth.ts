// Admin Access, Users, and Sign-in page laws for dev/oracles/api/admin-pages-laws.ts.
// Pure helpers — never calls defineOracle().

import { Effect, Schema } from "effect";
import { accessPage, accessRows } from "../../../server/admin/access.ts";
import { adminsRows, adminsSection, peopleList, peopleRows } from "../../../server/admin/users.ts";
import { Directory, LOCAL_DEFAULTS, SIGN_IN_KEY } from "../../../server/directory/index.ts";
import { toWeb } from "../../../server/http.ts";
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

export type CheckResult = { ok: true } | { ok: false; err: string };
export const ok = (): CheckResult => ({ ok: true });
export const fail = (err: string): CheckResult => ({ ok: false, err });

export function mustContain(haystack: string, needles: readonly string[], label: string): CheckResult | null {
  for (const n of needles) {
    if (!haystack.includes(n)) return fail(`${label}: missing ${JSON.stringify(n)}`);
  }
  return null;
}

export function mustNotContain(haystack: string, needles: readonly string[], label: string): CheckResult | null {
  for (const n of needles) {
    if (haystack.includes(n)) return fail(`${label}: unexpected ${JSON.stringify(n)}`);
  }
  return null;
}

export const GATE_SIGN_IN = {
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
      await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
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
      await Effect.runPromise(s.dir.rules.set(admin, { kind: "github_org", value: "acme-org" }));
      await Effect.runPromise(s.dir.rules.set(admin, { kind: "workspace", value: "acme.example.com" }));
      const invited = await Effect.runPromise(
        s.dir.people.add(admin, { provider: "google", handle: "dan@example.com", subject: null }, "user")
      );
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
            `<h1 id="page-head">Access</h1>`,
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
      await Effect.runPromise(s.dir.config.set(admin, "public_sharing", true));
      const htmlOn = await toWeb(await accessPage(s.platform, session)).text();
      if (
        !htmlOn.includes(
          `id="public-sharing" checked><span class="track" aria-hidden="true"></span><span class="state" aria-hidden="true">On</span>`
        )
      )
        return fail("public_sharing=true did not render checked On");
      await Effect.runPromise(s.dir.config.set(admin, "public_sharing", false));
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
      (soloDir.users as { mustAdmin: typeof origMust }).mustAdmin = () => Effect.void;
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
      await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
      await Effect.runPromise(s.dir.config.set({ login: "ada", admin: true }, "public_sharing", true));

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
      const rows = await Effect.runPromise(
        accessRows(
          s.platform,
          session,
          [SIGN_IN_KEY, "setting:sign_in", "setting:public_sharing", "rule:workspace:missing.example.com"],
          ROOT
        )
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
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
    await s.sql.run("UPDATE users SET access = NULL, role = 'user' WHERE login = 'bob'");
    await s.sql.run("UPDATE users SET access = 'user', role = 'user' WHERE login = 'carol'");
    const invited = await Effect.runPromise(s.dir.people.add(admin, { provider: "github", handle: "frank-dev", subject: "4242" }, "user"));
    const invitedAdmin = await Effect.runPromise(
      s.dir.people.add(admin, { provider: "github", handle: "grace-dev", subject: "4343" }, "admin")
    );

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
    await Effect.runPromise(s.dir.rules.list(admin));
    await s.sql.run("INSERT INTO access_rules (kind, value, created, added_by) VALUES ('github_org', 'fresh-org', 1700000000000, 'ada')");
    // Prime config cache, then flip sign_in & public_sharing directly in SQL so { fresh: true } is strictly required!
    await Effect.runPromise(s.dir.config.entry("sign_in"));
    const sharedBefore = (await Effect.runPromise(s.dir.config.entry("public_sharing"))).value === true;
    await s.sql.run(
      "INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('sign_in', '\"group\"', 1700000000000, 'ada')"
    );
    await s.sql.run(
      `INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('public_sharing', '${!sharedBefore}', 1700000000000, 'ada')`
    );

    const aRows = await Effect.runPromise(
      accessRows(s.platform, session, [SIGN_IN_KEY, "rule:github_org:fresh-org", "setting:sign_in", "setting:public_sharing"], ROOT)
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
    await Effect.runPromise(s.dir.rules.clear(admin));
    const cleared = (await Effect.runPromise(accessRows(s.platform, session, [SIGN_IN_KEY], ROOT)))[SIGN_IN_KEY];
    if (cleared?.html != `<li hidden data-live="signin:rule" data-sort="0" data-rule="group" data-kind="" data-value=""></li>`)
      return fail(`accessRows did not show the group taken away: ${JSON.stringify(cleared)}`);

    // peopleRows and adminsRows: each list answers its own rows, and null for a row of the other list, an account
    // that isn't listed (it came in through the group or while anyone signs in), and unknown keys.
    const keys = ["user:ada", "user:bob", "user:carol", "user:nobody", `person:${invited.id}`, `person:${invitedAdmin.id}`, "person:99999"];
    const pRows = await Effect.runPromise(peopleRows(s.platform, session, keys, ROOT));
    const dRows = await Effect.runPromise(adminsRows(s.platform, session, keys, ROOT));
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
    await Effect.runPromise(s.dir.users.unlist(admin, "carol"));
    const after = await Effect.runPromise(peopleRows(s.platform, session, ["user:carol"], ROOT));
    if (
      after["user:carol"] !== null ||
      (await Effect.runPromise(adminsRows(s.platform, session, ["user:carol"], ROOT)))["user:carol"] !== null
    )
      return fail("an unlisted user keeps a row");
    // An admin who stops being one comes to the listed people.
    await Effect.runPromise(s.dir.users.setRole(admin, "carol", "admin"));
    await Effect.runPromise(s.dir.users.setRole(admin, "carol", "user"));
    if (!(await Effect.runPromise(peopleRows(s.platform, session, ["user:carol"], ROOT)))["user:carol"])
      return fail("a former admin must be a listed person");
    if ((await Effect.runPromise(adminsRows(s.platform, session, ["user:carol"], ROOT)))["user:carol"] !== null)
      return fail("a former admin keeps an admins' row");

    return ok();
  } finally {
    await disposeServer(s);
  }
}
