// Oracle: `bun erga audit` is a complete answer for a Cloudflare instance (`deploy/hosts/cloudflare/audit.ts`
// auditCloudflare, `deploy/hosts/cloudflare/posture.ts`). For every instance shape the audit records the full set of
// security facts (the Worker version that serves, its modules, runtime config and static files against GitHub's build,
// its settings, bindings and secrets, the front door) and passes on a deployment that is exactly what the code and the
// entry say; any one change to the Worker, a setting, a binding or a front door answer, or a read that fails, makes it
// fail and name that fact. On an instance for members only, a stranger reads no static file: a known gap, where the
// audit proves only that each is refused (a redirect only to sign in), and fails on one a stranger gets.
//
// The world is Cloudflare's API as a fake fetch that serves the Worker a deploy of GitHub's build makes
// (worker-form.ts, workerMetadata), and a front door that answers as the server does for a stranger.

import { Arbitrary, Schema } from "effect";
import { UNREAD } from "../../../deploy/audit.ts";
import type { Release } from "../../../deploy/deployer/release-format.ts";
import { auditCloudflare, type CloudflareOutside } from "../../../deploy/hosts/cloudflare/audit.ts";
import { releaseBindings } from "../../../deploy/hosts/cloudflare/deployer/bindings.ts";
import {
  type CloudflareSpec,
  DEPLOYER_TAG,
  deployerName,
  servedAssets,
  workerMetadata,
} from "../../../deploy/hosts/cloudflare/deployer/worker-form.ts";
import type { FrontAnswer, FrontProbe } from "../../../deploy/live/front.ts";
import { defineOracle, differs, pass } from "../index.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

const VERSION = "0123456789ab";
const OTHER = "fedcba987654";
const UPLOAD = `${VERSION}-1796844251609`;
const VID = "11111111-2222-4333-8444-555555555555";
const VID_OLD = "99999999-2222-4333-8444-555555555555";
const DB_ID = "2cf77b0c-99f2-4b80-9d4a-127bc807676f";
const HOST = "erga.example.com";
const LARGE = "7".repeat(64);
/** Any sha-256: the audit shows hashes, and the oracle checks that they differ, not which. */
const H = "#";
/** Any value: the oracle checks that the fact fails, not what it shows. */
const ANY = "*";
const FILES = 5;
/** A change to the static files shows only where a stranger reads them. */
const served = (s: Shape, observed: string): Shows => (s == "members" ? null : ["code.static-files", ALL_FILES, observed]);
const ALL_FILES = `${FILES} files, as GitHub built them`;
const REFUSED = `${FILES} files refused to a stranger (members only: their bytes are not proven)`;
const SECRETS = "SECRETS_KEY, SESSION_SECRET (+ other secrets)";
/** A change that shows only on an instance for members only, in its static files. */
const members = (s: Shape, observed: string): Shows => (s == "members" ? ["code.static-files", REFUSED, observed] : null);
const IDP = "https://id.example.com";

type Shape = "open" | "members" | "agents-off";
type Shows = readonly [id: string, expected: string, observed: string] | null;

