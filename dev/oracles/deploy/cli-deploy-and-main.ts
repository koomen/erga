// Erga Oracles for deploy/cli/deploy.ts and deploy/cli/main.ts.
// Imported by dev/oracles/deploy/deploy-cli-flow.oracle.test.ts.

import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { type AwsEntry, type CloudflareEntry, entryOf, readConfig, withEntry, writeConfig } from "../../../deploy/cli/config.ts";
import {
  commitOf,
  deployInstance,
  domainRefusal,
  entryTarget,
  whenNoRelease,
  isAncestor,
  mocked,
  netOf,
  pushTo,
  remoteHead,
  rollbackInstance,
  trackedHead,
} from "../../../deploy/cli/deploy.ts";
import { specOf, sqlOf, putSpec } from "../../../deploy/cli/instance.ts";
import { main } from "../../../deploy/cli/main.ts";
import { RELEASE_TYPE, sha256Hex } from "../../../deploy/deployer/source.ts";
import { Cloudflare } from "../../../deploy/hosts/cloudflare/deployer/cloudflare-api.ts";
import { ROOT, sh } from "../../../deploy/root.ts";
import type { Suite } from "../../../dev/workflow/test-run.ts";
import { FLEET_ACCOUNT, mockCloudflare } from "../../../tests/mocks/mock-cloudflare.ts";
import { defineOracle, differs, pass } from "../index.ts";

let deployCliLock: Promise<void> = Promise.resolve();
async function withDeployCliLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const prev = deployCliLock;
  deployCliLock = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

