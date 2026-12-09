// Oracles for release cutting and git/GitHub observation helpers:
//   - deploy/cli/release.ts
//   - deploy/cli/observe.ts
// Imported by dev/oracles/deploy/deploy-cli-flow.oracle.test.ts.

import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import { type CloudflareEntry, type Entry, writeConfig } from "../../../deploy/cli/config.ts";
import {
  ASKED,
  behindOf,
  branchesOf,
  commitsIn,
  compare,
  fetchOrigin,
  ghRun,
  githubHeads,
  headOf,
  mergeTree,
  releasedAt,
  repoOf,
  tagsOf,
  trackedRef,
  unreleasedOf,
  upstreamOf,
} from "../../../deploy/cli/observe.ts";
import { runRelease } from "../../../deploy/cli/release.ts";
import { RELEASE_TYPE } from "../../../deploy/deployer/source.ts";
import { sh } from "../../../deploy/root.ts";
import { runPath, treeOf } from "../../../dev/workflow/test-run.ts";
import { defineOracle, differs, pass } from "../index.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test Bot",
  GIT_AUTHOR_EMAIL: "bot@example.com",
  GIT_COMMITTER_NAME: "Test Bot",
  GIT_COMMITTER_EMAIL: "bot@example.com",
  GIT_TERMINAL_PROMPT: "0",
};

const runGit = (cwd: string, ...args: string[]) => {
  const r = sh(["git", ...args], { cwd, env: GIT_ENV });
  if (!r.ok) throw new Error(`git ${args.join(" ")} failed: ${r.err || r.out}`);
  return r.out;
};

let stubLock: Promise<void> = Promise.resolve();
async function withStubLock<T>(fn: () => Promise<T>): Promise<T> {
  let release!: () => void;
  const prev = stubLock;
  stubLock = new Promise<void>((r) => {
    release = r;
  });
  await prev;
  try {
    return await fn();
  } finally {
    release();
  }
}

interface GitFixture {
  root: string;
  bare: string;
  clone: string;
  taggedClone: string;
  httpsRepo: string;
  sshRepo: string;
  c1: string;
  c2: string;
  tree2: string;
  conflictSha: string;
  originUrl: string;
}

let cachedFixture: GitFixture | null = null;
function getGitFixture(): GitFixture {
  if (cachedFixture) return cachedFixture;
  const root = mkdtempSync(join(tmpdir(), "erga-cli-git-fixture-"));
  process.on("exit", () => {
    rmSync(root, { recursive: true, force: true });
  });
  const bare = join(root, "origin.git");
  const clone = join(root, "clone");
  const taggedClone = join(root, "tagged-clone");
  const httpsRepo = join(root, "https-repo");
  const sshRepo = join(root, "ssh-repo");
  mkdirSync(bare);
  mkdirSync(clone);
  mkdirSync(httpsRepo);
  mkdirSync(sshRepo);
  runGit(httpsRepo, "init", "-b", "main");
  runGit(httpsRepo, "remote", "add", "origin", "https://github.com/example/erga.git");
  runGit(sshRepo, "init", "-b", "main");
  runGit(sshRepo, "remote", "add", "origin", "git@github.com:example/erga.git");
  runGit(bare, "init", "--bare", "-b", "main");
  runGit(clone, "init", "-b", "main");
  runGit(clone, "remote", "add", "origin", bare);
  writeFileSync(join(clone, "a.txt"), "base\n");
  runGit(clone, "add", "a.txt");
  runGit(clone, "commit", "-m", "Initial commit");
  runGit(clone, "push", "-u", "origin", "main");
  runGit(clone, "fetch", "origin");
  const c1 = headOf("origin/main", clone)!;
  runGit(clone, "tag", "v0.1.0", c1);
  runGit(clone, "push", "origin", "v0.1.0");

  // Separate clone whose origin/main IS at tagged c1
  runGit(root, "clone", "--quiet", bare, taggedClone);

  // Advance main to c2 (untagged on `clone` — annotated tag v0.2.0 only in observe fixture below? Keep c2 untagged here!)
  writeFileSync(join(clone, "a.txt"), "base\nline2\n");
  runGit(clone, "add", "a.txt");
  runGit(clone, "commit", "-m", "Add feature for release", "-m", "Body detail");
  runGit(clone, "push", "origin", "main");
  runGit(clone, "fetch", "origin");
  const c2 = headOf("origin/main", clone)!;
  const tree2 = treeOf(clone, c2)!;

  // Feature branches for observe.ts
  runGit(clone, "checkout", "-b", "feat-clean", c1);
  writeFileSync(join(clone, "clean.txt"), "hi\n");
  runGit(clone, "add", "clean.txt");
  runGit(clone, "commit", "-m", "Clean feature");
  runGit(clone, "push", "origin", "feat-clean");

  runGit(clone, "checkout", "-b", "feat-conflict", c1);
  writeFileSync(join(clone, "a.txt"), "conflict-version\n");
  runGit(clone, "add", "a.txt");
  runGit(clone, "commit", "-m", "Conflicting edit");
  runGit(clone, "push", "origin", "feat-conflict");

  runGit(clone, "checkout", "-b", "up-branch", c2);
  runGit(clone, "cherry-pick", "feat-clean");
  runGit(clone, "push", "origin", "up-branch");
  runGit(clone, "checkout", "main");
  runGit(clone, "fetch", "origin");
  const conflictSha = headOf("origin/feat-conflict", clone)!;

  cachedFixture = { root, bare, clone, taggedClone, httpsRepo, sshRepo, c1, c2, tree2, conflictSha, originUrl: bare };
  return cachedFixture;
}

