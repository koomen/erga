// The gate's model: one table, made from nine designs (inputs/: the eight agents' tables and the earlier design's).
// It says what the gate should do, in the shared vocabulary (vocabulary.ts). It is not a copy of the code: where the
// rows and gate/core.ts differ, conform.ts lists it, and bugs.ts says which differences are bugs.
//
// A row: where it applies (`for`: the deployment; `at`: what the request carries; `on`: the request), what the client
// holds after (`to`), and the answer (`do`). The first row that fits answers. Each row also says:
//
//   intent   why the gate answers so, in a sentence
//   req      the requirements it serves (REQUIREMENTS)
//   sure     how sure the model is: "sure" (a requirement or an RFC settles it), "likely" (the argument is good and
//            some inputs differ), "judgment" (a question for Pete: QUESTIONS in settled.ts)
//
// How many of the nine inputs agree with each row is counted, not written: agreement.ts runs the nine tables over
// every situation that a row answers.
//
// The gate is asked three ways, so there are three lists: GATE (a request), SIGNED (the sign-in's end), AFTER (what
// Erga's answer asks).

import type { Row } from "../../../../shared/machine.ts";
import type { After, Asked, Carry, Cookie, Gives, Sent, Setup, Signed } from "./vocabulary.ts";

export const REQUIREMENTS = {
  R1: ["Members only: nothing of Erga's reaches a client with no proof.", "product need"],
  R2: ["Open: anyone may come in, as nobody.", "product need"],
  R3: ["A proof counts only if the gate (or Access) signed it, for that use, and it has not ended.", "security: integrity"],
  R4: ["When an admin removes a person, everything they hold stops opening anything, at once.", "product need; security: revocation"],
  R5: ["Erga never sees a proof. It hears only the caller that the gate found.", "security: one place decides"],
  R6: ["A page with no proof goes to where it can get one, and back. Anything else gets a 401.", "RFC 9110 15.5.2; AGENTS.md rule 4"],
  R7: ["Sign-in is the code flow with PKCE, and a state that only the browser that started it holds.", "RFC 6749, RFC 7636, RFC 9700 2.1"],
  R8: ["Every flow ends. A failure ends on a page that says what to do, never in a loop.", "liveness; AGENTS.md rule 4"],
  R9: ["A document is not trusted: its host gets no person's proof, and its script can do nothing as the viewer.", "threat model"],
  R10: [
    "The hand-off gives the documents' cookie to a member's browser only. A ticket is short, for one browser, for one use.",
    "security; RFC 9700 4.5",
  ],
  R11: [
    "An agent's app gets a token only when a person approves it in a browser. An agent never makes a token.",
    "OAuth 2.1; RFC 8414, 9728, 7591, 8628, 6750; AGENTS.md rule 1",
  ],
  R12: ["Behind Access, Access is the only sign-in: its proof says who a person is, and whose agent an app is.", "main f116a107"],
  R13: ["Sign-out ends every cookie of the gate's in the browser.", "product need"],
  R14: ["A custom domain's published site is everyone's.", "product need"],
  R15: ["HTTP's own rules: methods, statuses, CORS, no-store.", "RFC 9110; RFC 6750 3; Fetch"],
  R16: ["The gate answers alike in each mount (the Worker, CloudFront).", "product need: one gate"],
  R17: ["The deploy's health check passes with no proof, and tells nothing of a person.", "operations"],
} as const satisfies Record<string, readonly [string, string]>;
export type Req = keyof typeof REQUIREMENTS;

export interface Change {
  readonly sets?: readonly Cookie[];
  readonly ends?: readonly Cookie[];
  readonly sends?: readonly Sent[];
}
export type Does = Pick<Gives, "forward" | "status" | "ask" | "goes" | "says">;
interface Meta {
  readonly intent: string;
  readonly req: readonly Req[];
  readonly sure: "sure" | "likely" | "judgment";
}
export type Rule<S = Carry, E = Asked> = Row<S, E, Change, Does, Setup> & Meta;

/** Rows that share where they apply: the `for`, `at` and `on` of each row add to the shared ones. */
function share(shared: Pick<Rule, "for" | "at" | "on">, rows: readonly Rule[]): Rule[] {
  const both = (a: unknown, b: unknown) => (a || b ? { ...(a as object), ...(b as object) } : undefined);
  return rows.map((r) => {
    const [f, at, on] = [both(shared.for, r.for), both(shared.at, r.at), both(shared.on, r.on)];
    return { ...r, ...(f && { for: f }), ...(at && { at }), ...(on && { on }) } as Rule;
  });
}

/** The gate's own paths (/_edge/...). */
const OWN = ["sign-in", "callback", "vouch", "accept", "sign-out", "edge"] as const;
/** Every other path. */
const REST = ["health", "metadata", "register", "token", "authorize", "device", "device-page", "public", "signed-out", "app"] as const;
/** Erga's paths where a caller must show who it is (the gate's own sign-in). */
const GUARDED = ["health", "authorize", "device", "device-page", "public", "signed-out", "app"] as const;
/** The pages where a person approves an agent's app. */
const APPROVAL = ["authorize", "device-page"] as const;
/** The methods that change something. */
const UNSAFE = ["POST", "other"] as const;
const NOT_GET = ["HEAD", "POST", "OPTIONS", "other"] as const;
const ELSEWHERE_FROM = ["site", "cross"] as const;
export const NAMED = { OWN, REST, GUARDED, APPROVAL, UNSAFE, NOT_GET };

