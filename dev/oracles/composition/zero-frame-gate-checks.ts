// Gate-layer zero-frame-credentials & session boundary checks for `composition.zero-frame-credentials`.
// Pure helper imported only by `dev/oracles/composition/zero-frame-credentials.ts` (no defineOracle).

import {
  ACCESS_SIGN_OUT,
  after,
  CALLBACK,
  callerOf,
  DEVICE_DONE,
  edge,
  gate,
  HEALTH,
  open,
  type Proven,
  pass,
  REFRESH,
  SERVER,
  SIGN_IN,
  SIGN_IN_DAYS,
  SIGNED_OUT_AT,
  seal,
  signedIn,
} from "../../../gate/core.ts";
import { APP_HOST, PAGES_DOMAIN, PLAN_KEY, PLAN_NOW_MS, PLAN_NOW_S, planGateConfig, planPort, planReq } from "../plan/phases.ts";

export interface ZeroCredConfig {
  readonly signIn: "oauth-open" | "sso-oidc" | "sso-access";
  readonly docSuffix: number;
}

const FRAME_COOKIE_RE = /(__Host-vouch|member|nonce|__Host-erga-pass)=/;

function check(failures: string[], cond: boolean, msg: string): void {
  if (!cond) failures.push(msg);
}

function cookieValue(setCookies: readonly string[], name: string): string | null {
  for (const c of setCookies) {
    if (c.startsWith(`${name}=`)) return c.slice(name.length + 1).split(";")[0] ?? "";
  }
  return null;
}

