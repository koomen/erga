// Where the nine tables give different answers, and how each difference was settled.
//
// compare.ts lists every situation where the inputs differ (630 clusters), and agreement.ts sorts them into themes.
// A settlement here is for one region: the deployments, what the request carries, and the request. It says who is on
// each side, what the model's table says, and the reason: a requirement (table.ts, REQUIREMENTS), an RFC's
// section, or the threat model. Never "the code does this": `main` only records what the code does.
//
// The sides were read from agreement.ts's output for the rows named (an input is on the table's side where it gives
// the row's decision in 90 % of the situations that it answers there). The page shows the counted numbers beside them.

import type { Req } from "./table.ts";

export interface Settlement {
  /** The theme in agreement.ts (THEMES). */
  theme: string;
  title: string;
  /** Deployment, state, request. */
  region: string;
  /** The rows of the table that answer there. */
  rows: string[];
  /** Each answer, and the inputs that give it. The first is the table's. */
  sides: [answer: string, inputs: string[]][];
  why: string;
  req: Req[];
  sure: "sure" | "likely" | "judgment";
  main: "agrees" | "differs";
  /** The bug (bugs.ts) or the question (QUESTIONS) that it became. */
  bug?: string;
  question?: string;
}

const OPUS = ["opus-1", "opus-2", "opus-3", "opus-4"];
const NEON = ["neon-1", "neon-2", "neon-3", "neon-4"];
const ALL = [...OPUS, ...NEON, "fable"];
const but = (...names: string[]) => ALL.filter((n) => !names.includes(n));