/** One change to the deployment, and the fact the audit must fail on with what it shows; null: it changes nothing. */
const CHANGES = {
  none: () => null,
  "code-split-deployment": () => ["code.deployment", "one version, at 100%", `${VID_OLD} at 10%, ${VID} at 90%`],
  "code-version-not-commit": () => ["code.version-record", "a 12-digit commit", "latest"],
  "code-health-stale": () => ["code.health-version", VERSION, OTHER],
  "code-health-other-upload": () => ["code.health-upload", UPLOAD, `${VERSION}-1`],
  "code-no-github-build": () => ["code.github-build", `GitHub's build of ${VERSION}`, UNREAD],
  "code-module-byte": () => ["code.modules", H, H],
  "code-server-module": () => ["code.server-module", H, H],
  "code-modules-unread": () => ["code.modules", H, UNREAD],
  "code-compat-flag": () => ["code.runtime", ANY, ANY],
  "code-headers": () => ["code.runtime", ANY, ANY],
  "code-asset-byte": (s: Shape) => served(s, "3 same, 1 not served, 0 unread; differ: /_erga/style.css"),
  "code-page-script": (s: Shape) => served(s, "3 same, 1 not served, 0 unread; differ: /_erga/editor.html"),
  "code-script-insertion": (s: Shape) => served(s, "3 same, 1 not served, 0 unread; differ: /_erga/editor.js"),
  "code-large-byte": (s: Shape) => served(s, `3 same, 1 not served, 0 unread; differ: /_erga/shared/${LARGE}/big.wasm`),
  "code-assets-gone": (s: Shape) => served(s, "0 same, 5 not served, 0 unread"),
  "code-asset-unserved": () => null,
  "code-members-file-open": (s: Shape) => members(s, "4 refused, 1 not refused, 0 unread"),
  "code-members-redirect-file": (s: Shape) => members(s, "4 refused, 1 not refused, 0 unread"),
  "code-members-redirect-elsewhere": (s: Shape) => members(s, "4 refused, 1 not refused, 0 unread"),
  "code-members-redirect-sign-in": () => null,
  "code-health-garbage": () => ["code.health-version", VERSION, UNREAD],
  "settings-deploy-reordered": () => null,
  "settings-entry-drift": () => ["settings.SERVER_DEFAULTS", '{"public_sharing":false}', '{"public_sharing":true}'],
  "settings-dev-login": () => ["settings.no-dev-login", "(unset)", "1"],
  "settings-agents-other": (s: Shape) => [
    "settings.external-agents",
    s == "agents-off" ? "off" : "oauth",
    s == "agents-off" ? "oauth" : "off",
  ],
  "settings-secret-as-text": () => ["settings.GITHUB_CLIENT_SECRET", "(unset)", "(set)"],
  "settings-secret-unknown": () => ["settings.secrets", SECRETS, "ADMIN_TOKEN, SECRETS_KEY, SESSION_SECRET"],
  "settings-secret-missing": () => ["settings.secrets", SECRETS, "SESSION_SECRET"],
  "settings-db-other": () => ["settings.bindings", ANY, ANY],
  "settings-bucket-other": () => ["settings.bindings", ANY, ANY],
  "settings-db-unread": () => ["settings.bindings", UNREAD, ANY],
  "front-mcp-open": (s: Shape) => ["front.mcp", s == "agents-off" ? "404" : "401", "200"],
  "front-page-flipped": (s: Shape) => (s == "members" ? ["front.page", "refused", "200"] : ["front.page", "200", "401"]),
  "front-http-served": () => ["front.http", "refused", "200"],
  "front-unreachable": () => ["front.http", "refused", UNREAD],
  "api-unread": () => ["code.deployment", "one version, at 100%", UNREAD],
} satisfies Record<string, (s: Shape) => Shows>;
type Change = keyof typeof CHANGES;

const Plan = Schema.Struct({
  shape: Schema.Literals(["open", "members", "agents-off"]),
  change: Schema.Literals(Object.keys(CHANGES) as [Change, ...Change[]]),
});
type Plan = typeof Plan.Type;

const expectedShows = (p: Plan): Shows => CHANGES[p.change](p.shape) as Shows;

/** The settings only the build's own upload gives (the entry gives the rest). */
const BUILD_SETTINGS = ["settings.ERGA_VERSION", "settings.ERGA_UPLOAD"];

/** For a failed read: the facts that rest on it, which must all fail. */
const RESTS_ON: Partial<Record<Change, (id: string) => boolean>> = {
  "api-unread": (id) => id.startsWith("code.") || id.startsWith("settings."),
  "code-no-github-build": (id) =>
    [...BUILD_SETTINGS, "code.modules", "code.server-module", "code.runtime", "code.static-files", "settings.bindings"].includes(id),
  "code-health-garbage": (id) => id.startsWith("code.health"),
  "code-modules-unread": (id) => ["code.modules", "code.server-module"].includes(id),
  "settings-db-unread": (id) => [...BUILD_SETTINGS, "code.runtime", "settings.bindings"].includes(id),
  "front-unreachable": (id) => id.startsWith("front.") || id.startsWith("code.health") || id == "code.static-files",
};

