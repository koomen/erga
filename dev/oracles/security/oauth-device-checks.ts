// Boundary & security checks for oauth-device-laws.ts:
// server/identity/authorize.ts (single-doc scope lock, silent connected agent + clickjacking framing refusal,
// privateHost, redirect fragment/protocol checks, whereBack, handoff claim races, countdown/UI) & route runner.

import * as Effect from "effect/Effect";
import { type Proven, withCaller } from "../../../gate/caller.ts";
import { ASK, DEVICE_DONE } from "../../../gate/core.ts";
import { type Route, runOn, toWeb } from "../../../server/http.ts";
import { authorize, requestedDocumentRef } from "../../../server/identity/authorize.ts";
import { tokensRoutes } from "../../../server/identity/tokens-page.ts";
import { inlineScript, inlineStyle } from "../../../server/pages/index.ts";
import type { Platform, Session } from "../../../server/platform.ts";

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
const CHALLENGE = "A".repeat(43);
const ADMIN_CALLER: Proven = {
  kind: "person",
  p: "github",
  sub: "sub-ada",
  email: "ada@example.com",
  name: "Ada",
  i: 1_800_000_000_000,
  e: 1_800_003_600,
};
const USER_CALLER: Proven = {
  kind: "person",
  p: "github",
  sub: "sub-bo",
  email: "bo@example.com",
  name: "Bo",
  i: 1_800_000_000_000,
  e: 1_800_003_600,
};

