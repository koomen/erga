// The suite's journeys, and its properties and attackers' moves that rest on what a browser does, written one time
// against driver.ts's `Client`: each runs in the model's browser and in a real Chromium, on the same deployment
// (world.ts: the gate's real code), and gives what went wrong ("" for nothing), as the suite's own check does.
//
// The steps are the suite's (journeys.ts, properties.ts, attackers.ts), line for line; run.ts holds each case's verdict
// in the model to the suite's own verdict for the same deployment, so a slip in the copy shows. What is added here is
// marked "(added)": a case that the suite does not have.

import { ASK, CALLER, type Config, FORM as FORM_HEADER, FRONT, GATE_COOKIES, TOKEN } from "../../../../../gate/core.ts";
import { OUT } from "../../../../../gate/http.ts";
import { codeForm, post, refreshForm, type Tokens } from "../checks.ts";
import { ADA, APP, configOf, ISSUER_END, WHOLE } from "../situations.ts";
import type { Setup } from "../vocabulary.ts";
import { IDP, trailOf, type Visit, World, type WorldOptions, wait } from "../world.ts";
import type { Client, Driver } from "./driver.ts";

/** A case's world and browsers. */
export interface X {
  d: Driver;
  w: World;
  /** Another deployment of the same kind (a new key holder, no cookie anywhere). */
  world(): Promise<World>;
  /** A new browser, for the case's world or another. */
  open(w?: World): Promise<Client>;
  /** A person takes this many seconds at the provider's page. */
  slow(seconds: number): void;
}
export interface Case {
  /** The suite's check of the same steps ("journey:cold-app"), or a name of its own (added). */
  id: string;
  title: string;
  added?: true;
  /** The bugs (bugs.ts) whose evidence is this case. */
  bugs: string[];
  on?: (m: Setup) => boolean;
  o?: WorldOptions;
  /** Why it runs in the model only. */
  modelOnly?: string;
  /** The identity provider is on a site of its own (`FarWorld`). */
  far?: true;
  /** It runs only in a browser that blocks third-party cookies. */
  blockedOnly?: true;
  /** Seconds that the case waits for real. */
  waits?: number;
  run(x: X): Promise<string>;
}

const EVIL = "https://evil.example.org/";

/**
 * A deployment whose identity provider is on a site of its own, as a real one is. In world.ts the provider is
 * idp.example.com: the shell's own site, so no request of a sign-in there crosses a site.
 */
export class FarWorld extends World {
  static readonly idp = "login.idp.example";
  constructor(m: Setup, o: WorldOptions = {}) {
    const idp = configOf(m).idp;
    const far =
      idp == "access"
        ? idp
        : Object.fromEntries(Object.entries(idp).map(([k, v]) => [k, { ...v, authorize: `https://${FarWorld.idp}/authorize` }]));
    super(m, { ...o, config: { ...o.config, idp: far } });
  }
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    return url.host == FarWorld.idp ? this.provider(url) : super.fetch(request);
  }
}
const atProvider = (url: string) => /^(idp\.example\.com|login\.idp\.example)$/.test(new URL(url).host);
const FORM = { "content-type": "application/x-www-form-urlencoded" };
const oidc = (m: Setup) => m.idp == "oidc";
const members = (m: Setup) => !m.open;

const appPage = (w: World) => `${w.origin()}/documents`;
const startOf = (w: World) => `${w.origin()}/_edge/sign-in?${w.m.open ? "idp=github&" : ""}next=/documents`;
const signIn = (b: Client, w: World) => b.go(w.m.open && w.m.idp == "oidc" ? startOf(w) : appPage(w));
async function signedIn(x: X, w = x.w) {
  const b = await x.open(w);
  await signIn(b, w);
  return b;
}
const frameDoc = (b: Client, w: World, top = appPage(w)) => b.go(w.doc(), { frame: top });
const tabDoc = (b: Client, w: World) => b.go(w.doc());
const served = (v: Visit) => v.status >= 200 && v.status < 300 && !!v.who && v.who != "none";
const short = (v: Visit) => `${trailOf(v)} => ${v.looped ? "a loop" : v.status}`;
const ends = (v: Visit, who: string) => (!v.looped && v.status == 200 && v.who == who ? "" : short(v));
const docOpens = (w: World, v: Visit) =>
  !v.looped && v.status == 200 && v.who == "none" && new URL(v.url).host == new URL(w.doc()).host ? "" : short(v);
