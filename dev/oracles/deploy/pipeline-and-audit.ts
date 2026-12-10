// Erga Oracle for the Shared Audit Core (deploy/audit.ts): no secret is printed; what was not read fails.
// Imported by dev/oracles/deploy/deploy-release.oracle.test.ts.
//
// Survivors: 76 of the 77 faults that gaps.ts plants in deploy/audit.ts are caught.
//   - parseJson's `text ? JSON.parse(text) : null` as `JSON.parse(text)` (1): JSON.parse of "" or of nothing throws,
//     and the catch gives null too.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import {
  canonical,
  fact,
  factsText,
  fileList,
  githubBuild,
  parseJson,
  SECRET_NAMES,
  SECRETS_REQUIRED,
  settingFacts,
  sha256,
  shown,
  UNREAD,
  writeEvidenceFiles,
} from "../../../deploy/audit.ts";
import { RELEASE_TYPE } from "../../../deploy/deployer/source.ts";
import { git, scratchRoot } from "../../../deploy/root.ts";
import { defineOracle, differs, pass } from "../index.ts";

// ============================================================================
// LAW 1: deploy/audit.ts
// ============================================================================

const AuditCaseSchema = Schema.Struct({
  complete: Schema.Boolean,
  observedMissing: Schema.Boolean,
  extraObserved: Schema.Boolean,
  deployMatch: Schema.Boolean,
  secretValue: Schema.Literals(["s3cr3t-alpha", "top-secret-999"]),
});
type AuditHistory = typeof AuditCaseSchema.Type;