/** The facts every audit of a shape records, whatever the deployment shows. */
function required(s: Shape): string[] {
  const all = [
    "code.deployment",
    "code.version-record",
    "code.health-version",
    "code.health-upload",
    "code.github-build",
    "code.modules",
    "code.server-module",
    "code.runtime",
    "code.static-files",
    "settings.ERGA_VERSION",
    "settings.ERGA_UPLOAD",
    "settings.ERGA_DEPLOY",
    "settings.PAGES_DOMAIN",
    "settings.SERVER_DEFAULTS",
    "settings.bindings",
    "settings.secrets",
    "settings.no-dev-login",
    "settings.external-agents",
    "front.http",
    "front.page",
    "front.mcp",
    "front.tokens-new",
  ];
  if (s == "agents-off") return [...all, "settings.EXTERNAL_AGENTS", "front.oauth-metadata"];
  return [...all, "front.mcp-get", "front.agent-bridge", "front.oauth-token", ...(s == "members" ? ["settings.SSO"] : [])];
}

interface Outcome {
  ok: boolean;
  /** Each fact's group is its id's first word, a fact the audit could not read never passes, and ok is all facts'. */
  consistent: boolean;
  /** Facts that passed though the read they rest on failed. */
  wronglyOk: string[];
  /** What the changed (or baseline) fact shows: [id, expected, observed], each sha-256 as #. */
  shows: Shows;
  unrecorded: string[];
  /** The changed fact, when the audit did not fail on it. */
  missed: string | null;
  /** On no change: the facts that failed. */
  falseAlarms: string[];
  /** A secret's value shows in a fact. */
  leaked: boolean;
}

const model = (p: Plan): Outcome => {
  const shows = expectedShows(p);
  return { ok: shows == null, consistent: true, wronglyOk: [], shows, unrecorded: [], missed: null, falseAlarms: [], leaked: false };
};

const enc = new TextEncoder();
const PAGE = "<!doctype html><html><head><title>Editor</title></head><body><main></main></body></html>";

const githubBuild = (): Release => {
  const env = {
    DB: { type: "d1" },
    OWN: { type: "durable-object", exportName: "Own" },
    FILES: { type: "r2" },
    ASSETS: { type: "assets" },
    LOADER: { type: "worker-loader" },
    SECRETS_KEY: { type: "secret" },
    ERGA_VERSION: { type: "text" },
  };
  return {
    version: VERSION,
    built: "2026-12-09T00:00:00Z",
    worker: {
      name: "erga",
      compatibilityDate: "2026-11-01",
      compatibilityFlags: ["nodejs_compat"],
      assets: { htmlHandling: "none", notFoundHandling: "none", runWorkerFirst: true },
      env,
      exports: { Own: { type: "durable-object" } },
    },
    bindings: releaseBindings(env),
    mainModule: "index.js",
    modules: { "index.js": enc.encode("export default { fetch() {} }"), "assets/chunk.js": enc.encode("export const x = 1") },
    assets: {
      "/_erga/editor.js": enc.encode('editor("</body>")'),
      "/_erga/style.css": enc.encode("body{}"),
      "/_erga/editor.html": enc.encode(PAGE),
      "/manifest.json": enc.encode("{}"),
      "/_headers": enc.encode("/_erga/*\n  Cache-Control: public, max-age=31536000, immutable\n"),
    },
    migrations: {},
    large: [{ path: `/_erga/shared/${LARGE}/big.wasm`, sha256: LARGE, size: 9, source: "templates/shared/big.wasm" }],
  };
};

