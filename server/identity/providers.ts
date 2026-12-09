// The OAuth providers: GitHub and Google, one entry each (PROVIDERS). All that is one provider's own is in its entry:
// where its app is made and what its values look like, how its app is checked, its addresses, what its sign-in asks,
// and how it says who signed in (a `Vouched`: server/directory/identities.ts). The flow (sign-in.ts: the gate runs it,
// gate/core.ts, and asks here for the code's exchange), the apps' values and their rules (apps.ts, settings.ts) and the
// pages read an entry by its id, and never ask which provider it is.
// A new provider is a new entry here, a row in shared/sign-in.ts, and its route (server/app.ts).

import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { CALLBACK } from "../../gate/core.ts";
import { refreshAnswer } from "../../gate/oidc.ts";
import { githubAvatar, googleAvatar } from "../../shared/avatars.ts";
import { SIGN_IN_PROVIDERS } from "../../shared/sign-in.ts";
import { groupOf, NotAllowed, type Renewed, type Vouched } from "../directory/index.ts";

/** Where every provider sends a person back: the gate's callback (gate/core.ts). */
export const CALLBACK_PATH = CALLBACK;

/** An app's two values. An empty string: not set. */
export interface AppValues {
  clientId: string;
  secret: string;
}

export type CheckState = "working" | "misconfigured" | "not_set_up" | "unknown";

/** What a live check of an app found. */
export interface AppCheck {
  state: CheckState;
  /** One sentence for the page. */
  summary: string;
  /** What is wrong, one item each (empty when it works). */
  reasons: string[];
  /** When (ms since the epoch). */
  at: number;
}

/** What a provider's token exchange answers. */
export type Token = { access_token?: string; refresh_token?: string; error?: string; error_description?: string };

/** What a call to a provider may be told: a fetch (the tests'), and how long to wait. */
type Ask = { fetch?: typeof fetch; timeoutMs?: number };

/** One OAuth provider. `origin`, wherever it is given: a stand-in's (the tests'); null: the provider's own addresses. */
export interface OAuthProvider {
  label: string;
  /** Where an OAuth app is made. */
  newApp: string;
  /** The deploy's names for the app's client ID (a text binding) and secret (a Worker secret). */
  idEnv: string;
  secretEnv: string;
  /** What a client ID looks like, and how the page says so. */
  clientId: RegExp;
  clientIdShape: string;
  /** A client ID's start, as an example. */
  clientIdLike: string;
  /** What the provider calls an app. */
  appWord: string;
  /** What the page says when the secret is missing. */
  noSecret: string;
  /** The steps to make its app for a server: `name` (the app's), `origin` (the server's), `pagePlace` (where its values go). */
  setup(o: { name: string; origin: string; pagePlace: string }): string[];
  /**
   * A provider that makes an app from a manifest, in one click (a new server's setup page: setup.ts): where the browser
   * posts the manifest, the manifest of `origin`'s server, which the provider sends the person back from to `back`, and
   * the app's values for the code that it comes back with (or why there are none).
   */
  manifest?: {
    action(origin: string | null): string;
    of(server: string, back: string): Record<string, unknown>;
    values(origin: string | null, code: string): Promise<AppValues | string>;
  };
  /** Whether an app's values work, without signing anyone in: a token exchange with a code that can't be real. */
  check(v: AppValues, o?: Ask & { origin?: string | null }): Promise<AppCheck>;
  /** Where a browser goes to sign in. */
  authorizeUrl(origin: string | null): string;
  /**
   * Its scope, and what else that address takes besides the gate's own values (the client, the callback, the state,
   * PKCE). `groups`: a rule reads its groups. `refresh`: the sign-in is the one more that brings a refresh token (the
   * silent re-check: directory/recheck.ts), for the person at this address ("": unknown); null: a plain sign-in.
   */
  authorize(o: { groups: boolean; refresh: string | null }): { scope: string } & Record<string, string>;
  /** Its token for the callback's code, traded with the app's secret and the sign-in's PKCE verifier. */
  token(origin: string | null, app: AppValues, code: string, redirect: string, verifier: string): Promise<Token>;
  /** Who the token's person is; null: it didn't say. */
  who(origin: string | null, token: string, o: { groups: boolean }): Promise<Vouched | null>;
  /** What of a sign-in's token answer the silent re-check asks with later (directory/recheck.ts); null: nothing. */
  kept(token: Token): string | null;
  /** Whether that is still its person's, as the provider answers now, and with `groups` their groups there. */
  renew(origin: string | null, app: AppValues, kept: string, o: { groups: boolean }): Promise<Renewed>;
  /**
   * An account by its login, as the provider answers now (for a person added by a login); null: no such account.
   * `app`: the sign-in app, which the provider counts the lookups against. Absent: it has no logins to look up.
   */
  lookup?(origin: string | null, app: AppValues | null, login: string): Promise<{ subject: string; handle: string } | null>;
}

