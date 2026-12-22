// Where the gate could reasonably answer in more than one way: what the model's table says, and why.
//
// A settlement is for one region: the deployments, what the request carries, and the request. It says the answers that
// were weighed, and the reason for the table's: a requirement (table.ts, REQUIREMENTS), an RFC's section, or the threat
// model. Never "the code does this": `main` only records what the code does. (They were found by comparing nine
// designs of the table. The designs, and who gave which answer, are in git's history: bugs.ts.)

import type { Req } from "./table.ts";

export interface Settlement {
  title: string;
  /** Deployment, state, request. */
  region: string;
  /** The rows of the table that answer there. */
  rows: string[];
  /** The answers that were weighed. The first is the table's. */
  answers: string[];
  why: string;
  req: Req[];
  sure: "sure" | "likely" | "judgment";
  main: "agrees" | "differs";
  /** The bug (bugs.ts) or the question (QUESTIONS) that it became. */
  bug?: string;
  question?: string;
}

export const SETTLED: Settlement[] = [
  {
    title: "The provider says no, and there is one provider",
    region: "Members only, the gate's own sign-in; /_edge/callback with the provider's error",
    rows: ["callback.refused"],
    answers: ["a page that says so (403), and the state ends", "back to /"],
    why: "R8: every flow ends. / starts the same sign-in again, and the provider says no again.",
    req: ["R8"],
    sure: "sure",
    main: "agrees",
  },
  {
    title: "A frame with no proof",
    region: "The gate's own sign-in; the shell; a frame's page (Sec-Fetch-Dest: iframe) with no proof",
    rows: ["sign-in.framed", "shell.none", "authorize.none"],
    answers: ["401", "to the provider, as a tab"],
    why: "R8: a failure ends on a page that says what to do. A provider refuses to be framed (RFC 9700 4.16), so the redirect ends in an empty frame and leaves a state cookie.",
    req: ["R7", "R8"],
    sure: "judgment",
    main: "agrees",
    question: "frames",
  },
  {
    title: "A person's request that another origin's page sent",
    region: "Every deployment; the shell; a person's proof, a method that changes something, sent from another origin",
    rows: ["person.elsewhere", "access.elsewhere", "after.elsewhere"],
    answers: ["refuse (403)", "on as the person, at least from the deployment's own site", "on as the person"],
    why: "R9: a document is not trusted, and with documents on the shell's site its script's request carries the person's cookie. Erga checks the Origin on its routes today; the gate is the one place that every request passes, and R5 makes it the place that decides.",
    req: ["R9"],
    sure: "judgment",
    main: "agrees",
    question: "origin",
  },
  {
    title: "An agent's token on the pages where a person approves an agent",
    region: "The gate's own sign-in; /oauth/authorize, /oauth/device/done; an agent's token",
    rows: ["approval.agent"],
    answers: ["refuse (403)", "on as the agent, or to the sign-in"],
    why: "R11 and AGENTS.md rule 1: an agent never makes a token, also not with approval. To pass it on would rely on Erga's page to refuse.",
    req: ["R11"],
    sure: "likely",
    main: "agrees",
  },
  {
    title: "A host name that is not the deployment's",
    region: "Open, both sign-ins; a host that is not the shell, a document's, the accept host or a custom domain",
    rows: ["other.none"],
    answers: ["404", "on as nobody"],
    why: 'R5: Erga should hear only requests that the gate placed. Under a name that the deployment does not know, Erga would build addresses from a Host that a stranger chose. Members only it is a 404 too; "anyone may come in" (R2) is about people, not host names. Pete decided.',
    req: ["R1", "R5"],
    sure: "judgment",
    main: "agrees",
    question: "hosts",
  },
  {
    title: "Agents behind Access",
    region: "Behind Access, members only and open; an Erga bearer token, the OAuth server's addresses",
    rows: ["access.agent", "access.person", "access.none", "access.nobody", "after.access"],
    answers: ["only Access's proof counts; no OAuth server of the gate's", "Erga's tokens open, and the gate's OAuth server runs"],
    why: "R12, which Pete settled with f116a107: behind Access, Access is the only sign-in, for people and for apps.",
    req: ["R12"],
    sure: "sure",
    main: "agrees",
  },
  {
    title: "An open deployment behind Access",
    region: "Open, behind Access; the shell; no proof from Access, or a person's",
    rows: ["access.nobody", "access.person"],
    answers: [
      "with no proof, on as nobody; with Access's proof, as the person",
      "a request with no proof is refused on some paths",
      "Erga's own tokens and OAuth server answer there",
    ],
    why: "R2 and R12 together: anyone may come in as nobody, and only Access says who somebody is.",
    req: ["R2", "R12"],
    sure: "likely",
    main: "agrees",
  },
  {
    title: "A registration or an approval's request that is not whole",
    region: "The gate's own sign-in; POST /oauth/register, POST /oauth/token, /oauth/authorize",
    rows: ["register.bad", "token.body", "authorize.invalid"],
    answers: ["refuse (400); a body is read by the platform first", "201, 200, or on to Erga"],
    why: "RFC 7591 3.2.2 and RFC 6749 4.1.2.1: a request that is not valid is refused before anything is made of it.",
    req: ["R11"],
    sure: "sure",
    main: "agrees",
  },
  {
    title: "The gate's own addresses, where they are not for",
    region: "Every deployment; /_edge/... on a host or with a method that it is not for",
    rows: ["edge.method", "edge.none"],
    answers: ["404", "on to Erga, or to the sign-in"],
    why: "R5 and R9: /_edge/ is the gate's alone. If such a path reached Erga on some host, a document or a route of Erga's could stand where a browser expects the gate.",
    req: ["R5", "R9", "R15"],
    sure: "sure",
    main: "agrees",
  },
  {
    title: "The health check with something in the request",
    region: "Every deployment; the shell's health path; any proof, good or bad",
    rows: ["health"],
    answers: ["on as nobody, whatever it carries", "a bad token is refused first; a good proof goes on as its caller"],
    why: "R17: the deploy's check must pass whatever a proxy adds to it, and the report is nobody's. The code agrees for GET. HEAD is the same read with no body (RFC 9110 9.3.2), so it passes too: there the code differs.",
    req: ["R17"],
    sure: "sure",
    main: "agrees",
  },
  {
    title: "Methods that an address does not take",
    region: "The gate's own sign-in; the metadata, /oauth/authorize",
    rows: ["metadata.method", "metadata.preflight", "authorize.method", "token.preflight"],
    answers: ["405 (metadata: all but GET, HEAD, OPTIONS)", "200, or on to Erga"],
    why: "RFC 9110 15.5.6 (R15). Not OPTIONS on the metadata: a web app's preflight needs it (Fetch), so the table answers it as one: 204, with no body.",
    req: ["R15"],
    sure: "sure",
    main: "agrees",
  },
  {
    title: "A sign-in that names a provider the deployment has not",
    region: "The gate's own sign-in; /_edge/sign-in?idp=<unknown>",
    rows: ["sign-in.unknown"],
    answers: ["404", "to the provider"],
    why: "R7: there is no such sign-in.",
    req: ["R7"],
    sure: "sure",
    main: "agrees",
  },
];

