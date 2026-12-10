// Oracle for deploy/verify/config.ts (`deploy.verify.config`): localOf validation matrix (including non-object JSON
// like "null"), hostsOf, siteOf, readLocal, tokenOf (0600 permission & empty checks), and dedicatedEnv. It holds the
// fix of the null-JSON crash.
// Imported by dev/oracles/deploy/deploy-verify-safe.oracle.test.ts.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Schema } from "effect";
import type { Config } from "../../../deploy/cli/config.ts";
import {
  dedicatedEnv,
  hostsOf as configHostsOf,
  localOf,
  localPath,
  readLocal,
  siteOf,
  tokenOf,
  tokenPath,
} from "../../../deploy/verify/config.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

const ACC = "a".repeat(32);
const AWS_ACC = "123456789012";

// ============================================================================
// Law 1: deploy/verify/config.ts
// ============================================================================

const ConfigScenarioSchema = Schema.Literals(["localOfValidationMatrix", "filesTokenAndHosts"]);
type ConfigScenario = typeof ConfigScenarioSchema.Type;

function makeBaseJson(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    cloudflare: {
      account: ACC.toUpperCase(),
      shell: "Verify-Shell.Example",
      content: "Verify-Pages.Example.Net",
      team: "verify-team",
      shared: false,
      ...(over.cloudflare as Record<string, unknown> | undefined),
    },
    refuse: over.refuse ?? ["Prod.Example.Org"],
  });
}

