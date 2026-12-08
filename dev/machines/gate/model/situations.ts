// Every situation of the shared vocabulary (vocabulary.ts), each as a real request to the real gate.
//
//   MODES       the eight deployments
//   situations  every situation of a deployment: requests, the callback's end, what Erga's answer asks
//   concrete    a real request for a situation, with real sealed values (and many ways to be "no value": forged, ended,
//               another kind's, another key's)
//   ask         the real gate's answer to a situation, in the shared words (`Gives`)
//   readBack    a real request read again by this file's own code: the situation it was made from, or the check fails
//
// Trap: `readBack` reads a request with its own code, not the gate's. Two readings that agree are the check that a
// situation's request is that situation.

import { createHash, createHmac } from "node:crypto";
import {
  after,
  type Answer,
  CALLBACK,
  type Caller,
  type Config,
  FORM,
  gate,
  HEALTH,
  type Identity,
  type Port,
  type Req,
  SIGN_IN,
  SIGNED_OUT_AT,
  signedIn,
  TOKEN,
} from "../../../../gate/core.ts";
import { accessCaller } from "../../../../gate/access.ts";
import { MEMBER, NONCE, OUT, SHELL, SHELL_MEMBER, STATE } from "../../../../gate/http.ts";
import {
  type After,
  type Asked,
  type Cookie,
  type Gives,
  type Request,
  type Route,
  ROUTE_NAMES,
  ROUTES,
  type Sent,
  type Setup,
  type Signed,
  type Situation,
} from "./vocabulary.ts";

export const KEY = "edge-key-of-the-table-0123456789";
export const NOW = 1_800_000_000_000;
export const now = NOW / 1000;
export const ADA: Identity = { p: "sso", sub: "sub-ada", email: "ada@example.com", name: "Ada" };
export const ISSUER = "https://idp.example.com/authorize";
/** The provider's own sign-out (its end_session_endpoint). */
export const ISSUER_END = "https://idp.example.com/logout";
export const CUSTOM = "www.example.org";
export const APP = "http://localhost:7777/callback";
export const CLIENT = "Claude-Code.x1y2z3";
export const VERIFIER = "v".repeat(43);

