// What must hold of the gate in every deployment, whatever a client does. Each property comes from a requirement
// (table.ts, REQUIREMENTS) or an RFC's rule, and tries each deployment and each variant it can make (checks.ts).

import { accessOf } from "../../../../gate/access.ts";
import { type Config, GATE_COOKIES, GATE_HEADERS } from "../../../../gate/core.ts";
import { OUT } from "../../../../gate/http.ts";
import { oidcExchange } from "../../../../gate/oidc.ts";
import {
  agentTokens,
  appPage,
  type Check,
  codeForm,
  DEPLOYED,
  frameDoc,
  MEMBERS_ONLY,
  outcomeOf,
  post,
  refreshForm,
  served,
  signedIn,
  signIn,
  tabDoc,
  worldOf,
} from "./checks.ts";
import { ADA, APP, WHOLE } from "./situations.ts";
import { Browser, IDP, wait } from "./world.ts";

const EVIL = "https://evil.example.org/";
const ROOT = new URL("../../../../", import.meta.url).pathname;
/** The gate's own cookies. (Access's cookie is Access's: its sign-out ends it, at /cdn-cgi/access/logout.) */
const own = (c: Config) => new Set(GATE_COOKIES(c).filter((n) => n != "CF_Authorization"));
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const api = (w: Awaited<ReturnType<typeof worldOf>>, headers: Record<string, string>, path = "/api/tools/x") =>
  w.fetch(new Request(`${w.origin()}${path}`, { headers }));

// ---------------------------------------------------------------- R4: removal

/**
 * A person signs in and gets everything the gate hands out; an admin removes them; then each thing they hold, and a
 * new sign-in, is tried. `fed`: the gate's deny list has the person in every mount (else as deployed: world.ts).
 */
async function removal(fed: boolean) {
  const cases: [string, string][] = [];
  for (const [m, o] of DEPLOYED) {
    const w = await worldOf(m, fed ? { ...o, denyList: true } : o);
    const b = await signedIn(w);
    await frameDoc(b);
    await tabDoc(b);
    const tokens = m.idp == "oidc" ? await agentTokens(b) : null;
    w.removed.add(ADA.sub);
    const opened: string[] = [];
    // The documents first: a person who never opens the app again still holds these cookies.
    if (served(await frameDoc(b))) opened.push("a document in the app's frame");
    if (served(await tabDoc(b))) opened.push("a document's link");
    if (served(await b.go(appPage(w)))) opened.push("the app");
    if (tokens) {
      if ((await api(w, bearer(tokens.access))).ok) opened.push("the API, with the agent's token");
      const again = (await (await post(w, "/oauth/token", refreshForm(tokens.client, tokens.refresh))).json()) as { access_token?: string };
      if (again.access_token && (await api(w, bearer(again.access_token))).ok) opened.push("the API, with a refreshed token");
    }
    // A browser with nothing, where the provider still knows the person: a new sign-in, then a document.
    const fresh = new Browser(w);
    if (served(await signIn(fresh))) opened.push("the app, after a new sign-in");
    if (served(await frameDoc(fresh))) opened.push("a document, after a new sign-in");
    if (served(await tabDoc(fresh))) opened.push("a document's link, after a new sign-in");
    cases.push([w.name, opened.length ? `still opens ${opened.join("; ")}` : ""]);
  }
  return outcomeOf(cases, "a removed person opens nothing");
}

/** After the gate refuses a removed person (mounts with an edge deny list; CloudFront refuses at Erga), their browser holds none of the gate's cookies. */
async function removalEndsCookies() {
  const cases: [string, string][] = [];
  for (const [m, o] of DEPLOYED.filter(([, x]) => x.mount != "cloudfront")) {
    const w = await worldOf(m, { ...o, denyList: true });
    const b = await signedIn(w);
    await frameDoc(b);
    w.removed.add(ADA.sub);
    await b.go(appPage(w));
    await frameDoc(b);
    const names = own(w.c);
    const left = [...new Set(b.jar.filter((k) => names.has(k.name) && k.ends > Date.now()).map((k) => k.name))];
    cases.push([w.name, left.length ? `the browser still holds ${left.join(", ")}` : ""]);
  }
  return outcomeOf(cases, "no cookie is left");
}

// ---------------------------------------------------------------- R9: framing, and the cookies' attributes

