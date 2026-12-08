// The bugs that the model's suite finds in the gate on main, and the eight reports' findings against them. A bug
// that a fix closed moves to FIXED.
//
// A bug names the checks that show it (`by`). A check is general (conform.ts, properties.ts, attackers.ts, parity.ts,
// journeys.ts): none was written for a bug. bugs.test.ts has one test for each bug, which fails while the bug is there;
// model.test.ts holds this list to what the suite sees, both ways.
//
//   by    "conform:<row>"              main differs from the table at the row
//         "pages:unframed"             a page of the gate's own has no word on who may frame it
//         "<kind>:<id>"                the check fails
//         "<kind>:<id>~<text>"         and one of its failed cases has the text in its name

export type Severity = "high" | "medium" | "low" | "nit" | "question";
export const AGENTS = ["opus-1", "opus-2", "opus-3", "opus-4", "neon-1", "neon-2", "neon-3", "neon-4"] as const;
export type Agent = (typeof AGENTS)[number];

export interface Bug {
  id: string;
  severity: Severity;
  title: string;
  /** What is wrong, and what was observed. */
  what: string;
  /** The steps, in words. The test of this name in bugs.test.ts runs them. */
  repro: string;
  /** Where in the code. */
  where: string;
  fix: string;
  /** The reports that have it, with their own number for it. */
  found: Partial<Record<Agent, string>>;
  /** Only the model found it, or found more of it. */
  added?: string;
  by: string[];
  /** A question for Pete decides it (settled.ts, QUESTIONS). */
  question?: string;
  /** It stays, by decision: why. The suite still shows it. */
  accepted?: string;
}

export const BUGS: Bug[] = [
  {
    id: "aws-agents-404",
    severity: "low",
    title:
      "CloudFront answers 404 where the Worker goes on: the agents' paths on other hosts, unknown /.well-known/oauth- paths, and with the OAuth server off",
    what: "CloudFront gives the paths /.well-known/oauth-*, /oauth/token and /oauth/register to the agents' function on every host, and that function answers 404 when agents() has no answer. The Worker goes on to the rest of the gate: a custom domain's site (200 as nobody), a document's host, the sign-in. 1,296 of 11,398 requests differ this way.",
    repro: "On CloudFront: GET https://<custom domain>/.well-known/oauth-protected-resource: 404; the Worker: 200 as nobody.",
    where: "gate/mounts/aws/cloudfront.ts:146-148 (the function's own 404, which its comment calls intended); gate/core.ts PATTERNS",
    fix: "When agents() gives null, let the function fall through to pass() as the Worker's gate() does.",
    found: { "neon-1": "F5", "neon-2": "CF-8", "neon-3": "CF5", "neon-4": "F8" },
    by: [
      "parity:mounts~the agents' addresses on a host that is not the shell",
      "parity:mounts~an unknown /.well-known/oauth- path",
      "parity:mounts~no OAuth server",
    ],
    accepted:
      "Accepted on 4 December 2026 (AWS only: a published site or a document can serve no file at those three paths). The fix does not fit: with the rest of the gate in it, the agents' function is 14,152 bytes of CloudFront's 10,240. gate/core.ts says so at PATTERNS.",
  },
  {
    id: "code-twice",
    severity: "low",
    title: "An approval's code can be traded twice in its 60 seconds",
    what: "The gate keeps no state, so nothing remembers that a code was used (RFC 6749 4.1.2 says at most once). The second trade needs the code's verifier too (PKCE), so a thief of the code alone gets nothing.",
    repro: "Any OIDC deployment: POST /oauth/token with the same code and verifier twice: 200 both times.",
    where: "gate/core.ts: token()",
    fix: "Accept it (PKCE covers the threat) and say so in the code, or have Erga's grant remember the exchange (the token already carries `x`) and refuse the second.",
    found: { "opus-2": "nit", "opus-3": "Q5" },
    by: ["property:codes~a code, a second time"],
    accepted:
      "It stays (4 December 2026). The gate keeps no state, so its token endpoint can't refuse a code's second trade. Erga does what RFC 6749 4.1.2 asks next: a grant is one exchange's, and a token of the code's second exchange is refused and ends the grant for both (server/identity/grants.ts; tests/unit/server/agent-grants.test.ts). gate/agents.ts says so at token().",
  },
  {
    id: "client-id",
    severity: "question",
    title: "The approval page opens for a client ID that the gate never gave out",
    what: "Registration keeps nothing, so /oauth/authorize takes any client ID and shows the name it carries. The redirect must still be one the gate allows (this computer's addresses, or the allowed callbacks), so the code goes nowhere else.",
    repro: "Any OIDC deployment: as a person, open /oauth/authorize?client_id=Claude-Code.never1&<the rest>: the approval page opens.",
    where: "gate/core.ts: register(), asked(), clientLabel()",
    fix: "Leave it, and say so in the code: anyone may register any name, so a signed client ID would prove no more. The redirect's rule is what protects the code.",
    found: { "neon-1": "F10", "neon-2": "Q5", "neon-3": "CF8" },
    by: ["attacker:client.unregistered"],
    question: "client-id",
    accepted:
      'It stays, by decision 6 (4 December 2026). gate/agents.ts says at register() that the name is the app\'s own claim, and the approval pages say "An app that calls itself <name>".',
  },
];