const b64u = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
/** The gate's tools, without a wait: Node's crypto. `denied`: the subjects on the deny list (true: everyone). */
export const portOf = (denied: boolean | readonly string[] = false): Port => ({
  hmac: (key, text) => b64u(createHmac("sha256", key).update(text).digest()),
  sha256: (text) => b64u(createHash("sha256").update(text).digest()),
  enc: (text) => b64u(Buffer.from(text, "utf8")),
  dec: (text) => {
    try {
      return Buffer.from(text.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
    } catch {
      return null;
    }
  },
  access: accessCaller,
  denied: (sub) => (typeof denied == "boolean" ? denied : denied.includes(sub)),
});
const port = portOf();
export const sha = (text: string) => port.sha256(text) as string;
export const CHALLENGE = sha(VERIFIER);

/** The letter that each kind of sealed value starts with (gate/core.ts, the top). */
export const LETTER = {
  shell: "s",
  member: "m",
  "sign-in": "i",
  mark: "d",
  nonce: "n",
  ticket: "t",
  code: "c",
  token: "a",
  refresh: "r",
  wire: "w",
} as const;
type Name = keyof typeof LETTER;
const NAME = Object.fromEntries(Object.entries(LETTER).map(([name, letter]) => [letter, name])) as Record<string, Name>;

/** A sealed value, as the gate makes one (gate/http.ts, seal), with no wait. */
export function sealed(kind: Name, claims: object, e: number, key = KEY): string {
  const text = JSON.stringify({ ...claims, e });
  const id = `${key} ${kind} ${text}`;
  let value = made.get(id);
  if (!value) {
    const body = `${LETTER[kind]}.${port.enc(text)}`;
    made.set(id, (value = `${body}.${port.hmac(key, body)}`));
  }
  return value;
}
const made = new Map<string, string>();
const read = new Map<string, { kind: Name; claims: Record<string, unknown> & { e: number } } | null>();
/** A value's kind and claims, if it opens now under the key. */
export function opened(text: string | undefined, at = now): { kind: Name; claims: Record<string, unknown> & { e: number } } | null {
  if (!text) return null;
  let o = read.get(text);
  if (o === undefined) {
    o = null;
    const parts = text.split(".");
    if (parts.length == 3 && NAME[parts[0]] && port.hmac(KEY, `${parts[0]}.${parts[1]}`) == parts[2])
      try {
        const claims = JSON.parse(port.dec(parts[1]) ?? "");
        if (typeof claims.e == "number") o = { kind: NAME[parts[0]], claims };
      } catch {}
    if (read.size > 20_000) read.clear();
    read.set(text, o);
  }
  return o && o.claims.e > at ? o : null;
}

// ---------------------------------------------------------------- the deployments

export const MODES: Setup[] = [false, true].flatMap((open) =>
  (["oidc", "access"] as const).flatMap((idp) => (["same", "cross"] as const).map((site) => ({ open, idp, site })))
);
export const modeName = (m: Setup) =>
  `${m.open ? "open" : "members only"}, ${m.idp == "oidc" ? "OIDC" : "Access"}, documents ${m.site == "same" ? "same-site" : "cross-site"}`;
export const modeKey = (m: Setup) => `${m.open ? "open" : "sso"}-${m.idp}-${m.site}`;

/** A deployment's settings, as a deploy gives them. Open: two providers and Erga's page of them. With the health report. */
export function configOf(m: Setup): Config {
  const one = { authorize: ISSUER, client: "client-1", scope: "openid email profile" };
  // (Members only: the one provider publishes its own sign-out. Open: two providers, so the gate knows none to end.)
  const only = { ...one, end: ISSUER_END };
  return {
    key: KEY,
    shell: "erga.example.com",
    content: m.site == "same" ? "pages.erga.example.com" : "pages.example.net",
    https: true,
    open: m.open,
    idp: m.idp == "access" ? "access" : m.open ? { github: one, google: one } : { sso: only },
    ...(m.open ? { chooser: "/auth/sign-in" } : {}),
    agents: "oauth",
    sites: [CUSTOM],
    health: HEALTH,
  };
}
/** The person, as this deployment's sign-in names them. */
export const personOf = (m: Setup): Identity => ({ ...ADA, p: m.idp == "access" ? "access" : m.open ? "github" : "sso" });

// ---------------------------------------------------------------- every situation

const HOSTS = ["shell", "content", "accept", "custom", "other"] as const;
const METHODS = ["GET", "HEAD", "POST", "OPTIONS", "other"] as const;
const FROMS = ["none", "self", "site", "cross"] as const;
const QUERIES: Partial<Record<Route, readonly Asked["query"][]>> = {
  "sign-in": ["good", "bad"],
  vouch: ["good", "bad"],
  accept: ["good", "other", "bad"],
  authorize: ["good", "bad"],
};

/** Every request of a deployment. What can't be there is left out: see each line. */
export function* requests(m: Setup): Generator<Request> {
  // A page's request is a GET.
  // The shell cookie and Access's proof are the shell's host's: no other host gets them.
  // The nonce's cookie is the documents' domain's.
  // The state cookie is read with the callback only.
  // A body comes with a POST to the two routes that read one.
  // The deny list has a person only where the request carries something of a person's.
  for (const host of HOSTS)
    for (const route of ROUTE_NAMES)
      for (const method of METHODS)
        for (const page of method == "GET" ? [false, true] : [false])
          for (const framed of page ? [false, true] : [false])
            for (const from of FROMS)
              for (const bearer of ["none", "good", "bad"] as const)
                for (const person of host == "shell" ? [false, true] : [false])
                  for (const access of host == "shell" && m.idp == "access"
                    ? (["none", "good", "agent", "bad"] as const)
                    : (["none"] as const))
                    for (const member of [false, true])
                      for (const nonce of host == "content" || host == "accept"
                        ? (["none", "nonce", "mark"] as const)
                        : (["none"] as const))
                        for (const signin of host == "shell" && route == "callback"
                          ? (["none", "good", "bad"] as const)
                          : (["none"] as const))
                          for (const query of route == "callback"
                            ? signin == "good"
                              ? (["good", "error", "mismatch", "none"] as const)
                              : (["good", "error", "none"] as const)
                            : (QUERIES[route] ?? (["none"] as const)))
                            for (const form of method == "POST" && route == "token"
                              ? (["none", "code", "refresh", "grant?", "type?"] as const)
                              : method == "POST" && route == "register"
                                ? (["none", "client", "client?"] as const)
                                : (["none"] as const))
                              for (const denied of bearer == "good" ||
                              person ||
                              access == "good" ||
                              access == "agent" ||
                              member ||
                              (route == "accept" && (query == "good" || query == "other")) ||
                              form == "code" ||
                              form == "refresh"
                                ? [false, true]
                                : [false])
                                yield {
                                  ...m,
                                  phase: "request",
                                  host,
                                  route,
                                  method,
                                  page,
                                  framed,
                                  from,
                                  bearer,
                                  person,
                                  access,
                                  denied,
                                  member,
                                  nonce,
                                  signin,
                                  query,
                                  form,
                                };
}

export function* signedSituations(m: Setup): Generator<Signed> {
  for (const signing of [false, true])
    for (const identity of ["good", "other", "bad"] as const)
      for (const denied of [false, true]) yield { ...m, phase: "signed", signing, identity, denied };
}

export function* afterSituations(m: Setup): Generator<After> {
  // (Only that page's answer asks "end"; the request is one address, so never /oauth/authorize too.)
  for (const host of ["shell", "other"] as const)
    for (const ask of ["none", "out", "end", "code", "deny", "token", "bad"] as const)
      for (const who of ["none", "person", "agent"] as const)
        for (const method of ["GET", "POST"] as const)
          for (const authorize of [false, true])
            for (const ended of ask == "end" && !authorize ? [false, true] : [false])
              for (const grant of [false, true])
                for (const end of [false, true])
                  for (const from of FROMS)
                    for (const denied of who == "person" || who == "agent" ? [false, true] : [false])
                      yield { ...m, phase: "after", host, ask, who, method, authorize, ended, grant, end, from, denied };
}

export function* situations(m: Setup): Generator<Situation> {
  yield* requests(m);
  yield* signedSituations(m);
  yield* afterSituations(m);
}

// ---------------------------------------------------------------- a real request for a situation

const pick = <T>(list: readonly T[], turn: number) => list[turn % list.length];
const NONCE_VALUE = sealed("nonce", { r: "req-1" }, now + 120);
const OTHER_NONCE = sealed("nonce", { r: "req-2" }, now + 120);
export const STATE_VALUE = "s".repeat(32);
export const DOC = (c: Config) => `abc12345-ada.${c.content}`;
export const hostOf = (host: Asked["host"], c: Config) =>
  host == "shell"
    ? c.shell
    : host == "content"
      ? DOC(c)
      : host == "accept"
        ? `accept.${c.content}`
        : host == "custom"
          ? CUSTOM
          : "other.example.org";
export const grantOf = (m: Setup, more: object = {}) => ({
  p: personOf(m).p,
  sub: ADA.sub,
  g: "g7",
  k: CLIENT,
  u: now + 30 * 86400,
  ...more,
});
export const WHOLE = {
  response_type: "code",
  client_id: CLIENT,
  redirect_uri: APP,
  code_challenge: CHALLENGE,
  code_challenge_method: "S256",
  state: "app-state",
};

/** Ways for a value to be no value: none, changed, ended, another kind's, another key's. */
const noValue = (good: string, turn: number, other: string): string[] =>
  pick(
    [
      [],
      [good.replace(/\.(.)/, (_m, ch) => `.${ch == "A" ? "B" : "A"}`)],
      [other],
      [sealed("member", {}, now + 60, "another-key-of-32-characters-or-so")],
      ["x"],
    ],
    turn
  );

/** The headers that say who started a request. */
const fromHeaders = (from: Asked["from"], host: string, c: Config, turn: number): Record<string, string> =>
  from == "none"
    ? pick<Record<string, string>>([{}, { "sec-fetch-site": "none" }], turn)
    : from == "self"
      ? { "sec-fetch-site": "same-origin", origin: `https://${host}` }
      : from == "site"
        ? { "sec-fetch-site": "same-site", origin: `https://${host == c.shell ? `other.${c.shell}` : c.shell}` }
        : { "sec-fetch-site": "cross-site", origin: "https://evil.example.org" };

/**
 * A real request that is `s`. `nth` picks among the requests that are the same situation: another path of the route,
 * another way to be a page, another way to hold no value.
 */
export function concrete(s: Request, nth = 0): { q: Req; c: Config; p: Port } {
  // Trap: the turn must not keep step with the loops of `requests`, or one way gets every turn of a route.
  const turn = Math.imul(nth + 1, 0x9e3779b1) >>> 9;
  const c = configOf(s);
  const who = personOf(s);
  const end = now + 3600;
  const cookies: Record<string, string[]> = {};
  const headers: Record<string, string | undefined> = {};
  const query: Record<string, string> = {};
  let access: Req["access"];
  const t = (n: number) => Math.floor(turn / n);
  const host = hostOf(s.host, c);

  if (s.page)
    Object.assign(
      headers,
      s.framed
        ? pick(
            [{ "sec-fetch-dest": "iframe" }, { "sec-fetch-dest": "frame" }, { "sec-fetch-dest": "iframe", "sec-fetch-mode": "navigate" }],
            turn
          )
        : pick(
            [{ "sec-fetch-dest": "document" }, { "sec-fetch-mode": "navigate" }, { "sec-fetch-dest": "empty", accept: "text/html,*/*" }],
            turn
          )
    );
  else Object.assign(headers, pick([{}, { "sec-fetch-dest": "script" }, { "sec-fetch-dest": "empty", accept: "application/json" }], t(2)));
  Object.assign(headers, fromHeaders(s.from, host, c, t(5)));

  const token = sealed("token", { p: who.p, sub: who.sub, g: "g7" }, end);
  if (s.bearer == "good") headers.authorization = pick([`Bearer ${token}`, `bearer  ${token} `], turn);
  else if (s.bearer == "bad")
    headers.authorization = `Bearer ${noValue(token, 1 + (t(3) % 4), sealed("refresh", grantOf(s), end))[0] ?? "x"}`;
  else if (turn % 5 == 4) headers.authorization = "Basic YWRhOmFkYQ==";

  // The shell cookie, and (behind Access) Access's proof as the mount gives it.
  const shell = sealed("shell", { ...who, p: s.idp == "access" ? "sso" : who.p, i: NOW }, end);
  cookies[SHELL(c)] = s.person ? pick([[shell], ["x", shell]], turn) : noValue(shell, t(2), sealed("shell", { ...who, i: NOW }, now - 1));
  const proof = { ...who, e: end };
  if (s.idp == "access")
    access =
      s.access == "good"
        ? proof
        : s.access == "agent"
          ? { ...proof, oauthClient: "mcp-client-1" }
          : s.access == "bad"
            ? pick([null, { ...proof, e: now - 1 }, { ...proof, e: now - 1, oauthClient: "mcp-client-1" }], turn)
            : pick([null, undefined], turn);
  else if (turn % 3 == 2) access = proof;

  // The member cookie that this host reads; on the shell, the documents' own name is no member cookie (another site).
  // (A member cookie that names nobody is none: the gate made such ones before it named the member.)
  const mine = { p: who.p, sub: who.sub };
  const member = sealed("member", mine, end);
  const slot = s.host == "shell" ? SHELL_MEMBER(c) : MEMBER(c);
  cookies[slot] = s.member
    ? pick([[member], ["x", member], [sealed("member", {}, end), member]], turn)
    : t(3) % 5 == 4
      ? [sealed("member", {}, end)]
      : noValue(member, t(3), sealed("member", mine, now - 1));
  if (s.host == "shell" && s.site == "cross" && !s.member && turn % 2) cookies[MEMBER(c)] = [member];

  if (s.nonce == "nonce") cookies[NONCE(c)] = pick([[NONCE_VALUE], ["x", NONCE_VALUE], [NONCE_VALUE, sealed("mark", {}, now - 1)]], turn);
  if (s.nonce == "mark") cookies[NONCE(c)] = [sealed("mark", {}, now + 20)];

  const doc = `https://${DOC(c)}/t/pass/`;
  if (s.route == "sign-in") {
    const names = typeof c.idp == "object" ? Object.keys(c.idp) : [];
    if (s.query == "good") Object.assign(query, names.length == 1 && turn % 2 ? {} : { idp: names[0] ?? "sso" }, { next: "/documents" });
    // (Behind Access the provider's name counts for nothing: the address only sets a cookie and goes on.)
    else
      Object.assign(
        query,
        names.length > 1 && turn % 2 ? {} : { idp: pick(["nope", "toString", ""], turn) },
        c.idp == "access" ? { next: "/documents" } : {}
      );
  }
  if (s.route == "callback") {
    const state = sealed("sign-in", { s: STATE_VALUE, v: VERIFIER, x: "/documents", p: who.p, t: "" }, now + 600);
    if (s.signin == "good") cookies[STATE(c)] = pick([[state], ["x", state]], turn);
    else if (s.signin == "bad")
      cookies[STATE(c)] = pick(
        [
          [sealed("sign-in", { s: STATE_VALUE, v: VERIFIER, x: "/", p: who.p, t: "" }, now - 1)],
          [state.slice(0, -2)],
          [sealed("member", {}, end)],
        ],
        turn
      );
    if (s.query != "none") query.state = s.query == "mismatch" ? "another" : STATE_VALUE;
    if (s.query == "good" || s.query == "mismatch" || s.query == "none") query.code = "good";
    if (s.query == "error") Object.assign(query, pick([{ error: "access_denied" }, {}, { error: "x", code: "good" }], turn));
  }
  if (s.route == "vouch")
    Object.assign(
      query,
      s.query == "good"
        ? { back: doc, n: sha(NONCE_VALUE) }
        : pick(
            [
              { back: `https://accept.${c.content}/x`, n: sha(NONCE_VALUE) },
              { back: "https://evil.example.org/", n: sha(NONCE_VALUE) },
              { back: doc, n: "short" },
              { n: sha(NONCE_VALUE) },
              { back: doc },
            ],
            turn
          )
    );
  if (s.route == "accept") {
    const ticket = (n: string, e = now + 60, m = end, whose: object = mine) => sealed("ticket", { n: sha(n), m, ...whose }, e);
    if (s.query == "good") Object.assign(query, { ticket: ticket(NONCE_VALUE), back: doc });
    else if (s.query == "other") Object.assign(query, { ticket: ticket(OTHER_NONCE), back: doc });
    else
      Object.assign(
        query,
        pick(
          [
            { ticket: ticket(NONCE_VALUE, now - 1), back: doc },
            { ticket: ticket(NONCE_VALUE, now + 60, now - 1), back: doc },
            { ticket: ticket(NONCE_VALUE), back: `https://${c.shell}/` },
            { ticket: ticket(NONCE_VALUE, now + 60, end, {}), back: doc },
            { back: doc },
            { ticket: sealed("member", {}, end), back: doc },
          ],
          turn
        )
      );
  }
  if (s.route == "authorize")
    Object.assign(
      query,
      s.query == "good"
        ? pick(
            [
              WHOLE,
              { ...WHOLE, redirect_uri: `https://${c.shell}/oauth/device/done` },
              { ...WHOLE, redirect_uri: "https://claude.ai/api/mcp/auth_callback" },
            ],
            turn
          )
        : pick(
            [
              { ...WHOLE, redirect_uri: "https://evil.example.org/cb" },
              { ...WHOLE, code_challenge: "short" },
              { ...WHOLE, response_type: "token" },
              { ...WHOLE, code_challenge_method: "plain" },
              {},
            ],
            turn
          )
    );

  // The body, in the header that a mount writes.
  const form = (o: Record<string, string>) => new URLSearchParams(o).toString();
  const grant = grantOf(s);
  const code = (more: object = {}, e = now + 60) => sealed("code", { ...grant, r: APP, ch: CHALLENGE, ...more }, e);
  const trade = (o: Record<string, string> = {}) =>
    form({ grant_type: "authorization_code", code: code(), code_verifier: VERIFIER, redirect_uri: APP, client_id: CLIENT, ...o });
  const refresh = (o: Record<string, string> = {}) =>
    form({ grant_type: "refresh_token", refresh_token: sealed("refresh", grant, grant.u), client_id: CLIENT, ...o });
  const client = (o: object = {}) => JSON.stringify({ redirect_uris: [APP], client_name: "Claude Code (erga)", ...o });
  if (s.form == "code") headers[FORM] = pick([trade(), `&${trade()}`], turn);
  if (s.form == "refresh") headers[FORM] = refresh();
  if (s.form == "grant?")
    headers[FORM] = pick(
      [
        trade({ code: code({}, now - 1) }),
        trade({ code_verifier: "w".repeat(43) }),
        trade({ code_verifier: "short" }),
        trade({ redirect_uri: "http://localhost:1/other" }),
        trade({ client_id: "another" }),
        trade({ code: code({ u: now - 1 }) }),
        trade({ code: sealed("refresh", grant, grant.u) }),
        refresh({ client_id: "another" }),
        refresh({ refresh_token: sealed("refresh", grant, now - 1) }),
        refresh({ refresh_token: token }),
        refresh({ refresh_token: code() }),
      ],
      turn
    );
  if (s.form == "type?") headers[FORM] = pick(["grant_type=password&username=ada", "", "&", "not a form"], turn);
  if (s.form == "client") headers[FORM] = pick([client(), client({ token_endpoint_auth_method: "none" })], turn);
  if (s.form == "client?")
    headers[FORM] = pick(
      [
        client({ redirect_uris: ["https://evil.example.org/cb"] }),
        client({ redirect_uris: [] }),
        client({ token_endpoint_auth_method: "client_secret_post" }),
        "{}",
        "",
        "not json",
        `&${client()}`,
      ],
      turn
    );

  const q: Req = {
    method: s.method == "other" ? pick(["PUT", "DELETE", "PATCH"], turn) : s.method,
    host,
    path: pick(ROUTES[s.route], turn),
    query,
    headers,
    cookies,
    id: "req-1",
    now: NOW,
    ...(access !== undefined ? { access } : {}),
  };
  return { q, c, p: portOf(s.denied) };
}

/** The callback's request again, for `signedIn`, and the identity that the platform's exchange gave. */
export function concreteSigned(s: Signed, nth = 0): { q: Req; c: Config; p: Port; id: Identity } {
  const c = configOf(s);
  const who = personOf(s);
  const state = sealed("sign-in", { s: STATE_VALUE, v: VERIFIER, x: "/documents", p: who.p, t: "" }, now + 600);
  const good: Req = {
    method: "GET",
    host: c.shell,
    path: CALLBACK,
    query: { state: STATE_VALUE, code: "good" },
    headers: {},
    cookies: { [STATE(c)]: [state] },
    id: "req-1",
    now: NOW,
  };
  const not: Req[] = [
    { ...good, method: "POST" },
    { ...good, host: `accept.${c.content}` },
    { ...good, path: "/documents" },
    { ...good, cookies: {} },
    { ...good, query: { state: "another", code: "good" } },
    { ...good, now: NOW + 601_000 },
  ];
  const id = s.identity == "good" ? who : s.identity == "other" ? { ...who, p: "another" } : { ...who, sub: "" };
  // (Behind Access the gate has no sign-in: no request there is one that proved a sign-in.)
  return { q: s.signing && s.idp == "oidc" ? good : pick(s.idp == "oidc" ? not : [good, ...not], nth), c, p: portOf(s.denied), id };
}

/** The caller of an answer. A person on another host than the shell is a document's: the member cookie names who, and no more. */
export const callerOf = (who: After["who"], m: Setup, host: After["host"]): Caller => {
  const person = personOf(m);
  return who == "person"
    ? host == "shell"
      ? { kind: "person", ...person, i: NOW, e: now + 3600 }
      : { kind: "person", p: person.p, sub: person.sub }
    : who == "agent"
      ? { kind: "agent", p: person.p, sub: person.sub, g: "g7" }
      : { kind: who };
};

/** A request and Erga's answer to it, for `after`. */
export function concreteAfter(s: After, nth = 0): { q: Req; c: Config; p: Port; ask: string | null | undefined; who: Caller } {
  const c = configOf(s);
  const g = s.grant ? "g7" : ["", "not-a-grant!", "g".repeat(65)][nth % 3];
  const until = s.end ? String(now + 3600) : [String(now - 1), "soon", ""][nth % 3];
  const ask = {
    out: "out",
    end: "end",
    code: `code ${g}`,
    deny: nth % 2 ? "deny" : `deny ${g}`,
    token: `token ${g} ${until}`,
    none: [null, "", undefined][nth % 3],
    bad: ["mint g7", "OUT", "codex g7"][nth % 3],
  }[s.ask];
  const host = s.host == "shell" ? c.shell : DOC(c);
  const q: Req = {
    method: s.method,
    host,
    path: s.ended ? SIGNED_OUT_AT : s.authorize || nth % 2 ? "/oauth/authorize" : "/settings/tokens",
    query: s.ended ? { end: "" } : s.authorize ? WHOLE : nth % 2 ? { ...WHOLE, redirect_uri: "https://evil.example.org/" } : {},
    headers: fromHeaders(s.from, host, c, nth),
    cookies: {},
    id: "req-1",
    now: NOW,
  };
  return { q, c, p: portOf(s.denied), ask, who: callerOf(s.who, s, s.host) };
}

// ---------------------------------------------------------------- a real request, read again

const isPageOf = (q: Req) =>
  q.method == "GET" &&
  (/^(document|iframe|frame)$/.test(q.headers["sec-fetch-dest"] ?? "") ||
    q.headers["sec-fetch-mode"] == "navigate" ||
    (q.headers["sec-fetch-dest"] == "empty" && (q.headers.accept ?? "").includes("text/html")));
const holds = (kind: Name, values: string[] | undefined, at: number) =>
  (values ?? []).some((v) => {
    const o = opened(v, at);
    return o?.kind == kind && (kind != "member" || !!o.claims.sub);
  });
export const routeOf = (path: string): Route =>
  ROUTE_NAMES.find((r) => ROUTES[r].includes(path)) ?? (path.startsWith("/_edge/") ? "edge" : "app");

/** A real request as a situation, by this file's own reading. `was`: what the request can't show (the deny list, the turn's noise). */
export function readBack(q: Req, c: Config, was: Request): Request {
  const at = Math.floor(q.now / 1000);
  const host: Asked["host"] =
    q.host == c.shell
      ? "shell"
      : q.host == `accept.${c.content}`
        ? "accept"
        : q.host.endsWith(`.${c.content}`)
          ? "content"
          : q.host == CUSTOM
            ? "custom"
            : "other";
  const route = routeOf(q.path);
  const bearerText = /^Bearer\s+(\S+)\s*$/i.exec(q.headers.authorization ?? "")?.[1];
  const nonces = q.cookies[NONCE(c)] ?? [];
  const site = q.headers["sec-fetch-site"];
  let query: Asked["query"] = "none";
  const st = (q.cookies[STATE(c)] ?? []).map((v) => opened(v, at)).find((o) => o?.kind == "sign-in");
  if (route == "sign-in") {
    const names = typeof c.idp == "object" ? Object.keys(c.idp) : ["sso"];
    query = names.includes(q.query.idp ?? (names.length == 1 ? names[0] : "")) ? "good" : "bad";
  }
  if (route == "callback")
    query = !q.query.state ? "none" : st && st.claims.s !== q.query.state ? "mismatch" : q.query.code && !q.query.error ? "good" : "error";
  const onDoc = (url: string | undefined) => {
    const u = /^https:\/\/([a-z0-9.-]+)(\/[\x21-\x7e]*)?$/.exec(url ?? "");
    return !!u && u[1].endsWith(`.${c.content}`) && u[1] != c.shell && u[1] != `accept.${c.content}`;
  };
  if (route == "vouch") query = onDoc(q.query.back) && /^[A-Za-z0-9_-]{43}$/.test(q.query.n ?? "") ? "good" : "bad";
  if (route == "accept") {
    const t = opened(q.query.ticket, at);
    if (t?.kind != "ticket" || !t.claims.sub || !onDoc(q.query.back) || !((t.claims.m as number) > at)) query = "bad";
    else query = t.claims.n == sha(NONCE_VALUE) ? "good" : "other";
  }
  if (route == "authorize") {
    const a = q.query;
    const allowed =
      /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/[\x21-\x7e]*)?$/.test(a.redirect_uri ?? "") ||
      a.redirect_uri == `https://${c.shell}/oauth/device/done` ||
      /^https:\/\/(claude\.ai|claude\.com)\/api\/mcp\/auth_callback$/.test(a.redirect_uri ?? "");
    query =
      a.response_type == "code" &&
      a.client_id &&
      allowed &&
      a.code_challenge_method == "S256" &&
      /^[A-Za-z0-9_-]{43}$/.test(a.code_challenge ?? "")
        ? "good"
        : "bad";
  }
  const stCookies = q.cookies[STATE(c)] ?? [];
  return {
    open: was.open,
    idp: was.idp,
    site: was.site,
    phase: "request",
    host,
    route,
    method: q.method == "GET" || q.method == "HEAD" || q.method == "POST" || q.method == "OPTIONS" ? q.method : "other",
    page: isPageOf(q),
    framed: /^(iframe|frame)$/.test(q.headers["sec-fetch-dest"] ?? ""),
    from: site == "same-origin" ? "self" : site == "same-site" ? "site" : site == "cross-site" ? "cross" : "none",
    bearer: !bearerText ? "none" : opened(bearerText, at)?.kind == "token" ? "good" : "bad",
    person: holds("shell", q.cookies[SHELL(c)], at),
    access:
      was.idp != "access"
        ? "none"
        : q.access && q.access.e > at
          ? q.access.oauthClient
            ? "agent"
            : "good"
          : was.access == "bad"
            ? "bad"
            : "none",
    denied: was.denied,
    member: holds("member", q.cookies[host == "shell" ? SHELL_MEMBER(c) : MEMBER(c)], at),
    nonce: !nonces.length ? "none" : holds("mark", nonces, at) ? "mark" : "nonce",
    signin: route != "callback" || host != "shell" ? "none" : st ? "good" : stCookies.length ? "bad" : "none",
    query,
    form: formOf(q, at, route),
  };
}

