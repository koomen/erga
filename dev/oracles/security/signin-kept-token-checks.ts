// The kept-token laws of `security.sign-in-and-providers`: what a sign-in asks a provider for, what is kept of its
// answer, and what the provider answers about a kept token later (the silent re-check: server/directory/recheck.ts).
// Pure helper module (no defineOracle), imported only by `dev/oracles/security/security-signin-providers.oracle.test.ts`.
// Each check sets globalThis.fetch: the caller puts the real one back.

import type { Directory } from "../../../server/directory/index.ts";
import { type AppValues, memberships, PROVIDERS } from "../../../server/identity/providers.ts";
import { renewals } from "../../../server/identity/sign-in.ts";
import type { Platform } from "../../../server/platform.ts";

/** Google: the sign-in's question, each answer to a refresh token, and the code's trade. */
export async function googleRefreshOk(ggApp: AppValues, ORIGIN: string): Promise<boolean> {
  let ok = true;
  // What the sign-in asks Google: a refresh token, through its consent page, only in the one more sign-in
  // that brings it. GitHub is asked the same either way.
  const asks = (refresh: string | null) => JSON.stringify(PROVIDERS.google.authorize({ groups: false, refresh }));
  const consent = { scope: "openid email profile", prompt: "consent", access_type: "offline" };
  const gh = PROVIDERS.github.authorize({ groups: false, refresh: "a@example.com" });
  ok =
    ok &&
    asks(null) === JSON.stringify({ scope: "openid email profile", prompt: "select_account" }) &&
    asks("a@example.com") === JSON.stringify({ ...consent, login_hint: "a@example.com" }) &&
    asks("") === JSON.stringify(consent) &&
    JSON.stringify(gh) === JSON.stringify({ scope: "read:user", allow_signup: "false" });
  // The question of a refresh token, and each answer: only Google's own no is one.
  const sent: { url: string; method: string; form: URLSearchParams }[] = [];
  const renewed = async (answer: Response | Error) => {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      sent.push({ url: String(url), method: init?.method ?? "", form: new URLSearchParams(String(init?.body)) });
      if (answer instanceof Error) throw answer;
      return answer;
    }) as unknown as typeof fetch;
    return JSON.stringify(await PROVIDERS.google.renew("https://gg.test", ggApp, "rt-1", { groups: true }));
  };
  const answered = (status: number, body: unknown) =>
    renewed(new Response(typeof body == "string" ? body : JSON.stringify(body), { status }));
  const good = JSON.stringify({ is: "good", refresh: null });
  const unknown = JSON.stringify({ is: "unknown" });
  ok =
    ok &&
    (await answered(200, { access_token: "at", id_token: "unused" })) === good &&
    (await answered(200, { access_token: "at", refresh_token: "rt-2" })) === JSON.stringify({ is: "good", refresh: "rt-2" }) &&
    (await answered(400, { error: "invalid_grant" })) === JSON.stringify({ is: "gone" }) &&
    (await answered(401, { error: "invalid_client" })) === unknown &&
    (await answered(401, { error: "invalid_grant" })) === unknown &&
    (await answered(200, { error: "invalid_grant" })) === unknown &&
    (await answered(200, {})) === unknown &&
    (await answered(503, "busy")) === unknown &&
    (await answered(302, { access_token: "at" })) === unknown &&
    (await renewed(new Error("down"))) === unknown &&
    sent.length === 10 &&
    sent.every(
      (r) =>
        r.url === "https://gg.test/token" &&
        r.method === "POST" &&
        [...r.form.keys()].sort().join() === "client_id,client_secret,grant_type,refresh_token" &&
        r.form.get("grant_type") === "refresh_token" &&
        r.form.get("refresh_token") === "rt-1" &&
        r.form.get("client_id") === ggApp.clientId &&
        r.form.get("client_secret") === "sec"
    );
  // A sign-in's code is still traded as a code, and its answer's refresh token comes through.
  sent.length = 0;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    sent.push({ url: String(url), method: init?.method ?? "", form: new URLSearchParams(String(init?.body)) });
    return Response.json({ access_token: "at", refresh_token: "rt-1" });
  }) as unknown as typeof fetch;
  const tok = await PROVIDERS.google.token("https://gg.test", ggApp, "c", `${ORIGIN}/cb`, "v");
  ok = ok && tok.refresh_token === "rt-1" && sent.length === 1 && sent[0]!.form.get("grant_type") === "authorization_code";
  return ok;
}

