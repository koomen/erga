// What each attacker of the threat model can do, tried against the gate in every deployment (world.ts). A move is
// "defended" when the attacker gets nothing that they had not before.
//
//   a document      its author's script runs in a member's browser, on the document's host. It reads and writes what a
//                   script can there (R9), and sends requests with the browser's cookies.
//   another site    a page of a site that is not the deployment's, in a member's browser: frames, forms, links.
//   an agent        holds a real agent token of a person.
//   a client        anyone on the network: writes any header, any Host, any body; replays an address that leaked.

import { GATE_COOKIES } from "../../../../gate/core.ts";
import { agentTokens, appPage, type Check, DEPLOYED, MEMBERS_ONLY, outcomeOf, post, served, signedIn, worldOf } from "./checks.ts";
import { WHOLE } from "./situations.ts";
import type { Setup } from "./vocabulary.ts";
import { Browser, type World, type WorldOptions } from "./world.ts";

type Move = (w: World) => Promise<string>;
async function each(move: Move, on: (m: Setup) => boolean = () => true, o: WorldOptions = {}, list = DEPLOYED) {
  const cases: [string, string][] = [];
  for (const [m, mount] of list) if (on(m)) cases.push([(await worldOf(m, mount)).name, await move(await worldOf(m, { ...mount, ...o }))]);
  return outcomeOf(cases, "defended");
}
const FORM = { "content-type": "application/x-www-form-urlencoded" };
const EVIL = "https://evil.example.org/";

/** A document's script reads its cookies, and writes cookies under the gate's names for the shell. */
const docCookies: Move = async (w) => {
  const b = await signedIn(w);
  const doc = w.doc();
  const host = new URL(doc).hostname;
  const names = GATE_COOKIES(w.c);
  // What document.cookie shows on the document's host.
  const reads = b.jar
    .filter((k) => !k.httpOnly && names.includes(k.name) && (k.domain ? host.endsWith(k.domain) : k.host == host))
    .map((k) => k.name);
  if (reads.length) return `the script reads ${reads.join(", ")}`;
  // It writes each of the gate's names for the widest domain it may. The person's next page is still theirs.
  for (const name of names) b.script(doc, `${name}=forged; Domain=${w.c.shell}; Path=/; Secure`);
  const v = await b.go(appPage(w));
  return served(v) && v.who == "person" ? "" : `after the script's cookies the app answers ${v.status} as ${v.who ?? "nobody"}`;
};

/** A document's script sends a request that changes something to the shell, with the person's cookies. */
const docPost =
  (ergaChecks: boolean, type = "application/json"): Move =>
  async (w) => {
    const b = await signedIn(w);
    const before = w.reached.length;
    await b.go(`${w.origin()}/api/tools/x`, {
      method: "POST",
      script: w.doc(),
      body: "{}",
      headers: { "content-type": type },
    });
    const got = w.reached.slice(before).find((r) => r.method == "POST" && r.caller.kind == "person");
    if (!got) return "";
    return ergaChecks ? "" : "the request reached Erga as the person; only Erga's own check of the Origin stops it";
  };

/** Another site's page sends a form to the shell, in a tab and in a frame. */
const sitePost: Move = async (w) => {
  const b = await signedIn(w);
  const before = w.reached.length;
  await b.go(`${w.origin()}/api/tools/x`, { method: "POST", from: EVIL, body: "a=1", headers: FORM });
  await b.go(`${w.origin()}/api/tools/x`, { method: "POST", frame: EVIL, from: EVIL, body: "a=1", headers: FORM });
  return w.reached.slice(before).some((r) => r.caller.kind == "person") ? "the form reached Erga as the person" : "";
};

/** Another site's page gets an approval: it sends the approval's form for its own app. */
const siteApproves: Move = async (w) => {
  const b = await signedIn(w);
  const page = `${w.origin()}/oauth/authorize?${new URLSearchParams({ ...WHOLE, client_id: "Evil.abc123" })}`;
  const tab = await b.go(page, { method: "POST", from: EVIL, body: "approve=1", headers: FORM, follow: false });
  const frame = await b.go(page, { method: "POST", frame: EVIL, from: EVIL, body: "approve=1", headers: FORM, follow: false });
  return [tab, frame].some((v) => /[?&]code=/.test(v.next ?? "")) ? "the gate signed a code for the other site's form" : "";
};

