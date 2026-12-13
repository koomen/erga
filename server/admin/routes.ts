// The admin pages: the server's settings and its users and
// admins, for admins only. Everyone else gets "not found": they
// can't see the pages, nor that there are any. Each page is one thing an admin governs, with every setting of it
// (./layout.ts, SECTIONS; ./settings.ts, PAGE_SETTINGS).
//
// The routes are ROUTES, below: each page, and the POSTs that take a secret.
//
// The Agents and models page shows whether each API key is set, its last four characters,
// and who set it when. The page never gets a saved key back, nor does any answer
// here. Each page shows, read-only, the secrets only the deploy sets for what it governs.
//
// The Sign-in page shows this server's GitHub OAuth app and Google
// OAuth client: the client ID (public), whether the secret is set and, for one set on the page, its last four
// characters (never the secret), the URLs the provider needs, a live check, and how to make one.
// A client ID and secret pasted there win over the deploy's, after the
// provider accepts them, with the lockout rules server/identity/apps.ts gives.
// Each server's page sets its own sign-in only. New values, a discard or a remove
// shows the page again in place, with its message under the provider's card.
//
// Every page has the layout every admin page shares: the
// breadcrumb, Connect an agent, and the sidebar to each page.
//
// Every other change on these pages (a setting, a user, a rule, a key cleared, a
// provider switched) is an operation (server/operations/admin.ts): the pages'
// scripts call it over POST /api/tools/<name>, as the agents do. These POSTs set
// secrets only, so they answer only the person, in their browser: JSON, or
// { error } with the message the directory gave, from this site's pages only.
// An agent token (Session.agent) never gets in, even an admin's. A setting the deploy locks is shown, read-only,
// and so is the dev server's DEV_LOGIN (a bootstrap admin), who can't be demoted or removed here,
// and the last admin, who can't be demoted or removed at all.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { HttpServerResponse } from "effect/http";
import { HttpApiBuilder } from "effect/http-api";
import { DeployViewApi, routeFor, SECRET, type RouteRow } from "../../contracts/http/index.ts";
import { ConfigError, CredentialError, NotAllowed } from "../directory/index.ts";
import { notFound } from "../pages/index.ts";
import { type Platform, type Session, whoOf } from "../platform.ts";
import { authOps, AuthError, providerOf, ScopeError } from "../identity/index.ts";
import type { Who } from "../directory/index.ts";
import { apiHandler, call, ctx, Field, form, plainJson, redirect } from "../http.ts";
import { documentsPage } from "./documents.ts";
import { analyticsPage, isSpan } from "./analytics.ts";
import { agentsPage } from "./agents.ts";
import { authPage } from "./auth.ts";
import { accessPage } from "./access.ts";
import { changesPage } from "./changes.ts";
import { feedbackPage } from "./feedback.ts";
import { deployLive, deployPage } from "./deploy.ts";
import { aboutPage } from "./about.ts";

/** Who asks, checked: an admin, in their browser. */
interface Asked {
  readonly platform: Platform;
  readonly session: Session;
  readonly who: Who;
  readonly url: URL;
}
type Answer = HttpServerResponse.HttpServerResponse;
type Run = (a: Asked, f: AdminFields) => Promise<Answer> | Answer;

/** The Sign-in page's facts, with live checks. */
const authStatus = (a: Asked) => Effect.runPromise(authOps(a.platform, a.url.origin).status(a.who));

/** Every /admin route: a page (GET), or a POST that sets a secret, which is set only here. */
export const ROUTES: readonly RouteRow<Run>[] = [
  {
    method: "GET",
    path: "/admin",
    // ?days=7, 30 or 90
    run: (a) => {
      const days = Number(a.url.searchParams.get("days") ?? 30);
      return analyticsPage(a.platform, a.session, isSpan(days) ? days : 30);
    },
    action: "Read each day's activity, the most active and newest users (Analytics)",
    domain: "admin",
    tool: "analytics",
  },
  {
    method: "GET",
    path: "/admin/documents",
    run: (a) => documentsPage(a.platform, a.session, a.url.origin),
    action: "Read the documents' settings, and the document published to each domain (Documents)",
    domain: "admin",
    tool: "settings",
  },
  {
    method: "GET",
    path: "/admin/changes",
    // The settings' versions and production deploys, newest first; ?before=n for older ones.
    run: (a) => {
      const before = Number(a.url.searchParams.get("before"));
      return changesPage(a.platform, a.session, Number.isInteger(before) && before > 0 ? before : undefined);
    },
    action: "Read the changelog (Changelog)",
    domain: "admin",
    tool: "settings",
  },
  {
    method: "GET",
    path: "/admin/access",
    run: (a) => accessPage(a.platform, a.session),
    action: "Read who can sign in, the admins, and whether users can share publicly (Access)",
    domain: "admin",
    tool: "people",
  },
  {
    method: "GET",
    path: "/admin/agents",
    run: (a) => agentsPage(a.platform, a.session),
    action:
      "Read the agents' settings (whose keys, the API keys' status, the models, the daily token limit) and the Document LLM API (its settings, its use this month) (Agents and models)",
    domain: "admin",
    tool: "settings",
  },
  {
    method: "GET",
    path: "/admin/feedback",
    run: (a) => feedbackPage(a.platform, a.session),
    action: "Read the feedback people sent, the unresolved first, and resolve it (Feedback)",
    domain: "admin",
    tool: "feedback",
  },
  {
    method: "GET",
    path: "/admin/deploy",
    // ?tab=logs or history, &job=<id>: the tab, and the job whose log Logs shows.
    run: (a) => deployPage(a.platform, a.session, a.url),
    action: "Read this server's deploys: its branch's last commits, each job's log, the history (Deploy)",
    domain: "admin",
    tool: "deploys",
  },
  {
    method: "GET",
    path: "/admin/about",
    run: (a) => aboutPage(a.platform, a.session),
    action: "Read the version this server runs: its repository, branch, commit and release (About)",
    domain: "admin",
    tool: "settings",
  },
  {
    method: "GET",
    path: "/admin/auth",
    run: async (a) => authPage(a.platform, a.session, await authStatus(a)),
    action: "Read how people sign in on this server (Sign-in)",
    domain: "admin",
    tool: "sign_in",
  },
  {
    method: "POST",
    path: "/admin/credentials",
    // name (anthropic), and value. The answer says what the page shows: never the key.
    run: async (a, f) => plainJson({ credential: await Effect.runPromise(a.platform.directory.credentials.set(a.who, f.name, f.value)) }),
    action: "Set or replace an API key (Agents and models)",
    domain: "admin",
    exempt: SECRET,
  },
  {
    method: "POST",
    path: "/admin/auth",
    // provider (an OAuth provider's id), do=save (clientId, secret). The answer says what the page shows: never the secret.
    run: async (a, f) => {
      const provider = providerOf(f.provider);
      if (f.do != "save" || !provider) return elsewhere();
      return plainJson({
        result: await Effect.runPromise(
          authOps(a.platform, a.url.origin).save(a.who, { clientId: f.clientId, secret: f.secret }, provider)
        ),
      });
    },
    action: "Set an OAuth provider's app: its client ID and secret (Sign-in)",
    domain: "admin",
    exempt: SECRET,
  },
  {
    method: "POST",
    path: "/admin/deploy/token",
    // token: handed to the server's deployer, which checks it and keeps it. The answer is the page: the deployer's
    // answer in it, or why it took no token, at the field. Never the token.
    run: async (a, f) => {
      const deployer = a.platform.deploy.deployer;
      if (!deployer) return elsewhere();
      const says = await deployer.ask(f.token.trim());
      return says.ok ? redirect("/admin/deploy", 303) : deployPage(a.platform, a.session, a.url, says.why);
    },
    action: "Give the server's deployer its token, or another one (Deploy)",
    domain: "admin",
    exempt: SECRET,
  },
];