function runConfigScenario(scenario: ConfigScenario): string[] {
  const bad: string[] = [];
  if (scenario == "localOfValidationMatrix") {
    // Happy normalized dedicated config
    const ok = localOf(makeBaseJson(), ["live.prod.example"]);
    checkEq(bad, "valid-no-problem", ok.problem, null);
    checkEq(
      bad,
      "normalized-lowercase",
      [ok.cloudflare.account, ok.cloudflare.shell, ok.cloudflare.content, ok.cloudflare.login, ok.refuse],
      [ACC, "verify-shell.example", "verify-pages.example.net", "file", ["prod.example.org"]]
    );

    // Shared + cf login
    const okShared = localOf(makeBaseJson({ cloudflare: { shared: true, login: "cf" } }), []);
    checkEq(bad, "shared-cf-login-ok", [okShared.problem, okShared.cloudflare.shared, okShared.cloudflare.login], [null, true, "cf"]);

    // Null text, bad JSON, AND non-object JSON ("null", "[]", "123") MUST NOT crash!
    checkEq(bad, "null-text-missing-cf", localOf(null, []).problem?.includes("not set"), true);
    checkEq(bad, "bad-json-reports-problem", localOf("{bad", []).problem?.includes("not JSON"), true);
    for (const raw of ["null", "[]", "123", '"hi"']) {
      let crashed = false;
      let prob: string | null = null;
      try {
        prob = localOf(raw, []).problem;
      } catch {
        crashed = true;
      }
      checkEq(bad, `non-object-json-${raw}`, [crashed, prob], [false, ".erga/verify.json is not a JSON object."]);
    }
    checkEq(bad, "null-cloudflare-section", localOf('{"cloudflare":null}', []).problem?.includes("not set"), true);
    checkEq(bad, "missing-only-account", localOf(makeBaseJson({ cloudflare: { account: "" } }), []).problem?.includes("not set"), true);
    checkEq(bad, "missing-only-shell", localOf(makeBaseJson({ cloudflare: { shell: "" } }), []).problem?.includes("not set"), true);
    checkEq(bad, "missing-only-content", localOf(makeBaseJson({ cloudflare: { content: "" } }), []).problem?.includes("not set"), true);

    // Account, shared, login, team, zoneProblem, same-site refusals
    checkEq(bad, "bad-cf-account", localOf(makeBaseJson({ cloudflare: { account: "xyz" } }), []).problem?.includes("32 hex"), true);
    checkEq(bad, "non-bool-cf-shared", localOf(makeBaseJson({ cloudflare: { shared: "yes" } }), []).problem, '"shared" is true or false.');
    checkEq(bad, "bad-login", localOf(makeBaseJson({ cloudflare: { login: "other" } }), []).problem?.includes('"cf"'), true);
    checkEq(
      bad,
      "bad-team-leading-dash",
      localOf(makeBaseJson({ cloudflare: { team: "-bad" } }), []).problem?.includes("Zero Trust"),
      true
    );
    checkEq(bad, "bad-team-upper", localOf(makeBaseJson({ cloudflare: { team: "Bad" } }), []).problem?.includes("Zero Trust"), true);
    checkEq(bad, "single-char-team-ok", localOf(makeBaseJson({ cloudflare: { team: "a" } }), []).problem, null);
    checkEq(
      bad,
      "refused-zone-blocked",
      localOf(makeBaseJson({ cloudflare: { shell: "sub.prod.example.org" } }), []).problem != null,
      true
    );
    checkEq(bad, "instance-zone-overlap-blocked", localOf(makeBaseJson(), ["app.verify-shell.example"]).problem != null, true);
    checkEq(
      bad,
      "cf-same-site-blocked",
      localOf(makeBaseJson({ cloudflare: { shell: "a.verify.example", content: "b.verify.example" } }), []).problem?.includes("one site"),
      true
    );
    checkEq(bad, "site-of", [siteOf("a.b.example.com"), siteOf("example.com")], ["example.com", "example.com"]);
    return bad;
  }

  // filesTokenAndHosts
  const dir = mkdtempSync(join(tmpdir(), "erga-vcfg-oracle-"));
  try {
    checkEq(bad, "paths", [localPath(dir), tokenPath(dir)], [join(dir, "verify.json"), join(dir, "verify-cloudflare.token")]);
    checkEq(bad, "read-missing-local", readLocal(dir, []).problem?.includes("not set"), true);
    writeFileSync(localPath(dir), makeBaseJson());
    const loaded = readLocal(dir, []);
    checkEq(bad, "read-valid-local", loaded.problem, null);

    // dedicatedEnv never leaks token
    checkEq(bad, "dedicated-env", dedicatedEnv(loaded), { CLOUDFLARE_ACCOUNT_ID: ACC });

    // tokenOf file checks: missing -> loose perms (0644) refused -> empty refused -> 0600 ok
    const missingTok = tokenOf(dir, loaded);
    checkEq(bad, "token-missing", "why" in missingTok && missingTok.why.includes("No "), true);

    const tp = tokenPath(dir);
    writeFileSync(tp, "  cf_secret_tok  \n", { mode: 0o644 });
    chmodSync(tp, 0o644);
    const looseTok = tokenOf(dir, loaded);
    checkEq(bad, "token-loose-perms-refused", "why" in looseTok && looseTok.why.includes("chmod 600"), true);

    chmodSync(tp, 0o600);
    const goodTok = tokenOf(dir, loaded);
    checkEq(bad, "token-0600-trimmed", goodTok, { token: "cf_secret_tok" });

    writeFileSync(tp, "   \n", { mode: 0o600 });
    chmodSync(tp, 0o600);
    const emptyTok = tokenOf(dir, loaded);
    checkEq(bad, "token-empty-refused", "why" in emptyTok && emptyTok.why.includes("empty"), true);

    // hostsOf across CF domain, CF workers.dev, and AWS entries
    const cfg: Config = {
      instances: [
        {
          host: "app.example.com",
          repo: "github.com/example/app",
          branch: "main",
          account: ACC,
          worker: "w1",
          database: "d1",
          app: { kind: "domain", zoneName: "example.com", hostname: "custom-app.example.com" },
          pages: { kind: "zone", zoneName: "pages.example.net", domain: "p.pages.example.net" },
          domains: ["extra.example.com"],
          vars: {},
        },
        {
          host: "dev.workers.dev",
          repo: "github.com/example/app",
          branch: "main",
          account: ACC,
          worker: "w2",
          database: "d2",
          app: { kind: "workers.dev" },
          pages: { kind: "zone", zoneName: "pages2.example.net" },
          vars: {},
        },
        {
          host: "aws-inst",
          repo: "github.com/example/app",
          branch: "main",
          aws: {
            account: AWS_ACC,
            region: "us-east-1",
            stack: "s1",
            bucket: "b1",
            machine: "i-1",
            app: "aws-app.example.com",
            pages: { kind: "domain", domain: "aws-pages.example.net" },
          },
          vars: {},
        },
      ],
    };
    checkEq(bad, "hosts-of-all-entries", configHostsOf(cfg), [
      "app.example.com",
      "custom-app.example.com",
      "p.pages.example.net",
      "extra.example.com",
      "dev.workers.dev",
      "pages2.example.net",
      "aws-inst",
      "aws-app.example.com",
      "aws-pages.example.net",
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return bad;
}

defineOracle<{ scenario: ConfigScenario }, { scenario: ConfigScenario }, null>({
  id: "deploy.verify.config",
  owns: ["deploy/verify/config.ts"],
  law: {
    id: "deploy.verify.config.law",
    statement:
      "localOf validates every verify.json field (including non-object JSON without throwing), refuses same-site or overlapping test zones; tokenOf enforces 0600 permissions; dedicatedEnv omits tokens; hostsOf extracts all instance hosts.",
    authority: "deploy/verify/config.ts",
  },
  histories: {
    fixed: [
      { name: "local-of-validation-matrix", history: { scenario: "localOfValidationMatrix" } },
      { name: "files-token-and-hosts", history: { scenario: "filesTokenAndHosts" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: (h, obs) => obs("failures", runConfigScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("deploy.verify.config.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-world-readable-token-allowed",
      law: "deploy.verify.config.law",
      difference: /token-loose-perms-refused/,
      history: "files-token-and-hosts",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["token-loose-perms-refused: got false"] } : o)),
    },
  ],
  determinism: true,
});
