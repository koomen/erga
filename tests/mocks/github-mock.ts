// A pretend GitHub, for the tests and local development: the parts of github.com and api.github.com that sign-in
// with GitHub touches (server/identity/sign-in.ts, providers.ts). One origin, the dev server's, under /__github:
//
//   GET  /login/oauth/authorize              GitHub's sign-in page: Authorize goes back to the app's callback with a code
//   POST /login/oauth/access_token           the code for the person's token (the app's client id and secret checked);
//                                            with state.expiring, as a GitHub App whose tokens end: a refresh token
//                                            (ghr_…) comes too, and trades for a new pair, one time
//   POST /settings/apps/new                  a new GitHub App from a manifest (a new server's setup page): Create goes
//                                            back to the manifest's redirect_url with a code
//   GET  /<owner>/<name>.git/info/refs       git's list of a repository's refs, for the About page's release
//                                            (server/admin/about.ts): the same for each repository, REFS below
//   /api/...                                 api.github.com: a person's profile (/users/<login>), the person (/user),
//                                            their organizations (/user/memberships/orgs), the values of the app
//                                            that a manifest made (/app-manifests/<code>/conversions): the one app's,
//                                            and whether a token still works (/applications/<client id>/token, as
//                                            the app)
//
// Everything it was asked is in `state`, which the tests read.

import { esc } from "../../shared/html.ts";

/** The id the pretend GitHub gives a login (/users/<login>): the same each time. */
export const mockGithubId = (login: string) =>
  1_000_000 + [...login.toLowerCase()].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 1_000_000, 7);

/** The OAuth app that signs people in: its name, and its client id and secret. */
export interface MockGithubApp {
  slug: string;
  clientId: string;
  clientSecret: string;
}
export interface MockGithubOptions {
  app: MockGithubApp;
  /** This pretend GitHub's origin and base path (the dev server's, /__github). */
  origin: string;
  base?: string;
  /** The app's callback URL: sign-in comes back to it (GitHub accepts no other redirect). */
  callback: string;
  /** Who uses the browser (their GitHub login), and the organizations they are in. */
  user?: string;
  orgs?: string[];
}
export interface MockGithubState {
  /** The tokens minted for people (with the refresh token that came with one, of a GitHub App whose tokens end). */
  tokens: { token: string; kind: "user"; login?: string; refresh?: string }[];
  /** A GitHub App whose tokens for a person end: each comes with a refresh token. */
  expiring: boolean;
  /** The organizations the person is in. */
  orgs: string[];
  /** The organizations do not answer (503). */
  orgsDown: boolean;
  /** Each token that the app asked about, or asked with: a refresh token's trade, a token's check. */
  renewals: string[];
  /** Takes back every token of a person: they revoked the app, or GitHub suspended them. */
  revoke(login: string): void;
}

/** Each repository's refs: main at commit 333…, the release v0.1.0 (a tag with a message) at 111… and v0.2.0 at 222…. */
const REFS = [
  "001e# service=git-upload-pack",
  `0000015b${"3".repeat(40)} HEAD\0multi_ack side-band-64k`,
  `003d${"3".repeat(40)} refs/heads/main`,
  `003e${"a".repeat(40)} refs/tags/v0.1.0`,
  `0041${"1".repeat(40)} refs/tags/v0.1.0^{}`,
  `003e${"2".repeat(40)} refs/tags/v0.2.0`,
  "0000",
].join("\n");

