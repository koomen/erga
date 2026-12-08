// The one vocabulary that the nine tables are compared in (the eight agents' and the earlier design's), and that the
// model's table is written in. It is dev/machines/VOCABULARY.md with the agents' additions, each under one name.
// inputs/views.ts says how each agent's own words read these.
//
// A situation is all that a decision may depend on: the deployment (`Setup`), what the request carries that is valid
// (`Carry`), and the request (`Asked`). The gate is asked three ways, so there are three kinds of situation:
//
//   request   a request comes in                                   gate()
//   signed    the platform traded the sign-in's code, and says who  signedIn()
//   after     Erga answered, and its answer asks the gate to sign   after()

/** The deployment. (Every deployment here has the agents' OAuth server and a health report: Config.oauth, Config.health.) */
export interface Setup {
  /** true: anyone may reach Erga without signing in. false: members only. */
  open: boolean;
  /** Who signs people in. "oidc": the gate, with an identity provider. "access": Cloudflare Access, in front of the gate. */
  idp: "oidc" | "access";
  /** Where documents are served. "same": under Erga's own domain. "cross": on another site, which needs the hand-off. */
  site: "same" | "cross";
}

export type Host = "shell" | "content" | "accept" | "custom" | "other";

/** The paths, by kind. `ROUTES` gives the paths of each. */
export type Route =
  | "health"
  | "metadata"
  | "register"
  | "token"
  | "authorize"
  | "device"
  | "device-page"
  | "public"
  | "signed-out"
  | "app"
  | "sign-in"
  | "callback"
  | "vouch"
  | "accept"
  | "sign-out"
  | "edge";

export const ROUTES: Record<Route, readonly string[]> = {
  /** The server's health report. */
  health: ["/api/health"],
  /** What an agent's app reads before it has a token (RFC 9728, RFC 8414). */
  metadata: [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
    "/.well-known/oauth-authorization-server",
  ],
  /** Dynamic client registration (RFC 7591). */
  register: ["/oauth/register"],
  /** The token endpoint. */
  token: ["/oauth/token"],
  /** The approval page (GET), and the person's answer on it (POST). */
  authorize: ["/oauth/authorize"],
  /** The device flow's start and poll (RFC 8628), for an app with no token yet. */
  device: ["/oauth/device_authorization", "/oauth/device_authorization/poll"],
  /** The device flow's pages, where a person types the code in a browser. */
  "device-page": ["/oauth/device", "/oauth/device/done"],
  /** Files for everyone: the agents' manual and the bridge's installer. */
  public: ["/llms.txt", "/bridge/install.sh", "/bridge/latest.json", "/bridge/bridge.js"],
  /** Erga's page where a sign-out ends, which says so. */
  "signed-out": ["/auth/signed-out"],
  /** Every other path: the app, its API, MCP. */
  app: ["/documents", "/api/tools/x", "/mcp", "/", "/.well-known/oauth-x"],
  "sign-in": ["/_edge/sign-in"],
  callback: ["/_edge/callback"],
  vouch: ["/_edge/vouch"],
  accept: ["/_edge/accept"],
  "sign-out": ["/_edge/sign-out"],
  /** Any other path of the gate's own. */
  edge: ["/_edge/x", "/_edge/"],
};
export const ROUTE_NAMES = Object.keys(ROUTES) as Route[];

/** What the request carries, counted only when its signature is right and it has not ended. */
export interface Carry {
  /** The Authorization header: no bearer token, an agent token of the gate's that opens, or any other bearer token. */
  bearer: "none" | "good" | "bad";
  /** A shell cookie that opens: a signed-in person (where the gate signs people in). */
  person: boolean;
  /**
   * Cloudflare Access's proof, as the platform checked it (only behind Access). "good": a person's. "agent": an OAuth
   * client's, for a person (Access Managed OAuth). "bad": one that is there and does not verify, or has ended.
   */
  access: "none" | "good" | "agent" | "bad";
  /**
   * An admin removed the person: the deny list has them. The person is the one that the request's proof names, and
   * also the one whose sign-in made the member cookie, the ticket or the grant that the request carries.
   */
  denied: boolean;
  /** A member cookie that opens, of the cookie that this host reads (the shell's own copy, or the documents'). */
  member: boolean;
  /** The hand-off's cookie on the documents' domain: none, a nonce, or the mark that the hand-off just ended. */
  nonce: "none" | "nonce" | "mark";
  /** The sign-in's state cookie: none, one that opens, or one that does not (ended, forged). */
  signin: "none" | "good" | "bad";
}

export type Method = "GET" | "HEAD" | "POST" | "OPTIONS" | "other";

