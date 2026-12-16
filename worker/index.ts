// The app's Worker: the entry point. It builds the app's Platform from the
// Worker's bindings (platform.ts), hands every request to the gate and then the app
// (server/identity/mount.ts; app.ts: server/app.ts, the one route table, and the few routes that run only
// here), runs the server's scheduled work each minute (its Cron Trigger, which the deploy sets: server/health.ts,
// tick), and exports the Durable Objects. The same Worker runs in local
// development, under Vite.
//
// The routes that are this Worker's own, at their place in the app's table:
//
//   /api/health                the server's health check (deploy-routes.ts)
//   /__erga/...                the dev server's (dev.ts). With SSO in local development (the tests' members-only
//                              server) they are not behind the gate, which lets nobody by there: they prove themselves
//                              with the dev server's secret (dev-only.ts, skipsGate).
//
// Trap: Cloudflare refuses an upload that marks a Durable Object class deleted (cloudflare.config.ts, `state:
// "deleted"`) while the bundle still exports it. Never export a deleted class here.

import { tick } from "../server/health.ts";
import { overHttps } from "../shared/http.ts";
import { gated } from "../server/identity/index.ts";
import { ergaOf } from "./app";
import type { Env } from "./env";
import { skipsGate } from "./dev-only";
import { platform } from "./platform";
import { REQUEST_SLOW, tallied, timedEvent } from "./timing";
import { tracedRoute } from "./agent-trace";

export { DocumentObject } from "./objects/document";
export { PersonAgent } from "./objects/person-agent";
export { Home } from "./objects/site";
export { OwnStorage } from "./objects/own";
export { NewsHub } from "./objects/news";

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const started = Date.now();
    const p = platform(env, ctx);
    // The address as the browser asked it (shared/http.ts: celld behind CloudFront hears http). A socket's request too.
    const https = overHttps(request.url);
    const asked = https ? new Request(https, request) : request;
    // The gate first (server/identity/mount.ts): the app hears only who calls.
    const skip = skipsGate(env, p.signIn.mode, new URL(asked.url));
    // Timed (timedEvent): a request that took a second, or waited a second on one call, names the call in the log.
    // (A document's page asks <document>/api/...: the API's path only, without the document.)
    const path = new URL(asked.url).pathname,
      api = path.indexOf("/api/");
    const { value: answer, timing } = await timedEvent(
      () => `${asked.method} ${api >= 0 ? path.slice(api) : "page"}`,
      () => tallied(() => tracedRoute(env, asked, () => (skip ? ergaOf(env, p)(asked) : gated(p, asked, ergaOf(env, p))))),
      (line) => console.log(line),
      Date.now,
      REQUEST_SLOW
    );
    if (answer.status == 101) return answer;
    return timed(answer, [`worker;dur=${Date.now() - started}`, ...timing]);
  },
  // Each minute: the server's health into its database, where the ops tool reads it, and the default homepage.
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    await tick(platform(env, ctx));
  },
} satisfies ExportedHandler<Env>;

/**
 * How long the Worker took over a response (Server-Timing, which the browser's
 * network panel shows): time waiting on the database, a
 * document's Durable Object and the like (a Worker's clock moves only across I/O).
 */
function timed(response: Response, entries: string[]): Response {
  try {
    for (const e of entries) response.headers.append("Server-Timing", e);
    return response;
  } catch {
    // Immutable headers (a fetched response passed through): a copy.
    const headers = new Headers(response.headers);
    for (const e of entries) headers.append("Server-Timing", e);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}
