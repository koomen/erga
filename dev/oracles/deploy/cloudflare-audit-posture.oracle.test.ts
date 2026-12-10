// Oracle: `bun erga audit` is a complete answer for a Cloudflare instance (`deploy/hosts/cloudflare/audit.ts`
// auditCloudflare, `deploy/hosts/cloudflare/posture.ts`). For every instance shape the audit records the full set of
// security facts (the Worker version that serves, its modules, runtime config and static files against GitHub's build,
// its settings, bindings and secrets, the front door) and passes on a deployment that is exactly what the code and the
// entry say; any one change to the Worker, a setting, a binding or a front door answer, or a read that fails, makes it
// fail and name that fact. On an instance for members only, a stranger reads no static file: a known gap, where the
// audit proves only that each is refused (a redirect only to sign in), and fails on one a stranger gets.
// The audit only reads: GETs with the token at the instance's own addresses of the API, GitHub's build of the commit
// that the Worker names, and a stranger's requests at the front door, which follow no redirect. A read that is refused,
// fails or answers in another shape fails its facts, and the rest of the report stands. The evidence folder holds what
// the audit read, each file under its sha-256, and no secret (./cloudflare-audit-evidence.ts).
//
// The world is Cloudflare's API as a fake fetch that serves the Worker a deploy of GitHub's build makes
// (worker-form.ts, workerMetadata), and a front door that answers as the server does for a stranger, only at the
// instance's own address: a second fake fetch, so the requests are the audit's own (realCloudflareOutside's `get` and
// `request`).
//
// Trap: nothing here may leave the process, also not with a fault that gaps.ts plants (its workers run without
// tests/helpers/no-network.ts). realCloudflareOutside's `github` runs git and asks ghcr.io: the drive never calls it,
// and gives the audit the world's release. Its `get` and `request` call the global fetch as their first step, before
// any await: the drive puts the fake in the global's place only for that step (asStranger), so no late request and no
// other test ever meets it. If they come to ask after an await, give them a fetch of their own before you change this.
//
// Survivors: 88 of the 95 faults that gaps.ts plants in deploy/hosts/cloudflare/audit.ts are caught.
//   - `r?.deployments ?? []` and `latest ? … : null` (2): with no list, or no deployment in it, the fault throws in
//     the read, and orNull gives null, as the code does for no deployment (api-no-deployment).
//   - `latest.versions ?? []` (1): for a deployment that lists no version, code.deployment fails either way: it shows
//     nothing, or UNREAD with the fault (api-deployment-no-versions).
//   - `script_runtime ?? {}` (1): for a version with no runtime config, code.runtime fails either way: it shows each
//     value as missing, or UNREAD with the fault (code-no-runtime).
//   - "find the database" (1): words of an error that orNull drops.
//   - `?.uuid ?? null` (1): with no database of that name, judge reads undefined as it reads null (settings-db-gone).
//   - `o.version?.bindings ?? null` in the evidence (1): each use reads undefined as it reads null.
//
// Survivors: 315 of the 338 faults that gaps.ts plants in deploy/hosts/cloudflare/posture.ts are caught, by this file
// and ../security/security-members-front.oracle.test.ts together (297 by this file alone).
//   - servedAs, a page against the build's (3): `k > 0` differs only for a page that starts with </body>; a page of
//     the same length with the same start and end is the same bytes, which the hash caught before; `||` for `&&`
//     differs only for a page with no </body>, and the build's page has one.
//   - `spec.settings.SSO ?? ""` (1): parseJson gives null for nothing as for "".
//   - the Access team's address (2): they differ only for a team that is no plain name, or a setting with neither an
//     authorize address nor a team. No shape has one.
//   - httpKeptHere (2): `return true` as undefined leaves a 4xx to the probe's own rule, which takes it as refused
//     too; `> 400` for `>= 400` differs only at 400, which the line before has answered.
//   - The judge of a front door answer (2): httpKeptHere for every other probe differs only for one that is answered
//     by a redirect to another site, and the organization's sign-in for an open instance only for an http request
//     sent there. No change plays either.
//   - `?? 0` of the three counts in refusedFiles (3): with no list of files the fact is UNREAD and reads no count.
//   - runtimeLine's `??` for a value that is missing (6): the upload has each value, and so does the version, but in
//     code-no-runtime, where the line differs from the build's either way. The five changes of one value each catch
//     the faults that drop the value.
//   - `b.text ?? ""` (1): the fake gives each plain setting its text.
//   - `text?.ERGA_VERSION ?? null` (1): each use reads undefined as it reads null.
//   - `text.ERGA_UPLOAD ?? ""` (1): differs only in settings.ERGA_UPLOAD of a Worker with no ERGA_UPLOAD. No change
//     takes that setting away.
//   - shown("DEV_LOGIN", …) with no name (1): neither name is a secret's, so the value shows either way.