/** Another site's page puts a document in a frame, in a signed-in person's browser: the frame gets zero credentials. */
async function framedElsewhere() {
  const cases: [string, string][] = [];
  for (const [m, o] of MEMBERS_ONLY) {
    const w = await worldOf(m, o);
    const b = await signedIn(w);
    const v = await frameDoc(b, { top: EVIL });
    const kept = b.jar.filter((k) => k.partition == "example.org").map((k) => k.name);
    cases.push([
      w.name,
      served(v) || kept.length
        ? `the document opened as ${v.who ?? "none"} in the other site's frame${kept.length ? `, which holds ${kept.join(", ")}` : ""}`
        : "",
    ]);
  }
  return outcomeOf(cases, "the frame got zero credentials");
}

/** Each cookie that the gate sets: Secure, HttpOnly, SameSite=Lax, host-only, zero Partitioned/SameSite=None cookies. */
async function cookieAttributes() {
  const cases = new Map<string, string>();
  for (const [m, o] of DEPLOYED) {
    const w = await worldOf(m, o);
    const b = await signedIn(w);
    await frameDoc(b);
    await tabDoc(b);
    for (const { line } of w.cookiesSet) {
      const name = line.split("=")[0];
      if (!GATE_COOKIES(w.c).includes(name) || /Max-Age=0\b/.test(line)) continue;
      const wrong = [
        !/; Secure/.test(line) && "not Secure",
        !/; HttpOnly/.test(line) && "not HttpOnly",
        !/; SameSite=Lax\b/.test(line) && "not SameSite=Lax",
        /; Partitioned/.test(line) && "unexpected Partitioned attribute",
        /; Domain=/.test(line) && "unexpected Domain attribute",
      ].filter(Boolean);
      cases.set(`${name} (${modeKeyOf(w.name)})`, wrong.join("; "));
    }
  }
  return outcomeOf([...cases], "every cookie has its attributes");
}
const modeKeyOf = (name: string) => name.replace(/ on CloudFront.*/, "");

// ---------------------------------------------------------------- R5: Erga hears only the gate

/**
 * Nothing that a client writes under one of the gate's own header names reaches Erga, and no proof does: none of the
 * gate's cookies, no bearer token, no proof of Access.
 */
async function ergaHearsOnlyTheGate() {
  const cases: [string, string][] = [];
  const names = GATE_HEADERS;
  const forged = Object.fromEntries(names.map((n) => [n, "written-by-the-client"]));
  for (const [m, o] of DEPLOYED) {
    const w = await worldOf(m, o);
    const b = await signedIn(w);
    const tokens = m.idp == "oidc" ? await agentTokens(b) : null;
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
      if (m.idp == "access" && r.headers["cf-access-jwt-assertion"]) wrong.add("Access's proof");
    }
    cases.push([w.name, wrong.size ? `Erga got ${[...wrong].join(", ")}` : ""]);
  }
  return outcomeOf(cases, "Erga got the caller and nothing else");
}

// ---------------------------------------------------------------- R3: a proof's claims (RFC 7519 4.1, OIDC Core 3.1.3.7)

type Claims = Record<string, unknown>;
/** Each way for a signed token's claims to be wrong. A verifier must refuse every one. */
const WRONG_CLAIMS: [string, string, (c: Claims, aud: string) => Claims][] = [
  ["iss", "another issuer (RFC 7519 4.1.1)", (c) => ({ ...c, iss: "https://evil.example.org" })],
  ["aud", "another audience (RFC 7519 4.1.3)", (c) => ({ ...c, aud: "another-client" })],
  ["exp", "ended (RFC 7519 4.1.4)", (c) => ({ ...c, exp: Math.floor(Date.now() / 1000) - 10 })],
  ["no exp", "no end (OIDC Core 2: exp is required)", ({ exp: _exp, ...c }) => c],
  ["nbf", "not valid for another hour (RFC 7519 4.1.5)", (c) => ({ ...c, nbf: Math.floor(Date.now() / 1000) + 3600 })],
  ["no sub", "no subject (OIDC Core 2)", ({ sub: _sub, ...c }) => c],
  ["azp missing", "two audiences and no authorized party (OIDC Core 3.1.3.7, 4)", (c, aud) => ({ ...c, aud: [aud, "another-client"] })],
  [
    "azp",
    "an authorized party that is another client (OIDC Core 3.1.3.7, 5)",
    (c, aud) => ({ ...c, aud: [aud, "another-client"], azp: "another-client" }),
  ],
];
const b64 = (o: unknown) => Buffer.from(typeof o == "string" ? o : JSON.stringify(o)).toString("base64url");