function makeCfEntry(overrides: Partial<CloudflareEntry> = {}): CloudflareEntry {
  return {
    host: "live.example.com",
    repo: "github.com/example/erga",
    branch: "main",
    account: "0123456789abcdef0123456789abcdef",
    worker: "erga-live",
    database: "erga-live",
    app: { kind: "domain", zoneName: "example.com", hostname: "live.example.com" },
    pages: { kind: "zone", zoneName: "pages.example.com" },
    vars: { PUBLIC_ORIGIN: "https://live.example.com" },
    ...overrides,
  };
}

// ================================================================ 1. deploy/cli/release.ts

const ReleaseCaseSchema = Schema.Struct({
  dry: Schema.Boolean,
  asked: Schema.Literals(["patch", "minor", "v2.0.0"]),
  hasCommitsInstance: Schema.Boolean,
});
type ReleaseHistory = typeof ReleaseCaseSchema.Type;

defineOracle({
  id: "deploy.cli.release",
  owns: ["deploy/cli/release.ts"],
  law: {
    id: "deploy-cli-release-gating-and-health",
    statement:
      "runRelease refuses non-GitHub origins, missing origin/main, already-tagged heads, invalid versions, unhealthy or stale commits-mode main instances (ignoring releases-mode or other-branch instances), and untested or failing main commits in both --dry-run and real mode, creating a release via create() only after passing checks and returning null url on dry-run.",
    authority: "deploy/cli/release.ts",
  },
  arbitrary: Arbitrary.schema(ReleaseCaseSchema),
  histories: {
    fixedSeeds: [4605],
    runs: 2,
    fixed: [
      {
        name: "release-dry-patch-with-instance",
        enters: ["rel:guards", "rel:instance-gate", "rel:test-gate", "rel:done"],
        history: { dry: true, asked: "patch", hasCommitsInstance: true },
      },
      {
        name: "release-real-minor-no-instance",
        enters: ["rel:guards", "rel:instance-gate", "rel:test-gate", "rel:done"],
        history: { dry: false, asked: "minor", hasCommitsInstance: false },
      },
      {
        name: "release-real-explicit-with-instance",
        enters: ["rel:guards", "rel:instance-gate", "rel:test-gate", "rel:done"],
        history: { dry: false, asked: "v2.0.0", hasCommitsInstance: true },
      },
    ],
  },
  states: ["rel:guards", "rel:instance-gate", "rel:test-gate", "rel:done"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: ReleaseHistory, observe) => {
        const fx = getGitFixture();
        const dir = mkdtempSync(join(tmpdir(), "erga-rel-dir-"));
        try {
          const throwsAsync = async (fn: () => Promise<unknown>, sub: string) => {
            try {
              await fn();
              return false;
            } catch (e) {
              return (e as Error).message.includes(sub);
            }
          };

          // 1. Guards: non-GitHub origin, already-tagged head (taggedClone), bad version
          const noGhErr = await throwsAsync(
            () => runRelease({ dir, clone: fx.clone, noFetch: true, log: () => {} }),
            "not a GitHub repository"
          );
          const alreadyTaggedErr = await throwsAsync(
            () => runRelease({ dir, clone: fx.taggedClone, repo: "example/erga", noFetch: true, log: () => {} }),
            "v0.1.0"
          );
          const badVerErr = await throwsAsync(
            () => runRelease({ dir, clone: fx.clone, repo: "example/erga", asked: "not-semver", noFetch: true, log: () => {} }),
            "vX.Y.Z"
          );
          const guardsOk = noGhErr && alreadyTaggedErr && badVerErr;
          if (guardsOk) observe("reach", "rel:guards");

          // 2. Instance gate: commits-mode instance on origin/main must be healthy at c2; releases-mode & other-branch ignored
          writeConfig(dir, {
            instances: [
              makeCfEntry({ host: "commits.example.com", repo: fx.originUrl, branch: "main" }),
              makeCfEntry({ host: "releases.example.com", repo: fx.originUrl, branch: "main" }),
              makeCfEntry({ host: "staging.example.com", repo: fx.originUrl, branch: "staging" }),
            ],
          });
          const askedHosts: string[] = [];
          const staleRefused = await throwsAsync(
            () =>
              runRelease({
                dir,
                clone: fx.clone,
                repo: "example/erga",
                noFetch: true,
                dry: true,
                log: () => {},
                modeOf: async (e) => (e.host == "commits.example.com" ? "commits" : "releases"),
                ask: async (e) => {
                  askedHosts.push(e.host);
                  return { version: fx.c1.slice(0, 12), healthy: true };
                },
              }),
            "Not released."
          );
          const instanceGateOk = staleRefused && askedHosts.join(",") == "commits.example.com";
          if (instanceGateOk) observe("reach", "rel:instance-gate");

          // 3. Test gate: dry-run refuses untested & failed; non-dry refuses failing suite
          const healthyAsk = async () => ({ version: fx.c2.slice(0, 12), healthy: true });
          const modeOf = async (e: Entry) =>
            h.hasCommitsInstance && e.host == "commits.example.com" ? ("commits" as const) : ("releases" as const);
          const writeTestRecord = (state: "passed" | "failed", failed: string[]) => {
            mkdirSync(join(dir, "tests"), { recursive: true });
            writeFileSync(
              runPath(dir, fx.tree2),
              JSON.stringify({
                tree: fx.tree2,
                what: fx.c2.slice(0, 12),
                state,
                started: new Date().toISOString(),
                ended: new Date().toISOString(),
                pid: process.pid,
                pidStart: null,
                failed,
                log: "",
              })
            );
          };

          const dryUntestedRefused = await throwsAsync(
            () =>
              runRelease({
                dir,
                clone: fx.clone,
                repo: "example/erga",
                noFetch: true,
                dry: true,
                log: () => {},
                modeOf,
                ask: healthyAsk,
              }),
            "Tests have not passed on main"
          );
          writeTestRecord("failed", ["bad.test.ts"]);
          const dryFailedRefused = await throwsAsync(
            () =>
              runRelease({
                dir,
                clone: fx.clone,
                repo: "example/erga",
                noFetch: true,
                dry: true,
                log: () => {},
                modeOf,
                ask: healthyAsk,
              }),
            "Not released."
          );
          unlinkSync(runPath(dir, fx.tree2));
          const realFailRefused = await throwsAsync(
            () =>
              runRelease({
                dir,
                clone: fx.clone,
                repo: "example/erga",
                noFetch: true,
                dry: false,
                log: () => {},
                modeOf,
                ask: healthyAsk,
                suite: (_d, logPath) => {
                  writeFileSync(logPath, "FAILED (1 s)\n");
                  return { run: { results: [{ file: "unit.test.ts", titlePath: ["bad"], status: "failed" }] } };
                },
              }),
            "Not released."
          );
          const testGateOk = dryUntestedRefused && dryFailedRefused && realFailRefused;
          if (testGateOk) observe("reach", "rel:test-gate");

          // 4. Passing release (dry vs real)
          unlinkSync(runPath(dir, fx.tree2));
          if (h.dry) writeTestRecord("passed", []);
          const logs: string[] = [];
          let created = null as { version: string; repo: string; sha: string; notes: string } | null;
          const res = await runRelease({
            dir,
            clone: fx.clone,
            repo: "example/erga",
            asked: h.asked,
            dry: h.dry,
            noFetch: true,
            log: (l) => logs.push(l),
            modeOf,
            ask: healthyAsk,
            suite: (_d, logPath) => {
              writeFileSync(logPath, "all passing (1 s)\n");
              return null;
            },
            create: (info) => {
              created = info;
              return `https://github.com/${info.repo}/releases/tag/${info.version}`;
            },
          });
          const expectedVersion = h.asked == "patch" ? "v0.1.1" : h.asked == "minor" ? "v0.2.0" : "v2.0.0";
          const logText = logs.join("\n");
          const doneOk =
            res.version == expectedVersion &&
            res.sha == fx.c2 &&
            res.notes.includes("Add feature for release") &&
            (h.dry
              ? res.url === null && created === null && logText.includes("NOTE  A dry run: nothing is made.")
              : res.url == `https://github.com/example/erga/releases/tag/${expectedVersion}` && created !== null && created.sha == fx.c2) &&
            (h.hasCommitsInstance
              ? logText.includes(`commits.example.com runs ${fx.c2.slice(0, 12)}, healthy.`)
              : logText.includes("No registered instance deploys every commit of main"));
          if (doneOk) observe("reach", "rel:done");

          observe("release", { ok: guardsOk && instanceGateOk && testGateOk && doneOk });
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "release")?.value;
    return differs("deploy-cli-release-gating-and-health", "release", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "untested-main-released-caught",
      law: "deploy-cli-release-gating-and-health",
      history: "release-dry-patch-with-instance",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "release" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});

// ================================================================ 2. deploy/cli/observe.ts

const ObserveCaseSchema = Schema.Struct({
  ghMode: Schema.Literals(["passed", "running", "failed", "none", "bad-json", "gh-err"]),
  sshRemote: Schema.Boolean,
});
type ObserveHistory = typeof ObserveCaseSchema.Type;

defineOracle({
  id: "deploy.cli.observe",
  owns: ["deploy/cli/observe.ts"],
  law: {
    id: "deploy-cli-observe-git-and-github",
    statement:
      "observe.ts parses GitHub origin URLs, reads commits/tags/branches/heads cleanly, computes clean vs conflicting mergeTree without modifying the checkout, counts behindOf and compare/upstreamOf (including cherry-picked same patches), filters deleted branches via githubHeads, stops unreleasedOf at the first released commit, and classifies ghRun and releasedAt outcomes safely.",
    authority: "deploy/cli/observe.ts",
  },
  arbitrary: Arbitrary.schema(ObserveCaseSchema),
  histories: {
    fixedSeeds: [4607],
    runs: 2,
    fixed: [
      {
        name: "observe-gh-passed-https",
        enters: ["obs:git-basic", "obs:merge-compare", "obs:unreleased-gh"],
        history: { ghMode: "passed", sshRemote: false },
      },
      {
        name: "observe-gh-failed-ssh",
        enters: ["obs:git-basic", "obs:merge-compare", "obs:unreleased-gh"],
        history: { ghMode: "failed", sshRemote: true },
      },
      {
        name: "observe-gh-running",
        enters: ["obs:git-basic", "obs:merge-compare", "obs:unreleased-gh"],
        history: { ghMode: "running", sshRemote: false },
      },
      {
        name: "observe-gh-none-and-errors",
        enters: ["obs:git-basic", "obs:merge-compare", "obs:unreleased-gh"],
        history: { ghMode: "none", sshRemote: false },
      },
    ],
  },
  states: ["obs:git-basic", "obs:merge-compare", "obs:unreleased-gh"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: ObserveHistory, observe) => {
        const fx = getGitFixture();
        // 1. Basic git reads: commitsIn, headOf, tagsOf, githubHeads, fetchOrigin, repoOf, trackedRef
        const ghRepo = repoOf(h.sshRemote ? fx.sshRepo : fx.httpsRepo);
        const nonGhRepo = repoOf(fx.clone);

        const fetched = fetchOrigin(fx.clone);
        const heads = await githubHeads(fx.clone);
        const badHeads = await githubHeads(join(fx.root, "does-not-exist"));
        const tags = tagsOf(fx.clone);
        const commits = commitsIn(fx.clone, "-n", "2", "origin/main");
        const emptyCommits = commitsIn(fx.clone, "refs/heads/nonexistent-xyz");
        const missHead = headOf("refs/heads/nonexistent-xyz", fx.clone);
        const tRef = trackedRef("https://github.com/example/erga.git", "main");
        const basicOk =
          ASKED == 10 &&
          fetched.ok &&
          nonGhRepo === null &&
          ghRepo == "example/erga" &&
          missHead === null &&
          heads !== null &&
          heads.has("main") &&
          heads.has("feat-clean") &&
          badHeads === null &&
          tags.find((t) => t.name == "v0.1.0")?.sha == fx.c1 &&
          commits.length == 2 &&
          commits[0]!.sha == fx.c2 &&
          commits[0]!.subject == "Add feature for release" &&
          commits[0]!.body == "Body detail" &&
          commits[0]!.author == "Test Bot" &&
          commits[0]!.at > 1_000_000_000_000 &&
          emptyCommits.length == 0 &&
          tRef == "refs/erga/github.com-example-erga/main";
        if (basicOk) observe("reach", "obs:git-basic");

        // 2. mergeTree, branchesOf, behindOf, compare, upstreamOf
        const cleanM = mergeTree("origin/main", "origin/feat-clean", fx.clone);
        const conflictM = mergeTree("origin/main", "origin/feat-conflict", fx.clone);
        const liveFilter = new Set(["feat-clean", "main"]);
        const branches = branchesOf(liveFilter, fx.clone, "origin/main");
        const behind1 = behindOf({ repo: fx.bare, branch: "main" }, fx.c1, fx.clone);
        const behind0 = behindOf({ repo: fx.bare, branch: "main" }, fx.c2, fx.clone);
        const behindNullVer = behindOf({ repo: fx.bare, branch: "main" }, null, fx.clone);
        const behindOtherRepo = behindOf({ repo: "github.com/other/repo", branch: "main" }, fx.c1, fx.clone);
        const behindNonAnc = behindOf({ repo: fx.bare, branch: "main" }, fx.conflictSha, fx.clone);

        const cmp = compare(fx.clone, "origin/feat-clean", "origin/up-branch");
        const cmpMiss = compare(fx.clone, "origin/feat-clean", "origin/missing-xyz");
        const upNone = upstreamOf({ repo: fx.bare, branch: "main" }, fx.clone);
        const upReal = upstreamOf({ repo: fx.bare, branch: "feat-clean", upstream: { repo: fx.bare, branch: "up-branch" } }, fx.clone);
        const mergeCompareOk =
          Boolean(cleanM.tree) &&
          cleanM.conflicts.length == 0 &&
          conflictM.tree === null &&
          conflictM.conflicts.includes("a.txt") &&
          branches.length == 1 &&
          branches[0]!.name == "feat-clean" &&
          branches[0]!.ahead == 1 &&
          branches[0]!.behind == 1 &&
          Boolean(branches[0]!.tree) &&
          behind1 == 1 &&
          behind0 == 0 &&
          behindNullVer === null &&
          behindOtherRepo === null &&
          behindNonAnc === null &&
          cmp !== null &&
          cmp.same == 1 &&
          cmp.ahead.length == 0 &&
          cmp.behind.length == 1 &&
          cmpMiss === null &&
          upNone === undefined &&
          upReal?.ahead == 0 &&
          upReal?.behind == 1;
        if (mergeCompareOk) observe("reach", "obs:merge-compare");

        // 3. unreleasedOf + ghRun + releasedAt (with stubbed Bun.spawn & fetch under mutex)
        const checkedShas: string[] = [];
        const unOk = await unreleasedOf({
          repo: "github.com/example/erga",
          branch: "main",
          commits: ["sha3", "sha2", "sha1"],
          released: async (s) => {
            checkedShas.push(s);
            return s == "sha2";
          },
          runOf: async () => ({ at: "running", url: "https://example.com/run/1", started: 1000 }),
        });
        const unErr = await unreleasedOf({
          repo: "github.com/example/erga",
          branch: "main",
          commits: ["sha3"],
          released: async () => {
            throw new Error("registry 503");
          },
        });

        const ghAndRegOk = await withStubLock(async () => {
          const origSpawn = Bun.spawn;
          const origFetch = globalThis.fetch;
          try {
            const mkProc = (code: number, out: string, err = "") => ({
              stdout: new ReadableStream({
                start(ctrl) {
                  ctrl.enqueue(new TextEncoder().encode(out));
                  ctrl.close();
                },
              }),
              stderr: new ReadableStream({
                start(ctrl) {
                  ctrl.enqueue(new TextEncoder().encode(err));
                  ctrl.close();
                },
              }),
              exited: Promise.resolve(code),
            });
            (Bun as unknown as { spawn: unknown }).spawn = (cmd: string[]) => {
              if (cmd[1] == "run" && cmd[2] == "view") {
                return mkProc(0, "test\tRun tests\t2026-12-09T00:00:00Z ##[error]Process completed with exit code 1.\n");
              }
              if (h.ghMode == "gh-err") return mkProc(1, "", "gh auth failed\nmore");
              if (h.ghMode == "none") return mkProc(0, "");
              if (h.ghMode == "bad-json") return mkProc(0, "{not-json");
              const payload =
                h.ghMode == "running"
                  ? {
                      id: 1,
                      status: "in_progress",
                      conclusion: null,
                      url: "https://github.com/example/erga/actions/runs/1",
                      started: "2026-12-09T00:00:00Z",
                      ended: "2026-12-09T00:01:00Z",
                    }
                  : h.ghMode == "passed"
                    ? {
                        id: 2,
                        status: "completed",
                        conclusion: "success",
                        url: "https://github.com/example/erga/actions/runs/2",
                        started: "2026-12-09T00:00:00Z",
                        ended: "2026-12-09T00:01:00Z",
                      }
                    : {
                        id: 3,
                        status: "completed",
                        conclusion: "failure",
                        url: "https://github.com/example/erga/actions/runs/3",
                        started: "2026-12-09T00:00:00Z",
                        ended: "2026-12-09T00:01:00Z",
                      };
              return mkProc(0, JSON.stringify(payload));
            };
            const ghNonGit = await ghRun("gitlab.com/example/erga", fx.clone)("abc");
            const ghRes = await ghRun("github.com/example/erga", fx.clone)("abc");
            const ghOk =
              ghNonGit.at == "unknown" &&
              ghNonGit.why.includes("not on GitHub") &&
              (h.ghMode == "passed"
                ? ghRes.at == "passed"
                : h.ghMode == "running"
                  ? ghRes.at == "running"
                  : h.ghMode == "failed"
                    ? ghRes.at == "failed" && ghRes.conclusion == "failure" && ghRes.steps.length == 1
                    : h.ghMode == "none"
                      ? ghRes.at == "none"
                      : ghRes.at == "unknown");

            // releasedAt: GHCR token + manifest 200 -> true, 404 -> false, 500 -> throws
            let regStatus = 200;
            globalThis.fetch = (async (input: RequestInfo | URL) => {
              const u = String(input);
              if (u.includes("/token")) return new Response(JSON.stringify({ token: "ghcr-tok" }), { status: 200 });
              if (regStatus == 200)
                return new Response(
                  JSON.stringify({
                    mediaType: "application/vnd.oci.image.manifest.v1+json",
                    layers: [{ mediaType: RELEASE_TYPE, digest: `sha256:${"a".repeat(64)}`, size: 100 }],
                  }),
                  { status: 200 }
                );
              return new Response("err", { status: regStatus });
            }) as unknown as typeof fetch;
            const checkRel = releasedAt("github.com/example/erga", "main");
            const relTrue = await checkRel("a".repeat(40));
            regStatus = 404;
            const relFalse = await checkRel("b".repeat(40));
            regStatus = 500;
            let relThrew = false;
            try {
              await checkRel("c".repeat(40));
            } catch {
              relThrew = true;
            }
            return ghOk && relTrue === true && relFalse === false && relThrew;
          } finally {
            (Bun as unknown as { spawn: unknown }).spawn = origSpawn;
            globalThis.fetch = origFetch;
          }
        });

        const unGhOk =
          checkedShas.join(",") == "sha3,sha2" &&
          unOk.released == "sha2" &&
          unOk.waiting.length == 1 &&
          unOk.waiting[0]!.sha == "sha3" &&
          unOk.waiting[0]!.run.at == "running" &&
          unErr.error == "registry 503" &&
          unErr.released === null &&
          ghAndRegOk;
        if (unGhOk) observe("reach", "obs:unreleased-gh");

        observe("observe", { ok: basicOk && mergeCompareOk && unGhOk });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "observe")?.value;
    return differs("deploy-cli-observe-git-and-github", "observe", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "merge-conflict-ignored-caught",
      law: "deploy-cli-observe-git-and-github",
      history: "observe-gh-passed-https",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "observe" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});
