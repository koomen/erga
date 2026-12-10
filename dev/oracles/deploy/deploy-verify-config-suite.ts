// Oracles for deploy/verify/{config,suite,prereqs}.ts:
//   1. `deploy.verify.config`: localOf validation matrix (including non-object JSON like "null"), hostsOf, siteOf,
//      readLocal, tokenOf (0600 permission & empty checks), and dedicatedEnv.
//   2. `deploy.verify.suite`: differential real-vs-toy for stepAfter/resultOf (with Arbitrary) plus units, hostsOf,
//      neededBy, readiness, tally, matrix, unitOfName, leftOf, commandOf, took, and headline.
//   3. `deploy.verify.prereqs`: SAFARI / framesKeepCookies boundary matrix and decide() across all 12 prerequisites
//      in dedicated, shared, cf-login, and failing states.
// Imported by dev/oracles/deploy/deploy-verify-safe.oracle.test.ts.

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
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
import {
  BROWSER_NEEDS,
  BROWSERS,
  commandOf,
  headline,
  hostsOf as suiteHostsOf,
  type KeptUnits,
  type Left,
  leftOf,
  matrix,
  type Mode,
  neededBy,
  readiness,
  resultOf,
  type RunRecord,
  type State,
  stepAfter,
  type StepName,
  tally,
  took,
  unitOfName,
  units,
} from "../../../deploy/verify/suite.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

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
// Law 2: deploy/verify/suite.ts (`stepAfter`/`resultOf` differential + commands)
// ============================================================================

const StepDoneSchema = Schema.Struct({
  step: Schema.Literals(["deploy", "update", "check", "remove"]),
  code: Schema.Literals([0, 1]),
});
const SuiteStepHistorySchema = Schema.Struct({
  mode: Schema.Literals(["run", "keep", "update"]),
  done: Schema.Array(StepDoneSchema).check(Schema.isMaxLength(3)),
  stopped: Schema.Boolean,
  ended: Schema.Boolean,
  alive: Schema.Boolean,
  hasFailRow: Schema.Boolean,
  hasLeft: Schema.Boolean,
});
type SuiteStepHistory = typeof SuiteStepHistorySchema.Type;

function runSuiteStep(h: SuiteStepHistory, mode: "real" | "toy") {
  const done = h.done.map((d) => ({ step: d.step as StepName, code: d.code }));
  const rec: RunRecord = {
    id: "r1",
    unit: "1",
    command: "run",
    from: "/tmp",
    pid: 123,
    pidStart: "t",
    commit: "abc",
    browsers: ["chromium"],
    started: "2026-12-09T00:00:00Z",
    ...(h.ended ? { ended: "2026-12-09T00:05:00Z" } : {}),
    steps: done.map((d) => ({ ...d, started: "2026-12-09T00:00:00Z" })),
    rows: [
      { check: "c1", ok: true, note: "ok", browser: "chromium" },
      ...(h.hasFailRow ? [{ check: "c2", ok: false, note: "bad", browser: "chromium" }] : []),
    ],
    left: h.hasLeft ? ["erga-verify-1"] : [],
  };
  if (mode == "real") {
    return {
      next: stepAfter(h.mode as Mode, done, h.stopped),
      result: resultOf(rec, () => h.alive),
    };
  }
  const first: StepName = h.mode == "update" ? "update" : "deploy";
  const last = done.at(-1);
  let next: StepName | null;
  if (!last) next = first;
  else {
    const remove: StepName | null = h.mode == "run" || (h.mode == "keep" && done[0].code != 0) ? "remove" : null;
    if (last.step == first) next = last.code == 0 && !h.stopped ? "check" : remove;
    else next = last.step == "check" ? remove : null;
  }
  let result: "running" | "passed" | "failed" | "stopped";
  if (!h.ended) result = h.alive ? "running" : "stopped";
  else {
    const expectedSteps = done.some((s) => s.step == "remove") ? 3 : 2;
    const well = done.length == expectedSteps && done.every((s) => s.code == 0);
    result = well && !h.hasFailRow && !h.hasLeft ? "passed" : "failed";
  }
  return { next, result };
}