interface DeployGitFixture {
  root: string;
  bare: string;
  clone: string;
  c1: string;
  c2: string;
  largeSha: string;
}
let cachedFixture: DeployGitFixture | null = null;
function getGitFixture(): DeployGitFixture {
  if (cachedFixture) return cachedFixture;
  const root = mkdtempSync(join(tmpdir(), "erga-deploy-git-"));
  const bare = join(root, "origin.git");
  const clone = join(root, "clone");
  const git = (cwd: string, args: string[]) => {
    const r = sh(["git", ...args], {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
    if (!r.ok) throw new Error(`git ${args.join(" ")} failed: ${r.err}`);
    return r.out;
  };
  mkdirSync(bare);
  mkdirSync(clone);
  git(bare, ["init", "--bare", "-b", "main"]);
  git(clone, ["init", "-b", "main"]);
  git(clone, ["remote", "add", "origin", bare]);
  const largeBytes = new TextEncoder().encode("large-payload-v1");
  const largeSha = new Bun.CryptoHasher("sha256").update(largeBytes).digest("hex");
  writeFileSync(join(clone, "a.txt"), "one\n");
  writeFileSync(join(clone, "large.txt"), largeBytes);
  git(clone, ["add", "."]);
  git(clone, ["commit", "-m", "init"]);
  const c1 = git(clone, ["rev-parse", "HEAD"]);
  git(clone, ["push", "-u", "origin", "main"]);
  // Second branch `next` with c2
  git(clone, ["checkout", "-b", "next"]);
  writeFileSync(join(clone, "b.txt"), "two\n");
  git(clone, ["add", "."]);
  git(clone, ["commit", "-m", "next commit"]);
  const c2 = git(clone, ["rev-parse", "HEAD"]);
  git(clone, ["push", "-u", "origin", "next"]);
  git(clone, ["checkout", "main"]);
  cachedFixture = { root, bare, clone, c1, c2, largeSha };
  process.on("exit", () => rmSync(root, { recursive: true, force: true }));
  return cachedFixture;
}

function makeFleetEntry(overrides: Partial<CloudflareEntry> = {}): CloudflareEntry {
  return {
    host: "example.com",
    repo: "github.com/example/erga",
    branch: "main",
    account: FLEET_ACCOUNT,
    worker: "erga",
    database: "erga",
    app: { kind: "domain", zoneName: "example.com", hostname: "example.com" },
    pages: { kind: "zone", zoneName: "example-pages.com", domain: "example-pages.com" },
    vars: { GITHUB_CLIENT_ID: "Ov23-fleet" },
    ...overrides,
  };
}

async function makeFakeRegistry(commit: string, opts: { largeSha?: string; fail?: boolean } = {}) {
  const bundleObj = {
    index: {
      version: commit,
      built: "2026-12-09T00:00:00.000Z",
      worker: {
        name: "erga",
        compatibilityDate: "2026-11-01",
        env: {
          DB: { type: "d1", name: "erga" },
        },
      },
      mainModule: "index.js",
      modules: ["index.js"],
      assets: ["page.js"],
      migrations: ["0001_erga.sql"],
      ...(opts.largeSha ? { large: [{ path: "/large.txt", source: "large.txt", sha256: opts.largeSha, size: 16 }] } : {}),
    },
    files: {
      "bundle/index.js": btoa("export default {}"),
      "assets/page.js": btoa("console.log(1)"),
      "migrations/0001_erga.sql": btoa("CREATE TABLE IF NOT EXISTS users (login TEXT);"),
    },
  };
  const bytes = new TextEncoder().encode(JSON.stringify(bundleObj));
  const digest = `sha256:${await sha256Hex(bytes)}`;
  const manifest = { schemaVersion: 2, artifactType: RELEASE_TYPE, layers: [{ mediaType: RELEASE_TYPE, digest, size: bytes.byteLength }] };
  return async (input: Request | string | URL) => {
    const url = String(input);
    if (opts.fail) return new Response("denied", { status: 403 });
    if (url.includes("/token?")) return Response.json({ token: "reg-tok" });
    if (url.endsWith(`/manifests/${commit}`)) return Response.json(manifest);
    if (url.endsWith(`/blobs/${digest}`)) return new Response(new Uint8Array(bytes));
    return new Response("not found", { status: 404 });
  };
}

// ================================================================ 1. deploy/cli/deploy.ts

const DeployCaseSchema = Schema.Struct({
  scenario: Schema.Literals(["pure-git-refusals", "code-deploy-and-spec", "domains-and-rollback"]),
  flag: Schema.Boolean,
});
type DeployHistory = typeof DeployCaseSchema.Type;

defineOracle({
  id: "deploy.cli.deploy-and-rollback",
  owns: ["deploy/cli/deploy.ts"],
  law: {
    id: "deploy-cli-deploy-and-rollback-safety",
    statement:
      "deploy.ts builds entryTarget with no secrets, validates custom domains via domainRefusal, resolves commits/ancestry/remoteHead/trackedHead/pushTo, switches netOf under ERGA_DEPLOY_MOCK, refuses missing entries, AWS --domain, mixed --domain/--remove-domain, invalid SERVER_CONFIG/SERVER_DEFAULTS, off-branch commits, failing test suites, and entry-vs-instance spec mismatches unless --write-spec is passed, reconciles bound database names into config, fetches digest-verified releases with git large-file checks, waits for GitHub's build of a commit and refuses (naming --build-here, building nothing) when none comes, builds here at once only for --build-here and the verify suite, and in setup's deploy builds here only when GitHub runs no release workflow for the commit (refusing a failed run), handles --domain pipeline (including Unhealthy rollback), --remove-domain detach/unpublish, and rollbackInstance with confirmation.",
    authority: "deploy/cli/deploy.ts",
  },
  arbitrary: Arbitrary.schema(DeployCaseSchema),
  histories: {
    fixedSeeds: [4905],
    runs: 3,
    fixed: [
      {
        name: "dep-pure-git-refusals-mock-on",
        enters: ["dep:pure-git", "dep:refusals"],
        history: { scenario: "pure-git-refusals", flag: true },
      },
      {
        name: "dep-pure-git-refusals-mock-off",
        enters: ["dep:pure-git", "dep:refusals"],
        history: { scenario: "pure-git-refusals", flag: false },
      },
      { name: "dep-code-deploy-with-tests", enters: ["dep:code-deploy"], history: { scenario: "code-deploy-and-spec", flag: true } },
      {
        name: "dep-code-deploy-no-tests-write-spec",
        enters: ["dep:code-deploy"],
        history: { scenario: "code-deploy-and-spec", flag: false },
      },
      {
        name: "dep-domain-add-and-rollback-ok",
        enters: ["dep:domains-rollback"],
        history: { scenario: "domains-and-rollback", flag: true },
      },
      {
        name: "dep-domain-unhealthy-and-remove",
        enters: ["dep:domains-rollback"],
        history: { scenario: "domains-and-rollback", flag: false },
      },
    ],
  },
  states: ["dep:pure-git", "dep:refusals", "dep:code-deploy", "dep:domains-rollback"],
  model: (h: DeployHistory) => ({ scenario: h.scenario }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: DeployHistory, observe) => {
        const scenario = await withDeployCliLock(async () => {
          const prevMock = process.env.ERGA_DEPLOY_MOCK;
          const prevCfTok = process.env.CLOUDFLARE_API_TOKEN;
          const fix = getGitFixture();
          const tmp = mkdtempSync(join(tmpdir(), "erga-dep-cli-"));
          const dir = join(tmp, ".erga");
          try {
            // ============================================================ Scenario 1: pure-git-refusals
            if (h.scenario == "pure-git-refusals") {
              const e = makeFleetEntry({ subdomain: "my-sub", domains: ["docs.example.com"] });
              const tgt = entryTarget(e);
              const domOk =
                domainRefusal("docs.example.com") === null &&
                domainRefusal("Bad.Example.com")!.includes("--domain") &&
                domainRefusal("localhost")!.includes("--domain") &&
                domainRefusal(`${"a".repeat(250)}.com`)!.includes("--domain");
              const cMain = commitOf("main", fix.clone);
              const cShort = commitOf(fix.c2.slice(0, 8), fix.clone);
              let missingCommitErr = "";
              try {
                commitOf("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef", fix.clone);
              } catch (err) {
                missingCommitErr = (err as Error).message;
              }
              const ancOk = isAncestor(fix.clone, fix.c1, fix.c2) && !isAncestor(fix.clone, fix.c2, fix.c1);
              const rHeadMain = remoteHead(fix.clone, "origin", "main");
              const rHeadNone = remoteHead(fix.clone, "origin", "no-such-branch");
              let rHeadFailErr = "";
              try {
                remoteHead(fix.clone, "no-such-remote", "main");
              } catch (err) {
                rHeadFailErr = (err as Error).message;
              }
              const tHead = trackedHead(fix.clone, { host: "example.com", repo: fix.bare, branch: "main" });
              let tHeadErr = "";
              try {
                trackedHead(fix.clone, { host: "example.com", repo: fix.bare, branch: "missing-br" });
              } catch (err) {
                tHeadErr = (err as Error).message;
              }
              // pushTo: push c1 to a temp branch on origin, then verify non-FF push fails!
              const pushLogs: string[] = [];
              const tmpBr = `oracle-push-${h.flag ? "a" : "b"}`;
              pushTo({ clone: fix.clone, print: (l) => pushLogs.push(l) }, fix.c2, tmpBr);
              let nonFfErr = "";
              try {
                pushTo({ clone: fix.clone, print: () => {} }, fix.c1, tmpBr);
              } catch (err) {
                nonFfErr = (err as Error).message;
              }
              // netOf: ERGA_DEPLOY_MOCK=1 vs non-mock explicit token
              process.env.ERGA_DEPLOY_MOCK = h.flag ? "1" : "0";
              const isMocked = mocked();
              const netRes = h.flag ? await netOf({}) : await netOf({ token: "explicit-tok" });
              const pureGitOk =
                tgt.label == "example.com" &&
                Object.keys(tgt.secrets).length == 0 &&
                tgt.subdomain == "my-sub" &&
                tgt.domains?.join(",") == "docs.example.com" &&
                domOk &&
                cMain == fix.c1 &&
                cShort == fix.c2 &&
                missingCommitErr.includes("no commit") &&
                ancOk &&
                rHeadMain == fix.c1 &&
                rHeadNone === null &&
                rHeadFailErr.includes("ls-remote") &&
                tHead == fix.c1 &&
                tHeadErr.includes("bun erga track") &&
                pushLogs[0]?.includes(tmpBr) === true &&
                nonFfErr.includes("failed") &&
                isMocked === h.flag &&
                (h.flag ? netRes.token == "mock-machine-token" && netRes.quick.waitMs == 2000 : netRes.token == "explicit-tok");
              if (pureGitOk) observe("reach", "dep:pure-git");

              // Pre-flight refusals in deployInstance & rollbackInstance (all fail BEFORE network!)
              const awsE: AwsEntry = {
                host: "aws.example.com",
                repo: "github.com/example/erga",
                branch: "main",
                aws: {
                  account: "123456789012",
                  region: "us-west-2",
                  stack: "erga-prod",
                  machine: "i-0123456789abcdef0",
                  bucket: "erga-prod-bucket",
                  app: "aws.example.com",
                  pages: { kind: "domain", domain: "pages.example.com" },
                },
                vars: {},
              };
              const badCfgE = makeFleetEntry({ host: "badcfg.example.com", vars: { SERVER_CONFIG: "{not-json" } });
              const cfWithDom = makeFleetEntry({ host: "dom.example.com", domains: ["docs.example.com"] });
              writeConfig(dir, [awsE, badCfgE, cfWithDom].reduce(withEntry, { instances: [] }));
              const expectReject = async (p: Promise<unknown>, sub: string) => {
                try {
                  await p;
                  return false;
                } catch (err) {
                  return (err as Error).message.includes(sub);
                }
              };
              const refusalsOk =
                (await expectReject(deployInstance({ dir, host: "missing.example.com" }), "has no entry")) &&
                (await expectReject(rollbackInstance({ dir, host: "missing.example.com" }), "has no entry")) &&
                (await expectReject(deployInstance({ dir, host: "aws.example.com", domains: ["x.example.com"] }), "on AWS")) &&
                (await expectReject(
                  deployInstance({ dir, host: "dom.example.com", domains: ["a.example.com"], removeDomains: ["docs.example.com"] }),
                  "without --domain"
                )) &&
                (await expectReject(deployInstance({ dir, host: "dom.example.com", domains: ["BAD"] }), "--domain bad")) &&
                (await expectReject(deployInstance({ dir, host: "badcfg.example.com" }), "SERVER_CONFIG"));
              if (refusalsOk) observe("reach", "dep:refusals");
              return pureGitOk && refusalsOk ? h.scenario : "bad";
            }

            // ============================================================ Scenario 2: code-deploy-and-spec
            process.env.ERGA_DEPLOY_MOCK = "1";
            if (h.scenario == "code-deploy-and-spec") {
              const mock = mockCloudflare({ fleet: true });
              mock.state.schedules.erga = ["* * * * *"];
              // Point temp clone's origin to fix.bare via git url.insteadOf so github.com/example/erga resolves locally!
              const cloneDir = join(tmp, "work-clone");
              mkdirSync(cloneDir);
              sh(["git", "clone", "--quiet", fix.bare, cloneDir]);
              // Seed fleet config with github.com/example/erga and wrong database "wrong-db" (remoteOf falls back to origin when repo matches origin or use bare!)
              // Wait: remoteOf(clone, repo) checks origin URL; set origin URL? No, set origin URL via url.insteadOf or point entry.repo to github.com/example/erga and pass commit in mock mode without clone OR use clone with url.<bare>.insteadOf!
              // Even simpler: in cloneDir, set git config url.<fix.bare>.insteadOf https://github.com/example/erga.git!
              sh(["git", "config", `url.${fix.bare}.insteadOf`, "https://github.com/example/erga.git"], { cwd: cloneDir });
              sh(["git", "config", `url.${fix.bare}.insteadOf`, "https://github.com/example/erga"], { cwd: cloneDir });
              sh(["git", "remote", "set-url", "origin", "https://github.com/example/erga.git"], { cwd: cloneDir });

              const dbEntry = makeFleetEntry({ database: "wrong-db" });
              writeConfig(dir, withEntry({ instances: [] }, dbEntry));

              // Pre-seed a differing instance spec in D1 (branch: "old-branch") to test spec mismatch refusal & --write-spec!
              const cf = new Cloudflare("mock-machine-token", mock.fetch);
              const sql = await sqlOf(makeFleetEntry(), { cf });
              await putSpec(
                sql,
                specOf(makeFleetEntry({ branch: "old-branch" }), ["GITHUB_CLIENT_SECRET", "SECRETS_KEY", "SESSION_SECRET"])
              );

              // 1. Spec mismatch without --write-spec -> refuses naming --write-spec AND reconciles bound database "erga" into config!
              const mismatchLogs: string[] = [];
              let mismatchErr = "";
              try {
                await deployInstance({
                  dir,
                  host: "example.com",
                  clone: cloneDir,
                  net: mock.fetch,
                  print: (l) => mismatchLogs.push(l),
                });
              } catch (err) {
                mismatchErr = (err as Error).message;
              }
              const boundReconciled =
                entryOf(readConfig(dir), "example.com") &&
                (entryOf(readConfig(dir), "example.com") as CloudflareEntry).database == "erga" &&
                mismatchLogs.some((l) => l.includes("bound to the database erga")) &&
                mismatchErr.includes("--write-spec");

              // 2. Off-branch commit c2 on branch `main` (whose head is c1) -> refuses naming bun erga track!
              let offBranchErr = "";
              try {
                await deployInstance({
                  dir,
                  host: "example.com",
                  commit: fix.c2,
                  clone: cloneDir,
                  writeSpec: true,
                  net: mock.fetch,
                  print: () => {},
                });
              } catch (err) {
                offBranchErr = (err as Error).message;
              }
              const offBranchOk = offBranchErr.includes("is not a commit of main");

              // 3. Failing test suite refuses deploy (when flag=true)
              let failSuiteOk = true;
              if (h.flag) {
                const failSuite: Suite = (_d, log) => {
                  writeFileSync(log, "FAIL unit.test.ts\n");
                  return null;
                };
                let suiteErr = "";
                try {
                  await deployInstance({
                    dir,
                    host: "example.com",
                    clone: cloneDir,
                    suite: failSuite,
                    net: mock.fetch,
                    print: () => {},
                  });
                } catch (err) {
                  suiteErr = (err as Error).message;
                }
                failSuiteOk = suiteErr.includes("It does not deploy.");
                rmSync(join(dir, "tests"), { recursive: true, force: true });
              }

              // 4. Registry failure (403) refuses without building!
              const badReg = await makeFakeRegistry(fix.c1, { fail: true });
              let regErr = "";
              try {
                await deployInstance({
                  dir,
                  host: "example.com",
                  clone: cloneDir,
                  noTests: true,
                  net: mock.fetch,
                  registry: badReg,
                  print: () => {},
                });
              } catch (err) {
                regErr = (err as Error).message;
              }
              const regRefusedOk = regErr.includes("403");

              // 4b. GitHub never builds the commit: the deploy waits, asks again, then refuses and names --build-here; it builds nothing.
              const noneReg = await makeFakeRegistry("0".repeat(40));
              let asks = 0;
              const counted = (async (input: Request | string | URL) => {
                if (String(input).includes("/manifests/")) asks++;
                return noneReg(input);
              }) as typeof fetch;
              const waitLogs: string[] = [];
              let waitErr = "";
              try {
                await deployInstance({
                  dir,
                  host: "example.com",
                  clone: cloneDir,
                  noTests: true,
                  net: mock.fetch,
                  registry: counted,
                  releaseWait: { every: "1 millis", tries: 2 },
                  print: (l) => waitLogs.push(l),
                });
              } catch (err) {
                waitErr = (err as Error).message;
              }
              const waitedOk = asks == 2 && waitErr.includes("--build-here") && !waitLogs.some((l) => l.startsWith("Build the code"));

              // 4c. Setup's deploy (github-or-here) of a commit whose release run failed: it refuses at once, building nothing.
              asks = 0;
              let setupErr = "";
              try {
                await deployInstance({
                  dir,
                  host: "example.com",
                  clone: cloneDir,
                  noTests: true,
                  net: mock.fetch,
                  registry: counted,
                  build: "github-or-here",
                  runOf: async () => ({ at: "failed", url: "u", started: 0, ended: 0, conclusion: "failure", steps: [] }),
                  releaseWait: { every: "1 millis", tries: 2 },
                  print: (l) => waitLogs.push(l),
                });
              } catch (err) {
                setupErr = (err as Error).message;
              }
              const setupOk = asks == 1 && setupErr.includes("release run of") && !waitLogs.some((l) => l.startsWith("Build the code"));

              // 4d. Each mode's choice when GitHub has no release: bun erga deploy waits then refuses; --build-here and the
              // verify suite build here at once; setup waits while a release run runs, builds here when none runs, refuses a failed one.
              const MODES = ["github", "here", "github-or-here"] as const;
              const RUNS = [null, "none", "running", "passed", "failed", "unknown"] as const;
              const want = (m: (typeof MODES)[number], r: (typeof RUNS)[number], waited: boolean) =>
                m == "here"
                  ? "here"
                  : r == "failed"
                    ? "refuse"
                    : m == "github-or-here" && r == "none"
                      ? "here"
                      : !waited
                        ? "wait"
                        : m == "github"
                          ? "refuse"
                          : "here";
              const modesOk = MODES.every((m) => RUNS.every((r) => [false, true].every((w) => whenNoRelease(m, r, w) == want(m, r, w))));

              // 5. Real code-only deploy with fake registry (digest verified + withLarge git blob sha256 match!) + passing suite or --no-tests!
              const okReg = await makeFakeRegistry(fix.c1, { largeSha: fix.largeSha });
              const passSuite: Suite = (_d, log) => {
                writeFileSync(log, "all passing\n");
                return null;
              };
              const depLogs: string[] = [];
              const deployedSha = await deployInstance({
                dir,
                host: "example.com",
                clone: cloneDir,
                noTests: !h.flag,
                suite: passSuite,
                net: mock.fetch,
                registry: okReg,
                print: (l) => depLogs.push(l),
              });
              const codeDeployOk =
                boundReconciled &&
                offBranchOk &&
                failSuiteOk &&
                regRefusedOk &&
                waitedOk &&
                setupOk &&
                modesOk &&
                deployedSha == fix.c1 &&
                depLogs.some((l) => l.includes("checked against its digest")) &&
                depLogs.some((l) => l.includes(`Deployed ${fix.c1.slice(0, 12)} to https://example.com: healthy.`)) &&
                (h.flag ? depLogs.some((l) => l.includes("Test the commit: done")) : depLogs.some((l) => l.includes("--no-tests")));
              if (codeDeployOk) observe("reach", "dep:code-deploy");
              return codeDeployOk ? h.scenario : "bad";
            }

            // ============================================================ Scenario 3: domains-and-rollback
            const mock = mockCloudflare({ fleet: true });
            mock.state.schedules.erga = ["* * * * *"];
            const cloneDir = join(tmp, "work-dom");
            mkdirSync(cloneDir);
            sh(["git", "clone", "--quiet", fix.bare, cloneDir]);
            sh(["git", "config", `url.${fix.bare}.insteadOf`, "https://github.com/example/erga.git"], { cwd: cloneDir });
            sh(["git", "config", `url.${fix.bare}.insteadOf`, "https://github.com/example/erga"], { cwd: cloneDir });
            sh(["git", "remote", "set-url", "origin", "https://github.com/example/erga.git"], { cwd: cloneDir });
            writeConfig(dir, withEntry({ instances: [] }, makeFleetEntry()));
            const okReg = await makeFakeRegistry(fix.c1);

            if (h.flag) {
              // 1. Add custom domain (--domain docs.example.com) -> runs runPipeline & persists domain into config!
              const domLogs: string[] = [];
              const sha = await deployInstance({
                dir,
                host: "example.com",
                clone: cloneDir,
                noTests: true,
                domains: ["Docs.Example.com"],
                net: mock.fetch,
                registry: okReg,
                print: (l) => domLogs.push(l),
              });
              const savedDomains = (entryOf(readConfig(dir), "example.com") as CloudflareEntry).domains ?? [];

              // 2. Rollback: ask=false stops cleanly; ask=true rolls back to previous release!
              let cancelErr = "";
              try {
                await rollbackInstance({
                  dir,
                  host: "example.com",
                  ask: () => false,
                  net: mock.fetch,
                  print: () => {},
                });
              } catch (err) {
                cancelErr = (err as Error).message;
              }
              const rbLogs: string[] = [];
              const rbVersion = await rollbackInstance({
                dir,
                host: "example.com",
                ask: () => true,
                net: mock.fetch,
                print: (l) => rbLogs.push(l),
              });
              const ok =
                sha == fix.c1 &&
                savedDomains.join(",") == "docs.example.com" &&
                cancelErr.length > 0 &&
                rbVersion.length > 0 &&
                rbLogs.some((l) => l.includes("health ok."));
              if (ok) observe("reach", "dep:domains-rollback");
              return ok ? h.scenario : "bad";
            }

            // flag=false: --domain with unhealthy release rolls back automatically, THEN healthy --domain + --remove-domain detaches & removes!
            mock.state.unhealthy = [fix.c1.slice(0, 12), fix.c1];
            let unhealthyErr = "";
            try {
              await deployInstance({
                dir,
                host: "example.com",
                clone: cloneDir,
                noTests: true,
                domains: ["docs.example.com"],
                net: mock.fetch,
                registry: okReg,
                print: () => {},
              });
            } catch (err) {
              unhealthyErr = (err as Error).message;
            }
            mock.state.unhealthy = [];
            await deployInstance({
              dir,
              host: "example.com",
              clone: cloneDir,
              noTests: true,
              domains: ["docs.example.com"],
              net: mock.fetch,
              registry: okReg,
              print: () => {},
            });
            const rmLogs: string[] = [];
            await deployInstance({
              dir,
              host: "example.com",
              clone: cloneDir,
              noTests: true,
              removeDomains: ["docs.example.com"],
              net: mock.fetch,
              registry: okReg,
              print: (l) => rmLogs.push(l),
            });
            const afterRm = (entryOf(readConfig(dir), "example.com") as CloudflareEntry).domains;
            const ok =
              unhealthyErr.includes("rolled back to the version before") &&
              afterRm === undefined &&
              rmLogs.some((l) => l.includes("docs.example.com left example.com's custom domains"));
            if (ok) observe("reach", "dep:domains-rollback");
            return ok ? h.scenario : "bad";
          } finally {
            if (prevMock === undefined) delete process.env.ERGA_DEPLOY_MOCK;
            else process.env.ERGA_DEPLOY_MOCK = prevMock;
            if (prevCfTok === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
            else process.env.CLOUDFLARE_API_TOKEN = prevCfTok;
            rmSync(tmp, { recursive: true, force: true });
          }
        });
        observe("deployCli", { scenario });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "deployCli")?.value;
    return differs("deploy-cli-deploy-and-rollback-safety", "deployCli", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "deploy-off-branch-commit-allowed-caught",
      law: "deploy-cli-deploy-and-rollback-safety",
      history: "dep-code-deploy-with-tests",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "deployCli" ? { ...o, value: { scenario: "bad" } } : o)),
    },
  ],
});