/** A finding of a report that is no bug, with the reason; or that today's merges changed. */
/**
 * A bug that a fix closed. It left BUGS, its rows left DIFFERENCES (conform.ts), and the checks that showed it hold
 * now: model.test.ts fails if one of them breaks again. Its regression test is in tests/unit/gate/.
 */
export interface Fixed extends Pick<Bug, "id" | "severity" | "title" | "found" | "by"> {
  /** What the fix does, and the branch that has it. */
  how: string;
  branch: string;
}

export const FIXED: Fixed[] = [
  {
    id: "removal-documents",
    severity: "high",
    title: "A removed person's browser still passes the gate to the documents",
    how: "The member cookie and the ticket name their person; the documents' hosts, the vouch and the accept ask the deny list, and end the cookie. Behind a gate in front, Erga refuses a removed member.",
    branch: "gate-fix-removal",
    found: {
      "opus-1": "F1",
      "opus-2": "F1",
      "opus-3": "F2",
      "opus-4": "F1",
      "neon-1": "F1",
      "neon-2": "CF-1",
      "neon-3": "CF1",
      "neon-4": "F1",
    },
    by: [
      "conform:doc.removed",
      "conform:doc.removed.open",
      "conform:vouch.removed",
      "conform:accept.removed",
      "property:removal.fed",
      "property:removal",
    ],
  },
  {
    id: "removal-list",
    severity: "medium",
    title: "The gate's deny list is never fed: the Worker has none, and nothing writes CloudFront's",
    how: "Inside Erga with the organization's sign-in, the gate's port asks Erga's directory (server/identity/mount.ts). A gate in front has no list: it names the member, and Erga refuses a removed one.",
    branch: "gate-fix-removal",
    found: { "opus-1": "F2", "opus-3": "F10", "neon-1": "F1", "neon-3": "CF5", "neon-4": "F9" },
    by: ["property:removal.list"],
  },
  {
    id: "removal-sign-in",
    severity: "medium",
    title: "A removed person can sign in again, and the gate still signs their approvals",
    how: "signedIn() answers a removed person a 403 that says so and sets no cookie; after() signs nothing for them.",
    branch: "gate-fix-removal",
    found: {
      "opus-1": "F1",
      "opus-2": "F1",
      "opus-3": "F2",
      "opus-4": "F1",
      "neon-1": "F1",
      "neon-2": "CF-1",
      "neon-3": "CF1",
      "neon-4": "F2, F9",
    },
    by: ["conform:signed.removed", "conform:after.removed", "property:removal.fed~sso-oidc-cross"],
  },
  {
    id: "removal-cookies",
    severity: "low",
    title: "A refused removed person keeps their cookies",
    how: "The refusal of a removed person ends the shell cookie and the member cookie (behind Access, the member cookie).",
    branch: "gate-fix-removal",
    found: { "opus-2": "F6", "opus-3": "F7", "neon-1": "F1", "neon-4": "F9" },
    by: ["conform:person.removed", "conform:access.removed", "property:removal.cookies"],
  },
  {
    id: "aws-lambda-throws",
    severity: "medium",
    title: "CloudFront: a registration whose JSON has a line break crashes the Lambda",
    how: "The Lambda sends the body in base64url, and the agents' function reads it so: a line break is no part of a header's value any more.",
    branch: "gate-fix-cloudfront",
    found: { "neon-2": "CF-4" },
    by: ["parity:mounts~the Lambda throws"],
  },
  {
    id: "aws-body-kinds",
    severity: "medium",
    title: "CloudFront takes bodies that the Worker refuses: any content type, more than 8 KB, and the client's own x-erga-form",
    how: "The Lambda reads a body by the rule that the Worker has (the core's `formOf`: a form or JSON, 8 KB at most). The agents' function reads a body only with a pass that it signed and gave the Lambda, so a client's own x-erga-form is nothing; and both mounts drop every header of the gate's own (GATE_HEADERS).",
    branch: "gate-fix-cloudfront",
    found: { "neon-1": "F5", "neon-2": "CF-4", "neon-3": "CF5", "neon-4": "F4" },
    by: ["parity:mounts~a body's kind", "property:erga-hears~CloudFront"],
  },
  {
    id: "aws-member-again",
    severity: "low",
    title: "CloudFront sets the member cookie again on every page of a signed-in person",
    how: "The request function says on the sealed wire whether the page needs a member cookie (`m`), and the response function sets one only then.",
    branch: "gate-fix-cloudfront",
    found: { "opus-3": "F9", "opus-4": "note", "neon-1": "F4", "neon-2": "CF-5", "neon-4": "F5" },
    by: ["parity:mounts~the member cookie, set again on each page"],
  },
  {
    id: "aws-failed-sign-in-200",
    severity: "low",
    title: "CloudFront answers a sign-in whose code the provider refuses with 200",
    how: "The Lambda answers a refused code with 400, and another path with 404.",
    branch: "gate-fix-cloudfront",
    found: { "opus-1": "F9", "opus-2": "nit 2", "opus-3": "F9", "opus-4": "F4", "neon-2": "CF-7" },
    by: ["parity:mounts~a failed sign-in's answer"],
  },
  {
    id: "header-hygiene",
    severity: "nit",
    title: "Headers under the gate's own names reach Erga as the client wrote them",
    how: "One list of the gate's header names (core.ts, GATE_HEADERS), which both mounts drop from each request that goes on.",
    branch: "gate-fix-cloudfront",
    found: { "opus-2": "nit 1" },
    by: ["property:erga-hears"],
  },
  {
    id: "ticket-replay",
    severity: "medium",
    title: "A document's script makes a hand-off's ticket open again and again, and binds it to a nonce it knows",
    how: "The nonce is a value that the gate signed (kind n, 120 seconds), and accept() takes a ticket only with a nonce cookie that opens as one: a nonce that a script chose opens nothing, and the mark that takes the gate's own nonce's place ends the ticket's one use. Left open: a document's script can still plant a nonce that the gate made in its author's browser; it opens only if the accept address leaks.",
    branch: "gate-fix-hand-off",
    found: { "neon-1": "F2", "neon-2": "CF-3", "neon-3": "CF3", "neon-4": "F3" },
    by: ["property:ticket.once"],
  },
  {
    id: "framed-elsewhere",
    severity: "medium",
    title: "Any site can put a document in a frame of a signed-in member's browser, and the hand-off ends there",
    how: "The shell's copy of the member cookie is Partitioned, under a new name (__Host-vouch; __Host-member counts no more): a frame in another site's tab does not send it. Every page of the gate's own says `frame-ancestors` with the shell's origin.",
    branch: "gate-fix-hand-off",
    found: { "opus-1": "F4", "opus-2": "F7", "neon-2": "CF-2", "neon-3": "CF4" },
    by: ["property:framed.elsewhere", "property:cookies", "pages:unframed"],
  },
  {
    id: "framed-sign-in",
    severity: "nit",
    title: "A frame with no proof is sent to the provider inside the frame",
    how: "A frame with no proof gets the 401 at a page, the vouch, the approval page and /_edge/sign-in. A tab still goes to sign in.",
    branch: "gate-fix-hand-off",
    found: { "neon-2": "CF-9" },
    by: ["conform:sign-in.framed", "conform:shell.none", "conform:vouch.none", "conform:authorize.none"],
  },
  {
    id: "origin",
    severity: "question",
    title: "The gate does not read who sent a request: a document's script reaches Erga as the person (same-site deployments)",
    how: "pass() answers 403 to a person's request that changes something when Sec-Fetch-Site (or, with none, the Origin) says that a page of another origin sent it, and after() signs nothing for one. An agent's token and the device sign-in's two addresses are not touched. Erga's own checks stay.",
    branch: "gate-fix-hand-off",
    found: { "opus-1": "F6", "opus-3": "F1", "opus-4": "Q1", "neon-1": "F6", "neon-2": "Q4" },
    by: ["conform:person.elsewhere", "conform:access.elsewhere", "conform:after.elsewhere", "attacker:doc.post.gate-alone"],
  },
  {
    id: "provider-no-loop",
    severity: "medium",
    title: "Members only, one provider: when the provider says no, the browser goes round until it gives up",
    how: "With one provider, callback() answers the provider's no with a page (403) that says so and names the address to try again, and ends the state. With several, the browser goes back to Erga's page of them, as before.",
    branch: "gate-fix-sign-in",
    found: { "opus-1": "F3", "opus-2": "F2", "opus-3": "F3", "opus-4": "F3", "neon-1": "F3", "neon-2": "CF-6", "neon-3": "CF2" },
    by: ["conform:callback.refused", "journey:provider-no"],
  },
  {
    id: "cold-link-access",
    severity: "medium",
    title: "Behind Access, documents on another site: a document's link in a browser that has not opened the app is a dead end",
    how: "vouch() sends a tab with no member cookie to the sign-in's address with the document's address to come back to. Behind Access that address is not open: Access signs the person in, and the gate (accessIn) sets the member cookie and sends the tab back to the document.",
    branch: "gate-fix-sign-in",
    found: { "opus-2": "F4", "opus-3": "F4", "opus-4": "F5" },
    by: ["conform:vouch.sign-in", "journey:cold-doc-link~sso-access-cross", "parity:sign-ins~cold-doc-link"],
  },
  {
    id: "cold-link-same-site",
    severity: "low",
    title: "Documents on the shell's site: a document's link in a browser that is not signed in gets a bare 401",
    how: "content() sends a tab's page with no member cookie to the shell's sign-in with the document's address to come back to (checked as the vouch's `back` is: nextOf). A frame and a script's request still get the 401.",
    branch: "gate-fix-sign-in",
    found: { "opus-2": "F4", "opus-3": "Q3", "opus-4": "F6", "neon-1": "Q4", "neon-4": "Q2" },
    by: ["conform:doc.near.sign-in", "journey:cold-doc-link~-same"],
  },
  {
    id: "slow-sign-in",
    severity: "low",
    title: 'A sign-in that takes more than two minutes on the way to a document ends at "This browser can\'t open documents"',
    how: "The vouch sends a tab to sign in with the document's address as the return, not its own: after the sign-in the hand-off starts again with a new nonce.",
    branch: "gate-fix-sign-in",
    found: { "opus-3": "F5", "opus-4": "F2" },
    by: ["journey:slow-sign-in"],
  },
  {
    id: "two-tabs",
    severity: "low",
    title: 'Two tabs that sign in at once: the first to come back gets "This sign-in expired"',
    how: "A second sign-in joins the one under way: signIn() keeps the state and the PKCE secret of the browser's state cookie (same provider), so each tab's callback finds its state. A callback that proves no sign-in, in a browser that is signed in, goes on to the site; in any other it is the 400, as before.",
    branch: "gate-fix-sign-in",
    found: { "opus-2": "R32" },
    by: ["journey:two-tabs"],
  },
  {
    id: "stale-sign-in-cookie",
    severity: "low",
    title: "A sign-in that fails, and a sign-out, leave the sign-in's state cookie",
    how: "The state cookie ends in every answer that ends a sign-in: signedIn() for an identity that is not the sign-in's, the mounts' answer to a failed exchange (the Worker, and CloudFront's response function), and after(\"out\").",
    branch: "gate-fix-sign-in",
    found: { "opus-1": "F9", "opus-4": "F4", "neon-1": "F7", "neon-2": "CF-7", "neon-3": "CF7", "neon-4": "F10, F12" },
    by: ["conform:signed.other", "conform:after.out", "journey:provider-fails", "property:sign-out~oidc-same"],
  },
  {
    id: "sign-in-twice",
    severity: "nit",
    title: "A sign-in whose return address is /_edge/sign-in signs in twice",
    how: "A `next` under /_edge/ is read as / (local(), gate/http.ts).",
    branch: "gate-fix-sign-in",
    found: { "neon-1": "F3" },
    by: ["journey:next-own"],
  },
  {
    id: "sign-out-partition",
    severity: "low",
    title: "Sign-out leaves the documents' cookie that a tab's hand-off set",
    how: "Members only: after its frame, the sign-out page's tab goes to the accept host's sign-out at the top level, which ends the cookies kept under the documents' own site, and on to the page where a sign-out ends.",
    branch: "gate-fix-sign-out",
    found: { "neon-2": "Q6" },
    by: ["property:sign-out~-cross"],
  },
  {
    id: "sign-out-back-in",
    severity: "question",
    title: "A sign-out under the gate's own sign-in signs the person straight back in",
    how: "Decided (the question `sign-out`): a sign-out ends on Erga's page \"You signed out\", which the gate lets through with no proof. Where the one provider publishes an end_session_endpoint the tab goes by it; behind Access, by Access's own sign-out. The next sign-in in that browser sends prompt=select_account.",
    branch: "gate-fix-sign-out",
    found: { "opus-2": "F3" },
    by: ["journey:sign-out-stays"],
  },
  {
    id: "unknown-host",
    severity: "question",
    title: "An open deployment passes any Host on to Erga",
    how: "Decided (the question `hosts`): a host that is not the shell's, a document's, the accept host's or a custom domain's is a 404 in every deployment. Erga's own Worker names the deploy's app host as the shell where anyone may come in too (server/identity/caller.ts), so its workers.dev address is a 404 where the app has a domain.",
    branch: "gate-fix-hosts",
    found: { "opus-2": "F5", "opus-3": "F8", "neon-1": "Q7", "neon-2": "Q3", "neon-3": "CF9" },
    by: ["conform:other.none", "attacker:client.host"],
  },
  {
    id: "claims",
    severity: "low",
    title: "A proof that is not valid yet is taken, and an ID token for several audiences needs no authorized party",
    how: "oidcExchange() and accessOf() refuse a token whose nbf is more than a minute ahead; oidcExchange() refuses an ID token for several audiences unless azp is this client, and one whose azp is another client.",
    branch: "gate-fix-small",
    found: { "neon-1": "F7", "neon-2": "CF-10", "neon-3": "CF7", "neon-4": "F10" },
    by: ["property:claims"],
  },
  {
    id: "agent-on-approval",
    severity: "low",
    title: "An agent's token on the approval pages is passed on, or sent to sign in",
    how: "pass() answers 403 to an agent's token on /oauth/authorize, /oauth/device and /oauth/device/done.",
    branch: "gate-fix-small",
    found: { "opus-1": "F5", "opus-2": "note", "neon-1": "F8", "neon-2": "CF-9", "neon-3": "CF6", "neon-4": "F12" },
    by: ["conform:approval.agent", "attacker:agent.approves"],
  },
  {
    id: "methods",
    severity: "nit",
    title: "Methods: the metadata answers POST and DELETE with 200, /oauth/authorize takes PUT and DELETE, HEAD /api/health is refused",
    how: "metadata() answers 405 to all but GET, HEAD and OPTIONS; /oauth/authorize answers 405 to all but GET, HEAD and POST; the health report passes for HEAD as for GET.",
    branch: "gate-fix-small",
    found: { "neon-1": "F8", "neon-2": "CF-10", "neon-3": "CF8", "neon-4": "F11" },
    by: ["conform:metadata.method", "conform:authorize.method", "conform:health"],
  },
  {
    id: "issuer-param",
    severity: "nit",
    title: "No issuer in the callbacks (RFC 9207)",
    how: "The approval's answer to the app carries `iss` (the code's and the refusal's), and the metadata says so. A callback's `iss` goes on to the trade: oidcExchange() trades nothing for another issuer's name, and Erga trades nothing for another name than Google's in Google's callback. GitHub publishes no issuer's name, so its callback's `iss` is not read.",
    branch: "gate-fix-small",
    found: { "neon-2": "CF-10", "neon-3": "CF8", "neon-4": "F10, F11" },
    by: ["property:issuer", "property:codes~names its issuer"],
  },
];