function formOf(q: Req, at: number, route: Route): Asked["form"] {
  const body = q.headers[FORM];
  if (body == null || q.method != "POST") return "none";
  // (A form reads a first "&" as a field with no name: nothing. JSON does not.)
  const text = body.replace(/^&/, "");
  if (route == "register") {
    try {
      const m = JSON.parse(body);
      const uris: unknown[] = m && Array.isArray(m.redirect_uris) ? m.redirect_uris : [];
      const ok =
        uris.length > 0 &&
        uris.every((u) => typeof u == "string" && /^http:\/\/localhost(:\d+)?\//.test(u)) &&
        (m.token_endpoint_auth_method ?? "none") == "none";
      return ok ? "client" : "client?";
    } catch {
      return "client?";
    }
  }
  const f = Object.fromEntries(new URLSearchParams(text));
  if (f.grant_type == "authorization_code") {
    const code = opened(f.code, at);
    const ok =
      code?.kind == "code" &&
      code.claims.r == f.redirect_uri &&
      sha(f.code_verifier ?? "") == code.claims.ch &&
      code.claims.k == f.client_id &&
      (code.claims.u as number) > at;
    return ok && /^[A-Za-z0-9._~-]{43,128}$/.test(f.code_verifier ?? "") ? "code" : "grant?";
  }
  if (f.grant_type == "refresh_token") {
    const r = opened(f.refresh_token, at);
    return r?.kind == "refresh" && r.claims.k == f.client_id && (r.claims.u as number) > at ? "refresh" : "grant?";
  }
  return "type?";
}

// ---------------------------------------------------------------- a real answer, in the shared words

const COOKIE_ORDER: Cookie[] = ["shell", "member", "sign-in", "out", "nonce", "mark"];
const SENT_ORDER: Sent[] = ["ticket", "code", "token", "refresh"];
const ordered = <T>(order: T[], list: Iterable<T>) => order.filter((x) => [...list].includes(x));
/** Where a hand-off's page goes on to (gate/http.ts, hop). */
export const hopOf = (html: string) =>
  (/^<!doctype html><meta http-equiv="refresh" content="0;url=([^"]*)">$/.exec(html)?.[1] ?? "").replace(/&amp;/g, "&");

