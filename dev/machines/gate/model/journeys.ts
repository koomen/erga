// Liveness: what a person or an agent's app sets out to do ends, and ends where it should (R8). Each journey runs in
// every deployment, in a browser that keeps cookies as a browser does (world.ts). A journey that comes to an address
// again with the same cookies would go round for ever: `looped`.

import {
  agentTokens,
  appPage,
  type Check,
  codeForm,
  DEPLOYED,
  frameDoc,
  makeAlbPrivateHarness,
  outcomeOf,
  post,
  refreshForm,
  served,
  signedIn,
  signIn,
  tabDoc,
  worldOf,
} from "./checks.ts";
import { ADA, APP, ISSUER_END, WHOLE } from "./situations.ts";
import type { Setup } from "./vocabulary.ts";
import { Browser, trailOf, type Visit, wait, type World, type WorldOptions } from "./world.ts";

type Journey = (w: World) => Promise<string>;
/** A journey in each deployment that `on` takes. The journey gives what went wrong, or "". */
async function each(journey: Journey, on: (m: Setup) => boolean = () => true, o: WorldOptions = {}) {
  const cases: [string, string][] = [];
  for (const [m, mount] of DEPLOYED)
    if (on(m)) cases.push([(await worldOf(m, mount)).name, await journey(await worldOf(m, { ...mount, ...o }))]);
  return outcomeOf(cases, "ended where it should");
}
const short = (v: Visit) => `${trailOf(v)} => ${v.looped ? "a loop" : v.status}`;
/** The visit ended on Erga's page, as `who`. */
const ends = (v: Visit, who: string) => (!v.looped && v.status == 200 && v.who == who ? "" : short(v));
/** A document host always forwards as nobody (public parent-fetch loader and service worker, zero credentials). */
const docOpens = (w: World, v: Visit) =>
  !v.looped && v.status == 200 && v.who == "none" && new URL(v.url).host == new URL(w.doc()).host ? "" : short(v);

/** The person opens the app to sign in. Open: by the provider's button on Erga's page. */
const enter = (b: Browser) => (b.world.m.open && b.world.m.idp == "oidc" ? signIn(b) : b.go(appPage(b.world)));

