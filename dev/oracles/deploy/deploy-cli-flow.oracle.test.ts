// Oracles for deploy/cli/config.ts and deploy/local-credential.ts (the config stays private on disk; the machine's
// credential is CLOUDFLARE_API_TOKEN, else the cf CLI's login, renewed first, and a kept one is read again at its end),
// and deploy/cli/remove-domain.ts (./cli-domain-and-running.ts).
//
// Trap: call machineCredential and cfLogin only inside withFakeCf, with a login file in its folder. Outside it they run
// the real `bunx cf auth whoami`, and with no file in XDG_CONFIG_HOME they read the real login in the home folder
// (os.homedir() does not follow HOME in Bun, so a test cannot move it). Show a credential in the trace only through
// `shown`: a fault that gaps.ts plants in the choice of the file reads the real login, and `shown` keeps it out.
//
// Survivors: 34 of the 41 faults that gaps.ts plants in deploy/local-credential.ts are caught.
//   - the login file's two places in the home folder, and XDG_CONFIG_HOME unset (4): they change the result only when
//     the XDG folder has no login file, and then cfLogin reads the real home folder. No history goes there.
//   - `?? candidates[0]` dropped (1): with no file in any place, reading no path fails as reading a missing one does,
//     and cfLogin gives null either way.
//   - readFileSync's "utf8" as "" (1): JSON.parse reads the bytes as the same text.
//   - `d.expiration_time ?? ""` as `d.expiration_time` (1): Date.parse of nothing is NaN too, and the end is 0.

import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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
import { cfLogin, keptLogin, machineCredential } from "../../../deploy/local-credential.ts";
import { ROOT } from "../../../deploy/root.ts";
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

const CF_OLD = "cf-login-old";
const CF_NEW = "cf-login-new";
const CF_SCOPES = ["account:read", "account_api_tokens:create"];
const CF_END = "2030-01-01T00:00:00Z";

/**
 * Runs `fn` with a fake cf CLI and no real credential in reach. CLOUDFLARE_API_TOKEN is `token` or unset.
 * XDG_CONFIG_HOME names a folder under `dir`, where the cf CLI's login file holds `file`. `bunx cf auth whoami`, run in
 * the repository, is a fake that starts no program: it puts `renewed` in that file, as the real one does for a login
 * past its end, and like Bun it refuses an output setting that it does not know. Gives what `fn` gave and the commands
 * that ran, which `fn` gets too. `fn` waits for nothing, so no other code sees the fake.
 */
function withFakeCf<T>(
  dir: string,
  w: { token?: string; file: string; renewed?: string },
  fn: (ran: string[]) => T
): { out: T; ran: string[] } {
  const path = join(dir, "xdg", "worker/config/default.json");
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, w.file);
  const ran: string[] = [];
  const fake = (cmd: string[], o: { cwd?: string; stdout?: string; stderr?: string } = {}) => {
    const io = [o.stdout ?? "pipe", o.stderr ?? "pipe"];
    if (io.some((v) => !["inherit", "pipe", "ignore"].includes(v))) throw new TypeError("stdio must be 'inherit', 'pipe' or 'ignore'");
    ran.push(`${cmd.join(" ")}${io.includes("inherit") ? " (its output is on the terminal)" : ""}`);
    if (w.renewed != null && cmd.join(" ") == "bunx cf auth whoami" && o.cwd == ROOT) writeFileSync(path, w.renewed);
    return { exitCode: 0, success: true };
  };
  const bun = Bun as unknown as { spawnSync: unknown };
  const before = { xdg: process.env.XDG_CONFIG_HOME, token: process.env.CLOUDFLARE_API_TOKEN, spawnSync: bun.spawnSync };
  const put = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  try {
    put("XDG_CONFIG_HOME", join(dir, "xdg"));
    put("CLOUDFLARE_API_TOKEN", w.token);
    bun.spawnSync = fake;
    if (Bun.spawnSync !== (fake as unknown)) throw new Error("the fake cf CLI is not in place");
    return { out: fn(ran), ran };
  } finally {
    bun.spawnSync = before.spawnSync;
    put("XDG_CONFIG_HOME", before.xdg);
    put("CLOUDFLARE_API_TOKEN", before.token);
  }
}