/** A check's answer, or null when none came in time (8 s unless said: the request is cancelled then), or the error. */
const answerIn = (ms: number | undefined, f: (signal: AbortSignal) => Promise<Response>) =>
  Effect.runPromise(
    Effect.tryPromise({ try: f, catch: (e) => (e instanceof Error ? e : new Error(String(e))) }).pipe(
      Effect.timeoutOption(Duration.millis(ms ?? 8000)),
      Effect.map(Option.getOrNull),
      Effect.catch((e) => Effect.succeed(e))
    )
  );

const checked =
  (at: number) =>
  (state: CheckState, summary: string, reasons: string[] = []): AppCheck => ({ state, summary, reasons, at });

// ------------------------------------------------------------ GitHub

const githubWww = (origin: string | null) => origin ?? "https://github.com";
/** GitHub's API (a stand-in serves its API under /api). */
const githubApi = (origin: string | null) => (origin ? `${origin}/api` : "https://api.github.com");
const GITHUB_HEADERS = { Accept: "application/vnd.github+json", "User-Agent": "Erga" };

/**
 * The organizations someone is an active member of, private memberships too, as GitHub answers their token
 * (/user/memberships/orgs). An OAuth app's token needs read:org, and an organization that restricts OAuth apps must
 * have approved it; a GitHub App's token sees the organizations it's installed on, with Members (read). null: no
 * answer.
 */
export async function memberships(api: string, token: string): Promise<string[] | null> {
  const r = await fetch(`${api}/user/memberships/orgs?state=active&per_page=100`, {
    headers: { Authorization: `Bearer ${token}`, ...GITHUB_HEADERS },
  }).catch(() => null);
  if (!r?.ok) {
    console.log(`GitHub's /user/memberships/orgs answered ${r?.status ?? "nothing"}: no organizations from it`);
    return null;
  }
  const list = (await r.json().catch(() => [])) as { state?: string; organization?: { login?: string } }[];
  return Array.isArray(list)
    ? [...new Set(list.filter((m) => m.state == "active" && m.organization?.login).map((m) => m.organization!.login!.toLowerCase()))]
    : [];
}

