// What `bun erga audit` decides about a Cloudflare instance, apart from the reads that feed it (audit.ts does the IO):
// each security fact as what it should be beside what the deployment showed, and whether they agree.
//
//   code      the Worker version that serves every request: its modules, its runtime config and the static files it
//             serves are GitHub's own build of its commit (ghcr.io, .github/workflows/release.yml), and its public
//             health answer is this very upload
//   settings  every plain setting and binding is what a deploy of that build gives the instance's entry
//             (worker-form.ts, workerMetadata), the Worker holds only the known secrets, and no development sign-in
//   front     what a stranger's requests get at the front door, with no sign-in
//
// Facts, settings and the evidence's form are shared with AWS's audit (deploy/audit.ts).
//
// Trap: Cloudflare has no way to read back a version's static files: they are checked through the front door. On an
// instance only for members (SSO) a stranger gets none of them: a known gap, where the fact proves only that the gate
// refuses each one.

import { SIGN_IN } from "../../../gate/core.ts";
import type { Release } from "../../deployer/release-format.ts";
import {
  canonical,
  type Fact,
  fact,
  fileList,
  parseJson,
  SECRET_NAMES,
  SECRETS_REQUIRED,
  settingFacts,
  sha256,
  shown,
  UNREAD,
} from "../../audit.ts";
import { cloudflareProbes, type FrontAnswer, frontFacts } from "../../live/front.ts";
import { type CloudflareSpec, deployFacts, servedAssets, workerMetadata } from "./deployer/worker-form.ts";

/** One binding of a Worker version, as Cloudflare's API gives it (a secret's text never). */
export type Binding = { name: string; type: string; text?: string } & Record<string, unknown>;

/** The Worker version that serves the requests, as Cloudflare's API gives it. */
export interface WorkerVersion {
  id: string;
  bindings: Binding[];
  /** Its `resources.script_runtime`: compatibility, exports, and the static files' config. */
  runtime: Record<string, any>;
}

/** A file as the front door served it. */
export interface Served {
  status: number;
  bytes: Uint8Array;
  /** A redirect's Location header, as sent. */
  location?: string | null;
}

/** Everything the audit read from the deployment. Null: the read failed or found nothing. */
export interface Observed {
  /** The latest deployment's versions, each with its share of the requests. */
  deployment: { id: string; percentage: number }[] | null;
  version: WorkerVersion | null;
  /** sha-256 of each of the version's modules, by name. */
  modules: Record<string, string> | null;
  /** GitHub's build of the running commit. */
  github: Release | null;
  /** The id of the instance's D1 database, by its name. */
  databaseId: string | null;
  /** Whether the account has the instance's deployer (the Worker then binds it). */
  deployer: boolean | null;
  /** The public health answer. */
  health: { version: string; upload: string } | null;
  /** Each of the build's static files (and large shared parts) as the front door served it, by path. */
  files: Record<string, Served | null>;
  front: Record<string, FrontAnswer | null>;
}

/** The public health answer (/api/health) as the audit reads it: its version and upload, or null (not a 200 with both). */
export function healthOf(s: Served): Observed["health"] {
  // (Only the answer itself: a redirect, an error page or a sign-in page says nothing of the version.)
  if (s.status != 200) return null;
  const h = parseJson(new TextDecoder().decode(s.bytes));
  return typeof h?.version == "string" && typeof h?.upload == "string" ? { version: h.version, upload: h.upload } : null;
}

/** Whether only the organization's people come in (SSO), and the external agents' mode as the server reads it. */
export const membersOnly = (spec: CloudflareSpec) => !!spec.settings.SSO?.trim();
export const agentsOf = (spec: CloudflareSpec) => spec.settings.EXTERNAL_AGENTS?.trim().toLowerCase() || "oauth";
export const hostOf = (spec: CloudflareSpec) =>
  spec.target.app.kind == "domain" ? spec.target.app.hostname : `${spec.target.worker}.${spec.target.subdomain}.workers.dev`;

/** The paths of the build's files to read at the front door, with the sha-256 each must have. */
export function releaseFiles(release: Release): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [path, bytes] of Object.entries(servedAssets(release))) out[path] = sha256(bytes);
  for (const f of release.large ?? []) out[f.path] = f.sha256;
  return out;
}