class AdminCall extends Context.Service<AdminCall, Asked>()("erga/AdminCall") {}

const deployViewGroup = HttpApiBuilder.group(DeployViewApi, "admin", (h) =>
  h.handle("view", () =>
    AdminCall.use((a) =>
      call(async () => {
        const { html, status, token } = await deployLive(a.platform, a.session, a.url);
        return { html, status, token };
      })
    )
  )
);

const serveDeployView = apiHandler<AdminCall>(HttpApiBuilder.layer(DeployViewApi).pipe(Layer.provide(deployViewGroup)));

const elsewhere = () => plainJson({ error: "Not here: every other change is an operation, POST /api/tools/<name>." }, 404);

/** /admin and its POSTs. */
export const adminRoutes = Effect.gen(function* () {
  const { request, url, platform } = yield* ctx;
  const session = yield* call(() => platform.sessionOf(request));
  const read = request.method == "GET" || request.method == "HEAD";
  if (!session && read) return redirect(`/auth/sign-in?next=${encodeURIComponent(url.pathname)}`);
  const who = session && whoOf(session);
  // Only the person themselves, in a browser (which comes with admin power): an agent with their token isn't an admin here.
  const admin = !!who && !session?.agent && (yield* call(() => platform.directory.users.actsAsAdmin(who)));
  if (read) {
    if (!admin) return notFound();
    const deployView = url.pathname == "/admin/deploy/view";
    const found = deployView ? null : routeFor(ROUTES, "GET", url.pathname);
    if (!deployView && !found) return notFound();
    // The settings as the database has them now: a page loaded again right after a change shows the change, also
    // from an isolate that did not make it.
    platform.directory.config.forget();
    const asked: Asked = { platform, session: session!, who: who!, url };
    if (deployView) {
      const req = request.method == "HEAD" ? new Request(request.url, { method: "GET", headers: request.headers }) : request;
      return yield* serveDeployView(req, Context.make(AdminCall, asked));
    }
    return yield* call(async () => found!.route.run(asked, NO_FIELDS));
  }
  if (request.method != "POST") return notFound();
  if (!admin) return plainJson({ error: "Only an admin can do that." }, session ? 403 : 401);

  if (request.headers.get("origin") != url.origin) return plainJson({ error: "Forbidden" }, 403);
  const fields = yield* form(AdminForm).pipe(Effect.orDie);
  const run = routeFor(ROUTES, "POST", url.pathname)?.route.run ?? elsewhere;
  return yield* Effect.tryPromise({ try: async () => run({ platform, session: session!, who: who!, url }, fields), catch: refusal }).pipe(
    // The directory's own words, for a person to act on, with the refusal's own status.
    Effect.catch((e) => Effect.succeed(plainJson({ error: e.message }, e.status)))
  );
});

/** Every POST's fields (a field that's missing is ""). */
const AdminForm = Schema.Struct({
  do: Field,
  value: Field,
  name: Field,
  provider: Field,
  clientId: Field,
  secret: Field,
  token: Field,
});
type AdminFields = typeof AdminForm.Type;
const NO_FIELDS = Schema.decodeUnknownSync(AdminForm)({});

/** What a POST's call may refuse with, as its typed error; anything else is a defect. */
function refusal(e: unknown): NotAllowed | ScopeError | ConfigError | CredentialError | AuthError {
  if (
    e instanceof NotAllowed ||
    e instanceof ScopeError ||
    e instanceof ConfigError ||
    e instanceof CredentialError ||
    e instanceof AuthError
  )
    return e;
  throw e;
}
