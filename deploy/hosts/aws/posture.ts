// What `bun erga audit` decides about an AWS instance, apart from the reads that feed it (audit.ts does the IO): each
// security fact as what it should be beside what the deployment showed, and whether they agree.
//
//   code      the release the machine runs: the three records of its commit agree, and every file it loaded is
//             GitHub's own build of that commit (ghcr.io, .github/workflows/release.yml)
//   edge      the documents' edge functions and the private agent's nginx conf (audit.ts, the setup bundle), and the
//             edge build setup installed is the one the running release was built with
//   settings  every plain setting the server runs with is what the instance's entry deploys (awsVars), the stack's
//             Parameter Store folder holds only the secrets, and the security settings hold on company sign-in
//   network   the machine's firewall, the load balancer's rules and idle timeout (< celld keep-alive), and no public address
//   front     what a stranger's requests get at the front door, with no sign-in
//
// Facts, settings and the evidence's form are shared with Cloudflare's audit (deploy/audit.ts).

import * as Effect from "effect/Effect";
import type { Release } from "../../deployer/release-format.ts";
import { awsVars } from "./deployer/aws.ts";
import { celldProject } from "./deployer/celld.ts";
import { CELLD_KEEP_ALIVE_SECONDS } from "./template-alb.ts";
import type { AwsEntry } from "../../cli/config.ts";
import { type FrontAnswer, frontFacts, frontProbes } from "../../live/front.ts";
import { type Fact, fact, fileList, parseJson, shown, SECRET_NAMES, SECRETS_REQUIRED, settingFacts, sha256, UNREAD } from "../../audit.ts";

/** The machine's running release, as the machine itself reads it (audit.ts, machineReleaseScript). */
export interface MachineRelease {
  /** The last line of the machine's list of loads. */
  deployed: string | null;
  /** The version in the server's own health answer on the loopback. */
  health: string | null;
  /** sha-256 of each file of the kept celld project (its last healthy load), wrangler.json left out. */
  files: Record<string, string>;
  /** The kept project's wrangler.json, as text (plain settings only: the machine adds the secrets at load). */
  wrangler: string | null;
}

/** Everything the audit read from the deployment. Null: the read failed or found nothing. */
export interface Observed {
  /** The deploy record of the running release (`/erga-live/<stack>`). */
  live: string | null;
  /** The edge build setup installed (`/erga-gate/<stack>/installed`). */
  gateInstalled: string | null;
  machine: MachineRelease | null;
  /** GitHub's build of the running commit. */
  github: Release | null;
  /** The stack's Parameter Store folder: each parameter's name and type, never a value. */
  params: { name: string; type: string }[] | null;
  /** The stack's load balancer (its ARN), on company sign-in. */
  albArn: string | null;
  /** The load balancer's `idle_timeout.timeout_seconds` attribute, on company sign-in. */
  albIdleTimeoutSeconds: number | null;
  /** The machine's public IPv4 address: "" for none. */
  publicIp: string | null;
  /** What resolves for the private agent host on the public internet: [] for nothing. */
  privateHostAddresses: string[] | null;
  /** Each front probe's answer, by its id. */
  front: Record<string, FrontAnswer | null>;
}

/** The release's files as celld loads them (celld.ts, celldProject), wrangler.json left out: their sha-256 by path. */
export function releaseFiles(release: Release): Record<string, string> {
  const out: Record<string, string> = {};
  if (release.celld) out["index.js"] = sha256(release.celld);
  for (const [path, bytes] of Object.entries(release.assets)) out[`assets${path}`] = sha256(bytes);
  for (const f of release.large ?? []) out[`assets${f.path}`] = f.bytes ? sha256(f.bytes) : f.sha256;
  for (const [name, sql] of Object.entries(release.migrations)) out[`migrations/${name}`] = sha256(sql);
  return out;
}

/**
 * The plain settings a deploy of `version` gives the instance (deployer/aws.ts, awsVars), over the release's own (null:
 * GitHub's build could not be read, so the release's own are unknown).
 */
export function expectedVars(entry: AwsEntry, release: Release | null, version: string): { vars: Record<string, string>; own: boolean } {
  const own: Record<string, string> = {};
  for (const [name, b] of Object.entries(release?.worker.env ?? {})) if (b.type == "text") own[name] = b.value ?? "";
  return { vars: { ...own, ...awsVars({ kind: "aws", ...entry.aws }, entry.vars, version) }, own: !!release };
}

/** Whether the instance signs people in through its AWS load balancer (SSO's `alb`). */
export const onAlb = (entry: AwsEntry) => !!parseJson(entry.vars.SSO)?.alb;

const isPrivateAddress = (ip: string) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|fd|fc)/i.test(ip);

/**
 * Every fact the audit checks for `entry`, from what it read. `edge`: the setup bundle's comparison (audit.ts,
 * compareAuditBundle) as facts.
 */