/** When the pretend GitHub's rate limit resets (x-ratelimit-reset, in seconds): 2030-01-01 12:34 UTC. */
const RESET = Date.UTC(2030, 0, 1, 12, 34) / 1000;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const html = (body: string, status = 200) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><title>Pretend GitHub</title><style>body{font:15px system-ui;max-width:560px;margin:40px auto;padding:0 16px}.btn{display:inline-block;padding:8px 14px;border:1px solid #888;border-radius:8px;background:#fff;color:#000;text-decoration:none;cursor:pointer}h1{font-size:20px}</style>${body}`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );

export function mockGithub(opts: MockGithubOptions) {
  const base = opts.base ?? "/__github";
  const user = opts.user ?? "ada";
  /**
   * The app's callback: as given, or, when it shares this pretend GitHub's origin (local development: both on the dev
   * server), on the origin the request came to (localhost or 127.0.0.1, as the browser has it, so the cookies match).
   */
  const callbackFor = (url: URL) =>
    new URL(opts.callback).origin == opts.origin ? new URL(new URL(opts.callback).pathname, url.origin) : new URL(opts.callback);
  const callbackOk = (given: string, url: URL) => {
    try {
      const g = new URL(given),
        c = callbackFor(url);
      return g.pathname == c.pathname && (g.origin == c.origin || g.origin == new URL(opts.callback).origin);
    } catch {
      return false;
    }
  };
  let nextId = 1000;
  const state: MockGithubState = {
    tokens: [],
    expiring: false,
    orgs: opts.orgs ?? [],
    orgsDown: false,
    renewals: [],
    revoke: (login) => {
      state.tokens = state.tokens.filter((t) => t.login != login);
    },
  };
  /** A new token for a person; with state.expiring, its refresh token too. */
  const mint = (login: string) => {
    const n = ++nextId;
    const made = {
      token: `ghu_mock_${login}_${n}`,
      kind: "user" as const,
      login,
      ...(state.expiring ? { refresh: `ghr_mock_${login}_${n}` } : {}),
    };
    state.tokens.push(made);
    return {
      access_token: made.token,
      token_type: "bearer",
      scope: "",
      ...(made.refresh ? { expires_in: 28800, refresh_token: made.refresh, refresh_token_expires_in: 15897600 } : {}),
    };
  };
  const codes = new Map<string, string>();
  const tokenOf = (request: Request) => /^(?:Bearer|token)\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1] ?? null;
  const userToken = (request: Request) => {
    const t = tokenOf(request);
    return state.tokens.find((x) => x.token == t) ?? null;
  };

  async function handle(request: Request): Promise<Response | null> {
    let m: RegExpExecArray | null;
    const url = new URL(request.url);
    if (!url.pathname.startsWith(`${base}/`)) return null;
    const path = url.pathname.slice(base.length);

    // ---- github.com: sign-in
    if (path == "/login/oauth/authorize" && request.method == "GET") {
      const back = url.searchParams.get("redirect_uri") ?? "";
      if (!callbackOk(back, url))
        return html(`<h1>Pretend GitHub</h1><p>The redirect_uri ${esc(back)} isn't the app's callback (${esc(opts.callback)}).</p>`, 400);
      const code = `code-${user}-${crypto.randomUUID().slice(0, 8)}`;
      codes.set(code, user);
      const yes = new URL(back);
      yes.searchParams.set("code", code);
      yes.searchParams.set("state", url.searchParams.get("state") ?? "");
      const no = new URL(back);
      no.searchParams.set("error", "access_denied");
      no.searchParams.set("state", url.searchParams.get("state") ?? "");
      return html(
        `<h1>Pretend GitHub</h1><p>Authorize <b>${esc(opts.app.slug)}</b> as <b>${esc(user)}</b>?</p><p><a class="btn" id="authorize" href="${esc(yes.toString())}">Authorize</a> <a class="btn" href="${esc(no.toString())}">Cancel</a></p>`
      );
    }
    if (path == "/login/oauth/access_token" && request.method == "POST") {
      type Asked = { client_id?: string; client_secret?: string; code?: string; grant_type?: string; refresh_token?: string };
      const b = (await request.json().catch(() => ({}))) as Asked;
      if (b.grant_type == "refresh_token") state.renewals.push(b.refresh_token ?? "");
      if (b.client_id != opts.app.clientId) return json({ error: "Not Found" }, 404);
      if (b.client_secret != opts.app.clientSecret)
        return json({
          error: "incorrect_client_credentials",
          error_description: "The client_id and/or client_secret passed are incorrect.",
        });
      // A refresh token trades for a new pair one time: it and its token work no more.
      if (b.grant_type == "refresh_token") {
        const old = state.tokens.find((t) => t.refresh && t.refresh == b.refresh_token);
        if (!old) return json({ error: "bad_refresh_token", error_description: "The refresh token passed is incorrect or expired." });
        state.tokens = state.tokens.filter((t) => t != old);
        return json(mint(old.login!));
      }
      const login = b.code ? codes.get(b.code) : undefined;
      if (!login) return json({ error: "bad_verification_code", error_description: "The code passed is incorrect or expired." });
      codes.delete(b.code!);
      return json(mint(login));
    }

    // ---- github.com: a new GitHub App from a manifest
    if (path == "/settings/apps/new" && request.method == "POST") {
      const manifest = JSON.parse(String((await request.formData()).get("manifest") ?? "{}")) as { name?: string; redirect_url?: string };
      const code = `manifest-${crypto.randomUUID().slice(0, 8)}`;
      codes.set(code, "manifest");
      const yes = new URL(manifest.redirect_url ?? "", url);
      yes.searchParams.set("code", code);
      yes.searchParams.set("state", url.searchParams.get("state") ?? "");
      return html(
        `<h1>Pretend GitHub</h1><p>Create the GitHub App <b>${esc(manifest.name ?? "")}</b>?</p><p><a class="btn" id="create" href="${esc(yes.toString())}">Create GitHub App</a></p>`
      );
    }

    // ---- github.com: a repository's refs, as git reads them
    if (/^\/[^/]+\/[^/]+\.git\/info\/refs$/.test(path) && request.method == "GET") return new Response(REFS);

    // ---- api.github.com
    if (!path.startsWith("/api/")) return json({ message: "Not Found" }, 404);
    const p = path.slice(4);
    // A person's public profile, for a GitHub account's access rule: every login is a person (its id a number made from
    // the login, the same each time), but no-such-* ones, which GitHub doesn't know. A rate-limited-* one answers as
    // GitHub does when a server's IP used up its 60 lookups an hour, unless the app's client id and secret come with it.
    if ((m = /^\/users\/([^/]+)$/.exec(p)) && request.method == "GET") {
      const login = decodeURIComponent(m[1]);
      if (login.toLowerCase().startsWith("no-such-")) return json({ message: "Not Found" }, 404);
      const asApp = request.headers.get("authorization") == `Basic ${btoa(`${opts.app.clientId}:${opts.app.clientSecret}`)}`;
      if (login.toLowerCase().startsWith("rate-limited-") && !asApp)
        return Response.json(
          { message: "API rate limit exceeded for 203.0.113.7." },
          { status: 403, headers: { "x-ratelimit-limit": "60", "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(RESET) } }
        );
      return json({ login, id: mockGithubId(login), type: "User" });
    }
    // The app that a manifest made: the one app that this GitHub knows, for a code that it gave, one time.
    if ((m = /^\/app-manifests\/([^/]+)\/conversions$/.exec(p)) && request.method == "POST") {
      if (codes.get(m[1]) != "manifest") return json({ message: "Not Found" }, 404);
      codes.delete(m[1]);
      return json({ slug: opts.app.slug, client_id: opts.app.clientId, client_secret: opts.app.clientSecret }, 201);
    }
    // Whether a token still works, asked as the app: 404 for one that does not.
    if ((m = /^\/applications\/([^/]+)\/token$/.exec(p)) && request.method == "POST") {
      const asked = ((await request.json().catch(() => ({}))) as { access_token?: string }).access_token ?? "";
      state.renewals.push(asked);
      if (request.headers.get("authorization") != `Basic ${btoa(`${opts.app.clientId}:${opts.app.clientSecret}`)}`)
        return json({ message: "Bad credentials" }, 401);
      const found = m[1] == opts.app.clientId ? state.tokens.find((t) => t.token == asked) : undefined;
      return found ? json({ token: found.token, user: { login: found.login } }) : json({ message: "Not Found" }, 404);
    }
    const me = userToken(request);
    if (!me) return json({ message: "Bad credentials" }, 401);
    if (p == "/user" && request.method == "GET")
      return json({ login: me.login, name: me.login == "ada" ? "Ada Lovelace" : me.login, id: 101 });
    // Their organizations: the ones the person is in (opts.orgs), active; one more where their invitation still waits.
    if (p.startsWith("/user/memberships/orgs") && request.method == "GET" && state.orgsDown)
      return json({ message: "Service Unavailable" }, 503);
    if (p.startsWith("/user/memberships/orgs") && request.method == "GET")
      return json([
        ...state.orgs.map((o) => ({ state: "active", role: "member", organization: { login: o } })),
        { state: "pending", role: "member", organization: { login: "invited-org" } },
      ]);
    return json({ message: "Not Found" }, 404);
  }

  return { fetch: handle, state, user, app: opts.app };
}