function runSuiteMatrixChecks(): string[] {
  const bad: string[] = [];
  const all = units();
  checkEq(
    bad,
    "units-table",
    all.map((u) => [u.id, u.name, u.where, u.needs, u.wants, u.cost.slice(0, 22), u.keep.slice(0, 16), u.title.length > 10]),
    [
      [
        "1",
        "cf-oauth",
        "cloudflare",
        ["config", "token", "cloudflare", "zones", "browsers"],
        ["analytics"],
        "Cloudflare: some Worke",
        "$0 for each hour",
        true,
      ],
      [
        "2",
        "cf-sso",
        "cloudflare",
        ["config", "token", "wrangler", "cloudflare", "zones", "workers-dev", "browsers"],
        ["analytics"],
        "Cloudflare: some Worke",
        "$0 for each hour",
        true,
      ],
      [
        "3",
        "cf-sso-same",
        "cloudflare",
        ["config", "token", "wrangler", "cloudflare", "zones", "workers-dev", "browsers"],
        ["analytics"],
        "Cloudflare: some Worke",
        "$0 for each hour",
        true,
      ],
      [
        "4",
        "cf-access",
        "cloudflare",
        ["config", "token", "wrangler", "cloudflare", "zones", "workers-dev", "browsers", "access"],
        ["analytics"],
        "Cloudflare: two Worker",
        "$0 for each hour",
        true,
      ],
      [
        "deploys",
        "cf-deploys",
        "cloudflare",
        ["config", "token", "cloudflare", "zones"],
        [],
        "Cloudflare: some Worke",
        "$0 for each hour",
        true,
      ],
    ]
  );
  checkEq(
    bad,
    "browsers-and-needs",
    [BROWSERS, BROWSER_NEEDS],
    [["chromium", "firefox", "webkit", "safari"], { safari: ["safari-automation"] }]
  );
  checkEq(
    bad,
    "suite-hosts-of",
    [
      suiteHostsOf("1", { shell: "s.example", content: "c.example.net" }),
      suiteHostsOf("deploys", { shell: "s.example", content: "c.example.net" }),
    ],
    [
      ["s1.s.example", "*.c1.c.example.net"],
      ["s7.s.example", "*.c7.c.example.net"],
    ]
  );
  checkEq(
    bad,
    "needed-by-access-and-safari",
    [neededBy("access"), neededBy("safari-automation"), neededBy("safari-preview")],
    [["4"], ["safari"], []]
  );

  // unitOfName, leftOf, tally, matrix, took
  checkEq(
    bad,
    "unit-of-name",
    [
      unitOfName("erga-verify-1"),
      unitOfName("erga-verify-gate-2"),
      unitOfName("erga-verify-stub-3-open"),
      unitOfName("erga-verify-idp-4"),
      unitOfName("erga-verify-deploys-files"),
      unitOfName("erga-verify-7"),
      unitOfName("other"),
    ],
    ["1", "2", "3", "4", "deploys", null, null]
  );

  const leftList: Left[] = [
    { kind: "Worker", name: "erga-verify-1", unit: "1" },
    { kind: "Worker", name: "erga-verify-2", unit: "2" },
    { kind: "Worker", name: "erga-verify-orphan", unit: null },
  ];
  const kept1: KeptUnits = { "1": { since: "2026-12-09", hosts: ["s1.example"] } };
  checkEq(
    bad,
    "left-of-filters-kept",
    leftOf(leftList, kept1).map((l) => l.name),
    ["erga-verify-2", "erga-verify-orphan"]
  );
  const u1 = all.find((u) => u.id == "1")!;

  const rows = [
    { check: "A", ok: true, note: "ok", browser: "chromium" },
    { check: "B", ok: false, note: "no", browser: "chromium" },
    { check: "A", ok: null, note: "skip", browser: "" },
  ];
  checkEq(
    bad,
    "tally-and-matrix",
    [tally(rows), matrix(rows).columns, matrix(rows).checks.map((c) => c.check)],
    [
      [
        { browser: "chromium", pass: 1, fail: 1, skipped: 0 },
        { browser: "requests", pass: 0, fail: 0, skipped: 1 },
      ],
      ["chromium", "requests"],
      ["A", "B"],
    ]
  );
  checkEq(bad, "took-format", [took(42.4), took(185)], ["42 s", "3 min 5 s"]);

  // Prereq list helpers
  const allIds: Id[] = [
    "config",
    "token",
    "wrangler",
    "cloudflare",
    "zones",
    "workers-dev",
    "analytics",
    "access",
    "browsers",
    "safari-version",
    "safari-automation",
    "safari-preview",
  ];
  const mkPrereqs = (off: Id[] = []): Prereq[] =>
    allIds.map((id) => ({ id, title: `T:${id}`, done: !off.includes(id), detail: "d", todo: `do:${id}` }));

  const readyWeak = readiness(u1, mkPrereqs(["analytics"]));
  checkEq(bad, "readiness-weak", readyWeak.at == "ready" && readyWeak.weak.map((p) => p.id), ["analytics"]);
  const blockedSafari = readiness(u1, mkPrereqs(["safari-automation"]), ["safari"]);
  checkEq(bad, "readiness-safari-blocked", blockedSafari.at == "blocked" && blockedSafari.by.map((p) => p.id), ["safari-automation"]);

  // commandOf full matrix
  const pAll = mkPrereqs();
  const baseOpts = { prereqs: pAll, left: [] as Left[], kept: {} as KeptUnits, browsers: ["chromium"] };
  checkEq(bad, "cmd-empty-check", commandOf([], false, baseOpts), { at: "check" });
  checkEq(bad, "cmd-check-rejects-extra", commandOf(["check", "1"], true, { ...baseOpts, options: ["--yes"] }), {
    at: "fail",
    why: "The check deploys nothing and asks nothing: it takes no 1, --keep, --yes. Nothing ran.",
    next: undefined,
  });
  checkEq(bad, "cmd-keep-with-verb-fails", commandOf(["remove", "1"], true, baseOpts), {
    at: "fail",
    why: "--keep goes with a run: bun erga verify <setting> --keep.",
    next: undefined,
  });
  checkEq(bad, "cmd-yes-with-verb-fails", commandOf(["update", "1"], false, { ...baseOpts, options: ["--yes"] }), {
    at: "fail",
    why: "--yes goes with a run: update asks nothing. Leave it out. Nothing ran.",
    next: undefined,
  });
  checkEq(bad, "cmd-browsers-with-remove-fails", commandOf(["remove", "1"], false, { ...baseOpts, options: ["--browsers"] }), {
    at: "fail",
    why: "--browsers goes with a run or an update: remove checks nothing. Leave it out. Nothing ran.",
    next: undefined,
  });
  checkEq(bad, "cmd-unknown-setting", commandOf(["nope"], false, baseOpts), {
    at: "fail",
    why: "No setting nope: 1, 2, 3, 4, deploys, or all.",
    next: undefined,
  });
  checkEq(bad, "cmd-verb-no-name", commandOf(["remove"], false, baseOpts), {
    at: "fail",
    why: "Name the setting: bun erga verify remove <setting>|all.",
    next: undefined,
  });
  const remOk = commandOf(["remove", "cf-oauth"], false, baseOpts);
  checkEq(bad, "cmd-remove-ok", [remOk.at, remOk.at == "remove" && remOk.targets.map((t) => t.id)], ["remove", ["1"]]);
  checkEq(bad, "cmd-update-not-kept-named", commandOf(["update", "1"], false, baseOpts), {
    at: "fail",
    why: "Setting 1 (Cloudflare, OAuth, content on another site) is not kept.",
    next: "bun erga verify 1 --keep",
  });
  checkEq(bad, "cmd-update-all-none-kept", commandOf(["update", "all"], false, baseOpts), {
    at: "fail",
    why: "No setting is kept.",
    next: "bun erga verify <setting> --keep",
  });
  const updOk = commandOf(["update", "1"], false, { ...baseOpts, kept: kept1 });
  checkEq(bad, "cmd-update-kept-ok", [updOk.at, updOk.at == "update" && updOk.targets.map((t) => t.id)], ["update", ["1"]]);
  const runKept = commandOf(["1"], false, { ...baseOpts, kept: kept1 });
  checkEq(bad, "cmd-run-kept-fails", [runKept.at, runKept.at == "fail" && runKept.next], ["fail", "bun erga verify update 1"]);
  const runBlocked = commandOf(["4"], false, { ...baseOpts, prereqs: mkPrereqs(["access"]) });
  checkEq(
    bad,
    "cmd-run-blocked-named",
    [runBlocked.at, runBlocked.at == "fail" && runBlocked.why.includes("T:access (do:access)"), runBlocked.at == "fail" && runBlocked.next],
    ["fail", true, "bun erga verify"]
  );
  checkEq(bad, "cmd-run-all-none-ready", commandOf(["all"], false, { ...baseOpts, prereqs: mkPrereqs(["config"]) }), {
    at: "fail",
    why: "No setting is ready.",
    next: "bun erga verify",
  });
  const allMinusAccess = commandOf(["all"], false, { ...baseOpts, prereqs: mkPrereqs(["access"]) });
  checkEq(
    bad,
    "cmd-all-skips-blocked-with-note",
    [
      allMinusAccess.at,
      allMinusAccess.at == "run" && allMinusAccess.targets.length,
      allMinusAccess.at == "run" && allMinusAccess.notes[0]?.endsWith("It stays out."),
    ],
    ["run", 4, true]
  );
  const leftRef = commandOf(["2"], false, { ...baseOpts, left: leftList });
  checkEq(
    bad,
    "cmd-leftover-refuses",
    [leftRef.at, leftRef.at == "fail" && leftRef.why.includes("erga-verify-2"), leftRef.at == "fail" && leftRef.next],
    ["fail", true, "bun erga verify remove 2"]
  );
  checkEq(bad, "cmd-keep-one-ok", commandOf(["1"], true, baseOpts).at, "keep");
  const updAll = commandOf(["update", "all"], false, { ...baseOpts, kept: kept1 });
  checkEq(
    bad,
    "cmd-update-all-kept-ignores-nonkept-quietly",
    [updAll.at, updAll.at == "update" && updAll.targets.map((t) => t.id), updAll.at == "update" && updAll.notes],
    ["update", ["1"], []]
  );

  // headline
  checkEq(bad, "headline-null", headline(null, {}, {}), "The prerequisites are not checked yet.");
  const st: State = { at: "t", prereqs: mkPrereqs(["access"]), left: leftList, unread: [] };
  checkEq(
    bad,
    "headline-with-kept-and-left",
    headline(st, { "1": "passed", "2": "failed" }, kept1),
    "Setup: 9 of 10 done. Settings: 4 of 5 ready, 1 passed. Kept: 1. 2 left in the accounts."
  );
  return bad;
}