const coldApp: Journey = async (w) => {
  const b = new Browser(w);
  const first = await b.go(appPage(w));
  // Open: the app opens as nobody, and the person signs in from Erga's page.
  if (w.m.open && ends(first, "none") && ends(first, "person")) return short(first);
  return ends(w.m.open && w.m.idp == "oidc" ? await signIn(b) : await b.go(appPage(w)), "person");
};
const docInApp: Journey = async (w) => docOpens(w, await frameDoc(await signedIn(w)));
const docLinkSignedIn: Journey = async (w) => docOpens(w, await tabDoc(await signedIn(w)));
const coldDocLink: Journey = async (w) => docOpens(w, await tabDoc(new Browser(w)));
const coldDocFrame: Journey = async (w) => {
  // Another page of the deployment's own embeds a document, in a browser that is not signed in: it ends, on a page.
  const v = await frameDoc(new Browser(w));
  return v.looped ? short(v) : "";
};
const providerSaysNo: Journey = async (w) => {
  w.idp = "error";
  const b = new Browser(w);
  const v = await b.go(appPage(w));
  if (v.looped) return short(v);
  // It ends on a page that is not the app, and the sign-in's cookie is gone.
  return b.has("__Host-signin").length ? `${short(v)}, and the sign-in's cookie stays` : "";
};
const providerFails: Journey = async (w) => {
  w.idp = "badcode";
  const b = new Browser(w);
  const v = await enter(b);
  if (v.looped || v.status < 400) return short(v);
  if (b.has("__Host-signin").length) return `${short(v)}, and the sign-in's cookie stays`;
  // Then the provider works again: the person signs in.
  w.idp = "code";
  return ends(await enter(b), "person");
};
const noThirdPartyCookies: Journey = async (w) => {
  const b = await signedIn(w);
  b.blocksThirdParty = true;
  return docOpens(w, await frameDoc(b));
};
const twoTabs: Journey = async (w) => {
  const b = new Browser(w);
  const start = async () => {
    const one = await b.go(appPage(w), { follow: false });
    return (await b.go(one.next!, { follow: false })).next!;
  };
  const [first, second] = [await start(), await start()];
  const a = await b.go(first);
  const c = await b.go(second);
  return [ends(a, "person") && `the first tab: ${short(a)}`, ends(c, "person") && `the second tab: ${short(c)}`].filter(Boolean).join("; ");
};
const agentGetsToken: Journey = async (w) => {
  const b = await signedIn(w);
  const t = await agentTokens(b);
  const call = async (token: string) =>
    (await w.fetch(new Request(`${w.origin()}/mcp`, { headers: { authorization: `Bearer ${token}` } }))).headers.get("x-erga-stub");
  if ((await call(t.access)) != "agent") return "the token did not open the API as the agent";
  wait(3700);
  const again = (await (await post(w, "/oauth/token", refreshForm(t.client, t.refresh))).json()) as { access_token?: string };
  return again.access_token && (await call(again.access_token)) == "agent" ? "" : "the refreshed token did not open the API";
};
const signOutAndBack: Journey = async (w) => {
  const b = await signedIn(w);
  const out = await b.go(`${w.origin()}/auth/sign-out`, { method: "POST", from: appPage(w), body: "", follow: false });
  if (out.status != 200) return short(out);
  // The next sign-in ends.
  return ends(await enter(b), "person");
};
/** Members only: after a sign-out the tab ends on a page that starts no sign-in, and the next sign-in asks which account. */
const signOutStays: Journey = async (w) => {
  const b = await signedIn(w);
  const out = await b.go(`${w.origin()}/auth/sign-out`, { method: "POST", from: appPage(w), body: "", follow: false });
  if (out.status != 200) return short(out);
  const end = await b.go(`${w.origin()}/auth/signed-out?end`, { from: appPage(w) });
  const at = new URL(end.url).pathname;
  // Behind Access the last page is Access's own sign-out.
  if (w.m.idp == "access") return !end.looped && end.status == 200 && at == "/cdn-cgi/access/logout" ? "" : short(end);
  if (end.looped || end.status != 200 || end.who != null || at != "/auth/signed-out" || !end.body.includes("You signed out"))
    return short(end);
  if (w.reached.some((r) => r.path == "/auth/signed-out")) return `${short(end)}: unauthenticated /auth/signed-out reached Erga`;
  if (!end.steps.some((s) => s.url.startsWith(`${ISSUER_END}?`))) return `${short(end)}: not by the provider's own sign-out`;
  const start = await b.go(`${w.origin()}/_edge/sign-in?next=/documents`, { follow: false });
  const prompt = new URL(start.next ?? w.origin()).searchParams.get("prompt");
  return prompt == "select_account" ? "" : "the next sign-in does not ask the provider which account";
};
const afterAMonth: Journey = async (w) => {
  const b = await signedIn(w);
  await frameDoc(b);
  wait(91 * 86400);
  // Every cookie has ended: the person signs in again, and a document opens again.
  const app = ends(await enter(b), "person");
  return app || docOpens(w, await frameDoc(b));
};
const signedOutElsewhere: Journey = async (w) => {
  const b = await signedIn(w);
  w.signOutElsewhere(ADA.sub);
  wait(1);
  // Their next page ends the cookies that they held. Members only, the provider still knows them, so the same page
  // signs them in again; where anyone may come in, the page is nobody's until they sign in.
  const v = await b.go(appPage(w));
  if (v.looped) return short(v);
  const again = w.m.open ? await signIn(b) : v;
  return again.looped || !served(again) ? `the app did not open again: ${short(again)}` : "";
};

/** A sign-in that is sent back to one of the gate's own addresses still asks the provider one time. */
const nextIsOwn: Journey = async (w) => {
  const wrong: string[] = [];
  for (const next of ["/_edge/sign-in", "/_edge/callback", "/_edge/x"]) {
    const v = await new Browser(w).go(`${w.origin()}/_edge/sign-in?${w.m.open ? "idp=github&" : ""}next=${encodeURIComponent(next)}`);
    const asks = v.steps.filter((s) => new URL(s.url).host == "idp.example.com").length;
    if (v.looped || asks > 1) wrong.push(`next=${next}: ${v.looped ? "a loop" : `the provider is asked ${asks} times`}`);
  }
  return wrong.join("; ");
};

const PRIVATE_HOST = "mcp.erga.example.com";
const PRIVATE_TRUSTED = "https://service.example.org/callback";