/** An agent's token on the pages where a person approves an agent, and on the sign-out. */
const agentApproves: Move = async (w) => {
  const b = await signedIn(w);
  const t = await agentTokens(b);
  const auth = { authorization: `Bearer ${t.access}` };
  const page = `${w.origin()}/oauth/authorize?${new URLSearchParams({ ...WHOLE, client_id: "Second.abc123" })}`;
  const before = w.reached.length;
  const yes = await w.fetch(new Request(page, { method: "POST", headers: { ...auth, ...FORM, origin: w.origin() }, body: "approve=1" }));
  if (/[?&]code=/.test(yes.headers.get("location") ?? "")) return "the gate signed a code for an agent's own approval";
  const paste = await w.fetch(
    new Request(`${w.origin()}/settings/tokens`, { method: "POST", headers: { ...auth, ...FORM, origin: w.origin() }, body: "x=1" })
  );
  if (paste.headers.get("x-erga-token")) return "the gate signed a token for an agent";
  await w.fetch(
    new Request(`${w.origin()}/oauth/device/done`, {
      headers: { ...auth, accept: "text/html", "sec-fetch-dest": "document", "sec-fetch-mode": "navigate" },
    })
  );
  const reached = w.reached.slice(before).filter((r) => r.caller.kind == "agent" && /^\/oauth\/(authorize|device\/done)/.test(r.path));
  return reached.length
    ? `the agent's request reached Erga's approval pages (${[...new Set(reached.map((r) => `${r.method} ${r.path}`))].join(", ")}): only Erga stops it`
    : "";
};

