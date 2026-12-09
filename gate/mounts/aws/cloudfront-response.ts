// The gate's CloudFront Function on the viewer response of every behavior (cloudfront.ts): it signs the callback's
// shell cookie and what Erga's answer asks (x-erga-gate).

import { after, ASK, CALLBACK, type Caller, callerOf, endState, IDENTITY, type Identity, open, signedIn, WIRE } from "../../core.ts";
import { type CfEvent, type CfResponse, config, port, reqOf, setCookies } from "./cloudfront.ts";

declare const GATE_AGENTS_OFF: boolean | undefined;

export async function handler(event: CfEvent): Promise<CfResponse> {
  const out = event.response!;
  const identity = out.headers[IDENTITY] && out.headers[IDENTITY].value;
  const ask = out.headers[ASK] && out.headers[ASK].value;
  delete out.headers[IDENTITY];
  delete out.headers[ASK];
  const q = reqOf(event);
  // Most answers go as they are, with no read of the key: nothing to sign.
  if (!identity && !ask && q.path != CALLBACK) return out;
  const c = await config();
  let change: { status?: number; headers: Record<string, string>; cookies: string[] } | null = null;
  let cookies: string[] = [];
  if (identity) {
    // The callback's end: the core checks the sign-in's state again, then signs.
    const a = await signedIn(q, c, port, JSON.parse(port.dec(identity) || "{}") as Identity);
    if (a.do == "respond") change = a;
  } else if (q.host == c.shell && q.path == CALLBACK) {
    // The Lambda named nobody for the code (its own page): the sign-in is over, so its state ends with it.
    cookies = [endState(c)];
  } else if (typeof GATE_AGENTS_OFF != "undefined" && GATE_AGENTS_OFF) {
    // External agents off: GateResponse only clears cookies on `out`, which needs no caller proof or x-erga-wire.
    change = await after(q, c, port, ask, { kind: "none" });
  } else {
    // The caller as the request function found it, under its seal (cloudfront.ts, `scrub`); else from the request's
    // own proof. Never from a header without the seal: a viewer writes any header.
    const sealed = event.request.headers[WIRE] && event.request.headers[WIRE].value;
    let wire: { c: Caller; e: number } | null = null;
    if (sealed) wire = await open<{ c: Caller }>(port, c.key, "w", sealed, Math.floor(q.now / 1000));
    let who: Caller | "bad" | "gone";
    if (wire) who = wire.c;
    else who = await callerOf(q, c, port);
    if (who != "bad" && who != "gone") change = await after(q, c, port, ask, who);
  }
  if (change) {
    if (change.status) {
      out.statusCode = change.status;
      out.statusDescription = change.status == 302 ? "Found" : change.status == 403 ? "Forbidden" : "Bad Request";
    }
    for (const k in change.headers) out.headers[k] = { value: change.headers[k] };
    cookies = cookies.concat(change.cookies);
  }
  setCookies(out.cookies, cookies);
  return out;
}