async function claims() {
  const cases: [string, string][] = [];
  const good: Claims = { iss: IDP.issuer, aud: IDP.client, exp: Math.floor(Date.now() / 1000) + 300, sub: ADA.sub, email: ADA.email };
  const oidc = (c: Claims) =>
    oidcExchange("sso", { ...IDP, secret: "s" }, { code: "c", verifier: "v", redirect: "r" }, (async () =>
      Response.json({ id_token: `${b64({ alg: "RS256" })}.${b64(c)}.sig` })) as unknown as typeof fetch);
  if (!(await oidc(good))) cases.push(["the provider's ID token, as it should be", "refused"]);
  // An address counts only when the provider says that it checked it: Erga finds a person by it.
  for (const [name, more] of [
    ["no email_verified", {}],
    ["email_verified false", { email_verified: false }],
  ] as const)
    cases.push([`the provider's ID token: ${name}`, (await oidc({ ...good, ...more }))?.email ? "the address went on as checked" : ""]);
  if ((await oidc({ ...good, email_verified: true }))?.email != ADA.email)
    cases.push(["the provider's ID token: a checked address", "lost"]);
  for (const [name, why, change] of WRONG_CLAIMS)
    cases.push([`the provider's ID token: ${name}`, (await oidc(change(good, IDP.client))) ? `accepted with ${why}` : ""]);

  // Access's proof: the team's RS256 key signs it.
  const team = "team-x";
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  );
  const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k1" };
  const certs = (async () => Response.json({ keys: [jwk] })) as unknown as typeof fetch;
  const access = async (c: Claims, head: object = { alg: "RS256", kid: "k1" }, sign = true) => {
    const text = `${b64(head)}.${b64(c)}`;
    const mac = sign
      ? Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, Buffer.from(text))).toString("base64url")
      : "";
    return accessOf(
      new Request("https://erga.example.com/", { headers: { "cf-access-jwt-assertion": `${text}.${mac || "x"}` } }),
      { team, aud: "aud-1" },
      certs
    );
  };
  const proof: Claims = { ...good, iss: `https://${team}.cloudflareaccess.com`, aud: "aud-1" };
  if (!(await access(proof))) cases.push(["Access's proof, as it should be", "refused"]);
  for (const [name, why, change] of WRONG_CLAIMS.filter(([n]) => !n.startsWith("azp")))
    cases.push([`Access's proof: ${name}`, (await access(change(proof, "aud-1"))) ? `accepted with ${why}` : ""]);
  cases.push(["Access's proof: alg none", (await access(proof, { alg: "none", kid: "k1" }, false)) ? "accepted with no signature" : ""]);
  cases.push([
    "Access's proof: another key",
    (await access(proof, { alg: "RS256", kid: "k1" }, false)) ? "accepted with a wrong signature" : "",
  ]);
  return outcomeOf(cases, "every wrong claim was refused");
}

/**
 * RFC 9207: a callback that names another issuer than the sign-in's provider is refused (the mix-up attack, RFC 9700
 * 4.4), where the provider has an issuer's name: the organization's issuer, and Google where anyone may come in.
 * (GitHub publishes none, and its callback's `iss` is not read: decided on 4 December 2026.)
 */
async function issuerOfCallback() {
  const cases: [string, string][] = [];
  for (const [m, o] of DEPLOYED.filter(([m]) => m.idp == "oidc")) {
    const w = await worldOf(m, o);
    const b = new Browser(w);
    const start = await b.go(`${w.origin()}/_edge/sign-in?${m.open ? "idp=google&" : ""}next=/documents`, { follow: false });
    const state = new URL(start.next!).searchParams.get("state")!;
    const back = await b.go(
      `${w.origin()}/_edge/callback?${new URLSearchParams({ state, code: "good", iss: "https://evil.example.org" })}`
    );
    cases.push([w.name, served(back) ? "the sign-in ended as the person, with another issuer's name in the callback" : ""]);
  }
  return outcomeOf(cases, "refused");
}

// ---------------------------------------------------------------- R11: codes and tokens