/** A credential as the trace shows it: one of this file's fakes as it is, and any other without its token or its facts. */
function shown<C extends { token: string }>(c: C | null): C | string | null {
  if (c == null || c.token == null || /^\s*(env-tok-1|cf-login-(old|new))\s*$/.test(c.token)) return c;
  return "a credential that this test did not make";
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

      // machineCredential and cfLogin, each with the fake cf CLI: an expired login that `cf auth whoami` renews, a login
      // with a token only, a file of a CLI that is not signed in, and a file that is not JSON.
      const expired = JSON.stringify({ oauth_token: CF_OLD, scopes: [], expiration_time: "2020-01-01T00:00:00Z" });
      const renewed = JSON.stringify({ oauth_token: CF_NEW, scopes: CF_SCOPES, expiration_time: CF_END });
      const withToken = withFakeCf(dir, { token: "  env-tok-1  ", file: expired, renewed }, () => shown(machineCredential()));
      const signedIn = withFakeCf(dir, { file: expired, renewed }, () => ({
        login: shown(cfLogin()),
        machine: shown(machineCredential()),
      }));
      const kept = withFakeCf(dir, { file: expired, renewed }, (ran) => {
        let at = 0;
        const runs: number[] = [];
        const get = keptLogin(undefined, () => at);
        for (const t of [1000, Date.parse(CF_END) - 1, Date.parse(CF_END)]) {
          at = t;
          get();
          runs.push(ran.length);
        }
        return runs;
      });
      const tokenOnly = withFakeCf(dir, { file: JSON.stringify({ oauth_token: CF_OLD }) }, () => shown(cfLogin()));
      const signedOut = withFakeCf(dir, { file: "{}", renewed: "{}" }, () => [shown(cfLogin()), shown(machineCredential())]);
      const notJson = withFakeCf(dir, { file: "{not json" }, () => shown(cfLogin()));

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
        envCred: withToken.out,
        envCfRuns: withToken.ran,
        cfLogin: signedIn.out.login,
        cfCred: signedIn.out.machine,
        cfRuns: signedIn.ran,
        keptCfRuns: kept.out,
        cfTokenOnly: tokenOnly.out,
        cfSignedOut: signedOut.out,
        cfNotJson: notJson.out,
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
    envCfRuns: [],
    cfLogin: { token: CF_NEW, scopes: CF_SCOPES, expires: Date.parse(CF_END) },
    cfCred: { token: CF_NEW, from: "the cf CLI's login", scopes: CF_SCOPES, expires: Date.parse(CF_END) },
    cfRuns: ["bunx cf auth whoami", "bunx cf auth whoami"],
    keptCfRuns: [1, 1, 2],
    cfTokenOnly: { token: CF_OLD, scopes: [], expires: 0 },
    cfSignedOut: [null, null],
    cfNotJson: null,
  };
}

defineOracle<ConfigHistory, ConfigHistory, ReturnType<typeof runConfigAndCredential>>({
  id: "deploy.cli.config-and-credential",
  owns: ["deploy/cli/config.ts", "deploy/local-credential.ts"],
  law: {
    id: "deploy.cli.config-and-credential.law",
    statement:
      "Config entries preserve live:true across withEntry updates, enforce 0600 file permissions, reject invalid schemas naming the path, normalize git repos/origins/upstreams, and keptLogin caches credentials strictly until expires while machineCredential honors trimmed CLOUDFLARE_API_TOKEN without a run of the cf CLI, and else gives the cf CLI's login (token, scopes, end) after `bunx cf auth whoami` has renewed it, or null when the CLI is not signed in or its file does not parse.",
    authority: "deploy/cli/config.ts, deploy/local-credential.ts",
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