defineOracle<SuiteStepHistory, SuiteStepHistory, ReturnType<typeof runSuiteStep>>({
  id: "deploy.verify.suite",
  owns: ["deploy/verify/suite.ts"],
  law: {
    id: "deploy.verify.suite.law",
    statement:
      "stepAfter/resultOf implement exact verify run/keep/update step progression and pass criteria; commandOf enforces option rules, kept/blocked/leftover refusals; unitOfName, leftOf, tally, matrix, and headline stay exact.",
    authority: "deploy/verify/suite.ts",
  },
  arbitrary: Arbitrary.schema(SuiteStepHistorySchema),
  histories: {
    fixedSeeds: [751, 752],
    runs: 30,
    random: true,
    fixed: [
      {
        name: "run-deploy-ok-to-check",
        history: {
          mode: "run",
          done: [{ step: "deploy", code: 0 }],
          stopped: false,
          ended: false,
          alive: true,
          hasFailRow: false,
          hasLeft: false,
        },
      },
      {
        name: "keep-deploy-failed-removes",
        history: {
          mode: "keep",
          done: [{ step: "deploy", code: 1 }],
          stopped: false,
          ended: true,
          alive: false,
          hasFailRow: false,
          hasLeft: false,
        },
      },
      {
        name: "keep-check-ok-ends-without-remove",
        history: {
          mode: "keep",
          done: [
            { step: "deploy", code: 0 },
            { step: "check", code: 0 },
          ],
          stopped: false,
          ended: true,
          alive: false,
          hasFailRow: false,
          hasLeft: false,
        },
      },
      {
        name: "update-empty-starts-update",
        history: { mode: "update", done: [], stopped: false, ended: false, alive: false, hasFailRow: false, hasLeft: false },
      },
      {
        name: "run-full-three-steps-with-left-fails",
        history: {
          mode: "run",
          done: [
            { step: "deploy", code: 0 },
            { step: "check", code: 0 },
            { step: "remove", code: 0 },
          ],
          stopped: false,
          ended: true,
          alive: false,
          hasFailRow: false,
          hasLeft: true,
        },
      },
    ],
  },
  model: (h) => runSuiteStep(h, "toy"),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h, obs) => {
        obs("out", runSuiteStep(h, "real"));
        obs("matrix", runSuiteMatrixChecks());
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive: (h, obs) => {
        obs("out", runSuiteStep(h, "toy"));
        obs("matrix", []);
      },
    },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    const mat = (trace.find((o: Observation) => o.checkpoint == "matrix")?.value as string[] | undefined) ?? ["missing"];
    if (!actual) return violation("deploy.verify.suite.law", "out", "missing out");
    if (mat.length) return violation("deploy.verify.suite.law", "matrix", mat.join("; "), { actual: mat, expected: [] });
    return differs("deploy.verify.suite.law", "out", actual, expected, "verify suite step/result diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-leftover-resource-passing-run",
      law: "deploy.verify.suite.law",
      difference: /diverged/,
      history: "run-full-three-steps-with-left-fails",
      corrupt: (t) => t.map((o) => (o.checkpoint == "out" ? { ...o, value: { next: null, result: "passed" } } : o)),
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