// ---------------------------------------------------------------- gate(): a request

// ---- 1. Before anything else. What the gate answers without asking who calls.
const FIRST = [
  {
    id: "edge.method",
    on: { route: OWN, method: NOT_GET },
    do: { status: 404 },
    intent: "The gate's own addresses answer GET only. Each of them sets a cookie or sends the browser on, which no other method needs.",
    req: ["R15"],
    sure: "sure",
  },
  {
    id: "accept.method",
    on: { host: "accept", method: NOT_GET },
    do: { status: 404 },
    intent: "The same, for the accept host: it has only the gate's own addresses.",
    req: ["R15"],
    sure: "sure",
  },
  {
    id: "health",
    on: { host: "shell", route: "health", method: ["GET", "HEAD"] },
    do: { forward: "none" },
    intent: "The deploy's health check passes as nobody, whatever it carries. The report names no person and no document.",
    req: ["R17"],
    sure: "sure",
  },
] as const satisfies readonly Rule[];

// ---- 2. Erga's app, where the gate signs people in (OIDC). The request goes on as the agent, as the person or as
// nobody. A page with no proof goes to sign in (group 4).
const APP = share({ for: { idp: "oidc" }, on: { host: "shell", route: GUARDED } }, [
  {
    id: "token.bad",
    at: { bearer: "bad" },
    do: { status: 401, says: "invalid_token" },
    intent:
      "A bearer token that is forged, ended or of another kind: refuse, even if a good cookie comes with it. The answer tells the app to refresh.",
    req: ["R3", "R15"],
    sure: "sure",
  },
  {
    id: "agent.removed",
    at: { bearer: "good", denied: true },
    do: { status: 401, says: "invalid_token" },
    intent: "A real token whose person an admin removed: refuse, as a token that ended.",
    req: ["R4"],
    sure: "sure",
  },
  {
    id: "person.removed",
    at: { bearer: "none", person: true, denied: true },
    to: { ends: ["shell", "member"] },
    do: { status: 401 },
    intent: "A signed-in person whom an admin removed: refuse, and end the browser's cookies, so that nothing of the sign-in is left.",
    req: ["R4"],
    sure: "sure",
  },
  {
    id: "device.start",
    on: { route: "device", method: "POST" },
    do: { forward: "none" },
    intent:
      "An agent on a machine with no browser starts or polls a device sign-in. The address names nobody: it goes on as nobody, whatever the request carries that opens. A person approves in a browser. (A token that does not open, and a removed person, are refused here as everywhere.)",
    req: ["R11"],
    sure: "sure",
  },
  {
    id: "approval.agent",
    at: { bearer: "good" },
    on: { route: APPROVAL },
    do: { status: 403 },
    intent: "An agent's token on a page where a person approves an agent: refuse here. An agent never approves an agent.",
    req: ["R11"],
    sure: "likely",
  },
  {
    id: "person.elsewhere",
    at: { bearer: "none", person: true },
    on: { method: UNSAFE, from: ELSEWHERE_FROM },
    do: { status: 403 },
    intent:
      "A person's cookie on a request that changes something, sent by a page of another origin (a document's script, another site's form): refuse. Only the shell's own pages act as the person.",
    req: ["R9"],
    sure: "judgment",
  },
  {
    id: "authorize.method",
    on: { route: "authorize", method: ["OPTIONS", "other"] },
    do: { status: 405 },
    intent: "The approval page is read (GET) and answered (POST). No other method does anything there (RFC 9110 15.5.6).",
    req: ["R15"],
    sure: "likely",
  },
  {
    id: "authorize.person",
    at: { bearer: "none", person: true },
    on: { route: "authorize", query: "good" },
    do: { forward: "person" },
    intent:
      "A signed-in person opens the approval page with a whole request: on to Erga, which shows the page. If the person approves, AFTER signs the code.",
    req: ["R11"],
    sure: "sure",
  },
  {
    id: "authorize.invalid",
    at: { bearer: "none", person: true },
    on: { route: "authorize" },
    do: { status: 400 },
    intent: "The approval's request is not whole, or names a redirect that is not allowed: refuse before Erga sees it.",
    req: ["R11"],
    sure: "sure",
  },
  {
    id: "authorize.sign-in",
    on: { route: "authorize", page: true, framed: false },
    do: { status: 302, goes: "sign-in" },
    intent: "The approval page in a browser that is not signed in: sign in first, then back to the approval.",
    req: ["R6", "R11"],
    sure: "sure",
  },
  {
    id: "authorize.none",
    on: { route: "authorize" },
    do: { status: 401 },
    intent: "Not a person, and it can't be sent to sign in: refuse.",
    req: ["R11"],
    sure: "sure",
  },
  {
    id: "shell.agent",
    at: { bearer: "good" },
    do: { forward: "agent" },
    intent: "An agent with a real token: on to Erga as that person's agent.",
    req: ["R3", "R5"],
    sure: "sure",
  },
  {
    id: "shell.member",
    at: { person: true, member: false },
    on: { page: true },
    to: { sets: ["member"] },
    do: { forward: "person" },
    intent:
      "A signed-in person's page came without a member cookie (the browser lost it): on as the person, and set the member cookie again, so that documents open.",
    req: ["R10"],
    sure: "sure",
  },
  {
    id: "shell.person",
    at: { person: true },
    do: { forward: "person" },
    intent: "A signed-in person: on to Erga as that person.",
    req: ["R3", "R5"],
    sure: "sure",
  },
  {
    id: "shell.signed-out",
    for: { open: false },
    on: { route: "signed-out", method: "GET" },
    do: { forward: "none" },
    intent:
      "Members only, no proof, the page where a sign-out ends: on as nobody. Erga's page there says that the person signed out; any other page would start a sign-in at once, and the provider would sign the same person in again.",
    req: ["R13"],
    sure: "likely",
  },
  {
    id: "shell.nobody",
    for: { open: true },
    do: { forward: "none" },
    intent: "No proof, and anyone may come in: on as nobody.",
    req: ["R2"],
    sure: "sure",
  },
  {
    id: "shell.sign-in",
    on: { page: true, framed: false },
    do: { status: 302, goes: "sign-in" },
    intent: "No proof, members only, a tab's page: to the sign-in, then back to this address.",
    req: ["R1", "R6"],
    sure: "sure",
  },
  {
    id: "shell.none",
    do: { status: 401 },
    intent: "No proof, members only, and it can't be sent to sign in (an API call, or a frame: no provider lets itself be framed): refuse.",
    req: ["R1", "R6"],
    sure: "sure",
  },
]);

