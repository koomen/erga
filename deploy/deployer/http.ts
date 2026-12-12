// Neutral deployer primitives shared across Cloudflare and AWS deployers:
// HTTP fetch type, typed DeployError / Unhealthy, Effect bridge, and cron schedule.

import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export type Fetch = (input: Request | string | URL, init?: RequestInit) => Promise<Response>;

/** The cron schedule the server's scheduled run uses on both Cloudflare and AWS (celld). */
export const EACH_MINUTE = "* * * * *";

/** Something a cloud provider refused or that went wrong, said for a person to act on. */
export class DeployError extends Schema.TaggedError<DeployError>()("DeployError", {
  message: Schema.String,
  /** HTTP status, or 0 when the refusal isn't one of its answers. */
  status: Schema.Number.pipe(Schema.withConstructorDefault(Effect.succeed(0))),
}) {}

/**
 * The release went up, but its own health row says that it fails, or it wrote none (the live step): what a rollback undoes by
 * itself. A DeployError still, so whatever shows a refusal shows this one too.
 */
export class Unhealthy extends DeployError.extend<Unhealthy>("Unhealthy")({ why: Schema.String }) {}

/** Calls as an Effect: what they throw is a DeployError, in its own words. */
export const tried = <A>(body: () => Promise<A>): Effect.Effect<A, DeployError> =>
  Effect.tryPromise({
    try: body,
    catch: (e) => (e instanceof DeployError ? e : new DeployError({ message: e instanceof Error ? e.message : String(e) })),
  });
