// An OIDC issuer beside GitHub and Google where anyone may come in (OIDC_PROVIDER: server/identity/mode.ts), through
// the gate (server/identity/mount.ts), against the test issuer itself (deploy/verify/idp.ts, the live checks' issuer):
// its button beside GitHub's, a sign-in from start to the gate's cookie, the issuer's own session (no page the second
// time), and its account chooser after a sign-out. A server without the setting has GitHub alone, as before.

import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import * as Effect from "effect/Effect";
import issuerWorker from "../../../deploy/verify/idp.ts";
import { Directory } from "../../../server/directory/index.ts";
import { respond, type Route, text } from "../../../server/http.ts";
import { Grants } from "../../../server/identity/grants.ts";
import { renewalOf, signInOf } from "../../../server/identity/mode.ts";
import { gated } from "../../../server/identity/mount.ts";
import { chooseSignIn, startIssuerSignIn, startSignIn } from "../../../server/identity/sign-in.ts";
import type { Platform } from "../../../server/platform";
import { memory } from "../../helpers/memory-sql.ts";

const ORIGIN = "https://erga.example";
const ISSUER = "https://issuer.example";
const none = { clientId: "", secret: "" };
const GITHUB_APP = { clientId: "Ov23liGoodApp00000001", secret: "a".repeat(40) };

let env: Parameters<typeof issuerWorker.fetch>[1];
const realFetch = globalThis.fetch;
/**
 * The issuer's refresh tokens (the test issuer gives none): the one that a sign-in's code gets (null: none), what the
 * issuer answers a question with one ("down": it does not answer), and the questions that it got, each one's form.
 */
const refresh = { given: null as string | null, answer: "good" as "good" | "gone" | "down", asked: [] as URLSearchParams[] };
beforeEach(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const key = { ...(await crypto.subtle.exportKey("jwk", pair.privateKey)), kid: "test" };
  env = {
    CLIENT: "erga",
    CLIENT_SECRET: "client-secret",
    REDIRECT: `${ORIGIN}/_edge/callback`,
    PASSWORD: "pw",
    KEY: "code-key",
    SIGNING_KEY: JSON.stringify(key),
  };
  Object.assign(refresh, { given: null, answer: "good", asked: [] });
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    if (!request.url.startsWith(ISSUER)) return realFetch(input, init);
    if (request.url != `${ISSUER}/token`) return issuerWorker.fetch(request, env);
    const form = new URLSearchParams(await request.clone().text());
    if (form.get("grant_type") == "refresh_token") {
      refresh.asked.push(form);
      if (refresh.answer == "down") return new Response("busy", { status: 503 });
      if (refresh.answer == "gone") return Response.json({ error: "invalid_grant" }, { status: 400 });
      return Response.json({ access_token: "at", token_type: "Bearer", refresh_token: `${form.get("refresh_token")}+` });
    }
    const answer = await issuerWorker.fetch(request, env);
    if (!answer.ok || !refresh.given) return answer;
    return Response.json({ ...((await answer.json()) as object), refresh_token: refresh.given });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  setSystemTime();
});

const SETTING = JSON.stringify({
  label: "Test issuer",
  oidc: { issuer: ISSUER, authorize: `${ISSUER}/authorize`, token: `${ISSUER}/token`, client: "erga" },
});

/** A server where anyone may come in, with GitHub's app and (`oidc`) the test issuer beside it; ada has an account at the issuer. */
async function server(oidc = SETTING) {
  const m = new Map<string, unknown>();
  const own = {
    get: async (k: string) => m.get(k),
    put: async (k: string, v: unknown) => void m.set(k, v),
    delete: async (k: string) => void m.delete(k),
  };
  const signIn = signInOf({
    sso: "",
    ssoSecret: "",
    oidc,
    oidcSecret: "client-secret",
    apps: { github: GITHUB_APP, google: none },
    origins: { github: null, google: null },
  });
  // (The directory, as the Worker makes it: with the issuer to ask of a person who is away, worker/d1.ts.)
  const sql = memory();
  const renewal = renewalOf(signIn);
  const directory = new Directory(sql, {
    admins: ["koomen"],
    providers: ["github", "google", "oidc"],
    ...(renewal ? { renewal: { ...renewal, secret: "secrets-key" } } : {}),
  });
  await directory.identities.createAccount(
    "ada",
    { provider: "oidc", subject: "sub-ada", handle: "ada@example.com", name: "Ada", emails: [] },
    { role: "user" }
  );
  return {
    secret: "session-secret",
    dev: () => false,
    own,
    sql,
    directory,
    grants: new Grants(sql, directory),
    signIn: { ...signIn, devLogin: null, encryptionKey: "secrets-key" },
    deploy: { version: null, domains: [], app: null },
    pagesDomain: () => "pages.example",
  } as unknown as Platform;
}