// ---- 3. Erga's app behind Cloudflare Access. Access signed the person in before the gate, or checked the app's
// OAuth token: only its proof counts. The gate's own tokens and its OAuth server are off.
const ACCESS = share({ for: { idp: "access" }, on: { host: "shell", route: REST } }, [
  {
    id: "access.removed",
    at: { access: "good", denied: true },
    to: { ends: ["member"] },
    do: { status: 401 },
    intent: "Access's proof for a person whom an admin removed from Erga: refuse, and end the member cookie.",
    req: ["R4", "R12"],
    sure: "sure",
  },
  {
    id: "access.agent.removed",
    at: { access: "agent", denied: true },
    do: { status: 401 },
    intent: "Access's proof for an app of a person whom an admin removed: refuse.",
    req: ["R4", "R12"],
    sure: "sure",
  },
  {
    id: "access.signed-out",
    on: { route: "signed-out", method: "GET" },
    do: { status: 302, goes: "out" },
    intent:
      "Behind Access, the page where a sign-out ends: to Access's own sign-out, whoever asks. It is last: each step before it is behind Access. Without it the next page comes with Access's proof again, and the person is signed in.",
    req: ["R13"],
    sure: "likely",
  },
  {
    id: "access.elsewhere",
    at: { access: "good" },
    on: { method: UNSAFE, from: ELSEWHERE_FROM },
    do: { status: 403 },
    intent: "A person's request that changes something, sent by a page of another origin: refuse, as where the gate signs in.",
    req: ["R9"],
    sure: "judgment",
  },
  {
    id: "access.agent",
    at: { access: "agent" },
    do: { forward: "agent" },
    intent: "Access checked an app's OAuth token: on to Erga as the person's agent, by the app's client.",
    req: ["R12"],
    sure: "sure",
  },
  {
    id: "access.member",
    at: { access: "good", member: false },
    on: { page: true },
    to: { sets: ["member"] },
    do: { forward: "person" },
    intent:
      "A person's first page behind Access: on as the person, and set the member cookie (there is no callback of the gate's to set it).",
    req: ["R10", "R12"],
    sure: "sure",
  },
  {
    id: "access.person",
    at: { access: "good" },
    do: { forward: "person" },
    intent: "Access's proof for a person: on to Erga as that person.",
    req: ["R12"],
    sure: "sure",
  },
  {
    id: "access.nobody",
    for: { open: true },
    do: { forward: "none" },
    intent: "No proof from Access, and anyone may come in: on as nobody.",
    req: ["R2"],
    sure: "likely",
  },
  {
    id: "access.none",
    do: { status: 401 },
    intent:
      "No proof from Access (the request came by a path that Access leaves open, or its proof ended): refuse. Access signs people in, not the gate.",
    req: ["R1", "R12"],
    sure: "sure",
  },
]);