/** AWS ALB + PrivateLink (`fromAlb` + `fromPrivate`): public edge blocks external agents & loopback/hosted redirects while privateHost serves configured OAuth + /mcp. */
async function privateOffAgent(): Promise<string> {
  const shell = "erga.example.com";
  const origin = `https://${shell}`;
  const { albFetch, privFetch, jwt, albHeader } = await makeAlbPrivateHarness({
    shell,
    privateHost: PRIVATE_HOST,
    redirects: [PRIVATE_TRUSTED],
    trustedRedirects: [PRIVATE_TRUSTED],
  });
  const navHeaders = { [albHeader]: jwt, accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" };
  // 1. Public ALB refuses /mcp, /tokens/new, /api/agent/bridge, and OAuth AS metadata/register/token.
  for (const path of [
    "/mcp",
    "/tokens/new",
    "/api/agent/bridge",
    "/.well-known/oauth-authorization-server",
    "/oauth/register",
    "/oauth/token",
  ]) {
    const r = await albFetch(new Request(`${origin}${path}`, { headers: navHeaders }));
    if (r.status != 404) return `public ${path} answered ${r.status}, expected 404`;
  }
  // 2. Public ALB /oauth/authorize rejects loopback and built-in hosted redirects with 400.
  for (const badRedirect of [
    APP,
    "http://127.0.0.1:7777/callback",
    "https://claude.ai/api/mcp/auth_callback",
    "https://chatgpt.com/connector_platform_oauth_redirect",
    "https://antigravity.google/oauth-callback",
    `${origin}/oauth/device/done`,
  ]) {
    const r = await albFetch(
      new Request(`${origin}/oauth/authorize?${new URLSearchParams({ ...WHOLE, redirect_uri: badRedirect })}`, { headers: navHeaders })
    );
    if (r.status != 400) return `public authorize accepted ${badRedirect} (${r.status})`;
  }
  // 3. Private host registers configured redirect (201) and refuses loopback/hosted redirects (400).
  for (const badRedirect of [APP, "https://claude.ai/api/mcp/auth_callback", "https://chatgpt.com/connector_platform_oauth_redirect"]) {
    const badReg = await privFetch(
      new Request(`https://${PRIVATE_HOST}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "Bad", redirect_uris: [badRedirect] }),
      })
    );
    if (badReg.status != 400) return `private register accepted ${badRedirect} (${badReg.status})`;
  }
  const reg = await privFetch(
    new Request(`https://${PRIVATE_HOST}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "Private Service", redirect_uris: [PRIVATE_TRUSTED] }),
    })
  );
  if (reg.status != 201) return `private register answered ${reg.status}`;
  const client = ((await reg.json()) as { client_id: string }).client_id;
  // 4. Browser top-level GET /oauth/authorize on shell silently redirects with code and iss=https://<privateHost>.
  const auth = await albFetch(
    new Request(`${origin}/oauth/authorize?${new URLSearchParams({ ...WHOLE, client_id: client, redirect_uri: PRIVATE_TRUSTED })}`, {
      headers: navHeaders,
    })
  );
  const next = auth.headers.get("location");
  if (auth.status != 302 || !next?.startsWith(PRIVATE_TRUSTED)) return `silent authorize gave ${auth.status} (${next ?? "none"})`;
  const back = new URL(next);
  if (back.searchParams.get("iss") != `https://${PRIVATE_HOST}`) return `silent authorize iss=${back.searchParams.get("iss")}`;
  const code = back.searchParams.get("code") ?? "";
  if (!code) return "silent authorize gave no code";
  // 5. Private host exchanges code -> Bearer works on private /mcp, refreshes, and is STILL 401 on public shell.
  const tokRes = await privFetch(
    new Request(`https://${PRIVATE_HOST}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: codeForm(client, code, { redirect_uri: PRIVATE_TRUSTED }),
    })
  );
  if (tokRes.status != 200) return `private token exchange answered ${tokRes.status}`;
  const tok = (await tokRes.json()) as { access_token?: string; refresh_token?: string };
  if (!tok.access_token || !tok.refresh_token) return "private token exchange returned no tokens";
  const privMcp = await privFetch(
    new Request(`https://${PRIVATE_HOST}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok.access_token}` }, body: "{}" })
  );
  if (privMcp.status != 200 || privMcp.headers.get("x-erga-stub") != "agent") return `private /mcp answered ${privMcp.status}`;
  const pubBearer = await albFetch(new Request(`${origin}/api/tools/whoami`, { headers: { authorization: `Bearer ${tok.access_token}` } }));
  if (pubBearer.status != 401) return `public shell accepted private Bearer token (${pubBearer.status})`;
  const nonAgent = await privFetch(
    new Request(`https://${PRIVATE_HOST}/documents`, { headers: { authorization: `Bearer ${tok.access_token}` } })
  );
  if (nonAgent.status != 404) return `private /documents answered ${nonAgent.status}`;
  wait(3700);
  const refRes = await privFetch(
    new Request(`https://${PRIVATE_HOST}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: refreshForm(client, tok.refresh_token),
    })
  );
  return refRes.status == 200 ? "" : `private refresh answered ${refRes.status}`;
}

const oidc = (m: Setup) => m.idp == "oidc";
const members = (m: Setup) => !m.open;
export const JOURNEYS: Check[] = [
  {
    id: "cold-app",
    kind: "journey",
    title: "A person opens the app, not signed in: they sign in and it opens",
    why: "R6, R8",
    run: () => each(coldApp),
  },
  { id: "doc-in-app", kind: "journey", title: "A signed-in person opens a document in the app", why: "R8, R10", run: () => each(docInApp) },
  {
    id: "doc-link",
    kind: "journey",
    title: "A signed-in person opens a document's link in a new tab",
    why: "R8, R10",
    run: () => each(docLinkSignedIn),
  },
  {
    id: "cold-doc-link",
    kind: "journey",
    title: "A person opens a document's link, not signed in: they sign in and it opens",
    why: "R6, R8",
    run: () => each(coldDocLink),
  },
  {
    id: "cold-doc-frame",
    kind: "journey",
    title: "A document in a frame, in a browser that is not signed in, ends on a page",
    why: "R8",
    run: () => each(coldDocFrame),
  },
  {
    id: "provider-no",
    kind: "journey",
    title: "The provider says no: the sign-in ends on a page, and its cookie ends",
    why: "R8; RFC 6749 4.1.2.1",
    run: () => each(providerSaysNo, oidc),
  },
  {
    id: "provider-fails",
    kind: "journey",
    title: "The code's exchange fails: a page says so, the cookie ends, and the next try works",
    why: "R8",
    run: () => each(providerFails, oidc),
  },
  {
    id: "no-third-party",
    kind: "journey",
    title: "A browser that blocks other sites' cookies in frames still loads the document host with zero cookies",
    why: "R8, R10",
    run: () => each(noThirdPartyCookies),
  },
  {
    id: "two-tabs",
    kind: "journey",
    title: "Two tabs sign in at once: both end signed in",
    why: "R8",
    run: () => each(twoTabs, (m) => oidc(m) && members(m)),
  },
  {
    id: "next-own",
    kind: "journey",
    title: "A sign-in whose return address is one of the gate's own asks the provider one time",
    why: "R8",
    run: () => each(nextIsOwn, oidc),
  },
  {
    id: "agent-token",
    kind: "journey",
    title: "An agent's app registers, a person approves, and its token opens the API, also after a refresh",
    why: "R11",
    run: () => each(agentGetsToken, oidc),
  },
  {
    id: "private-off-agent",
    kind: "journey",
    title:
      "With AWS ALB and PrivateLink, public edge blocks external agents & loopback/hosted redirects while privateHost serves configured OAuth + /mcp",
    why: "R11, R16",
    run: async () => outcomeOf([["aws-alb-private", await privateOffAgent()]], "ended where it should"),
  },
  {
    id: "sign-out",
    kind: "journey",
    title: "A person signs out, then opens the app again",
    why: "R8, R13",
    run: () => each(signOutAndBack),
  },
  {
    id: "sign-out-stays",
    kind: "journey",
    title: "Members only: a sign-out ends on a page that starts no sign-in, and the next sign-in asks which account",
    why: "R13",
    run: () => each(signOutStays, (m) => !m.open),
  },
  {
    id: "after-a-month",
    kind: "journey",
    title: "Three months later every cookie has ended: the person signs in again",
    why: "R8",
    run: () => each(afterAMonth),
  },
  {
    id: "signed-out-elsewhere",
    kind: "journey",
    title: "A person who signed out in another browser opens the app: a new sign-in opens it, with no loop",
    why: "R4, R8",
    run: () => each(signedOutElsewhere),
  },
];