/**
 * How a file served compares with the build's: "same", "not served" (404), "differs", or null (no answer, or one
 * that refuses a stranger). A page may differ only by what the server puts before its </body> (the account corner:
 * server/pages/account-menu.ts), and the server's own code is checked by its module.
 */
export function servedAs(path: string, want: Uint8Array | undefined, wantHash: string, got: Served | null | undefined) {
  if (!got || (got.status != 200 && got.status != 404)) return null;
  if (got.status == 404) return "not served";
  if (sha256(got.bytes) == wantHash) return "same";
  if (!want || !path.endsWith(".html")) return "differs";
  const w = new TextDecoder().decode(want);
  const g = new TextDecoder().decode(got.bytes);
  const k = w.lastIndexOf("</body>");
  return k >= 0 && g.length > w.length && g.startsWith(w.slice(0, k)) && g.endsWith(w.slice(k)) ? "same" : "differs";
}

/**
 * Where a redirect may send a stranger who asks for a file of an instance for members only: this host's sign-in (the
 * gate's, or the server's chooser), or the organization's identity provider (the "oidc" issuer's authorize address, or
 * the Access team's).
 */
export function signInOrigins(spec: CloudflareSpec): { paths: string[]; idp: string | null } {
  const sso = parseJson(spec.settings.SSO ?? "") as { oidc?: { authorize?: unknown }; access?: { team?: unknown } } | null;
  const authorize = sso?.oidc?.authorize;
  const team = sso?.access?.team;
  const idp = URL.canParse(String(authorize))
    ? new URL(String(authorize)).origin
    : typeof team == "string" && /^[a-z0-9-]+$/.test(team)
      ? `https://${team}.cloudflareaccess.com`
      : null;
  return { paths: [SIGN_IN, "/auth/sign-in"], idp };
}

/** Whether an answer to a stranger's request of `url` keeps them out: 401, 403, or a redirect to sign in (signInOrigins). */
export function toSignIn(
  host: string,
  to: ReturnType<typeof signInOrigins>,
  url: string,
  s: { status: number; location?: string | null }
): boolean {
  if (s.status == 401 || s.status == 403) return true;
  if (s.status < 300 || s.status >= 400 || !s.location || !URL.canParse(s.location, url)) return false;
  const u = new URL(s.location, url);
  return u.origin == `https://${host}` ? to.paths.includes(u.pathname) : u.origin == to.idp;
}

/**
 * Where a stranger's plain http request may go: a 4xx, or a redirect to this host (its https, as a rule), or, members
 * only, the organization's identity provider. Never another site.
 */
export function httpKeptHere(host: string, idp: string | null, url: string, s: { status: number; location?: string | null }): boolean {
  if (s.status >= 400 && s.status < 500) return true;
  if (s.status < 300 || s.status >= 400 || !s.location || !URL.canParse(s.location, url)) return false;
  const u = new URL(s.location, url);
  return u.host == host || u.origin == idp;
}

/**
 * The static files of an instance for members only, a known gap: Cloudflare gives no static file back, and the gate
 * refuses a stranger each one, so their bytes are not proven. The fact proves only that each is refused (401, 403, or
 * a redirect to sign in: signInOrigins), and fails on one a stranger gets, a redirect anywhere else (the file, or
 * another one), or one that could not be read.
 */
export function refusedFiles(
  host: string,
  to: ReturnType<typeof signInOrigins>,
  got: [path: string, served: Served | null | undefined][] | null
): Fact {
  const n = got?.length ?? 0;
  const r = got?.filter(([path, s]) => s && toSignIn(host, to, `https://${host}${path}`, s)).length ?? 0;
  const unread = got?.filter(([, s]) => !s).length ?? 0;
  const want = `${n} files refused to a stranger (members only: their bytes are not proven)`;
  return fact(
    "code.static-files",
    "code",
    got ? want : UNREAD,
    got && unread < n ? (r == n ? want : `${r} refused, ${n - r - unread} not refused, ${unread} unread`) : null
  );
}