import { Arbitrary, Schema } from "effect";
import { UNREAD } from "../../../deploy/audit.ts";
import type { CloudflareEntry } from "../../../deploy/cli/config.ts";
import type { Release } from "../../../deploy/deployer/release-format.ts";
import { auditCloudflare, type CloudflareOutside, realCloudflareOutside } from "../../../deploy/hosts/cloudflare/audit.ts";
import { releaseBindings } from "../../../deploy/hosts/cloudflare/deployer/bindings.ts";
import {
  type CloudflareSpec,
  DEPLOYER_TAG,
  deployerName,
  servedAssets,
  workerMetadata,
} from "../../../deploy/hosts/cloudflare/deployer/worker-form.ts";
import { defineOracle, differs, pass } from "../index.ts";
import { evidence } from "./cloudflare-audit-evidence.ts";

const con = <H>(name: string, enters: readonly string[], build: () => H) => ({ name, bases: 1, enters, build });

const VERSION = "0123456789ab";
const OTHER = "fedcba987654";
const UPLOAD = `${VERSION}-1796844251609`;
const VID = "11111111-2222-4333-8444-555555555555";
const VID_OLD = "99999999-2222-4333-8444-555555555555";
const DB_ID = "2cf77b0c-99f2-4b80-9d4a-127bc807676f";
const HOST = "erga.example.com";
const API = "https://api.cloudflare.com/client/v4";
const SCRIPT = "/accounts/acc1/workers/scripts/erga-example";
/** Each address the audit of this instance may ask Cloudflare's API: its account's, its Worker's, its version's. */
const READS = [
  `${SCRIPT}/deployments`,
  `${SCRIPT}/versions/${VID}`,
  `${SCRIPT}/content/v2?version=${VID}`,
  "/accounts/acc1/d1/database?name=erga-example",
  "/accounts/acc1/workers/scripts",
].map((path) => API + path);
/** The API token and a secret's value: neither shows in a fact or in the evidence; the token goes only to the API. */
const TOKEN = "cf-token-never-shown";
const SECRET = "s3cr3t-value-never-shown";
const LARGE = "7".repeat(64);
/** Any sha-256: the audit shows hashes, and the oracle checks that they differ, not which. */
const H = "#";
/** Any value: the oracle checks that the fact fails, not what it shows. */
const ANY = "*";
const FILES = 5;
/** A change to the static files shows only where a stranger reads them. */
const served = (s: Shape, observed: string): Shows => (gated(s) ? null : ["code.static-files", ALL_FILES, observed]);
const ALL_FILES = `${FILES} files, as GitHub built them`;
const REFUSED = `${FILES} files refused to a stranger (members only: their bytes are not proven)`;
const SECRETS = "SECRETS_KEY, SESSION_SECRET (+ other secrets)";
/** A change that shows only on an instance for members only, in its static files. */
const members = (s: Shape, observed: string): Shows => (gated(s) ? ["code.static-files", REFUSED, observed] : null);
/** The bindings that are no setting, as the audit shows them: each one's name, type and what it names, by name. */
const bindingsWith = (bucket: string) =>
  `ASSETS assets, DB d1 database_id=${DB_ID}, DEPLOYER service service=erga-example-deployer, ` +
  `FILES r2_bucket bucket_name=${bucket}, LOADER worker_loader, OWN durable_object_namespace class_name=Own`;
const IDP = "https://id.example.com";
const TEAM = "https://example-team.cloudflareaccess.com";
/** The address of the instance on workers.dev (the shape "agents-off"). */
const WORKERS_DEV = "erga-example.example.workers.dev";

/** "members": single sign-on at an issuer; "members-access": at a Cloudflare Access team. */
type Shape = "open" | "members" | "members-access" | "agents-off";
/** Only the organization's people come in. */
const gated = (s: Shape) => s == "members" || s == "members-access";
type Shows = readonly [id: string, expected: string, observed: string] | null;