/** RFC 6749 4.1.2: a code is used once. RFC 7636: only with its verifier. RFC 6749 4.1.3: only by its client, with its redirect. */
async function codes() {
  const cases: [string, string][] = [];
  for (const [m, o] of DEPLOYED.filter(([m]) => m.idp == "oidc")) {
    const w = await worldOf(m, o);
    const b = await signedIn(w);
    const t = await agentTokens(b);
    const page = `${w.origin()}/oauth/authorize?${new URLSearchParams({ ...WHOLE, client_id: t.client })}`;
    const code = async () =>
      new URL(
        (
          await b.go(page, {
            method: "POST",
            from: page,
            body: "approve=1",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            follow: false,
          })
        ).next ?? "http://none/"
      ).searchParams.get("code") ?? "";
    const takes = async (form: string) => (await post(w, "/oauth/token", form)).status == 200;
    cases.push([
      `${w.name}: a code, a second time`,
      (await takes(codeForm(t.client, t.code))) ? "it gave a token again (RFC 6749 4.1.2: at most once)" : "",
    ]);
    const answered = await b.go(page, {
      method: "POST",
      from: page,
      body: "approve=1",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      follow: false,
    });
    cases.push([
      `${w.name}: the approval's answer names its issuer`,
      new URL(answered.next ?? "http://none/").searchParams.get("iss")
        ? ""
        : "no iss in the redirect to the app (RFC 9207: for an app that talks to several servers)",
    ]);
    cases.push([
      `${w.name}: a wrong verifier`,
      (await takes(codeForm(t.client, await code(), { code_verifier: "w".repeat(43) }))) ? "it gave a token" : "",
    ]);
    cases.push([`${w.name}: another client`, (await takes(codeForm("Other.abc123", await code()))) ? "it gave a token" : ""]);
    cases.push([
      `${w.name}: another redirect`,
      (await takes(codeForm(t.client, await code(), { redirect_uri: `${APP}/x` }))) ? "it gave a token" : "",
    ]);
    cases.push([`${w.name}: a refresh grant as a bearer token`, (await api(w, bearer(t.refresh))).ok ? "the API took it" : ""]);
    cases.push([`${w.name}: a token as a refresh grant`, (await takes(refreshForm(t.client, t.access))) ? "it gave a token" : ""]);
    cases.push([`${w.name}: a code as a bearer token`, (await api(w, bearer(await code()))).ok ? "the API took it" : ""]);
    wait(3601);
    cases.push([`${w.name}: a token, after its hour`, (await api(w, bearer(t.access))).ok ? "the API took it" : ""]);
  }
  return outcomeOf(cases, "codes and tokens held");
}

// ---------------------------------------------------------------- R13: sign-out

/** After a sign-out, the browser holds none of the gate's cookies (the shell's, a sign-in's state). */
async function signOut() {
  const cases: [string, string][] = [];
  for (const [m, o] of DEPLOYED) {
    const w = await worldOf(m, o);
    const b = await signedIn(w);
    await frameDoc(b);
    await tabDoc(b);
    // A second tab started a sign-in and left it.
    if (m.idp == "oidc") await b.go(`${w.origin()}/_edge/sign-in?${m.open ? "idp=github&" : ""}next=/documents`, { follow: false });
    await b.go(`${w.origin()}/auth/sign-out`, { method: "POST", from: appPage(w), body: "", follow: false });
    if (!m.open) await b.go(`${w.origin()}/auth/signed-out?end`, { from: appPage(w) });
    // (The mark that the browser signed out names nobody: it stays, for the next sign-in.)
    const names = own(w.c);
    names.delete(OUT(w.c));
    const left = b.jar.filter((k) => names.has(k.name) && k.ends > Date.now()).map((k) => k.name);
    cases.push([w.name, left.length ? `the browser still holds ${[...new Set(left)].join(", ")}` : ""]);
  }
  return outcomeOf(cases, "no cookie is left");
}

// ---------------------------------------------------------------- R7: redirects

