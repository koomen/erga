// Oracles for deploy/verify/{config,prereqs}.ts:
//   1. `deploy.verify.config`: localOf validation matrix (including non-object JSON like "null"), hostsOf, siteOf,
//      readLocal, tokenOf (0600 permission & empty checks), and dedicatedEnv.
//   2. `deploy.verify.prereqs`: SAFARI / framesKeepCookies boundary matrix and decide() across all 12 prerequisites
//      in dedicated, shared, cf-login, and failing states.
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
import { decide, type Facts, framesKeepCookies, type Id, type Prereq, SAFARI } from "../../../deploy/verify/prereqs.ts";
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

// ============================================================================
// Law 3: deploy/verify/prereqs.ts (`framesKeepCookies` + `decide`)
// ============================================================================

const PrereqScenarioSchema = Schema.Literals(["allPassingDedicatedAndShared", "allFailingBranches"]);
type PrereqScenario = typeof PrereqScenarioSchema.Type;

function makeHappyFacts(shared: boolean, login: "file" | "cf"): Facts {
  const local = localOf(makeBaseJson({ cloudflare: { shared, ...(login == "cf" ? { login: "cf" } : {}) } }), []);
  return {
    local,
    token: "",
    wrangler: "You are logged in with an API Token",
    zones: {
      "verify-shell.example": { id: "z1", account: ACC, active: true, ssl: true, analytics: false },
      "verify-pages.example.net": { id: "z2", account: ACC, active: true, ssl: true, analytics: false },
    },
    subdomain: "verify-sub",
    access: true,
    held: {
      cloudflare: {
        accounts: [ACC],
        zones: {
          "verify-shell.example": { account: ACC, records: [], routes: [], domains: [] },
          "verify-pages.example.net": { account: ACC, records: [], routes: [], domains: [] },
        },
        otherZones: [],
        workers: ["erga-verify-1"],
        databases: [],
        buckets: [],
        team: "verify-team",
        apps: [],
        providers: [],
      },
    },
    browsers: { chromium: true, firefox: true, webkit: true },
    safari: { version: "26.2", automation: "", preview: true },
    system: "26.2",
  };
}