const ROUTES: Record<string, Route> = {
  "/auth/oidc": startIssuerSignIn,
  "/auth/github": startSignIn("github"),
  "/auth/sign-in": chooseSignIn,
};
const visit = (platform: Platform, at: string, cookie = "") =>
  gated(platform, new Request(at.startsWith("/") ? ORIGIN + at : at, { headers: cookie ? { cookie } : {} }), (r) =>
    respond(ROUTES[new URL(r.url).pathname] ?? Effect.succeed(text("the app")), r, platform)
  );
const cookiesOf = (r: Response) => r.headers.getSetCookie().map((c) => c.split(";")[0].trim());

/** A browser, with one jar for the server and one for the issuer. */
function browser(platform: Platform) {
  const jar = new Map<string, string>(),
    at = new Map<string, string>();
  const keep = (into: Map<string, string>, r: Response) => {
    for (const c of cookiesOf(r)) {
      const [k, ...v] = c.split("=");
      if (v.join("=")) into.set(k, v.join("="));
      else into.delete(k);
    }
  };
  const line = (m: Map<string, string>) => [...m].map(([k, v]) => `${k}=${v}`).join("; ");
  return {
    jar,
    /** Follows redirects from `path` on the server and the issuer, posting the form as `who` when the issuer shows it. */
    async go(path: string, who?: string): Promise<{ last: Response; form: boolean }> {
      let url = ORIGIN + path,
        form = false;
      for (let i = 0; i < 10; i++) {
        let r: Response;
        if (url.startsWith(ISSUER)) {
          r = await issuerWorker.fetch(new Request(url, { headers: { cookie: line(at) } }), env);
          if (r.status == 200 && (await r.clone().text()).includes("Choose an account")) {
            form = true;
            if (!who) return { last: r, form };
            r = await issuerWorker.fetch(
              new Request(url, { method: "POST", headers: { cookie: line(at) }, body: new URLSearchParams({ who, pass: "pw" }) }),
              env
            );
          }
          keep(at, r);
        } else {
          r = await visit(platform, url, line(jar));
          keep(jar, r);
        }
        const to = r.status == 302 || r.status == 303 ? r.headers.get("location") : null;
        if (!to) return { last: r, form };
        url = new URL(to, url).toString();
      }
      throw new Error("too many redirects");
    },
  };
}

test("the issuer is one more button beside GitHub's; without the setting, GitHub alone, as before", async () => {
  const page = await (await respond(chooseSignIn, new Request(`${ORIGIN}/auth/sign-in?next=/documents`), await server())).text();
  expect(page).toContain('href="/auth/github?next=%2Fdocuments"');
  expect(page).toContain('href="/auth/oidc?next=%2Fdocuments"');
  expect(page).toContain("Continue with Test issuer");
  const plain = await server("");
  expect((await respond(chooseSignIn, new Request(`${ORIGIN}/auth/sign-in`), plain)).headers.get("location")).toBe("/auth/github?next=%2F");
  expect((await respond(startIssuerSignIn, new Request(`${ORIGIN}/auth/oidc`), plain)).status).toBe(404);
});

test("a sign-in at the issuer ends signed in; the issuer remembers them, and asks which account after a sign-out", async () => {
  const platform = await server();
  const b = browser(platform);
  const first = await b.go("/auth/oidc?next=/documents", "ada");
  expect([first.form, first.last.status, first.last.headers.get("location") ?? (await first.last.text())]).toEqual([true, 200, "the app"]);
  expect([...b.jar.keys()]).toContain("__Host-erga");
  // Signed in at the issuer already: no page there.
  b.jar.clear();
  const again = await b.go("/auth/oidc?next=/documents");
  expect([again.form, await again.last.text()]).toEqual([false, "the app"]);
  // After a sign-out (the gate's cookie that says so), the issuer shows its chooser.
  b.jar.clear();
  b.jar.set("__Host-out", "1");
  const chooser = await b.go("/auth/oidc?next=/documents");
  expect(chooser.form).toBe(true);
});