const enter = (b: Client, w: World) => (w.m.open && w.m.idp == "oidc" ? signIn(b, w) : b.go(appPage(w)));
const held = async (b: Client, name: string) => (await b.has(name)).length > 0;
/** The gate's own cookies. (Access's cookie is Access's.) */
const own = (c: Config) => new Set(GATE_COOKIES(c).filter((n) => n != "CF_Authorization"));
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const api = (w: World, headers: Record<string, string>, path = "/api/tools/x") => w.fetch(new Request(`${w.origin()}${path}`, { headers }));

/** An agent's app gets a token, with the person's approval in `b` (checks.ts, agentTokens). The app's own requests are no browser's. */
async function agentTokens(b: Client, w: World): Promise<Tokens> {
  const reg = await post(w, "/oauth/register", JSON.stringify({ redirect_uris: [APP], client_name: "Claude Code (erga)" }), {
    "content-type": "application/json",
  });
  const client = ((await reg.json()) as { client_id: string }).client_id;
  const page = `${w.origin()}/oauth/authorize?${new URLSearchParams({ ...WHOLE, client_id: client })}`;
  await b.go(page);
  const yes = await b.go(page, { method: "POST", from: page, body: "approve=1", headers: FORM, follow: false });
  const code = new URL(yes.next ?? "http://none/").searchParams.get("code") ?? "";
  const got = (await (await post(w, "/oauth/token", codeForm(client, code))).json()) as { access_token?: string; refresh_token?: string };
  return { client, code, access: got.access_token ?? "", refresh: got.refresh_token ?? "" };
}

// ---------------------------------------------------------------- the journeys (journeys.ts)