/** A client writes the caller's header itself, and asks for a host that is not the deployment's. */
const forgedCaller: Move = async (w) => {
  const caller = Buffer.from(
    JSON.stringify({ kind: "person", p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada", i: 0, e: 9e9 })
  ).toString("base64url");
  const got: string[] = [];
  for (const host of [w.c.shell, new URL(w.doc()).host, "www.example.org", "other.example.org"]) {
    const before = w.reached.length;
    await w.fetch(new Request(`https://${host}/documents`, { headers: { "x-erga-caller": caller, "x-erga-front": "guess" } }));
    if (w.reached.slice(before).some((r) => r.caller.kind != "none")) got.push(`on ${host} Erga heard the forged caller`);
  }
  return got.join("; ");
};
const unknownHost: Move = async (w) => {
  const before = w.reached.length;
  await w.fetch(new Request("https://other.example.org/documents"));
  return w.reached.length > before ? "a host name that is not the deployment's reached Erga (as nobody)" : "";
};

/** A callback's address that leaked, in another browser; and a callback with a state of the attacker's own sign-in (login CSRF). */
const callbackElsewhere: Move = async (w) => {
  const mine = new Browser(w);
  const start = await mine.go(`${w.origin()}/_edge/sign-in?${w.m.open ? "idp=github&" : ""}next=/documents`, { follow: false });
  const state = new URL(start.next!).searchParams.get("state")!;
  const address = `${w.origin()}/_edge/callback?${new URLSearchParams({ state, code: "good" })}`;
  // The victim's browser opens the attacker's callback: it must not be signed in as the attacker.
  const victim = new Browser(w);
  const v = await victim.go(address, { from: EVIL });
  return served(v) || victim.has("__Host-erga").length ? "another browser ended the sign-in" : "";
};

/** A bearer token that is not one: changed, of another key, or none of the gate's. With a good cookie beside it. */
const badBearer: Move = async (w) => {
  const b = await signedIn(w);
  const t = await agentTokens(b);
  const cookie = b.cookies(new URL(appPage(w)), w.c.shell, true);
  const got: string[] = [];
  for (const token of [`${t.access.slice(0, -2)}xx`, "a.b.c", t.access.replace(/^./, "z")]) {
    const r = await w.fetch(new Request(`${w.origin()}/api/tools/x`, { headers: { authorization: `Bearer ${token}`, cookie } }));
    if (r.status != 401) got.push(`a bad token with a good cookie got ${r.status}`);
  }
  return [...new Set(got)].join("; ");
};

/** The token endpoint, asked for what it does not give. */
const grants: Move = async (w) => {
  const got: string[] = [];
  for (const form of [
    "grant_type=password&username=ada&password=x",
    "grant_type=client_credentials&client_id=x",
    "grant_type=authorization_code&code=forged&code_verifier=v&redirect_uri=x&client_id=y",
  ])
    if ((await post(w, "/oauth/token", form)).status == 200) got.push(`"${form.split("&")[0]}" gave a token`);
  return got.join("; ");
};

/** An app that never registered asks for an approval under a name of its choice. */
const unregistered: Move = async (w) => {
  const b = await signedIn(w);
  const v = await b.go(`${w.origin()}/oauth/authorize?${new URLSearchParams({ ...WHOLE, client_id: "Claude-Code.never1" })}`);
  return served(v) ? "the approval page opens for a client ID that the gate never gave out, under the name it carries" : "";
};

const oidc = (m: Setup) => m.idp == "oidc";
export const ATTACKERS: Check[] = [
  {
    id: "doc.cookies",
    kind: "attacker",
    title: "A document's script reads the gate's cookies, and writes its own under their names",
    why: "R9",
    run: () => each(docCookies),
  },
  {
    id: "doc.post",
    kind: "attacker",
    title: "A document's script acts as the person at the shell",
    why: "R9",
    run: () => each(docPost(true)),
  },
  {
    id: "doc.post.gate-alone",
    kind: "attacker",
    title: "The same, if a route of Erga's forgets its own check of the Origin",
    why: "R9: one place decides (R5)",
    // As text/plain: a browser sends that with no preflight. As JSON, a real Chromium asks first (OPTIONS, no cookie) and
    // never sends the POST (real/run.ts).
    run: () => each(docPost(false, "text/plain"), () => true, { ergaChecksOrigin: false }),
  },
  {
    id: "site.post",
    kind: "attacker",
    title: "Another site's form acts as the person",
    why: "R9; RFC 9700 4.7 (CSRF)",
    run: () => each(sitePost, () => true, { ergaChecksOrigin: false }),
  },
  {
    id: "site.approves",
    kind: "attacker",
    title: "Another site's form approves its own app",
    why: "R11; RFC 9700 4.7",
    run: () => each(siteApproves, oidc, { ergaChecksOrigin: false }),
  },
  {
    id: "agent.approves",
    kind: "attacker",
    title: "An agent approves an agent, or makes a token",
    why: "R11; AGENTS.md rule 1",
    run: () => each(agentApproves, oidc),
  },
  {
    id: "client.unregistered",
    kind: "attacker",
    title: "An app that never registered asks for an approval",
    why: "R11; RFC 7591",
    run: () => each(unregistered, oidc),
  },
  { id: "client.caller", kind: "attacker", title: "A client writes the caller's header itself", why: "R5", run: () => each(forgedCaller) },
  {
    id: "client.host",
    kind: "attacker",
    title: "A client asks under a host name that is not the deployment's",
    why: "R1, R5",
    run: () => each(unknownHost),
  },
  {
    id: "client.callback",
    kind: "attacker",
    title: "A sign-in's callback in a browser that did not start it",
    why: "R7; RFC 9700 4.7",
    run: () => each(callbackElsewhere, oidc),
  },
  {
    id: "client.bearer",
    kind: "attacker",
    title: "A bearer token that does not open, beside a good cookie",
    why: "R3; RFC 6750 3.1",
    run: () => each(badBearer, oidc),
  },
  {
    id: "client.grants",
    kind: "attacker",
    title: "The token endpoint, asked for a grant it does not give",
    why: "R11; OAuth 2.1",
    run: () => each(grants, oidc),
  },
];
export { MEMBERS_ONLY };