const github: OAuthProvider = {
  label: SIGN_IN_PROVIDERS.github.label,
  newApp: "https://github.com/settings/applications/new",
  idEnv: "GITHUB_CLIENT_ID",
  secretEnv: "GITHUB_CLIENT_SECRET",
  clientId: /^[A-Za-z0-9._-]{8,80}$/,
  clientIdShape: "a GitHub Client ID: it is 8 to 80 letters and digits, like Ov23li…",
  clientIdLike: "Ov23li…",
  appWord: "app",
  noSecret: "Paste the app's client secret too (Generate a new client secret, on the app's page on GitHub).",
  setup: (o) => [
    `Open ${github.newApp}, signed in as the GitHub account that should own the app.`,
    `Enter the application name "${o.name}", the homepage URL ${o.origin}, and the authorization callback URL ${o.origin}${CALLBACK_PATH}. Leave Enable Device Flow off. Click Register application.`,
    `Copy the Client ID. Click Generate a new client secret, and copy the secret.`,
    `Paste both ${o.pagePlace}. They save by themselves: Erga checks them with GitHub before it uses them.`,
  ],
  // A GitHub App, for sign-in only: no permissions, no webhook, and not public.
  manifest: {
    action: (origin) => `${githubWww(origin)}/settings/apps/new`,
    of: (server, back) => ({
      name: `Erga ${new URL(server).host}`.slice(0, 34),
      url: server,
      redirect_url: back,
      callback_urls: [`${server}${CALLBACK_PATH}`],
      description: `Sign-in for the Erga at ${server}`,
      public: false,
      request_oauth_on_install: false,
      hook_attributes: { url: `${server}/`, active: false },
      default_permissions: {},
    }),
    async values(origin, code) {
      if (!/^[0-9a-z_-]{8,80}$/i.test(code)) return "GitHub's answer has no code for the app.";
      const r = await fetch(`${githubApi(origin)}/app-manifests/${code}/conversions`, { method: "POST", headers: GITHUB_HEADERS }).catch(
        () => null
      );
      const app = (await r?.json().catch(() => null)) as { client_id?: string; client_secret?: string; message?: string } | null;
      return r?.ok && app?.client_id && app.client_secret
        ? { clientId: app.client_id, secret: app.client_secret }
        : `GitHub did not give the app's values (${app?.message ?? r?.status ?? "no answer"}).`;
    },
  },
  // GitHub answers 404 for a client ID it doesn't know, incorrect_client_credentials for a wrong (or no) secret, and
  // bad_verification_code when the client ID and secret are right. The callback URL is checked only during a real sign-in.
  async check(v, o = {}) {
    const out = checked(Date.now());
    if (!v.clientId) return out("not_set_up", "No GitHub OAuth app: nobody can sign in with GitHub here.", ["No client ID."]);
    const f = o.fetch ?? fetch;
    const r = await answerIn(o.timeoutMs, (signal) =>
      f(`${githubWww(o.origin ?? null)}/login/oauth/access_token`, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "Erga" },
        body: JSON.stringify({ client_id: v.clientId, client_secret: v.secret, code: `erga-check-${crypto.randomUUID()}` }),
        signal,
      })
    );
    if (r instanceof Error) return out("unknown", `Couldn't reach GitHub to check the app (${r.message}).`);
    if (!r) return out("unknown", "GitHub didn't answer the check in time.");
    const body = (await r.json().catch(() => ({}))) as { error?: string; error_description?: string };
    if (r.status == 404 || body.error == "Not Found")
      return out("misconfigured", "GitHub has no OAuth app with this client ID.", [
        `GitHub doesn't know the client ID ${v.clientId}: it is wrong, or its app was deleted.`,
      ]);
    if (body.error == "incorrect_client_credentials") {
      return v.secret
        ? out("misconfigured", "The client secret is wrong.", [
            "GitHub refused the client secret for this client ID. Generate a new one on the app's page on GitHub.",
          ])
        : out("misconfigured", "The app has no client secret here.", ["The client ID is right, but there is no client secret."]);
    }
    if (body.error == "bad_verification_code") return out("working", "GitHub accepts the client ID and secret.");
    if (r.status == 429 || r.status >= 500) return out("unknown", `GitHub couldn't check the app now (${r.status}).`);
    return out(
      "unknown",
      `GitHub answered the check with ${body.error ? `"${body.error}"` : `status ${r.status}`}.`,
      body.error_description ? [body.error_description] : []
    );
  },
  authorizeUrl: (origin) => `${githubWww(origin)}/login/oauth/authorize`,
  // read:org, only while a rule names a GitHub organization: their memberships, private ones too (an OAuth app's scope;
  // Erga's GitHub App ignores scopes: it needs the Members permission, and to be installed on the organization).
  authorize: ({ groups }) => ({ scope: groups ? "read:user read:org" : "read:user", allow_signup: "false" }),
  token: (origin, app, code, redirect, verifier) =>
    fetch(`${githubWww(origin)}/login/oauth/access_token`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", "User-Agent": "Erga" },
      body: JSON.stringify({ client_id: app.clientId, client_secret: app.secret, code, redirect_uri: redirect, code_verifier: verifier }),
    })
      .then((r) => r.json().catch(() => ({ error: "bad_response", error_description: `status ${r.status}` })) as Promise<unknown>)
      .then(
        (v) => (v && typeof v == "object" ? (v as Token) : { error: "bad_response" }),
        (e: Error) => ({ error: "unreachable", error_description: e.message })
      ),
  async who(origin, token, { groups }) {
    const api = githubApi(origin);
    const raw = await fetch(`${api}/user`, { headers: { Authorization: `Bearer ${token}`, ...GITHUB_HEADERS } })
      .then((r) => (r.ok ? r.json().catch(() => null) : null))
      .catch(() => null);
    const user = (raw && typeof raw == "object" ? raw : {}) as { login?: string; name?: string | null; id?: number };
    if (!user.login || typeof user.id != "number") return null;
    const login = user.login.toLowerCase();
    // No email: GitHub's profile email isn't one it vouches for. Its organizations, when a rule names any: asked now,
    // with their token. No answer: none, so a rule that needs one refuses them, and says why.
    const orgs = groups ? ((await memberships(api, token)) ?? []) : null;
    return {
      provider: "github",
      subject: String(user.id),
      handle: login,
      name: user.name?.trim() || null,
      emails: [],
      groups: orgs?.map((o) => groupOf("github_org", o)) ?? null,
      picture: githubAvatar(user.id),
    };
  },
  // A GitHub App's sign-in gives a refresh token (ghr_…: its tokens for a person end after 8 hours); an OAuth app's
  // token has no end, and is kept itself.
  kept: (t) => t.refresh_token || t.access_token || null,
  // GitHub trades a refresh token for a new pair, one time (bad_refresh_token: its no). Of an OAuth app's token it
  // says whether it still works (POST /applications/<client id>/token, as the app: 404 is its no): no longer once
  // the person, or GitHub, took it back. Then their organizations, with the token, when a rule names any: with no
  // answer there, the person's has none (a new refresh token is kept all the same).
  async renew(origin, app, kept, { groups }) {
    const api = githubApi(origin);
    const signal = AbortSignal.timeout(5000);
    const post = (url: string, body: unknown, headers: Record<string, string>) =>
      fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body), signal }).catch(
        () => null
      );
    let token = kept;
    let refresh: string | null = null;
    if (kept.startsWith("ghr_")) {
      const r = await post(
        `${githubWww(origin)}/login/oauth/access_token`,
        { client_id: app.clientId, client_secret: app.secret, grant_type: "refresh_token", refresh_token: kept },
        { Accept: "application/json", "User-Agent": "Erga" }
      );
      const said = ((await r?.json().catch(() => null)) ?? {}) as Token;
      if (said.error == "bad_refresh_token") return { is: "gone" };
      if (!r?.ok || !said.access_token || !said.refresh_token) return { is: "unknown" };
      token = said.access_token;
      refresh = said.refresh_token;
    } else {
      const r = await post(
        `${api}/applications/${app.clientId}/token`,
        { access_token: kept },
        { Authorization: `Basic ${btoa(`${app.clientId}:${app.secret}`)}`, ...GITHUB_HEADERS }
      );
      if (r?.status == 404) return { is: "gone" };
      if (r?.status != 200) return { is: "unknown" };
    }
    const orgs = groups ? await memberships(api, token) : [];
    if (!orgs) return refresh ? { is: "unknown", refresh } : { is: "unknown" };
    return { is: "good", refresh, ...(groups ? { groups: orgs.map((o) => groupOf("github_org", o)) } : {}) };
  },
  // GitHub's public users API (GET /users/<login>): asked as the sign-in app, so GitHub counts the lookups against the
  // app's 5,000 an hour, not the 60 an hour of the server's IP, which other Cloudflare Workers share.
  async lookup(origin, app, login) {
    const r = await fetch(`${githubApi(origin)}/users/${encodeURIComponent(login)}`, {
      headers: {
        ...GITHUB_HEADERS,
        ...(app?.clientId && app.secret ? { Authorization: `Basic ${btoa(`${app.clientId}:${app.secret}`)}` } : {}),
      },
    }).catch(() => null);
    if (r?.status == 404) return null;
    const body = r?.ok ? ((await r.json().catch(() => null)) as { id?: number; login?: string; type?: string } | null) : null;
    if (!body?.id || !body.login) {
      // One line in the server's log: never the login, nor the app's values.
      console.log(`GitHub's users lookup: ${r ? `status ${r.status}` : "no answer"}`);
      const reset = Number(r?.headers.get("x-ratelimit-reset"));
      if ((r?.status == 403 || r?.status == 429) && r.headers.get("x-ratelimit-remaining") == "0")
        throw new NotAllowed({
          message: reset
            ? `GitHub's rate limit stops this lookup until ${new Date(reset * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC: try again then.`
            : "GitHub's rate limit stops this lookup: try again in an hour.",
        });
      throw new NotAllowed({
        message: `GitHub didn't answer for "${login}" (${r ? `status ${r.status}` : "no answer"}): try again in a minute.`,
      });
    }
    if (body.type && body.type != "User")
      throw new NotAllowed({ message: `"${body.login}" is a GitHub ${body.type.toLowerCase()}, not a user's account.` });
    return { subject: String(body.id), handle: body.login };
  },
};