export function judge(entry: AwsEntry, seen: Observed, edge: Fact[], signInAt: string | null): Fact[] {
  const alb = onAlb(entry);
  const version = seen.live;
  const m = seen.machine;
  const gh = seen.github;
  const facts: Fact[] = [];

  // code: the three records of the running commit, then each file against GitHub's build of it.
  facts.push(fact("code.live-record", "code", "a 12-digit commit", version, !!version && /^[0-9a-f]{12}$/.test(version)));
  facts.push(fact("code.machine-loaded", "code", version ?? UNREAD, m?.deployed));
  facts.push(fact("code.health-version", "code", version ?? UNREAD, m?.health));
  const ghFiles = gh ? releaseFiles(gh) : null;
  facts.push(fact("code.github-build", "code", `GitHub's build of ${version ?? UNREAD}`, gh ? `GitHub's build of ${gh.version}` : null));
  const wantFiles = ghFiles ? sha256(fileList(ghFiles)) : UNREAD;
  facts.push(fact("code.files", "code", wantFiles, m ? sha256(fileList(m.files)) : null));
  facts.push(fact("code.server-module", "code", ghFiles?.["index.js"] ?? UNREAD, m?.files["index.js"]));
  const observedVars = (parseJson(m?.wrangler)?.vars ?? null) as Record<string, string> | null;
  const wantConfig =
    gh && observedVars
      ? Effect.runSync(
          Effect.match(celldProject({ ...gh, large: [] }, observedVars), {
            onSuccess: (files) => sha256(files["wrangler.json"]),
            onFailure: () => UNREAD,
          })
        )
      : UNREAD;
  facts.push(fact("code.server-config", "code", wantConfig, m?.wrangler != null ? sha256(m.wrangler) : null));

  // edge: the setup bundle's units, and the edge build that setup installed is the running release's.
  facts.push(...edge);
  facts.push(fact("edge.installed-build", "edge", gh?.gate ?? UNREAD, seen.gateInstalled));

  // settings: each plain setting as the entry deploys it, the folder of secrets, and company sign-in's own rules.
  const want = expectedVars(entry, gh, version ?? UNREAD);
  facts.push(...settingFacts(want.vars, observedVars, want.own));
  const params = seen.params?.map((p) => `${p.name}:${p.type}`).sort();
  const paramsOk =
    !!seen.params &&
    SECRETS_REQUIRED.every((n) => seen.params!.some((p) => p.name == n)) &&
    seen.params.every((p) => SECRET_NAMES.includes(p.name) && p.type == "SecureString");
  facts.push(
    fact(
      "settings.parameter-store",
      "settings",
      `${SECRETS_REQUIRED.join(", ")} (+ other secrets), each SecureString`,
      params?.join(", "),
      paramsOk
    )
  );
  const v = observedVars ?? {};
  const sso = parseJson(v.SSO)?.alb as { signer?: string } | undefined;
  facts.push(fact("settings.no-dev-login", "settings", "(unset)", observedVars ? shown("DEV_LOGIN", v.DEV_LOGIN) : null));
  if (alb) {
    facts.push(fact("settings.agents-off", "settings", "off", observedVars ? shown("EXTERNAL_AGENTS", v.EXTERNAL_AGENTS) : null));
    facts.push(fact("settings.sso-signer", "settings", seen.albArn ?? UNREAD, observedVars ? (sso?.signer ?? "(unset)") : null));
    const host = entry.aws.privateAgent?.host;
    facts.push(
      fact("settings.private-host", "settings", host ?? "(unset)", observedVars ? shown("PRIVATE_AGENT_HOST", v.PRIVATE_AGENT_HOST) : null)
    );
    // Extra OAuth redirects serve only the private agent host: without it, none.
    if (!host) {
      for (const name of ["OAUTH_REDIRECTS", "OAUTH_TRUSTED_REDIRECTS"])
        facts.push(
          fact(`settings.no-${name.toLowerCase().replace(/_/g, "-")}`, "settings", "(unset)", observedVars ? shown(name, v[name]) : null)
        );
    }
  }

  // network: no public address on the machine, ALB idle timeout below celld's keep-alive, and no public answer for the private host.
  facts.push(fact("network.machine-public-address", "network", "(none)", seen.publicIp == null ? null : seen.publicIp || "(none)"));
  if (alb) {
    const idle = seen.albIdleTimeoutSeconds;
    const expected = `< ${CELLD_KEEP_ALIVE_SECONDS}s (below celld keep-alive)`;
    facts.push(
      idle == null
        ? fact("network.alb-idle-timeout", "network", expected, null)
        : fact("network.alb-idle-timeout", "network", expected, `${idle}s`, idle > 0 && idle < CELLD_KEEP_ALIVE_SECONDS)
    );
  }
  if (entry.aws.privateAgent) {
    const addrs = seen.privateHostAddresses;
    facts.push(
      fact(
        "network.private-host-public-dns",
        "network",
        "no public address",
        addrs == null ? null : addrs.length ? addrs.join(", ") : "no public address",
        addrs != null && addrs.every(isPrivateAddress)
      )
    );
  }

  // front: each request a stranger makes.
  facts.push(...frontFacts(frontProbes(entry, alb, signInAt), seen.front));
  return facts;
}
