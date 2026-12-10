// The evidence folder of a Cloudflare audit (`deploy/hosts/cloudflare/audit.ts`, writeCloudflareEvidence), for the law
// `deploy.cloudflare-audit-posture` in ./cloudflare-audit-posture.oracle.test.ts, which imports it: the folder that
// `bun erga audit` leaves holds what the audit read, each file under its sha-256, and no secret.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { canonical, sha256, shown, UNREAD } from "../../../deploy/audit.ts";
import type { CloudflareEntry } from "../../../deploy/cli/config.ts";
import { type CloudflareAuditRun, writeCloudflareEvidence } from "../../../deploy/hosts/cloudflare/audit.ts";
import { releaseFiles } from "../../../deploy/hosts/cloudflare/posture.ts";
import { scratchRoot } from "../../../deploy/root.ts";

const FILES = [
  "README.txt",
  "SHA256SUMS",
  "facts.json",
  "facts.txt",
  "front.json",
  "manifest.json",
  "release-cloudflare.sha256",
  "release-github.sha256",
  "runtime.json",
  "settings.json",
];
const AT = new Date("2026-12-10T00:00:00Z");

/** A list of lines `<value>  <path>`, as its values by path. */
const listed = (text: string | undefined): Record<string, string> =>
  Object.fromEntries(
    (text ?? "")
      .split("\n")
      .filter(Boolean)
      .map((line) => [line.slice(line.lastIndexOf("  ") + 2), line.slice(0, line.lastIndexOf("  "))])
  );

/**
 * Writes the evidence of `run` into a new folder and reads it back. `wrong`: each statement about the folder that does
 * not hold; `leaked`: a file shows one of `never` (a secret's value, the API token).
 */
export function evidence(entry: CloudflareEntry, run: CloudflareAuditRun, never: string[]): { wrong: string[]; leaked: boolean } {
  const dir = mkdtempSync(join(scratchRoot(), "erga-cf-audit-oracle-"));
  try {
    const out = join(dir, "evidence");
    const hash = writeCloudflareEvidence(out, entry, run, AT);
    const names = readdirSync(out).sort();
    const text: Record<string, string> = Object.fromEntries(names.map((n) => [n, readFileSync(join(out, n), "utf8")]));
    const json = (name: string): unknown => {
      try {
        return JSON.parse(text[name] ?? "");
      } catch {
        return undefined;
      }
    };
    const same = (a: unknown, b: unknown) => canonical(a) == canonical(b);
    const wrong: string[] = [];
    const hold = (statement: string, ok: boolean) => {
      if (!ok) wrong.push(statement);
    };
    const o = run.observed;
    const gh = o.github;
    const bindings = o.version?.bindings;

    hold("the folder holds its ten files", same(names, FILES));
    hold(
      "SHA256SUMS lists each file with its sha-256, and its own hash is the folder's",
      text.SHA256SUMS ==
        names
          .filter((n) => n != "SHA256SUMS")
          .map((n) => `${sha256(text[n]!)}  ${n}\n`)
          .join("") && hash == sha256(text.SHA256SUMS ?? "")
    );
    hold(
      "facts.json holds each fact of the run, and facts.txt says PASS or FAIL for each",
      same(json("facts.json"), run.facts) && run.facts.every((f) => text["facts.txt"]?.includes(`${f.ok ? "PASS" : "FAIL"}  ${f.id}\n`))
    );
    const built: Record<string, string> = {};
    for (const [n, bytes] of Object.entries(gh?.modules ?? {})) built[`modules/${n}`] = sha256(bytes);
    for (const [path, h] of Object.entries(gh ? releaseFiles(gh) : {})) built[`files${path}`] = h;
    hold(
      "release-github.sha256 lists each module and static file of GitHub's build, or says that the build could not be read",
      gh ? same(listed(text["release-github.sha256"]), built) : text["release-github.sha256"] == `${UNREAD}\n`
    );
    const seen: Record<string, string> = {};
    for (const [n, h] of Object.entries(o.modules ?? {})) seen[`modules/${n}`] = h;
    for (const [path, s] of Object.entries(o.files))
      seen[`files${path}`] = !s ? UNREAD : s.status == 200 ? sha256(s.bytes) : `(${s.status})`;
    hold(
      "release-cloudflare.sha256 lists each module as Cloudflare gave it back, and each static file as the front door served it",
      same(listed(text["release-cloudflare.sha256"]), seen)
    );
    hold(
      "settings.json lists the bindings by name: a plain setting with its text (a secret's as set), a secret by name only",
      same(
        json("settings.json"),
        bindings
          ? bindings
              .map((b) =>
                b.type == "secret_text"
                  ? { name: b.name, type: b.type }
                  : b.type == "plain_text"
                    ? { ...b, text: shown(b.name, b.text) }
                    : b
              )
              .sort((a, b) => a.name.localeCompare(b.name))
          : UNREAD
      )
    );
    hold("runtime.json is the version's runtime config", same(json("runtime.json"), o.version?.runtime ?? UNREAD));
    hold(
      "front.json holds the health answer and each answer at the front door",
      same(json("front.json"), { health: o.health, ...o.front })
    );
    hold(
      "manifest.json names the instance, the Worker's version and commit, the time and the result",
      same(json("manifest.json"), {
        host: entry.host,
        worker: entry.worker,
        version: o.version?.id ?? null,
        commit: bindings?.find((b) => b.name == "ERGA_VERSION")?.text ?? null,
        at: AT.toISOString(),
        ok: run.ok,
      })
    );
    return { wrong, leaked: Object.values(text).some((t) => never.some((s) => t.includes(s))) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