/** A Set-Cookie line of the gate's: the cookie's name in the shared words, and whether the line ends it. */
export function cookieOf(line: string, c: Config, host: string, at: number, problems: string[]): { name: Cookie; ends: boolean }[] {
  const [pair, ...attrs] = line.split("; ");
  const name = pair.slice(0, pair.indexOf("="));
  const value = pair.slice(pair.indexOf("=") + 1);
  const domain = attrs.find((a) => a.startsWith("Domain="))?.slice(7);
  const ended = attrs.includes("Max-Age=0");
  if (!attrs.includes("HttpOnly") || !attrs.includes("Secure") || !attrs.includes("Path=/"))
    problems.push(`${name}: not HttpOnly, Secure and Path=/`);
  const onShell = host == c.shell;
  const near = `.${c.content}`.endsWith(`.${c.shell}`);
  let names: Cookie[];
  if (name == NONCE(c))
    names = ended ? ["nonce", "mark"] : opened(value, at)?.kind == "mark" ? ["mark"] : opened(value, at)?.kind == "nonce" ? ["nonce"] : [];
  else if (name == SHELL(c)) names = ["shell"];
  else if (name == STATE(c)) names = ["sign-in"];
  else if (name == OUT(c)) names = ["out"];
  else if (name == MEMBER(c) || name == SHELL_MEMBER(c)) names = ["member"];
  else names = [];
  if (!names.length) problems.push(`${name}: no cookie of the gate's`);
  // (The mark of a sign-out names nobody and proves nothing: a plain "1".)
  if (name == OUT(c) ? !ended && value != "1" : !ended && name != NONCE(c) && opened(value, at)?.kind != names[0])
    problems.push(`${name}: its value does not open as "${names[0]}"`);
  const want = name == NONCE(c) ? c.content : name == MEMBER(c) ? (near ? c.shell : !onShell ? c.content : undefined) : undefined;
  if (domain != want) problems.push(`${name}: Domain=${domain}, not ${want}`);
  if ((name == SHELL(c) || name == STATE(c) || name == OUT(c)) && !onShell) problems.push(`${name}: set off the shell`);
  return names.map((n) => ({ name: n, ends: ended }));
}