// ---- 3, still. Behind Access, the sign-in's address: where a tab on its way to a document comes with no member cookie
// (vouch.sign-in, doc.near.sign-in). Access signs the person in before the request; the gate only sets the cookie.
const ACCESS_IN = share({ for: { idp: "access" }, on: { host: "shell", route: "sign-in" } }, [
  {
    id: "sign-in.access.removed",
    at: { access: "good", denied: true },
    to: { ends: ["member"] },
    do: { status: 401 },
    intent: "Access's proof for a person whom an admin removed from Erga: refuse, and end the member cookie.",
    req: ["R4", "R12"],
    sure: "sure",
  },
  {
    id: "sign-in.access",
    at: { access: "good" },
    on: { framed: false },
    to: { sets: ["member"] },
    do: { status: 302, goes: "return" },
    intent:
      "Behind Access, a person's tab at the sign-in's address: Access signed them in, so set the member cookie and go where they were going (a document's address, or a path of the site).",
    req: ["R6", "R10", "R12"],
    sure: "likely",
  },
  {
    id: "sign-in.access.none",
    do: { status: 401 },
    intent: "No proof of a person from Access, or a frame: refuse. The address starts no sign-in.",
    req: ["R1", "R12"],
    sure: "sure",
  },
]);

// ---- 4. Signing in, where the gate does it. In order: sign-in.start, the provider's own pages, callback.exchange,
// then SIGNED sets the cookies.
const SIGN_IN = share({ for: { idp: "oidc" }, on: { host: "shell" } }, [
  {
    id: "sign-in.framed",
    on: { route: "sign-in", query: "good", framed: true },
    do: { status: 401 },
    intent: "A sign-in never starts in a frame: no provider lets itself be framed (RFC 9700 4.16), so the frame would stay empty.",
    req: ["R7", "R8"],
    sure: "judgment",
  },
  {
    id: "sign-in.start",
    on: { route: "sign-in", query: "good" },
    to: { sets: ["sign-in"] },
    do: { status: 302, goes: "idp" },
    intent: "Start a sign-in: a random state and a PKCE secret in a 10-minute cookie, and the browser goes to the provider.",
    req: ["R7"],
    sure: "sure",
  },
  {
    id: "sign-in.unknown",
    on: { route: "sign-in" },
    do: { status: 404 },
    intent: "A sign-in that names a provider this deployment has not: there is no such sign-in.",
    req: ["R7"],
    sure: "sure",
  },
  {
    id: "callback.exchange",
    at: { signin: "good" },
    on: { route: "callback", query: "good" },
    do: { ask: "exchange" },
    intent:
      "The provider sent the browser back with a code, and the browser holds this sign-in's state. The platform trades the code; SIGNED ends the sign-in.",
    req: ["R7"],
    sure: "sure",
  },
  {
    id: "callback.canceled",
    for: { open: true },
    at: { signin: "good" },
    on: { route: "callback", query: "error" },
    to: { ends: ["sign-in"] },
    do: { status: 302, goes: "sign-in" },
    intent:
      "The provider said no (the person canceled), where there are several providers: end the state, back to Erga's page of providers.",
    req: ["R8"],
    sure: "sure",
  },
  {
    id: "callback.refused",
    at: { signin: "good" },
    on: { route: "callback", query: "error" },
    to: { ends: ["sign-in"] },
    do: { status: 403 },
    intent:
      "The provider said no, where there is one provider: end the state and show a page that says so, with a way to try again. Going to any page would start the same sign-in again, and loop.",
    req: ["R8"],
    sure: "sure",
  },
  {
    id: "callback.late.removed",
    at: { person: true, denied: true },
    on: { route: "callback" },
    to: { ends: ["shell", "member"] },
    do: { status: 401 },
    intent: "A callback that proves no sign-in, in a removed person's browser: refuse and end its cookies.",
    req: ["R4"],
    sure: "sure",
  },
  {
    id: "callback.late",
    at: { person: true },
    on: { route: "callback" },
    do: { status: 302, goes: "home" },
    intent:
      "A callback that proves no sign-in, in a browser that is signed in: another tab ended the sign-in that both tabs shared (a second sign-in joins the first's state). On to the site, and leave every cookie.",
    req: ["R7", "R8"],
    sure: "likely",
  },
  {
    id: "callback.expired",
    on: { route: "callback" },
    do: { status: 400 },
    intent:
      "A callback with no state cookie, or a state that is not the cookie's, in a browser that is not signed in: the sign-in ended, or this browser did not start it. Refuse, and leave any cookie: another site's link must not end a person's sign-in. (Sent on, a browser that keeps no cookie would sign in again and again.)",
    req: ["R7"],
    sure: "likely",
  },
]);

