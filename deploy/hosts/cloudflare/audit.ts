// `bun erga audit <host>` on Cloudflare: reads the instance with read-only calls (Cloudflare's API, GitHub's build of
// the running commit, and a stranger's requests at the front door), lets posture.ts judge each fact, and writes the
// evidence folder. It changes nothing.

import * as Effect from "effect/Effect";
import { type Fact, factsText, fileList, githubBuild, sha256, shown, UNREAD, writeEvidenceFiles } from "../../audit.ts";
import type { CloudflareEntry } from "../../cli/config.ts";
import type { Release } from "../../deployer/release-format.ts";
import { cloudflareProbes, type FrontAnswer, type FrontProbe } from "../../live/front.ts";
import { hasDeployer } from "./deployer/cloudflare.ts";
import type { Fetch } from "../../deployer/http.ts";
import { Cloudflare } from "./deployer/cloudflare-api.ts";
import type { CloudflareSpec } from "./deployer/worker-form.ts";
import { agentsOf, type Binding, hostOf, judge, membersOnly, type Observed, releaseFiles, type Served } from "./posture.ts";

/** What the audit reads besides Cloudflare's API: GitHub's build of a commit, and a stranger's requests. */
export interface CloudflareOutside {
  /** GitHub's build of the commit whose first 12 digits are `version`, or null. */
  github: (version: string) => Promise<Release | null>;
  /** A file at the front door, with no sign-in. */
  get: (url: string) => Promise<Served>;
  /** One request with no sign-in, never following a redirect. */
  request: (p: FrontProbe) => Promise<FrontAnswer>;
}

export const realCloudflareOutside = (entry: CloudflareEntry): CloudflareOutside => ({
  github: (version) => githubBuild(entry.repo, entry.branch, version),
  get: async (url) => {
    const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(30_000) });
    return { status: r.status, bytes: new Uint8Array(await r.arrayBuffer()), location: r.headers.get("location") };
  },
  request: async (p) => {
    const r = await fetch(p.url, { method: p.method, headers: p.headers, redirect: "manual", signal: AbortSignal.timeout(15_000) });
    await r.body?.cancel();
    return { status: r.status, location: r.headers.get("location") };
  },
});

const orNull = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);