function runPrereqScenario(scenario: PrereqScenario): string[] {
  const bad: string[] = [];
  if (scenario == "allPassingDedicatedAndShared") {
    checkEq(bad, "safari-constant", SAFARI, [26, 2]);
    checkEq(
      bad,
      "frames-keep-cookies-matrix",
      [
        framesKeepCookies("26.2", "26.2"),
        framesKeepCookies("27.0", "26.2"),
        framesKeepCookies("26.2", "27.0"),
        framesKeepCookies("26.1", "26.2"),
        framesKeepCookies("26.2", "26.1"),
        framesKeepCookies("", "26.2"),
      ],
      [true, true, true, false, false, false]
    );

    const ded = decide(makeHappyFacts(false, "file"));
    const dBy = Object.fromEntries(ded.map((p) => [p.id, p])) as Record<Id, Prereq>;
    checkEq(
      bad,
      "all-12-done-dedicated",
      ded.every((p) => p.done && p.todo == "" && p.title.length > 0 && p.detail.length > 0),
      true
    );
    checkEq(
      bad,
      "dedicated-details",
      [
        dBy.config.detail,
        dBy.token.detail,
        dBy.wrangler.detail,
        dBy.cloudflare.detail,
        dBy.zones.detail,
        dBy["workers-dev"].detail,
        dBy.analytics.detail,
        dBy.access.detail,
        dBy.browsers.detail,
        dBy["safari-version"].detail,
        dBy["safari-automation"].detail,
        dBy["safari-preview"].detail,
      ],
      [
        "Cloudflare ...aaaaaa: shells under verify-shell.example, other-site content under verify-pages.example.net, the team verify-team.",
        "The token is in .erga/verify-cloudflare.token, a file of this user's only.",
        "wrangler is signed in with the token.",
        "The token reaches only ...aaaaaa. Its Workers, the DNS records and routes of verify-shell.example and verify-pages.example.net, and the team verify-team's Access applications are all the suite's.",
        "verify-shell.example and verify-pages.example.net: active, and each host gets a certificate.",
        "The test issuer answers on verify-sub.workers.dev.",
        "No automatic setup on the test zones.",
        "The team verify-team: the token may make Access applications and policies.",
        "All three are installed.",
        "Safari 26.2 on macOS 26.2.",
        "safaridriver makes a session.",
        "Installed.",
      ]
    );
    const sh = decide(makeHappyFacts(true, "cf"));
    const sBy = Object.fromEntries(sh.map((p) => [p.id, p])) as Record<Id, Prereq>;
    checkEq(
      bad,
      "all-12-done-shared-cf",
      sh.every((p) => p.done && p.todo == ""),
      true
    );
    checkEq(
      bad,
      "shared-details-and-titles",
      [
        sBy.config.detail.includes("(shared:"),
        sBy.token.title,
        sBy.token.detail.includes("cf CLI is signed in"),
        sBy.cloudflare.title.includes("(a shared account)"),
        sBy.cloudflare.detail.includes("holds other work"),
        sBy.access.detail.includes("(shared:"),
      ],
      [true, "The cf CLI's login, as the suite's Cloudflare API token", true, true, true, true]
    );
    return bad;
  }

  // allFailingBranches
  const badLocal = localOf(null, []);
  const f1: Facts = {
    local: badLocal,
    token: "missing token",
    wrangler: "",
    zones: {},
    subdomain: null,
    access: null,
    held: {
      cloudflare: {
        accounts: null,
        zones: {},
        otherZones: null,
        workers: null,
        databases: null,
        buckets: null,
        team: null,
        apps: null,
        providers: null,
      },
    },
    browsers: { chromium: true, firefox: false, webkit: false },
    safari: { version: "", automation: "no safaridriver", preview: false },
    system: "15.0",
  };
  const r1 = decide(f1);
  const r1By = Object.fromEntries(r1.map((p) => [p.id, p])) as Record<Id, Prereq>;
  checkEq(
    bad,
    "all-12-failing",
    r1.every((p) => !p.done && p.todo.length > 0),
    true
  );
  checkEq(
    bad,
    "r1-details-and-todos",
    [
      r1By.wrangler.detail,
      r1By.cloudflare.detail,
      r1By.zones.detail,
      r1By.zones.todo,
      r1By["workers-dev"].detail,
      r1By.analytics.detail,
      r1By.analytics.todo.includes("each test zone"),
      r1By.access.detail,
      r1By.browsers.detail,
      r1By.browsers.todo,
      r1By["safari-version"].detail,
      r1By["safari-automation"].detail,
      r1By["safari-preview"].detail,
    ],
    [
      "Not asked: there is no token.",
      "Not read: the settings or the token are missing.",
      "No test zone is named.",
      "Name the test zones first.",
      "The account has no workers.dev subdomain, or the token can't read it.",
      "Not read: the token sees no zone, or can't read Web Analytics.",
      true,
      "No team is named.",
      "Not installed: firefox, webkit.",
      "bunx playwright-core install firefox webkit",
      "Safari is not installed.",
      "no safaridriver",
      "Not installed. No run uses it yet.",
    ]
  );

  // Partial failure details: inactive zone, SSL off, analytics on, access false, wrong team, foreign worker, old Safari, wrangler failed
  const f2 = makeHappyFacts(false, "file");
  f2.wrangler = "Not logged in";
  f2.zones["verify-shell.example"] = { id: "z1", account: ACC, active: false, ssl: false, analytics: true };
  f2.zones["verify-pages.example.net"] = null;
  f2.access = false;
  f2.held.cloudflare.workers = ["prod-app"];
  f2.held.cloudflare.team = "other-team";
  f2.safari = { version: "26.1", automation: "", preview: false };
  f2.system = "";
  const r2 = decide(f2);
  const byId = Object.fromEntries(r2.map((p) => [p.id, p])) as Record<Id, Prereq>;
  checkEq(bad, "wrangler-failed-with-token", [byId.wrangler.done, byId.wrangler.detail], [false, "wrangler does not take the token."]);
  checkEq(
    bad,
    "zones-inactive-ssl-missing",
    [byId.zones.done, byId.zones.detail, byId.zones.todo.includes("edge-certificates")],
    [
      false,
      "verify-shell.example is not active; Universal SSL is off on verify-shell.example; the token sees no zone verify-pages.example.net.",
      true,
    ]
  );
  checkEq(bad, "analytics-unread-when-zone-null", [byId.analytics.done, byId.analytics.detail.includes("Not read")], [false, true]);
  checkEq(bad, "access-wrong-team", [byId.access.done, byId.access.detail], [false, "The account's team is other-team, not verify-team."]);
  checkEq(bad, "cloudflare-foreign-worker", [byId.cloudflare.done, byId.cloudflare.detail.includes("prod-app")], [false, true]);
  checkEq(
    bad,
    "old-safari-fails-version",
    [
      byId["safari-version"].done,
      byId["safari-version"].detail.includes("macOS ?:") && byId["safari-version"].detail.includes("keeps no cookie"),
    ],
    [false, true]
  );

  // Analytics automatic setup on + access denied / null on matching team + shared cf-login todos
  const f3 = makeHappyFacts(false, "file");
  f3.zones["verify-shell.example"]!.analytics = true;
  f3.access = false;
  const r3 = Object.fromEntries(decide(f3).map((p) => [p.id, p])) as Record<Id, Prereq>;
  checkEq(
    bad,
    "analytics-on-detected",
    [r3.analytics.done, r3.analytics.detail, r3.analytics.todo.includes("verify-shell.example")],
    [false, "Automatic setup is on for verify-shell.example: it adds a script to each page, and invariant 4 fails.", true]
  );
  checkEq(bad, "access-false-detected", [r3.access.done, r3.access.detail], [false, "The token may not edit Access."]);
  f3.access = null;
  const r3Null = Object.fromEntries(decide(f3).map((p) => [p.id, p])) as Record<Id, Prereq>;
  checkEq(bad, "access-null-not-asked", r3Null.access.detail.includes("Not asked"), true);

  // Shared account with no team named, cf login todos
  const f4 = makeHappyFacts(true, "cf");
  f4.local = localOf(makeBaseJson({ cloudflare: { shared: true, login: "cf", team: "" } }), []);
  f4.token = "no cf login";
  f4.wrangler = "";
  const r4 = Object.fromEntries(decide(f4).map((p) => [p.id, p])) as Record<Id, Prereq>;
  checkEq(
    bad,
    "shared-no-team-and-cf-todos",
    [
      r4.token.todo,
      r4.wrangler.todo,
      r4.cloudflare.todo.includes("Move anything that the suite did not make out of the two test zones"),
      r4.access.detail,
      r4.access.todo.includes("Setting 4 needs a dedicated account"),
    ],
    [
      "bunx cf auth login",
      "bunx cf auth login",
      true,
      "No team is named. The account is shared: its Zero Trust team holds other work.",
      true,
    ]
  );
  return bad;
}

defineOracle<{ scenario: PrereqScenario }, { scenario: PrereqScenario }, null>({
  id: "deploy.verify.prereqs",
  owns: ["deploy/verify/prereqs.ts"],
  law: {
    id: "deploy.verify.prereqs.law",
    statement:
      "framesKeepCookies enforces Safari >= 26.2 AND macOS >= 26.2; decide() accurately classifies all 12 verify prerequisites across dedicated, shared, cf-login, foreign-resource, analytics, Access, and browser states.",
    authority: "deploy/verify/prereqs.ts",
  },
  histories: {
    fixed: [
      { name: "all-passing-dedicated-and-shared", history: { scenario: "allPassingDedicatedAndShared" } },
      { name: "all-failing-branches", history: { scenario: "allFailingBranches" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: (h, obs) => obs("failures", runPrereqScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("deploy.verify.prereqs.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-foreign-worker-marked-done",
      law: "deploy.verify.prereqs.law",
      difference: /cloudflare-foreign-worker/,
      history: "all-failing-branches",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["cloudflare-foreign-worker: got [true,false]"] } : o)),
    },
  ],
  determinism: true,
});