// ---- 5. Opening a document. Each document has a host of its own under the documents' domain.
//
// The hand-off: with documents on another site, a signed-in browser has no cookie there. Three steps give it one, at
// three hosts. 1 (doc.vouch): the document's host gives the browser a nonce. 2 (vouch.ticket): the shell, which knows
// the browser, makes a ticket for that nonce. 3 (accept.member): the accept host trades the ticket for the member
// cookie. Then the document opens (doc.member).
const DOCUMENT = [
  ...share({ on: { host: "content", route: REST } }, [
    {
      id: "doc.open",
      for: { open: true },
      do: { forward: "none" },
      intent:
        "Anyone may come in: on as nobody, with a member cookie or without. Erga's own pass for the document decides what the page may load, so the gate reads no cookie here.",
      req: ["R2"],
      sure: "sure",
    },
    {
      id: "doc.removed.far",
      for: { site: "cross" },
      at: { member: true, denied: true },
      to: { ends: ["member", "nonce", "mark"] },
      do: { status: 401 },
      intent:
        "A member cookie of a person whom an admin removed, documents on another site: refuse, and end it, with the hand-off's mark. The cookie says whose it is.",
      req: ["R4"],
      sure: "sure",
    },
    {
      id: "doc.removed",
      at: { member: true, denied: true },
      to: { ends: ["member"] },
      do: { status: 401 },
      intent: "The same on the shell's site, where the one member cookie is the shell's: refuse, and end it.",
      req: ["R4"],
      sure: "sure",
    },
    {
      id: "doc.member",
      at: { member: true },
      do: { forward: "person" },
      intent:
        "A browser with a member cookie opens a document: on to Erga as the person whom the cookie names. It proves no sign-in, so Erga makes no session of it; Erga hears who, and refuses a removed person itself where the gate has no deny list (a gate in front).",
      req: ["R9", "R10"],
      sure: "sure",
    },
    {
      id: "doc.near.sign-in",
      for: { site: "same" },
      on: { page: true, framed: false },
      do: { status: 302, goes: "sign-in" },
      intent:
        "Members only, documents on the shell's site, a tab opens a document's link with no member cookie: to the shell's sign-in, then back to the document.",
      req: ["R6", "R8"],
      sure: "judgment",
    },
    {
      id: "doc.near",
      for: { site: "same" },
      do: { status: 401 },
      intent:
        "Members only, documents on the shell's site, and not a tab's page: a sign-in already sets the member cookie for documents, so this browser is not signed in. Refuse.",
      req: ["R1"],
      sure: "sure",
    },
    {
      id: "doc.script",
      on: { page: false },
      do: { status: 401 },
      intent: "Members only, documents on another site: a script's or an image's request can't follow the hand-off's pages. Refuse.",
      req: ["R1"],
      sure: "sure",
    },
    {
      id: "doc.dropped",
      at: { nonce: "mark" },
      do: { status: 401, says: "unsupported" },
      intent:
        "This browser ended the hand-off seconds ago (it holds the mark) and has no member cookie: it dropped the cookie. Say that the browser is not supported. Starting again would loop.",
      req: ["R8"],
      sure: "sure",
    },
    {
      id: "doc.vouch",
      to: { sets: ["nonce"] },
      do: { status: 200, goes: "vouch" },
      intent:
        "Hand-off step 1: a page with no member cookie. Give the browser a random nonce and send it to the shell to be vouched for. The answer holds nothing of the document.",
      req: ["R10"],
      sure: "sure",
    },
  ]),
  ...share({ for: { site: "cross" }, on: { host: "shell", route: "vouch" } }, [
    {
      id: "vouch.removed",
      at: { member: true, denied: true },
      to: { ends: ["member"] },
      do: { status: 401 },
      intent: "The shell's member cookie of a person whom an admin removed: no ticket, and the cookie ends.",
      req: ["R4"],
      sure: "sure",
    },
    {
      id: "vouch.ticket",
      at: { member: true },
      on: { query: "good" },
      to: { sends: ["ticket"] },
      do: { status: 200, goes: "accept" },
      intent:
        "Hand-off step 2: a member's browser asks the shell to vouch for it. A 60-second ticket for that browser's nonce, and the browser goes to the accept host with it.",
      req: ["R10"],
      sure: "sure",
    },
    {
      id: "vouch.bad",
      at: { member: true },
      do: { status: 400 },
      intent:
        "A vouch whose return address is not a document's, or whose nonce is not a hash: refuse, so that a ticket never goes elsewhere.",
      req: ["R10"],
      sure: "sure",
    },
    {
      id: "vouch.sign-in",
      on: { page: true, framed: false },
      do: { status: 302, goes: "sign-in" },
      intent:
        "Hand-off step 2 in a tab that is not signed in (a document's link, opened cold): sign in first, then back here. Behind Access: to a page of the shell, where Access signs in and the gate sets the member cookie.",
      req: ["R6", "R8"],
      sure: "likely",
    },
    {
      id: "vouch.none",
      do: { status: 401 },
      intent: "Not signed in, and it can't be sent to sign in (a script's request, or a frame): refuse.",
      req: ["R1"],
      sure: "sure",
    },
  ]),
  ...share({ for: { site: "cross" }, on: { host: "accept", route: "accept" } }, [
    {
      id: "accept.bad",
      on: { query: "bad" },
      do: { status: 400 },
      intent: "Hand-off step 3 with a ticket that is forged or ended, or a return address that is not a document's: refuse.",
      req: ["R3", "R10"],
      sure: "sure",
    },
    {
      id: "accept.removed",
      at: { denied: true },
      do: { status: 400 },
      intent: "A ticket of a person whom an admin removed in the last minute: refuse.",
      req: ["R4"],
      sure: "likely",
    },
    {
      id: "accept.unsupported",
      at: { nonce: "none" },
      do: { status: 400, says: "unsupported" },
      intent:
        "A real ticket, and the browser sent no nonce: it keeps no cookie that a frame of another site sets. Show the page that says this browser is not supported.",
      req: ["R8"],
      sure: "sure",
    },
    {
      id: "accept.member",
      at: { nonce: "nonce" },
      on: { query: "good" },
      to: { sets: ["member", "mark"] },
      do: { status: 200, goes: "back" },
      intent:
        "Hand-off step 3: the ticket is for this browser's nonce, so this is the browser that the shell vouched for. Give it the member cookie and send it back to the document. The mark (20 seconds) takes the nonce's place: the ticket opens nothing again.",
      req: ["R10"],
      sure: "sure",
    },
    {
      id: "accept.other",
      do: { status: 400 },
      intent: "A real ticket for another browser's nonce (stolen, or used before): refuse.",
      req: ["R10"],
      sure: "sure",
    },
  ]),
] satisfies readonly Rule[];