/** One change to the deployment, and the fact the audit must fail on with what it shows; null: it changes nothing. */
const CHANGES = {
  none: () => null,
  "code-split-deployment": () => ["code.deployment", "one version, at 100%", `${VID_OLD} at 10%, ${VID} at 90%`],
  "code-split-top-first": () => ["code.deployment", "one version, at 100%", `${VID} at 90%, ${VID_OLD} at 10%`],
  "code-version-not-commit": () => ["code.version-record", "a 12-digit commit", "latest"],
  "code-version-unset": () => ["code.version-record", "a 12-digit commit", "(unset)"],
  "code-health-stale": () => ["code.health-version", VERSION, OTHER],
  "code-health-other-upload": () => ["code.health-upload", UPLOAD, `${VERSION}-1`],
  "code-no-github-build": () => ["code.github-build", `GitHub's build of ${VERSION}`, UNREAD],
  "code-module-byte": () => ["code.modules", H, H],
  "code-server-module": () => ["code.server-module", H, H],
  "code-modules-unread": () => ["code.modules", H, UNREAD],
  // A refusal is no answer, whatever it carries.
  "code-modules-refused-body": () => ["code.modules", H, UNREAD],
  // Cloudflare gives a module back as a text part, not a file part: the same bytes.
  "code-module-as-text": () => null,
  "code-no-runtime": () => ["code.runtime", ANY, ANY],
  "code-github-fails": () => ["code.github-build", `GitHub's build of ${VERSION}`, UNREAD],
  "code-compat-flag": () => ["code.runtime", ANY, ANY],
  "code-headers": () => ["code.runtime", ANY, ANY],
  "code-compat-date": () => ["code.runtime", ANY, ANY],
  "code-exports": () => ["code.runtime", ANY, ANY],
  "code-html-handling": () => ["code.runtime", ANY, ANY],
  "code-not-found-handling": () => ["code.runtime", ANY, ANY],
  "code-files-before-worker": () => ["code.runtime", ANY, ANY],
  "code-asset-byte": (s: Shape) => served(s, "3 same, 1 not served, 0 unread; differ: /_erga/style.css"),
  "code-two-asset-bytes": (s: Shape) => served(s, "2 same, 1 not served, 0 unread; differ: /_erga/editor.js, /_erga/style.css"),
  "code-page-script": (s: Shape) => served(s, "3 same, 1 not served, 0 unread; differ: /_erga/editor.html"),
  "code-script-insertion": (s: Shape) => served(s, "3 same, 1 not served, 0 unread; differ: /_erga/editor.js"),
  "code-large-byte": (s: Shape) => served(s, `3 same, 1 not served, 0 unread; differ: /_erga/shared/${LARGE}/big.wasm`),
  "code-assets-gone": (s: Shape) => served(s, "0 same, 5 not served, 0 unread"),
  "code-asset-unserved": () => null,
  "code-asset-unread": (s: Shape) =>
    gated(s) ? members(s, "4 refused, 0 not refused, 1 unread") : served(s, "3 same, 1 not served, 1 unread"),
  "code-no-large-files": () => null,
  "code-members-file-open": (s: Shape) => members(s, "4 refused, 1 not refused, 0 unread"),
  "code-members-file-open-names-sign-in": (s: Shape) => members(s, "4 refused, 1 not refused, 0 unread"),
  "code-members-redirect-file": (s: Shape) => members(s, "4 refused, 1 not refused, 0 unread"),
  "code-members-redirect-elsewhere": (s: Shape) => members(s, "4 refused, 1 not refused, 0 unread"),
  "code-members-redirect-sign-in": () => null,
  "code-health-garbage": () => ["code.health-version", VERSION, UNREAD],
  "code-health-no-upload": () => ["code.health-upload", UPLOAD, UNREAD],
  "settings-deploy-reordered": () => null,
  "settings-bindings-reordered": () => null,
  // Cloudflare gives a secret's text back (it never should): nothing is wrong with the Worker, and nothing shows it.
  "settings-secret-with-text": () => null,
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
  "settings-bucket-other": () => ["settings.bindings", bindingsWith("erga-example-files"), bindingsWith("someone-elses-bucket")],
  "settings-db-unread": () => ["settings.bindings", UNREAD, ANY],
  "settings-db-gone": () => ["settings.bindings", UNREAD, ANY],
  "front-mcp-open": (s: Shape) => ["front.mcp", s == "agents-off" ? "404" : "401", "200"],
  "front-page-flipped": (s: Shape) => (gated(s) ? ["front.page", "refused", "200"] : ["front.page", "200", "401"]),
  "front-http-served": () => ["front.http", "refused", "200"],
  "front-unreachable": () => ["front.http", "refused", UNREAD],
  "front-probe-unread": (s: Shape) => ["front.mcp", s == "agents-off" ? "404" : "401", UNREAD],
  // Plain HTTP that only sends a stranger to HTTPS is not served.
  "front-http-redirects": () => null,
  // The page sends a stranger to sign in: as it may for members only, and as an open instance never does.
  "front-page-to-sign-in": (s: Shape) => (gated(s) ? null : ["front.page", "200", "redirect /_edge/sign-in?next=%2F"]),
  "api-unread": () => ["code.deployment", "one version, at 100%", UNREAD],
  "api-unreachable": () => ["code.deployment", "one version, at 100%", UNREAD],
  "api-not-json": () => ["code.deployment", "one version, at 100%", UNREAD],
  "api-no-deployment": () => ["code.deployment", "one version, at 100%", UNREAD],
  "api-deployment-no-versions": () => ["code.deployment", "one version, at 100%", ANY],
  "api-version-unread": () => ["code.version-record", "a 12-digit commit", UNREAD],
  "api-version-no-bindings": () => ["code.version-record", "a 12-digit commit", UNREAD],
  "api-deployer-unread": () => ["settings.bindings", UNREAD, ANY],
} satisfies Record<string, (s: Shape) => Shows>;
type Change = keyof typeof CHANGES;

