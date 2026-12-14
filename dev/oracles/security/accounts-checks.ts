// Deep security & boundary checks for server/identity/accounts.ts,
// imported by dev/oracles/security/accounts-laws.ts.

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { type Proven, withCaller } from "../../../gate/caller.ts";
import { Directory, groupOf, type Vouched } from "../../../server/directory/index.ts";
import { type Route, runOn, toWeb } from "../../../server/http.ts";
import { devSignIn, devSignedIn, ended, resolve, usernameStep, vouchedSignIn } from "../../../server/identity/accounts.ts";
import { SIGNED_OUT } from "../../../server/identity/caller.ts";
import { inlineScript, inlineStyle } from "../../../server/pages/index.ts";
import type { Platform } from "../../../server/platform.ts";
import { signed } from "../../../server/signed.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";

function check(cond: unknown, msg: string): void {
  if (!cond) throw new Error(msg);
}

/** Runs an Effect Route directly via runOn+toWeb so mutated `return undefined` fails immediately instead of hanging in HttpEffect. */
export async function runRoute<E>(route: Route<E>, req: Request, platform: Platform): Promise<Response> {
  const res = await runOn(route, req, platform);
  if (!res) throw new Error("route returned null/undefined HttpServerResponse");
  return toWeb(res);
}

const ORIGIN = "https://erga.example.com";
const NOW_T = 1_800_000_000_000;
const SetupPass = signed("setup", Schema.Struct({}), 12 * 60 * 60);

function makePlatform(dir: Directory): Platform {
  return {
    secret: "acc-secret",
    dev: (u: URL) => u.hostname === "localhost",
    directory: dir,
    own: { get: async () => undefined, put: async () => {}, delete: async () => {} },
    signIn: { mode: "oauth", devLogin: "dev", apps: {}, origins: {}, issuer: null },
    deploy: { app: null, domains: [], version: null },
    pagesDomain: () => "localhost",
  } as unknown as Platform;
}

function cookiePairOf(headers: Headers, prefix: string): string {
  return (
    headers
      .getSetCookie()
      .map((c) => c.split(";")[0] ?? "")
      .find((c) => c.startsWith(prefix)) ?? ""
  );
}