/** The request. */
export interface Asked {
  host: Host;
  route: Route;
  method: Method;
  /** A browser is loading a page (a tab's or a frame's document), which can be sent elsewhere. */
  page: boolean;
  /** The page is a frame's document, inside another page (Sec-Fetch-Dest: iframe). Only with `page`. */
  framed: boolean;
  /**
   * Who started the request, as the browser says (Origin, Sec-Fetch-Site). "self": this origin's own page. "site":
   * another origin of the same site (a document under the shell's domain). "cross": another site. "none": the browser
   * does not say (a person typed the address, or a program sent it).
   */
  from: "none" | "self" | "site" | "cross";
  /**
   * The values in the address, on the routes that read them. Else "none".
   *
   *   sign-in    good: the name of a provider of this deployment (or none, where there is one). bad: any other.
   *   callback   good: a `state` (the state cookie's, where there is one) and a `code`. error: such a `state`, and the
   *              provider's `error` or no `code`. mismatch: a `state` that is not the cookie's. none: no `state`.
   *   vouch      good: `back` is a document's address and `n` is a hash. bad: any other.
   *   accept     good: a ticket that opens, for this browser's nonce, and `back` is a document's address. other: such a
   *              ticket for another nonce than this browser holds. bad: any other.
   *   authorize  good: response_type=code, a client, a redirect it may use, an S256 challenge. bad: any other.
   */
  query: "none" | "good" | "bad" | "error" | "mismatch" | "other";
  /**
   * The body of a POST to the token endpoint or the registration. Else "none".
   *
   *   none       the platform has not read the body yet
   *   code       a code that opens, with its verifier, its redirect and its client
   *   refresh    a refresh grant that opens, with its client
   *   grant?     a code or a refresh grant that does not hold (ended, forged, another client's, a wrong verifier)
   *   type?      any other grant type, or no form at all
   *   client     a registration that holds (redirects that the approval page takes)
   *   client?    one that does not
   */
  form: "none" | "code" | "refresh" | "grant?" | "type?" | "client" | "client?";
}

export type Request = Setup & Carry & Asked & { phase: "request" };

/** The platform traded the code (or could not): the callback's request again, and who the provider says signed in. */
export type Signed = Setup & {
  phase: "signed";
  /** The request is still the callback that proved its sign-in: GET /_edge/callback with a state cookie that opens and its `state`. */
  signing: boolean;
  /** "good": the provider that the sign-in started with, and a subject. "other": another provider's. "bad": no subject. */
  identity: "good" | "other" | "bad";
  denied: boolean;
};

/** Erga answered, and its answer asks the gate for something. */
export type After = Setup & {
  phase: "after";
  /**
   * The caller that the gate found for the request. A person: on the shell, by their sign-in; on another host, the
   * person of a document's member cookie, which proves no sign-in.
   */
  who: "none" | "person" | "agent";
  host: "shell" | "other";
  /** What the answer asks. "bad": anything that is none of the five. */
  ask: "none" | "out" | "end" | "code" | "deny" | "token" | "bad";
  method: "GET" | "POST";
  /** The request is /oauth/authorize with an authorization request that holds (`query` good). */
  authorize: boolean;
  /** The request is for the page where a sign-out ends (the route "signed-out"). */
  ended: boolean;
  /** The grant's ID is well formed (code, token), and the token's end is after now. */
  grant: boolean;
  end: boolean;
  from: Asked["from"];
  /** An admin removed the caller's person (`who` person or agent). */
  denied: boolean;
};

export type Situation = Request | Signed | After;

/** A cookie's name in a row. */
export type Cookie = "shell" | "member" | "sign-in" | "out" | "nonce" | "mark";
/** A signed value that an answer sends in its body or in the next address. */
export type Sent = "ticket" | "code" | "token" | "refresh";

/** A row's `to` and `do` together: all that a row says of an answer, in the shared words. */
export interface Gives {
  /** On to Erga, as this caller. */
  forward?: "none" | "person" | "agent";
  /** The gate's own answer. */
  status?: number;
  /** The platform does it and asks again: reads the body, trades the code, or confirms a refresh grant with Erga. */
  ask?: "body" | "exchange" | "refresh";
  /**
   * Where the client goes next (a 302, or a hand-off's page). idp: the provider. sign-in: the gate's sign-in or the
   * chooser, to come back. return: where the sign-in started. home: the start page. vouch, accept: the hand-off's
   * steps. back: the document. client: the agent's redirect. ended: the page where a sign-out ends. out: the
   * provider's own sign-out (Access's, or an issuer's end_session_endpoint).
   */
  goes?: "idp" | "sign-in" | "return" | "home" | "vouch" | "accept" | "back" | "client" | "ended" | "out";
  sets?: Cookie[];
  ends?: Cookie[];
  sends?: Sent[];
  /** The error word, where a client reads it. */
  says?: string;
}

const COOKIES: Cookie[] = ["shell", "member", "sign-in", "out", "nonce", "mark"];
const SENT: Sent[] = ["ticket", "code", "token", "refresh"];
const inOrder = <T>(order: T[], list: T[] | undefined) => order.filter((x) => (list ?? []).includes(x));

/** The decision alone: who goes on, or how the gate answers. Two tables that differ here disagree on what should happen. */
export const decision = (g: Gives): string =>
  g.forward
    ? `forward ${g.forward}`
    : g.ask
      ? `ask ${g.ask}`
      : g.goes
        ? `go ${g.goes}`
        : g.status == null
          ? "nothing"
          : g.status < 300
            ? "ok"
            : g.status >= 400
              ? "refuse"
              : "go ?";
/** The decision, its status, and the values it sets, ends and sends: all that two tables can differ in. */
export const whole = (g: Gives): string =>
  [
    decision(g),
    g.status ?? "",
    `+${inOrder(COOKIES, g.sets).join(",")}`,
    `-${inOrder(COOKIES, g.ends).join(",")}`,
    `>${inOrder(SENT, g.sends).join(",")}`,
  ].join(" ");