defineOracle({
  id: "deploy.audit.shared-core",
  owns: ["deploy/audit.ts"],
  law: {
    id: "deploy-audit-shared-core-safety",
    statement:
      "shown never leaks any secret value matching SECRET|PASSWORD|TOKEN|(^|_)KEY$ (rendering '(set)' or '(unset)'), while printing non-secrets verbatim; fact always fails closed (ok=false, observed=UNREAD) whenever observed is null/undefined even if ok=true is passed; canonical sorts object keys recursively so ERGA_DEPLOY compares equal regardless of key order; settingFacts honors complete=true vs complete=false and never exposes secret values in expected or observed; writeEvidenceFiles writes nested files and sorted SHA256SUMS returning sha256(SHA256SUMS); githubBuild returns null without fetching on a version that is not a commit of this clone, gives the registry's release of the full commit that git names, and null when the registry has none.",
    authority: "deploy/audit.ts",
  },
  arbitrary: Arbitrary.schema(AuditCaseSchema),
  histories: {
    fixedSeeds: [5601, 5602],
    runs: 8,
    fixed: [
      {
        name: "audit-complete-match",
        enters: ["aud:redact", "aud:settings", "aud:evidence"],
        history: {
          complete: true,
          observedMissing: false,
          extraObserved: false,
          deployMatch: true,
          secretValue: "s3cr3t-alpha",
        },
      },
      {
        name: "audit-incomplete-extra-mismatch",
        enters: ["aud:redact", "aud:settings", "aud:evidence"],
        history: {
          complete: false,
          observedMissing: false,
          extraObserved: true,
          deployMatch: false,
          secretValue: "top-secret-999",
        },
      },
      {
        name: "audit-observed-null-fail-closed",
        enters: ["aud:redact", "aud:settings", "aud:evidence"],
        history: {
          complete: true,
          observedMissing: true,
          extraObserved: false,
          deployMatch: true,
          secretValue: "s3cr3t-alpha",
        },
      },
    ],
  },
  states: ["aud:redact", "aud:settings", "aud:evidence"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: AuditHistory, observe) => {
        const bad: string[] = [];
        const check = (name: string, cond: boolean) => {
          if (!cond) bad.push(name);
          return cond;
        };

        // 1. Secret redaction, fail-closed fact(), canonical JSON, parseJson, fileList
        const secretNames = ["SESSION_SECRET", "DB_PASSWORD", "AUTH_TOKEN", "KEY", "API_KEY"];
        const redactOk =
          UNREAD == "(could not be read)" &&
          SECRETS_REQUIRED.includes("SECRETS_KEY") &&
          SECRETS_REQUIRED.includes("SESSION_SECRET") &&
          SECRET_NAMES.includes("ANTHROPIC_API_KEY") &&
          // A secret a server may hold is shown only as set, and the ones every server holds are among them.
          SECRET_NAMES.every((n) => shown(n, h.secretValue) == "(set)") &&
          SECRETS_REQUIRED.every((n) => SECRET_NAMES.includes(n)) &&
          secretNames.every((n) => shown(n, h.secretValue) == "(set)" && shown(n, undefined) == "(unset)") &&
          shown("KEYBOARD", "qwerty") == "qwerty" &&
          shown("PUBLIC_HOST", "erga.example.com") == "erga.example.com" &&
          shown("PUBLIC_HOST", undefined) == "(unset)";

        // fact() NEVER passes when observed is null/undefined, even when explicit ok=true!
        const fNull = fact("edge.tls", "edge", "1.3", null, true);
        const fUndef = fact("edge.hsts", "edge", "on", undefined, true);
        const fPass = fact("code.sha", "code", "abc", "abc");
        const fFail = fact("code.sha", "code", "abc", "xyz");
        const fOverride = fact("net.cidrs", "network", "10.0.0.0/8", "10.0.0.1", true);
        const factOk =
          !fNull.ok &&
          fNull.observed == UNREAD &&
          !fUndef.ok &&
          fUndef.observed == UNREAD &&
          fPass.ok &&
          !fFail.ok &&
          fOverride.ok &&
          canonical({ b: 1, a: { d: 2, c: [3, 4] } }) == '{"a":{"c":[3,4],"d":2},"b":1}' &&
          parseJson('{"x":1}').x == 1 &&
          parseJson("{bad") === null &&
          parseJson("") === null &&
          parseJson(undefined) === null &&
          fileList({ "z.txt": "222", "a.txt": "111" }) == "111  a.txt\n222  z.txt";

        if (check("redactOk", redactOk) && check("factOk", factOk)) observe("reach", "aud:redact");

        // 2. settingFacts: canonical ERGA_DEPLOY, secret non-leakage, complete vs incomplete, null observed!
        const want: Record<string, string> = {
          ERGA_DEPLOY: JSON.stringify({ b: 2, a: 1 }),
          HOST: "erga.example.com",
          SESSION_SECRET: h.secretValue,
        };
        const observed: Record<string, string> | null = h.observedMissing
          ? null
          : {
              ERGA_DEPLOY: h.deployMatch ? JSON.stringify({ a: 1, b: 2 }) : JSON.stringify({ a: 1, b: 9 }),
              HOST: "erga.example.com",
              SESSION_SECRET: h.secretValue,
              ...(h.extraObserved ? { EXTRA_TOKEN: h.secretValue } : {}),
            };
        const facts = settingFacts(want, observed, h.complete);
        const text = factsText(facts);
        const deployFact = facts.find((f) => f.id == "settings.ERGA_DEPLOY")!;
        const secretFact = facts.find((f) => f.id == "settings.SESSION_SECRET")!;
        const extraFact = facts.find((f) => f.id == "settings.EXTRA_TOKEN");

        const noSecretLeak = !text.includes(h.secretValue);
        const settingsOk =
          noSecretLeak &&
          facts.map((f) => f.id).join(",") == [...facts.map((f) => f.id)].sort().join(",") &&
          facts.every((f) => f.group == "settings") &&
          secretFact.expected == "(set)" &&
          (h.observedMissing
            ? facts.every((f) => !f.ok && f.observed == UNREAD)
            : deployFact.ok === h.deployMatch &&
              secretFact.ok === true &&
              secretFact.observed == "(set)" &&
              (!h.extraObserved ||
                (extraFact != null &&
                  !extraFact.ok &&
                  extraFact.observed == "(set)" &&
                  extraFact.expected == (h.complete ? "(unset)" : UNREAD)))) &&
          text.endsWith("\n") &&
          text.includes(deployFact.ok ? "PASS  settings.ERGA_DEPLOY" : "FAIL  settings.ERGA_DEPLOY");
        if (check("settingsOk", settingsOk)) observe("reach", "aud:settings");

        // 3. writeEvidenceFiles + githubBuild unknown commit fail-closed!
        const dir = mkdtempSync(join(scratchRoot(), "erga-audit-oracle-"));
        try {
          const files = { "sub/b.txt": "beta\n", "a.txt": "alpha\n" };
          const rootHash = writeEvidenceFiles(dir, files);
          const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8");
          const expectedSums = `${sha256("alpha\n")}  a.txt\n${sha256("beta\n")}  sub/b.txt\n`;
          const evidenceOk =
            readFileSync(join(dir, "a.txt"), "utf8") == "alpha\n" &&
            readFileSync(join(dir, "sub/b.txt"), "utf8") == "beta\n" &&
            sums == expectedSums &&
            rootHash == sha256(expectedSums);

          // githubBuild: this clone's git gives the full commit of a version, and GitHub's registry gives its build. The
          // registry is a fake, in place of the global fetch: it has one release, of this clone's HEAD on main, and it
          // answers 404 to every other address. No call leaves this process.
          const head = git("rev-parse", "HEAD").out;
          const version = head.slice(0, 12);
          const bundle = new TextEncoder().encode(
            JSON.stringify({
              index: {
                version,
                built: "2026-12-01T00:00:00Z",
                worker: { name: "erga", compatibilityDate: "2026-11-01", env: {} },
                mainModule: "index.js",
                modules: ["index.js"],
                assets: [],
                migrations: [],
              },
              files: { "bundle/index.js": btoa("export default {}") },
            })
          );
          const digest = `sha256:${sha256(bundle)}`;
          const registry = [
            "https://ghcr.io/token?service=ghcr.io&scope=repository:example/erga:pull",
            `https://ghcr.io/v2/example/erga/manifests/${head}`,
            `https://ghcr.io/v2/example/erga/blobs/${digest}`,
          ];
          const answers = [
            () => Response.json({ token: "tok-1" }),
            () => Response.json({ layers: [{ mediaType: RELEASE_TYPE, digest, size: bundle.byteLength }] }),
            () => new Response(bundle),
          ];
          const asked: string[] = [];
          const realFetch = globalThis.fetch;
          globalThis.fetch = (async (input: RequestInfo | URL) => {
            asked.push(String(input));
            return answers[registry.indexOf(String(input))]?.() ?? new Response("not found", { status: 404 });
          }) as typeof fetch;
          try {
            const repo = "github.com/example/erga";
            // A version that git does not know, and a name that git knows but that is not the commit's digits: no
            // build, and the registry is not asked.
            const unknown = [await githubBuild(repo, "main", "000000000000"), await githubBuild(repo, "main", "HEAD")];
            check("ghUnknownOk", unknown.every((r) => r === null) && asked.length == 0);
            // The build of HEAD: the registry is asked for the full commit, and its release comes back.
            const built = await githubBuild(repo, "main", version);
            check("ghBuiltOk", built?.version == version && asked.join("\n") == registry.join("\n"));
            // The verify branch's package has no build of it.
            check("ghNoBuildOk", (await githubBuild(repo, "verify", version)) === null && asked.length == 4);
          } finally {
            globalThis.fetch = realFetch;
          }

          if (check("evidenceOk", evidenceOk) && !bad.some((b) => b.startsWith("gh"))) observe("reach", "aud:evidence");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }

        observe("audit", { failed: bad });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "audit")?.value;
    return differs("deploy-audit-shared-core-safety", "audit", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "secret-value-leaked-in-audit-facts-caught",
      law: "deploy-audit-shared-core-safety",
      history: "audit-complete-match",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "audit" ? { ...o, value: { failed: ["settingsOk"] } } : o)),
    },
  ],
});