export interface Verdict {
  agents: Partial<Record<Agent, string>>;
  title: string;
  verdict: "not a bug" | "by design" | "not on main" | "changed by today's merges";
  why: string;
}
export const VERDICTS: Verdict[] = [
  {
    agents: { "opus-3": "F1" },
    title: '"server/api.ts has no Origin check" (the high half of opus-3\'s F1)',
    verdict: "not on main",
    why: "server/api.ts:156 refuses a person's call whose Origin is not the server's own, since 4998c966 (October). The attackers' move doc.post is defended in all 10 deployments. What is left is the question `origin`.",
  },
  {
    agents: { "opus-1": "F5", "neon-3": "CF6" },
    title: "An agent's token on /oauth/authorize: the gate's sign-in and Access answer differently (302 and 401)",
    verdict: "changed by today's merges",
    why: "f116a107: behind Access the gate's own tokens count for nothing, and its OAuth server is off. A bearer token of Erga's there is ignored, so the two no longer have this case in common. The OIDC half is the bug `agent-on-approval`.",
  },
  {
    agents: { "neon-1": "F9", "neon-3": "CF9", "neon-4": "F6" },
    title: "A document's script can end the member cookie (GET accept/_edge/sign-out)",
    verdict: "not a bug",
    why: "It only takes access away, and the app's next frame runs the hand-off again. 7 of 9 tables answer as main does. A proof here would need a value that the frame can't carry.",
  },
  {
    agents: { "opus-1": "F8" },
    title: "An agent's request to sign out ends cookies",
    verdict: "not a bug",
    why: "The Set-Cookie goes to the agent's own client, which holds no cookie of a browser. 9 of 9 tables give after.out to any caller.",
  },
  {
    agents: { "opus-1": "F7" },
    title: "The device flow's start and poll refuse a bearer token that does not open",
    verdict: "by design",
    why: "A credential that does not open is refused wherever it is shown (R3; RFC 6750 3.1). 8 of 9 tables say so; opus-1's own table was the one against.",
  },
  {
    agents: { "opus-1": "F10" },
    title: "A document's host passes the shell's paths on as a member",
    verdict: "by design",
    why: "The gate reads no path on a document's host: every path there is the document's, and Erga routes by host. 7 of 9 tables forward.",
  },
  {
    agents: { "opus-1": "F11" },
    title: "With no health path set, /api/health is a path like any other",
    verdict: "by design",
    why: "A deployment that names no health path has none at the gate (CloudFront's: the machine asks itself).",
  },
  {
    agents: { "opus-4": "N1" },
    title: "The vouch makes a ticket for a request that is not a page",
    verdict: "not a bug",
    why: "The ticket is in the answer's body, which another origin's script can't read (no CORS header), and it is bound to the nonce. 6 of 9 tables do not read `page` here.",
  },
  {
    agents: { "neon-3": "CF3", "neon-4": "F7" },
    title: "The ticket does not bind `back`",
    verdict: "not a bug",
    why: "accept() checks that `back` is a document's address, and the member cookie it sets is for every document, so another `back` gets nothing more.",
  },
  {
    agents: { "neon-1": "F7", "neon-3": "CF7", "neon-4": "F10" },
    title: "No OIDC nonce in the sign-in",
    verdict: "not a bug",
    why: "The sign-in is the code flow with PKCE and a state bound to the browser, which is what RFC 9700 2.1.1 asks for; the nonce is the other way to the same end.",
  },
  {
    agents: { "neon-1": "F5", "neon-3": "CF5", "neon-4": "F11" },
    title: 'CloudFront\'s response function says "Found" beside a 400, and parses the identity with no guard',
    verdict: "not a bug",
    why: "The reason phrase does not exist in HTTP/2 and 3, which CloudFront speaks to viewers. The identity header is dropped from every viewer request and written only by the Lambda.",
  },
  {
    agents: { "neon-3": "CF9" },
    title: "onContent() takes a host that starts with a dot",
    verdict: "not a bug",
    why: "No such name resolves, and the ticket goes to the accept host in any case.",
  },
  {
    agents: { "neon-1": "F8" },
    title: "The gate's own addresses answer other methods with 404, not 405",
    verdict: "by design",
    why: "For another method the address is not there. 6 of 9 tables say 404, and the three others do not read the method.",
  },
  {
    agents: { "opus-2": "note", "opus-3": "note", "opus-4": "note" },
    title: "CloudFront's gate has no health path",
    verdict: "by design",
    why: "The machine asks its own server (deploy/hosts/aws/machine.ts), so nothing public needs to pass.",
  },
  {
    agents: { "neon-3": "Q6" },
    title: "The public files are open behind a members-only gate",
    verdict: "changed by today's merges",
    why: "Fixed: behind a members-only gate, /llms.txt and /bridge/* require sign-in; gated deployments serve the bridge installer from public GitHub Releases.",
  },
];