export async function checkGateBoundaries(
  plan: ZeroCredConfig,
  docId: string,
  adaSub: string,
  failures: string[]
): Promise<{ setsFrameCookie: boolean; usesGateHandoff: boolean }> {
  let setsFrameCookie = false;
  let usesGateHandoff = false;

  const isAccess = plan.signIn === "sso-access";
  const isOpen = plan.signIn === "oauth-open";
  let nextAccess: Proven = { kind: "none" };
  const basePort = planPort();
  const port = isAccess ? { ...basePort, access: () => nextAccess } : basePort;

  const cfg = planGateConfig({
    open: isOpen,
    sites: ["pub.example.org"],
    health: HEALTH,
    idp: isAccess
      ? "access"
      : {
          sso: {
            authorize: "https://idp.example.com/auth",
            client: "cid",
            scope: "openid email profile",
            end: "https://idp.example.com/logout",
            more: { hd: "example.com" },
          },
        },
  });

  const validShellVal = await seal(
    port,
    PLAN_KEY,
    "s",
    { p: "sso", sub: adaSub, email: "ada@example.com", name: "Ada", i: PLAN_NOW_MS },
    PLAN_NOW_S + 3600
  );
  const validAgentVal = await seal(port, PLAN_KEY, "a", { p: "sso", sub: adaSub, g: "grant-1" }, PLAN_NOW_S + 3600);
  const validRefreshVal = await seal(port, PLAN_KEY, "q", { p: "sso", sub: adaSub, g: "grant-1" }, PLAN_NOW_S + 3600);

  // 1. Content host forwards NOBODY with zero cookies and strips/ignores attacker cookies & Bearer tokens.
  const contentHost = `${docId}-ada.${PAGES_DOMAIN}`;
  const contentAns = await gate(
    planReq({
      method: "GET",
      host: contentHost,
      path: `/ada/doc-${plan.docSuffix}/index.html`,
      headers: {
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "iframe",
        authorization: `Bearer ${validAgentVal}`,
      },
      cookies: { "__Host-erga": [validShellVal], "__Host-vouch": ["x"], member: ["y"] },
    }),
    cfg,
    port
  );
  if (contentAns.do === "respond") {
    if (contentAns.cookies.length > 0) setsFrameCookie = true;
    if (contentAns.body.includes("/_edge/vouch") || contentAns.body.includes(`accept.${PAGES_DOMAIN}`)) usesGateHandoff = true;
  }
  check(
    failures,
    contentAns.do === "forward" && contentAns.caller.kind === "none" && contentAns.cookies.length === 0,
    `content host must forward nobody with 0 cookies: ${JSON.stringify(contentAns)}`
  );

  // /_edge/* on content host 404s; dupQuery 400s across gate(), pass(), edge(); privateHost routes to privateGate; agents metadata handled.
  const contentVouch = await gate(planReq({ host: contentHost, path: "/_edge/vouch" }), cfg, port);
  const dupGate = await gate(planReq({ host: contentHost, path: "/index.html", dupQuery: true }), cfg, port);
  const dupPass = await pass(planReq({ host: APP_HOST, path: "/documents", dupQuery: true }), cfg, port);
  const dupEdge = await edge(planReq({ host: APP_HOST, path: SIGN_IN, dupQuery: true }), cfg, port);
  const passOwn = await pass(planReq({ host: APP_HOST, path: "/_edge/sign-in" }), cfg, port);
  const siteAns = await gate(planReq({ host: "pub.example.org", path: "/" }), cfg, port);
  const unknownAns = await gate(planReq({ host: "evil.example.net", path: "/" }), cfg, port);
  const privCfg = { ...cfg, privateHost: "mcp.app.example.com" };
  const privMeta = await gate(planReq({ host: "mcp.app.example.com", path: SERVER }), privCfg, port);
  const privOther = await gate(planReq({ host: "mcp.app.example.com", path: "/documents" }), privCfg, port);
  const shellMeta = await gate(planReq({ host: APP_HOST, path: SERVER }), cfg, port);
  check(
    failures,
    contentVouch.do === "respond" &&
      contentVouch.status === 404 &&
      dupGate.do === "respond" &&
      dupGate.status === 400 &&
      dupGate.body === "Bad request" &&
      dupPass.do === "respond" &&
      dupPass.status === 400 &&
      dupEdge != null &&
      dupEdge.do === "respond" &&
      dupEdge.status === 400 &&
      passOwn.do === "respond" &&
      passOwn.status === 404 &&
      siteAns.do === "forward" &&
      siteAns.caller.kind === "none" &&
      unknownAns.do === "respond" &&
      unknownAns.status === 404 &&
      privMeta.do === "respond" &&
      (isAccess ? privMeta.status === 404 : privMeta.status === 200) &&
      privOther.do === "respond" &&
      privOther.status === 404 &&
      shellMeta.do === "respond" &&
      (isAccess ? shellMeta.status === 401 : shellMeta.status === 200),
    "content/dupQuery/site/unknown/privateHost/metadata gate checks failed"
  );

  // Health endpoint: GET/HEAD forward nobody; POST requires auth when closed.
  const healthGet = await gate(planReq({ method: "GET", path: HEALTH }), cfg, port);
  const healthHead = await gate(planReq({ method: "HEAD", path: HEALTH }), cfg, port);
  const healthPost = await gate(planReq({ method: "POST", path: HEALTH }), cfg, port);
  check(
    failures,
    healthGet.do === "forward" &&
      healthGet.caller.kind === "none" &&
      healthHead.do === "forward" &&
      healthHead.caller.kind === "none" &&
      (isOpen ? healthPost.do === "forward" : healthPost.do === "respond" && healthPost.status === 401),
    "health GET/HEAD/POST gate check failed"
  );

  // 2. Sign-in, callback, and signedIn() boundaries.
  const stateVal = await seal(
    port,
    PLAN_KEY,
    "i",
    { s: "st1", v: "v".repeat(44), x: `/ada/doc-${plan.docSuffix}`, p: "sso", t: "probe" },
    PLAN_NOW_S + 600
  );

  if (!isAccess) {
    // Sign-in WITH __Host-out sets prompt=select_account; WITHOUT __Host-out omits prompt; bad x dropped; valid x preserved.
    const startWithOut = await gate(
      planReq({
        path: SIGN_IN,
        query: { next: `/ada/doc-${plan.docSuffix}`, x: "probe" },
        cookies: { "__Host-out": ["1"] },
        id: "req-signin-1",
      }),
      cfg,
      port
    );
    const startPlain = await gate(planReq({ path: SIGN_IN, query: { x: "BAD!" }, id: "req-signin-plain" }), cfg, port);
    check(
      failures,
      startWithOut.do === "respond" &&
        startWithOut.status === 302 &&
        startWithOut.cookies.length === 1 &&
        startWithOut.cookies[0]!.startsWith("__Host-signin=") &&
        !FRAME_COOKIE_RE.test(startWithOut.cookies[0]!) &&
        startPlain.do === "respond" &&
        startPlain.status === 302 &&
        !startPlain.headers.location?.includes("prompt=select_account"),
      `signIn start bad: ${JSON.stringify(startWithOut)}`
    );
    if (startWithOut.do === "respond" && startPlain.do === "respond") {
      const loc = new URL(startWithOut.headers.location ?? "https://invalid.invalid/");
      check(
        failures,
        loc.origin === "https://idp.example.com" &&
          loc.searchParams.get("response_type") === "code" &&
          loc.searchParams.get("client_id") === "cid" &&
          loc.searchParams.get("redirect_uri") === `https://${APP_HOST}${CALLBACK}` &&
          loc.searchParams.get("code_challenge_method") === "S256" &&
          loc.searchParams.get("prompt") === "select_account" &&
          loc.searchParams.get("hd") === "example.com" &&
          (loc.searchParams.get("state")?.length ?? 0) === 32,
        `signIn redirect params bad: ${loc.href}`
      );
      const mintedState = cookieValue(startWithOut.cookies, "__Host-signin")!;
      const plainState = cookieValue(startPlain.cookies, "__Host-signin")!;
      const plainOpened = await open<{ t: string }>(port, PLAN_KEY, "i", plainState, PLAN_NOW_S);
      const joined = await gate(
        planReq({
          path: SIGN_IN,
          query: { idp: "sso", next: "/documents", x: "probe" },
          cookies: { "__Host-signin": [mintedState] },
          id: "req-signin-2",
        }),
        cfg,
        port
      );
      const joinedLoc = joined.do === "respond" ? new URL(joined.headers.location ?? "https://invalid.invalid/") : null;
      check(
        failures,
        plainOpened?.t === "" &&
          joinedLoc?.searchParams.get("state") === loc.searchParams.get("state") &&
          joinedLoc?.searchParams.get("code_challenge") === loc.searchParams.get("code_challenge"),
        "signIn join/bad-x check failed"
      );
    }

    // Framed sign-in 401; POST /_edge/sign-in, unknown idp, /_edge/other, and multi-idp without ?idp 404.
    const framedSignIn = await gate(planReq({ path: SIGN_IN, headers: { "sec-fetch-dest": "iframe" } }), cfg, port);
    const postSignIn = await gate(planReq({ method: "POST", path: SIGN_IN }), cfg, port);
    const badIdp = await gate(planReq({ path: SIGN_IN, query: { idp: "nope" } }), cfg, port);
    const protoIdp = await gate(planReq({ path: SIGN_IN, query: { idp: "toString" } }), cfg, port);
    const badEdge = await gate(planReq({ path: "/_edge/other" }), cfg, port);
    const multiIdpCfg = {
      ...cfg,
      idp: {
        a: { authorize: "https://a.example.com/auth", client: "a", scope: "openid" },
        b: { authorize: "https://b.example.com/auth", client: "b", scope: "openid" },
      },
    };
    const multiNoParam = await gate(planReq({ path: SIGN_IN }), multiIdpCfg, port);
    check(
      failures,
      framedSignIn.do === "respond" &&
        framedSignIn.status === 401 &&
        postSignIn.do === "respond" &&
        postSignIn.status === 404 &&
        badIdp.do === "respond" &&
        badIdp.status === 404 &&
        protoIdp.do === "respond" &&
        protoIdp.status === 404 &&
        badEdge.do === "respond" &&
        badEdge.status === 404 &&
        multiNoParam.do === "respond" &&
        multiNoParam.status === 404,
      "framed/POST/badIdp/proto/multiIdp/badEdge sign-in checks failed"
    );

    // Callback: exchange, error (with & without chooser), expired (signed out -> 400, signed in -> 302 /).
    const cbEx = await gate(
      planReq({
        path: CALLBACK,
        query: { code: "code-1", state: "st1", iss: "https://idp.example.com" },
        cookies: { "__Host-signin": [stateVal] },
      }),
      cfg,
      port
    );
    check(
      failures,
      cbEx.do === "exchange" &&
        cbEx.idp === "sso" &&
        cbEx.code === "code-1" &&
        cbEx.verifier === "v".repeat(44) &&
        cbEx.redirect === `https://${APP_HOST}${CALLBACK}` &&
        cbEx.next === `/ada/doc-${plan.docSuffix}` &&
        cbEx.x === "probe" &&
        cbEx.iss === "https://idp.example.com",
      `callback exchange bad: ${JSON.stringify(cbEx)}`
    );

    const cbErrNoChooser = await gate(
      planReq({ path: CALLBACK, query: { error: "access_denied", state: "st1" }, cookies: { "__Host-signin": [stateVal] } }),
      cfg,
      port
    );
    const cbErrChooser = await gate(
      planReq({ path: CALLBACK, query: { state: "st1" }, cookies: { "__Host-signin": [stateVal] } }),
      { ...cfg, chooser: "/auth/sign-in" },
      port
    );
    const cbExpired = await gate(planReq({ path: CALLBACK, query: { code: "ok", state: "wrong" } }), cfg, port);
    const cbAlreadyIn = await gate(
      planReq({ path: CALLBACK, query: { code: "ok", state: "wrong" }, cookies: { "__Host-erga": [validShellVal] } }),
      cfg,
      port
    );
    check(
      failures,
      cbErrNoChooser.do === "respond" &&
        cbErrNoChooser.status === 403 &&
        cbErrNoChooser.cookies.some((c) => c.startsWith("__Host-signin=;")) &&
        cbErrChooser.do === "respond" &&
        cbErrChooser.status === 302 &&
        Boolean(cbErrChooser.headers.location?.startsWith("/auth/sign-in?")) &&
        Boolean(cbErrChooser.headers.location?.includes("canceled=")) &&
        cbExpired.do === "respond" &&
        cbExpired.status === 400 &&
        cbExpired.body === "This sign-in expired. Start again." &&
        cbAlreadyIn.do === "respond" &&
        cbAlreadyIn.status === 302 &&
        cbAlreadyIn.headers.location === "/",
      "callback error/expired/already-signed-in checks failed"
    );

    // signedIn() positive (custom hours + default hours + explicit next + nullish email/name) and negative guards.
    const si = await signedIn(
      planReq({ method: "GET", path: CALLBACK, query: { state: "st1", code: "ok" }, cookies: { "__Host-signin": [stateVal] } }),
      { ...cfg, hours: 12 },
      port,
      { p: "sso", sub: adaSub, email: "ada@example.com", name: "Ada" }
    );
    if (si.do === "respond" && si.cookies.some((c) => FRAME_COOKIE_RE.test(c))) setsFrameCookie = true;
    const shellCookieVal = si.do === "respond" ? cookieValue(si.cookies, "__Host-erga") : null;
    const openedShell = shellCookieVal
      ? await open<{ p: string; sub: string; email: string; name: string; i: number }>(port, PLAN_KEY, "s", shellCookieVal, PLAN_NOW_S)
      : null;
    check(
      failures,
      si.do === "respond" &&
        si.status === 302 &&
        si.headers.location === `/ada/doc-${plan.docSuffix}` &&
        si.cookies.length === 3 &&
        si.cookies[0]!.includes("Max-Age=43200") &&
        si.cookies[1]!.startsWith("__Host-signin=;") &&
        si.cookies[1]!.includes("Max-Age=0") &&
        si.cookies[2]!.startsWith("__Host-out=;") &&
        si.cookies[2]!.includes("Max-Age=0") &&
        openedShell != null &&
        openedShell.p === "sso" &&
        openedShell.sub === adaSub &&
        openedShell.email === "ada@example.com" &&
        openedShell.name === "Ada" &&
        openedShell.i === PLAN_NOW_MS &&
        openedShell.e === PLAN_NOW_S + 12 * 3600,
      `signedIn positive check failed: ${JSON.stringify(si)}`
    );

    const siDefault = await signedIn(
      planReq({ method: "GET", path: CALLBACK, query: { state: "st1", code: "ok" }, cookies: { "__Host-signin": [stateVal] } }),
      cfg,
      port,
      { p: "sso", sub: adaSub, email: undefined as unknown as string, name: undefined as unknown as string },
      "/custom-next"
    );
    const defVal = siDefault.do === "respond" ? cookieValue(siDefault.cookies, "__Host-erga") : null;
    const defOpened = defVal ? await open<{ email: string; name: string }>(port, PLAN_KEY, "s", defVal, PLAN_NOW_S) : null;
    check(
      failures,
      siDefault.do === "respond" &&
        siDefault.status === 302 &&
        siDefault.headers.location === "/custom-next" &&
        siDefault.cookies[0]!.includes(`Max-Age=${SIGN_IN_DAYS * 24 * 3600}`) &&
        defOpened?.email === "" &&
        defOpened?.name === "",
      "signedIn default hours/next/empty-fields check failed"
    );

    const badSignedIns = [
      await signedIn(
        planReq({ method: "POST", path: CALLBACK, query: { state: "st1" }, cookies: { "__Host-signin": [stateVal] } }),
        cfg,
        port,
        { p: "sso", sub: adaSub, email: "a@example.com", name: "Ada" }
      ),
      await signedIn(
        planReq({ method: "GET", host: contentHost, path: CALLBACK, query: { state: "st1" }, cookies: { "__Host-signin": [stateVal] } }),
        cfg,
        port,
        { p: "sso", sub: adaSub, email: "a@example.com", name: "Ada" }
      ),
      await signedIn(
        planReq({ method: "GET", path: "/other", query: { state: "st1" }, cookies: { "__Host-signin": [stateVal] } }),
        cfg,
        port,
        { p: "sso", sub: adaSub, email: "a@example.com", name: "Ada" }
      ),
      await signedIn(
        planReq({ method: "GET", path: CALLBACK, query: { state: "wrong" }, cookies: { "__Host-signin": [stateVal] } }),
        cfg,
        port,
        { p: "sso", sub: adaSub, email: "a@example.com", name: "Ada" }
      ),
      await signedIn(
        planReq({ method: "GET", path: CALLBACK, query: { state: "st1" }, cookies: { "__Host-signin": [stateVal] } }),
        cfg,
        port,
        { p: "other-idp", sub: adaSub, email: "a@example.com", name: "Ada" }
      ),
      await signedIn(
        planReq({ method: "GET", path: CALLBACK, query: { state: "st1" }, cookies: { "__Host-signin": [stateVal] } }),
        cfg,
        port,
        { p: "sso", sub: "", email: "a@example.com", name: "Ada" }
      ),
    ];
    for (let idx = 0; idx < badSignedIns.length; idx++) {
      const ans = badSignedIns[idx]!;
      check(
        failures,
        ans.do === "respond" &&
          ans.status === 400 &&
          ans.body === "This sign-in expired. Start again." &&
          cookieValue(ans.cookies, "__Host-erga") === null &&
          (idx < 4 || ans.cookies.some((c) => c.startsWith("__Host-signin=;") && c.includes("Max-Age=0"))),
        `signedIn negative guard ${idx} failed`
      );
    }
  } else {
    // Under Cloudflare Access.
    const accSignIn = await gate(planReq({ path: SIGN_IN }), cfg, port);
    const accCb = await gate(planReq({ path: CALLBACK, query: { state: "st1", code: "ok" } }), cfg, port);
    const accSignedIn = await signedIn(
      planReq({ path: CALLBACK, query: { state: "st1" }, cookies: { "__Host-signin": [stateVal] } }),
      cfg,
      port,
      { p: "sso", sub: adaSub, email: "ada@example.com", name: "Ada" }
    );
    const accSignedOut = await gate(planReq({ path: SIGNED_OUT_AT }), cfg, port);
    const accAfterOut = await after(planReq({ path: "/auth/logout" }), cfg, port, "out", { kind: "none" });
    nextAccess = { kind: "person", p: "access", sub: adaSub, email: "ada@example.com", name: "Ada", i: PLAN_NOW_MS, e: PLAN_NOW_S + 3600 };
    const accPerson = await gate(planReq({ path: "/documents" }), cfg, port);
    nextAccess = { kind: "agent", p: "access", sub: adaSub, g: "g1", c: "cid" };
    const accAgentOn = await gate(planReq({ path: "/documents" }), cfg, port);
    const accAgentOff = await gate(planReq({ path: "/documents" }), { ...cfg, agents: "off" }, port);
    nextAccess = { kind: "none" };
    const accAnon = await gate(planReq({ path: "/documents", headers: { "sec-fetch-dest": "document" } }), cfg, port);
    const accNoHook = await callerOf(planReq({ path: "/documents" }), cfg, basePort);
    check(
      failures,
      accSignIn.do === "respond" &&
        accSignIn.status === 404 &&
        accCb.do === "respond" &&
        accCb.status === 404 &&
        accSignedIn.do === "respond" &&
        accSignedIn.status === 400 &&
        accSignedOut.do === "respond" &&
        accSignedOut.status === 302 &&
        accSignedOut.headers.location === ACCESS_SIGN_OUT &&
        accAfterOut != null &&
        accAfterOut.cookies.length === 0 &&
        accPerson.do === "forward" &&
        accPerson.caller.kind === "person" &&
        accAgentOn.do === "forward" &&
        accAgentOn.caller.kind === "agent" &&
        accAgentOff.do === "respond" &&
        accAgentOff.status === 401 &&
        accAnon.do === "respond" &&
        accAnon.status === 401 &&
        accNoHook !== "bad" &&
        accNoHook.kind === "none",
      "sso-access gate boundaries failed"
    );
  }

  // 3. Shell unauthenticated, authenticated, CSRF, Bearer, /oauth/authorize, /auth/signed-out, and after().
  const anonPage = await gate(planReq({ path: `/ada/doc-${plan.docSuffix}`, headers: { "sec-fetch-dest": "document" } }), cfg, port);
  if (isOpen) {
    check(failures, anonPage.do === "forward" && anonPage.caller.kind === "none", "oauth-open anon page must forward nobody");
  } else if (isAccess) {
    check(failures, anonPage.do === "respond" && anonPage.status === 401, "sso-access anon page must 401");
  } else {
    check(
      failures,
      anonPage.do === "respond" &&
        anonPage.status === 302 &&
        anonPage.headers.location === `${SIGN_IN}?next=%2Fada%2Fdoc-${plan.docSuffix}`,
      `sso-oidc anon page must redirect to sign-in: ${JSON.stringify(anonPage)}`
    );
    const anonChooser = await gate(
      planReq({ path: "/documents", headers: { "sec-fetch-dest": "document" } }),
      { ...cfg, chooser: "/auth/sign-in" },
      port
    );
    const anonFramed = await gate(planReq({ path: "/documents", headers: { "sec-fetch-dest": "iframe" } }), cfg, port);
    const anonApiOff = await gate(planReq({ path: "/api/tools/read" }), { ...cfg, agents: "off" }, port);
    const signedOutHtml = await gate(planReq({ path: SIGNED_OUT_AT }), cfg, port);
    const signedOutAuthed = await gate(planReq({ path: SIGNED_OUT_AT, cookies: { "__Host-erga": [validShellVal] } }), cfg, port);
    const signedOutEnd = await gate(planReq({ path: SIGNED_OUT_AT, query: { end: "" } }), cfg, port);
    const noEndCfg = { ...cfg, idp: { sso: { authorize: "https://idp.example.com/auth", client: "cid", scope: "openid" } } };
    const signedOutNoEnd = await gate(planReq({ path: SIGNED_OUT_AT, query: { end: "" } }), noEndCfg, port);
    check(
      failures,
      anonChooser.do === "respond" &&
        anonChooser.status === 302 &&
        anonChooser.headers.location === "/auth/sign-in?next=%2Fdocuments" &&
        anonFramed.do === "respond" &&
        anonFramed.status === 401 &&
        anonApiOff.do === "respond" &&
        anonApiOff.status === 401 &&
        anonApiOff.body === "Sign in first." &&
        anonApiOff.headers["www-authenticate"] === 'Bearer realm="erga"' &&
        signedOutHtml.do === "respond" &&
        signedOutHtml.status === 200 &&
        signedOutHtml.headers["content-type"] === "text/html; charset=utf-8" &&
        Boolean(signedOutHtml.headers["content-security-policy"]?.includes("frame-ancestors 'none'")) &&
        signedOutHtml.body.includes("You signed out") &&
        signedOutAuthed.do === "forward" &&
        signedOutAuthed.caller.kind === "person" &&
        signedOutEnd.do === "respond" &&
        signedOutEnd.status === 302 &&
        Boolean(signedOutEnd.headers.location?.startsWith("https://idp.example.com/logout?")) &&
        Boolean(signedOutEnd.headers.location?.includes("post_logout_redirect_uri=")) &&
        signedOutNoEnd.do === "respond" &&
        signedOutNoEnd.status === 200,
      "sso-oidc chooser/framed/signed-out checks failed"
    );
  }

  if (!isAccess) {
    const authedGet = await gate(planReq({ path: `/ada/doc-${plan.docSuffix}`, cookies: { "__Host-erga": [validShellVal] } }), cfg, port);
    const csrfBlocked = await gate(
      planReq({
        method: "POST",
        path: "/api/tools/write",
        headers: { "sec-fetch-site": "cross-site" },
        cookies: { "__Host-erga": [validShellVal] },
      }),
      cfg,
      port
    );
    const badBearer = await gate(planReq({ path: "/api/tools/read", headers: { authorization: "Bearer bad" } }), cfg, port);
    const emptyBearer = await gate(planReq({ path: "/api/tools/read", headers: { authorization: "Bearer " } }), cfg, port);
    const okBearer = await gate(planReq({ path: "/api/tools/read", headers: { authorization: `Bearer ${validAgentVal}` } }), cfg, port);
    const offBearer = await gate(
      planReq({ path: "/api/tools/read", headers: { authorization: `Bearer ${validAgentVal}` } }),
      { ...cfg, agents: "off" },
      port
    );
    const refreshOk = await gate(
      planReq({ method: "POST", path: REFRESH, headers: { authorization: `Bearer ${validRefreshVal}` } }),
      cfg,
      port
    );
    const refreshNoAuth = await gate(planReq({ method: "POST", path: REFRESH }), cfg, port);
    const agentAuthz = await gate(planReq({ path: "/oauth/authorize", headers: { authorization: `Bearer ${validAgentVal}` } }), cfg, port);
    const agentDevDone = await gate(planReq({ path: DEVICE_DONE, headers: { authorization: `Bearer ${validAgentVal}` } }), cfg, port);
    const authzDelete = await gate(
      planReq({ method: "DELETE", path: "/oauth/authorize", cookies: { "__Host-erga": [validShellVal] } }),
      cfg,
      port
    );
    const authzAnonApi = await gate(planReq({ path: "/oauth/authorize" }), cfg, port);
    const authzAnonPage = await gate(planReq({ path: "/oauth/authorize", headers: { "sec-fetch-dest": "document" } }), cfg, port);
    const authzBad = await gate(planReq({ path: "/oauth/authorize", cookies: { "__Host-erga": [validShellVal] } }), cfg, port);
    const authzGood = await gate(
      planReq({
        path: "/oauth/authorize",
        query: {
          response_type: "code",
          client_id: "c1",
          redirect_uri: "http://127.0.0.1:4321/cb",
          code_challenge: "a".repeat(43),
          code_challenge_method: "S256",
        },
        cookies: { "__Host-erga": [validShellVal] },
      }),
      cfg,
      port
    );
    const blockedMcp = await gate(planReq({ path: "/mcp", cookies: { "__Host-erga": [validShellVal] } }), { ...cfg, agents: "off" }, port);
    const afterNull = await after(planReq({ path: "/documents" }), cfg, port, null, { kind: "none" });
    const afterOut = await after(planReq({ path: "/auth/logout" }), cfg, port, "out", { kind: "none" });
    const afterOutContent = await after(planReq({ host: contentHost, path: "/auth/logout" }), cfg, port, "out", { kind: "none" });
    const personCaller: Proven = {
      kind: "person",
      p: "sso",
      sub: adaSub,
      email: "ada@example.com",
      name: "Ada",
      i: PLAN_NOW_MS,
      e: PLAN_NOW_S + 3600,
    };
    const afterTokenOn = await after(
      planReq({ method: "POST", path: "/tokens/new" }),
      cfg,
      port,
      `token g1 ${PLAN_NOW_S + 3600}`,
      personCaller
    );
    const afterTokenOff = await after(
      planReq({ method: "POST", path: "/tokens/new" }),
      { ...cfg, agents: "off" },
      port,
      `token g1 ${PLAN_NOW_S + 3600}`,
      personCaller
    );
    const callerDirect = await callerOf(planReq({ path: "/documents", cookies: { "__Host-erga": [validShellVal] } }), cfg, port);

    check(
      failures,
      authedGet.do === "forward" &&
        authedGet.caller.kind === "person" &&
        authedGet.caller.sub === adaSub &&
        csrfBlocked.do === "respond" &&
        csrfBlocked.status === 403 &&
        csrfBlocked.body === "Only this site's own pages may do this." &&
        badBearer.do === "respond" &&
        badBearer.status === 401 &&
        Boolean(badBearer.headers["www-authenticate"]?.includes('error="invalid_token"')) &&
        emptyBearer.do === "respond" &&
        emptyBearer.status === 401 &&
        okBearer.do === "forward" &&
        okBearer.caller.kind === "agent" &&
        okBearer.caller.g === "grant-1" &&
        offBearer.do === "respond" &&
        offBearer.status === 401 &&
        refreshOk.do === "forward" &&
        refreshOk.caller.kind === "agent" &&
        refreshNoAuth.do === "respond" &&
        refreshNoAuth.status === 401 &&
        agentAuthz.do === "respond" &&
        agentAuthz.status === 403 &&
        agentAuthz.body === "Not for an agent." &&
        agentDevDone.do === "respond" &&
        agentDevDone.status === 403 &&
        authzDelete.do === "respond" &&
        authzDelete.status === 405 &&
        authzDelete.body === "GET or POST only" &&
        authzAnonApi.do === "respond" &&
        authzAnonApi.status === 401 &&
        authzAnonPage.do === "respond" &&
        authzAnonPage.status === 302 &&
        authzBad.do === "respond" &&
        authzBad.status === 400 &&
        authzBad.body === "This authorization request isn't valid." &&
        authzGood.do === "forward" &&
        authzGood.caller.kind === "person" &&
        blockedMcp.do === "respond" &&
        blockedMcp.status === 404 &&
        afterNull === null &&
        afterOut != null &&
        afterOut.cookies.length === 3 &&
        afterOut.cookies[0]!.startsWith("__Host-erga=;") &&
        afterOut.cookies[1]!.startsWith("__Host-signin=;") &&
        afterOut.cookies[2]!.startsWith("__Host-out=1;") &&
        afterOutContent === null &&
        afterTokenOn != null &&
        Boolean(afterTokenOn.headers["x-erga-token"]?.startsWith("a.")) &&
        afterTokenOff === null &&
        callerDirect !== "bad" &&
        callerDirect.kind === "person",
      "shell auth/csrf/bearer/oauth/after checks failed"
    );
  }

  return { setsFrameCookie, usesGateHandoff };
}
