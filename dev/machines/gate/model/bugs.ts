// The bugs that the model's suite finds in the gate on main. A bug that a fix closed moves to FIXED. The eight reports
// and nine designs that the model was made from, and what looked like a bug and is none, are in git's history, before
// this folder's inputs/ went (22 December 2026).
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
  by: string[];
  /** A question for Pete decides it (settled.ts, QUESTIONS). */
  question?: string;
  /** It stays, by decision: why. The suite still shows it. */
  accepted?: string;
}

export const BUGS: Bug[] = [
  {
    id: "code-twice",
    severity: "low",
    title: "An approval's code can be traded twice in its 60 seconds",
    what: "The gate keeps no state, so nothing remembers that a code was used (RFC 6749 4.1.2 says at most once). The second trade needs the code's verifier too (PKCE), so a thief of the code alone gets nothing.",
    repro: "Any OIDC deployment: POST /oauth/token with the same code and verifier twice: 200 both times.",
    where: "gate/core.ts: token()",
    fix: "Accept it (PKCE covers the threat) and say so in the code, or have Erga's grant remember the exchange (the token already carries `x`) and refuse the second.",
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
    by: ["attacker:client.unregistered"],
    question: "client-id",
    accepted:
      'It stays, by decision 6 (4 December 2026). gate/agents.ts says at register() that the name is the app\'s own claim, and the approval pages say "An app that calls itself <name>".',
  },
];

/**
 * A bug that a fix closed. It left BUGS, its rows left DIFFERENCES (conform.ts), and the checks that showed it hold
 * now: model.test.ts fails if one of them breaks again. Its regression test is in tests/unit/gate/.
 */
export interface Fixed extends Pick<Bug, "id" | "severity" | "title" | "by"> {
  /** What the fix does, and the branch that has it. */
  how: string;
  branch: string;
}

