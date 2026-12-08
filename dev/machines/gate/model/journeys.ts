// Liveness: what a person or an agent's app sets out to do ends, and ends where it should (R8). Each journey runs in
// every deployment, in a browser that keeps cookies as a browser does (world.ts). A journey that comes to an address
// again with the same cookies would go round for ever: `looped`.

import {
  agentTokens,
  appPage,
  type Check,
  DEPLOYED,
  frameDoc,
  outcomeOf,
  post,
  refreshForm,
  served,
  signedIn,
  signIn,
  tabDoc,
  worldOf,
} from "./checks.ts";
import { ADA, ISSUER_END } from "./situations.ts";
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
  if (ends(end, "none") || at != "/auth/signed-out") return short(end);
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
const removed: Journey = async (w) => {
  const b = await signedIn(w);
  w.removed.add(ADA.sub);
  const v = await b.go(appPage(w));
  const again = await b.go(appPage(w));
  return v.looped || again.looped ? short(again) : served(again) ? `the app opened: ${short(again)}` : "";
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
    id: "removed",
    kind: "journey",
    title: "A removed person opens the app: it ends on a refusal, with no loop (deny list fed)",
    why: "R4, R8",
    run: () => each(removed, () => true, { denyList: true }),
  },
  { id: "removed.erga", kind: "journey", title: "The same, as deployed (only Erga knows)", why: "R4, R8", run: () => each(removed) },
];
