// Oracles for deploy/cli/config.ts and deploy/local-credential.ts (the config and the kept credential stay private
// on disk), and deploy/cli/remove-domain.ts (./cli-domain-and-running.ts).

import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import "./cli-domain-and-running.ts";
import {
  type AwsEntry,
  type CloudflareEntry,
  type Config,
  configPath,
  DEFAULT_BRANCH,
  DEFAULT_REPO,
  type Entry,
  entryOf,
  entryOrigin,
  ergaDir,
  isAws,
  originOf,
  readConfig,
  remoteOf,
  repoName,
  repoUrl,
  upstreamName,
  withEntry,
  withUpstream,
  writeConfig,
} from "../../../deploy/cli/config.ts";
import { keptLogin, machineCredential } from "../../../deploy/local-credential.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

// ============================================================================
// Law 4: deploy/cli/config.ts + deploy/local-credential.ts
// ============================================================================

const ConfigHistorySchema = Schema.Struct({
  hasLiveFlag: Schema.Boolean,
  isAwsEntry: Schema.Boolean,
  upstreamMode: Schema.Literals(["none", "sameRepo", "otherRepo", "selfReject", "noUpstream", "noUpstreamConflict", "repoWithoutBranch"]),
});
type ConfigHistory = typeof ConfigHistorySchema.Type;

function makeEntries(): { cf: CloudflareEntry; aws: AwsEntry } {
  const cf: CloudflareEntry = {
    host: "app.example.com",
    repo: "github.com/example/app",
    branch: "main",
    account: "acc-1",
    worker: "erga-app",
    database: "erga-db",
    app: { kind: "domain", zoneName: "example.com", hostname: "app.example.com" },
    pages: { kind: "zone", zoneName: "pages.example.net" },
    vars: { PUBLIC_ORIGIN: "https://app.example.com" },
  };
  const aws: AwsEntry = {
    host: "aws.example.com",
    repo: "github.com/example/app",
    branch: "prod",
    aws: {
      account: "123456789012",
      region: "us-east-1",
      stack: "erga-aws",
      bucket: "erga-bucket",
      machine: "i-0123456789abcdef0",
      app: "erga.example.com",
      pages: { kind: "domain", domain: "pages.example.net" },
    },
    vars: {},
    profile: "work",
  };
  return { cf, aws };
}

