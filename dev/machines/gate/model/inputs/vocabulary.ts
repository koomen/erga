// The shared vocabulary (../vocabulary.ts) as it was when the nine inputs were written: with no page where a sign-out
// ends, no answer of Erga's that asks "end" (gate-fix-sign-out added both), a fourth caller "member" (removed in
// gate-fix-callers), and the cross-site hand-off (member/nonce cookies, accept host, vouch/accept/sign-out routes,
// tickets — removed in Phase 3 parent-fetch frames), a deny list of the gate's (`denied`: gone with "Sign out
// everywhere", where Erga's server ends a person's sessions and the gate keeps no list), and the RFC 8628 device
// flow (`device`: removed when erga-bridge unified on OAuth 2.1 + PKCE). A view reads these words;
// `older` says what a situation of today is in them, and `today` what an answer of theirs is in today's.

import type * as Now from "../vocabulary.ts";

export type { Method, Setup } from "../vocabulary.ts";
export type Host = Now.Host | "accept";
export type Route = Exclude<Now.Route, "signed-out"> | "vouch" | "accept" | "sign-out" | "device";
export type Carry = Now.Carry & { member: boolean; nonce: "none" | "nonce" | "mark"; denied: boolean };
export type Cookie = Now.Cookie | "member" | "nonce" | "mark";
export type Sent = Now.Sent | "ticket";
export type Asked = Omit<Now.Asked, "host" | "route" | "query"> & {
  host: Host;
  route: Route;
  query: Now.Asked["query"] | "other";
};
export type Request = Now.Setup & Carry & Asked & { phase: "request" };
export type Signed = Now.Signed & { denied: boolean };
export type After = Omit<Now.After, "who"> & {
  who: Now.After["who"] | "member";
  denied: boolean;
};
export type Gives = Omit<Now.Gives, "forward" | "goes" | "sets" | "ends" | "sends"> & {
  forward?: Now.After["who"] | "member";
  goes?: Now.Gives["goes"] | "vouch" | "accept" | "back";
  sets?: Cookie[];
  ends?: Cookie[];
  sends?: Sent[];
};
export type Situation = Request | Signed | After;

/**
 * To the inputs, the page where a sign-out ends is a path of the app, and "end" is an ask that they don't know.
 * Today's gate carries no member or nonce cookies, and has no deny list: nobody is on it. A person on another host
 * than the shell is their "member".
 */
export function older(s: Now.Situation): Situation {
  if (s.phase == "request")
    return {
      ...s,
      route: s.route == "signed-out" ? "app" : s.route,
      query: s.route == "signed-out" ? "none" : s.query,
      member: false,
      nonce: "none",
      denied: false,
    };
  if (s.phase == "signed") return { ...s, denied: false };
  return { ...s, who: s.who == "person" && s.host == "other" ? "member" : s.who, denied: false };
}

/** An input's answer in today's words: its "member" is a person. */
export const today = ({ forward, ...rest }: Gives): Now.Gives =>
  (forward ? { ...rest, forward: forward == "member" ? "person" : forward } : rest) as Now.Gives;
