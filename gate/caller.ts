// Verified caller attached in memory to a `Request` (`WeakMap<Request, Proven>`).
// Because every gate (`gate/alb.ts`, `gate/private.ts`, `gate/mounts/web.ts`) runs inside the same server process as
// Erga, verified identity never crosses an HTTP header: no external header or cookie can forge a caller, and
// `gate/alb.ts`, `gate/private.ts`, and `server/identity/caller.ts` carry zero header-encoding or multi-mode gate imports.

/** A person verified by sign-in: issuer id, subject, verified email (or ""), and display name. */
export interface Identity {
  p: string;
  sub: string;
  email: string;
  name: string;
}

/** Who calls, as a gate proved it: nobody, a signed-in person, or a verified agent grant/Access client. */
export type Proven =
  | { kind: "none" }
  /** A person, by their sign-in. `i`: when they signed in (milliseconds); `e`: when this sign-in ends (seconds). */
  | ({ kind: "person"; i: number; e: number } & Identity)
  /** An agent of the person, by the grant `g` (or Access OAuth client `c` when `p == "access"`). `x`: the exchange of the grant's code that made its token (`token`). */
  | { kind: "agent"; p: string; sub: string; g: string; x?: string; c?: string };

/** Who is calling, as Erga hears it: nobody, a person, or an agent. */
export type Caller = Proven;

/** The end (seconds: the last second of the year 9999) of the connected agent's access, which only a revoke ends (server/identity/grants.ts). */
export const NO_END = 253_402_300_799;

/** An unauthenticated caller. */
export const NOBODY: Proven = { kind: "none" };

const callers = new WeakMap<Request, Proven>();

/** Attaches a gate-verified caller directly to an in-memory `Request` and returns that `Request`. */
export function withCaller(request: Request, caller: Proven): Request {
  callers.set(request, caller);
  return request;
}

/** Reads the gate-verified caller attached to an in-memory `Request` (never reads HTTP headers; defaults to `NOBODY`). */
export function callerOf(request: Request): Proven {
  return callers.get(request) ?? NOBODY;
}