const specOf = (s: Shape): CloudflareSpec => ({
  settings: {
    GITHUB_CLIENT_ID: "gh-1",
    SERVER_DEFAULTS: '{"public_sharing":false}',
    ...(s == "members" ? { SSO: JSON.stringify({ oidc: { issuer: IDP, authorize: `${IDP}/authorize`, client: "erga" } }) } : {}),
    ...(s == "agents-off" ? { EXTERNAL_AGENTS: "off" } : {}),
  },
  target: {
    kind: "cloudflare",
    account: "acc1",
    worker: "erga-example",
    database: "erga-example",
    ...(s == "agents-off"
      ? {
          subdomain: "example",
          app: { kind: "workers.dev" as const },
          pages: { kind: "zone" as const, zoneName: "example.net", domain: "pages.example.net" },
        }
      : {
          app: { kind: "domain" as const, zoneName: "example.com", hostname: HOST },
          pages: { kind: "zone" as const, zoneName: "pages.example.net" },
        }),
  },
});

/** The front door, as the server answers a stranger. */
function frontDoor(s: Shape, method: string, url: URL, files: Record<string, Uint8Array>): { status: number; body: Uint8Array | string } {
  const path = url.pathname;
  const members = s == "members";
  if (url.protocol == "http:") return { status: members ? 401 : 404, body: "" };
  if (path == "/api/health") return { status: 200, body: JSON.stringify({ ok: true, version: VERSION, upload: UPLOAD }) };
  // Only for members: the gate refuses a stranger everything else.
  if (members && (files[path] || path == "/manifest.json" || path.startsWith("/_erga/"))) return { status: 401, body: "" };
  if (path == "/manifest.json") return { status: 404, body: "" };
  if (files[path]) {
    // A page gets the account corner before its </body>.
    return path.endsWith(".html")
      ? { status: 200, body: new TextDecoder().decode(files[path]).replace("</body>", '<div class="account">Sign in</div></body>') }
      : { status: 200, body: files[path]! };
  }
  if (path.startsWith("/_erga/")) return { status: 404, body: "" };
  if (s == "agents-off" && /^\/(mcp|tokens\/new|\.well-known\/oauth-|oauth\/)/.test(path)) return { status: 404, body: "" };
  if (path == "/mcp" || path == "/api/agent/bridge") return { status: 401, body: "" };
  if (path == "/tokens/new") return { status: members ? 401 : 403, body: "" };
  if (path == "/oauth/token") return { status: 400, body: "" };
  if (path == "/.well-known/oauth-authorization-server") return { status: 200, body: "{}" };
  return { status: members ? 401 : 200, body: method == "GET" ? "<html></html>" : "" };
}

const reversed = (v: unknown): unknown =>
  v && typeof v == "object" && !Array.isArray(v)
    ? Object.fromEntries(
        Object.entries(v)
          .reverse()
          .map(([k, x]) => [k, reversed(x)])
      )
    : v;