const JOURNEYS: Case[] = [
  {
    id: "journey:cold-app",
    title: "A person opens the app, not signed in: they sign in and it opens",
    bugs: [],
    run: async ({ w, open }) => {
      const b = await open();
      const first = await b.go(appPage(w));
      if (w.m.open && ends(first, "none") && ends(first, "person")) return short(first);
      return ends(w.m.open && w.m.idp == "oidc" ? await signIn(b, w) : await b.go(appPage(w)), "person");
    },
  },
  {
    id: "journey:doc-in-app",
    title: "A signed-in person opens a document in the app",
    bugs: [],
    run: async (x) => docOpens(x.w, await frameDoc(await signedIn(x), x.w)),
  },
  {
    id: "journey:doc-link",
    title: "A signed-in person opens a document's link in a new tab",
    bugs: [],
    run: async (x) => docOpens(x.w, await tabDoc(await signedIn(x), x.w)),
  },
  {
    id: "journey:cold-doc-link",
    title: "A person opens a document's link, not signed in: they sign in and it opens",
    bugs: ["cold-link-same-site", "cold-link-access"],
    run: async (x) => docOpens(x.w, await tabDoc(await x.open(), x.w)),
  },
  {
    id: "journey:cold-doc-frame",
    title: "A document in a frame, in a browser that is not signed in, ends on a page",
    bugs: [],
    run: async (x) => {
      const v = await frameDoc(await x.open(), x.w);
      return v.looped ? short(v) : "";
    },
  },
  {
    id: "journey:provider-no",
    title: "The provider says no: the sign-in ends on a page, and its cookie ends",
    bugs: ["provider-no-loop"],
    on: oidc,
    run: async ({ w, open }) => {
      w.idp = "error";
      const b = await open();
      const v = await b.go(appPage(w));
      if (v.looped) return short(v);
      return (await held(b, "__Host-signin")) ? `${short(v)}, and the sign-in's cookie stays` : "";
    },
  },
  {
    id: "journey:provider-fails",
    title: "The code's exchange fails: a page says so, the cookie ends, and the next try works",
    bugs: ["stale-sign-in-cookie"],
    on: oidc,
    run: async ({ w, open }) => {
      w.idp = "badcode";
      const b = await open();
      const v = await enter(b, w);
      if (v.looped || v.status < 400) return short(v);
      if (await held(b, "__Host-signin")) return `${short(v)}, and the sign-in's cookie stays`;
      w.idp = "code";
      return ends(await enter(b, w), "person");
    },
  },
  {
    id: "journey:no-third-party",
    title: "A browser that blocks other sites' cookies in frames still loads the document host with zero cookies",
    bugs: [],
    blockedOnly: true,
    run: async (x) => docOpens(x.w, await frameDoc(await signedIn(x), x.w)),
  },
  {
    id: "journey:two-tabs",
    title: "Two tabs sign in at once: both end signed in",
    bugs: ["two-tabs"],
    on: (m) => oidc(m) && members(m),
    run: async ({ w, open }) => {
      const b = await open();
      const start = async () => {
        const one = await b.go(appPage(w), { follow: false });
        return (await b.go(one.next!, { follow: false })).next!;
      };
      const [first, second] = [await start(), await start()];
      const a = await b.go(first);
      const c = await b.go(second);
      return [ends(a, "person") && `the first tab: ${short(a)}`, ends(c, "person") && `the second tab: ${short(c)}`]
        .filter(Boolean)
        .join("; ");
    },
  },
  {
    id: "journey:next-own",
    title: "A sign-in whose return address is one of the gate's own asks the provider one time",
    bugs: ["sign-in-twice"],
    on: oidc,
    run: async ({ w, open }) => {
      const wrong: string[] = [];
      for (const next of ["/_edge/sign-in", "/_edge/callback", "/_edge/x"]) {
        const b = await open();
        const v = await b.go(`${w.origin()}/_edge/sign-in?${w.m.open ? "idp=github&" : ""}next=${encodeURIComponent(next)}`);
        const asks = v.steps.filter((s) => atProvider(s.url)).length;
        if (v.looped || asks > 1) wrong.push(`next=${next}: ${v.looped ? "a loop" : `the provider is asked ${asks} times`}`);
      }
      return wrong.join("; ");
    },
  },
  {
    id: "journey:agent-token",
    title: "An agent's app registers, a person approves, and its token opens the API, also after a refresh",
    bugs: [],
    on: oidc,
    run: async (x) => {
      const w = x.w;
      const t = await agentTokens(await signedIn(x), w);
      const call = async (token: string) =>
        (await w.fetch(new Request(`${w.origin()}/mcp`, { headers: { authorization: `Bearer ${token}` } }))).headers.get("x-erga-stub");
      if ((await call(t.access)) != "agent") return "the token did not open the API as the agent";
      // The gate's clock alone: no browser is in what follows.
      wait(3700);
      const again = (await (await post(w, "/oauth/token", refreshForm(t.client, t.refresh))).json()) as { access_token?: string };
      return again.access_token && (await call(again.access_token)) == "agent" ? "" : "the refreshed token did not open the API";
    },
  },
  {
    id: "journey:sign-out",
    title: "A person signs out, then opens the app again",
    bugs: [],
    run: async (x) => {
      const b = await signedIn(x);
      const out = await b.go(`${x.w.origin()}/auth/sign-out`, { method: "POST", from: appPage(x.w), body: "", follow: false });
      if (out.status != 200) return short(out);
      return ends(await enter(b, x.w), "person");
    },
  },
  {
    id: "journey:sign-out-stays",
    title: "Members only: a sign-out ends on a page that starts no sign-in, and the next sign-in asks which account",
    bugs: ["sign-out-back-in"],
    on: members,
    run: async (x) => {
      const w = x.w;
      const b = await signedIn(x);
      const out = await b.go(`${w.origin()}/auth/sign-out`, { method: "POST", from: appPage(w), body: "", follow: false });
      if (out.status != 200) return short(out);
      const end = await b.go(`${w.origin()}/auth/signed-out?end`, { from: appPage(w) });
      const at = new URL(end.url).pathname;
      // Behind Access the last page is Access's own sign-out.
      if (w.m.idp == "access") return !end.looped && end.status == 200 && at == "/cdn-cgi/access/logout" ? "" : short(end);
      if (end.looped || end.status != 200 || end.who != null || at != "/auth/signed-out" || !end.body.includes("You signed out"))
        return short(end);
      if (!end.steps.some((s) => s.url.startsWith(`${ISSUER_END}?`))) return `${short(end)}: not by the provider's own sign-out`;
      const start = await b.go(`${w.origin()}/_edge/sign-in?next=/documents`, { follow: false });
      const prompt = new URL(start.next ?? w.origin()).searchParams.get("prompt");
      return prompt == "select_account" ? "" : "the next sign-in does not ask the provider which account";
    },
  },
  {
    id: "journey:after-a-month",
    title: "Three months later every cookie has ended: the person signs in again",
    bugs: [],
    modelOnly: "a real browser's clock is the machine's: 91 days can't pass (lab.ts has a cookie's end after its Max-Age, in seconds)",
    run: async (x) => {
      const b = await signedIn(x);
      await frameDoc(b, x.w);
      await x.d.pass(91 * 86400);
      const app = ends(await enter(b, x.w), "person");
      return app || docOpens(x.w, await frameDoc(b, x.w));
    },
  },
  {
    id: "journey:signed-out-elsewhere",
    title: "A person who signed out in another browser opens the app: a new sign-in opens it, with no loop",
    bugs: [],
    run: async (x) => {
      const b = await signedIn(x);
      x.w.signOutElsewhere(ADA.sub);
      await x.d.pass(1);
      const v = await b.go(appPage(x.w));
      if (v.looped) return short(v);
      const again = x.w.m.open ? await signIn(b, x.w) : v;
      return again.looped || !served(again) ? `the app did not open again: ${short(again)}` : "";
    },
  },
];