export const SETTLED: Settlement[] = [
  {
    theme: "removed",
    title: "A removed person signs in again, or approves an agent",
    region: "The gate's own sign-in; the sign-in's end, and what Erga's answer asks",
    rows: ["signed.removed", "after.removed"],
    sides: [
      ["no cookie, no code, no token", but("fable")],
      ["as for anyone", ["fable"]],
    ],
    why: "R4. Four tables (the Opus ones) do not model what Erga's answer asks, and are silent on the second row; none says the opposite.",
    req: ["R4", "R8"],
    sure: "sure",
    main: "agrees",
  },
  {
    theme: "callback-error",
    title: "The provider says no, and there is one provider",
    region: "Members only, the gate's own sign-in; /_edge/callback with the provider's error",
    rows: ["callback.refused"],
    sides: [
      ["a page that says so (403), and the state ends", but("neon-4", "fable")],
      ["back to /", ["neon-4", "fable"]],
    ],
    why: "R8: every flow ends. / starts the same sign-in again, and the provider says no again. My own earlier table is one of the two that lose.",
    req: ["R8"],
    sure: "sure",
    main: "agrees",
  },
  {
    theme: "framed",
    title: "A frame with no proof",
    region: "The gate's own sign-in; the shell; a frame's page (Sec-Fetch-Dest: iframe) with no proof",
    rows: ["sign-in.framed", "shell.none", "authorize.none"],
    sides: [
      ["401", ["neon-2"]],
      ["to the provider, as a tab", but("neon-2")],
    ],
    why: "R8: a failure ends on a page that says what to do. A provider refuses to be framed (RFC 9700 4.16), so the redirect ends in an empty frame and leaves a state cookie. One table against eight: the eight do not tell a frame from a tab on the shell at all.",
    req: ["R7", "R8"],
    sure: "judgment",
    main: "agrees",
    question: "frames",
  },
  {
    theme: "elsewhere",
    title: "A person's request that another origin's page sent",
    region: "Every deployment; the shell; a person's proof, a method that changes something, sent from another origin",
    rows: ["person.elsewhere", "access.elsewhere", "after.elsewhere"],
    sides: [
      ["refuse (403)", ["opus-3", "neon-1"]],
      ["on as the person, at least from the deployment's own site", ["opus-2", "opus-4", "neon-2", "neon-3", "neon-4", "fable"]],
      ["on as the person", ["opus-1"]],
    ],
    why: "R9: a document is not trusted, and with documents on the shell's site its script's request carries the person's cookie. Erga checks the Origin on its routes today; the gate is the one place that every request passes, and R5 makes it the place that decides. Five reports raise it.",
    req: ["R9"],
    sure: "judgment",
    main: "agrees",
    question: "origin",
  },
  {
    theme: "approval-agent",
    title: "An agent's token on the pages where a person approves an agent",
    region: "The gate's own sign-in; /oauth/authorize, /oauth/device, /oauth/device/done; an agent's token",
    rows: ["approval.agent"],
    sides: [
      ["refuse (403)", ["neon-1", "neon-3", "neon-4"]],
      ["on as the agent, or to the sign-in", [...OPUS, "neon-2", "fable"]],
    ],
    why: "R11 and AGENTS.md rule 1: an agent never makes a token, also not with approval. The six that pass it on rely on Erga's page to refuse; six reports list it all the same.",
    req: ["R11"],
    sure: "likely",
    main: "agrees",
  },
  {
    theme: "other-host",
    title: "A host name that is not the deployment's",
    region: "Open, both sign-ins; a host that is not the shell, a document's, the accept host or a custom domain",
    rows: ["other.none"],
    sides: [
      ["404", ["opus-2", "opus-3", "neon-1", "neon-3"]],
      ["on as nobody", ["opus-1", "opus-4", "neon-2", "neon-4", "fable"]],
    ],
    why: 'R5: Erga should hear only requests that the gate placed. Under a name that the deployment does not know, Erga would build addresses from a Host that a stranger chose. Members only all nine say 404; "anyone may come in" (R2) is about people, not host names. Four against five, so Pete decides.',
    req: ["R1", "R5"],
    sure: "judgment",
    main: "agrees",
    question: "hosts",
  },
  {
    theme: "access-agents",
    title: "Agents behind Access",
    region: "Behind Access, members only and open; an Erga bearer token, the OAuth server's addresses",
    rows: ["access.agent", "access.agent.removed", "access.person", "access.none", "access.nobody", "after.access"],
    sides: [
      ["only Access's proof counts; no OAuth server of the gate's", []],
      ["Erga's tokens open, and the gate's OAuth server runs", ALL],
    ],
    why: "R12, which Pete settled with today's merge (f116a107) after the nine tables were written: behind Access, Access is the only sign-in, for people and for apps. All nine say the old thing, so this is an update and not a disagreement. Only neon-3 and the earlier table of mine answer for an open deployment behind Access at all.",
    req: ["R12"],
    sure: "sure",
    main: "agrees",
  },
  {
    theme: "open-access",
    title: "An open deployment behind Access",
    region: "Open, behind Access; the shell; no proof from Access, or a person's",
    rows: ["access.nobody", "access.person"],
    sides: [
      ["with no proof, on as nobody; with Access's proof, as the person", []],
      ["a request with no proof is refused on some paths", ["neon-3"]],
      ["Erga's own tokens and OAuth server answer there", ["fable"]],
    ],
    why: "R2 and R12 together: anyone may come in as nobody, and only Access says who somebody is. Seven tables do not answer for this deployment at all, and the two that do were written before today's merge.",
    req: ["R2", "R12"],
    sure: "likely",
    main: "agrees",
  },
  {
    theme: "oauth",
    title: "A registration or an approval's request that is not whole",
    region: "The gate's own sign-in; POST /oauth/register, POST /oauth/token, /oauth/authorize",
    rows: ["register.bad", "token.body", "authorize.invalid"],
    sides: [
      ["refuse (400); a body is read by the platform first", but("opus-1")],
      ["201, 200, or on to Erga", ["opus-1"]],
    ],
    why: "RFC 7591 3.2.2 and RFC 6749 4.1.2.1: a request that is not valid is refused before anything is made of it. opus-1's table does not model what a body or a query holds.",
    req: ["R11"],
    sure: "sure",
    main: "agrees",
  },
  {
    theme: "own-paths",
    title: "The gate's own addresses, where they are not for",
    region: "Every deployment; /_edge/... on a host or with a method that it is not for",
    rows: ["edge.method", "edge.none"],
    sides: [
      ["404", ["opus-1", ...NEON, "fable"]],
      ["on to Erga, or to the sign-in", ["opus-2", "opus-3", "opus-4"]],
    ],
    why: "R5 and R9: /_edge/ is the gate's alone. If such a path reached Erga on some host, a document or a route of Erga's could stand where a browser expects the gate. This is the largest region (58,792 situations) and the three tables that differ do not model it: they fall through to their rows for Erga's paths.",
    req: ["R5", "R9", "R15"],
    sure: "sure",
    main: "agrees",
  },
  {
    theme: "health",
    title: "The health check with something in the request",
    region: "Every deployment; the shell's health path; any proof, good or bad",
    rows: ["health"],
    sides: [
      ["on as nobody, whatever it carries", ["opus-1", "opus-2", "opus-4", "neon-2"]],
      ["a bad token is refused first; a good proof goes on as its caller", ["opus-3", "neon-1", "neon-3", "neon-4", "fable"]],
    ],
    why: "R17: the deploy's check must pass whatever a proxy adds to it, and the report is nobody's. The code agrees for GET. HEAD is the same read with no body (RFC 9110 9.3.2), so it passes too: there the code differs.",
    req: ["R17"],
    sure: "sure",
    main: "agrees",
  },
  {
    theme: "methods",
    title: "Methods that an address does not take",
    region: "The gate's own sign-in; the metadata, /oauth/authorize",
    rows: ["metadata.method", "authorize.method", "token.preflight"],
    sides: [
      ["405 (metadata: all but GET, HEAD, OPTIONS)", NEON],
      ["200, or on to Erga", [...OPUS, "fable"]],
    ],
    why: "RFC 9110 15.5.6 (R15). The Opus tables do not read the method on these addresses. neon-1 and neon-3 also refuse OPTIONS on the metadata; a web app's preflight needs it (Fetch), so the table lets it pass.",
    req: ["R15"],
    sure: "sure",
    main: "agrees",
  },
  {
    theme: "device",
    title: "The device flow's start with a bearer token that does not open",
    region: "The gate's own sign-in; POST /oauth/device, /oauth/device/token; a forged or ended token",
    rows: ["device.start", "token.bad"],
    sides: [
      ["401", but("opus-1")],
      ["on as nobody", ["opus-1"]],
    ],
    why: "R3: a credential that does not open is refused wherever it is shown (RFC 6750 3.1), so that an app learns that its token ended. opus-1's report lists the code's 401 as a finding; eight tables say that the 401 is right.",
    req: ["R3", "R11"],
    sure: "sure",
    main: "agrees",
  },
  {
    theme: "sign-in",
    title: "A sign-in that names a provider the deployment has not",
    region: "The gate's own sign-in; /_edge/sign-in?idp=<unknown>",
    rows: ["sign-in.unknown"],
    sides: [
      ["404", ["opus-4", ...NEON, "fable"]],
      ["to the provider", ["opus-1", "opus-3"]],
    ],
    why: "R7: there is no such sign-in. The two that differ do not read the query; opus-2 is silent.",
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
  /** The reports that ask it. */
  asked: string;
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
    asked: "all eight, as a finding",
    decided:
      "Removal closes an open document at its next request. Members only: the member cookie and the ticket name the person, and the deny list is fed. Open deployments: Erga's pass for the document ends too.",
  },
  {
    id: "cold-link",
    question: "Documents on the shell's site: should a document's link in a browser that is not signed in go to the sign-in?",
    recommend: "Yes: send a tab's page to the shell's sign-in, and back.",
    why: "With documents on another site it already works so. 2 of 9 tables say yes, 6 keep the 401, and 5 reports ask.",
    asked: "opus-2 F4, opus-3 Q3, opus-4 F6, neon-1 Q4, neon-4 Q2",
    decided: "On Erga's own site, a cold document link goes to the sign-in and back, in place of a bare 401.",
  },
  {
    id: "origin",
    question: "Should the gate itself refuse a person's request that another origin's page sent?",
    recommend: "Yes, for methods that change something, by Sec-Fetch-Site and Origin. Keep Erga's own checks.",
    why: "Erga's routes check today (the suite's move is defended in all 10 deployments). One route that forgets is all it takes where documents share the shell's site (5 of 10 deployments), and the gate sees every request.",
    asked: "opus-1 F6, opus-3 F1, opus-4 Q1, neon-1 F6, neon-2 Q4",
    decided: "The gate also refuses change requests from another origin (Sec-Fetch-Site and Origin). Erga's own checks stay.",
  },
  {
    id: "hosts",
    question: "Open deployments: should a host name that the deployment does not know get a 404?",
    recommend: "Yes, as members-only deployments do.",
    why: "4 of 9 tables say 404, 5 pass it on. Nothing was got through it here; Erga builds addresses from the host it hears.",
    asked: "opus-2 F5, opus-3 F8, neon-1 Q7, neon-2 Q3, neon-3 CF9",
    decided: "Open deployments answer 404 to host names they don't know.",
  },
  {
    id: "frames",
    question: "Should a frame with no proof get a 401 in place of the redirect to the provider?",
    recommend: "Yes, when someone is in that code anyway. It changes nothing a person sees today but an empty frame.",
    why: "1 of 9 tables. The app's own frames are documents, which have their own rows; this is another page's frame of the app.",
    asked: "neon-2 CF-9",
    decided: "A frame with no proof gets a 401, not the redirect to the provider.",
  },
  {
    id: "client-id",
    question: "A client ID proves nothing: is that the intent?",
    recommend: "Yes. Leave it, and write it down where register() is.",
    why: "Anyone may register any name, so signing the ID would prove no more. The code goes only to this computer or to an allowed callback.",
    asked: "neon-1 F10, neon-2 Q5, neon-3 CF8",
    decided:
      'Client IDs stay as they are. A comment at register() says that the name is the app\'s claim, and the approval page says "An app that calls itself <name>".',
  },
  {
    id: "sign-out",
    question:
      "Members only, the gate's sign-in: signing out leads straight back in, because the provider still knows the browser. Is that right?",
    recommend: 'End sign-out on a page that says "You signed out" with a link to sign in, which the gate lets through with no proof.',
    why: "Today the page after sign-out is a guarded one, so the gate starts a sign-in at once. Ending the provider's own session is a larger feature (OIDC RP-initiated logout).",
    asked: "opus-2 F3",
    decided:
      'Sign-out really signs the person out: it ends on a "You signed out" page that the gate lets through without a sign-in. The next sign-in after a sign-out sends prompt=select_account. Where a provider publishes an end_session_endpoint, sign-out ends the session there too.',
  },
  {
    id: "open-cross",
    question:
      "Open, documents on another site: a signed-in person's document goes on as nobody (no hand-off starts), and on the shell's site as a member. Does the difference matter?",
    recommend: 'No: Erga never reads "member". Say so in the code, or stop sending "member" where anyone may come in.',
    why: 'Observed in the journeys: open same-site forwards a member, open cross-site forwards nobody. A search of server/ finds no reader of the caller kind "member".',
    asked: "the model",
    decided:
      'In open deployments, the gate labels document requests "nobody" in both cases. Then (5 December 2026) the label "member" went: a caller is nobody, a person or an agent. Where only members come in, a document\'s request goes on as the person whom the member cookie names. It proves no sign-in, so Erga makes no session of it.',
  },
  {
    id: "email-verified",
    question:
      "The README says a sign-in needs an email with email_verified. The code signs a person in by the subject alone, with no email, when it is missing or false. Which is meant?",
    recommend: "Keep the code (the subject is the identity), and correct the README.",
    why: "Two reports read it in gate/oidc.ts and README.md. The suite's `claims` property holds for the code's side: an address that the provider did not check never goes on to Erga.",
    asked: "neon-3 Q4, neon-4 Q1",
    decided: "Keep the code on verified email, and fix the README.",
  },
  {
    id: "access-model",
    question:
      "The suite's Access is a model: which paths Access leaves open, and what it sends. May I check it against a real deployment behind Access?",
    recommend: "Yes, once: the cold link behind Access (the bug cold-link-access) is the case to run.",
    why: "The model follows gate/access.ts and ACCESS_OPEN. I have no deployment behind Access to run it on, and no sign-in for one.",
    asked: "the model",
    decided: "No live check against Access for now.",
  },
];
