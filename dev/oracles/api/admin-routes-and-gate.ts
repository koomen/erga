// Admin routes, adminGate security boundary, and secret-setting POST laws
// for dev/oracles/api/admin-pages-laws.ts.
// Pure helpers — never calls defineOracle().

import * as Effect from "effect/Effect";
import { Schema } from "effect";
import { NOBODY, type Caller } from "../../../gate/caller.ts";
import { adminGate } from "../../../server/admin/layout.ts";
import { adminRoutes, ROUTES } from "../../../server/admin/routes.ts";
import { ConfigError, NotAllowed } from "../../../server/directory/index.ts";
import { respond, runOn, toWeb } from "../../../server/http.ts";
import { AuthError, ScopeError } from "../../../server/identity/index.ts";
import type { DeployerSays, Platform } from "../../../server/platform.ts";
import { calling, mint, ROOT, server, signIn } from "../../../tests/helpers/app.ts";
import type { CheckResult } from "./admin-access-users-auth.ts";
import { disposeServer } from "./fixtures.ts";

const ok = (): CheckResult => ({ ok: true });
const fail = (err: string): CheckResult => ({ ok: false, err });

export const RoutesGateProbeSchema = Schema.Struct({
  scenario: Schema.Literals([
    "security_matrix_gate_and_routes",
    "get_all_admin_pages_and_params",
    "post_credentials_and_refusals",
    "post_auth_and_deploy_token",
    "agent_has_each_page_as_a_tool",
    "deploy_view_and_csrf_methods",
  ]),
});
export type RoutesGateProbe = typeof RoutesGateProbeSchema.Type;

function personCaller(login: string, name: string): Caller {
  return { kind: "person", p: "dev", sub: login, email: "", name, i: Date.now(), e: Math.floor(Date.now() / 1000) + 3600 };
}

function formReq(path: string, caller: Caller, fields: Record<string, string>, headers: Record<string, string> = {}) {
  const body = new URLSearchParams(fields);
  return calling(`${ROOT}${path}`, caller, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
    body,
  });
}

async function setupAdminServer() {
  const s = server();
  const [ada, bob] = await Promise.all([signIn(s, "ada"), signIn(s, "bob")]);
  await s.dir.users.signedIn("ada", "Ada", { create: true });
  await s.dir.users.signedIn("bob", "Bob", { create: true });
  await Effect.runPromise(s.dir.users.setRole({ login: "tester", admin: true }, "ada", "admin"));
  const [adaAdminTok, adaDocsTok] = await Promise.all([
    mint(s, ada.cookie, { label: "ada-admin", scope: "admin" }),
    mint(s, ada.cookie, { label: "ada-docs", scope: "documents" }),
  ]);
  const adaCaller = personCaller("ada", "Ada");
  const bobCaller = personCaller("bob", "Bob");
  const adaAdminAgent: Caller = { kind: "agent", p: "dev", sub: "ada", g: adaAdminTok.id };
  const adaDocsAgent: Caller = { kind: "agent", p: "dev", sub: "ada", g: adaDocsTok.id };
  return {
    s,
    adaCookie: ada.cookie,
    bobCookie: bob.cookie,
    adaAdminTok: adaAdminTok.token,
    adaDocsTok: adaDocsTok.token,
    adaCaller,
    bobCaller,
    adaAdminAgent,
    adaDocsAgent,
  };
}

