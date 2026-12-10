// Admin Access, Users, and Sign-in page laws for dev/oracles/api/api-admin-pages.oracle.test.ts.
// Pure helpers — never calls defineOracle().

import { Schema } from "effect";
import { accessPage, accessRows } from "../../../server/admin/access.ts";
import { authPage, authRows, authSettingsRows, usernamesRow } from "../../../server/admin/auth.ts";
import { usersRows, usersSection } from "../../../server/admin/users.ts";
import { Directory, LOCAL_DEFAULTS, type ConfigEntry, SETTINGS } from "../../../server/directory/index.ts";
import { toWeb } from "../../../server/http.ts";
import { authOps, type AuthStatus, type SignInStatus, type UsernameFacts } from "../../../server/identity/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { ROOT, server, signIn } from "../../../tests/helpers/app.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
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

/** A user's row on the page: from its `<li>` to the end of it. */
function userRowOf(html: string, login: string): string {
  const from = html.indexOf(`<li data-login="${login}"`);
  return from < 0 ? "" : html.slice(from, html.indexOf("</li>", from) + 5);
}

/** An open page's row (usersRows) is the row a reload shows: null if each of `keys` is, else what differs. */
async function liveRowsAreThePages(platform: Platform, session: Session, keys: string[], label: string): Promise<CheckResult | null> {
  const page = await usersSection(platform, session);
  const live = await usersRows(platform, session, keys, ROOT);
  for (const k of keys) {
    const row = live[k];
    if (!row) return fail(`${label}: no live row for ${k}`);
    if (!page.includes(row.html)) return fail(`${label}: the live row of ${k} is not the page's row: ${row.html}`);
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

export async function checkAccessAndUsers(p: AccessUsersProbe): Promise<CheckResult> {
  if (p.scenario == "oauth_users_and_access") {
    const s = server({ locked: { anyone_sign_in: false } });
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
      const rWs = await s.dir.rules.add(admin, { kind: "workspace", value: "acme.example.com" });
      const rGh = await s.dir.rules.add(admin, { kind: "github_org", value: "acme-org" });
      const invited = await s.dir.people.add(admin, { provider: "google", handle: "dan@example.com", subject: null }, "user");
      // Second invited person with null added_by to exercise fallback "an admin"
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
            `<form class="add-rule">`,
            `<option value="workspace" data-placeholder="example.com">Google Workspace</option>`,
            `<option value="github_org" data-placeholder="my-org">GitHub org</option>`,
            `<input class="input" name="value" list="suggest-workspace" placeholder="example.com"`,
            `<datalist id="suggest-workspace"><option value="acme.example.com"></datalist>`,
            `<datalist id="suggest-github_org"><option value="acme-org"></datalist>`,
            `data-id="${rWs.id}" data-kind="workspace" data-live="rule:workspace:acme.example.com" data-sort="0:acme.example.com"`,
            `<span class="title">acme.example.com</span><span class="kind">Google Workspace organization</span>`,
            `aria-label="Remove the rule for acme.example.com"`,
            `data-id="${rGh.id}" data-kind="github_org" data-live="rule:github_org:acme-org" data-sort="1:acme-org"`,
            `<span class="title">acme-org</span><span class="kind">GitHub organization</span>`,
            `<option value="github" data-placeholder="a GitHub login">GitHub</option>`,
            `<option value="google" data-placeholder="someone@example.com">Google</option>`,
            // The Add user form: the first provider's kind of handle, and a new user is a User unless the admin says Admin.
            `<input class="input" name="handle" placeholder="a GitHub login"`,
            `<select name="role" aria-label="Role"><option value="admin">Admin</option><option value="user" selected>User</option></select>`,
            `data-login="ada" data-live="user:ada" data-sort="ada"`,
            `<span class="note">Ada Lovelace</span><span class="badge">you</span>`,
            `<time class="seen never" title="Never signed in">—</time>`,
            `data-login="carol" data-live="user:carol" data-sort="carol"`,
            `GitHub carol-gh, Google carol@example.com · Added by ada, via their agent`,
            `Joined <time class="joined"`,
            `data-login="tester" data-live="user:tester" data-sort="tester"`,
            `title="DEV_LOGIN">GitHub · Admin by the dev server`,
            `disabled title="The dev server&#39;s own admin (DEV_LOGIN)"`,
            `data-person="${invited.id}" class="waiting" data-live="person:${invited.id}" data-sort="~google:dan@example.com"`,
            `<span class="title handle">dan@example.com</span><span class="badge">invited</span>`,
            `Google · Added by ada`,
            `aria-label="Remove Google dan@example.com"`,
            `data-sort="~github:eve-dev"`,
            `GitHub · Added by an admin`,
            `<p class="lede">The general public</p>`,
            `data-live="setting:anyone_sign_in" data-sort="0"`,
            `id="anyone-sign-in" disabled title="Fixed by the deploy"`,
            `<span class="state" aria-hidden="true">Off</span>`,
            `data-live="setting:public_sharing" data-sort="1"`,
            `id="public-sharing"`,
            `<p class="key">Published sites</p>`,
            `<span class="unit">Always public</span>`,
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
          ],
          "oauth accessPage"
        );
      if (err) return err;

      // Each user's own row. ada: an admin among two, who never signed in and whom nobody added: her role can change.
      // carol: a user who signed in an hour after she joined. Neither is the dev server's admin.
      const adaRow = userRowOf(body, "ada");
      const carolRow = userRowOf(body, "carol");
      const rowErr =
        mustContain(
          adaRow,
          [
            `<span class="added">GitHub · Joined <time class="joined"`,
            `<time class="seen never" title="Never signed in">—</time>`,
            `<select class="role" aria-label="Role for ada"><option value="admin" selected>Admin</option><option value="user">User</option></select>`,
          ],
          "ada's row"
        ) ??
        mustNotContain(adaRow, [`Added by`, `disabled`, `DEV_LOGIN`], "ada's row") ??
        mustContain(
          carolRow,
          [
            `· Joined <time class="joined" datetime="2023-11-14T22:13:20.000Z">`,
            `<time class="seen" datetime="2023-11-14T23:13:20.000Z">`,
            `<select class="role" aria-label="Role for carol"><option value="admin">Admin</option><option value="user" selected>User</option></select>`,
          ],
          "carol's row"
        ) ??
        mustNotContain(carolRow, [`never`, `disabled`, `DEV_LOGIN`], "carol's row") ??
        (await liveRowsAreThePages(s.platform, session, ["user:ada", "user:carol", "user:tester", `person:${invited.id}`], "oauth users"));
      if (rowErr) return rowErr;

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
      const htmlSelf = await usersSection(soloPlatform, selfSession);
      const errSelf =
        mustContain(
          htmlSelf,
          [
            `placeholder="someone@example.com"`,
            `data-login="ada"`,
            `disabled title="You&#39;re last admin: make someone else an admin first"`,
            `<option value="admin" selected>Admin</option>`,
          ],
          "single admin self"
        ) ?? mustNotContain(htmlSelf, [`· Joined `, `GitHub`], "single admin self");
      if (errSelf) return errSelf;

      // The lock is the last admin's alone: cy, a user, can be made an admin. An open page's rows say the same.
      const cyRow = userRowOf(htmlSelf, "cy");
      const lockErr =
        mustContain(
          cyRow,
          [
            `<select class="role" aria-label="Role for cy"><option value="admin">Admin</option><option value="user" selected>User</option></select>`,
          ],
          "single admin: a user's row"
        ) ?? (await liveRowsAreThePages(soloPlatform, selfSession, ["user:ada", "user:cy"], "single admin"));
      if (lockErr) return lockErr;

      // A second admin: nobody is the last one, on the page and in an open page's rows.
      await sql.run("INSERT INTO users (login, name, role, created, access) VALUES ('bea', 'Bea', 'admin', 0, 'user')");
      const htmlTwo = await usersSection(soloPlatform, selfSession);
      const twoErr =
        mustContain(
          userRowOf(htmlTwo, "ada"),
          [
            `<select class="role" aria-label="Role for ada"><option value="admin" selected>Admin</option><option value="user">User</option></select>`,
          ],
          "two admins"
        ) ??
        mustNotContain(htmlTwo, [`last admin`, ` disabled`], "two admins") ??
        (await liveRowsAreThePages(soloPlatform, selfSession, ["user:ada", "user:bea", "user:cy"], "two admins"));
      if (twoErr) return twoErr;
      await sql.run("DELETE FROM users WHERE login = 'bea'");

      // Another viewer session (not ada) viewing ada as the sole admin -> "The last admin"
      const otherSession: Session = { login: "tester", name: "Tester", admin: true };
      const origMust = soloDir.users.mustAdmin.bind(soloDir.users);
      (soloDir.users as { mustAdmin: typeof origMust }).mustAdmin = async () => {};
      const htmlOther = await usersSection(soloPlatform, otherSession);
      if (!htmlOther.includes(`disabled title="The last admin: make someone else an admin first"`))
        return fail("expected 'The last admin' message when another viewer sees sole admin");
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
            `<p class="note">This server's sign-in has no groups.</p>`,
            `<p class="lede">Anyone who can sign in to this server</p>`,
            `Users can share by link`,
            `Users can make documents accessible to anyone who can sign in to this server, with the link`,
            `id="public-sharing" data-gated="1" checked`,
            `<p class="key">Published sites</p>`,
          ],
          "gate accessPage"
        ) ??
        mustNotContain(
          body,
          [`<form class="add-rule">`, `id="anyone-sign-in"`, `setting:anyone_sign_in`, `The general public`],
          "gate accessPage"
        );
      if (err) return err;

      // accessRows in gate mode MUST keep setting:anyone_sign_in as null and render gated public_sharing
      const rows = await accessRows(
        s.platform,
        session,
        ["setting:anyone_sign_in", "setting:public_sharing", "rule:workspace:missing.example.com"],
        ROOT
      );
      if (rows["setting:anyone_sign_in"] !== null) return fail("gate mode accessRows returned non-null anyone_sign_in");
      if (rows["rule:workspace:missing.example.com"] !== null) return fail("missing rule returned non-null");
      const pub = rows["setting:public_sharing"];
      if (!pub || pub.sort != 1 || !pub.html.includes(`data-gated="1"`) || !pub.html.includes("Users can share by link"))
        return fail("gate mode accessRows public_sharing mismatch");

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
    await s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin");
    await s.sql.run("UPDATE users SET access = NULL, role = 'user' WHERE login = 'bob'");
    const invited = await s.dir.people.add(admin, { provider: "github", handle: "frank-dev", subject: "4242" }, "user");
    const notAsked = await s.dir.people.add(admin, { provider: "github", handle: "gina-dev", subject: "4343" }, "user");
    await s.sql.run(
      "INSERT INTO identities (login, provider, subject, handle, groups, created, last_used) VALUES ('ada', 'google', 'g-ada', 'ada@example.com', '[]', 1700000000000, 1700000000000)"
    );

    // Prime rules cache via rules.list, then insert a rule directly in SQL so rules.forget() is strictly required!
    await s.dir.rules.list(admin);
    await s.sql.run("INSERT INTO access_rules (kind, value, created, added_by) VALUES ('github_org', 'fresh-org', 1700000000000, 'ada')");
    // Prime config cache, then flip anyone_sign_in & public_sharing directly in SQL so { fresh: true } is strictly required!
    await s.dir.config.entry("anyone_sign_in");
    await s.dir.config.entry("public_sharing");
    await s.sql.run(
      "INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('anyone_sign_in', 'true', 1700000000000, 'ada')"
    );
    await s.sql.run(
      "INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('public_sharing', 'true', 1700000000000, 'ada')"
    );

    const session: Session = { login: "ada", name: "Ada", admin: true };
    const aRows = await accessRows(
      s.platform,
      session,
      ["rule:github_org:fresh-org", "rule:workspace:gone.example.com", "setting:anyone_sign_in", "setting:public_sharing"],
      ROOT
    );
    const freshRule = aRows["rule:github_org:fresh-org"];
    if (!freshRule || freshRule.sort != "1:fresh-org" || !freshRule.html.includes("fresh-org"))
      return fail("accessRows did not forget cache and pick up fresh SQL rule");
    if (aRows["rule:workspace:gone.example.com"] !== null) return fail("absent rule key should be null");
    if (
      !aRows["setting:anyone_sign_in"] ||
      aRows["setting:anyone_sign_in"].sort != 0 ||
      !aRows["setting:anyone_sign_in"].html.includes(`id="anyone-sign-in" checked`)
    )
      return fail("accessRows did not fetch fresh anyone_sign_in");
    if (
      !aRows["setting:public_sharing"] ||
      aRows["setting:public_sharing"].sort != 1 ||
      !aRows["setting:public_sharing"].html.includes(`id="public-sharing" checked`)
    )
      return fail("accessRows did not fetch fresh public_sharing");

    // usersRows: returns ada (admin), null for bob (no ownRole), invited person, null for unknown keys
    const uRows = await usersRows(
      s.platform,
      session,
      ["user:ada", "user:bob", "user:nobody", `person:${invited.id}`, "person:99999"],
      ROOT
    );
    if (!uRows["user:ada"] || uRows["user:ada"].sort != "ada" || !uRows["user:ada"].html.includes(`data-login="ada"`))
      return fail("usersRows missing user:ada");
    if (uRows["user:bob"] !== null) return fail("usersRows must return null for group/anyone user without ownRole");
    if (uRows["user:nobody"] !== null) return fail("usersRows must return null for unknown user");
    const pRow = uRows[`person:${invited.id}`];
    if (!pRow || pRow.sort != "~github:frank-dev" || !pRow.html.includes(`data-person="${invited.id}"`))
      return fail("usersRows missing invited person row");
    if (uRows["person:99999"] !== null) return fail("usersRows must return null for unknown person");
    // Only the rows asked for come back: gina's invite, which this page did not ask for, is not among them.
    if (`person:${notAsked.id}` in uRows || Object.keys(uRows).length != 5) return fail("usersRows answered a row nobody asked for");
    // ada's row names the account she signs in with, as the page's does.
    if (!uRows["user:ada"].html.includes(`<span class="added">Google ada@example.com`)) return fail("usersRows lost ada's account");
    const sameErr = await liveRowsAreThePages(s.platform, session, ["user:ada", `person:${invited.id}`], "live rows");
    if (sameErr) return sameErr;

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
    // Multiple domains -> email cannot apply -> ruleNow falls back to "choose", email marked class="choice off" & disabled!
    const multiDomainFacts: UsernameFacts = {
      ways: ["github", "google"],
      rules: [
        { kind: "workspace", value: "one.example.com" },
        { kind: "workspace", value: "two.example.com" },
      ],
      anyoneSignIn: false,
    };
    const htmlFallback = usernamesRow(entryBase, multiDomainFacts);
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

    // Single workspace + google only + !anyoneSignIn -> email applies and is checked, github is disabled
    const singleWsFacts: UsernameFacts = {
      ways: ["google"],
      rules: [{ kind: "workspace", value: "acme.example.com" }],
      anyoneSignIn: false,
    };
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

    // Prime rules cache, enable Google-only via authOps, insert workspace rule in SQL -> rules.forget() makes email selectable
    await s.sql.run(
      "INSERT INTO identities (login, provider, subject, handle, groups, created, last_used) VALUES ('ada', 'google', 'g-ada', 'ada@example.com', '[]', 1700000000000, 1700000000000)"
    );
    await s.dir.rules.list({ login: "ada", admin: true });
    await s.dir.config.set({ login: "ada", admin: true }, "anyone_sign_in", false);
    await authOps(s.platform, ROOT).setProvider({ login: "ada", admin: true }, "google", true);
    await authOps(s.platform, ROOT).setProvider({ login: "ada", admin: true }, "github", false);
    await s.sql.run(
      "INSERT INTO access_rules (kind, value, created, added_by) VALUES ('workspace', 'acme.example.com', 1700000000000, 'ada')"
    );
    const withUsernames = await authSettingsRows(s.platform, adminSession, ["setting:usernames", "setting:sign_in_recheck_hours"], ROOT);
    const uRow = withUsernames["setting:usernames"];
    if (!uRow || uRow.sort != -1 || !uRow.html.includes(`<label class="choice"><input type="radio" name="value" value="email">`))
      return fail("authSettingsRows did not forget rules cache for setting:usernames");
    if (!withUsernames["setting:sign_in_recheck_hours"] || withUsernames["setting:sign_in_recheck_hours"].sort != 1)
      return fail("authSettingsRows missing setting:sign_in_recheck_hours");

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