// ================================================================ 2. deploy/cli/main.ts

class ExitSignal extends Error {
  constructor(public code: number) {
    super(`exit(${code})`);
  }
}

async function runMain(argv: string[]): Promise<{ code: number | null; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const origExit = process.exit;
  const origLog = console.log;
  const origErr = console.error;
  const origFetch = globalThis.fetch;
  const prevMock = process.env.ERGA_DEPLOY_MOCK;
  const prevCfTok = process.env.CLOUDFLARE_API_TOKEN;
  process.exit = ((code?: number) => {
    throw new ExitSignal(code ?? 0);
  }) as typeof process.exit;
  console.log = (...args: unknown[]) => out.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => err.push(args.map(String).join(" "));
  globalThis.fetch = (async () => {
    throw new Error("blocked network in main oracle");
  }) as unknown as typeof fetch;
  delete process.env.ERGA_DEPLOY_MOCK;
  delete process.env.CLOUDFLARE_API_TOKEN;
  try {
    await main(argv);
    return { code: null, out, err };
  } catch (e) {
    if (e instanceof ExitSignal) return { code: e.code, out, err };
    throw e;
  } finally {
    process.exit = origExit;
    console.log = origLog;
    console.error = origErr;
    globalThis.fetch = origFetch;
    if (prevMock === undefined) delete process.env.ERGA_DEPLOY_MOCK;
    else process.env.ERGA_DEPLOY_MOCK = prevMock;
    if (prevCfTok === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
    else process.env.CLOUDFLARE_API_TOKEN = prevCfTok;
  }
}

const MainCaseSchema = Schema.Struct({
  group: Schema.Literals(["help-flags-skill", "deploy-register-track", "live-audit-feedback"]),
});
type MainHistory = typeof MainCaseSchema.Type;

defineOracle({
  id: "deploy.cli.main",
  owns: ["deploy/cli/main.ts"],
  law: {
    id: "deploy-cli-main-dispatch-and-argument-guards",
    statement:
      "main() prints the CLI help for empty/help/--help/-h (exit 0) and unknown commands (exit 2), enforces flagsOf/refusalOf before running any command, prints dev/workflow/SKILL.md for skill, rejects idle or conflicting flag combinations across merge, deploy (--dry-run without --remove-domain or with deploy flags), rollback, register (--profile/--region without --host aws, invalid --host), track (invalid --auto-deploy), live (setup/remove/members/pages/aws/cloudflare combinations), audit (missing/unregistered host), and feedback (missing host), without modifying real .erga config.",
    authority: "deploy/cli/main.ts",
  },
  arbitrary: Arbitrary.schema(MainCaseSchema),
  histories: {
    fixedSeeds: [4907],
    runs: 3,
    fixed: [
      { name: "main-help-flags-skill", enters: ["main:help-skill"], history: { group: "help-flags-skill" } },
      { name: "main-deploy-register-track", enters: ["main:deploy-reg-track"], history: { group: "deploy-register-track" } },
      { name: "main-live-audit-feedback", enters: ["main:live-audit-fb"], history: { group: "live-audit-feedback" } },
    ],
  },
  states: ["main:help-skill", "main:deploy-reg-track", "main:live-audit-fb"],
  model: (h: MainHistory) => ({ group: h.group }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: MainHistory, observe) => {
        const group = await withDeployCliLock(async () => {
          // Snapshot real .erga/config.json mtime/size to assert main() validation paths NEVER touch it!
          const realCfg = join(ROOT, ".erga", "config.json");
          const snap = (p: string) => (existsSync(p) ? `${statSync(p).size}:${statSync(p).mtimeMs}` : "absent");
          const beforeReal = snap(realCfg);

          let ok = false;
          if (h.group == "help-flags-skill") {
            const rEmpty = await runMain([]);
            const rHelp = await runMain(["help"]);
            const rFlagHelp = await runMain(["feedback", "--help"]);
            const rShortHelp = await runMain(["-h"]);
            const rUnknown = await runMain(["bogus-cmd"]);
            const rBadFlag = await runMain(["feedback", "--bogus"]);
            const rSkill = await runMain(["skill"]);
            ok =
              rEmpty.code === 0 &&
              rEmpty.out.join("\n").includes("bun erga push") &&
              rHelp.code === 0 &&
              rFlagHelp.code === 0 &&
              rShortHelp.code === 0 &&
              rUnknown.code === 2 &&
              rUnknown.out.some((l) => l.includes("No command bogus-cmd.")) &&
              rBadFlag.code === 1 &&
              [...rBadFlag.out, ...rBadFlag.err].join("\n").includes("bun erga --help") &&
              rSkill.code === null &&
              rSkill.out.join("\n").length > 100;
            if (ok) observe("reach", "main:help-skill");
          } else if (h.group == "deploy-register-track") {
            const text = (r: { out: string[]; err: string[] }) => [...r.out, ...r.err].join("\n");
            const host = "nonexistent-oracle.example.com";
            const rDep0 = await runMain(["deploy"]);
            const rDep3 = await runMain(["deploy", "a", "b", "c"]);
            const rDryOnly = await runMain(["deploy", host, "--dry-run"]);
            const rDryExtra = await runMain(["deploy", "abc123", host, "--remove-domain", "d.example.com", "--dry-run", "--no-tests"]);
            const rRb0 = await runMain(["rollback"]);
            const rReg0 = await runMain(["register"]);
            const rRegIdle = await runMain(["register", host, "--profile", "p1"]);
            const rRegHost = await runMain(["register", host, "--host", "gcp"]);
            const rTrack0 = await runMain(["track"]);
            const rTrackAuto = await runMain(["track", host, "--auto-deploy", "bogus"]);
            ok =
              rDep0.code === 1 &&
              text(rDep0).includes("Name the instance") &&
              rDep3.code === 1 &&
              rDryOnly.code === 1 &&
              text(rDryOnly).includes("--dry-run goes with --remove-domain") &&
              rDryExtra.code === 1 &&
              text(rDryExtra).includes("leave out a commit, --no-tests") &&
              rRb0.code === 1 &&
              text(rRb0).includes("bun erga rollback") &&
              rReg0.code === 1 &&
              rRegIdle.code === 1 &&
              text(rRegIdle).includes("--profile, --region, --terraform and --bootstrap go with --host aws only") &&
              rRegHost.code === 1 &&
              text(rRegHost).includes("cloudflare (the default) or aws") &&
              rTrack0.code === 1 &&
              rTrackAuto.code === 1;
            if (ok) observe("reach", "main:deploy-reg-track");
          } else {
            const text = (r: { out: string[]; err: string[] }) => [...r.out, ...r.err].join("\n");
            const host = "nonexistent-oracle.example.com";
            const rLive0 = await runMain(["live"]);
            const rLive2 = await runMain(["live", host, "b.example.com"]);
            const rLiveSetupFlag = await runMain(["live", host, "--members"]);
            const rLiveSetup0 = await runMain(["live", "setup"]);
            const rLiveRmFlag = await runMain(["live", "remove", host, "--members"]);
            const rLiveBadHost = await runMain(["live", "setup", host, "--host", "gcp"]);
            const rLiveCfProfile = await runMain(["live", "setup", host, "--host", "cloudflare", "--profile", "p1"]);
            const rLiveAwsNoMem = await runMain(["live", "setup", host, "--host", "aws"]);
            const rLiveMemNoPages = await runMain(["live", "setup", host, "--members"]);
            const rAudit0 = await runMain(["audit"]);
            const rAuditMiss = await runMain(["audit", host]);
            const rFb0 = await runMain(["feedback"]);
            ok =
              rLive0.code === 1 &&
              rLive2.code === 1 &&
              rLiveSetupFlag.code === 1 &&
              text(rLiveSetupFlag).includes("are for bun erga live setup") &&
              rLiveSetup0.code === 1 &&
              text(rLiveSetup0).includes("Name the test instance") &&
              rLiveRmFlag.code === 1 &&
              text(rLiveRmFlag).includes("remove takes no --members") &&
              rLiveBadHost.code === 1 &&
              text(rLiveBadHost).includes("cloudflare or aws") &&
              rLiveCfProfile.code === 1 &&
              text(rLiveCfProfile).includes("go with --host aws only") &&
              rLiveAwsNoMem.code === 1 &&
              text(rLiveAwsNoMem).includes("--members --pages") &&
              rLiveMemNoPages.code === 1 &&
              text(rLiveMemNoPages).includes("go together") &&
              rAudit0.code === 1 &&
              rAuditMiss.code === 1 &&
              text(rAuditMiss).includes("is not in .erga/config.json") &&
              rFb0.code === 1 &&
              text(rFb0).includes("bun erga feedback");
            if (ok) observe("reach", "main:live-audit-fb");
          }

          const realUntouched = snap(realCfg) == beforeReal;
          return ok && realUntouched ? h.group : "bad";
        });
        observe("mainCli", { group });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "mainCli")?.value;
    return differs("deploy-cli-main-dispatch-and-argument-guards", "mainCli", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "main-unknown-flag-allowed-caught",
      law: "deploy-cli-main-dispatch-and-argument-guards",
      history: "main-help-flags-skill",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "mainCli" ? { ...o, value: { group: "bad" } } : o)),
    },
  ],
});