export async function checkAuthorizeSecurityBoundaries(): Promise<void> {
  // 1. requestedDocumentRef() across all forms
  check(requestedDocumentRef(new URLSearchParams("scope=document:doc123")) === "doc123", "scope=document:<ref>");
  check(requestedDocumentRef(new URLSearchParams("scope=document:   ")) === null, "scope=document:blank -> null");
  check(requestedDocumentRef(new URLSearchParams("scope=document&doc=doc456")) === "doc456", "scope=document&doc=<ref>");
  check(requestedDocumentRef(new URLSearchParams("scope=document")) === null, "scope=document without doc -> null");
  check(requestedDocumentRef(new URLSearchParams("doc=doc789")) === "doc789", "doc=<ref> without scope");
  check(requestedDocumentRef(new URLSearchParams("scope=documents")) === null, "scope=documents -> null");
  check(requestedDocumentRef(new URLSearchParams("scope=other&doc=   ")) === null, "blank doc -> null");

  const docs = new Map<string, { id: string; owner: string; slug: string; title: string }>([
    ["doc00001", { id: "doc00001", owner: "ada", slug: "notes", title: "" }],
    ["doc00002", { id: "doc00002", owner: "ada", slug: "spec", title: "Spec Doc" }],
    ["secret01", { id: "secret01", owner: "other", slug: "secret", title: "Secret" }],
  ]);

  function makeHarness(opts: {
    agents?: "off" | "bridge" | "oauth";
    privateHost?: string;
    redirects?: string[];
    service?: string;
    isAdmin?: boolean;
    maxDays?: number;
    claimRaceOutcome?: "approved" | "denied" | null;
  }) {
    const handoffs = new Map<string, "approved" | "denied">();
    const seenOutcomeArgs: [string, string, string][] = [];
    const seenClaimArgs: [string, string, string, string][] = [];
    const grantsMade: { id: string; label: string; scope: string; docId?: string }[] = [];
    const session: Session = opts.isAdmin === false ? { login: "bo", name: "Bo" } : { login: "ada", name: "Ada", admin: true };
    const caller = opts.isAdmin === false ? USER_CALLER : ADMIN_CALLER;

    const platform = {
      secret: "s",
      dev: () => false,
      agents: opts.agents ?? "oauth",
      oauth: {
        privateHost: opts.privateHost,
        redirects: opts.redirects,
      },
      signIn: { mode: "oauth", apps: {}, origins: {} },
      sessionOf: async () => session,
      directory: {
        users: {
          isAdmin: async (login: string) => (opts.isAdmin ?? true) && login === "ada",
          allowed: async () => true,
        },
        connectedAgent: async () => opts.service ?? null,
        find: async (ref: string) => docs.get(ref) ?? null,
        access: async (who: { login?: string }, d: { id: string }) => (d.id === "secret01" ? null : who.login ? "editor" : null),
      },
      grants: {
        maxDays: async () => opts.maxDays ?? 30,
        handoffOutcome: async (ch: string, red: string, st: string) => {
          seenOutcomeArgs.push([ch, red, st]);
          return handoffs.get(`${ch}|${red}|${st}`) ?? null;
        },
        claimHandoff: async (ch: string, red: string, st: string, outcome: "approved" | "denied") => {
          seenClaimArgs.push([ch, red, st, outcome]);
          if (opts.claimRaceOutcome) return { claimed: false as const, outcome: opts.claimRaceOutcome };
          const k = `${ch}|${red}|${st}`;
          const prev = handoffs.get(k);
          if (prev) return { claimed: false as const, outcome: prev };
          handoffs.set(k, outcome);
          return { claimed: true as const };
        },
        make: (_who: unknown, label: string, ask: { scope: string; docId?: string } | { service: string }) =>
          Effect.sync(() => {
            const g = {
              id: `g-${grantsMade.length + 1}`,
              label,
              ...("service" in ask ? { scope: "documents" } : { scope: ask.scope, docId: ask.docId }),
            };
            grantsMade.push(g);
            return g;
          }),
      },
    } as unknown as Platform;

    const send = async (
      params: Record<string, string>,
      init: { method?: string; origin?: string; body?: string; contentType?: string; secFetchDest?: string; base?: string } = {}
    ) => {
      const q = new URLSearchParams(params);
      const method = init.method ?? "GET";
      const headers = new Headers();
      if (method === "POST") {
        headers.set("origin", init.origin ?? ORIGIN);
        headers.set("content-type", init.contentType ?? "application/x-www-form-urlencoded");
      }
      if (init.secFetchDest) headers.set("sec-fetch-dest", init.secFetchDest);
      const req = new Request(`${init.base ?? ORIGIN}/oauth/authorize?${q}`, { method, headers, body: init.body });
      const resp = await runRoute(authorize, withCaller(req, caller), platform);
      const text = await resp.text();
      return { status: resp.status, text, ask: resp.headers.get(ASK), noStore: resp.headers.get("cache-control") === "no-store" };
    };

    return { platform, send, grantsMade, seenOutcomeArgs, seenClaimArgs };
  }

  // Only a scope refusal is a form error. A failed store must end the request before there is any success answer.
  {
    const { platform, send } = makeHarness({});
    const fault = new Error("grant store unavailable");
    platform.grants.make = platform.grants.setScope = () => Effect.die(fault);
    const approval = await send(
      { code_challenge: CHALLENGE, redirect_uri: "http://localhost:8123/callback", state: "failed-write" },
      { method: "POST", body: "answer=approve&scope=documents" }
    ).catch((e) => e === fault);
    check(approval === true, "a failed grant write must never answer Approved");
    for (const path of ["new", "scope"]) {
      const req = new Request(ORIGIN + "/tokens/" + path, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ id: "g1", scope: "admin" }),
      });
      const failed = await runRoute(tokensRoutes, withCaller(req, ADMIN_CALLER), platform).catch((e) => e === fault);
      check(failed === true, "a failed /tokens/" + path + " write must never return a grant");
    }
  }

  // 2. privateHost enables /oauth/authorize even when agents="off"; fragment '#' and missing redirect rejected; https protocol verified via DEVICE_DONE
  {
    const priv = makeHarness({ agents: "off", privateHost: "priv.example.com", redirects: ["https://priv.example.com/cb"] });
    const ok = await priv.send({
      client_id: "plain-id",
      code_challenge: CHALLENGE,
      redirect_uri: "https://priv.example.com/cb",
      state: "s1",
    });
    check(ok.status === 200 && ok.text.includes("wants to act for you"), "privateHost enables authorize when agents=off");
    const badRedir = await priv.send({
      client_id: "plain-id",
      code_challenge: CHALLENGE,
      redirect_uri: "https://evil.example.com/cb",
      state: "s1",
    });
    check(
      badRedir.status === 400 && badRedir.text === "This authorization request isn't valid.",
      "disallowed redirect returns exact 400 message"
    );

    const bridge = makeHarness({ agents: "bridge" });
    // Exact same-origin https DEVICE_DONE allowed on https:// origin (kills url.protocol == "https:" mutations!)
    const devDoneOk = await bridge.send({
      client_id: "Erga-Bridge.abc",
      code_challenge: CHALLENGE,
      redirect_uri: `${ORIGIN}${DEVICE_DONE}`,
      state: "s-dev",
    });
    check(devDoneOk.status === 200, "https DEVICE_DONE allowed on https origin");
    // Fragment '#' rejected even on loopback URI
    const fragBad = await bridge.send({
      client_id: "Erga-Bridge.abc",
      code_challenge: CHALLENGE,
      redirect_uri: "http://127.0.0.1:9999/cb#frag",
      state: "s-frag",
    });
    check(fragBad.status === 400, "redirect_uri containing '#' must be rejected");
    // Empty redirect_uri rejected
    const emptyRedir = await bridge.send({ client_id: "Erga-Bridge.abc", code_challenge: CHALLENGE, redirect_uri: "", state: "s-empty" });
    check(emptyRedir.status === 400, "empty redirect_uri rejected");
  }

  // 3. whereBack (localhost, [::1], https://localhost NOT treated as local, custom scheme origin=="null"),
  //    exact handoff params, default "Agent" label, maxDays singular "1 day", page chrome & agent:false, no deadline omits countdown
  {
    const h = makeHarness({ agents: "oauth", isAdmin: false, maxDays: 1 });
    const rLocal = await h.send({ client_id: "", code_challenge: CHALLENGE, redirect_uri: "http://localhost:8787/cb", state: "st-loc" });
    check(
      rLocal.status === 200 && rLocal.text.includes("the app, on this computer"),
      "http://localhost maps to 'the app, on this computer'"
    );
    check(rLocal.text.includes("<b>Agent</b>"), "missing client_id defaults label to 'Agent'");
    check(rLocal.text.includes("1 day from now"), "maxDays=1 renders singular '1 day from now'");
    check(rLocal.text.includes('<dd class="scope-documents">All my documents</dd>'), "non-admin sees 'All my documents' scope row");
    check(
      !rLocal.text.includes("Closes in") && !rLocal.text.includes("handoff-expired"),
      "no deadline omits countdown row and expired template"
    );
    check(
      rLocal.text.includes("<title>Approve an agent") &&
        rLocal.text.includes(".copy-cmd") &&
        rLocal.text.includes("<h1>Approve an agent</h1>") &&
        !rLocal.text.includes('id="agent-input"'),
      "approval page has title, tokens CSS, heading, and no embedded agent"
    );
    check(
      h.seenOutcomeArgs[0]![0] === CHALLENGE &&
        h.seenOutcomeArgs[0]![1] === "http://localhost:8787/cb" &&
        h.seenOutcomeArgs[0]![2] === "st-loc",
      "handoffOutcome receives exact challenge, redirect_uri, and state"
    );

    const rIpv6 = await h.send({ client_id: "plain", code_challenge: CHALLENGE, redirect_uri: "http://[::1]:8787/cb", state: "st-6" });
    check(rIpv6.status === 200 && rIpv6.text.includes("the app, on this computer"), "http://[::1] maps to 'the app, on this computer'");

    const rHttpsLocal = await h.send({
      client_id: "plain",
      code_challenge: CHALLENGE,
      redirect_uri: "https://localhost:8787/cb",
      state: "st-hl",
    });
    check(
      rHttpsLocal.status === 200 && rHttpsLocal.text.includes("<b>https://localhost:8787</b>"),
      "https://localhost shows origin, not local text"
    );

    const rCustom = await h.send({ client_id: "plain", code_challenge: CHALLENGE, redirect_uri: "vscode://erga/callback", state: "st-c" });
    check(rCustom.status === 200 && rCustom.text.includes("<b>vscode://erga</b>"), "custom scheme (origin==='null') shows protocol//host");
  }

  // 4. Exact remainingMs === 30_000 vs 30_001 boundary & countdown template
  {
    const realNow = Date.now;
    try {
      Date.now = () => 1_800_000_000_000;
      const h = makeHarness({ agents: "oauth", isAdmin: true });
      // expires = 1_800_000_030 -> remainingMs = 30_000 -> class="low" (<= 30_000)
      const rAt30 = await h.send({
        client_id: "Claude.x",
        code_challenge: CHALLENGE,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        state: "st-30",
        expires: "1800000030",
      });
      check(
        rAt30.text.includes('id="handoff-left" class="low">0:30</dd>') && rAt30.text.includes('<template id="handoff-expired">'),
        "remainingMs === 30_000 gets class=low and expired template"
      );
      check(!rAt30.text.includes('class="scope-documents"'), "admin approval page omits non-admin scope-documents row");
      // expires = 1_800_000_031 -> remainingMs = 30_001 -> NO class="low"
      const rAt31 = await h.send({
        client_id: "Claude.x",
        code_challenge: CHALLENGE,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        state: "st-31",
        expires: "1800000031",
      });
      check(rAt31.text.includes('id="handoff-left">0:31</dd>'), "remainingMs === 30_001 omits class=low");
    } finally {
      Date.now = realNow;
    }
  }

  // 5. Single-document OAuth scope: rendering, UNTITLED fallback, missing/forbidden 403, non-widening on POST, custom label, POST form doc scope
  {
    const h = makeHarness({ agents: "oauth", isAdmin: true });
    // Missing document -> 403
    const rMiss = await h.send({
      client_id: "Claude.x",
      code_challenge: CHALLENGE,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      state: "sd-miss",
      scope: "document:nope0001",
    });
    check(rMiss.status === 403 && rMiss.text.includes("That document wasn't found"), "missing scoped doc returns 403");

    // Inaccessible document -> 403
    const rNoAcc = await h.send({
      client_id: "Claude.x",
      code_challenge: CHALLENGE,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      state: "sd-sec",
      scope: "document:secret01",
    });
    check(rNoAcc.status === 403, "inaccessible scoped doc returns 403");

    // scope=document with no doc param -> 403
    const rNoDoc = await h.send({
      client_id: "Claude.x",
      code_challenge: CHALLENGE,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      state: "sd-nodoc",
      scope: "document",
    });
    check(rNoDoc.status === 403, "scope=document without doc returns 403");

    // Valid single-document GET with empty title (UNTITLED fallback) renders locked scope & hidden fields, NO admin radio!
    const rDocGet = await h.send({
      client_id: "Claude.x",
      code_challenge: CHALLENGE,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      state: "sd-ok",
      scope: "document:doc00001",
    });
    check(
      rDocGet.status === 200 &&
        rDocGet.text.includes('class="scope-document">One document: <b>Untitled (/ada/notes)</b></dd>') &&
        rDocGet.text.includes("wants to act for you on <b>Untitled</b> only.") &&
        rDocGet.text.includes('<input type="hidden" name="scope" value="document"><input type="hidden" name="doc" value="doc00001">') &&
        !rDocGet.text.includes('value="admin"'),
      "single-document GET locks scope UI and omits admin radio"
    );

    // POST trying to escalate scope=admin & doc=doc00002 MUST stay locked to doc00001 and apply trimmed custom label!
    const rDocPost = await h.send(
      {
        client_id: "Claude.x",
        code_challenge: CHALLENGE,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        state: "sd-ok",
        scope: "document:doc00001",
      },
      { method: "POST", body: "answer=approve&scope=admin&doc=doc00002&label=%20Custom%20App%20" }
    );
    check(
      rDocPost.status === 200 &&
        rDocPost.ask === "code g-1" &&
        rDocPost.text.includes("Approved. Go back to the app.") &&
        h.grantsMade[0]!.scope === "document" &&
        h.grantsMade[0]!.docId === "doc00001" &&
        h.grantsMade[0]!.label === "Custom App",
      "single-document POST cannot widen to admin/other doc and uses trimmed custom label"
    );

    // Non-URL-scoped POST with form scope=document&doc=doc00002 creates document grant; blank doc falls back to documents
    const rFormDoc = await h.send(
      { client_id: "Claude.abc123", code_challenge: CHALLENGE, redirect_uri: "https://claude.ai/api/mcp/auth_callback", state: "fd-1" },
      { method: "POST", body: "answer=approve&scope=document&doc=%20doc00002%20&label=%20%20" }
    );
    check(
      rFormDoc.status === 200 &&
        h.grantsMade[1]!.scope === "document" &&
        h.grantsMade[1]!.docId === "doc00002" &&
        h.grantsMade[1]!.label === "Claude",
      "form scope=document&doc=<id> creates document grant and falls back blank label to clientLabel"
    );

    const rFormBlankDoc = await h.send(
      { client_id: "Claude.x", code_challenge: CHALLENGE, redirect_uri: "https://claude.ai/api/mcp/auth_callback", state: "fd-2" },
      { method: "POST", body: "answer=approve&scope=document&doc=%20%20" }
    );
    check(
      rFormBlankDoc.status === 200 && h.grantsMade[2]!.scope === "documents" && h.grantsMade[2]!.docId === undefined,
      "form scope=document with blank doc falls back to documents scope"
    );
  }

  // 6. The connected agent's silent authorization + clickjacking sec-fetch-dest framing guards + HEAD + singleDoc + claimHandoff races
  {
    const serviceUri = "https://agent.example.com/v1/connectors/oauth/erga/callback";
    const h = makeHarness({ agents: "oauth", isAdmin: true, service: serviceUri });

    // Framed GETs MUST NOT authorize silently (clickjacking defense across all 5 framing destinations!)
    for (const dest of ["iframe", "frame", "object", "embed", "fencedframe"]) {
      const rFramed = await h.send(
        { client_id: "Claude.x", code_challenge: CHALLENGE, redirect_uri: serviceUri, state: `fr-${dest}` },
        { secFetchDest: dest }
      );
      check(
        rFramed.status === 200 && rFramed.ask === null && rFramed.text.includes("wants to act for you"),
        `sec-fetch-dest=${dest} must block silent authorization`
      );
    }
    check(h.grantsMade.length === 0, "framed requests make 0 grants");

    // HEAD on the connected agent's redirect must NOT authorize silently
    const rHead = await h.send(
      { client_id: "Claude.x", code_challenge: CHALLENGE, redirect_uri: serviceUri, state: "tr-head" },
      { method: "HEAD" }
    );
    check(rHead.status === 200 && rHead.ask === null && h.grantsMade.length === 0, "HEAD never authorizes silently");

    // Single-document request on the connected agent's redirect must NOT authorize silently
    const rSingle = await h.send({
      client_id: "Claude.x",
      code_challenge: CHALLENGE,
      redirect_uri: serviceUri,
      state: "tr-sd",
      scope: "document:doc00001",
    });
    check(rSingle.status === 200 && rSingle.ask === null && h.grantsMade.length === 0, "single-doc never authorizes silently");

    // Top-level GET on the connected agent's redirect authorizes silently with strictly documents scope (NEVER admin even for admin!)
    const authScript = inlineScript("authorize", {});
    const tokensStyle = inlineStyle("tokens");
    const rSilent = await h.send(
      { client_id: "Claude.x", code_challenge: CHALLENGE, redirect_uri: serviceUri, state: "tr-ok" },
      { secFetchDest: "document" }
    );
    check(
      rSilent.status === 200 &&
        rSilent.ask === "code g-1" &&
        rSilent.text.includes("<title>Approve an agent") &&
        rSilent.text.includes(tokensStyle) &&
        rSilent.text.includes("Approved. Go back to the app.") &&
        h.grantsMade.length === 1 &&
        h.grantsMade[0]!.scope === "documents" &&
        h.seenClaimArgs.at(-1)?.[3] === "approved",
      "top-level GET on the connected agent's redirect authorizes silently with documents scope, approved outcome, and done() page chrome"
    );

    // Any other redirect does NOT authorize silently and renders plural days ("30 days from now")
    const rOther = await h.send({
      client_id: "Erga-Bridge.x",
      code_challenge: CHALLENGE,
      redirect_uri: "http://127.0.0.1:9999/cb",
      state: "tr-no",
    });
    check(
      rOther.status === 200 && rOther.ask === null && rOther.text.includes("30 days from now") && h.grantsMade.length === 1,
      "any other redirect shows form with plural daysText"
    );

    // Concurrent claimHandoff race on silent GET: bridge gets authorize inlineScript, non-bridge does not
    const hRaceGet = makeHarness({ agents: "oauth", isAdmin: true, service: serviceUri, claimRaceOutcome: "approved" });
    const rRaceGetBridge = await hRaceGet.send({
      client_id: "Erga-Bridge.abc123",
      code_challenge: CHALLENGE,
      redirect_uri: serviceUri,
      state: "rg-b",
    });
    const rRaceGetApp = await hRaceGet.send({
      client_id: "Claude.abc123",
      code_challenge: CHALLENGE,
      redirect_uri: serviceUri,
      state: "rg-a",
    });
    check(
      rRaceGetBridge.status === 200 &&
        rRaceGetBridge.ask === null &&
        rRaceGetBridge.text.includes("Already approved") &&
        rRaceGetBridge.text.includes(authScript) &&
        rRaceGetApp.status === 200 &&
        rRaceGetApp.text.includes("Already approved") &&
        !rRaceGetApp.text.includes(authScript) &&
        hRaceGet.grantsMade.length === 0,
      "silent claim race renders alreadyUsedCard with bridge-only script and 0 grants"
    );

    // Concurrent claimHandoff race on POST: bridge gets authorize inlineScript, non-bridge does not
    const hRacePost = makeHarness({ agents: "oauth", isAdmin: true, claimRaceOutcome: "denied" });
    const rRacePostApp = await hRacePost.send(
      { client_id: "Claude.abc123", code_challenge: CHALLENGE, redirect_uri: serviceUri, state: "rp-a" },
      { method: "POST", body: "answer=approve&scope=documents" }
    );
    const rRacePostBridge = await hRacePost.send(
      { client_id: "Erga-Bridge.abc123", code_challenge: CHALLENGE, redirect_uri: serviceUri, state: "rp-b" },
      { method: "POST", body: "answer=approve&scope=documents" }
    );
    check(
      rRacePostApp.status === 200 &&
        rRacePostApp.ask === null &&
        rRacePostApp.text.includes("Already denied") &&
        !rRacePostApp.text.includes(authScript) &&
        rRacePostBridge.status === 200 &&
        rRacePostBridge.text.includes("Already denied") &&
        rRacePostBridge.text.includes(authScript) &&
        hRacePost.grantsMade.length === 0,
      "POST claim race renders alreadyUsedCard with bridge-only script and 0 grants"
    );
  }

  // 7. Missing query params default to "", exact deadlineMs === now boundary, bridge-only script on prior/timeout, 400/deny exact text
  {
    const authScript = inlineScript("authorize", {});
    const h = makeHarness({ agents: "oauth", isAdmin: true });
    // Missing client_id, code_challenge, redirect_uri, state all default to "" (never null)
    const rEmpty = await h.send({});
    const lastOutcome = h.seenOutcomeArgs.at(-1);
    check(
      rEmpty.status === 200 &&
        rEmpty.text.includes("<b>Agent</b>") &&
        lastOutcome?.[0] === "" &&
        lastOutcome?.[1] === "" &&
        lastOutcome?.[2] === "",
      "missing query params default to empty strings (never null) and fallback label Agent"
    );

    // Malformed POST returns exact "Bad request" 400; valid POST deny returns exact "Denied. Go back to the app."
    const rBad = await h.send(
      { client_id: "Claude.abc123", code_challenge: CHALLENGE, redirect_uri: "http://127.0.0.1:9999/cb", state: "s-bad" },
      { method: "POST", contentType: "application/json", body: "{not-form}" }
    );
    check(rBad.status === 400 && rBad.text === "Bad request", "malformed POST returns exact 'Bad request' 400");

    const rDenyApp = await h.send(
      { client_id: "Claude.abc123", code_challenge: CHALLENGE, redirect_uri: "http://127.0.0.1:9999/cb", state: "s-deny-a" },
      { method: "POST", body: "answer=deny" }
    );
    check(
      rDenyApp.status === 200 && rDenyApp.ask === "deny" && rDenyApp.text.includes("Denied. Go back to the app."),
      "POST deny returns exact done('Denied. Go back to the app.')"
    );
    const rDenyBridge = await h.send(
      { client_id: "Erga-Bridge.abc123", code_challenge: CHALLENGE, redirect_uri: "http://127.0.0.1:9999/cb", state: "s-deny-b" },
      { method: "POST", body: "answer=deny" }
    );
    check(rDenyBridge.status === 200 && rDenyBridge.ask === "deny", "bridge POST deny claims handoff");

    // GET after prior claim: bridge gets authorize script, non-bridge does not
    const rPriorApp = await h.send({
      client_id: "Claude.abc123",
      code_challenge: CHALLENGE,
      redirect_uri: "http://127.0.0.1:9999/cb",
      state: "s-deny-a",
    });
    const rPriorBridge = await h.send({
      client_id: "Erga-Bridge.abc123",
      code_challenge: CHALLENGE,
      redirect_uri: "http://127.0.0.1:9999/cb",
      state: "s-deny-b",
    });
    check(
      rPriorApp.status === 200 &&
        rPriorApp.text.includes("Already denied") &&
        !rPriorApp.text.includes(authScript) &&
        rPriorBridge.status === 200 &&
        rPriorBridge.text.includes("Already denied") &&
        rPriorBridge.text.includes(authScript),
      "prior-outcome GET includes inlineScript only for bridge clients"
    );

    // Exact deadlineMs === now MUST expire (kills `deadlineMs <= now` -> `deadlineMs < now`), with bridge-only script
    const origNow = Date.now;
    Date.now = () => 1_800_000_000_000;
    try {
      const rExpBridge = await h.send({
        client_id: "Erga-Bridge.abc123",
        code_challenge: CHALLENGE,
        redirect_uri: "http://127.0.0.1:9999/cb",
        state: "s-exp-b",
        expires: "1800000000",
      });
      const rExpApp = await h.send({
        client_id: "Claude.abc123",
        code_challenge: CHALLENGE,
        redirect_uri: "http://127.0.0.1:9999/cb",
        state: "s-exp-a",
        expires: "1800000000",
      });
      check(
        rExpBridge.status === 200 &&
          rExpBridge.text.includes("Sign-in timed out") &&
          rExpBridge.text.includes(authScript) &&
          rExpApp.status === 200 &&
          rExpApp.text.includes("Sign-in timed out") &&
          !rExpApp.text.includes(authScript),
        "exact deadlineMs === now expires with timedOutCard and bridge-only inlineScript"
      );
    } finally {
      Date.now = origNow;
    }
  }
}
