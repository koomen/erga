// Live pages, the routes (hub.ts has the design): the WebSocket is in ROUTES below, and GET /api/news/rows is declared
// in contracts/http/server.ts (NewsRowsApi).
//
// Both are for a person signed in, in their browser: an agent acts with tools, and has no page to keep live.

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpApiBuilder } from "effect/http-api";
import { NewsRowsApi, routeFor, STREAM, type RouteRow } from "../../contracts/http/index.ts";
import {
  accessOrgRows,
  accessRows,
  adminDocumentsRows,
  adminSitesRows,
  agentsEmbeddedRows,
  agentsLlmModelsRows,
  agentsLlmOnRows,
  agentsVoiceRows,
  agentsLlmRows,
  agentsRows,
  agentsServiceRows,
  authRows,
  authSettingsRows,
  changesRows,
  adminsRows,
  feedbackRows,
  peopleRows,
} from "../admin/index.ts";
import { documentsRows } from "../pages/index.ts";
import { type LiveRows, type Platform, type Session, whoOf } from "../platform.ts";
import { apiHandler, call, ctx, fromWeb, json, text, type Route } from "../http.ts";

/** A person's own lists, by their data-live-view: each gives only what is theirs. */
export const OWN_VIEWS: Record<string, LiveRows> = {
  documents: documentsRows("documents"),
  "documents-archived": documentsRows("archived"),
  "documents-scratch": documentsRows("scratch"),
};

/**
 * The admin pages' lists, by their data-live-view. For an admin only: the route asks before any of them runs, as
 * /admin's gate asks before a page, so a view with no check of its own gives nothing to anyone else.
 */
export const ADMIN_VIEWS: Record<string, LiveRows> = {
  people: peopleRows,
  admins: adminsRows,
  access: accessRows,
  "access-org": accessOrgRows,
  agents: agentsRows,
  "agents-embedded": agentsEmbeddedRows,
  "agents-service": agentsServiceRows,
  "agents-llm": agentsLlmRows,
  "agents-llm-on": agentsLlmOnRows,
  "agents-voice": agentsVoiceRows,
  "agents-llm-models": agentsLlmModelsRows,
  "admin-documents": adminDocumentsRows,
  "admin-sites": adminSitesRows,
  "auth-settings": authSettingsRows,
  feedback: feedbackRows,
  changes: changesRows,
  auth: authRows,
};

/** At most this many keys in one ask. */
const MAX_KEYS = 100;

interface Asked {
  readonly request: Request;
  readonly url: URL;
  readonly platform: Platform;
  readonly session: Session;
}

class NewsCall extends Context.Service<NewsCall, Asked>()("erga/NewsCall") {}

const newsGroup = HttpApiBuilder.group(NewsRowsApi, "live", (h) =>
  h.handle("rows", ({ query }) =>
    Effect.gen(function* () {
      const { url, platform, session } = yield* NewsCall;
      const name = query.view ?? "";
      const view = OWN_VIEWS[name] ?? ADMIN_VIEWS[name];
      if (!view)
        return yield* Effect.fail({
          status: 400 as const,
          error: `No such view: ${[...Object.keys(OWN_VIEWS), ...Object.keys(ADMIN_VIEWS)].join(", ")}.`,
        });
      const refused = (e: { message: string }) => ({ status: 403 as const, error: e.message });
      if (name in ADMIN_VIEWS) yield* platform.directory.users.mustAdmin(whoOf(session)).pipe(Effect.mapError(refused));
      const keys = [...new Set((query.keys ?? "").split(",").filter(Boolean))].slice(0, MAX_KEYS);
      if (!keys.length) return { rows: {} };
      // The settings as the database has them now, for every view: a row is asked for because it just changed, likely
      // in another isolate, and this one's memory of the settings (some seconds old) would draw it as it was before.
      platform.directory.config.forget();
      return { rows: yield* view(platform, session, keys, url.origin).pipe(Effect.mapError(refused)) };
    })
  )
);

const serveNewsRows = apiHandler<NewsCall>(HttpApiBuilder.layer(NewsRowsApi).pipe(Layer.provide(newsGroup)));

export const newsRoutes = Effect.gen(function* () {
  const { request, url, platform } = yield* ctx;
  const session = yield* call(() => platform.sessionOf(request));
  if (!session) return json({ error: "Sign in first." }, 401);
  if (session.agent) return json({ error: "Live pages are for a user's open pages: an agent reads with tools (/mcp)." }, 403);
  const asked: Asked = { request, url, platform, session };
  if (url.pathname == "/api/news/rows" && request.method == "GET") return yield* serveNewsRows(request, Context.make(NewsCall, asked));
  const found = routeFor(ROUTES, url.pathname == "/api/news" ? "WS" : request.method, url.pathname);
  if (!found) return json({ error: "Not found" }, 404);
  return yield* found.route.run(asked);
});

export const ROUTES: readonly RouteRow<(a: Asked) => Route>[] = [
  {
    method: "WS",
    path: "/api/news",
    // An open page's socket (Upgrade: websocket): the hub tells it which of its person's rows changed; the page says
    // `{"since": v}` as it opens.
    run: ({ request, url, platform, session }) =>
      Effect.gen(function* () {
        if (request.headers.get("upgrade")?.toLowerCase() != "websocket") return text("A WebSocket only.", 426);
        // Only this site's own pages: a page elsewhere (another subdomain the cookie reaches) may not listen as the person.
        const origin = request.headers.get("origin");
        if (origin && origin != url.origin) return text("Not from this site", 403);
        const admin = yield* call(() => platform.directory.users.actsAsAdmin(whoOf(session)));
        const headers = new Headers({
          Upgrade: "websocket",
          "x-erga-login": session.login.toLowerCase(),
          "x-erga-admin": admin ? "1" : "",
        });
        return fromWeb(yield* call(() => platform.news.fetch(new Request(url.origin + "/api/news", { headers }))));
      }),
    action: "An open page's live updates",
    domain: "none",
    exempt: STREAM,
  },
];
