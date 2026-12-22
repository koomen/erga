// Every situation of the shared vocabulary (vocabulary.ts), each as a real request to the real gate.
//
//   MODES       the eight deployments
//   situations  every situation of a deployment: requests, the callback's end, what Erga's answer asks
//   concrete    a real request for a situation, with real sealed values (and many ways to be "no value": forged, ended,
//               another kind's, another key's)
//   givesOf     the real gate's answer, in the shared words (`Gives`)

import { createHash, createHmac } from "node:crypto";
import {
  type Answer,
  CALLBACK,
  type Caller,
  type Config,
  FORM,
  HEALTH,
  type Identity,
  type Port,
  type Req,
  SIGN_IN,
  SIGNED_OUT_AT,
  TOKEN,
} from "../../../../gate/core.ts";
import { accessCaller } from "../../../../gate/access.ts";
import { OUT, SHELL, STATE } from "../../../../gate/http.ts";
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
/** The gate's tools, without a wait: Node's crypto. */
export const port: Port = {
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
};
export const sha = (text: string) => port.sha256(text) as string;
export const CHALLENGE = sha(VERIFIER);

/** The letter that each kind of sealed value starts with (gate/core.ts, the top). */
export const LETTER = {
  shell: "s",
  "sign-in": "i",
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

const HOSTS = ["shell", "content", "custom", "other"] as const;
const METHODS = ["GET", "HEAD", "POST", "OPTIONS", "other"] as const;
const FROMS = ["none", "self", "site", "cross"] as const;
const QUERIES: Partial<Record<Route, readonly Asked["query"][]>> = {
  "sign-in": ["good", "bad"],
  authorize: ["good", "bad"],
  "signed-out": ["none", "good"],
};

/** Every request of a deployment. What can't be there is left out: see each line. */
export function* requests(m: Setup): Generator<Request> {
  // A page's request is a GET.
  // The shell cookie and Access's proof are the shell's host's: no other host gets them.
  // The state cookie is read with the callback only.
  // A body comes with a POST to the two routes that read one.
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
                    for (const signin of host == "shell" && route == "callback" ? (["none", "good", "bad"] as const) : (["none"] as const))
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
                            signin,
                            query,
                            form,
                          };
}

export function* signedSituations(m: Setup): Generator<Signed> {
  for (const signing of [false, true])
    for (const identity of ["good", "other", "bad"] as const) yield { ...m, phase: "signed", signing, identity };
}

export function* afterSituations(m: Setup): Generator<After> {
  for (const host of ["shell", "other"] as const)
    for (const ask of ["none", "out", "code", "deny", "token", "bad"] as const)
      for (const who of ["none", "person", "agent"] as const)
        for (const method of ["GET", "POST"] as const)
          for (const authorize of [false, true])
            for (const grant of [false, true])
              for (const end of [false, true])
                for (const from of FROMS) yield { ...m, phase: "after", host, ask, who, method, authorize, grant, end, from };
}

export function* situations(m: Setup): Generator<Situation> {
  yield* requests(m);
  yield* signedSituations(m);
  yield* afterSituations(m);
}

// ---------------------------------------------------------------- a real request for a situation

const pick = <T>(list: readonly T[], turn: number) => list[turn % list.length];
export const STATE_VALUE = "s".repeat(32);
export const DOC = (c: Config) => `abc12345-ada.${c.content}`;
export const hostOf = (host: Asked["host"], c: Config) =>
  host == "shell" ? c.shell : host == "content" ? DOC(c) : host == "custom" ? CUSTOM : "other.example.org";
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
      [sealed("shell", {}, now + 60, "another-key-of-32-characters-or-so")],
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

  if (s.route == "sign-in") {
    const names = typeof c.idp == "object" ? Object.keys(c.idp) : [];
    if (s.query == "good") Object.assign(query, names.length == 1 && turn % 2 ? {} : { idp: names[0] ?? "sso" }, { next: "/documents" });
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
          [sealed("shell", {}, end)],
        ],
        turn
      );
    if (s.query != "none") query.state = s.query == "mismatch" ? "another" : STATE_VALUE;
    if (s.query == "good" || s.query == "mismatch" || s.query == "none") query.code = "good";
    if (s.query == "error") Object.assign(query, pick([{ error: "access_denied" }, {}, { error: "x", code: "good" }], turn));
  }
  if (s.route == "signed-out" && s.query == "good") query.end = "";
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
  return { q, c, p: port };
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
    { ...good, host: DOC(c) },
    { ...good, path: "/documents" },
    { ...good, cookies: {} },
    { ...good, query: { state: "another", code: "good" } },
    { ...good, now: NOW + 601_000 },
  ];
  const id = s.identity == "good" ? who : s.identity == "other" ? { ...who, p: "another" } : { ...who, sub: "" };
  // (Behind Access the gate has no sign-in: no request there is one that proved a sign-in.)
  return { q: s.signing && s.idp == "oidc" ? good : pick(s.idp == "oidc" ? not : [good, ...not], nth), c, p: port, id };
}

/** The caller of an answer. */
export const callerOf = (who: After["who"], m: Setup, _host?: After["host"]): Caller => {
  const person = personOf(m);
  return who == "person"
    ? { kind: "person", ...person, i: NOW, e: now + 3600 }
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
    code: `code ${g}`,
    deny: nth % 2 ? "deny" : `deny ${g}`,
    token: `token ${g} ${until}`,
    none: [null, "", undefined][nth % 3],
    bad: ["mint g7", "OUT", "end", "codex g7"][nth % 4],
  }[s.ask];
  const host = s.host == "shell" ? c.shell : DOC(c);
  const q: Req = {
    method: s.method,
    host,
    path: s.authorize || nth % 2 ? "/oauth/authorize" : "/settings/tokens",
    query: s.authorize ? WHOLE : nth % 2 ? { ...WHOLE, redirect_uri: "https://evil.example.org/" } : {},
    headers: fromHeaders(s.from, host, c, nth),
    cookies: {},
    id: "req-1",
    now: NOW,
  };
  return { q, c, p: port, ask, who: callerOf(s.who, s, s.host) };
}

// ---------------------------------------------------------------- a real answer, in the shared words

const COOKIE_ORDER: Cookie[] = ["shell", "sign-in", "out"];
const SENT_ORDER: Sent[] = ["code", "token", "refresh"];
const ordered = <T>(order: T[], list: Iterable<T>) => order.filter((x) => [...list].includes(x));
/** Where a meta-refresh page goes on to (used by world.ts's browser model for lab tests). */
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
  let names: Cookie[];
  if (name == SHELL(c)) names = ["shell"];
  else if (name == STATE(c)) names = ["sign-in"];
  else if (name == OUT(c)) names = ["out"];
  else names = [];
  if (!names.length) problems.push(`${name}: no cookie of the gate's`);
  // (The mark of a sign-out names nobody and proves nothing: a plain "1".)
  if (name == OUT(c) ? !ended && value != "1" : !ended && opened(value, at)?.kind != names[0])
    problems.push(`${name}: its value does not open as "${names[0]}"`);
  if (domain != undefined) problems.push(`${name}: Domain=${domain}, expected host-only`);
  if (!onShell) problems.push(`${name}: set off the shell`);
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
    else goes = "client";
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