// ---- 6. An agent's app gets a token (the gate's OAuth server: not behind Access). Open to everyone but the approval:
// an app has no proof until it has a token. In order: metadata, register.client, authorize.person (group 2; AFTER
// signs the code), token.code. Later, token.refresh.
const AGENT = share({ for: { idp: "oidc" }, on: { host: "shell" } }, [
  {
    id: "metadata",
    on: { route: "metadata", method: ["GET", "HEAD", "OPTIONS"] },
    do: { status: 200 },
    intent:
      "Fixed, public JSON that tells an agent's app where to sign in (RFC 9728, RFC 8414). It holds no secret, and any site's app may read it (CORS).",
    req: ["R11"],
    sure: "sure",
  },
  {
    id: "metadata.method",
    on: { route: "metadata" },
    do: { status: 405 },
    intent: "The metadata is read, never written: any other method is refused (RFC 9110 15.5.6).",
    req: ["R15"],
    sure: "sure",
  },
  {
    id: "token.preflight",
    on: { route: ["token", "register"], method: "OPTIONS" },
    do: { status: 204 },
    intent: "A web app asks if it may POST here from its own site (a CORS preflight). It may.",
    req: ["R15"],
    sure: "sure",
  },
  {
    id: "token.method",
    on: { route: ["token", "register"], method: ["GET", "HEAD", "other"] },
    do: { status: 405 },
    intent: "These two addresses take POST only.",
    req: ["R15"],
    sure: "sure",
  },
  {
    id: "token.body",
    on: { route: ["token", "register"], form: "none" },
    do: { ask: "body" },
    intent: "The gate can't read a body. The platform copies it (a form or JSON, 8 KB at most) into a header and asks again.",
    req: ["R16"],
    sure: "sure",
  },
  {
    id: "register.client",
    on: { route: "register", form: "client" },
    do: { status: 201 },
    intent: "An app registers itself and gets a client ID (RFC 7591). The gate keeps nothing, and a client ID proves nothing.",
    req: ["R11"],
    sure: "sure",
  },
  {
    id: "register.bad",
    on: { route: "register" },
    do: { status: 400 },
    intent: "A registration that is not whole, or asks for a redirect that the gate does not allow: refuse.",
    req: ["R11"],
    sure: "sure",
  },
  {
    id: "token.removed",
    at: { denied: true },
    on: { route: "token", form: ["code", "refresh"] },
    do: { status: 400, says: "invalid_grant" },
    intent: "The grant's person was removed by an admin: their agents get no new tokens.",
    req: ["R4"],
    sure: "sure",
  },
  {
    id: "token.code",
    on: { route: "token", form: "code" },
    to: { sends: ["token", "refresh"] },
    do: { status: 200 },
    intent:
      "An app trades a 60-second code for an agent token and a refresh grant. It must prove that it started this sign-in (the PKCE verifier, the same redirect, the same client).",
    req: ["R11"],
    sure: "sure",
  },
  {
    id: "token.refresh",
    on: { route: "token", form: "refresh" },
    do: { ask: "refresh" },
    intent:
      "An app trades a refresh grant: the gate asks Erga to confirm the grant is still live before minting a fresh token, so revoked grants cannot refresh.",
    req: ["R4", "R11"],
    sure: "sure",
  },
  {
    id: "token.grant",
    on: { route: "token", form: "grant?" },
    do: { status: 400, says: "invalid_grant" },
    intent: "A code or a refresh grant that is forged, ended, or another app's: refuse.",
    req: ["R3", "R11"],
    sure: "sure",
  },
  {
    id: "token.type",
    on: { route: "token" },
    do: { status: 400, says: "unsupported_grant_type" },
    intent: "Any other kind of grant: not supported.",
    req: ["R11"],
    sure: "sure",
  },
]);

