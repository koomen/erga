# The gate's vocabulary

The shared words for the gate's rows (the `Row` shape in shared/machine.ts). Every agent's table uses these, so that the tables can be run over the same situations. To add a word, declare it at the top of your table with its meaning. Don't redefine these. This is a baseline from an earlier design, not the truth: if it can't express something your requirements or your attacker need (for example where a request comes from, or which identity provider a sign-in started with), add the word.

| Field | Word | Meaning |
|---|---|---|
| for | open | true: anyone may reach Erga without signing in. false: members only. |
| for | idp | Who signs people in. "oidc": the gate, with an identity provider. "access": Cloudflare Access, in front of the gate. |
| for | site | Where documents are served. "same": under Erga's own domain. "cross": on another site, which needs the hand-off (nonce, vouch, ticket, accept). |
| at | person | The request has a valid shell cookie: a signed-in person. |
| at | member | The request has a valid member cookie. It says "a member is here", and whose it is (their issuer and subject). |
| at | bearer | The agent token in the request's header: "none", "good" or "bad". |
| at | denied | A word of the first tables only (`dev/machines/gate/model/inputs/`): the person is on the gate's deny list. The gate keeps no such list now, so it is always false. |
| at | nonce | A short-lived cookie of the hand-off: "none", a "nonce", or the "mark" that the hand-off just finished. |
| on | host | "shell": Erga's app. "content": a document. "accept": the hand-off's own host. "custom": a published custom domain. "other": any other host name. |
| on | route, method | The path, by kind (for example token, register, metadata, authorize, device, health, public, sign-in, callback, vouch, accept, sign-out; declare the kinds you use and the paths in each), and the HTTP method. |
| on | page | true: a browser is loading a page, which can be sent elsewhere. false: a script or an API call, which can't. |
| on | query, form | Whether the values in the address or the body are valid for that route: "good", "bad", or a named kind. |
| to | sets, ends, sends | Cookies the answer sets or clears, and signed values it sends in its body or in the next address. Their names: shell (who the person is, 30 days), member, sign-in (a sign-in in progress, 10 minutes), nonce (2 minutes), mark (20 seconds), ticket (60 seconds), code (60 seconds), token (an agent's, 1 hour), refresh (30 days). |
| do | forward | Pass the request to Erga and tell Erga who is calling: "person", "agent" or "none" (nobody). |
| do | status, goes, says | The gate answers by itself: the HTTP status, where a redirect leads, and the error word. |
| do | ask | The gate can't read a body or call the network. It asks the platform to do that and call it again. |