function runConfigAndCredential(h: ConfigHistory, mode: "real" | "toy") {
  const { cf, aws } = makeEntries();
  const baseEntry: Entry = h.isAwsEntry ? aws : cf;
  const otherEntry: Entry = h.isAwsEntry ? cf : aws;
  const existingCfg: Config = { instances: [h.hasLiveFlag ? { ...baseEntry, live: true as const } : baseEntry, otherEntry] };
  const replacement: Entry = { ...baseEntry, branch: "release" };
  const upstreamOpts =
    h.upstreamMode == "sameRepo"
      ? { upstream: "staging" }
      : h.upstreamMode == "otherRepo"
        ? { upstream: "main", upstreamRepo: "git@github.com:upstream/app.git" }
        : h.upstreamMode == "selfReject"
          ? { upstream: baseEntry.branch }
          : h.upstreamMode == "noUpstream"
            ? { noUpstream: true }
            : h.upstreamMode == "noUpstreamConflict"
              ? { noUpstream: true, upstream: "staging" }
              : h.upstreamMode == "repoWithoutBranch"
                ? { upstreamRepo: "github.com/upstream/app" }
                : {};
  const entryWithExistingUp: Entry = { ...baseEntry, upstream: { repo: "github.com/example/old", branch: "old" } };

  // keptLogin virtual-clock sequence: null -> expire@1000 -> hit@999 -> expire@1000 -> no-expiry -> hit@99999
  const seqTimes = [100, 200, 999, 1000, 1001, 99999];
  const seqReads = [null, { token: "t1", from: "cf", expires: 1000 }, { token: "t2", from: "cf" }, { token: "t3", from: "cf" }];

  if (mode == "real") {
    const dir = mkdtempSync(join(tmpdir(), "erga-cfg-oracle-"));
    try {
      const emptyRead = readConfig(dir);
      const cfgPath = configPath(dir);
      writeFileSync(cfgPath, "{}", { mode: 0o644 });
      chmodSync(cfgPath, 0o644);
      const updated = withEntry(existingCfg, replacement);
      const appended = withEntry(updated, { ...otherEntry, host: "third.example.com" });
      writeConfig(dir, appended);
      const permMode = statSync(cfgPath).mode & 0o777;
      const roundTrip = readConfig(dir);
      writeFileSync(cfgPath, '{"instances": "bad"}');
      let badReadNamedPath = false;
      try {
        readConfig(dir);
      } catch (e) {
        badReadNamedPath = (e as Error).message.includes(cfgPath);
      }
      let notGitThrew = false;
      try {
        ergaDir(dir);
      } catch {
        notGitThrew = true;
      }

      // keptLogin + machineCredential (CLOUDFLARE_API_TOKEN)
      let readIdx = 0;
      let clock = 0;
      const getCred = keptLogin(
        () => seqReads[readIdx++] ?? null,
        () => clock
      );
      const keptSeq = seqTimes.map((t) => {
        clock = t;
        return getCred()?.token ?? null;
      });

      const prevEnv = process.env.CLOUDFLARE_API_TOKEN;
      process.env.CLOUDFLARE_API_TOKEN = "  env-tok-1  ";
      const envCred = machineCredential();
      if (prevEnv === undefined) delete process.env.CLOUDFLARE_API_TOKEN;
      else process.env.CLOUDFLARE_API_TOKEN = prevEnv;

      return {
        defaults: [/^github\.com\/[^/]+\/erga$/.test(DEFAULT_REPO), DEFAULT_BRANCH],
        isAws: [isAws(cf), isAws(aws)],
        origins: [
          entryOrigin(cf),
          entryOrigin(aws),
          originOf("localhost"),
          originOf("localhost:8787"),
          originOf("127.0.0.1:3000"),
          originOf("localhost.example.com"),
          originOf("https://custom.example.com/path?x=1"),
        ],
        repos: [
          repoName("  https://user@github.com/owner/repo.git  "),
          repoName("git@github.com:owner/repo.git"),
          repoName("ssh://git@github.com/owner/repo/"),
          repoName("/tmp/local/repo/"),
          repoUrl("github.com/owner/repo"),
          repoUrl("https://github.com/owner/repo"),
          repoUrl("/tmp/local/repo"),
        ],
        remoteExternal: h.upstreamMode == "sameRepo" ? remoteOf(process.cwd(), "github.com/example/other") : null,
        remoteOrigin: h.upstreamMode == "sameRepo" ? remoteOf(process.cwd(), DEFAULT_REPO) : null,
        ergaDirEndsWith: h.upstreamMode == "sameRepo" ? ergaDir(process.cwd()).endsWith("/.erga") : null,
        notGitThrew,
        emptyRead,
        permMode,
        livePreserved: !!entryOf(roundTrip, baseEntry.host)?.live,
        branchesAfterUpdate: [entryOf(roundTrip, baseEntry.host)?.branch, entryOf(roundTrip, otherEntry.host)?.branch],
        missingEntry: entryOf(roundTrip, "missing.example.com"),
        roundTripCount: roundTrip.instances.length,
        badReadNamedPath,
        withUp: withUpstream(entryWithExistingUp, upstreamOpts),
        upNames: [
          upstreamName({ repo: "github.com/example/app", upstream: { repo: "github.com/example/app", branch: "dev" } }),
          upstreamName({ repo: "github.com/example/app", upstream: { repo: "github.com/other/app", branch: "main" } }),
        ],
        keptSeq,
        keptReadCount: readIdx,
        envCred,
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Toy model
  let toyWithUp: Entry | string;
  if (h.upstreamMode == "noUpstream") {
    const { upstream: _, ...rest } = entryWithExistingUp;
    toyWithUp = rest;
  } else if (h.upstreamMode == "noUpstreamConflict") {
    toyWithUp = "--no-upstream takes no --upstream and no --upstream-repo.";
  } else if (h.upstreamMode == "repoWithoutBranch") {
    toyWithUp = "--upstream-repo needs --upstream <branch>: the branch of that repository.";
  } else if (h.upstreamMode == "none") {
    toyWithUp = entryWithExistingUp;
  } else if (h.upstreamMode == "selfReject") {
    toyWithUp = `${baseEntry.host} tracks ${baseEntry.repo} ${baseEntry.branch} itself: an upstream is another branch.`;
  } else if (h.upstreamMode == "sameRepo") {
    toyWithUp = { ...entryWithExistingUp, upstream: { repo: baseEntry.repo, branch: "staging" } };
  } else {
    toyWithUp = { ...entryWithExistingUp, upstream: { repo: "github.com/upstream/app", branch: "main" } };
  }
  return {
    defaults: [true, "main"],
    isAws: [false, true],
    origins: [
      "https://app.example.com",
      "https://erga.example.com",
      "http://localhost",
      "http://localhost:8787",
      "http://127.0.0.1:3000",
      "https://localhost.example.com",
      "https://custom.example.com",
    ],
    repos: [
      "github.com/owner/repo",
      "github.com/owner/repo",
      "github.com/owner/repo",
      "/tmp/local/repo",
      "https://github.com/owner/repo",
      "https://github.com/owner/repo",
      "/tmp/local/repo",
    ],
    remoteExternal: h.upstreamMode == "sameRepo" ? "https://github.com/example/other" : null,
    remoteOrigin: h.upstreamMode == "sameRepo" ? "origin" : null,
    ergaDirEndsWith: h.upstreamMode == "sameRepo" ? true : null,
    notGitThrew: true,
    emptyRead: { instances: [] },
    permMode: 0o600,
    livePreserved: h.hasLiveFlag,
    branchesAfterUpdate: ["release", otherEntry.branch],
    missingEntry: null,
    roundTripCount: 3,
    badReadNamedPath: true,
    withUp: toyWithUp,
    upNames: ["dev", "github.com/other/app main"],
    keptSeq: [null, "t1", "t1", "t2", "t2", "t2"],
    keptReadCount: 3,
    envCred: { token: "env-tok-1", from: "CLOUDFLARE_API_TOKEN" },
  };
}

defineOracle<ConfigHistory, ConfigHistory, ReturnType<typeof runConfigAndCredential>>({
  id: "deploy.cli.config-and-credential",
  owns: ["deploy/cli/config.ts", "deploy/local-credential.ts"],
  law: {
    id: "deploy.cli.config-and-credential.law",
    statement:
      "Config entries preserve live:true across withEntry updates, enforce 0600 file permissions, reject invalid schemas naming the path, normalize git repos/origins/upstreams, and keptLogin caches credentials strictly until expires while machineCredential honors trimmed CLOUDFLARE_API_TOKEN.",
    authority: "deploy/cli/config.ts",
  },
  arbitrary: Arbitrary.schema(ConfigHistorySchema),
  histories: {
    fixedSeeds: [721],
    runs: 6,
    random: true,
    fixed: [
      { name: "cf-live-preserved-same-repo-upstream", history: { hasLiveFlag: true, isAwsEntry: false, upstreamMode: "sameRepo" } },
      { name: "aws-non-live-other-repo-upstream", history: { hasLiveFlag: false, isAwsEntry: true, upstreamMode: "otherRepo" } },
      { name: "upstream-self-reject", history: { hasLiveFlag: false, isAwsEntry: false, upstreamMode: "selfReject" } },
      { name: "no-upstream-clears", history: { hasLiveFlag: true, isAwsEntry: true, upstreamMode: "noUpstream" } },
      { name: "no-upstream-conflict", history: { hasLiveFlag: false, isAwsEntry: false, upstreamMode: "noUpstreamConflict" } },
      { name: "repo-without-branch-rejects", history: { hasLiveFlag: false, isAwsEntry: false, upstreamMode: "repoWithoutBranch" } },
      { name: "no-options-keeps-upstream", history: { hasLiveFlag: false, isAwsEntry: false, upstreamMode: "none" } },
    ],
  },
  model: (h) => runConfigAndCredential(h, "toy"),
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => obs("out", runConfigAndCredential(h, "real")) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", runConfigAndCredential(h, "toy")) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    if (!actual) return violation("deploy.cli.config-and-credential.law", "out", "missing out");
    return differs("deploy.cli.config-and-credential.law", "out", actual, expected, "config/credential diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-live-flag-dropped-on-update",
      law: "deploy.cli.config-and-credential.law",
      difference: /diverged/,
      history: "cf-live-preserved-same-repo-upstream",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), livePreserved: false } } : o)),
    },
  ],
  determinism: true,
});