/** Every numbered finding of each report. Each is in a bug's `found` or in a verdict (model.test.ts). */
const numbered = (prefix: string, from: number, to: number, skip: number[] = []) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i)
    .filter((n) => !skip.includes(n))
    .map((n) => `${prefix}${n}`);
export const REPORTED: Record<Agent, string[]> = {
  "opus-1": numbered("F", 1, 11),
  "opus-2": [...numbered("F", 1, 7), "R32"],
  // Its F6 is its own question 3.
  "opus-3": numbered("F", 1, 10, [6]),
  "opus-4": [...numbered("F", 1, 6), "N1"],
  "neon-1": numbered("F", 1, 10),
  "neon-2": numbered("CF-", 1, 10),
  "neon-3": numbered("CF", 1, 9),
  "neon-4": numbered("F", 1, 12),
};
/** The findings of a report that the list accounts for. */
export const accounted = (agent: Agent): Set<string> =>
  new Set(
    [...BUGS.map((b) => b.found[agent]), ...FIXED.map((b) => b.found[agent]), ...VERDICTS.map((v) => v.agents[agent])].flatMap((x) =>
      x ? x.split(", ") : []
    )
  );

/** A `by` entry, in parts. */
export const partsOf = (by: string) => {
  const [head, text] = by.split("~");
  const at = head.indexOf(":");
  return { kind: head.slice(0, at), id: head.slice(at + 1), text };
};
