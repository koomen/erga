// What a real Chromium did where a bug's evidence rests on a browser's rules: real/run.ts serves the same world over
// local HTTPS and drives Playwright's Chromium (153, headless) through the suite's journeys, properties and attacks,
// with third-party cookies allowed and blocked. Access stays a model there, and no real CloudFront edge was run.
//
//   bun dev/machines/gate/model/real/run.ts      about 8 minutes; .build/gate-real/results.md has what it saw
//
// A bug that is not here has no browser rule in its evidence, and was not run there.

/** By the bug's id (bugs.ts): what Chromium did. */
export const IN_CHROMIUM: Record<string, string> = {
  "removal-documents":
    "Reproduced, third-party cookies allowed and blocked: after the removal a document in the app's frame and a document's link still open. One item of the model's evidence did not show in sso-oidc-cross: a document in a frame after a new sign-in.",
  "removal-cookies": "Reproduced, allowed and blocked, in all ten deployments: the browser still holds the cookies.",
  "provider-no-loop":
    "Reproduced, with an end: Chromium went round 5 times (20 requests) and then showed its own error page (ERR_TOO_MANY_REDIRECTS). The person still has no way on.",
  "ticket-replay":
    "Reproduced. Allowed: 6 of the 12 cookies a document's script tries open the hand-off again. Blocked: 3 of 12, the Partitioned ones.",
  "framed-elsewhere":
    "Reproduced only with third-party cookies allowed (this Chromium's default): the document opened as a member in another site's frame. Blocked: the frame went to the sign-in and ended at 400. Both halves of the fix did what the bug says in Chromium.",
  "cold-link-access": "Reproduced in a real tab, against the model of Access: the document answers 200, then the vouch 401.",
  "cold-link-same-site": "Reproduced, allowed and blocked: a tab that opens a document's address with no cookie gets 401.",
  "slow-sign-in":
    "Reproduced once with a real wait of 130 seconds (sso-oidc-cross, the Worker, allowed): the accept answers 400 with no nonce cookie.",
  "two-tabs":
    "Reproduced, allowed and blocked: the first tab's callback answers 400. Run as two pages one after the other in one browser, not at the same instant.",
  "stale-sign-in-cookie": "Reproduced, allowed and blocked: the sign-in's cookie stays after a failed sign-in and after sign-out.",
  "sign-out-partition":
    "Reproduced, allowed and blocked: after sign-out the browser still holds member and nonce under the documents' site.",
  "aws-failed-sign-in-200": "Reproduced: the callback answers 200 on CloudFront.",
  "sign-in-twice": "Reproduced: the provider is asked two times.",
  "issuer-param": "Reproduced, allowed and blocked.",
  "client-id": "Reproduced: the approval page opens for a client ID that was never registered.",
  "header-hygiene": "Reproduced, allowed and blocked, in all ten deployments, also from a script's own request on the app's page.",
  "framed-sign-in":
    "Partly. The frame is sent to the provider inside the frame everywhere. In another site's page, or sent there by a cross-site document, Chromium keeps no sign-in cookie from the frame, so the callback answers 400: a person sees an error page in the document's frame today (the cold document in a frame, sso-oidc-cross).",
  origin:
    "As JSON, no: Chromium asks first (OPTIONS, with no cookie) and never sends the POST. As text/plain, yes: the POST reached Erga as the person in the 5 same-site deployments. The suite's attack is text/plain now. Chromium's Sec-Fetch-Site differs from the model's in most runs, so test a fix that reads it in a real browser.",
};
