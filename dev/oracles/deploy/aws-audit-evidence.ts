// The evidence folder of an AWS audit (`deploy/hosts/aws/audit.ts`, writeEvidence), for the law
// `deploy.aws-audit-posture` in ./aws-audit-posture.oracle.test.ts, which imports it: the folder that `bun erga audit`
// leaves backs each fact with what the audit read, each file under its sha-256, and shows no secret.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonical, sha256, UNREAD } from "../../../deploy/audit.ts";
import type { AwsEntry } from "../../../deploy/cli/config.ts";
import { type AuditRun, writeEvidence } from "../../../deploy/hosts/aws/audit.ts";

const FILES = [
  "README.txt",
  "SHA256SUMS",
  "facts.json",
  "facts.txt",
  "front.json",
  "manifest.json",
  "release-github.sha256",
  "release-machine.sha256",
  "settings.json",
];
const AT = new Date("2026-12-10T00:00:00Z");

/** The files under `dir`, by their paths in it. */
function read(dir: string, under = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(join(dir, under), { withFileTypes: true })) {
    const path = under ? `${under}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(out, read(dir, path));
    else out[path] = readFileSync(join(dir, path), "utf8");
  }
  return out;
}

/**
 * Writes the evidence of `run` into `out` (a new folder) and reads it back: each statement about the folder that does
 * not hold. `bundle`: the audit bundle's folder; `never`: the values no file may show (a secret's).
 */
export function evidenceWrong(entry: AwsEntry, run: AuditRun, bundle: string, out: string, never: string[]): string[] {
  const hash = writeEvidence(out, entry, run, bundle, AT);
  const text = read(out);
  const names = Object.keys(text).sort();
  const json = (name: string): any => {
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
  const fact = (id: string) => run.facts.find((f) => f.id == id);

  hold(
    "the folder holds its nine files, the live units and the audit bundle",
    same(
      names.filter((n) => !n.includes("/")),
      FILES
    )
  );
  hold(
    "SHA256SUMS lists each file with its sha-256, and its own hash is the folder's",
    text.SHA256SUMS ==
      names
        .filter((n) => n != "SHA256SUMS")
        .map((n) => `${sha256(text[n]!)}  ${n}\n`)
        .join("") && hash == sha256(text.SHA256SUMS)
  );
  hold(
    "facts.json holds each fact of the run, and facts.txt says PASS or FAIL for each",
    same(json("facts.json"), run.facts) && run.facts.every((f) => text["facts.txt"]?.includes(`${f.ok ? "PASS" : "FAIL"}  ${f.id}\n`))
  );

  // Both sides of the code: a reviewer's diff of the two lists is empty exactly when the audit says the files agree.
  const machine = text["release-machine.sha256"];
  const github = text["release-github.sha256"];
  hold(
    "release-machine.sha256 lists each file the machine loaded, or says that it could not be read",
    o.machine
      ? same(
          machine?.split("\n").filter(Boolean).sort(),
          Object.entries(o.machine.files)
            .map(([path, h]) => `${h}  ${path}`)
            .sort()
        )
      : machine == `${UNREAD}\n`
  );
  hold(
    "the two lists of the release are the same exactly when code.files holds, and GitHub's says so when it could not be read",
    (machine == github) == !!fact("code.files")?.ok && (github == `${UNREAD}\n`) == !o.github
  );

  // The settings as their facts show them: a secret only as set, and nothing when the machine could not be read.
  const settings = json("settings.json");
  const facts = run.facts.filter((f) => /^settings\.[A-Z][A-Z0-9_]*$/.test(f.id));
  const vars = settings?.vars;
  hold(
    "settings.json shows each setting the server runs with as its fact does, and Parameter Store's names and types",
    (vars == UNREAD
      ? facts.every((f) => f.observed == UNREAD)
      : !!vars &&
        facts.every((f) => f.observed == (vars[f.id.slice("settings.".length)] ?? "(unset)")) &&
        Object.keys(vars).every((name) => fact(`settings.${name}`))) && same(settings?.parameterStore, o.params ?? UNREAD)
  );
  hold("front.json holds each answer at the front door", same(json("front.json"), o.front));

  // Each unit as it is deployed, under the hash its fact shows; a unit that could not be read has no file.
  const live = Object.entries(run.liveEdge);
  hold(
    "live/ holds each deployed unit under the hash its fact shows, and none that could not be read",
    same(
      names.filter((n) => n.startsWith("live/")),
      live
        .filter(([, code]) => code != null)
        .map(([id]) => `live/${id}`)
        .sort()
    ) &&
      live.every(([id, code]) => {
        const shown = run.facts.find((f) => f.id.endsWith(`.${id}`))?.observed;
        return code == null ? shown == UNREAD : shown == sha256(text[`live/${id}`] ?? "");
      })
  );
  const setup = read(bundle);
  hold(
    "setup/ holds the audit bundle as it is on the auditor's disk",
    same(Object.fromEntries(names.filter((n) => n.startsWith("setup/")).map((n) => [n.slice("setup/".length), text[n]])), setup)
  );
  // What `sha256sum -c SHA256SUMS` takes in the bundle's folder: a line for each unit's file, by name.
  const units = Object.keys(setup)
    .filter((n) => n != "SHA256SUMS" && n != "manifest.json")
    .sort();
  hold(
    "a bundle that the audit calls intact lists each of its units' files under its sha-256 in SHA256SUMS",
    fact("edge.setup-bundle")?.observed != "intact" || setup.SHA256SUMS == units.map((n) => `${sha256(setup[n]!)}  ${n}\n`).join("")
  );
  hold(
    "manifest.json names the instance, the running commit, the time and the result",
    same(json("manifest.json"), {
      host: entry.host,
      app: entry.aws.app,
      stack: entry.aws.stack,
      commit: o.live,
      at: AT.toISOString(),
      ok: run.ok,
    })
  );
  hold("no file shows a secret's value", !names.some((n) => never.some((secret) => text[n]!.includes(secret))));
  return wrong;
}