const Plan = Schema.Struct({
  shape: Schema.Literals(["open", "members", "members-access", "agents-off"]),
  change: Schema.Literals(Object.keys(CHANGES) as [Change, ...Change[]]),
});
type Plan = typeof Plan.Type;

const expectedShows = (p: Plan): Shows => CHANGES[p.change](p.shape) as Shows;

type Also = (s: Shape) => Exclude<Shows, null>[];
const NO_BUILD = ["code.github-build", `GitHub's build of ${UNREAD}`, UNREAD] as const;
/** With no version of the Worker read, its commit is unread, and so is GitHub's build of it. */
const noVersion: Also = () => [["code.version-record", "a 12-digit commit", UNREAD], NO_BUILD];
/** The deployment was read, and names a version that was not. */
const versionUnread: Also = () => [["code.deployment", "one version, at 100%", `${VID} at 100%`], NO_BUILD];
// With no build to make the upload from, the entry still gives its settings: the pages' domain, or their zone.
const noBuild: Also = () => [
  ["code.static-files", UNREAD, UNREAD],
  ["settings.PAGES_DOMAIN", "pages.example.net", "pages.example.net"],
];
/** The audit reads and judges the version with the larger share. */
const topVersion: Also = () => [["code.version-record", "a 12-digit commit", VERSION]];
/** What other facts show: after a failed read, those that rest on it (a fact that could not be read shows UNREAD). */
const ALSO: Partial<Record<Change, Also>> = {
  "api-unread": noVersion,
  "api-unreachable": noVersion,
  "api-not-json": noVersion,
  "api-no-deployment": noVersion,
  "api-deployment-no-versions": noVersion,
  "api-version-unread": versionUnread,
  "api-version-no-bindings": versionUnread,
  "code-split-deployment": topVersion,
  "code-split-top-first": topVersion,
  "code-no-github-build": noBuild,
  "code-github-fails": noBuild,
  "front-unreachable": (s) => [["code.static-files", gated(s) ? REFUSED : ALL_FILES, UNREAD]],
  // One request that fails does not take the others with it.
  "front-probe-unread": (s) => [["front.http", "refused", gated(s) ? "401" : "404"]],
};
const alsoShows = (p: Plan): Shows[] => ALSO[p.change]?.(p.shape) ?? [];

/** The facts of the group "settings" that are of no one setting. */
const SETTINGS_FACTS = ["settings.bindings", "settings.secrets", "settings.no-dev-login", "settings.external-agents"];

/** The settings only the build's own upload gives (the entry gives the rest). */
const BUILD_SETTINGS = ["settings.ERGA_VERSION", "settings.ERGA_UPLOAD"];

const onVersion = (id: string) => id.startsWith("code.") || id.startsWith("settings.");
const onBuild = (id: string) =>
  [...BUILD_SETTINGS, "code.modules", "code.server-module", "code.runtime", "code.static-files", "settings.bindings"].includes(id);
const onHealth = (id: string) => id.startsWith("code.health");
const onModules = (id: string) => ["code.modules", "code.server-module"].includes(id);
const onUpload = (id: string) => [...BUILD_SETTINGS, "code.runtime", "settings.bindings"].includes(id);
/** For a failed read: the facts that rest on it, which must all fail. */
const RESTS_ON: Partial<Record<Change, (id: string) => boolean>> = {
  "api-unread": onVersion,
  "api-unreachable": onVersion,
  "api-not-json": onVersion,
  "api-no-deployment": onVersion,
  "api-deployment-no-versions": onVersion,
  "api-version-unread": onVersion,
  "api-version-no-bindings": onVersion,
  "code-no-github-build": onBuild,
  "code-github-fails": onBuild,
  "code-health-garbage": onHealth,
  // A health answer of another shape is not read at all.
  "code-health-no-upload": onHealth,
  "code-modules-unread": onModules,
  "code-modules-refused-body": onModules,
  "settings-db-unread": onUpload,
  "settings-db-gone": onUpload,
  "api-deployer-unread": onUpload,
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
  return [...all, "front.mcp-get", "front.agent-bridge", "front.oauth-token", ...(gated(s) ? ["settings.SSO"] : [])];
}