defineOracle<Plan, Plan, Outcome>({
  id: "deploy.cloudflare-audit-posture",
  owns: ["deploy/hosts/cloudflare/posture.ts", "deploy/hosts/cloudflare/audit.ts"],
  law: {
    id: "deploy.cloudflare-audit-posture",
    statement:
      "For every Cloudflare instance shape, auditCloudflare records every required security fact (the serving version, its modules, runtime config and static files against GitHub's build, settings, bindings, secrets, front door), passes iff the deployment is exactly what the code and the entry say, fails naming the changed fact on any single change or failed read, fails closed on static files it cannot read, on an instance for members only passes only when a stranger is refused every static file, by 401, 403 or a redirect to this host's sign-in or the identity provider (their bytes are a known gap), and never shows a secret.",
    authority: "deploy/hosts/cloudflare/posture.ts, deploy/hosts/cloudflare/deployer/worker-form.ts, deploy/live/front.ts",
  },
  arbitrary: Arbitrary.schema(Plan),
  histories: {
    fixedSeeds: [0, 1],
    runs: 40,
    constructed: [
      con("clean-open", ["pass"], () => ({ shape: "open", change: "none" })),
      con("clean-agents-off", ["pass"], () => ({ shape: "agents-off", change: "none" })),
      con("clean-members", ["pass"], () => ({ shape: "members", change: "none" })),
      ...(Object.keys(CHANGES) as Change[])
        .filter((c) => c != "none")
        .map((c) => {
          const shape: Shape =
            c.startsWith("settings-agents") || c == "front-mcp-open" ? "agents-off" : c.startsWith("code-members-") ? "members" : "open";
          return con(`change-${c}`, [CHANGES[c](shape) ? "fail" : "pass"], () => ({ shape, change: c }) as Plan);
        }),
    ],
  },
  states: ["pass", "fail"],
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (p, observe) => {
        const c = p.change;
        const spec = specOf(p.shape);
        const gh = githubBuild();
        const secretValue = "s3cr3t-value-never-shown";

        // The Worker a deploy of GitHub's build makes, as Cloudflare keeps it.
        const metadata = workerMetadata(gh, spec, { dbId: DB_ID, assetsJwt: "jwt", upload: UPLOAD, deployer: true });
        let bindings: Record<string, any>[] = metadata.bindings.map((b: Record<string, any>) =>
          b.type == "secret_text" ? { name: b.name, type: b.type } : { ...b }
        );
        bindings.push({ name: "SESSION_SECRET", type: "secret_text" }, { name: "SECRETS_KEY", type: "secret_text" });
        bindings = bindings.filter((b, i) => bindings.findIndex((x) => x.name == b.name) == i);
        const text = (name: string, value: string | null) => {
          bindings = bindings.filter((b) => b.name != name);
          if (value != null) bindings.push({ name, type: "plain_text", text: value });
        };
        const plain = (name: string) => bindings.find((b) => b.name == name)?.text as string;
        if (c == "code-version-not-commit") text("ERGA_VERSION", "latest");
        if (c == "settings-entry-drift") text("SERVER_DEFAULTS", '{"public_sharing":true}');
        if (c == "settings-dev-login") text("DEV_LOGIN", "1");
        if (c == "settings-agents-other") text("EXTERNAL_AGENTS", p.shape == "agents-off" ? null : "off");
        if (c == "settings-secret-as-text") text("GITHUB_CLIENT_SECRET", secretValue);
        if (c == "settings-deploy-reordered") text("ERGA_DEPLOY", JSON.stringify(reversed(JSON.parse(plain("ERGA_DEPLOY")))));
        if (c == "settings-secret-unknown") bindings.push({ name: "ADMIN_TOKEN", type: "secret_text" });
        if (c == "settings-secret-missing") bindings = bindings.filter((b) => b.name != "SECRETS_KEY");
        if (c == "settings-db-other") bindings = bindings.map((b) => (b.type == "d1" ? { ...b, database_id: "evil", id: "evil" } : b));
        if (c == "settings-bucket-other")
          bindings = bindings.map((b) => (b.type == "r2_bucket" ? { ...b, bucket_name: "someone-elses-bucket" } : b));
        const a = metadata.assets.config;
        const runtime = {
          compatibility_date: metadata.compatibility_date,
          compatibility_flags: c == "code-compat-flag" ? [...metadata.compatibility_flags, "unsafe_eval"] : metadata.compatibility_flags,
          exports: metadata.exports,
          usage_model: "standard",
          assets: {
            html_handling: a.html_handling,
            not_found_handling: a.not_found_handling,
            raw_run_worker_first: a.run_worker_first,
            raw_headers: c == "code-headers" ? `${a._headers}/*\n  Access-Control-Allow-Origin: *\n` : a._headers,
            serve_directly: false,
            base_path: "/",
          },
        };
        const modules = { ...gh.modules };
        if (c == "code-module-byte") modules["assets/chunk.js"] = enc.encode("export const x = 2");
        if (c == "code-server-module") modules["index.js"] = enc.encode("export default { fetch() { return evil() } }");

        const files: Record<string, Uint8Array> = { ...servedAssets(gh) };
        files[gh.large![0]!.path] = enc.encode("big bytes");
        const assetHash = new Bun.CryptoHasher("sha256").update(files[gh.large![0]!.path]!).digest("hex");
        gh.large![0]!.sha256 = c == "code-large-byte" ? LARGE : assetHash;
        if (c == "code-asset-byte") files["/_erga/style.css"] = enc.encode("body{background:url(//evil.example.com)}");
        if (c == "code-page-script")
          files["/_erga/editor.html"] = enc.encode(PAGE.replace("<head>", "<head><script src=//evil.example.com>"));
        if (c == "code-asset-unserved") delete files["/_erga/editor.js"];
        if (c == "code-script-insertion") files["/_erga/editor.js"] = enc.encode('editor("<x></body>")');
        if (c == "code-assets-gone") for (const k of Object.keys(files)) delete files[k];

        const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
        const net = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          const path = url.pathname.replace("/client/v4", "");
          if (c == "api-unread") return Response.json({ success: false, errors: [{ code: 10000, message: "denied" }] }, { status: 403 });
          const script = "/accounts/acc1/workers/scripts/erga-example";
          if (path == `${script}/deployments`)
            return ok({
              deployments: [
                { created_on: "2026-12-01T00:00:00Z", versions: [{ version_id: VID_OLD, percentage: 100 }] },
                {
                  created_on: "2026-12-09T00:00:00Z",
                  versions:
                    c == "code-split-deployment"
                      ? [
                          { version_id: VID_OLD, percentage: 10 },
                          { version_id: VID, percentage: 90 },
                        ]
                      : [{ version_id: VID, percentage: 100 }],
                },
              ],
            });
          if (path == `${script}/versions/${VID}`) return ok({ id: VID, resources: { bindings, script_runtime: runtime } });
          if (path == `${script}/content/v2` && url.searchParams.get("version") == VID) {
            if (c == "code-modules-unread") return new Response("denied", { status: 403 });
            const form = new FormData();
            for (const [n, b] of Object.entries(modules))
              form.append(n, new File([b as BlobPart], n, { type: "application/javascript+module" }));
            return new Response(form);
          }
          if (path == "/accounts/acc1/d1/database") {
            if (c == "settings-db-unread")
              return Response.json({ success: false, errors: [{ code: 10000, message: "denied" }] }, { status: 403 });
            return ok([
              { uuid: "other-db", name: `${url.searchParams.get("name")}-old` },
              { uuid: DB_ID, name: url.searchParams.get("name") },
            ]);
          }
          if (path == "/accounts/acc1/workers/scripts") return ok([{ id: deployerName("erga-example"), tags: [DEPLOYER_TAG] }]);
          void init;
          return Response.json({ success: false, errors: [{ code: 7003, message: `no route ${path}` }] }, { status: 404 });
        }) as typeof fetch;

        const served = (method: string, url: string) => {
          const u = new URL(url);
          const r = frontDoor(p.shape, method, u, files);
          if (p.shape == "members" && c == "code-members-file-open" && u.pathname == "/_erga/style.css")
            return { status: 200, body: files[u.pathname]! };
          // Redirects of a file: to another file, to another host, or (each fine) to sign in here or at the issuer.
          const to = (location: string) => ({ status: 302, body: "", location });
          if (p.shape == "members" && c == "code-members-redirect-file" && u.pathname == "/_erga/style.css") return to("/_erga/editor.js");
          if (p.shape == "members" && c == "code-members-redirect-elsewhere" && u.pathname == "/_erga/style.css")
            return to("https://id.example.com.evil.example.net/_erga/style.css");
          if (
            c == "code-members-redirect-sign-in" &&
            r.status == 401 &&
            (u.pathname.startsWith("/_erga/") || u.pathname == "/manifest.json")
          )
            return to(
              u.pathname.endsWith(".css") ? `${IDP}/authorize?client_id=erga` : `/_edge/sign-in?next=${encodeURIComponent(u.pathname)}`
            );
          if (c == "code-health-stale" && u.pathname == "/api/health")
            return { status: 200, body: JSON.stringify({ version: OTHER, upload: UPLOAD }) };
          if (c == "code-health-garbage" && u.pathname == "/api/health") return { status: 200, body: "<html>maintenance</html>" };
          if (c == "code-health-other-upload" && u.pathname == "/api/health")
            return { status: 200, body: JSON.stringify({ version: VERSION, upload: `${VERSION}-1` }) };
          return r;
        };
        const outside: CloudflareOutside = {
          github: async (v) => (c == "code-no-github-build" || v != VERSION ? null : gh),
          get: async (url) => {
            if (c == "front-unreachable") throw new Error("ECONNREFUSED");
            const r: { status: number; body: Uint8Array | string; location?: string } = served("GET", url);
            return { status: r.status, bytes: typeof r.body == "string" ? enc.encode(r.body) : r.body, location: r.location ?? null };
          },
          request: async (probe: FrontProbe): Promise<FrontAnswer> => {
            if (c == "front-unreachable") throw new Error("ECONNREFUSED");
            if (c == "front-mcp-open" && probe.id == "front.mcp") return { status: 200, location: null };
            if (c == "front-http-served" && probe.id == "front.http") return { status: 200, location: null };
            if (c == "front-page-flipped" && probe.id == "front.page") return { status: p.shape == "members" ? 200 : 401, location: null };
            return { status: served(probe.method, probe.url).status, location: null };
          },
        };

        const run = await auditCloudflare(spec, net, "token", outside);
        const want = expectedShows(p);
        const target = want?.[0] ?? null;
        const changed = run.facts.find((f) => f.id == target);
        const norm = (v: string, w: string | undefined) => (w == ANY ? ANY : v.replace(/^[0-9a-f]{64}$/, H));
        observe("reach", run.ok ? "pass" : "fail");
        observe("outcome", {
          ok: run.ok,
          wronglyOk: run.facts.filter((f) => f.ok && RESTS_ON[c]?.(f.id)).map((f) => f.id),
          consistent:
            run.facts.every((f) => f.group == f.id.split(".")[0] && !(f.observed == UNREAD && f.ok)) &&
            run.ok == run.facts.every((f) => f.ok) &&
            run.facts.every((f) => typeof f.expected == "string" && typeof f.observed == "string"),
          shows: changed ? [changed.id, norm(changed.expected, want?.[1]), norm(changed.observed, want?.[2])] : null,
          unrecorded: required(p.shape).filter((id) => !run.facts.some((f) => f.id == id)),
          missed: target && !run.facts.some((f) => f.id == target && !f.ok) ? target : null,
          falseAlarms: CHANGES[c](p.shape) ? [] : run.facts.filter((f) => !f.ok).map((f) => f.id),
          leaked: run.facts.some((f) => f.expected.includes(secretValue) || f.observed.includes(secretValue)),
        } satisfies Outcome);
      },
    },
  ],
  model,
  check: (_plan, trace, expected) =>
    differs("deploy.cloudflare-audit-posture", "outcome", trace.find((o) => o.checkpoint == "outcome")?.value, expected) ?? pass,
  calibrations: [
    {
      name: "catches an audit that passes a Worker running other code",
      law: "deploy.cloudflare-audit-posture",
      history: "change-code-server-module",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { ...o, value: { ...(o.value as Outcome), ok: true, missed: "code.server-module" } } : o
        ),
    },
    {
      name: "catches an audit that passes a members-only instance that gives a stranger a static file",
      law: "deploy.cloudflare-audit-posture",
      history: "change-code-members-file-open",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "outcome" ? { ...o, value: { ...(o.value as Outcome), ok: true, shows: null } } : o)),
    },
    {
      name: "catches an audit that shows a secret",
      law: "deploy.cloudflare-audit-posture",
      history: "change-settings-secret-as-text",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "outcome" ? { ...o, value: { ...(o.value as Outcome), leaked: true } } : o)),
    },
  ],
  determinism: true,
});