// ---- 7. Signing out. The shell's cookies end with Erga's answer (after.out). With documents on another site, their
// cookies are there, and a hidden frame at the accept host ends them.
const SIGN_OUT = share({ for: { site: "cross" }, on: { host: "accept", route: "sign-out" } }, [
  {
    id: "sign-out.frame",
    for: { open: true },
    to: { ends: ["member", "nonce", "mark"] },
    do: { status: 200 },
    intent: "Where anyone may come in, the frame needs no proof: ending cookies gives nothing away.",
    req: ["R13"],
    sure: "sure",
  },
  {
    id: "sign-out.tab",
    on: { page: true, framed: false },
    to: { ends: ["member", "nonce", "mark"] },
    do: { status: 302, goes: "ended" },
    intent:
      "Members only, a tab (a sign-out's step after the frame): end the cookies that a document's own tab keeps under the documents' site, which no frame of the app's reaches, and go on to the page where a sign-out ends. Anyone may: it only takes access away.",
    req: ["R13"],
    sure: "likely",
  },
  {
    id: "sign-out.member",
    at: { member: true },
    to: { ends: ["member", "nonce", "mark"] },
    do: { status: 200 },
    intent:
      "Members only: a browser that holds the member cookie ends it. A document's script may ask this too: it only takes access away, and the next frame's hand-off gives it again.",
    req: ["R13"],
    sure: "likely",
  },
  {
    id: "sign-out.none",
    do: { status: 401 },
    intent: "The sign-out frame with no member cookie: there is nothing to end, and a stranger learns nothing.",
    req: ["R13"],
    sure: "sure",
  },
]);

// ---- 8. Other hosts. A custom domain, and any host name that is not Erga's.
const ELSEWHERE = share({ on: { route: REST } }, [
  {
    id: "custom",
    on: { host: "custom" },
    do: { forward: "none" },
    intent: "A custom domain serves a site that an admin published for everyone: on as nobody, whatever the request carries.",
    req: ["R14"],
    sure: "sure",
  },
  {
    id: "other.none",
    on: { host: "other" },
    do: { status: 404 },
    intent:
      "Any other host name: there is nothing here, also where anyone may come in. A deployment knows its hosts; a name it does not know is somebody's mistake or a probe, and Erga should not answer under it.",
    req: ["R1", "R5"],
    sure: "judgment",
  },
]);

// ---- 9. What is left: an address of the gate's own that is not there.
const LAST = [
  {
    id: "accept.none",
    on: { host: "accept" },
    do: { status: 404 },
    intent: "The accept host has nothing else. It serves no document, so no document's script can read a ticket from its address.",
    req: ["R9", "R10"],
    sure: "sure",
  },
  {
    id: "edge.none",
    on: { route: OWN },
    do: { status: 404 },
    intent:
      "No other address of the gate's own exists in this deployment (behind Access there is no sign-in of the gate's; with documents on the shell's site there is no hand-off). It never goes on to Erga.",
    req: ["R5"],
    sure: "sure",
  },
] as const satisfies readonly Rule[];

export const GROUPS = { FIRST, APP, ACCESS: [...ACCESS, ...ACCESS_IN], SIGN_IN, DOCUMENT, AGENT, SIGN_OUT, ELSEWHERE, LAST };
export const GROUP_TITLES: Record<keyof typeof GROUPS, string> = {
  FIRST: "Before anything else",
  APP: "Erga's app, where the gate signs people in",
  ACCESS: "Erga's app behind Cloudflare Access",
  SIGN_IN: "Signing in",
  DOCUMENT: "Opening a document",
  AGENT: "An agent's app gets a token",
  SIGN_OUT: "Signing out",
  ELSEWHERE: "Other hosts",
  LAST: "What is left",
};
export const GATE: readonly Rule[] = [
  ...FIRST,
  ...APP,
  ...ACCESS,
  ...ACCESS_IN,
  ...SIGN_IN,
  ...DOCUMENT,
  ...AGENT,
  ...SIGN_OUT,
  ...ELSEWHERE,
  ...LAST,
];

// ---------------------------------------------------------------- signedIn(): the sign-in's end

type SignedState = Pick<Signed, "signing" | "denied">;
type SignedEvent = Pick<Signed, "identity">;

export const SIGNED: readonly Rule<SignedState, SignedEvent>[] = [
  {
    id: "signed.removed",
    for: { idp: "oidc" },
    at: { signing: true, denied: true },
    on: { identity: "good" },
    to: { ends: ["sign-in"] },
    do: { status: 403 },
    intent:
      "The provider knows the person, and an admin removed them from Erga: no cookie, and a page that says so. Sending them on would start the sign-in again.",
    req: ["R4", "R8"],
    sure: "sure",
  },
  {
    id: "signed.in",
    for: { idp: "oidc" },
    at: { signing: true },
    on: { identity: "good" },
    to: { sets: ["shell", "member"], ends: ["sign-in", "out"] },
    do: { status: 302, goes: "return" },
    intent:
      "The platform traded the code, on the request that proved this browser started the sign-in: set the shell cookie (who they are) and the member cookie, end the state, and go where they were going.",
    req: ["R7"],
    sure: "sure",
  },
  {
    id: "signed.other",
    for: { idp: "oidc" },
    at: { signing: true },
    to: { ends: ["sign-in"] },
    do: { status: 400 },
    intent:
      "The identity is another provider's than this sign-in started with, or it names nobody: no cookie, and this sign-in is over (its state is used once).",
    req: ["R7"],
    sure: "likely",
  },
  {
    id: "signed.expired",
    for: { idp: "oidc" },
    do: { status: 400 },
    intent: "The request no longer proves a sign-in (no state, another state): no cookie.",
    req: ["R7"],
    sure: "sure",
  },
  {
    id: "signed.access",
    do: { status: 400 },
    intent: "Behind Access there is no sign-in of the gate's to end.",
    req: ["R12"],
    sure: "sure",
  },
];