const BINDING_KEYS = ["class_name", "database_id", "bucket_name", "service"];
/** A binding that is no setting, as one line: its name, type, and what it names. */
const bindingLine = (b: Record<string, unknown>) =>
  [b.name, b.type, ...BINDING_KEYS.flatMap((k) => (b[k] != null ? [`${k}=${b[k]}`] : []))].join(" ");
const isSetting = (b: { type?: unknown }) => b.type == "plain_text" || b.type == "secret_text";

/** The runtime config as the audit compares it: the static files' headers by their hash. */
const runtimeLine = (r: {
  compatibility_date?: string;
  compatibility_flags?: string[];
  exports?: unknown;
  html_handling?: string;
  not_found_handling?: string;
  run_worker_first?: unknown;
  headers?: string;
}) =>
  canonical({
    compatibility_date: r.compatibility_date ?? null,
    compatibility_flags: r.compatibility_flags ?? [],
    exports: r.exports ?? {},
    html_handling: r.html_handling ?? null,
    not_found_handling: r.not_found_handling ?? null,
    run_worker_first: r.run_worker_first ?? null,
    headers: sha256(r.headers ?? ""),
  });

/** The upload a deploy of `release` makes for the instance (workerMetadata), or null when it can't be made. */
function expectedUpload(release: Release, spec: CloudflareSpec, dbId: string, upload: string, deployer: boolean) {
  try {
    return workerMetadata(release, spec, { dbId, assetsJwt: "", upload, deployer });
  } catch {
    return null;
  }
}