// ---------------------------------------------------------------- the properties (properties.ts)

const PROPERTIES: Case[] = [
  {
    id: "property:sessions-end",
    title:
      "After a person signs out in another browser and revokes their agents' grants, nothing that they held opens anything, and a new sign-in opens the app",
    bugs: [],
    // (The suite also tries a copy of the cookies, in a second browser: a real browser's jar is not copied here.)
    run: async (x) => {
      const w = x.w;
      const b = await signedIn(x);
      await frameDoc(b, w);
      await tabDoc(b, w);
      const tokens = w.m.idp == "oidc" ? await agentTokens(b, w) : null;
      w.signOutElsewhere(ADA.sub);
      w.revokeGrants();
      await x.d.pass(1);
      const opened: string[] = [];
      if (served(await b.go(`${w.origin()}/api/tools/x`, { script: appPage(w) }))) opened.push("the API, from the app's page");
      if (served(await frameDoc(b, w))) opened.push("a document in the app's frame");
      if (served(await tabDoc(b, w))) opened.push("a document's link");
      if (tokens) {
        if ((await api(w, bearer(tokens.access))).ok) opened.push("the API, with the agent's token");
        const again = (await (await post(w, "/oauth/token", refreshForm(tokens.client, tokens.refresh))).json()) as {
          access_token?: string;
        };
        if (again.access_token && (await api(w, bearer(again.access_token))).ok) opened.push("the API, with a refreshed token");
      }
      const page = await b.go(appPage(w));
      const again = w.m.open ? await signIn(b, w) : page;
      const wrong = opened.length ? [`still opens ${opened.join("; ")}`] : [];
      if (page.looped || again.looped || !served(again)) wrong.push("a new sign-in does not open the app");
      return wrong.join("; ");
    },
  },
  {
    id: "property:sessions-end.cookies",
    title: "After their next page, the person's browser keeps no cookie from before the sign-out",
    bugs: [],
    run: async (x) => {
      const w = x.w;
      const b = await signedIn(x);
      await frameDoc(b, w);
      const names = new Set(GATE_COOKIES(w.c));
      const held = async () => (await b.jar()).filter((k) => names.has(k.name)).map((k) => `${k.name}=${k.value}`);
      const before = new Set(await held());
      w.signOutElsewhere(ADA.sub);
      await x.d.pass(1);
      await b.go(appPage(w));
      const left = [...new Set((await held()).filter((k) => before.has(k)).map((k) => k.split("=")[0]))].sort();
      return left.length ? `the browser still holds the old ${left.join(", ")}` : "";
    },
  },
  {
    id: "property:framed.elsewhere",
    title: "Another site's frame gets zero credentials on a document host",
    bugs: ["framed-elsewhere"],
    on: members,
    run: async (x) => {
      const w = x.w;
      const b = await signedIn(x);
      const v = await frameDoc(b, w, EVIL);
      const kept = [...new Set((await b.jar()).filter((k) => k.partition == "example.org").map((k) => k.name))].sort();
      return served(v) || kept.length
        ? `the document opened as ${v.who ?? "none"} in the other site's frame${kept.length ? `, which holds ${kept.join(", ")}` : ""}`
        : "";
    },
  },
  {
    id: "property:cookies",
    title: "Each cookie of the gate's has its attributes (what the answers say; lab.ts has what a browser does with them)",
    bugs: ["framed-elsewhere"],
    run: async (x) => {
      const w = x.w;
      const b = await signedIn(x);
      await frameDoc(b, w);
      await tabDoc(b, w);
      const wrong = new Set<string>();
      for (const { line } of w.cookiesSet) {
        const name = line.split("=")[0];
        if (!GATE_COOKIES(w.c).includes(name) || /Max-Age=0\b/.test(line)) continue;
        if (!/; Secure/.test(line) || !/; HttpOnly/.test(line) || !/; SameSite=Lax\b/.test(line))
          wrong.add(`${name}: not Secure, HttpOnly, SameSite=Lax`);
        if (/; Partitioned/.test(line) || /; Domain=/.test(line)) wrong.add(`${name}: unexpected Partitioned or Domain`);
      }
      return [...wrong].sort().join("; ");
    },
  },
  {
    id: "property:erga-hears",
    title: "Erga hears the caller from the gate, and nothing a client wrote",
    bugs: ["header-hygiene"],
    run: async (x) => {
      const w = x.w;
      const names = [CALLER, ASK, FORM_HEADER, TOKEN, FRONT, "x-erga-wire", "x-erga-exchange", "x-erga-identity"];
      const forged = Object.fromEntries(names.map((n) => [n, "written-by-the-client"]));
      const b = await signedIn(x);
      const tokens = w.m.idp == "oidc" ? await agentTokens(b, w) : null;
      const from = w.reached.length;
      await b.go(appPage(w), { headers: forged });
      await b.go(w.doc(), { frame: appPage(w), headers: forged });
      if (tokens) await api(w, { ...bearer(tokens.access), ...forged });
      await api(w, { ...forged, "cf-access-jwt-assertion": "forged" }, "/llms.txt");
      const wrong = new Set<string>();
      for (const r of w.reached.slice(from)) {
        for (const n of names) if (r.headers[n] == "written-by-the-client") wrong.add(`the client's ${n}`);
        for (const cookie of r.cookies) if (GATE_COOKIES(w.c).includes(cookie)) wrong.add(`the cookie ${cookie}`);
        if (/^Bearer\s/i.test(r.headers.authorization ?? "")) wrong.add("the bearer token");
        if (w.m.idp == "access" && r.headers["cf-access-jwt-assertion"]) wrong.add("Access's proof");
      }
      return wrong.size ? `Erga got ${[...wrong].sort().join(", ")}` : "";
    },
  },
  {
    id: "erga-hears.script",
    title: "(added) A script of the shell's own page writes the gate's header names on its request",
    added: true,
    bugs: ["header-hygiene"],
    run: async (x) => {
      const w = x.w;
      const names = [CALLER, ASK, FORM_HEADER, TOKEN, FRONT, "x-erga-wire", "x-erga-exchange", "x-erga-identity"];
      const b = await signedIn(x);
      const from = w.reached.length;
      await b.go(`${w.origin()}/api/tools/x`, {
        script: appPage(w),
        headers: Object.fromEntries(names.map((n) => [n, "written-by-the-client"])),
      });
      const got = names.filter((n) => w.reached.slice(from).some((r) => r.headers[n] == "written-by-the-client"));
      return got.length ? `Erga got the script's ${got.join(", ")}` : "";
    },
  },
  {
    id: "property:issuer",
    title: "A callback that names another issuer is refused",
    bugs: ["issuer-param"],
    on: oidc,
    run: async ({ w, open }) => {
      const b = await open();
      // (Where anyone may come in: Google, which has an issuer's name. GitHub's callback's `iss` is not read.)
      const start = await b.go(`${w.origin()}/_edge/sign-in?${w.m.open ? "idp=google&" : ""}next=/documents`, { follow: false });
      const state = new URL(start.next!).searchParams.get("state")!;
      const back = await b.go(
        `${w.origin()}/_edge/callback?${new URLSearchParams({ state, code: "good", iss: "https://evil.example.org" })}`
      );
      return served(back) ? "the sign-in ended as the person, with another issuer's name in the callback" : "";
    },
  },
  {
    id: "property:sign-out",
    title: "A sign-out ends every cookie of the gate's",
    bugs: ["stale-sign-in-cookie", "sign-out-partition"],
    run: async (x) => {
      const w = x.w;
      const b = await signedIn(x);
      await frameDoc(b, w);
      await tabDoc(b, w);
      // A second tab started a sign-in and left it.
      if (w.m.idp == "oidc") await b.go(startOf(w), { follow: false });
      await b.go(`${w.origin()}/auth/sign-out`, { method: "POST", from: appPage(w), body: "", follow: false });
      if (!w.m.open) await b.go(`${w.origin()}/auth/signed-out?end`, { from: appPage(w) });
      // (The mark that the browser signed out names nobody: it stays, for the next sign-in.)
      const names = own(w.c);
      names.delete(OUT(w.c));
      const left = (await b.jar()).filter((k) => names.has(k.name)).map((k) => k.name);
      return left.length ? `the browser still holds ${[...new Set(left)].sort().join(", ")}` : "";
    },
  },
  {
    id: "property:redirects",
    title: "No address of the gate's sends a browser off the deployment",
    bugs: [],
    run: async (x) => {
      const w = x.w;
      const targets = [
        "https://evil.example.org/",
        "//evil.example.org/",
        "/\\evil.example.org",
        "https://erga.example.com.evil.example.org/",
        "javascript:alert(1)",
      ];
      const b = await signedIn(x);
      const ours = (to: string) =>
        [w.c.shell, new URL(IDP.authorize).host].includes(new URL(to).host) || new URL(to).host.endsWith(`.${w.c.content}`);
      const wrong: string[] = [];
      for (const t of targets) {
        const tries: [string, string][] = [
          ["sign-in next", `${w.origin()}/_edge/sign-in?${w.m.open ? "idp=github&" : ""}next=${encodeURIComponent(t)}`],
        ];
        for (const [name, address] of tries) {
          const v = await (await x.open()).go(address, { max: 6 });
          const signed = await b.go(address, { max: 6 });
          const off = [v, signed].flatMap((y) => y.steps.map((s) => s.url)).find((u) => !ours(u));
          if (off) wrong.push(`${name}=${t}: the browser went to ${off}`);
        }
      }
      return wrong.join("; ");
    },
  },
];