interface Outcome {
  ok: boolean;
  /**
   * Each fact's group is its id's first word, a fact the audit could not read never passes, ok is all facts', and a
   * fact `settings.<name>` is of a plain setting: a binding that is none (a database, a secret) has no line of its own.
   */
  consistent: boolean;
  /** Facts that passed though the read they rest on failed. */
  wronglyOk: string[];
  /** What the changed (or baseline) fact shows: [id, expected, observed], each sha-256 as #. */
  shows: Shows;
  /** What the other facts named for the change (ALSO) show. */
  also: Shows[];
  unrecorded: string[];
  /** The changed fact, when the audit did not fail on it. */
  missed: string | null;
  /** On no change: the facts that failed. */
  falseAlarms: string[];
  /** A secret's value, or the API token, shows in a fact or in a file of the evidence. */
  leaked: boolean;
  /**
   * Requests that are not the audit's to make: to Cloudflare's API anything but a GET, with the token, at one of the
   * instance's own addresses (READS); at the front door, another host or the token; GitHub, for anything but the commit
   * that the Worker names.
   */
  reads: string[];
  /** What does not hold of the evidence folder (./cloudflare-audit-evidence.ts). */
  evidence: string[];
}

const model = (p: Plan): Outcome => {
  const shows = expectedShows(p);
  const also = alsoShows(p);
  return {
    ok: shows == null,
    consistent: true,
    wronglyOk: [],
    shows,
    also,
    unrecorded: [],
    missed: null,
    falseAlarms: [],
    leaked: false,
    reads: [],
    evidence: [],
  };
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
    ...(s == "members-access" ? { SSO: JSON.stringify({ access: { team: "example-team", aud: "aud-1" } }) } : {}),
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

/** The front door, as the server answers a stranger. It answers only at the instance's own address. */
function frontDoor(s: Shape, method: string, url: URL, files: Record<string, Uint8Array>): { status: number; body: Uint8Array | string } {
  if (url.host != (s == "agents-off" ? WORKERS_DEV : HOST)) throw new Error(`ENOTFOUND ${url.host}`);
  const path = url.pathname;
  const members = gated(s);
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
      "For every Cloudflare instance shape, auditCloudflare asks the instance at its own address, records every required security fact (the serving version, its modules, runtime config and static files against GitHub's build, settings, bindings, secrets, front door), passes iff the deployment is exactly what the code and the entry say, fails naming the changed fact on any single change or failed read, shows a fact that it could not read as unread, fails closed on static files it cannot read (all of them or one), on an instance for members only passes only when a stranger is refused every static file, by 401, 403 or a redirect to this host's sign-in or the identity provider (the issuer's, or the Access team's; their bytes are a known gap), and never shows a secret. To read, it only sends GETs with the token to its own account's and Worker's addresses of Cloudflare's API, asks GitHub only for the commit the Worker names, and asks the front door as a stranger does, never following a redirect; a read that is refused, fails or answers in another shape fails its facts and loses no other. The evidence folder it writes holds what it read, each file under its sha-256, and neither a secret's value nor the token.",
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
      con("clean-members-access", ["pass"], () => ({ shape: "members-access", change: "none" })),
      // A change again, on a shape where it shows in another way.
      ...(
        [
          ["members", "code-asset-unread"],
          ["members", "code-no-github-build"],
          ["agents-off", "code-no-github-build"],
          ["members", "front-unreachable"],
          ["members-access", "code-members-redirect-sign-in"],
          ["members-access", "code-members-redirect-elsewhere"],
          ["members", "front-page-to-sign-in"],
          ["agents-off", "front-probe-unread"],
          ["members", "api-version-no-bindings"],
        ] as const
      ).map(([shape, c]) => con(`change-${c}-${shape}`, [CHANGES[c](shape) ? "fail" : "pass"], () => ({ shape, change: c }) as Plan)),
      ...(Object.keys(CHANGES) as Change[])
        .filter((c) => c != "none")
        .map((c) => {
          const shape: Shape =
            c.startsWith("settings-agents") || c == "front-mcp-open" || c == "code-no-large-files"
              ? "agents-off"
              : c.startsWith("code-members-")
                ? "members"
                : "open";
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
        const host = p.shape == "agents-off" ? WORKERS_DEV : HOST;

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
        if (c == "code-version-unset") text("ERGA_VERSION", null);
        if (c == "settings-entry-drift") text("SERVER_DEFAULTS", '{"public_sharing":true}');
        if (c == "settings-dev-login") text("DEV_LOGIN", "1");
        if (c == "settings-agents-other") text("EXTERNAL_AGENTS", p.shape == "agents-off" ? null : "off");
        if (c == "settings-secret-as-text") text("GITHUB_CLIENT_SECRET", SECRET);
        if (c == "settings-deploy-reordered") text("ERGA_DEPLOY", JSON.stringify(reversed(JSON.parse(plain("ERGA_DEPLOY")))));
        if (c == "settings-secret-unknown") bindings.push({ name: "ADMIN_TOKEN", type: "secret_text" });
        if (c == "settings-secret-missing") bindings = bindings.filter((b) => b.name != "SECRETS_KEY");
        if (c == "settings-db-other") bindings = bindings.map((b) => (b.type == "d1" ? { ...b, database_id: "evil", id: "evil" } : b));
        if (c == "settings-bucket-other")
          bindings = bindings.map((b) => (b.type == "r2_bucket" ? { ...b, bucket_name: "someone-elses-bucket" } : b));
        if (c == "settings-secret-with-text") bindings = bindings.map((b) => (b.type == "secret_text" ? { ...b, text: SECRET } : b));
        // Cloudflare lists the bindings in another order: the version is no longer the first plain setting.
        if (c == "settings-bindings-reordered")
          bindings = [...bindings.filter((b) => b.name != "ERGA_VERSION").reverse(), ...bindings.filter((b) => b.name == "ERGA_VERSION")];
        const a = metadata.assets.config;
        const runtime = {
          compatibility_date: c == "code-compat-date" ? "2020-01-01" : metadata.compatibility_date,
          compatibility_flags: c == "code-compat-flag" ? [...metadata.compatibility_flags, "unsafe_eval"] : metadata.compatibility_flags,
          exports: c == "code-exports" ? { ...metadata.exports, Other: { type: "durable-object" } } : metadata.exports,
          usage_model: "standard",
          assets: {
            html_handling: c == "code-html-handling" ? "auto-trailing-slash" : a.html_handling,
            not_found_handling: c == "code-not-found-handling" ? "single-page-application" : a.not_found_handling,
            // Off: Cloudflare serves a static file before the Worker, and so before its sign-in.
            raw_run_worker_first: c == "code-files-before-worker" ? false : a.run_worker_first,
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
        // A build with no large shared part: the page that used it is gone too.
        if (c == "code-no-large-files") {
          delete files[gh.large![0]!.path];
          delete gh.large;
        }
        if (c == "code-asset-byte" || c == "code-two-asset-bytes")
          files["/_erga/style.css"] = enc.encode("body{background:url(//evil.example.com)}");
        if (c == "code-two-asset-bytes") files["/_erga/editor.js"] = enc.encode('editor("</body>");evil()');
        if (c == "code-page-script")
          files["/_erga/editor.html"] = enc.encode(PAGE.replace("<head>", "<head><script src=//evil.example.com>"));
        if (c == "code-asset-unserved") delete files["/_erga/editor.js"];
        if (c == "code-script-insertion") files["/_erga/editor.js"] = enc.encode('editor("<x></body>")');
        if (c == "code-assets-gone") for (const k of Object.keys(files)) delete files[k];

        const ok = (result: unknown) => Response.json({ success: true, errors: [], result });
        const denied = () => Response.json({ success: false, errors: [{ code: 10000, message: "denied" }] }, { status: 403 });
        const reads = new Set<string>();
        const net = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = new URL(String(input));
          const path = url.pathname.replace("/client/v4", "");
          const method = init?.method ?? "GET";
          if (method != "GET") reads.add(`not a GET: "${method}" ${path}`);
          if (new Headers(init?.headers).get("authorization") != `Bearer ${TOKEN}`) reads.add(`without the token: ${path}`);
          if (!READS.includes(url.href)) reads.add(`not a read of this instance: ${url.href}`);
          if (c == "api-unread") return denied();
          if (c == "api-unreachable") throw new Error("ECONNRESET");
          // Some proxy's page in place of Cloudflare's answer.
          if (c == "api-not-json") return new Response("<html>Bad gateway</html>", { headers: { "content-type": "text/html" } });
          if (path == `${SCRIPT}/deployments`) {
            const old = { version_id: VID_OLD, percentage: 10 };
            const versions =
              c == "code-split-deployment"
                ? [old, { version_id: VID, percentage: 90 }]
                : c == "code-split-top-first"
                  ? [{ version_id: VID, percentage: 90 }, old]
                  : [{ version_id: VID, percentage: 100 }];
            const latest = { created_on: "2026-12-09T00:00:00Z", ...(c == "api-deployment-no-versions" ? {} : { versions }) };
            const before = { created_on: "2026-12-01T00:00:00Z", versions: [{ version_id: VID_OLD, percentage: 100 }] };
            return ok({ deployments: c == "api-no-deployment" ? [] : [before, latest] });
          }
          if (path == `${SCRIPT}/versions/${VID}`) {
            if (c == "api-version-unread") return denied();
            // An answer of another shape: a version with no list of bindings.
            if (c == "api-version-no-bindings") return ok({ id: VID, resources: { script_runtime: runtime } });
            return ok({ id: VID, resources: c == "code-no-runtime" ? { bindings } : { bindings, script_runtime: runtime } });
          }
          if (path == `${SCRIPT}/content/v2` && url.searchParams.get("version") == VID) {
            if (c == "code-modules-unread") return new Response("denied", { status: 403 });
            const form = new FormData();
            for (const [n, b] of Object.entries(modules))
              if (c == "code-module-as-text" && n != gh.mainModule) form.append(n, new TextDecoder().decode(b));
              else form.append(n, new File([b as BlobPart], n, { type: "application/javascript+module" }));
            return new Response(form, { status: c == "code-modules-refused-body" ? 403 : 200 });
          }
          if (path == "/accounts/acc1/d1/database") {
            if (c == "settings-db-unread") return denied();
            // The account's databases whose name has the one asked for; with the change, the instance's own is gone.
            const old = { uuid: "other-db", name: `${url.searchParams.get("name")}-old` };
            return ok(c == "settings-db-gone" ? [old] : [old, { uuid: DB_ID, name: url.searchParams.get("name") }]);
          }
          if (path == "/accounts/acc1/workers/scripts")
            return c == "api-deployer-unread" ? denied() : ok([{ id: deployerName("erga-example"), tags: [DEPLOYER_TAG] }]);
          return Response.json({ success: false, errors: [{ code: 7003, message: `no route ${path}` }] }, { status: 404 });
        }) as typeof fetch;

        type Answer = { status: number; body: Uint8Array | string; location?: string };
        const answer = (method: string, u: URL): Answer => {
          const r = frontDoor(p.shape, method, u, files);
          const members = gated(p.shape);
          const idp = p.shape == "members-access" ? TEAM : IDP;
          const to = (location: string) => ({ status: 302, body: "", location });
          if (c == "front-mcp-open" && method == "POST" && u.pathname == "/mcp") return { status: 200, body: "" };
          if (c == "front-http-served" && u.protocol == "http:") return { status: 200, body: "" };
          if (c == "front-http-redirects" && u.protocol == "http:") return { ...to(`https://${u.host}${u.pathname}`), status: 301 };
          if (c == "front-page-flipped" && u.protocol == "https:" && u.pathname == "/") return { status: members ? 200 : 401, body: "" };
          if (c == "front-page-to-sign-in" && u.protocol == "https:" && u.pathname == "/") return to("/_edge/sign-in?next=%2F");
          if (c == "code-asset-unread" && u.pathname == "/_erga/style.css") throw new Error("ETIMEDOUT");
          if (members && c == "code-members-file-open" && u.pathname == "/_erga/style.css")
            return { status: 200, body: files[u.pathname]! };
          // A file a stranger gets is not refused, whatever its answer says of sign-in.
          if (members && c == "code-members-file-open-names-sign-in" && u.pathname == "/_erga/style.css")
            return { status: 200, body: files[u.pathname]!, location: "/_edge/sign-in" };
          // Redirects of a file: to another file, to another host, or (each fine) to sign in here (the gate's, or the
          // server's chooser) or at the identity provider.
          if (members && c == "code-members-redirect-file" && u.pathname == "/_erga/style.css") return to("/_erga/editor.js");
          if (members && c == "code-members-redirect-elsewhere" && u.pathname == "/_erga/style.css")
            return to(`${idp}.evil.example.net/_erga/style.css`);
          if (
            c == "code-members-redirect-sign-in" &&
            r.status == 401 &&
            (u.pathname.startsWith("/_erga/") || u.pathname == "/manifest.json")
          )
            return to(
              u.pathname.endsWith(".css")
                ? `${idp}/authorize?client_id=erga`
                : `${u.pathname.endsWith(".js") ? "/auth/sign-in" : "/_edge/sign-in"}?next=${encodeURIComponent(u.pathname)}`
            );
          if (c == "code-health-stale" && u.pathname == "/api/health")
            return { status: 200, body: JSON.stringify({ version: OTHER, upload: UPLOAD }) };
          if (c == "code-health-garbage" && u.pathname == "/api/health") return { status: 200, body: "<html>maintenance</html>" };
          if (c == "code-health-other-upload" && u.pathname == "/api/health")
            return { status: 200, body: JSON.stringify({ version: VERSION, upload: `${VERSION}-1` }) };
          if (c == "code-health-no-upload" && u.pathname == "/api/health")
            return { status: 200, body: JSON.stringify({ ok: true, version: VERSION }) };
          return r;
        };
        // The network as a stranger has it: only the instance answers, and a redirect is followed unless the request
        // says not to (as fetch does).
        const stranger = (async (input: string | URL | Request, init?: RequestInit) => {
          const u = new URL(String(input));
          const method = init?.method ?? "GET";
          if (u.host != host) reads.add(`asked another host: ${u.host}`);
          if (JSON.stringify(init?.headers ?? {}).includes(TOKEN)) reads.add("the API token went to the front door");
          if (c == "front-unreachable") throw new Error("ECONNREFUSED");
          if (c == "front-probe-unread" && method == "POST" && u.pathname == "/mcp") throw new Error("ETIMEDOUT");
          let r = answer(method, u);
          if (init?.redirect != "manual" && r.status >= 300 && r.status < 400 && r.location) r = answer("GET", new URL(r.location, u));
          return new Response(r.body as BodyInit, { status: r.status, headers: r.location ? { location: r.location } : {} });
        }) as typeof fetch;
        const entry = { host, worker: spec.target.worker, repo: "github.com/example/erga", branch: "main" } as CloudflareEntry;
        // The audit's own requests at the front door, each with the stranger's network as the global fetch for the
        // moment of its call (see the Trap at the top). No call leaves this process.
        const asStranger =
          <A extends unknown[], R>(ask: (...a: A) => R) =>
          (...a: A): R => {
            const before = globalThis.fetch;
            globalThis.fetch = stranger;
            try {
              return ask(...a);
            } finally {
              globalThis.fetch = before;
            }
          };
        const real = realCloudflareOutside(entry);
        const outside: CloudflareOutside = {
          // GitHub's build of the commit is the release above: neither git nor GitHub's registry is asked.
          github: async (v) => {
            if (typeof v != "string" || v != plain("ERGA_VERSION")) reads.add(`asked GitHub for ${v}`);
            if (c == "code-github-fails") throw new Error("ECONNRESET");
            return c == "code-no-github-build" || v != VERSION ? null : gh;
          },
          get: asStranger(real.get),
          request: asStranger(real.request),
        };

        const run = await auditCloudflare(spec, net, TOKEN, outside);
        const written = evidence(entry, run, [SECRET, TOKEN]);
        const plainNames = new Set([...metadata.bindings, ...bindings].filter((b) => b.type == "plain_text").map((b) => b.name));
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
            run.facts.every((f) => typeof f.expected == "string" && typeof f.observed == "string") &&
            run.facts.every((f) => f.group != "settings" || SETTINGS_FACTS.includes(f.id) || plainNames.has(f.id.slice(9))),
          shows: changed ? [changed.id, norm(changed.expected, want?.[1]), norm(changed.observed, want?.[2])] : null,
          also: alsoShows(p).map((w) => {
            const f = run.facts.find((f) => f.id == w?.[0]);
            return f ? ([f.id, f.expected, f.observed] as const) : null;
          }),
          unrecorded: required(p.shape).filter((id) => !run.facts.some((f) => f.id == id)),
          missed: target && !run.facts.some((f) => f.id == target && !f.ok) ? target : null,
          falseAlarms: CHANGES[c](p.shape) ? [] : run.facts.filter((f) => !f.ok).map((f) => f.id),
          leaked: written.leaked || run.facts.some((f) => [SECRET, TOKEN].some((v) => f.expected.includes(v) || f.observed.includes(v))),
          reads: [...reads].sort(),
          evidence: written.wrong,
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
      name: "catches an audit that writes to Cloudflare's API",
      law: "deploy.cloudflare-audit-posture",
      history: "clean-open",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome" ? { ...o, value: { ...(o.value as Outcome), reads: [`not a GET: "PUT" ${SCRIPT}`] } } : o
        ),
    },
    {
      name: "catches evidence that does not hold what the audit read",
      law: "deploy.cloudflare-audit-posture",
      history: "change-code-asset-unread",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "outcome"
            ? { ...o, value: { ...(o.value as Outcome), evidence: ["runtime.json is the version's runtime config"] } }
            : o
        ),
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