export const FIXED: Fixed[] = [
  {
    id: "removal-documents",
    severity: "high",
    title: "A removed person's browser still passes the gate to the documents",
    how: "Documents' hosts hold no credential, and every document request goes over the shell, where Erga's server decides. Since Pete's decision of 8 December 2026 there is no Remove, and the gate keeps no deny list: the sign-in decides who comes in.",
    branch: "remove-sessions",
    by: ["property:sessions-end"],
  },
  {
    id: "removal-cookies",
    severity: "low",
    title: "A refused removed person keeps their cookies",
    how: "No person is refused as removed (there is no Remove). The page of a browser whose sign-in the person's own sign-out ended is sent to end the shell cookie (behind Access: by Access's own sign-out, and back), and no cookie from before is left.",
    branch: "remove-sessions",
    by: ["property:sessions-end.cookies"],
  },
  {
    id: "aws-lambda-throws",
    severity: "medium",
    title: "CloudFront: a registration whose JSON has a line break crashes the Lambda",
    how: "The Lambda sends the body in base64url, and the agents' function reads it so: a line break is no part of a header's value any more.",
    branch: "gate-fix-cloudfront",
    by: ["parity:mounts~the Lambda throws"],
  },
  {
    id: "aws-body-kinds",
    severity: "medium",
    title: "CloudFront takes bodies that the Worker refuses: any content type, more than 8 KB, and the client's own x-erga-form",
    how: "The Lambda reads a body by the rule that the Worker has (the core's `formOf`: a form or JSON, 8 KB at most). The agents' function reads a body only with a pass that it signed and gave the Lambda, so a client's own x-erga-form is nothing; and both mounts drop every header of the gate's own (GATE_HEADERS).",
    branch: "gate-fix-cloudfront",
    by: ["parity:mounts~a body's kind", "property:erga-hears~CloudFront"],
  },
  {
    id: "aws-failed-sign-in-200",
    severity: "low",
    title: "CloudFront answers a sign-in whose code the provider refuses with 200",
    how: "The Lambda answers a refused code with 400, and another path with 404.",
    branch: "gate-fix-cloudfront",
    by: ["parity:mounts~a failed sign-in's answer"],
  },
  {
    id: "header-hygiene",
    severity: "nit",
    title: "Headers under the gate's own names reach Erga as the client wrote them",
    how: "One list of the gate's header names (core.ts, GATE_HEADERS), which both mounts drop from each request that goes on.",
    branch: "gate-fix-cloudfront",
    by: ["property:erga-hears"],
  },
  {
    id: "framed-elsewhere",
    severity: "medium",
    title: "Any site can put a document in a frame of a signed-in member's browser, and the hand-off ends there",
    how: "Parent-fetch frames removed frame cookies and the hand-off entirely; document hosts hold zero credentials.",
    branch: "impl-frames",
    by: ["property:framed.elsewhere", "property:cookies", "pages:unframed"],
  },
  {
    id: "framed-sign-in",
    severity: "nit",
    title: "A frame with no proof is sent to the provider inside the frame",
    how: "A frame with no proof gets the 401 at a page, the approval page and /_edge/sign-in. A tab still goes to sign in.",
    branch: "gate-fix-hand-off",
    by: ["conform:sign-in.framed", "conform:shell.none", "conform:authorize.none"],
  },
  {
    id: "origin",
    severity: "question",
    title: "The gate does not read who sent a request: a document's script reaches Erga as the person (same-site deployments)",
    how: "pass() answers 403 to a person's request that changes something when Sec-Fetch-Site (or, with none, the Origin) says that a page of another origin sent it, and after() signs nothing for one. An agent's token is not touched. Erga's own checks stay.",
    branch: "gate-fix-hand-off",
    by: ["conform:person.elsewhere", "conform:access.elsewhere", "conform:after.elsewhere", "attacker:doc.post.gate-alone"],
  },
  {
    id: "provider-no-loop",
    severity: "medium",
    title: "Members only, one provider: when the provider says no, the browser goes round until it gives up",
    how: "With one provider, callback() answers the provider's no with a page (403) that says so and names the address to try again, and ends the state. With several, the browser goes back to Erga's page of them, as before.",
    branch: "gate-fix-sign-in",
    by: ["conform:callback.refused", "journey:provider-no"],
  },
  {
    id: "two-tabs",
    severity: "low",
    title: 'Two tabs that sign in at once: the first to come back gets "This sign-in expired"',
    how: "A second sign-in joins the one under way: signIn() keeps the state and the PKCE secret of the browser's state cookie (same provider), so each tab's callback finds its state. A callback that proves no sign-in, in a browser that is signed in, goes on to the site; in any other it is the 400, as before.",
    branch: "gate-fix-sign-in",
    by: ["journey:two-tabs"],
  },
  {
    id: "stale-sign-in-cookie",
    severity: "low",
    title: "A sign-in that fails, and a sign-out, leave the sign-in's state cookie",
    how: "The state cookie ends in every answer that ends a sign-in: signedIn() for an identity that is not the sign-in's, the mounts' answer to a failed exchange (the Worker, and CloudFront's response function), and after(\"out\").",
    branch: "gate-fix-sign-in",
    by: ["conform:signed.other", "conform:after.out", "journey:provider-fails", "property:sign-out~oidc-same"],
  },
  {
    id: "sign-in-twice",
    severity: "nit",
    title: "A sign-in whose return address is /_edge/sign-in signs in twice",
    how: "A `next` under /_edge/ is read as / (local(), gate/http.ts).",
    branch: "gate-fix-sign-in",
    by: ["journey:next-own"],
  },
  {
    id: "sign-out-back-in",
    severity: "question",
    title: "A sign-out under the gate's own sign-in signs the person straight back in",
    how: "Decided (the question `sign-out`): a sign-out ends on Erga's page \"You signed out\", which the gate lets through with no proof. Where the one provider publishes an end_session_endpoint the tab goes by it; behind Access, by Access's own sign-out. The next sign-in in that browser sends prompt=select_account.",
    branch: "gate-fix-sign-out",
    by: ["journey:sign-out-stays"],
  },
  {
    id: "unknown-host",
    severity: "question",
    title: "An open deployment passes any Host on to Erga",
    how: "Decided (the question `hosts`): a host that is not the shell's, a document's, the accept host's or a custom domain's is a 404 in every deployment. Erga's own Worker names the deploy's app host as the shell where anyone may come in too (server/identity/caller.ts), so its workers.dev address is a 404 where the app has a domain.",
    branch: "gate-fix-hosts",
    by: ["conform:other.none", "attacker:client.host"],
  },
  {
    id: "claims",
    severity: "low",
    title: "A proof that is not valid yet is taken, and an ID token for several audiences needs no authorized party",
    how: "oidcExchange() and accessOf() refuse a token whose nbf is more than a minute ahead; oidcExchange() refuses an ID token for several audiences unless azp is this client, and one whose azp is another client.",
    branch: "gate-fix-small",
    by: ["property:claims"],
  },
  {
    id: "agent-on-approval",
    severity: "low",
    title: "An agent's token on the approval pages is passed on, or sent to sign in",
    how: "pass() answers 403 to an agent's token on /oauth/authorize and /oauth/device/done.",
    branch: "gate-fix-small",
    by: ["conform:approval.agent", "attacker:agent.approves"],
  },
  {
    id: "methods",
    severity: "nit",
    title: "Methods: the metadata answers POST and DELETE with 200, /oauth/authorize takes PUT and DELETE, HEAD /api/health is refused",
    how: "metadata() answers 405 to all but GET, HEAD and OPTIONS; /oauth/authorize answers 405 to all but GET, HEAD and POST; the health report passes for HEAD as for GET.",
    branch: "gate-fix-small",
    by: ["conform:metadata.method", "conform:authorize.method", "conform:health"],
  },
  {
    id: "issuer-param",
    severity: "nit",
    title: "No issuer in the callbacks (RFC 9207)",
    how: "The approval's answer to the app carries `iss` (the code's and the refusal's), and the metadata says so. A callback's `iss` goes on to the trade: oidcExchange() trades nothing for another issuer's name, and Erga trades nothing for another name than Google's in Google's callback. GitHub publishes no issuer's name, so its callback's `iss` is not read.",
    branch: "gate-fix-small",
    by: ["property:issuer", "property:codes~names its issuer"],
  },
];

/** A `by` entry, in parts. */
export const partsOf = (by: string) => {
  const [head, text] = by.split("~");
  const at = head.indexOf(":");
  return { kind: head.slice(0, at), id: head.slice(at + 1), text };
};
