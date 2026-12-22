// What `bun erga audit` shares across hosts (AWS: deploy/hosts/aws/posture.ts and audit.ts; Cloudflare:
// deploy/hosts/cloudflare/audit.ts): a fact, as what it should be beside what the deployment showed; how a setting
// shows in one; and the evidence folder with its SHA256SUMS.
//
// A fact that could not be read is never a pass: its observed value is UNREAD.
//
// Trap: never put a secret's value in a fact, nor a hash of one (a short secret's hash gives it away): a secret is
// "set" or missing. A setting whose name says secret counts as one, wherever it shows up.

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import * as Effect from "effect/Effect";
import { fetchRelease } from "./deployer/registry.ts";
import type { Release } from "./deployer/release-format.ts";
import { git } from "./root.ts";

export type FactGroup = "code" | "edge" | "settings" | "network" | "front";

export interface Fact {
  id: string;
  group: FactGroup;
  expected: string;
  observed: string;
  ok: boolean;
}

export const UNREAD = "(could not be read)";

/** A read whose failure is a fact too: null, not an error. */
export const orNull = <T>(p: Promise<T>): Promise<T | null> => p.catch(() => null);

/** The secrets a server may hold (as Worker secrets on Cloudflare, in Parameter Store on AWS): any other name is not one. */
export const SECRET_NAMES = [
  "SESSION_SECRET",
  "SECRETS_KEY",
  "SSO_CLIENT_SECRET",
  "GITHUB_CLIENT_SECRET",
  "GOOGLE_CLIENT_SECRET",
  "OIDC_CLIENT_SECRET",
  "ANTHROPIC_API_KEY",
];
/** The secrets every server holds. */
export const SECRETS_REQUIRED = ["SECRETS_KEY", "SESSION_SECRET"];

const isSecretName = (name: string) => /SECRET|PASSWORD|TOKEN|(^|_)KEY$/.test(name);

/** A setting as the evidence shows it: a secret only as set. */
export const shown = (name: string, value: string | undefined) => (value == undefined ? "(unset)" : isSecretName(name) ? "(set)" : value);

export const sha256 = (bytes: Uint8Array | string) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

/** One line for each file, `<sha-256>  <path>`, sorted: what `sha256sum` prints, and its own hash names the set. */
export const fileList = (files: Record<string, string>) =>
  Object.keys(files)
    .sort()
    .map((p) => `${files[p]}  ${p}`)
    .join("\n");

export const fact = (id: string, group: FactGroup, expected: string, observed: string | null | undefined, ok?: boolean): Fact => ({
  id,
  group,
  expected,
  observed: observed ?? UNREAD,
  ok: observed != null && (ok ?? observed == expected),
});

/** JSON with its keys sorted, at every depth: two writings of the same value compare equal. */
export const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x == "object" && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]])
        )
      : x
  );

export const parseJson = (text: string | null | undefined): any => {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
};

/**
 * Each setting the deploy gives beside each the server runs with: one fact each, so a failed read still names every
 * one. `complete`: `want` names every setting (false: a name it lacks is unknown, not unset).
 */
export function settingFacts(want: Record<string, string>, observed: Record<string, string> | null, complete: boolean): Fact[] {
  const facts: Fact[] = [];
  for (const name of [...new Set([...Object.keys(want), ...Object.keys(observed ?? {})])].sort()) {
    const w = Object.hasOwn(want, name) || complete ? want[name] : UNREAD;
    const o = observed?.[name];
    const same = w != UNREAD && (name == "ERGA_DEPLOY" ? canonical(parseJson(w)) == canonical(parseJson(o)) : w == o);
    facts.push(fact(`settings.${name}`, "settings", w == UNREAD ? UNREAD : shown(name, w), observed ? shown(name, o) : null, same));
  }
  return facts;
}

/** The facts as people read them: one line each that holds, and what was expected and observed for each that doesn't. */
export const factsText = (facts: Fact[]) =>
  `${facts.map((f) => `${f.ok ? "PASS" : "FAIL"}  ${f.id}\n      expected ${f.expected}\n      observed ${f.observed}`).join("\n")}\n`;

/**
 * Writes an audit's evidence into `out`: `files` by their paths, and SHA256SUMS over them (`sha256sum -c` checks it).
 * The hash of SHA256SUMS names the whole folder.
 */
export function writeEvidenceFiles(out: string, files: Record<string, string>): string {
  const sums: string[] = [];
  for (const name of Object.keys(files).sort()) {
    mkdirSync(dirname(join(out, name)), { recursive: true });
    writeFileSync(join(out, name), files[name]!);
    sums.push(`${sha256(files[name]!)}  ${name}`);
  }
  const all = `${sums.join("\n")}\n`;
  writeFileSync(join(out, "SHA256SUMS"), all);
  return sha256(all);
}

/**
 * GitHub's build (ghcr.io) of the commit whose first 12 digits are `version`, from `repo` and `branch`: this clone's git
 * gives the full commit. Null: no such commit here, or no build of it.
 */
export async function githubBuild(repo: string, branch: string, version: string): Promise<Release | null> {
  const full = git("rev-parse", "--verify", "--quiet", `${version}^{commit}`);
  if (!full.ok || !full.out.startsWith(version)) return null;
  return Effect.runPromise(fetchRelease(fetch, { repo, branch }, full.out));
}