/** Every fact the audit checks for the instance whose spec is `spec`, from what it read. */
export function judge(spec: CloudflareSpec, seen: Observed): Fact[] {
  const v = seen.version;
  const text = v ? Object.fromEntries(v.bindings.flatMap((b) => (b.type == "plain_text" ? [[b.name, b.text ?? ""]] : []))) : null;
  const version = text?.ERGA_VERSION ?? null;
  const gh = seen.github;
  const facts: Fact[] = [];

  // code: one version serves every request, it is the upload that answers, and it is GitHub's build of its commit.
  const d = seen.deployment;
  facts.push(
    fact(
      "code.deployment",
      "code",
      "one version, at 100%",
      d?.map((x) => `${x.id} at ${x.percentage}%`).join(", "),
      d?.length == 1 && d[0]!.percentage == 100 && d[0]!.id == v?.id
    )
  );
  facts.push(
    fact("code.version-record", "code", "a 12-digit commit", v ? (version ?? "(unset)") : null, !!version && /^[0-9a-f]{12}$/.test(version))
  );
  facts.push(fact("code.health-version", "code", version ?? UNREAD, seen.health?.version));
  facts.push(fact("code.health-upload", "code", text?.ERGA_UPLOAD ?? UNREAD, seen.health?.upload));
  facts.push(fact("code.github-build", "code", `GitHub's build of ${version ?? UNREAD}`, gh ? `GitHub's build of ${gh.version}` : null));
  const ghModules = gh ? Object.fromEntries(Object.entries(gh.modules).map(([n, b]) => [n, sha256(b)])) : null;
  facts.push(
    fact("code.modules", "code", ghModules ? sha256(fileList(ghModules)) : UNREAD, seen.modules ? sha256(fileList(seen.modules)) : null)
  );
  facts.push(
    fact("code.server-module", "code", (gh && ghModules?.[gh.mainModule]) ?? UNREAD, gh ? seen.modules?.[gh.mainModule] : undefined)
  );
  const upload =
    gh && seen.databaseId != null && seen.deployer != null && text
      ? expectedUpload(gh, spec, seen.databaseId, text.ERGA_UPLOAD ?? "", seen.deployer)
      : null;
  const a = upload?.assets.config;
  const wantRuntime = upload
    ? runtimeLine({
        compatibility_date: upload.compatibility_date,
        compatibility_flags: upload.compatibility_flags,
        exports: upload.exports,
        html_handling: a!.html_handling,
        not_found_handling: a!.not_found_handling,
        run_worker_first: a!.run_worker_first,
        headers: a!._headers,
      })
    : UNREAD;
  const r = v?.runtime;
  const seenRuntime = r
    ? runtimeLine({
        compatibility_date: r.compatibility_date,
        compatibility_flags: r.compatibility_flags,
        exports: r.exports,
        html_handling: r.assets?.html_handling,
        not_found_handling: r.assets?.not_found_handling,
        run_worker_first: r.assets?.raw_run_worker_first,
        headers: r.assets?.raw_headers,
      })
    : null;
  facts.push(fact("code.runtime", "code", wantRuntime, seenRuntime));
  const files = gh ? releaseFiles(gh) : null;
  const n = Object.keys(files ?? {}).length;
  if (membersOnly(spec))
    facts.push(refusedFiles(hostOf(spec), signInOrigins(spec), files && Object.keys(files).map((path) => [path, seen.files[path]])));
  else {
    const assets = gh ? servedAssets(gh) : {};
    const tally = { same: 0, "not served": 0, differs: [] as string[], unread: 0 };
    for (const [path, hash] of Object.entries(files ?? {})) {
      const as = servedAs(path, assets[path], hash, seen.files[path]);
      if (as == null) tally.unread++;
      else if (as == "differs") tally.differs.push(path);
      else tally[as]++;
    }
    facts.push(
      fact(
        "code.static-files",
        "code",
        files ? `${n} files, as GitHub built them` : UNREAD,
        files && tally.unread < n
          ? `${tally.same} same, ${tally["not served"]} not served, ${tally.unread} unread${tally.differs.length ? `; differ: ${tally.differs.slice(0, 5).join(", ")}` : ""}`
          : null,
        !!files && tally.same > 0 && tally.unread == 0 && !tally.differs.length
      )
    );
  }

  // settings: each plain setting and binding as a deploy of the build gives them, and the secrets by name only.
  // Without the build's own upload, the entry still gives its settings: each is named, and the rest are unknown.
  const want = upload
    ? Object.fromEntries(upload.bindings.flatMap((b: any) => (b.type == "plain_text" ? [[b.name, b.text]] : [])))
    : {
        ERGA_VERSION: UNREAD,
        ERGA_UPLOAD: UNREAD,
        ERGA_DEPLOY: JSON.stringify(deployFacts(spec.target, spec.settings)),
        ...spec.settings,
        PAGES_DOMAIN: spec.target.pages.domain ?? spec.target.pages.zoneName,
      };
  facts.push(...settingFacts(want, text, !!upload));
  const others = (bs: Record<string, unknown>[]) =>
    bs
      .filter((b) => !isSetting(b))
      .map(bindingLine)
      .sort()
      .join(", ");
  facts.push(fact("settings.bindings", "settings", upload ? others(upload.bindings) : UNREAD, v ? others(v.bindings) : null));
  const secrets = v?.bindings
    .filter((b) => b.type == "secret_text")
    .map((b) => b.name)
    .sort();
  facts.push(
    fact(
      "settings.secrets",
      "settings",
      `${SECRETS_REQUIRED.join(", ")} (+ other secrets)`,
      secrets?.join(", "),
      !!secrets && SECRETS_REQUIRED.every((n) => secrets.includes(n)) && secrets.every((n) => SECRET_NAMES.includes(n))
    )
  );
  facts.push(fact("settings.no-dev-login", "settings", "(unset)", text ? shown("DEV_LOGIN", text.DEV_LOGIN) : null));
  const agents = agentsOf(spec);
  facts.push(fact("settings.external-agents", "settings", agents, text ? text.EXTERNAL_AGENTS?.trim().toLowerCase() || "oauth" : null));

  // front: each request a stranger makes.
  // (A refusal is one on this host: a members-only page sends a stranger to sign in, plain http stays here.)
  const host = hostOf(spec),
    members = membersOnly(spec),
    to = signInOrigins(spec);
  facts.push(
    ...frontFacts(cloudflareProbes(host, members, agents), seen.front, (p, a) =>
      p.id == "front.page" && members
        ? toSignIn(host, to, p.url, a)
        : p.id == "front.http"
          ? httpKeptHere(host, members ? to.idp : null, p.url, a)
          : undefined
    )
  );
  return facts;
}