/** The version's modules, as Cloudflare gives them back (multipart): the sha-256 of each, by name. */
async function readModules(net: Fetch, token: string, script: string, versionId: string): Promise<Record<string, string>> {
  const r = await net(`https://api.cloudflare.com/client/v4${script}/content/v2?version=${versionId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`Cloudflare answered ${r.status} for the Worker's modules`);
  const out: Record<string, string> = {};
  for (const [name, part] of (await r.formData()).entries())
    out[name] = sha256(typeof part == "string" ? part : new Uint8Array(await (part as Blob).arrayBuffer()));
  return out;
}

/** Reads everything the audit checks for the instance (only reads: Cloudflare's API, GitHub, the front door). */
export async function readObserved(spec: CloudflareSpec, net: Fetch, token: string, outside: CloudflareOutside): Promise<Observed> {
  const cf = new Cloudflare(token, net);
  const t = spec.target;
  const acc = `/accounts/${t.account}`;
  const script = `${acc}/workers/scripts/${t.worker}`;
  const host = hostOf(spec);
  const deployment = await orNull(
    cf
      .call<{ deployments?: { created_on: string; versions?: { version_id: string; percentage: number }[] }[] }>(
        "GET",
        `${script}/deployments`,
        `read ${t.worker}'s deployments`
      )
      .then((r) => {
        const latest = [...(r?.deployments ?? [])].sort((x, y) => Date.parse(y.created_on) - Date.parse(x.created_on))[0];
        return latest ? (latest.versions ?? []).map((v) => ({ id: v.version_id, percentage: v.percentage })) : null;
      })
  );
  const top = [...(deployment ?? [])].sort((a, b) => b.percentage - a.percentage)[0]?.id;
  const version = top
    ? await orNull(
        cf
          .call<{ resources?: { bindings?: Binding[]; script_runtime?: Record<string, unknown> } }>(
            "GET",
            `${script}/versions/${top}`,
            `read ${t.worker}'s version`
          )
          .then((v) =>
            v?.resources?.bindings ? { id: top, bindings: v.resources.bindings, runtime: v.resources.script_runtime ?? {} } : null
          )
      )
    : null;
  const commit = version?.bindings.find((b) => b.name == "ERGA_VERSION" && b.type == "plain_text")?.text;
  const [modules, github, databaseId, deployer, health, front] = await Promise.all([
    top ? orNull(readModules(net, token, script, top)) : null,
    commit ? orNull(outside.github(commit)) : null,
    orNull(
      cf
        .call<{ uuid: string; name: string }[]>("GET", `${acc}/d1/database?name=${encodeURIComponent(t.database)}`, "find the database")
        .then((all) => all?.find((d) => d.name == t.database)?.uuid ?? null)
    ),
    orNull(hasDeployer(cf, t)),
    orNull(
      outside.get(`https://${host}/api/health`).then((r) => {
        const h = JSON.parse(new TextDecoder().decode(r.bytes));
        return typeof h?.version == "string" && typeof h?.upload == "string" ? { version: h.version, upload: h.upload } : null;
      })
    ),
    Effect.runPromise(
      Effect.forEach(
        cloudflareProbes(host, membersOnly(spec), agentsOf(spec)),
        (p) => Effect.promise(() => orNull(outside.request(p)).then((a) => [p.id, a] as const)),
        { concurrency: 4 }
      )
    ).then(Object.fromEntries),
  ]);
  const files = github
    ? Object.fromEntries(
        await Effect.runPromise(
          Effect.forEach(
            Object.keys(releaseFiles(github)),
            (path) => Effect.promise(() => orNull(outside.get(`https://${host}${path}`)).then((s) => [path, s] as const)),
            { concurrency: 16 }
          )
        )
      )
    : {};
  return { deployment, version, modules, github, databaseId, deployer, health, files, front };
}

export interface CloudflareAuditRun {
  facts: Fact[];
  observed: Observed;
  ok: boolean;
}

/** The whole audit of a Cloudflare instance: what it read, and every fact. */
export async function auditCloudflare(
  spec: CloudflareSpec,
  net: Fetch,
  token: string,
  outside: CloudflareOutside
): Promise<CloudflareAuditRun> {
  const observed = await readObserved(spec, net, token, outside);
  const facts = judge(spec, observed);
  return { facts, observed, ok: facts.every((f) => f.ok) };
}

export const CLOUDFLARE_EVIDENCE_README = `Erga Cloudflare audit evidence (bun erga audit <host>)

Every file here is listed in SHA256SUMS (sha256sum -c SHA256SUMS). facts.json holds each security fact: what it
should be, what the deployment showed, and whether they agree. The audit passes only if every fact agrees; a fact it
could not read fails.

What it proves, at the moment it ran:
- code: one Worker version serves every request; its public health answer names that version's own upload; its
  modules (read back from Cloudflare's API) and its runtime config are GitHub's own build of its commit (ghcr.io,
  .github/workflows/release.yml); each static file the front door serves is that build's, byte for byte (a page may
  carry the account corner before </body>, which the server's own module puts there). release-github.sha256 and
  release-cloudflare.sha256 list both sides.
- settings: every plain setting and binding is what a deploy of that build gives the instance's entry; the Worker
  holds only known secrets (names only here, never values); no development sign-in; external agents as the entry says.
- front: requests with no sign-in from the auditor's network: agent and API paths are refused, plain HTTP is not
  served, and on an instance for members only, pages are refused.

What it does not prove:
- That GitHub's build is the source: rebuild the commit (bun deploy/pipeline/build.ts) and compare release-github.sha256.
- The static files of an instance for members only: Cloudflare cannot give them back, and a stranger gets none (a
  known gap: that fact proves only that each is refused to a stranger).
- Cloudflare's own settings around the Worker (Access, DNS, WAF), or anything after it ran.
`;

/** Writes the evidence of one audit into `out` (a new folder): the facts, both sides of the release, settings, SHA256SUMS. */
export function writeCloudflareEvidence(out: string, entry: CloudflareEntry, run: CloudflareAuditRun, at: Date): string {
  const o = run.observed;
  const gh = o.github;
  const files: Record<string, string> = {};
  files["facts.json"] = `${JSON.stringify(run.facts, null, 2)}\n`;
  files["facts.txt"] = factsText(run.facts);
  const ghModules = gh ? Object.fromEntries(Object.entries(gh.modules).map(([n, b]) => [`modules/${n}`, sha256(b)])) : null;
  const ghFiles = gh ? Object.fromEntries(Object.entries(releaseFiles(gh)).map(([p, h]) => [`files${p}`, h])) : null;
  files["release-github.sha256"] = gh ? `${fileList({ ...ghModules, ...ghFiles })}\n` : `${UNREAD}\n`;
  const seen: Record<string, string> = {};
  for (const [n, h] of Object.entries(o.modules ?? {})) seen[`modules/${n}`] = h;
  for (const [p, s] of Object.entries(o.files)) seen[`files${p}`] = s ? (s.status == 200 ? sha256(s.bytes) : `(${s.status})`) : UNREAD;
  files["release-cloudflare.sha256"] = `${fileList(seen)}\n`;
  const bindings = o.version?.bindings ?? null;
  files["settings.json"] = `${JSON.stringify(
    bindings
      ? bindings
          .map((b) =>
            b.type == "plain_text" ? { ...b, text: shown(b.name, b.text) } : b.type == "secret_text" ? { name: b.name, type: b.type } : b
          )
          .sort((a, b) => a.name.localeCompare(b.name))
      : UNREAD,
    null,
    2
  )}\n`;
  files["runtime.json"] = `${JSON.stringify(o.version?.runtime ?? UNREAD, null, 2)}\n`;
  files["front.json"] = `${JSON.stringify({ health: o.health, ...o.front }, null, 2)}\n`;
  files["README.txt"] = CLOUDFLARE_EVIDENCE_README;
  const commit = bindings?.find((b) => b.name == "ERGA_VERSION")?.text ?? null;
  files["manifest.json"] = `${JSON.stringify(
    { host: entry.host, worker: entry.worker, version: o.version?.id ?? null, commit, at: at.toISOString(), ok: run.ok },
    null,
    2
  )}\n`;
  return writeEvidenceFiles(out, files);
}
