// The sign-in page's checks (/admin/auth) for dev/oracles/api/admin-pages-laws.ts.
// Pure helpers — never calls defineOracle().

import { Effect, Schema } from "effect";
import { authPage, authRows, authSettingsRows, usernamesRow } from "../../../server/admin/auth.ts";
import { type ConfigEntry, SETTINGS } from "../../../server/directory/index.ts";
import { toWeb } from "../../../server/http.ts";
import { authOps, type AuthStatus, type SignInStatus, type UsernameFacts } from "../../../server/identity/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";
import { ROOT, server } from "../../../tests/helpers/app.ts";
import { disposeServer } from "./fixtures.ts";
import { GATE_SIGN_IN, fail, mustContain, mustNotContain, ok, type CheckResult } from "./admin-access-users-auth.ts";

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
    skipTestBlocked: null,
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
      await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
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
            skipTestBlocked: "Test sign-in is required.",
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
            `Test sign-in is required.`,
            `data-version="${Date.UTC(2026, 9, 6, 9, 15)}" disabled>Save without test sign-in</button>`,
            `Client ID <code>Ov23liPending55</code>, set by ada, 2026-10-06 09:15 UTC. GitHub accepts pending app.`,
            `The last test sign-in failed, 2026-10-06 09:20 UTC: Callback &lt;mismatch&gt;`,
            `/auth/github?app=pending&amp;next=/admin/auth&amp;user=ada`,
            `<button type="button" class="pill discard">Discard</button>`,
            `<button type="button" class="pill replace">Replace</button><button type="button" class="pill clear">Remove</button>`,
            `<form class="configure" method="post" action="/admin/auth?user=ada" hidden>`,
            `<details class="setup"><summary>How to make a new GitHub OAuth app</summary>`,
            `<a href="https://github.com/settings/applications/new" target="_blank" rel="noopener">https://github.com/settings/applications/new</a>`,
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
      await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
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
            `title="Sign-in with GitHub: on"`,
            `title="Sign-in with Google: on"`,
            `<p class="hint provider-hint" role="status"></p>`,
            `<span class="app-state unknown">Unknown</span>`,
            `<ul class="reasons"><li>Network timeout</li></ul>`,
            `<code class="client-id">Ov23liFromDeploy</code><span class="src">from the deploy</span>`,
            `<p class="note">Local development does not use these values.</p>`,
            `<p class="note">This server has no SECRETS_KEY, so only the deploy sets these values.</p>`,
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
      await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
      const session: Session = { login: "ada", name: "Ada", admin: true };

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
    await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
    const adminSession: Session = { login: "ada", name: "Ada", admin: true };
    const nonAdminSession: Session = { login: "bob", name: "Bob" };

    // authSettingsRows without setting:usernames
    const noUsernames = await Effect.runPromise(
      authSettingsRows(s.platform, adminSession, ["setting:sign_in_days", "setting:unknown_key"], ROOT)
    );
    if (!noUsernames["setting:sign_in_days"] || noUsernames["setting:sign_in_days"].sort != 0)
      return fail("authSettingsRows missing setting:sign_in_days");
    if (noUsernames["setting:unknown_key"] !== null) return fail("authSettingsRows unknown key should be null");
    if ("setting:usernames" in noUsernames) return fail("authSettingsRows should not include unrequested setting:usernames");

    // authSettingsRows WITH setting:usernames: rejects non-admin, and calls rules.forget() for admin!
    let denied = false;
    try {
      await Effect.runPromise(authSettingsRows(s.platform, nonAdminSession, ["setting:usernames"], ROOT));
    } catch {
      denied = true;
    }
    if (!denied) return fail("authSettingsRows allowed non-admin for setting:usernames");

    // Prime rules cache, enable Google-only via authOps, let only the group sign in, insert the Workspace group in SQL
    // -> rules.forget() makes email selectable
    await s.sql.run(
      "INSERT INTO identities (login, provider, subject, handle, groups, created, last_used) VALUES ('ada', 'google', 'g-ada', 'ada@example.com', '[]', 1700000000000, 1700000000000)"
    );
    await Effect.runPromise(s.dir.rules.list({ login: "ada", admin: true }));
    await Effect.runPromise(s.dir.setSignIn({ login: "ada", admin: true }, "group"));
    await Effect.runPromise(authOps(s.platform, ROOT).setProvider({ login: "ada", admin: true }, "google", true));
    await Effect.runPromise(authOps(s.platform, ROOT).setProvider({ login: "ada", admin: true }, "github", false));
    // (With no group yet, email can't apply.)
    await Effect.runPromise(s.dir.rules.list({ login: "ada", admin: true }));
    const noGroup = (await Effect.runPromise(authSettingsRows(s.platform, adminSession, ["setting:usernames"], ROOT)))["setting:usernames"];
    if (!noGroup?.html.includes(`<label class="choice off"><input type="radio" name="value" value="email" disabled>`))
      return fail("authSettingsRows offered email with no group set");
    await Effect.runPromise(s.dir.rules.list({ login: "ada", admin: true }));
    await s.sql.run(
      "INSERT INTO access_rules (kind, value, created, added_by) VALUES ('workspace', 'acme.example.com', 1700000000000, 'ada')"
    );
    const withUsernames = await Effect.runPromise(
      authSettingsRows(s.platform, adminSession, ["setting:usernames", "setting:sign_in_days"], ROOT)
    );
    const uRow = withUsernames["setting:usernames"];
    if (!uRow || uRow.sort != -1 || !uRow.html.includes(`<label class="choice"><input type="radio" name="value" value="email">`))
      return fail("authSettingsRows did not forget rules cache for setting:usernames");
    if (!withUsernames["setting:sign_in_days"] || withUsernames["setting:sign_in_days"].sort != 0)
      return fail("authSettingsRows missing setting:sign_in_days");
    // The group stays, but no longer decides who signs in: email can't apply any more.
    await Effect.runPromise(s.dir.setSignIn({ login: "ada", admin: true }, "people"));
    const listed = (await Effect.runPromise(authSettingsRows(s.platform, adminSession, ["setting:usernames"], ROOT)))["setting:usernames"];
    if (!listed?.html.includes(`<label class="choice off"><input type="radio" name="value" value="email" disabled>`))
      return fail("authSettingsRows offered email while the listed people, not the group, sign in");

    // authRows in OAuth mode
    const oauthRows = await Effect.runPromise(authRows(s.platform, adminSession, ["auth:github", "auth:google", "auth:bogus"], ROOT));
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
    const gateRows = await Effect.runPromise(authRows(s.platform, adminSession, ["auth:github", "auth:google"], ROOT));
    if (gateRows["auth:github"] !== null || gateRows["auth:google"] !== null)
      return fail("authRows in gate mode must return null for all providers");

    return ok();
  } finally {
    await disposeServer(s);
  }
}