// ---------------------------------------------------------------- the attackers' moves (attackers.ts)

/** A document's script sends a request that changes something to the shell, with the person's cookies. */
const docPost = (type: string, noCors: boolean) => async (x: X) => {
  const w = x.w;
  const b = await signedIn(x);
  const before = w.reached.length;
  await b.go(`${w.origin()}/api/tools/x`, { method: "POST", script: w.doc(), body: "{}", headers: { "content-type": type }, noCors });
  const got = w.reached.slice(before).find((r) => r.method == "POST" && r.caller.kind == "person");
  if (!got) return "";
  return w.o.ergaChecksOrigin === false ? "the request reached Erga as the person; only Erga's own check of the Origin stops it" : "";
};

const ATTACKERS: Case[] = [
  {
    id: "attacker:doc.cookies",
    title: "A document's script reads the gate's cookies, and writes its own under their names",
    bugs: [],
    run: async (x) => {
      const w = x.w;
      const b = await signedIn(x);
      const doc = w.doc();
      const names = GATE_COOKIES(w.c);
      const reads = (await b.reads(doc)).filter((n) => names.includes(n));
      if (reads.length) return `the script reads ${reads.join(", ")}`;
      for (const name of names) await b.script(doc, `${name}=forged; Domain=${w.c.shell}; Path=/; Secure`);
      const v = await b.go(appPage(w));
      return served(v) && v.who == "person" ? "" : `after the script's cookies the app answers ${v.status} as ${v.who ?? "nobody"}`;
    },
  },
  {
    id: "attacker:doc.post",
    title: "A document's script acts as the person at the shell",
    bugs: [],
    run: docPost("application/json", false),
  },
  {
    id: "attacker:doc.post.gate-alone",
    title:
      "The same, if a route of Erga's forgets its own check of the Origin (text/plain: as JSON, a real browser asks first and never sends it)",
    bugs: ["origin"],
    o: { ergaChecksOrigin: false },
    run: docPost("text/plain", false),
  },
  {
    id: "doc.post.plain",
    title: "(added) The same, as text/plain with fetch's no-cors: the request that needs no preflight",
    added: true,
    bugs: ["origin"],
    o: { ergaChecksOrigin: false },
    run: docPost("text/plain", true),
  },
  {
    id: "attacker:site.post",
    title: "Another site's form acts as the person",
    bugs: [],
    o: { ergaChecksOrigin: false },
    run: async (x) => {
      const w = x.w;
      const b = await signedIn(x);
      const before = w.reached.length;
      await b.go(`${w.origin()}/api/tools/x`, { method: "POST", from: EVIL, body: "a=1", headers: FORM });
      await b.go(`${w.origin()}/api/tools/x`, { method: "POST", frame: EVIL, from: EVIL, body: "a=1", headers: FORM });
      return w.reached.slice(before).some((r) => r.caller.kind == "person") ? "the form reached Erga as the person" : "";
    },
  },
  {
    id: "attacker:site.approves",
    title: "Another site's form approves its own app",
    bugs: [],
    on: oidc,
    o: { ergaChecksOrigin: false },
    run: async (x) => {
      const w = x.w;
      const b = await signedIn(x);
      const page = `${w.origin()}/oauth/authorize?${new URLSearchParams({ ...WHOLE, client_id: "Evil.abc123" })}`;
      const tab = await b.go(page, { method: "POST", from: EVIL, body: "approve=1", headers: FORM, follow: false });
      const frame = await b.go(page, { method: "POST", frame: EVIL, from: EVIL, body: "approve=1", headers: FORM, follow: false });
      return [tab, frame].some((v) => /[?&]code=/.test(v.next ?? "")) ? "the gate signed a code for the other site's form" : "";
    },
  },
  {
    id: "attacker:client.unregistered",
    title: "An app that never registered asks for an approval",
    bugs: ["client-id"],
    on: oidc,
    run: async (x) => {
      const b = await signedIn(x);
      const v = await b.go(`${x.w.origin()}/oauth/authorize?${new URLSearchParams({ ...WHOLE, client_id: "Claude-Code.never1" })}`);
      return served(v) ? "the approval page opens for a client ID that the gate never gave out, under the name it carries" : "";
    },
  },
  {
    id: "attacker:client.callback",
    title: "A sign-in's callback in a browser that did not start it",
    bugs: [],
    on: oidc,
    run: async (x) => {
      const w = x.w;
      const mine = await x.open();
      const start = await mine.go(startOf(w), { follow: false });
      const state = new URL(start.next!).searchParams.get("state")!;
      const address = `${w.origin()}/_edge/callback?${new URLSearchParams({ state, code: "good" })}`;
      // The victim's browser opens the attacker's callback: it must not be signed in as the attacker.
      const victim = await x.open();
      const v = await victim.go(address, { from: EVIL });
      return served(v) || (await held(victim, "__Host-erga")) ? "another browser ended the sign-in" : "";
    },
  },
];