// ---------------------------------------------------------------- after(): what Erga's answer asks

type AfterState = Pick<After, "who" | "denied">;
type AfterEvent = Pick<After, "host" | "ask" | "method" | "authorize" | "ended" | "grant" | "end" | "from">;

export const AFTER: readonly Rule<AfterState, AfterEvent>[] = [
  {
    id: "after.off-shell",
    on: { host: "other" },
    intent: "Only an answer on the shell may ask the gate for anything.",
    req: ["R9"],
    sure: "sure",
  },
  {
    id: "after.nothing",
    on: { ask: "none" },
    intent: "Erga asked for nothing: its answer passes as it is.",
    req: ["R5"],
    sure: "sure",
  },
  {
    id: "after.out.access",
    for: { idp: "access" },
    on: { ask: "out" },
    to: { ends: ["shell", "member", "sign-in"] },
    intent: "Sign-out behind Access: the gate's cookies end. Anyone may ask: it only takes access away.",
    req: ["R13"],
    sure: "likely",
  },
  {
    id: "after.out",
    on: { ask: "out" },
    to: { sets: ["out"], ends: ["shell", "member", "sign-in"] },
    intent:
      "Sign-out: the shell's cookies end, a sign-in that was under way too, and the browser keeps a mark that it signed out (it names nobody): the next sign-in asks the provider which account. Anyone may ask: it only takes access away.",
    req: ["R13"],
    sure: "likely",
  },
  {
    id: "after.end",
    for: { open: false, idp: "oidc" },
    on: { ask: "end", method: "GET", ended: true },
    do: { status: 302, goes: "out" },
    intent:
      "The sign-out's tab comes to the page where a sign-out ends, and Erga's answer asks for the provider's own sign-out: on to it (the one provider publishes one), which sends the tab back to the page. Erga knows when; only the gate knows the address.",
    req: ["R13"],
    sure: "likely",
  },
  {
    id: "after.end.none",
    on: { ask: "end" },
    intent:
      "No provider's sign-out to go to (several providers, or Access, whose own sign-out the gate sends the tab to), or not that page: Erga's answer passes as it is.",
    req: ["R13"],
    sure: "sure",
  },
  {
    id: "after.not-a-person",
    at: { who: ["none", "agent"] },
    intent: "Every row below makes a credential, so it needs a signed-in person in a browser. An agent never makes a token.",
    req: ["R11"],
    sure: "sure",
  },
  {
    id: "after.removed",
    at: { denied: true },
    intent: "A person whom an admin removed makes no credential.",
    req: ["R4"],
    sure: "likely",
  },
  {
    id: "after.access",
    for: { idp: "access" },
    intent: "Behind Access the gate signs no code and no token: Access gives an app its token.",
    req: ["R12"],
    sure: "sure",
  },
  {
    id: "after.not-a-post",
    on: { method: "GET" },
    intent: "And only in answer to a POST: the person sent a form.",
    req: ["R11", "R15"],
    sure: "sure",
  },
  {
    id: "after.elsewhere",
    on: { from: ELSEWHERE_FROM },
    intent:
      "And only for a form that the shell's own page sent: a credential is never made for another origin's request, whatever Erga's route checked.",
    req: ["R9", "R11"],
    sure: "judgment",
  },
  {
    id: "after.deny",
    on: { ask: "deny", authorize: true },
    do: { status: 302, goes: "client", says: "access_denied" },
    intent: "The person refused the agent on the approval page: back to the app with access_denied.",
    req: ["R11"],
    sure: "sure",
  },
  {
    id: "after.code",
    on: { ask: "code", authorize: true, grant: true },
    to: { sends: ["code"] },
    do: { status: 302, goes: "client" },
    intent:
      "The person approved the agent: a 60-second code, bound to the app's client, its redirect and its PKCE challenge, and back to the app with it.",
    req: ["R11"],
    sure: "sure",
  },
  {
    id: "after.token",
    on: { ask: "token", grant: true, end: true },
    to: { sends: ["token"] },
    intent: "The person made a token on the settings page, to paste into an agent: sign it and give it in a header.",
    req: ["R11"],
    sure: "sure",
  },
  {
    id: "after.refused",
    intent: "Anything else that Erga's answer asks: nothing.",
    req: ["R11"],
    sure: "sure",
  },
];

export const LISTS = { GATE, SIGNED, AFTER } as const;
/** What a row gives, in the shared words. */
export const givesOf = (row: { to?: Change; do?: Does }): Gives => ({
  ...row.do,
  ...(row.to?.sets && { sets: [...row.to.sets] }),
  ...(row.to?.ends && { ends: [...row.to.ends] }),
  ...(row.to?.sends && { sends: [...row.to.sends] }),
});