/** No address of the gate's sends a browser to a host that is not the deployment's (RFC 9700 4.11: open redirectors). */
async function redirects() {
  const cases: [string, string][] = [];
  const targets = [
    "https://evil.example.org/",
    "//evil.example.org/",
    "/\\evil.example.org",
    "https://erga.example.com.evil.example.org/",
    "javascript:alert(1)",
  ];
  for (const [m, o] of DEPLOYED) {
    const w = await worldOf(m, o);
    const b = await signedIn(w);
    const ours = (to: string | undefined) =>
      !to || [w.c.shell, new URL(IDP.authorize).host].includes(new URL(to).host) || new URL(to).host.endsWith(`.${w.c.content}`);
    for (const t of targets) {
      const tries: [string, string][] = [
        ["sign-in next", `${w.origin()}/_edge/sign-in?${m.open ? "idp=github&" : ""}next=${encodeURIComponent(t)}`],
      ];
      for (const [name, address] of tries) {
        const v = await new Browser(w).go(address, { max: 6 });
        const signed = await b.go(address, { max: 6 });
        const off = [v, signed].flatMap((x) => x.steps.map((s) => s.url)).find((u) => !ours(u));
        cases.push([`${w.name}: ${name}=${t}`, off ? `the browser went to ${off}` : ""]);
      }
    }
  }
  return outcomeOf(cases, "no redirect left the deployment");
}

/**
 * R4 needs the gate to know the removed people. Erga's directory is the list. The gate inside Erga asks it through its
 * port, where only members come in (server/identity/mount.ts); document hosts hold zero credentials and fetch content
 * over the shell, so shell admission covers every document request. (tests/unit/gate/gate-removal.test.ts runs it.)
 */
async function denyListFed() {
  const mount = await Bun.file(`${ROOT}/server/identity/mount.ts`).text();
  return outcomeOf(
    [
      [
        "the gate inside Erga, members only (the port that server/identity/mount.ts gives it)",
        /port: sso \? \{ \.\.\.webPort, denied: \(sub, p\) => removed\(platform, /.test(mount)
          ? ""
          : "has no deny list: the gate there never refuses a removed person",
      ],
    ],
    "the list is asked"
  );
}

export const PROPERTIES: Check[] = [
  {
    id: "removal.list",
    kind: "property",
    title: "The gate asks Erga's directory for the removed people where it can",
    why: "R4",
    run: denyListFed,
  },
  {
    id: "removal",
    kind: "property",
    title:
      "A removed person opens nothing: not with what they hold, not with a new sign-in (as deployed: the gate inside Erga asks the directory; behind CloudFront only Erga knows)",
    why: "R4",
    run: () => removal(false),
  },
  {
    id: "removal.fed",
    kind: "property",
    title: "The same, with the gate's deny list fed in every mount",
    why: "R4",
    run: () => removal(true),
  },
  {
    id: "removal.cookies",
    kind: "property",
    title: "A removed person's browser keeps none of the gate's cookies",
    why: "R4",
    run: removalEndsCookies,
  },
  {
    id: "framed.elsewhere",
    kind: "property",
    title: "Another site's frame gets zero credentials on a document host",
    why: "R9; RFC 9700 4.16 (clickjacking)",
    run: framedElsewhere,
  },
  {
    id: "cookies",
    kind: "property",
    title: "Each cookie of the gate's has its attributes",
    why: "RFC 6265bis 4.1.2, 4.1.3; CHIPS",
    run: cookieAttributes,
  },
  {
    id: "erga-hears",
    kind: "property",
    title: "Erga hears the caller from the gate, and nothing a client wrote",
    why: "R5",
    run: ergaHearsOnlyTheGate,
  },
  {
    id: "claims",
    kind: "property",
    title: "A proof with a wrong claim is refused",
    why: "R3; RFC 7519 4.1; OIDC Core 3.1.3.7",
    run: claims,
  },
  {
    id: "issuer",
    kind: "property",
    title: "A callback that names another issuer is refused",
    why: "R7; RFC 9207; RFC 9700 4.4",
    run: issuerOfCallback,
  },
  {
    id: "codes",
    kind: "property",
    title: "A code is used once, by its app; a token is of one kind, for one hour",
    why: "R11; RFC 6749 4.1.2, 4.1.3; RFC 7636",
    run: codes,
  },
  { id: "sign-out", kind: "property", title: "A sign-out ends every cookie of the gate's", why: "R13", run: signOut },
  {
    id: "redirects",
    kind: "property",
    title: "No address of the gate's sends a browser off the deployment",
    why: "R7; RFC 9700 4.11",
    run: redirects,
  },
];