// ------------------------------------------------------------ Google

/** Google's sign-in endpoints, or a stand-in's under its origin (the tests'). */
const googleEndpoints = (origin: string | null) =>
  origin
    ? { authorize: `${origin}/o/oauth2/v2/auth`, token: `${origin}/token`, userinfo: `${origin}/v1/userinfo` }
    : {
        authorize: "https://accounts.google.com/o/oauth2/v2/auth",
        token: "https://oauth2.googleapis.com/token",
        userinfo: "https://openidconnect.googleapis.com/v1/userinfo",
      };

/** Google's token endpoint: a form (a sign-in's code, unless the body says another grant). */
const googleExchange = (origin: string | null, body: Record<string, string>, signal?: AbortSignal, f: typeof fetch = fetch) =>
  f(googleEndpoints(origin).token, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({ grant_type: "authorization_code", ...body }).toString(),
    signal,
  });

const google: OAuthProvider = {
  label: SIGN_IN_PROVIDERS.google.label,
  newApp: "https://console.cloud.google.com/apis/credentials",
  idEnv: "GOOGLE_CLIENT_ID",
  secretEnv: "GOOGLE_CLIENT_SECRET",
  clientId: /^[0-9]{4,30}-[a-z0-9]{8,64}\.apps\.googleusercontent\.com$/,
  clientIdShape: "a Google OAuth client ID: digits, a dash, letters and digits, then .apps.googleusercontent.com",
  clientIdLike: "1234…apps.googleusercontent.com",
  appWord: "client",
  noSecret: "Paste the client's secret too (on the client's page in Google Cloud Console).",
  setup: (o) => [
    `Open ${google.newApp}, in the Google Cloud project that should own the client. If Google asks, set up the OAuth consent screen first (External, the app name "${o.name}", your support email).`,
    `Click Create credentials, then OAuth client ID. Choose the application type Web application, and the name "${o.name}".`,
    `Under Authorized redirect URIs, add ${o.origin}${CALLBACK_PATH}. Click Create.`,
    `Copy the Client ID and the Client secret.`,
    `Paste both ${o.pagePlace}. They save by themselves: Erga checks them with Google before it uses them.`,
  ],
  // Google answers invalid_client for a client ID it doesn't know ("The OAuth client was not found.") or a wrong secret
  // ("Unauthorized"), and invalid_grant when the client ID and secret are right. The redirect URI is checked only
  // during a real sign-in.
  async check(v, o = {}) {
    const out = checked(Date.now());
    if (!v.clientId) return out("not_set_up", "No Google OAuth client: nobody can sign in with Google here.", ["No client ID."]);
    const r = await answerIn(o.timeoutMs, (signal) =>
      googleExchange(
        o.origin ?? null,
        {
          client_id: v.clientId,
          client_secret: v.secret,
          code: `erga-check-${crypto.randomUUID()}`,
          redirect_uri: `https://example.com${CALLBACK_PATH}`,
        },
        signal,
        o.fetch
      )
    );
    if (r instanceof Error) return out("unknown", `Couldn't reach Google to check the client (${r.message}).`);
    if (!r) return out("unknown", "Google didn't answer the check in time.");
    const body = (await r.json().catch(() => ({}))) as { error?: string; error_description?: string };
    if (body.error == "invalid_client") {
      if (/not found/i.test(body.error_description ?? ""))
        return out("misconfigured", "Google has no OAuth client with this client ID.", [
          `Google doesn't know the client ID ${v.clientId}: it is wrong, or its client was deleted.`,
        ]);
      return v.secret
        ? out("misconfigured", "The client secret is wrong.", [
            "Google refused the client secret for this client ID. Add a new secret on the client's page in Google Cloud Console.",
          ])
        : out("misconfigured", "The client has no secret here.", ["The client ID is right, but there is no client secret."]);
    }
    if (body.error == "invalid_grant") return out("working", "Google accepts the client ID and secret.");
    if (r.status == 429 || r.status >= 500) return out("unknown", `Google couldn't check the client now (${r.status}).`);
    return out(
      "unknown",
      `Google answered the check with ${body.error ? `"${body.error}"` : `status ${r.status}`}.`,
      body.error_description ? [body.error_description] : []
    );
  },
  authorizeUrl: (origin) => googleEndpoints(origin).authorize,
  // Google gives a refresh token with access_type=offline, at a person's first consent only: so the one more sign-in
  // that brings it goes through Google's consent page.
  authorize: ({ refresh }) => ({
    scope: "openid email profile",
    ...(refresh == null
      ? { prompt: "select_account" }
      : { prompt: "consent", access_type: "offline", ...(refresh ? { login_hint: refresh } : {}) }),
  }),
  token: (origin, app, code, redirect, verifier) =>
    googleExchange(origin, {
      client_id: app.clientId,
      client_secret: app.secret,
      code,
      redirect_uri: redirect,
      code_verifier: verifier,
    })
      .then((r) => r.json().catch(() => ({ error: "bad_response", error_description: `status ${r.status}` })) as Promise<unknown>)
      .then(
        (v) => (v && typeof v == "object" ? (v as Token) : { error: "bad_response" }),
        (e: Error) => ({ error: "unreachable", error_description: e.message })
      ),
  // OpenID Connect's claims: their sub, their email and whether Google verified it, their picture, and for a Google
  // Workspace account its organization (hd: its domain; a personal account has none).
  async who(origin, token) {
    type User = { sub?: string; email?: string; email_verified?: boolean | string; name?: string; hd?: string; picture?: string };
    const raw = await fetch(googleEndpoints(origin).userinfo, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    })
      .then((r) => (r.ok ? r.json().catch(() => null) : null))
      .catch(() => null);
    const user = (raw && typeof raw == "object" ? raw : {}) as User;
    if (!user.sub) return null;
    const email = user.email?.trim().toLowerCase() ?? "";
    const hd = user.hd?.trim().toLowerCase();
    return {
      provider: "google",
      subject: String(user.sub),
      handle: email || String(user.sub),
      name: user.name?.trim() || null,
      emails: email ? [{ email, verified: user.email_verified === true || user.email_verified === "true" }] : [],
      groups: hd ? [groupOf("workspace", hd)] : [],
      picture: googleAvatar(user.picture),
    };
  },
  kept: (t) => t.refresh_token || null,
  // Google's no (invalid_grant): the token ended, the person took Erga's access away, or "the user account may have
  // been deleted or disabled". The token is its person's by Google's own word: the answer's ID token is not read.
  renew: (origin, app, refresh) =>
    googleExchange(
      origin,
      { grant_type: "refresh_token", refresh_token: refresh, client_id: app.clientId, client_secret: app.secret },
      AbortSignal.timeout(5000)
    ).then(
      async (r) => refreshAnswer(r.status, (await r.json().catch(() => null)) as Record<string, unknown> | null),
      () => ({ is: "unknown" })
    ),
};

/** The OAuth providers, by id. */
export const PROVIDERS = { github, google } satisfies Record<string, OAuthProvider>;
export type Provider = keyof typeof PROVIDERS;
/** A provider by an id as given (a path, a form); null: none. */
export const providerOf = (id: unknown): Provider | null =>
  typeof id == "string" && Object.hasOwn(PROVIDERS, id) ? (id as Provider) : null;