export async function checkAccountsSecurityBoundaries(): Promise<void> {
  const ADMIN = { login: "koomen", admin: true };

  // 1. resolve(): keeps row pointing to a revoked user (users.signedIn returns null) MUST return refused with login
  {
    const sql = memory();
    const dir = new Directory(sql, { admins: ["koomen"], providers: ["github", "google"] });
    await Effect.runPromise(
      dir.identities.createAccount(
        "bo",
        { provider: "github", subject: "200", handle: "bo", name: "Bo", emails: [{ email: "bo@example.com", verified: true }] },
        { role: "user" }
      )
    );
    await Effect.runPromise(dir.users.add(ADMIN, "bo", { access: false }));
    sql.db.exec(
      "INSERT INTO people (provider, handle, subject, role, created, added_by, added_via, login) VALUES ('sso', 'bo@example.com', NULL, 'user', 1, 'koomen', NULL, 'bo')"
    );
    const out = await resolve(
      dir,
      { provider: "sso", subject: "sso-bo", handle: "bo@example.com", name: "Bo", emails: [{ email: "bo@example.com", verified: true }] },
      { join: false }
    );
    check(
      out.kind === "refused" && out.login === "bo" && (await dir.identities.find("sso", "sso-bo")) === null,
      "keeps row for revoked user must return refused with login and never link identity"
    );
  }

  // 2. identityOf(), tested callback payloads (refused/new/in), auto-assign vs taken collision, ended() & devSignedIn(), refusedPage()
  {
    const sql = memory();
    const dir = new Directory(sql, { admins: ["koomen"], providers: ["github", "google"] });
    await Effect.runPromise(
      dir.identities.link("koomen", {
        provider: "github",
        subject: "1",
        handle: "koomen",
        name: "Pete",
        emails: [{ email: "pete@example.com", verified: true }],
      })
    );
    await Effect.runPromise(
      dir.identities.createAccount(
        "ada",
        { provider: "github", subject: "100", handle: "ada", name: "Ada", emails: [{ email: "ada@example.com", verified: true }] },
        { role: "user" }
      )
    );
    await Effect.runPromise(
      dir.identities.createAccount(
        "bo",
        { provider: "github", subject: "200", handle: "bo", name: "Bo", emails: [{ email: "bo@example.com", verified: true }] },
        { role: "user" }
      )
    );
    await Effect.runPromise(dir.users.add(ADMIN, "bo", { access: false }));
    const platform = makePlatform(dir);
    const req = new Request(`${ORIGIN}/auth/callback`);

    // 2a. identityOf with email+name vs empty emails & null name; tested callback for "in" (admin vs non-admin)
    const seen: unknown[] = [];
    const endAdmin = await runOn(
      vouchedSignIn(
        platform,
        req,
        { provider: "github", subject: "1", handle: "koomen", name: "Pete", emails: [{ email: "pete@example.com", verified: true }] },
        "/docs",
        { tested: async (e) => seen.push(e) }
      ),
      req,
      platform
    );
    check(
      "identity" in endAdmin &&
        endAdmin.identity.email === "pete@example.com" &&
        endAdmin.identity.name === "Pete" &&
        JSON.stringify(seen.at(-1)) === JSON.stringify({ kind: "in", login: "koomen", admin: true }),
      "identityOf keeps verified email+name and tested receives exact {kind:'in', login, admin:true}"
    );
    // A provider that's off (onlyAdmins: an admin's test sign-in) still signs in an admin, and nobody else.
    const off = (subject: string, handle: string) =>
      runOn(
        vouchedSignIn(platform, req, { provider: "github", subject, handle, name: null, emails: [] }, "/docs", { onlyAdmins: true }),
        req,
        platform
      );
    const offAda = toWeb(ended(await off("100", "ada"), req, "/docs"));
    check(
      "identity" in (await off("1", "koomen")) && offAda.status === 403 && (await offAda.text()).includes("GitHub sign-in is off"),
      "a provider that's off signs in an admin, and answers 403 to another account"
    );

    const endEmpty = await runOn(
      vouchedSignIn(platform, req, { provider: "github", subject: "100", handle: "ada", name: null, emails: [] }, "/docs", {
        tested: async (e) => seen.push(e),
      }),
      req,
      platform
    );
    if (!("identity" in endEmpty)) throw new Error("expected identity outcome for ada");
    check(
      endEmpty.identity.email === "" &&
        endEmpty.identity.name === "" &&
        JSON.stringify(seen.at(-1)) === JSON.stringify({ kind: "in", login: "ada", admin: false }),
      "identityOf defaults missing email and null name to '' (not null/undefined)"
    );

    // 2b. ended() checks: Location uses end.next over next, Cache-Control: no-store, SIGNED_OUT cleared ONLY when present
    const endNoSignedOut = toWeb(ended({ identity: endEmpty.identity, next: "/custom-next" }, req, "/fallback"));
    check(
      endNoSignedOut.status === 302 &&
        endNoSignedOut.headers.get("location") === "/custom-next" &&
        endNoSignedOut.headers.get("cache-control") === "no-store" &&
        !endNoSignedOut.headers.getSetCookie().some((c) => c.includes(SIGNED_OUT)),
      "ended() uses end.next, sets no-store, and does not clear SIGNED_OUT when absent"
    );
    const reqWithSignedOut = new Request(`${ORIGIN}/auth/callback`, { headers: { cookie: `${SIGNED_OUT}=1` } });
    const endWithSignedOut = toWeb(ended({ identity: endEmpty.identity }, reqWithSignedOut, "/fallback"));
    check(
      endWithSignedOut.headers.get("location") === "/fallback" &&
        endWithSignedOut.headers.getSetCookie().some((c) => c.startsWith(`${SIGNED_OUT}=`) && c.includes("Max-Age=0")),
      "ended() clears SIGNED_OUT cookie when present"
    );

    // 2c. tested callback on refused (linked removed user uses outcome.login != handle; unknown user uses v.handle) + refusedPage variants
    const endRemoved = await runOn(
      vouchedSignIn(platform, req, { provider: "github", subject: "200", handle: "bo-different-handle", name: "Bo", emails: [] }, "/docs", {
        tested: async (e) => seen.push(e),
      }),
      req,
      platform
    );
    const removedWeb = toWeb(ended(endRemoved, req, "/docs"));
    const removedText = await removedWeb.text();
    check(
      removedWeb.status === 403 &&
        removedText.includes("You need permission to join") &&
        removedText.includes('Or <a href="/auth/sign-in">sign in with another account</a>.') &&
        JSON.stringify(seen.at(-1)) === JSON.stringify({ kind: "refused", who: "bo" }),
      "refused linked user reports outcome.login to tested and renders sign-in-another link for non-only provider"
    );

    const endUnknownSso = await runOn(
      vouchedSignIn(
        platform,
        req,
        { provider: "sso", subject: "sso-stranger", handle: "stranger@example.com", name: null, emails: [] },
        "/docs",
        { tested: async (e) => seen.push(e) }
      ),
      req,
      platform
    );
    const ssoRefusedWeb = toWeb(ended(endUnknownSso, req, "/docs"));
    const ssoRefusedText = await ssoRefusedWeb.text();
    check(
      ssoRefusedWeb.status === 403 &&
        ssoRefusedText.includes("You need permission to join") &&
        !ssoRefusedText.includes("sign in with another account") &&
        JSON.stringify(seen.at(-1)) === JSON.stringify({ kind: "refused", who: "stranger@example.com" }),
      "refused unknown SSO user reports v.handle to tested and omits another-account link (only:true)"
    );

    const endUnknownCustomProv = await runOn(
      vouchedSignIn(platform, req, { provider: "toString", subject: "proto-1", handle: "proto-user", name: null, emails: [] }, "/docs", {}),
      req,
      platform
    );
    const protoRefusedText = await toWeb(ended(endUnknownCustomProv, req, "/docs")).text();
    check(
      protoRefusedText.includes('Or <a href="/auth/sign-in">sign in with another account</a>.'),
      "refusedPage checks Object.hasOwn on SIGN_IN_PROVIDERS"
    );

    // 2d. devSignedIn passes HttpServerResponse through unchanged AND sets cookies for { identity }
    const devRefused = await runOn(
      devSignedIn(platform, new Request("http://localhost:4712/auth/dev"), endRemoved, "/docs"),
      req,
      platform
    );
    check(toWeb(devRefused).status === 403, "devSignedIn passes HttpServerResponse through without redirecting");
    const devOk = await runOn(
      devSignedIn(platform, new Request("http://localhost:4712/auth/dev"), { identity: endEmpty.identity }, "/docs"),
      req,
      platform
    );
    const devOkWeb = toWeb(devOk);
    check(
      devOkWeb.status === 302 && devOkWeb.headers.get("location") === "/docs" && devOkWeb.headers.getSetCookie().length > 0,
      "devSignedIn emits 302 with gate sign-in cookies for { identity }"
    );

    // 2e. Auto-assign guard `name && name == outcome.suggestion` + `taken` hint vs non-taken reserved name
    await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
    await Effect.runPromise(dir.config.set(ADMIN, "usernames", "github"));

    // Case i: name is truthy & free ("freebird"), but suggest() returns a different name ("freebird-alt"):
    // real code MUST NOT auto-create "freebird" (must go to /auth/username without taken hint)!
    const origSuggest = dir.identities.suggest.bind(dir.identities);
    dir.identities.suggest = async () => "freebird-alt";
    let fbJoin = "";
    const fbCaller: Proven = { kind: "person", p: "github", sub: "fb-1", email: "", name: "Free", i: NOW_T, e: NOW_T / 1000 + 3600 };
    try {
      const endMismatch = await runOn(
        vouchedSignIn(platform, req, { provider: "github", subject: "fb-1", handle: "freebird", name: "Free", emails: [] }, "/after-fb", {
          tested: async (e) => seen.push(e),
        }),
        req,
        platform
      );
      check(
        "identity" in endMismatch &&
          endMismatch.next === "/auth/username" &&
          (await dir.users.get("freebird")) === null &&
          JSON.stringify(seen.at(-1)) === JSON.stringify({ kind: "new", handle: "freebird" }),
        "vouchedSignIn must not auto-create when name != outcome.suggestion and emits tested {kind:'new'}"
      );
      fbJoin = cookiePairOf(toWeb(ended(endMismatch, req, "/after-fb")).headers, "erga_join=");
      const rFbGet = await runRoute(
        usernameStep,
        withCaller(new Request(`${ORIGIN}/auth/username`, { headers: { cookie: fbJoin } }), fbCaller),
        platform
      );
      const fbHtml = await rFbGet.text();
      check(
        rFbGet.status === 200 &&
          fbHtml.includes("<title>Choose a username") &&
          fbHtml.includes('value="freebird-alt"') &&
          fbHtml.includes('class="hint"') &&
          fbHtml.includes("Lowercase letters, digits and dashes.") &&
          !fbHtml.includes("is already taken") &&
          fbHtml.includes(inlineStyle("username")) &&
          fbHtml.includes(inlineScript("username")),
        "GET /auth/username without taken/error renders 200, suggestion, default hint, username style & script"
      );
    } finally {
      dir.identities.suggest = origSuggest;
    }

    // Case ii: name ("ada") IS already inUse -> goes to /auth/username with `taken: "ada"` error-styled hint!
    const endTaken = await runOn(
      vouchedSignIn(
        platform,
        req,
        { provider: "github", subject: "ada-dup", handle: "ada", name: "Ada Two", emails: [] },
        "/after-taken",
        {}
      ),
      req,
      platform
    );
    check("identity" in endTaken && endTaken.next === "/auth/username", "taken auto-assigned name goes to /auth/username");
    const takenJoin = cookiePairOf(toWeb(ended(endTaken, req, "/after-taken")).headers, "erga_join=");
    const takenCaller: Proven = {
      kind: "person",
      p: "github",
      sub: "ada-dup",
      email: "",
      name: "Ada Two",
      i: NOW_T,
      e: NOW_T / 1000 + 3600,
    };
    const rTakenGet = await runRoute(
      usernameStep,
      withCaller(new Request(`${ORIGIN}/auth/username`, { headers: { cookie: takenJoin } }), takenCaller),
      platform
    );
    const takenHtml = await rTakenGet.text();
    check(
      rTakenGet.status === 200 &&
        takenHtml.includes('class="hint error"') &&
        takenHtml.includes("The Erga account <b>ada</b> is already taken.") &&
        !takenHtml.includes("Lowercase letters, digits and dashes."),
      "GET /auth/username with taken name renders error-styled taken hint and 200 status"
    );

    // 3. pendingOf() caller binding + ?check endpoint + GET/POST flash error 400 + method/CSRF text + mayJoin re-check
    // 3a. No join cookie with valid person caller -> 400 on GET and ?check
    const rNoCookieCheck = await runRoute(
      usernameStep,
      withCaller(new Request(`${ORIGIN}/auth/username?check=erin`), takenCaller),
      platform
    );
    const noCookieCheckBody = (await rNoCookieCheck.json()) as { problem?: string };
    check(
      rNoCookieCheck.status === 400 && noCookieCheckBody.problem === "This sign-in expired: sign in again.",
      "?check without pending cookie returns 400 with exact expired message"
    );

    const rNoCookieGet = await runRoute(usernameStep, withCaller(new Request(`${ORIGIN}/auth/username`), takenCaller), platform);
    const noCookieHtml = await rNoCookieGet.text();
    check(
      rNoCookieGet.status === 400 &&
        noCookieHtml.includes("Sign-in expired") &&
        noCookieHtml.includes('This sign-in waited too long, or it finished already. <a href="/auth/sign-in">Sign in again</a>.'),
      "GET /auth/username without pending cookie returns 400 Sign-in expired page"
    );

    // 3b. Valid join cookie + WRONG provider (google instead of github, SAME subject!) or AGENT caller -> rejected as expired!
    const wrongProvCaller: Proven = { ...takenCaller, p: "google" };
    const rWrongProv = await runRoute(
      usernameStep,
      withCaller(new Request(`${ORIGIN}/auth/username`, { headers: { cookie: takenJoin } }), wrongProvCaller),
      platform
    );
    check(rWrongProv.status === 400, "pendingOf rejects caller from different provider even with same subject");

    const agentCaller: Proven = { kind: "agent", p: "github", sub: "ada-dup", g: "g1" };
    const rAgent = await runRoute(
      usernameStep,
      withCaller(new Request(`${ORIGIN}/auth/username`, { headers: { cookie: takenJoin } }), agentCaller),
      platform
    );
    check(rAgent.status === 400, "pendingOf rejects agent caller");

    // 3c. GET /auth/username?check=... with valid pending: available -> { ok: true }, taken/empty -> { problem: "..." }
    const rCheckOk = await runRoute(
      usernameStep,
      withCaller(new Request(`${ORIGIN}/auth/username?check=freshname`, { headers: { cookie: takenJoin } }), takenCaller),
      platform
    );
    check(
      rCheckOk.status === 200 && JSON.stringify(await rCheckOk.json()) === JSON.stringify({ ok: true }),
      "?check=<available> returns 200 { ok: true }"
    );
    const rCheckTaken = await runRoute(
      usernameStep,
      withCaller(new Request(`${ORIGIN}/auth/username?check=ada`, { headers: { cookie: takenJoin } }), takenCaller),
      platform
    );
    const checkTakenJson = (await rCheckTaken.json()) as { ok?: boolean; problem?: string };
    check(
      rCheckTaken.status === 200 && typeof checkTakenJson.problem === "string" && checkTakenJson.problem.length > 0 && !checkTakenJson.ok,
      "?check=ada returns 200 { problem } without ok"
    );
    const rCheckEmpty = await runRoute(
      usernameStep,
      withCaller(new Request(`${ORIGIN}/auth/username?check`, { headers: { cookie: takenJoin } }), takenCaller),
      platform
    );
    const checkEmptyJson = (await rCheckEmpty.json()) as { problem?: string };
    check(
      rCheckEmpty.status === 200 && typeof checkEmptyJson.problem === "string" && checkEmptyJson.problem.length > 0,
      "?check with empty value returns 200 { problem }"
    );

    // POST /auth/username?check=freshname MUST NOT hit GET ?check branch (must check Origin -> 403 Forbidden!)
    const rPostWithCheck = await runRoute(
      usernameStep,
      withCaller(
        new Request(`${ORIGIN}/auth/username?check=freshname`, {
          method: "POST",
          headers: { cookie: takenJoin, origin: "https://evil.example.com", "content-type": "application/x-www-form-urlencoded" },
          body: "username=freshname",
        }),
        takenCaller
      ),
      platform
    );
    check(
      rPostWithCheck.status === 403 && (await rPostWithCheck.text()) === "Forbidden",
      "POST /auth/username?check=... runs POST CSRF check and returns exact 'Forbidden'"
    );

    // DELETE /auth/username returns exact 405 "Not allowed"
    const rDel = await runRoute(
      usernameStep,
      withCaller(new Request(`${ORIGIN}/auth/username`, { method: "DELETE", headers: { cookie: takenJoin } }), takenCaller),
      platform
    );
    check(rDel.status === 405 && (await rDel.text()) === "Not allowed", "DELETE /auth/username returns exact 405 'Not allowed'");

    // 3d. POST invalid username -> 303 + flash cookie; subsequent GET with flash cookie -> 400 + error hint (NOT taken hint) + readOnce clear!
    const rPostBad = await runRoute(
      usernameStep,
      withCaller(
        new Request(`${ORIGIN}/auth/username`, {
          method: "POST",
          headers: { cookie: takenJoin, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
          body: "username=admin",
        }),
        takenCaller
      ),
      platform
    );
    const flashCookie = cookiePairOf(rPostBad.headers, "erga_flash=");
    check(rPostBad.status === 303 && rPostBad.headers.get("location") === "/auth/username" && Boolean(flashCookie), "bad POST sets flash");

    const rGetFlash = await runRoute(
      usernameStep,
      withCaller(new Request(`${ORIGIN}/auth/username`, { headers: { cookie: `${takenJoin}; ${flashCookie}` } }), takenCaller),
      platform
    );
    const flashHtml = await rGetFlash.text();
    check(
      rGetFlash.status === 400 &&
        flashHtml.includes('value="admin"') &&
        flashHtml.includes('class="hint error"') &&
        !flashHtml.includes("The Erga account <b>ada</b> is already taken.") &&
        rGetFlash.headers.getSetCookie().some((c) => c.startsWith("erga_flash=") && c.includes("Max-Age=0")),
      "GET /auth/username with flash error returns 400, shows flash error over taken hint, and clears flash cookie"
    );
    const rGetFlashFree = await runRoute(
      usernameStep,
      withCaller(new Request(`${ORIGIN}/auth/username`, { headers: { cookie: `${fbJoin}; ${flashCookie}` } }), fbCaller),
      platform
    );
    check(
      rGetFlashFree.status === 400 && (await rGetFlashFree.text()).includes('class="hint error"'),
      "an error has the error's look also when no name was taken"
    );

    // 3e. Revoking mayJoin while user is at /auth/username MUST block both GET (403 refusedPage) and POST (303, no account created)!
    await Effect.runPromise(dir.setSignIn(ADMIN, "people"));
    const rRevokedGet = await runRoute(
      usernameStep,
      withCaller(new Request(`${ORIGIN}/auth/username`, { headers: { cookie: takenJoin } }), takenCaller),
      platform
    );
    check(
      rRevokedGet.status === 403 && (await rRevokedGet.text()).includes("You need permission to join"),
      "GET /auth/username re-checks mayJoin and refuses with 403 when revoked"
    );

    const rRevokedPost = await runRoute(
      usernameStep,
      withCaller(
        new Request(`${ORIGIN}/auth/username`, {
          method: "POST",
          headers: { cookie: takenJoin, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
          body: "username=shouldnotexist",
        }),
        takenCaller
      ),
      platform
    );
    check(
      rRevokedPost.status === 303 &&
        rRevokedPost.headers.get("location") === "/auth/username" &&
        (await dir.users.get("shouldnotexist")) === null,
      "POST /auth/username re-checks mayJoin and redirects 303 without creating account when revoked"
    );

    // Anyone signs in again, and the happy POST completes: verify Cache-Control: no-store & erga_join cleared
    await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
    const chooseName = () =>
      runRoute(
        usernameStep,
        withCaller(
          new Request(`${ORIGIN}/auth/username`, {
            method: "POST",
            headers: { cookie: takenJoin, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
            body: "username=ada2",
          }),
          takenCaller
        ),
        platform
      );
    const create = dir.identities.createAccount;
    const fault = new Error("account store unavailable");
    try {
      dir.identities.createAccount = () => Effect.die(fault);
      const failed = await chooseName().catch((e) => e === fault);
      check(failed === true, "a failed account write must never redirect as a successful login");
    } finally {
      dir.identities.createAccount = create;
    }
    const rHappyPost = await chooseName();
    check(
      rHappyPost.status === 302 &&
        rHappyPost.headers.get("location") === "/after-taken" &&
        rHappyPost.headers.get("cache-control") === "no-store" &&
        rHappyPost.headers.getSetCookie().some((c) => c.startsWith("erga_join=") && c.includes("Max-Age=0")),
      "POST /auth/username happy path returns 302 with Cache-Control: no-store and clears erga_join"
    );
  }

  // 4. settingUp() allows first-admin signup on a brand-new server with NO admin even when mayJoin is false
  {
    const sql = memory();
    const dir = new Directory(sql, { admins: [], providers: ["github"] });
    const platform = makePlatform(dir);
    const setupCookie = `erga_setup=${await SetupPass.seal(platform.secret, {})}`;
    const firstV: Vouched = { provider: "github", subject: "first-1", handle: "founder", name: "Founder", emails: [] };
    const reqSetup = new Request(`${ORIGIN}/auth/callback`, { headers: { cookie: setupCookie } });
    const endSetup = await runOn(vouchedSignIn(platform, reqSetup, firstV, "/setup/admin", {}), reqSetup, platform);
    check("identity" in endSetup && endSetup.next === "/auth/username", "settingUp allows first person to reach /auth/username");
    const joinCookie = cookiePairOf(toWeb(ended(endSetup, reqSetup, "/setup/admin")).headers, "erga_join=");
    const founderCaller: Proven = {
      kind: "person",
      p: "github",
      sub: "first-1",
      email: "",
      name: "Founder",
      i: NOW_T,
      e: NOW_T / 1000 + 3600,
    };
    const rGet = await runRoute(
      usernameStep,
      withCaller(new Request(`${ORIGIN}/auth/username`, { headers: { cookie: `${joinCookie}; ${setupCookie}` } }), founderCaller),
      platform
    );
    check(rGet.status === 200, "GET /auth/username succeeds during settingUp even when mayJoin is false");
    const rPost = await runRoute(
      usernameStep,
      withCaller(
        new Request(`${ORIGIN}/auth/username`, {
          method: "POST",
          headers: {
            cookie: `${joinCookie}; ${setupCookie}`,
            origin: ORIGIN,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "username=founder",
        }),
        founderCaller
      ),
      platform
    );
    check(rPost.status === 302 && (await dir.users.get("founder")) !== null, "POST /auth/username creates founder during settingUp");
  }

  // 5. devSignIn: missing params -> 400 exact text; github groups/email/verified/picture/name vs oidc (no groups kind) & empty name
  {
    const sql = memory();
    const dir = new Directory(sql, { admins: ["koomen"], providers: ["github", "oidc"] });
    await Effect.runPromise(dir.config.set(ADMIN, "usernames", "github"));
    // Only the group github_org:acme signs in, so ONLY a devSignIn that parses ?group=acme into github_org:acme is allowed to join!
    await Effect.runPromise(dir.rules.set(ADMIN, { kind: "github_org", value: "acme" }));
    await Effect.runPromise(dir.setSignIn(ADMIN, "group"));
    const platform = makePlatform(dir);

    // Missing provider / subject / handle -> 400 "Not enough" with exact guidance text
    for (const q of ["subject=1&handle=x", "provider=github&handle=x", "provider=github&subject=1"]) {
      const rMissing = await runRoute(devSignIn, new Request(`http://localhost:4712/auth/dev?${q}`), platform);
      const html = await rMissing.text();
      check(
        rMissing.status === 400 &&
          html.includes("Not enough") &&
          html.includes("Give the pretend identity's provider=, subject= and handle=."),
        `devSignIn missing param (${q}) returns 400 'Not enough'`
      );
    }

    // Empty handle= is allowed past param check and reaches refusedPage (403 with subject ID) when the group has no such person
    const rEmptyHandle = await runRoute(
      devSignIn,
      new Request("http://localhost:4712/auth/dev?provider=github&subject=sub-empty&handle="),
      platform
    );
    check(
      rEmptyHandle.status === 403 && (await rEmptyHandle.text()).includes("<b>sub-empty</b>"),
      "devSignIn allows empty handle= and renders refusedPage with subject ID"
    );

    // GitHub devSignIn with group=acme, email, picture, name -> is in the group github_org:acme and persists all fields!
    const pic = "https://avatars.githubusercontent.com/u/77";
    const rGh = await runRoute(
      devSignIn,
      new Request(
        `http://localhost:4712/auth/dev?provider=github&subject=dev-gh-1&handle=devg&name=Dev+G&email=DevG@example.com&group=acme&picture=${encodeURIComponent(pic)}&next=/welcome`
      ),
      platform
    );
    const devgUser = await dir.users.get("devg");
    const devgIds = await dir.identities.of("devg");
    const devgEmails = await dir.identities.emailsOf("devg");
    check(
      rGh.status === 302 &&
        rGh.headers.get("location") === "/welcome" &&
        devgUser?.name === "Dev G" &&
        devgUser?.avatar === pic &&
        devgIds[0]?.groups?.includes(groupOf("github_org", "acme")) &&
        devgEmails.includes("devg@example.com"),
      "devSignIn forwards github group, name, verified email, and safeAvatar picture"
    );

    // GitHub devSignIn with verified=0 and no name= -> stores NO verified email and falls back name to login
    const rUnverified = await runRoute(
      devSignIn,
      new Request(
        "http://localhost:4712/auth/dev?provider=github&subject=dev-gh-2&handle=devu&email=devu@example.com&verified=0&group=acme"
      ),
      platform
    );
    const devuUser = await dir.users.get("devu");
    const devuEmails = await dir.identities.emailsOf("devu");
    check(
      rUnverified.status === 302 && devuUser?.name === "devu" && devuEmails.length === 0,
      "devSignIn honors verified=0 (does not store unverified email) and handles missing name="
    );

    // OIDC provider (no info.groups.kind!) with group=ignored and an empty name= -> groups must be [] and name null!
    await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
    await Effect.runPromise(dir.config.set(ADMIN, "usernames", "choose"));
    const rOidc = await runRoute(
      devSignIn,
      new Request(
        "http://localhost:4712/auth/dev?provider=oidc&subject=dev-oidc-1&handle=o@example.com&group=ignored&name=&email=o@example.com"
      ),
      platform
    );
    // (The join cookie, with the port in its name on localhost, is `<claims>.<mac>`, the claims base64url JSON: signed.ts.)
    const claims = cookiePairOf(rOidc.headers, "erga_join_4712=").split("=")[1]!.split(".")[0]!;
    const joined = JSON.parse(Buffer.from(claims, "base64url").toString()).v.v as Vouched;
    check(
      rOidc.status === 302 && rOidc.headers.get("location") === "/auth/username" && joined.groups?.length === 0 && joined.name === null,
      "devSignIn on a provider without groups ignores group=, and an empty name= is no name"
    );
  }

  // 6. Only the one rule that is set lets a person in, at a first sign-in and at each later one: an invite makes no
  // account outside the group under `group` (an admin's does), the group's member makes none under `people`, and a
  // change of the group or of the rule, or a place on the list taken away, refuses the next sign-in of an account.
  {
    const dir = new Directory(memory(), { admins: ["koomen"], providers: ["github", "google"] });
    await Effect.runPromise(dir.config.set(ADMIN, "usernames", "github"));
    const platform = makePlatform(dir);
    const req = new Request(`${ORIGIN}/auth/callback`);
    const gh = (handle: string, orgs: string[] = []): Vouched => ({
      provider: "github",
      subject: `s-${handle}`,
      handle,
      name: handle,
      emails: [],
      groups: orgs.map((o) => groupOf("github_org", o)),
    });
    /** "in", or the status of the page that refuses. */
    const signIn = async (v: Vouched) => {
      const end = await runOn(vouchedSignIn(platform, req, v, "/docs", {}), req, platform);
      return "identity" in end ? "in" : toWeb(ended(end, req, "/docs")).status;
    };
    /** An account's role and whether it is on the list, or null with no account. */
    const account = async (login: string) => {
      const u = await dir.users.get(login, { fresh: true });
      return u ? `${u.role}, ${u.access ? "listed" : "not listed"}` : null;
    };
    const ivy = await Effect.runPromise(dir.people.add(ADMIN, { provider: "github", handle: "ivy", subject: "s-ivy" }, "user"));
    await Effect.runPromise(dir.people.add(ADMIN, { provider: "github", handle: "amy", subject: "s-amy" }, "admin"));
    await Effect.runPromise(dir.rules.set(ADMIN, { kind: "github_org", value: "acme" }));
    await Effect.runPromise(dir.setSignIn(ADMIN, "group"));
    check(
      (await signIn(gh("ivy"))) === 403 &&
        (await signIn(gh("ivy", ["other"]))) === 403 &&
        (await account("ivy")) === null &&
        (await dir.people.get(ivy.id)) !== null,
      "under `group` an invited user outside the group makes no account at their first sign-in, and their invite waits"
    );
    check(
      (await signIn(gh("mel", ["acme"]))) === "in" && (await account("mel")) === "user, not listed",
      "under `group` the group's member comes in, as a user who is not listed"
    );
    check((await signIn(gh("amy"))) === "in" && (await account("amy"))?.startsWith("admin"), "an invited admin joins outside the group");

    await Effect.runPromise(dir.rules.set(ADMIN, { kind: "github_org", value: "other" }));
    check(
      (await signIn(gh("mel", ["acme"]))) === 403,
      "another group in its place refuses the next sign-in of the group's member of before"
    );
    check(
      (await signIn(gh("ivy", ["other"]))) === "in" && (await account("ivy")) === "user, listed",
      "an invited user in the group joins, as a listed user"
    );
    await Effect.runPromise(dir.rules.clear(ADMIN));
    check(
      (await signIn(gh("mel", ["acme"]))) === 403 && (await signIn(gh("ivy", ["other"]))) === 403 && (await signIn(gh("amy"))) === "in",
      "under `group` with no group only admins sign in: neither the member of before nor a listed user"
    );

    await Effect.runPromise(dir.rules.set(ADMIN, { kind: "github_org", value: "acme" }));
    await Effect.runPromise(dir.setSignIn(ADMIN, "people"));
    check(
      (await signIn(gh("ivy", ["other"]))) === "in" &&
        (await signIn(gh("mel", ["acme"]))) === 403 &&
        (await signIn(gh("sam", ["acme"]))) === 403 &&
        (await account("sam")) === null,
      "under `people` only the listed sign in: the group's member with an account is refused, and one with none makes none"
    );
    await Effect.runPromise(dir.users.unlist(ADMIN, "ivy"));
    check(
      (await signIn(gh("ivy", ["other"]))) === 403 && (await account("ivy")) === "user, not listed",
      "a user taken off the list is refused at their next sign-in, and their account stays"
    );
    await Effect.runPromise(dir.users.add(ADMIN, "ivy"));
    check((await signIn(gh("ivy", ["other"]))) === "in", "a user listed again signs in again");

    await Effect.runPromise(dir.setSignIn(ADMIN, "anyone"));
    check(
      (await signIn(gh("mel", ["acme"]))) === "in" && (await signIn(gh("sam"))) === "in" && (await account("sam")) === "user, not listed",
      "under `anyone` everybody signs in, and a new account is not listed"
    );
  }

  // 7. On a members-only (single sign-on) server a new member's first sign-in makes their account at once, named by
  // their address's prefix, whatever the usernames rule says: no username step. A name that is taken asks.
  {
    const dir = new Directory(memory(), { admins: ["koomen"], providers: ["sso"] });
    const platform = { ...makePlatform(dir), signIn: { mode: "gate", devLogin: null } } as unknown as Platform;
    const req = new Request(`${ORIGIN}/auth/sso`);
    const member = (sub: string, email: string): Vouched => ({
      provider: "sso",
      subject: sub,
      handle: email,
      name: null,
      emails: [{ email, verified: true }],
    });
    const first = await runOn(vouchedSignIn(platform, req, member("sub-ana", "Ana.B@example.com"), "/docs", {}), req, platform);
    check(
      "identity" in first && first.next === undefined && (await dir.identities.find("sso", "sub-ana"))?.login === "ana-b",
      "with single sign-on a new member's first sign-in makes the account of their address's prefix, with no username step"
    );
    const taken = await runOn(vouchedSignIn(platform, req, member("sub-ana-2", "ana.b@other.example"), "/docs", {}), req, platform);
    check(
      "identity" in taken && taken.next === "/auth/username" && (await dir.identities.find("sso", "sub-ana-2")) === null,
      "with single sign-on a prefix that an account holds goes to the username step, and makes no account"
    );
    // Neither a deploy's own default (SERVER_DEFAULTS) nor a rule stored before changes it: always the prefix.
    for (const [sub, set] of [
      ["sub-cy", "default"],
      ["sub-dee", "stored"],
    ] as const) {
      const preset = new Directory(memory(), { admins: ["koomen"], providers: ["sso"], defaults: { usernames: "choose" } });
      if (set == "stored") await Effect.runPromise(preset.config.set(ADMIN, "usernames", "choose"));
      const presetPlatform = { ...platform, directory: preset } as unknown as Platform;
      const email = `${sub.slice(4)}@example.com`;
      const end = await runOn(vouchedSignIn(presetPlatform, req, member(sub, email), "/docs", {}), req, presetPlatform);
      check(
        "identity" in end && end.next === undefined && (await preset.identities.find("sso", sub))?.login === sub.slice(4),
        `with single sign-on a ${set} usernames rule of choose still names a new member by their address's prefix`
      );
    }
  }
}