export async function checkRoutesAndGate(p: RoutesGateProbe): Promise<CheckResult> {
  if (p.scenario == "security_matrix_gate_and_routes") {
    const { s, bobCookie, adaAdminTok, adaDocsTok, adaCaller, bobCaller, adaAdminAgent, adaDocsAgent } = await setupAdminServer();
    try {
      // 1. Direct adminGate checks (exact status, headers, bodies)
      const unauthGet = await runOn(adminGate, calling(`${ROOT}/admin/access?tab=users`, NOBODY, { method: "GET" }), s.platform);
      if (!unauthGet) return fail("adminGate let unauthenticated GET through");
      const unauthGetWeb = toWeb(unauthGet);
      if (
        unauthGetWeb.status != 302 ||
        unauthGetWeb.headers.get("location") != "/auth/sign-in?next=%2Fadmin%2Faccess%3Ftab%3Dusers" ||
        unauthGetWeb.headers.get("cache-control") != "no-store"
      )
        return fail(`adminGate unauth GET wrong redirect: ${unauthGetWeb.status} ${unauthGetWeb.headers.get("location")}`);

      const unauthHead = await runOn(adminGate, calling(`${ROOT}/admin`, NOBODY, { method: "HEAD" }), s.platform);
      if (!unauthHead || toWeb(unauthHead).status != 302) return fail("adminGate unauth HEAD must redirect 302");

      const unauthPost = await runOn(adminGate, calling(`${ROOT}/admin/credentials`, NOBODY, { method: "POST" }), s.platform);
      if (!unauthPost) return fail("adminGate let unauth POST through");
      const unauthPostWeb = toWeb(unauthPost);
      if (unauthPostWeb.status != 401 || ((await unauthPostWeb.json()) as { error?: string }).error != "Sign in as an admin first.")
        return fail("adminGate unauth POST wrong status/error");

      // Non-admin browser & admin-scoped agent token & docs-scoped agent token
      for (const [label, caller, hdrs] of [
        ["non-admin bob", bobCaller, { Cookie: bobCookie }],
        ["admin agent token", adaAdminAgent, { Authorization: `Bearer ${adaAdminTok}` }],
        ["docs agent token", adaDocsAgent, { Authorization: `Bearer ${adaDocsTok}` }],
      ] as [string, Caller, Record<string, string>][]) {
        const g = await runOn(adminGate, calling(`${ROOT}/admin/auth`, caller, { method: "GET" }), s.platform);
        if (!g || toWeb(g).status != 404) return fail(`adminGate ${label} GET expected 404`);
        const h = await runOn(adminGate, calling(`${ROOT}/admin/auth`, caller, { method: "HEAD" }), s.platform);
        if (!h || toWeb(h).status != 404) return fail(`adminGate ${label} HEAD expected 404`);
        const post = await runOn(
          adminGate,
          calling(`${ROOT}/admin/credentials`, caller, { method: "POST", headers: { Origin: ROOT } }),
          s.platform
        );
        if (!post) return fail(`adminGate ${label} POST not blocked`);
        const postWeb = toWeb(post);
        if (postWeb.status != 403 || ((await postWeb.json()) as { error?: string }).error != "Only an admin can do that.")
          return fail(`adminGate ${label} POST expected 403 'Only an admin can do that.'`);

        // Full s.fetch end-to-end check
        const appGet = await s.fetch("/admin", { headers: hdrs });
        if (appGet.status != 404) return fail(`app GET /admin as ${label} expected 404, got ${appGet.status}`);
        const appPost = await s.fetch("/admin/credentials", {
          method: "POST",
          headers: { ...hdrs, Origin: ROOT, "Content-Type": "application/x-www-form-urlencoded" },
          body: "name=anthropic&value=sk-test-1234567890",
        });
        if (appPost.status != 403) return fail(`app POST /admin/credentials as ${label} expected 403, got ${appPost.status}`);
      }

      // The gate is /admin's alone: a user who is no admin still opens their own pages, and only /admin is "not found".
      const bobsList = await s.fetch("/documents", { headers: { Cookie: bobCookie } });
      if (bobsList.status != 200) return fail(`app GET /documents as non-admin bob expected 200, got ${bobsList.status}`);

      // Real admin browser passes adminGate (returns null)
      const okGate = await runOn(adminGate, calling(`${ROOT}/admin`, adaCaller, { method: "GET" }), s.platform);
      if (okGate !== null) return fail("adminGate blocked real admin browser");

      // 2. Direct adminRoutes defense-in-depth checks (bypassing adminGate)
      const rUnauthGet = await respond(adminRoutes, calling(`${ROOT}/admin/auth`, NOBODY, { method: "GET" }), s.platform);
      if (rUnauthGet.status != 302 || rUnauthGet.headers.get("location") != "/auth/sign-in?next=%2Fadmin%2Fauth")
        return fail(`adminRoutes unauth GET expected 302 redirect, got ${rUnauthGet.status}`);

      const rUnauthHead = await respond(adminRoutes, calling(`${ROOT}/admin/auth`, NOBODY, { method: "HEAD" }), s.platform);
      if (rUnauthHead.status != 302) return fail("adminRoutes unauth HEAD expected 302");

      const rUnauthPost = await respond(
        adminRoutes,
        formReq("/admin/credentials", NOBODY, { name: "anthropic", value: "sk-1234" }, { Origin: ROOT }),
        s.platform
      );
      if (rUnauthPost.status != 401 || ((await rUnauthPost.json()) as { error?: string }).error != "Only an admin can do that.")
        return fail("adminRoutes unauth POST expected 401");

      for (const [label, caller] of [
        ["bob", bobCaller],
        ["admin-token", adaAdminAgent],
      ] as [string, Caller][]) {
        const rGet = await respond(adminRoutes, calling(`${ROOT}/admin`, caller, { method: "GET" }), s.platform);
        if (rGet.status != 404) return fail(`adminRoutes ${label} GET expected 404`);
        const rPost = await respond(
          adminRoutes,
          formReq("/admin/credentials", caller, { name: "anthropic", value: "sk-1234" }, { Origin: ROOT }),
          s.platform
        );
        if (rPost.status != 403 || ((await rPost.json()) as { error?: string }).error != "Only an admin can do that.")
          return fail(`adminRoutes ${label} POST expected 403`);
      }

      // Non-GET/HEAD/POST methods -> 404
      for (const method of ["PUT", "DELETE", "PATCH"]) {
        const rMeth = await respond(
          adminRoutes,
          calling(`${ROOT}/admin/credentials`, adaCaller, { method, headers: { Origin: ROOT } }),
          s.platform
        );
        if (rMeth.status != 404) return fail(`adminRoutes ${method} expected 404, got ${rMeth.status}`);
      }

      return ok();
    } finally {
      await disposeServer(s);
    }
  }

  if (p.scenario == "get_all_admin_pages_and_params") {
    const { s, adaCookie } = await setupAdminServer();
    try {
      // Verify ROUTES table contains all expected GET and POST admin routes
      const routeKeys = ROUTES.map((r) => `${r.method} ${r.path}`);
      for (const expected of [
        "GET /admin",
        "GET /admin/documents",
        "GET /admin/changes",
        "GET /admin/access",
        "GET /admin/agents",
        "GET /admin/feedback",
        "GET /admin/deploy",
        "GET /admin/about",
        "GET /admin/auth",
        "POST /admin/credentials",
        "POST /admin/auth",
        "POST /admin/deploy/token",
      ]) {
        if (!routeKeys.includes(expected)) return fail(`ROUTES missing ${expected}`);
      }

      // Every GET route renders its expected data-section with 200 & no-store
      const pages: [string, string][] = [
        ["/admin", "analytics"],
        ["/admin?days=7", "analytics"],
        ["/admin?days=90", "analytics"],
        ["/admin?days=999", "analytics"],
        ["/admin/documents", "documents"],
        ["/admin/changes", "changes"],
        ["/admin/changes?before=10", "changes"],
        ["/admin/changes?before=0", "changes"],
        ["/admin/changes?before=abc", "changes"],
        ["/admin/access", "access"],
        ["/admin/agents", "agents"],
        ["/admin/feedback", "feedback"],
        ["/admin/deploy", "deploy"],
        ["/admin/about", "about"],
        ["/admin/auth", "auth"],
      ];
      // The name each page has in the sidebar, as the first page links it.
      let names: string | null = null;
      for (const [path, section] of pages) {
        const res = await s.fetch(path, { headers: { Cookie: adaCookie } });
        if (res.status != 200) return fail(`GET ${path} status ${res.status}`);
        if (res.headers.get("cache-control") != "no-store") return fail(`GET ${path} missing no-store`);
        const html = await res.text();
        if (!html.includes(`data-section="${section}"`)) return fail(`GET ${path} missing data-section="${section}"`);
        // The sidebar links to all nine pages, and marks the one page this is.
        const side = html.slice(html.indexOf(`<nav class="admin-side"`), html.indexOf("</nav>", html.indexOf(`<nav class="admin-side"`)));
        const marked = side.split("<li>").filter((li) => li.includes(`aria-current="page"`));
        const own = path.split("?")[0];
        if (side.split("<li>").length != 10 || marked.length != 1 || !marked[0].startsWith(`<a href="${own}" aria-current="page">`))
          return fail(`GET ${path}: the sidebar does not mark ${own} alone`);
        // Each page is linked under its own name: the marked link says what the page's heading says, and every page
        // has the same nine links, so each of the nine names is held on its own page.
        const heading = /<h2 id="page-head">([^<]+)<\/h2>/.exec(html)?.[1];
        const label = (li: string) => /<span class="label">([^<]*)<\/span>/.exec(li)?.[1];
        if (!heading || label(marked[0]) != heading)
          return fail(
            `GET ${path}: the sidebar calls the page ${JSON.stringify(label(marked[0]))}, its heading ${JSON.stringify(heading)}`
          );
        const links = JSON.stringify(
          side
            .split("<li>")
            .slice(1)
            .map((li) => [/<a href="([^"]*)"/.exec(li)?.[1], label(li)])
        );
        names ??= links;
        if (links != names) return fail(`GET ${path}: the sidebar's links are ${links}, on /admin ${names}`);
      }

      // Verify ?days=7 vs ?days=999 (falls back to 30) actually passes span to analyticsPage
      const html7 = await (await s.fetch("/admin?days=7", { headers: { Cookie: adaCookie } })).text();
      const htmlBad = await (await s.fetch("/admin?days=999", { headers: { Cookie: adaCookie } })).text();
      // (The span's own links: the sidebar's link to Analytics is marked on every span.)
      if (!html7.includes(`<a href="/admin?days=7" aria-current="page">7 days</a><a href="/admin">30 days</a>`))
        return fail("GET /admin?days=7 did not select 7-day span");
      if (
        !htmlBad.includes(
          `<a href="/admin?days=7">7 days</a><a href="/admin" aria-current="page">30 days</a><a href="/admin?days=90">90 days</a>`
        )
      )
        return fail("GET /admin?days=999 did not fall back to 30-day span");
      // The plain merges in the span, per document, with a link to each (a day that the span leaves out: not counted).
      if (!html7.includes(`<p class="merges">Merge fallbacks in the last 7 days: none.</p>`))
        return fail("GET /admin?days=7 does not say that no merge fell back");
      await s.dir.activity.mergeFellBack("doc-a");
      await s.dir.activity.mergeFellBack("doc-a", Date.now() - 86_400_000);
      await s.dir.activity.mergeFellBack("doc-b");
      await s.dir.activity.mergeFellBack("doc-c", Date.now() - 7 * 86_400_000);
      const merges = /<p class="merges">.*?<\/p>/.exec(
        await (await s.fetch("/admin?days=7", { headers: { Cookie: adaCookie } })).text()
      )?.[0];
      if (
        merges !=
        `<p class="merges">Merge fallbacks in the last 7 days: <a href="/d/doc-a">doc-a</a> (2), <a href="/d/doc-b">doc-b</a> (1).</p>`
      )
        return fail(`GET /admin?days=7: the merge fallbacks line is ${merges}`);

      // Verify ?before= passes positive integer to changesPage (make 2 changelog rows, ask before=latest -> excludes newest)
      await s.dir.config.record("ada", [
        { key: "sign-in", from: null, to: null, signIn: { provider: "github", event: "skipped", clientId: "Ov23liReplacement" } },
      ]);
      await Effect.runPromise(s.dir.config.set({ login: "ada", admin: true }, "max_file_mb", 456));
      const [{ n: latestN }] = await s.sql.all<{ n: number }>("SELECT MAX(n) AS n FROM server_config_versions");
      const htmlAll = await (await s.fetch("/admin/changes", { headers: { Cookie: adaCookie } })).text();
      if (!htmlAll.includes("the GitHub app client ID <code>Ov23liReplacement</code> in use without a test sign-in"))
        return fail("the changelog must identify the app activated without a test sign-in");
      const htmlBeforeLatest = await (await s.fetch(`/admin/changes?before=${latestN}`, { headers: { Cookie: adaCookie } })).text();
      if (
        !htmlAll.includes(`data-n="${latestN}"`) ||
        htmlBeforeLatest.includes(`data-n="${latestN}"`) ||
        !htmlBeforeLatest.includes(`data-n="${latestN - 1}"`)
      )
        return fail(`GET /admin/changes?before=${latestN} did not filter newer version`);

      // Verify adminRoutes calls config.forget() on GET: prime cache, mutate SQL behind cache, reload /admin/documents
      await s.dir.config.get("max_file_mb");
      await s.sql.run(
        "INSERT OR REPLACE INTO server_config (key, value, updated, updated_by) VALUES ('max_file_mb', '77', 1700000000000, 'ada')"
      );
      const docHtml = await (await s.fetch("/admin/documents", { headers: { Cookie: adaCookie } })).text();
      if (!docHtml.includes(`value="77"`)) return fail("GET /admin/documents did not call config.forget() to see fresh SQL value");

      // Unknown GET -> 404, HEAD on valid page -> 200
      const r404 = await s.fetch("/admin/nope", { headers: { Cookie: adaCookie } });
      if (r404.status != 404) return fail(`GET /admin/nope expected 404, got ${r404.status}`);
      const rHead = await s.fetch("/admin/about", { method: "HEAD", headers: { Cookie: adaCookie } });
      if (rHead.status != 200) return fail(`HEAD /admin/about expected 200, got ${rHead.status}`);

      return ok();
    } finally {
      await disposeServer(s);
    }
  }

  if (p.scenario == "post_credentials_and_refusals") {
    const { s, adaCookie, adaCaller } = await setupAdminServer();
    try {
      // 1. Valid POST /admin/credentials stores secret, returns last4 only, NEVER echoes raw secret
      const secretVal = "sk-ant-api03-supersecret-9876";
      const okRes = await s.fetch("/admin/credentials", {
        method: "POST",
        headers: { Cookie: adaCookie, Origin: ROOT, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ name: "anthropic", value: secretVal }),
      });
      const okText = await okRes.text();
      if (okRes.status != 200) return fail(`POST /admin/credentials status ${okRes.status}: ${okText}`);
      if (okText.includes(secretVal) || okText.includes("supersecret"))
        return fail("POST /admin/credentials echoed raw secret in response");
      const okJson = JSON.parse(okText) as { credential?: { name: string; set: boolean; last4: string | null } };
      if (!okJson.credential?.set || okJson.credential.name != "anthropic" || okJson.credential.last4 != "9876")
        return fail(`POST /admin/credentials unexpected body: ${okText}`);

      // 2. CredentialError refusal -> 400 JSON with exact message
      const badCred = await s.fetch("/admin/credentials", {
        method: "POST",
        headers: { Cookie: adaCookie, Origin: ROOT, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ name: "bogus_provider", value: "sk-1234567890" }),
      });
      const badCredJson = (await badCred.json()) as { error?: string };
      if (badCred.status != 400 || !badCredJson.error) return fail(`CredentialError expected 400 JSON, got ${badCred.status}`);

      // 3. Exercise every branch of refusal(): NotAllowed, ScopeError, ConfigError, AuthError, and unexpected defect!
      const origSet = s.platform.directory.credentials.set.bind(s.platform.directory.credentials);
      const refusalCases: [string, Error, number][] = [
        ["NotAllowed", new NotAllowed({ message: "nope-not-allowed" }), 403],
        ["ScopeError", new ScopeError({ message: "nope-scope" }), 403],
        ["ConfigError", new ConfigError({ message: "nope-config" }), 400],
        ["AuthError", new AuthError({ message: "nope-auth" }), 400],
      ];
      for (const [label, errObj, expectedStatus] of refusalCases) {
        (s.platform.directory.credentials as { set: typeof origSet }).set = (() => Effect.fail(errObj)) as never;
        const res = await respond(
          adminRoutes,
          formReq("/admin/credentials", adaCaller, { name: "anthropic", value: "x" }, { Origin: ROOT }),
          s.platform
        );
        const json = (await res.json()) as { error?: string };
        if (res.status != expectedStatus || json.error != errObj.message)
          return fail(`refusal(${label}) expected ${expectedStatus}/${errObj.message}, got ${res.status}/${json.error}`);
      }

      // Unexpected plain Error must be rethrown as defect (500, NOT leaked as JSON { error })
      const origConsoleError = console.error;
      console.error = () => {};
      try {
        (s.platform.directory.credentials as { set: typeof origSet }).set = () => Effect.die(new Error("internal-db-boom"));
        const defectRes = await respond(
          adminRoutes,
          formReq("/admin/credentials", adaCaller, { name: "anthropic", value: "x" }, { Origin: ROOT }),
          s.platform
        );
        const defectBody = await defectRes.text();
        if (defectRes.status != 500 || defectBody.includes("internal-db-boom"))
          return fail(`unexpected defect should return empty 500, got ${defectRes.status} ${defectBody}`);
      } finally {
        console.error = origConsoleError;
        (s.platform.directory.credentials as { set: typeof origSet }).set = origSet;
      }

      return ok();
    } finally {
      await disposeServer(s);
    }
  }

  if (p.scenario == "post_auth_and_deploy_token") {
    const { s, adaCookie } = await setupAdminServer();
    try {
      // 1. POST /admin/auth with wrong do or bad provider -> 404 elsewhere()
      for (const fields of [
        { provider: "github", do: "remove", clientId: "Ov23li1234567890", secret: "1234567890abcdef" },
        { provider: "unknown", do: "save", clientId: "Ov23li1234567890", secret: "1234567890abcdef" },
        { provider: "", do: "", clientId: "", secret: "" },
      ]) {
        const res = await s.fetch("/admin/auth", {
          method: "POST",
          headers: { Cookie: adaCookie, Origin: ROOT, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams(fields),
        });
        const j = (await res.json()) as { error?: string };
        if (res.status != 404 || j.error != "Not here: every other change is an operation, POST /api/tools/<name>.")
          return fail(`POST /admin/auth invalid do/provider expected 404 elsewhere, got ${res.status}`);
      }

      // 2. POST /admin/auth do=save with invalid clientId -> AuthError 400 JSON
      const badAuth = await s.fetch("/admin/auth", {
        method: "POST",
        headers: { Cookie: adaCookie, Origin: ROOT, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ provider: "github", do: "save", clientId: "bad", secret: "1234567890abcdef" }),
      });
      if (badAuth.status != 400) return fail(`POST /admin/auth bad clientId expected 400, got ${badAuth.status}`);

      // 3. POST /admin/auth do=save with valid GitHub values (stubbed fetch so zero network) -> 200 { result }, never echoes secret!
      const rawSecret = "gh-super-secret-value-4321";
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: "bad_verification_code" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })) as unknown as typeof fetch;
      try {
        // GitHub check interprets { error: "bad_verification_code" } as "working" (app id & secret accepted)
        const saved = await s.fetch("/admin/auth", {
          method: "POST",
          headers: { Cookie: adaCookie, Origin: ROOT, "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ provider: "github", do: "save", clientId: "Ov23liTestClient1234", secret: rawSecret }),
        });
        const savedText = await saved.text();
        if (saved.status != 200) return fail(`POST /admin/auth save status ${saved.status}: ${savedText}`);
        if (savedText.includes(rawSecret)) return fail("POST /admin/auth echoed raw secret");
        const savedJson = JSON.parse(savedText) as { result?: { kept?: string } };
        if (savedJson.result?.kept != "active") return fail(`POST /admin/auth expected kept=active, got ${savedText}`);
      } finally {
        globalThis.fetch = origFetch;
      }

      // 4. POST /admin/deploy/token with no deployer -> 404 elsewhere()
      const noDeployer = await s.fetch("/admin/deploy/token", {
        method: "POST",
        headers: { Cookie: adaCookie, Origin: ROOT, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: "tok-123" }),
      });
      if (noDeployer.status != 404) return fail(`POST /admin/deploy/token without deployer expected 404, got ${noDeployer.status}`);

      // 5. POST /admin/deploy/token with deployer accepting trimmed token -> 303 redirect to /admin/deploy
      const seenTokens: (string | undefined)[] = [];
      let nextAnswer: DeployerSays = { ok: true, ready: true, head: "abc1234", version: "0.0.1", renewed: null };
      (s.platform as { deploy: Platform["deploy"] }).deploy = {
        ...s.platform.deploy,
        deployer: {
          account: "acct-123456",
          worker: "erga-test-worker",
          ask: async (token?: string) => {
            seenTokens.push(token);
            return nextAnswer;
          },
        },
      };

      const okTok = await s.fetch("/admin/deploy/token", {
        method: "POST",
        headers: { Cookie: adaCookie, Origin: ROOT, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: "  cf-secret-token-777  " }),
      });
      if (okTok.status != 303 || okTok.headers.get("location") != "/admin/deploy")
        return fail(`POST /admin/deploy/token ok expected 303 /admin/deploy, got ${okTok.status}`);
      if (seenTokens[0] != "cf-secret-token-777")
        return fail(`POST /admin/deploy/token did not trim token: ${JSON.stringify(seenTokens[0])}`);

      // 6. POST /admin/deploy/token with deployer rejecting -> 400 deployPage with why, NEVER echoes submitted token
      nextAnswer = { ok: false, why: "Token lacks Workers permission" };
      const badTok = await s.fetch("/admin/deploy/token", {
        method: "POST",
        headers: { Cookie: adaCookie, Origin: ROOT, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: "cf-bad-secret-999" }),
      });
      const badTokHtml = await badTok.text();
      if (badTok.status != 400 || !badTokHtml.includes("Token lacks Workers permission"))
        return fail(`POST /admin/deploy/token rejection missing message: ${badTok.status}`);
      if (badTokHtml.includes("cf-bad-secret-999")) return fail("POST /admin/deploy/token echoed rejected token in HTML");

      return ok();
    } finally {
      await disposeServer(s);
    }
  }

  if (p.scenario == "agent_has_each_page_as_a_tool") {
    // An agent can do what its user can: each page an admin opens names the tool by which the admin's agent reads the
    // same. The tool is an admin's alone, as the page is; and a POST here sets a secret, which no agent ever does.
    const { s, bobCookie, adaAdminTok, adaDocsTok } = await setupAdminServer();
    try {
      const runTool = async (tool: string, headers: Record<string, string>) => {
        const res = await s.fetch(`/api/tools/${tool}`, { method: "POST", headers });
        return { status: res.status, ok: ((await res.json()) as { ok?: boolean }).ok };
      };
      for (const row of ROUTES) {
        const at = `${row.method} ${row.path}`;
        if (row.domain != "admin") return fail(`${at} is the admin's, but its row says it is ${JSON.stringify(row.domain)}`);
        if (row.method == "GET") {
          if (!row.tool) return fail(`${at} is a page, and names no tool for the admin's agent`);
          const asAdminAgent = await runTool(row.tool, { Authorization: `Bearer ${adaAdminTok}` });
          if (asAdminAgent.status != 200 || asAdminAgent.ok !== true)
            return fail(`${at}: the admin's agent cannot run ${row.tool} (${asAdminAgent.status})`);
          // What the page keeps from everyone but an admin, the tool keeps too.
          const asDocsAgent = await runTool(row.tool, { Authorization: `Bearer ${adaDocsTok}` });
          const asBob = await runTool(row.tool, { Cookie: bobCookie, Origin: ROOT });
          if (asDocsAgent.status != 403 || asBob.status != 403)
            return fail(`${at}: ${row.tool} answers a document token (${asDocsAgent.status}) or a user who is no admin (${asBob.status})`);
        } else {
          if (row.tool || !row.exempt) return fail(`${at} sets a secret: it names a reason, and no tool`);
          const asAdminAgent = await s.fetch(row.path, {
            method: "POST",
            headers: { Authorization: `Bearer ${adaAdminTok}`, Origin: ROOT, "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ name: "anthropic", value: "sk-test-1234567890", token: "tok-123" }),
          });
          if (asAdminAgent.status != 403) return fail(`${at} as the admin's agent expected 403, got ${asAdminAgent.status}`);
        }
      }
      return ok();
    } finally {
      await disposeServer(s);
    }
  }

  // deploy_view_and_csrf_methods
  const { s, adaCookie, adaCaller } = await setupAdminServer();
  try {
    // 1. CSRF checks directly on adminRoutes (missing Origin and cross-origin -> 403 { error: "Forbidden" }) and via s.fetch (-> 403)
    for (const headers of [{}, { Origin: "https://evil.example.com" }, { Origin: "http://localhost:9999" }] as Record<string, string>[]) {
      const directRes = await respond(
        adminRoutes,
        formReq("/admin/credentials", adaCaller, { name: "anthropic", value: "sk-1234567890" }, headers),
        s.platform
      );
      const j = (await directRes.json()) as { error?: string };
      if (directRes.status != 403 || j.error != "Forbidden")
        return fail(`adminRoutes CSRF failed for origin=${headers.Origin ?? "(none)"}: ${directRes.status} ${JSON.stringify(j)}`);

      const appRes = await s.fetch("/admin/credentials", {
        method: "POST",
        headers: { Cookie: adaCookie, ...headers, "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ name: "anthropic", value: "sk-1234567890" }),
      });
      if (appRes.status != 403) return fail(`app CSRF check failed for origin=${headers.Origin ?? "(none)"}: ${appRes.status}`);
    }

    // 2. Unknown POST path -> 404 elsewhere()
    const unknownPost = await s.fetch("/admin/unknown-action", {
      method: "POST",
      headers: { Cookie: adaCookie, Origin: ROOT, "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({}),
    });
    const unkJson = (await unknownPost.json()) as { error?: string };
    if (unknownPost.status != 404 || unkJson.error != "Not here: every other change is an operation, POST /api/tools/<name>.")
      return fail(`POST /admin/unknown-action expected 404 elsewhere, got ${unknownPost.status}`);

    // 3. GET /admin/deploy/view & HEAD /admin/deploy/view via DeployViewApi
    const viewGet = await s.fetch("/admin/deploy/view", { headers: { Cookie: adaCookie } });
    if (viewGet.status != 200) return fail(`GET /admin/deploy/view status ${viewGet.status}`);
    if (viewGet.headers.get("cache-control") != "no-store") return fail("GET /admin/deploy/view missing no-store");
    const viewJson = (await viewGet.json()) as { html?: string; status?: string; token?: unknown };
    if (typeof viewJson.html != "string" || typeof viewJson.status != "string" || !("token" in viewJson))
      return fail(`GET /admin/deploy/view missing expected shape: ${JSON.stringify(Object.keys(viewJson))}`);

    const viewHead = await s.fetch("/admin/deploy/view", { method: "HEAD", headers: { Cookie: adaCookie } });
    if (viewHead.status != 200) return fail(`HEAD /admin/deploy/view expected 200, got ${viewHead.status}`);

    return ok();
  } finally {
    await disposeServer(s);
  }
}