test("with the re-check on, the sign-in's refresh token is kept, and Erga asks the issuer of a person who is away: their agent goes on", async () => {
  const platform = await server();
  const { directory, grants } = platform;
  const sql = (platform as unknown as { sql: ReturnType<typeof memory> }).sql;
  const kept = async () =>
    (await sql.all<{ refresh: string | null }>("SELECT refresh FROM sign_in_tokens WHERE subject = 'sub-ada'"))[0]?.refresh ?? null;
  const HOUR = 3_600_000;
  const start = Date.now();
  // The re-check is off: a sign-in's refresh token is not kept.
  refresh.given = "rt-ada";
  await browser(platform).go("/auth/oidc?next=/documents", "ada");
  expect(await kept()).toBeNull();
  // On, every 8 hours: the next sign-in's token is kept, encrypted.
  await directory.config.set({ login: "koomen", admin: true }, "sign_in_recheck_hours", 8);
  // (A token that nothing renewed for longer than a sign-in lasts goes with the next sign-in; a younger one stays.)
  for (const [subject, days] of [
    ["sub-old", 46],
    ["sub-young", 44],
  ] as const)
    await sql.run(
      "INSERT INTO sign_in_tokens (provider, subject, refresh, at) VALUES ('oidc', ?1, 'x', ?2)",
      subject,
      start - days * 24 * HOUR
    );
  await browser(platform).go("/auth/oidc?next=/documents", "ada");
  expect((await sql.all<{ subject: string }>("SELECT subject FROM sign_in_tokens ORDER BY subject")).map((r) => r.subject)).toEqual([
    "sub-ada",
    "sub-young",
  ]);
  expect(await kept()).toBeTruthy();
  expect(await kept()).not.toContain("rt-ada");
  const grant = await grants.make({ login: "ada", provider: "oidc", subject: "sub-ada" }, "Claude Code", { scope: "documents" });
  const agent = () => grants.live("ada", grant.id);
  // Ada goes away. Before half of the 8 hours, nobody is asked.
  setSystemTime(new Date(start + 3 * HOUR));
  expect([await agent(), refresh.asked.length]).toEqual([true, 0]);
  // From half on, her agent's next request asks the issuer, one time, as this client and with her token.
  setSystemTime(new Date(start + 4 * HOUR + 1000));
  expect([await agent(), await agent(), refresh.asked.length]).toEqual([true, true, 1]);
  expect(Object.fromEntries(refresh.asked[0])).toEqual({
    grant_type: "refresh_token",
    refresh_token: "rt-ada",
    client_id: "erga",
    client_secret: "client-secret",
  });
  // Four days later she has loaded no page, and her agent still works: the issuer said yes again, to its new token.
  setSystemTime(new Date(start + 100 * HOUR));
  expect([await agent(), refresh.asked.length, refresh.asked[1]?.get("refresh_token")]).toEqual([true, 2, "rt-ada+"]);
  // The issuer does not answer: her check is as it was, and the token stays. At 8 hours her agent stops.
  refresh.answer = "down";
  setSystemTime(new Date(start + 105 * HOUR));
  expect([await agent(), refresh.asked.length, !!(await kept())]).toEqual([true, 3, true]);
  setSystemTime(new Date(start + 108 * HOUR + 1000));
  expect([await agent(), refresh.asked.length]).toEqual([false, 4]);
  // It answers again: her agent works again, by itself.
  refresh.answer = "good";
  setSystemTime(new Date(start + 109 * HOUR));
  expect([await agent(), refresh.asked.length]).toEqual([true, 5]);
  // The issuer refuses her token (she is disabled there): the token is dropped, and her agent stops at 8 hours.
  refresh.answer = "gone";
  setSystemTime(new Date(start + 114 * HOUR));
  expect([await agent(), refresh.asked.length, await kept()]).toEqual([true, 6, null]);
  setSystemTime(new Date(start + 117 * HOUR + 1000));
  expect([await agent(), refresh.asked.length]).toEqual([false, 6]);
});