// ---------------------------------------------------------------- added: a frame with no proof

const ADDED: Case[] = [
  {
    id: "framed-sign-in",
    title:
      "(added) A frame of the app with no proof, in another site's page, in a document's page and in the app's own: where it ends, and what it keeps",
    added: true,
    bugs: ["framed-sign-in"],
    on: (m) => oidc(m) && members(m),
    run: async (x) => {
      const w = x.w;
      const out: string[] = [];
      for (const [name, top] of [
        ["another site's page", EVIL],
        ["a document's page", w.doc()],
        ["the app's own page", appPage(w)],
      ]) {
        const b = await x.open();
        const v = await b.go(appPage(w), { frame: top });
        const asked = v.steps.some((s) => atProvider(s.url));
        const kept = [...new Set((await b.jar()).filter((k) => own(w.c).has(k.name)).map((k) => k.name))].sort();
        out.push(
          `in ${name}: ${asked ? "the frame went to the provider" : "the frame did not go to the provider"}, ended ${v.status}${v.who ? ` as ${v.who}` : ""}, the browser holds ${kept.join(", ") || "nothing"}`
        );
      }
      return out.join("\n");
    },
  },
];

/** The cases whose sign-in is in the steps that count, again with the provider on a site of its own. */
const FAR = [
  "journey:cold-app",
  "journey:cold-doc-link",
  "journey:cold-doc-frame",
  "journey:provider-no",
  "journey:two-tabs",
  "attacker:client.callback",
  "framed-sign-in",
];
const all = [...JOURNEYS, ...PROPERTIES, ...ATTACKERS, ...ADDED];
export const CASES: Case[] = [
  ...all,
  ...all
    .filter((c) => FAR.includes(c.id))
    .map(
      (c): Case => ({
        ...c,
        id: `${c.id.replace(/^\w+:/, "")}.far-provider`,
        title: `(added) With the provider on a site of its own: ${c.title.replace(/^\(added\) /, "")}`,
        added: true,
        far: true,
        on: (m) => oidc(m) && (c.on?.(m) ?? true),
      })
    ),
];