export interface Question {
  id: string;
  question: string;
  recommend: string;
  why: string;
  /** What Pete decided. */
  decided?: string;
}

export const QUESTIONS: Question[] = [
  {
    id: "removal",
    question: "How fast must removal close a document that a person already has open?",
    recommend:
      "At the next request. Members only, the gate's fix does it (the member cookie names its person, and the deny list is fed). Where anyone may come in, Erga's pass for the document must end too.",
    why: "Members only, every document request passes the gate, so a gate that knows the person refuses the next one. Where anyone may come in, the gate passes the request on as nobody, and Erga's own pass decides (an hour, renewed while in use, tied to the document and not the person): a removed person keeps a document that is not public for as long as they keep it open. That part was read in the code, not run. I could not check it on a live deployment: it needs an admin's sign-in and a person to remove.",
    decided:
      "Moot since Pete's decision of 8 December 2026: there is no Remove, and the gate keeps no deny list. The sign-in decides who comes in. What still closes an open document at its next request is the person's own sign-out and a share taken away: every document request goes over the shell, where Erga's server decides, in every deployment.",
  },
  {
    id: "cold-link",
    question: "Documents on the shell's site: should a document's link in a browser that is not signed in go to the sign-in?",
    recommend: "Yes: send a tab's page to the shell's sign-in, and back.",
    why: "With documents on another site it already works so.",
    decided: "On Erga's own site, a cold document link goes to the sign-in and back, in place of a bare 401.",
  },
  {
    id: "origin",
    question: "Should the gate itself refuse a person's request that another origin's page sent?",
    recommend: "Yes, for methods that change something, by Sec-Fetch-Site and Origin. Keep Erga's own checks.",
    why: "Erga's routes check today (the suite's move is defended in all 10 deployments). One route that forgets is all it takes where documents share the shell's site (5 of 10 deployments), and the gate sees every request.",
    decided: "The gate also refuses change requests from another origin (Sec-Fetch-Site and Origin). Erga's own checks stay.",
  },
  {
    id: "hosts",
    question: "Open deployments: should a host name that the deployment does not know get a 404?",
    recommend: "Yes, as members-only deployments do.",
    why: "Nothing was got through it here; Erga builds addresses from the host it hears.",
    decided: "Open deployments answer 404 to host names they don't know.",
  },
  {
    id: "frames",
    question: "Should a frame with no proof get a 401 in place of the redirect to the provider?",
    recommend: "Yes, when someone is in that code anyway. It changes nothing a person sees today but an empty frame.",
    why: "The app's own frames are documents, which have their own rows; this is another page's frame of the app.",
    decided: "A frame with no proof gets a 401, not the redirect to the provider.",
  },
  {
    id: "client-id",
    question: "A client ID proves nothing: is that the intent?",
    recommend: "Yes. Leave it, and write it down where register() is.",
    why: "Anyone may register any name, so signing the ID would prove no more. The code goes only to this computer or to an allowed callback.",
    decided:
      'Client IDs stay as they are. A comment at register() says that the name is the app\'s claim, and the approval page says "An app that calls itself <name>".',
  },
  {
    id: "sign-out",
    question:
      "Members only, the gate's sign-in: signing out leads straight back in, because the provider still knows the browser. Is that right?",
    recommend: 'End sign-out on a page that says "You signed out" with a link to sign in, which the gate lets through with no proof.',
    why: "Today the page after sign-out is a guarded one, so the gate starts a sign-in at once. Ending the provider's own session is a larger feature (OIDC RP-initiated logout).",
    decided:
      'Sign-out really signs the person out: it ends on a "You signed out" page that the gate lets through without a sign-in. The next sign-in after a sign-out sends prompt=select_account. Where a provider publishes an end_session_endpoint, sign-out ends the session there too.',
  },
  {
    id: "open-cross",
    question:
      "Open, documents on another site: a signed-in person's document goes on as nobody (no hand-off starts), and on the shell's site as a member. Does the difference matter?",
    recommend: 'No: Erga never reads "member". Say so in the code, or stop sending "member" where anyone may come in.',
    why: 'Observed in the journeys: open same-site forwards a member, open cross-site forwards nobody. A search of server/ finds no reader of the caller kind "member".',
    decided:
      'In open deployments, the gate labels document requests "nobody" in both cases. Then (5 December 2026) the label "member" went: a caller is nobody, a person or an agent. Where only members come in, a document\'s request goes on as the person whom the member cookie names. It proves no sign-in, so Erga makes no session of it.',
  },
  {
    id: "email-verified",
    question:
      "The README says a sign-in needs an email with email_verified. The code signs a person in by the subject alone, with no email, when it is missing or false. Which is meant?",
    recommend: "Keep the code (the subject is the identity), and correct the README.",
    why: "The suite's `claims` property holds for the code's side: an address that the provider did not check never goes on to Erga.",
    decided: "Keep the code on verified email, and fix the README.",
  },
  {
    id: "access-model",
    question:
      "The suite's Access is a model: which paths Access leaves open, and what it sends. May I check it against a real deployment behind Access?",
    recommend: "Yes, once: the cold link behind Access (the bug cold-link-access) is the case to run.",
    why: "The model follows gate/access.ts and ACCESS_OPEN. I have no deployment behind Access to run it on, and no sign-in for one.",
    decided: "No live check against Access for now.",
  },
];
