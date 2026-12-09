// The gate's CloudFront Function on the viewer request of /.well-known/oauth-*, /oauth/token and /oauth/register
// (cloudfront.ts).

import { agents, EXCHANGE, FORM, open, respond, seal, typed } from "../../core.ts";
import { type CfEvent, type CfRequest, type CfResponse, config, port, reqOf, responseOf, scrub } from "./cloudfront.ts";

export async function handler(event: CfEvent): Promise<CfRequest | CfResponse> {
  const c = await config();
  const q = reqOf(event);
  if (q.dupQuery) return responseOf(respond(400, "Bad request"));
  const now = Math.floor(q.now / 1000);
  const h = event.request.headers;
  // A POST's body comes here only from the Lambda (lambda.ts), with the pass that this function gave it (below). A
  // header under the form's name with no pass is a client's own: nothing. With the pass there is a body, even when
  // the form's header got lost on the way (an empty one): so a request never goes round between the two.
  const xh = h[EXCHANGE] && h[EXCHANGE].value;
  let pass = await open(port, c.key, "f", xh, now);
  if (!pass) {
    pass = await open(port, c.key, "v", xh, now);
    if (pass) q.headers[EXCHANGE] = xh;
  }
  if (pass) q.headers[FORM] = (h[FORM] && port.dec(h[FORM].value)) || "";
  // A body of another kind than a form or JSON is none, as in a Worker (the core's `formOf`): the Lambda hears no
  // Content-Type, so this function reads it.
  else if (!typed(h["content-type"] && h["content-type"].value)) q.headers[FORM] = "";
  const a = await agents(q, c, port);
  // A POST with no body yet: on to the Lambda, with the pass (a minute: for this request only).
  if (a && a.do == "body") {
    const r = scrub(event.request);
    const sealed = await seal(port, c.key, "f", {}, now + 60);
    r.headers[EXCHANGE] = { value: sealed };
    return r;
  }
  if (a && a.do == "refresh") {
    const check = await seal(port, c.key, "q", a.agent, now + 60);
    return { statusCode: 202, statusDescription: "Accepted", headers: { [EXCHANGE]: { value: check } }, cookies: {} };
  }
  return responseOf(a);
}