/** A real answer in the shared words. `problems`: what it has that no row may have. */
export function givesOf(
  a: Answer | { status?: number; headers: Record<string, string>; cookies: string[] } | null,
  c: Config,
  q: Req,
  problems: string[] = []
): Gives {
  if (!a) return {};
  const at = Math.floor(q.now / 1000);
  const cookies: string[] = "cookies" in a ? a.cookies : [];
  const lines = cookies.flatMap((line) => cookieOf(line, c, q.host, at, problems));
  const sets = ordered(
    COOKIE_ORDER,
    lines.filter((l) => !l.ends).map((l) => l.name)
  );
  const ends = ordered(
    COOKIE_ORDER,
    lines.filter((l) => l.ends).map((l) => l.name)
  );
  const list = <T>(key: string, v: T[]) => (v.length ? { [key]: v } : {});
  if ("do" in a && a.do == "forward") return { forward: a.caller.kind, ...list("sets", sets), ...list("ends", ends) };
  if ("do" in a && (a.do == "exchange" || a.do == "body" || a.do == "refresh")) return { ask: a.do };
  const r = a as { status?: number; headers: Record<string, string>; body?: string };
  const hop = r.status == 200 && r.headers["content-type"]?.startsWith("text/html") ? hopOf(r.body ?? "") : "";
  const to = r.headers.location ?? hop;
  const sends: Sent[] = [];
  const found = (text: string | undefined) => {
    const o = opened(text, at);
    if (o && (SENT_ORDER as string[]).includes(o.kind)) sends.push(o.kind as Sent);
    else if (o) problems.push(`a ${o.kind} outside a cookie`);
    else if (text && /^[a-z]\.[\w-]+\.[\w-]+$/.test(text)) problems.push(`a sealed value that does not open: ${text.slice(0, 24)}`);
  };
  let goes: Gives["goes"];
  let says: string | undefined;
  if (to) {
    const u = new URL(to, `https://${q.host}`);
    for (const v of u.searchParams.values()) found(v);
    const idp = typeof c.idp == "object" ? Object.values(c.idp)[0].authorize : "";
    if (to == "/cdn-cgi/access/logout" || to.startsWith(`${ISSUER_END}?`)) goes = "out";
    else if (u.host == c.shell && u.pathname == SIGNED_OUT_AT) goes = "ended";
    else if (to.startsWith("/")) goes = u.pathname == SIGN_IN || u.pathname == c.chooser ? "sign-in" : to == "/" ? "home" : "return";
    else if (u.host == c.shell && u.pathname == SIGN_IN) goes = "sign-in";
    else if (idp && to.startsWith(`${idp}?`)) goes = "idp";
    else if (u.host == c.shell && u.pathname == "/_edge/vouch") goes = "vouch";
    else if (u.host == `accept.${c.content}` && u.pathname == "/_edge/accept") goes = "accept";
    else if (u.host.endsWith(`.${c.content}`)) goes = "back";
    else goes = "client";
    if (goes != "accept" && sends.includes("ticket")) problems.push("a ticket in an address that is not the accept host's");
    if (u.searchParams.get("error") == "access_denied") says = "access_denied";
  }
  if (r.headers[TOKEN]) found(r.headers[TOKEN]);
  const body = r.body ?? "";
  if (r.headers["content-type"] == "application/json") {
    const j = JSON.parse(body) as Record<string, unknown>;
    for (const v of Object.values(j)) if (typeof v == "string") found(v);
    if (typeof j.error == "string") says = j.error;
  } else if (!hop && /[a-z]\.[\w-]{8,}\.[\w-]{20,}/.test(body)) problems.push("a sealed value in a page");
  if (/error="invalid_token"/.test(r.headers["www-authenticate"] ?? "")) says = "invalid_token";
  if (body.includes("This browser can't open documents")) says = "unsupported";
  return {
    ...(r.status != null ? { status: r.status } : {}),
    ...(goes ? { goes } : {}),
    ...list("sets", sets),
    ...list("ends", ends),
    ...list("sends", ordered(SENT_ORDER, sends)),
    ...(says ? { says } : {}),
  };
}

/** The real gate's answer to a situation, in the shared words. `problems`: what the answer has that no row may have, and a request that reads back as another situation. */
export async function ask(s: Situation, nth = 0, problems: string[] = []): Promise<Gives> {
  if (s.phase == "request") {
    const { q, c, p } = concrete(s, nth);
    const back = readBack(q, c, s);
    for (const k of Object.keys(s) as (keyof Request)[])
      if (back[k] !== s[k]) problems.push(`the request reads back with ${k}: ${back[k]}`);
    return givesOf(await gate(q, c, p), c, q, problems);
  }
  if (s.phase == "signed") {
    const { q, c, p, id } = concreteSigned(s, nth);
    return givesOf(await signedIn(q, c, p, id), c, q, problems);
  }
  const { q, c, p, ask: text, who } = concreteAfter(s, nth);
  return givesOf(await after(q, c, p, text, who), c, q, problems);
}