/** GitHub: what is kept, each answer about it, and the question as the Worker gives it to the directory. */
export async function githubKeptOk(ghApp: AppValues, platform: Platform, dir: Directory): Promise<boolean> {
  // What is kept of a sign-in's token answer: Google's refresh token; GitHub's too (a GitHub App's), else
  // GitHub's token itself.
  const j = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
  let ok =
    PROVIDERS.google.kept({ access_token: "a" }) === null &&
    PROVIDERS.google.kept({ access_token: "a", refresh_token: "r" }) === "r" &&
    PROVIDERS.github.kept({ access_token: "a" }) === "a" &&
    PROVIDERS.github.kept({ access_token: "a", refresh_token: "ghr_r" }) === "ghr_r" &&
    PROVIDERS.github.kept({ error: "bad_verification_code" }) === null;
  // What GitHub is asked about a kept token, and each answer. `first`: its answer about the token;
  // `orgs`: its answer about the person's organizations.
  const sent: { url: string; method: string; auth: string | null; body: string; kind: string }[] = [];
  const asked = async (kept: string, groups: boolean, first: Response | Error, orgs?: Response) => {
    sent.length = 0;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const head = new Headers(init?.headers);
      const kind = `${head.get("accept")} ${head.get("content-type")} ${head.get("user-agent")}`;
      sent.push({ url: String(url), method: init?.method ?? "GET", auth: head.get("authorization"), body: String(init?.body ?? ""), kind });
      if (String(url).includes("/user/memberships/orgs")) return orgs ?? j(500, {});
      if (first instanceof Error) throw first;
      return first;
    }) as unknown as typeof fetch;
    return JSON.stringify(await PROVIDERS.github.renew("https://gh.test", ghApp, kept, { groups }));
  };
  const members = () =>
    j(200, [
      { state: "active", organization: { login: "Acme" } },
      { state: "pending", organization: { login: "soon" } },
    ]);
  const unknown = JSON.stringify({ is: "unknown" });
  const gone = JSON.stringify({ is: "gone" });
  // An OAuth app's token: GitHub says whether it still works, asked as the app. Only its 404 is a no.
  ok = ok && (await asked("gho_1", false, j(200, { token: "gho_1" }))) === JSON.stringify({ is: "good", refresh: null });
  ok =
    ok &&
    sent.length === 1 &&
    sent[0]!.url === `https://gh.test/api/applications/${ghApp.clientId}/token` &&
    sent[0]!.method === "POST" &&
    sent[0]!.auth === `Basic ${btoa(`${ghApp.clientId}:${ghApp.secret}`)}` &&
    sent[0]!.kind === "application/vnd.github+json application/json Erga" &&
    sent[0]!.body === JSON.stringify({ access_token: "gho_1" });
  ok = ok && (await asked("gho_1", true, j(404, { message: "Not Found" }), members())) === gone && sent.length === 1;
  for (const status of [201, 302, 401, 403, 422, 500])
    ok = ok && (await asked("gho_1", true, j(status, {}), members())) === unknown && sent.length === 1;
  ok = ok && (await asked("gho_1", true, new Error("down"), members())) === unknown && sent.length === 1;
  // With a rule that reads them: the person's organizations now, read with the token. No answer there is
  // no answer at all.
  ok =
    ok &&
    (await asked("gho_1", true, j(200, {}), members())) === JSON.stringify({ is: "good", refresh: null, groups: ["github_org:acme"] }) &&
    sent.length === 2 &&
    sent[1]!.url.startsWith("https://gh.test/api/user/memberships/orgs") &&
    sent[1]!.auth === "Bearer gho_1";
  ok = ok && (await asked("gho_1", true, j(200, {}), j(200, []))) === JSON.stringify({ is: "good", refresh: null, groups: [] });
  ok = ok && (await asked("gho_1", true, j(200, {}), j(503, "busy"))) === unknown;
  // A GitHub App's refresh token: GitHub trades it for a new pair. Only its bad_refresh_token is a no.
  const pair = { access_token: "ghu_2", refresh_token: "ghr_2" };
  ok = ok && (await asked("ghr_1", false, j(200, pair))) === JSON.stringify({ is: "good", refresh: "ghr_2" });
  ok =
    ok &&
    sent.length === 1 &&
    sent[0]!.url === "https://gh.test/login/oauth/access_token" &&
    sent[0]!.method === "POST" &&
    sent[0]!.auth === null &&
    sent[0]!.kind === "application/json application/json Erga" &&
    sent[0]!.body ===
      JSON.stringify({
        client_id: ghApp.clientId,
        client_secret: ghApp.secret,
        grant_type: "refresh_token",
        refresh_token: "ghr_1",
      });
  ok = ok && (await asked("ghr_1", true, j(200, { error: "bad_refresh_token" }), members())) === gone && sent.length === 1;
  const nothing = [
    j(200, { error: "incorrect_client_credentials" }),
    j(200, { access_token: "ghu_2" }),
    j(200, { refresh_token: "ghr_2" }),
    j(503, pair),
    new Response("<html>", { status: 200 }),
    new Error("down"),
  ];
  for (const said of nothing) ok = ok && (await asked("ghr_1", true, said, members())) === unknown && sent.length === 1;
  ok =
    ok &&
    (await asked("ghr_1", true, j(200, pair), members())) ===
      JSON.stringify({ is: "good", refresh: "ghr_2", groups: ["github_org:acme"] }) &&
    sent[1]!.auth === "Bearer ghu_2";
  // (The new refresh token is kept all the same: the old one works no more.)
  ok = ok && (await asked("ghr_1", true, j(200, pair), j(503, "busy"))) === JSON.stringify({ is: "unknown", refresh: "ghr_2" });
  // At a sign-in, organizations that do not answer are none.
  globalThis.fetch = (async (url: unknown) =>
    String(url).endsWith("/user") ? j(200, { id: 77, login: "Ada" }) : j(503, "busy")) as unknown as typeof fetch;
  const who = await PROVIDERS.github.who("https://gh.test", "tok", { groups: true });
  ok = ok && (await memberships("https://gh.test/api", "tok")) === null && JSON.stringify(who?.groups) === "[]";
  // The silent re-check's question, as the Worker gives it to the directory: asked as the app in use, for
  // the person's organizations only while a rule reads them, and of nobody while the server has no app.
  const apps = { github: { ...ghApp }, google: { clientId: "", secret: "" } };
  const mode = { mode: "oauth", apps, origins: { github: "https://gh.test", google: null }, issuer: null, devLogin: null };
  const none = new Map<string, unknown>();
  const server = {
    ...platform,
    signIn: mode,
    own: { ...platform.own, get: async (k: string) => none.get(k) },
  } as unknown as Platform;
  const ask = renewals(mode as never, () => server);
  const about = async (first: Response) => {
    sent.length = 0;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      sent.push({ url: String(url), method: init?.method ?? "GET", auth: null, body: String(init?.body ?? ""), kind: "" });
      return String(url).includes("/user/memberships/orgs") ? members() : first;
    }) as unknown as typeof fetch;
    return JSON.stringify(await ask.github!({ refresh: "gho_1", sub: "5" }));
  };
  // (Each provider where anyone may come in; none of them where a gate in front signs people in.)
  ok = ok && Object.keys(ask).sort().join() === "github,google";
  ok = ok && Object.keys(renewals({ mode: "gate", at: "alb" } as never, () => server)).length === 0;
  ok = ok && (await about(j(200, {}))) === JSON.stringify({ is: "good", refresh: null }) && sent.length === 1;
  ok = ok && sent[0]!.url === `https://gh.test/api/applications/${ghApp.clientId}/token`;
  await dir.rules.add({ login: "koomen", admin: true }, { kind: "github_org", value: "acme" });
  ok = ok && (await about(j(200, {}))) === JSON.stringify({ is: "good", refresh: null, groups: ["github_org:acme"] });
  apps.github.secret = "";
  ok = ok && (await about(j(200, {}))) === unknown && sent.length === 0;
  apps.github = { clientId: "", secret: "sec" };
  ok = ok && (await about(j(200, {}))) === unknown && sent.length === 0;
  return ok;
}
