// Oracles for deploy/cli/flow.ts, deploy/cli/config.ts, and deploy/local-credential.ts:
//   1. `deploy.cli.merge-push-branch`: differential real-vs-toy for PROTECTED, mergeArgs, mergeProblem,
//      mergeRefusal, squashMessage, pushRefusal, branchRefusal, and failureOf.
//   2. `deploy.cli.release-and-version`: differential real-vs-toy for latestTag, nextVersion, releaseRefusal,
//      runRefusal, and releaseNotes.
//   3. `deploy.cli.status-and-unreleased`: differential real-vs-toy for stateOf, listOf, tookOf, failedSteps,
//      stayText, releaseBlock, and statusText (every placeOf/behindWhy/upstreamText/span/health branch).
//   4. `deploy.cli.config-and-credential`: config schema/file roundtrip (0600 perms), live-flag preservation,
//      repoName/repoUrl/originOf/entryOrigin/withUpstream/upstreamName/ergaDir/remoteOf, plus keptLogin and
//      machineCredential (CLOUDFLARE_API_TOKEN) in deploy/local-credential.ts.

import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import "./cli-domain-and-running.ts";
import "./cli-release-and-observe.ts";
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
import {
  type Branch,
  branchRefusal,
  type Commit,
  failedSteps,
  failureOf,
  type Instance,
  latestTag,
  listOf,
  mergeArgs,
  mergeProblem,
  mergeRefusal,
  nextVersion,
  PROTECTED,
  pushRefusal,
  type ReleaseRun,
  releaseBlock,
  releaseNotes,
  releaseRefusal,
  runRefusal,
  squashMessage,
  stateOf,
  statusText,
  stayText,
  tookOf,
  type Unreleased,
} from "../../../deploy/cli/flow.ts";
import { keptLogin, machineCredential } from "../../../deploy/local-credential.ts";
import { defineOracle, differs, type Observation, pass, violation } from "../index.ts";

// ============================================================================
// Law 1: merge, push, branch, squashMessage, failureOf (deploy/cli/flow.ts)
// ============================================================================

const MergeTokenSchema = Schema.Literals(["-m", "--dry-run", "feat-a", "feat-b", "msg one", "msg two", ""]);
const MergePushHistorySchema = Schema.Struct({
  args: Schema.Array(MergeTokenSchema).check(Schema.isMinLength(0), Schema.isMaxLength(7)),
  branch: Schema.Literals(["", "main", "verify", "feat-a"]),
  exists: Schema.Boolean,
  ahead: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3 })),
  conflicts: Schema.Array(Schema.Literals(["a.ts", "b.ts"])).check(Schema.isMaxLength(2)),
  givenMessage: Schema.Literals(["", "  Custom merge  "]),
  pushRef: Schema.Literals([
    "refs/heads/main",
    "main",
    "refs/heads/verify",
    "verify",
    "refs/erga/try",
    "refs/heads/feat-a",
    "refs/heads/main-fix",
  ]),
  pushCli: Schema.Boolean,
  checkoutBranch: Schema.Literals(["", "main", "verify", "feat-a"]),
  hasFailedStep: Schema.Boolean,
});
type MergePushHistory = typeof MergePushHistorySchema.Type;

function runMergePush(h: MergePushHistory, mode: "real" | "toy") {
  const args = [...h.args];
  const commits: Commit[] = [
    {
      sha: "bbbbbbb11111",
      subject: "Follow-up",
      body: "Detail\n  co-authored-by: Bob <bob@example.com>  \nCo-Authored-By: Ada <ada@example.com>",
    },
    { sha: "ccccccc22222", subject: "No body" },
    { sha: "aaaaaaa00000", subject: "Initial change", body: "Co-Authored-By: Ada <ada@example.com>\nNot-A-Trailer: x" },
  ];
  const failOut = h.hasFailedStep
    ? "== lint\nok\n== unit\nline 1\nline 2\n== unit\nline 3\nline 4\n== unit: FAILED\n\n"
    : "line 1\nline 2\nline 3\nline 4\n";
  const given = h.givenMessage || undefined;
  const checkout = h.checkoutBranch || null;

  if (mode == "real") {
    return {
      protectedBranches: [...PROTECTED],
      mergeArgs: mergeArgs(args),
      mergeProblem: mergeProblem(args),
      mergeRefusal: mergeRefusal({ branch: h.branch, exists: h.exists, ahead: h.ahead, conflicts: [...h.conflicts] }),
      squash: squashMessage(commits, given),
      squashEmpty: squashMessage([], undefined),
      pushRefusal: pushRefusal(h.pushRef, h.pushCli),
      branchRefusal: branchRefusal(checkout),
      failure3: failureOf(failOut, 3),
      failureDefault: failureOf(failOut),
    };
  }

  // Toy model
  const toyMergeArgs: { branch: string; message?: string }[] = [];
  let firstMsg: string | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] == "-m") {
      const m = args[++i];
      if (toyMergeArgs.length) toyMergeArgs[toyMergeArgs.length - 1].message = m;
      else firstMsg = m;
    } else if (!args[i].startsWith("-")) {
      toyMergeArgs.push(firstMsg && !toyMergeArgs.length ? { branch: args[i], message: firstMsg } : { branch: args[i] });
    }
  }
  let branches = 0;
  let texts = 0;
  let toyMergeProblem: string | null = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] == "-m") {
      i++;
      texts++;
      if (texts > 1) {
        toyMergeProblem = `-m is there 2 times for ${branches ? "one branch" : "the first branch"}: a branch has one text.`;
        break;
      }
    } else if (!args[i].startsWith("-")) {
      if (branches > 0 || texts == 0) texts = 0;
      branches++;
    }
  }
  const prot = ["main", "verify"];
  const toyMergeRefusal = !h.branch
    ? "Name the branch: bun erga merge <branch>."
    : prot.includes(h.branch)
      ? `${h.branch} is not a feature branch: bun erga merge puts a feature branch on main.`
      : !h.exists
        ? `There is no branch ${h.branch} on GitHub. Push it first, from its checkout: bun erga push`
        : h.ahead == 0
          ? `${h.branch} has no commits that main does not have. Nothing to merge.`
          : h.conflicts.length
            ? `${h.branch} conflicts with main in ${h.conflicts.join(", ")}. Rebase it on origin/main, fix the conflicts, push it, and merge again.`
            : null;
  const trailers = ["co-authored-by: Bob <bob@example.com>", "Co-Authored-By: Ada <ada@example.com>"];
  const toySquash = `${given?.trim() || "Initial change"}\n\n${trailers.join("\n")}`;
  const refName = h.pushRef.replace(/^refs\/heads\//, "");
  const toyPushRefusal = h.pushCli
    ? null
    : h.pushRef.startsWith("refs/erga/")
      ? "Don't push to refs/erga/ directly: bun erga try keeps verify's lock there."
      : refName == "verify"
        ? "Don't push to verify directly. bun erga try <branch> puts a branch's merge with main there. bun erga skill tells the rest."
        : refName == "main"
          ? "Don't push to main directly. Push your branch (bun erga push), then: bun erga merge <branch>. bun erga skill tells the rest."
          : null;
  const toyBranchRefusal = !checkout
    ? "This checkout is on no branch. Start one: bun erga start <branch>."
    : prot.includes(checkout)
      ? `${checkout} is not a feature branch: only bun erga moves it (merge, try). Start one: bun erga start <branch>.`
      : null;
  const lines = failOut.trimEnd().split("\n");
  const sliceFrom = h.hasFailedStep ? lines.lastIndexOf("== unit") : 0;
  return {
    protectedBranches: prot,
    mergeArgs: toyMergeArgs,
    mergeProblem: toyMergeProblem,
    mergeRefusal: toyMergeRefusal,
    squash: toySquash,
    squashEmpty: "",
    pushRefusal: toyPushRefusal,
    branchRefusal: toyBranchRefusal,
    failure3: lines.slice(sliceFrom).slice(-3),
    failureDefault: lines.slice(sliceFrom).slice(-80),
  };
}

defineOracle<MergePushHistory, MergePushHistory, ReturnType<typeof runMergePush>>({
  id: "deploy.cli.merge-push-branch",
  owns: ["deploy/cli/flow.ts"],
  law: {
    id: "deploy.cli.merge-push-branch.law",
    statement:
      "mergeArgs, mergeProblem, mergeRefusal, squashMessage, pushRefusal, branchRefusal, and failureOf enforce protected-branch refusals (main, verify, refs/erga/), single -m per branch, oldest-subject + deduplicated Co-Authored-By squash messages, and failed-step log slicing.",
    authority: "deploy/cli/flow.ts",
  },
  arbitrary: Arbitrary.schema(MergePushHistorySchema),
  histories: {
    fixedSeeds: [701, 702],
    runs: 30,
    random: true,
    fixed: [
      {
        name: "double-m-before-first-branch-and-protected-main",
        history: {
          args: ["-m", "msg one", "-m", "msg two", "feat-a"],
          branch: "main",
          exists: true,
          ahead: 2,
          conflicts: [],
          givenMessage: "  Custom merge  ",
          pushRef: "refs/heads/main",
          pushCli: false,
          checkoutBranch: "main",
          hasFailedStep: true,
        },
      },
      {
        name: "double-m-across-first-branch-and-verify-refusal",
        history: {
          args: ["-m", "msg one", "feat-a", "-m", "msg two"],
          branch: "verify",
          exists: true,
          ahead: 1,
          conflicts: [],
          givenMessage: "",
          pushRef: "refs/heads/verify",
          pushCli: false,
          checkoutBranch: "verify",
          hasFailedStep: false,
        },
      },
      {
        name: "two-branches-each-with-message-and-erga-lock-refusal",
        history: {
          args: ["-m", "msg one", "feat-a", "feat-b", "-m", "msg two", "--dry-run"],
          branch: "feat-a",
          exists: true,
          ahead: 2,
          conflicts: ["a.ts", "b.ts"],
          givenMessage: "",
          pushRef: "refs/erga/try",
          pushCli: false,
          checkoutBranch: "",
          hasFailedStep: true,
        },
      },
      {
        name: "clean-feature-branch-and-cli-push-allowed",
        history: {
          args: ["feat-a", "-m", "msg one", "feat-b"],
          branch: "feat-a",
          exists: true,
          ahead: 1,
          conflicts: [],
          givenMessage: "",
          pushRef: "refs/heads/main",
          pushCli: true,
          checkoutBranch: "feat-a",
          hasFailedStep: false,
        },
      },
      {
        name: "missing-empty-and-zero-ahead-refusals",
        history: {
          args: [],
          branch: "",
          exists: false,
          ahead: 0,
          conflicts: [],
          givenMessage: "",
          pushRef: "refs/heads/feat-a",
          pushCli: false,
          checkoutBranch: "feat-a",
          hasFailedStep: false,
        },
      },
      {
        name: "nonexistent-branch-refusal",
        history: {
          args: ["feat-a", "-m", "msg one", "-m", "msg two"],
          branch: "feat-a",
          exists: false,
          ahead: 1,
          conflicts: [],
          givenMessage: "",
          pushRef: "refs/heads/main-fix",
          pushCli: false,
          checkoutBranch: "feat-a",
          hasFailedStep: true,
        },
      },
      {
        name: "zero-ahead-existing-branch",
        history: {
          args: ["feat-a"],
          branch: "feat-a",
          exists: true,
          ahead: 0,
          conflicts: [],
          givenMessage: "",
          pushRef: "verify",
          pushCli: false,
          checkoutBranch: "feat-a",
          hasFailedStep: false,
        },
      },
    ],
  },
  model: (h) => runMergePush(h, "toy"),
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => obs("out", runMergePush(h, "real")) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", runMergePush(h, "toy")) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    if (!actual) return violation("deploy.cli.merge-push-branch.law", "out", "missing out");
    return differs("deploy.cli.merge-push-branch.law", "out", actual, expected, "merge/push/branch flow diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-unblocked-direct-main-push",
      law: "deploy.cli.merge-push-branch.law",
      difference: /diverged/,
      history: "double-m-before-first-branch-and-protected-main",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), pushRefusal: null } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: latestTag, nextVersion, releaseRefusal, runRefusal, releaseNotes
// ============================================================================

const ReleaseHistorySchema = Schema.Struct({
  tags: Schema.Array(Schema.Literals(["v0.1.0", "v1.2.3", "v1.2.10", "v1.10.0", "v2.0.0", "v1.2", "1.2.3", "v1.2.3-rc1"])).check(
    Schema.isMaxLength(6)
  ),
  asked: Schema.Literals(["default", "patch", "minor", "major", "v1.2.3", "v1.2.2", "v1.2.4", "v1.1.9", "v0.9.9", "v2.0.0", "bad"]),
  mainTagged: Schema.Literals(["", "v1.2.3"]),
  commitCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2 })),
  answers: Schema.Array(
    Schema.Struct({
      host: Schema.Literals(["a.example.com", "b.example.com"]),
      version: Schema.Literals(["", "abcdef123456", "999999999999"]),
      healthy: Schema.Literals(["true", "false", "null"]),
      error: Schema.Literals(["", "timeout"]),
    })
  ).check(Schema.isMaxLength(3)),
});
type ReleaseHistory = typeof ReleaseHistorySchema.Type;

function runRelease(h: ReleaseHistory, mode: "real" | "toy") {
  const tags: string[] = [...h.tags];
  const sha = "abcdef1234567890abcdef1234567890abcdef12";
  const answers = h.answers.map((a) => ({
    host: a.host,
    version: a.version || null,
    healthy: a.healthy == "true" ? true : a.healthy == "false" ? false : null,
    ...(a.error ? { error: a.error } : {}),
  }));
  const commits: Commit[] = [
    { sha: "1111111aaaa", subject: "Fix bug" },
    { sha: "2222222bbbb", subject: "Add feature" },
  ];
  const mainTagged = h.mainTagged || null;

  if (mode == "real") {
    const latest = latestTag(tags);
    return {
      latest,
      next: h.asked == "default" ? nextVersion(latest) : nextVersion(latest, h.asked),
      releaseRefusal: releaseRefusal({ mainTagged, commits: h.commitCount }),
      runRefusal: runRefusal(sha, answers),
      notes: releaseNotes(latest, commits),
    };
  }

  const sv = /^v(\d+)\.(\d+)\.(\d+)$/;
  const nums = tags
    .map((t) => {
      const m = sv.exec(t);
      return m ? ([t, Number(m[1]), Number(m[2]), Number(m[3])] as const) : null;
    })
    .filter((x): x is readonly [string, number, number, number] => x != null)
    .sort((a, b) => b[1] - a[1] || b[2] - a[2] || b[3] - a[3]);
  const latest = nums[0]?.[0] ?? null;
  const [, maj, min, pat] = latest ? nums[0] : ["", 0, 0, 0];
  const asked = h.asked == "default" ? "patch" : h.asked;
  let next: { version: string } | { problem: string };
  if (asked == "major") next = { version: `v${maj + 1}.0.0` };
  else if (asked == "minor") next = { version: `v${maj}.${min + 1}.0` };
  else if (asked == "patch") next = { version: latest ? `v${maj}.${min}.${pat + 1}` : "v0.1.0" };
  else {
    const m = sv.exec(asked);
    if (!m) next = { problem: `${asked} is not a version: use vX.Y.Z, or major, minor or patch.` };
    else {
      const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
      if (latest && (a < maj || (a == maj && (b < min || (b == min && c <= pat)))))
        next = { problem: `${asked} is not after the last release, ${latest}.` };
      else next = { version: asked };
    }
  }
  const relRef = mainTagged
    ? `main's head is the release ${mainTagged} already.`
    : h.commitCount == 0
      ? "main has no commits since the last release."
      : null;
  const off = answers.filter((a) => !a.healthy || !a.version || !sha.startsWith(a.version));
  const rRef = !off.length
    ? null
    : `${off
        .map(
          (a) => `${a.host} (${!a.version ? (a.error ?? "no answer") : !sha.startsWith(a.version) ? `runs ${a.version}` : "not healthy"})`
        )
        .join(
          ", "
        )} ${off.length == 1 ? "deploys" : "deploy"} every commit of main, and ${off.length == 1 ? "does" : "do"} not run ${sha.slice(0, 12)}, healthy. Wait for the deploy (bun erga status), and look at the instance.`;
  const notes = `${latest ? `Changes since ${latest}:` : "Changes:"}\n\n- Fix bug (1111111)\n- Add feature (2222222)\n`;
  return { latest, next, releaseRefusal: relRef, runRefusal: rRef, notes };
}

defineOracle<ReleaseHistory, ReleaseHistory, ReturnType<typeof runRelease>>({
  id: "deploy.cli.release-and-version",
  owns: ["deploy/cli/flow.ts"],
  law: {
    id: "deploy.cli.release-and-version.law",
    statement:
      "latestTag selects the highest numeric vX.Y.Z tag; nextVersion bumps major/minor/patch (defaulting to v0.1.0 with no prior tag) and rejects non-semver or non-monotonic versions; releaseRefusal and runRefusal gate tagging on untagged new commits and healthy live instances; releaseNotes formats changes.",
    authority: "deploy/cli/flow.ts",
  },
  arbitrary: Arbitrary.schema(ReleaseHistorySchema),
  histories: {
    fixedSeeds: [711, 712],
    runs: 35,
    random: true,
    fixed: [
      {
        name: "no-tags-default-patch-and-healthy-pass",
        history: {
          tags: ["v1.2", "1.2.3", "v1.2.3-rc1"],
          asked: "default",
          mainTagged: "",
          commitCount: 1,
          answers: [{ host: "a.example.com", version: "abcdef123456", healthy: "true", error: "" }],
        },
      },
      {
        name: "semver-numeric-ordering-and-equal-version-refused",
        history: {
          tags: ["v1.2.3", "v1.2.10"],
          asked: "v1.2.3",
          mainTagged: "v1.2.3",
          commitCount: 0,
          answers: [
            { host: "a.example.com", version: "", healthy: "null", error: "timeout" },
            { host: "b.example.com", version: "999999999999", healthy: "true", error: "" },
          ],
        },
      },
      {
        name: "exact-same-patch-and-unhealthy-single-host",
        history: {
          tags: ["v1.2.3"],
          asked: "v1.2.3",
          mainTagged: "",
          commitCount: 0,
          answers: [{ host: "a.example.com", version: "abcdef123456", healthy: "false", error: "" }],
        },
      },
      {
        name: "older-major-minor-patch-and-no-answer-fallback",
        history: {
          tags: ["v1.2.3"],
          asked: "v1.2.4",
          mainTagged: "",
          commitCount: 2,
          answers: [{ host: "a.example.com", version: "", healthy: "null", error: "" }],
        },
      },
      {
        name: "major-bump-from-existing",
        history: { tags: ["v1.2.3"], asked: "major", mainTagged: "", commitCount: 1, answers: [] },
      },
      {
        name: "minor-bump-from-existing",
        history: { tags: ["v1.2.3"], asked: "minor", mainTagged: "", commitCount: 1, answers: [] },
      },
      {
        name: "invalid-version-string",
        history: { tags: ["v1.2.3"], asked: "bad", mainTagged: "", commitCount: 1, answers: [] },
      },
    ],
  },
  model: (h) => runRelease(h, "toy"),
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => obs("out", runRelease(h, "real")) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", runRelease(h, "toy")) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    if (!actual) return violation("deploy.cli.release-and-version.law", "out", "missing out");
    return differs("deploy.cli.release-and-version.law", "out", actual, expected, "release/version flow diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-unhealthy-host-allowed-to-release",
      law: "deploy.cli.release-and-version.law",
      difference: /diverged/,
      history: "exact-same-patch-and-unhealthy-single-host",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), runRefusal: null } } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 3: stateOf, listOf, tookOf, failedSteps, stayText, releaseBlock, statusText
// ============================================================================

const StatusScenarioSchema = Schema.Literals(["emptyAndMinimal", "unreleasedAndAllBehindReasons", "mixedRunsAndSpans"]);
type StatusScenario = typeof StatusScenarioSchema.Type;

function runStatusScenario(scenario: StatusScenario, mode: "real" | "toy") {
  const now = 1_700_000_000_000;
  const repo = "github.com/example/app";
  const shas = {
    head: "aaaaaaa111112222233333444445555566666777",
    prev: "bbbbbbb111112222233333444445555566666777",
    old: "ccccccc111112222233333444445555566666777",
  };

  if (scenario == "emptyAndMinimal") {
    const s = stateOf({ main: null, instances: [], branches: [], github: false, waiting: [], log: [], tags: [] });
    if (mode == "real") {
      return {
        list: [listOf([]), listOf(["a"]), listOf(["a", "b"]), listOf(["a", "b", "c"])],
        took: [tookOf({ started: 1000, ended: 500 }), tookOf({ started: 0, ended: 45_000 }), tookOf({ started: 0, ended: 60_000 })],
        steps: failedSteps(
          "build\tRun bun build\terr\nbuild\tRun bun build\terr2\ncheck\tUNKNOWN STEP\tx\ncheck\t\tx\nplain line no tabs\n"
        ),
        stay: stayText([
          { host: "a.example.com", version: "111" },
          { host: "b.example.com", version: "111" },
          { host: "c.example.com", version: null },
        ]),
        emptyBlock: releaseBlock({ repo, branch: "main", waiting: [], released: shas.head }, [], now),
        errBlock: releaseBlock({ repo, branch: "main", waiting: [], released: null, error: "HTTP 503" }, [], now),
        text: statusText(s, () => false, now),
        unreleasedDefault: s.unreleased,
      };
    }
    return {
      list: ["", "a", "a and b", "a, b and c"],
      took: ["0 s", "45 s", "1 min 0 s"],
      steps: ["the job build failed: bun build", "the job check failed"],
      stay: "a.example.com and b.example.com stay on 111; c.example.com stays on what they run",
      emptyBlock: [],
      errBlock: ["NOTE  GitHub's registry did not say which of main's commits have a release: HTTP 503", ""],
      text: [
        "main ? (as this clone knows it)",
        "",
        "Instances (.erga/config.json):",
        "- none: bun erga register <host>",
        "",
        "Feature branches:",
        "(GitHub did not answer git ls-remote: the list is as this clone last saw it, deleted branches too.)",
        "- none",
        "",
        "On main, not in a release (0):",
        "- none",
        "",
        "main (latest release none):",
      ].join("\n"),
      unreleasedDefault: [],
    };
  }

  if (scenario == "unreleasedAndAllBehindReasons") {
    const instances: Instance[] = [
      {
        host: "head.example.com",
        repo,
        branch: "main",
        version: "aaaaaaa11111",
        healthy: true,
        behind: 0,
        upstream: { repo, branch: "upstream-br", ahead: 2, behind: 1 },
      },
      {
        host: "off.example.com",
        repo,
        branch: "main",
        version: "bbbbbbb11111",
        healthy: false,
        health: "db down",
        behind: 1,
        upstream: { repo: "github.com/example/other", branch: "main", ahead: null, behind: 0 },
        deploys: { mode: "off", last: null, latest: null },
      },
      {
        host: "rel-ok.example.com",
        repo,
        branch: "main",
        version: "bbbbbbb11111",
        healthy: null,
        health: "stale",
        behind: 2,
        deploys: { mode: "releases", last: null, latest: { tag: "v1.0.0", sha: shas.prev } },
      },
      {
        host: "rel-old.example.com",
        repo,
        branch: "main",
        version: "ccccccc11111",
        healthy: true,
        behind: 3,
        deploys: { mode: "releases", last: null, latest: { tag: "v1.0.0", sha: shas.prev } },
      },
      {
        host: "rel-none.example.com",
        repo,
        branch: "main",
        version: "ccccccc11111",
        healthy: true,
        behind: 3,
        deploys: { mode: "releases", last: null, latest: null },
      },
      {
        host: "comm-fail-rel.example.com",
        repo,
        branch: "main",
        version: "bbbbbbb11111",
        healthy: true,
        behind: 1,
        deploys: { mode: "commits", last: null, latest: null },
      },
      {
        host: "comm-dep-fail.example.com",
        repo,
        branch: "main",
        version: "ccccccc11111",
        healthy: true,
        behind: 2,
        deploys: { mode: "commits", last: { sha: "bbbbbbb11111", at: "failed", why: "boom" }, latest: null },
      },
      {
        host: "comm-dep-run.example.com",
        repo,
        branch: "main",
        version: "ccccccc11111",
        healthy: true,
        behind: 2,
        deploys: { mode: "commits", last: { sha: "bbbbbbb11111", at: "running" }, latest: null },
      },
      {
        host: "comm-dep-short.example.com",
        repo,
        branch: "main",
        version: "ccccccc11111",
        healthy: true,
        behind: 2,
        deploys: { mode: "commits", last: { sha: "bbbbbbb", at: "failed" }, latest: null },
      },
      {
        host: "comm-dep-fail-nowhy.example.com",
        repo,
        branch: "main",
        version: "ccccccc11111",
        healthy: true,
        behind: 2,
        deploys: { mode: "commits", last: { sha: "bbbbbbb11111", at: "failed" }, latest: null },
      },
      { host: "detached-known.example.com", repo, branch: "main", version: "ddddddd11111", healthy: true, behind: null },
      { host: "detached-miss.example.com", repo, branch: "main", version: "eeeeeee11111", healthy: false, behind: null },
      { host: "down-err.example.com", repo, branch: "main", version: null, healthy: null, error: "502", behind: null },
      { host: "down-none.example.com", repo, branch: "main", version: null, healthy: null, behind: null },
    ];
    const branches: Branch[] = [
      { name: "older", sha: "111", ahead: 0, behind: 1, conflicts: [], at: 100, subject: "Empty" },
      {
        name: "newer",
        sha: "222",
        ahead: 2,
        behind: 0,
        conflicts: ["a.ts", "b.ts"],
        at: 200,
        subject: "Fix",
        tests: ["failed", "test 1 failed"],
      },
      { name: "mid", sha: "333", ahead: 1, behind: 2, conflicts: [], at: 150, subject: "Clean", tests: ["passed"] },
    ];
    const unreleased: Unreleased[] = [
      {
        repo,
        branch: "main",
        waiting: [
          {
            sha: shas.head,
            run: {
              at: "failed",
              url: "https://example.com/r1",
              started: now - 5000,
              ended: now - 40_000,
              conclusion: "failure",
              steps: ["step A"],
            },
          },
        ],
        released: shas.prev,
      },
    ];
    const log = Array.from({ length: 12 }, (_, idx) => ({ sha: `${String(idx).padStart(7, "0")}xxxx`, subject: `Commit ${idx}` }));
    const s = stateOf({
      main: shas.head,
      instances,
      branches,
      github: true,
      waiting: [{ sha: shas.head, subject: "Head change" }],
      log,
      tags: [{ name: "v1.0.0", sha: log[1].sha }],
      unreleased,
    });
    if (mode == "real") {
      return {
        branchOrder: s.branches.map((b) => b.name),
        inputUnmutated: branches.map((b) => b.name),
        latestRelease: s.latestRelease,
        text: statusText(s, (v) => v == "ddddddd11111", now),
      };
    }
    return {
      branchOrder: ["newer", "mid", "older"],
      inputUnmutated: ["older", "newer", "mid"],
      latestRelease: "v1.0.0",
      text: [
        "FAIL  GitHub has no release of main's last commit: its run failed.",
        "      comm-fail-rel.example.com stays on bbbbbbb11111; comm-dep-fail.example.com, comm-dep-run.example.com, comm-dep-short.example.com and comm-dep-fail-nowhy.example.com stay on ccccccc11111.",
        "      aaaaaaa release FAILED 40 s ago: https://example.com/r1",
        "          step A",
        "      bbbbbbb released: the newest commit with a release.",
        "",
        "main aaaaaaa11111 (as this clone knows it)",
        "",
        "Instances (.erga/config.json):",
        "- head.example.com: tracks github.com/example/app main; upstream upstream-br: 2 ahead, 1 behind; runs aaaaaaa11111, main's head; health ok",
        "- off.example.com: tracks github.com/example/app main; upstream github.com/example/other main: not compared (this clone does not have both branches); runs bbbbbbb11111, 1 commit behind main: auto-deploy is off (bun erga deploy off.example.com); health FAIL (db down)",
        "- rel-ok.example.com: tracks github.com/example/app main; runs bbbbbbb11111, 2 commits behind main: it deploys tagged releases only, and runs the newest, v1.0.0; health unknown (stale)",
        "- rel-old.example.com: tracks github.com/example/app main; runs ccccccc11111, 3 commits behind main: it deploys tagged releases only, and does not run the newest, v1.0.0; health ok",
        "- rel-none.example.com: tracks github.com/example/app main; runs ccccccc11111, 3 commits behind main: it deploys tagged releases only; health ok",
        "- comm-fail-rel.example.com: tracks github.com/example/app main; runs bbbbbbb11111, 1 commit behind main: it has no release (FAIL above); health ok",
        "- comm-dep-fail.example.com: tracks github.com/example/app main; runs ccccccc11111, 2 commits behind main: bbbbbbb has its release, and the instance's deploy of it failed: boom; health ok",
        "- comm-dep-run.example.com: tracks github.com/example/app main; runs ccccccc11111, 2 commits behind main: bbbbbbb has its release, and the instance's deploy of it runs; health ok",
        "- comm-dep-short.example.com: tracks github.com/example/app main; runs ccccccc11111, 2 commits behind main: bbbbbbb has its release, and the instance has not deployed it; health ok",
        "- comm-dep-fail-nowhy.example.com: tracks github.com/example/app main; runs ccccccc11111, 2 commits behind main: bbbbbbb has its release, and the instance's deploy of it failed: its job says why; health ok",
        "- detached-known.example.com: tracks github.com/example/app main; runs ddddddd11111, not on main as this clone knows it; health ok",
        "- detached-miss.example.com: tracks github.com/example/app main; runs eeeeeee11111, a commit this clone does not have (git fetch); health FAIL",
        "- down-err.example.com: tracks github.com/example/app main; 502; health unknown",
        "- down-none.example.com: tracks github.com/example/app main; no answer; health unknown",
        "",
        "Feature branches:",
        "- newer: 2 ahead, 0 behind main; conflicts in a.ts, b.ts. failed. Fix",
        "    test 1 failed",
        "- mid: 1 ahead, 2 behind main; merges cleanly. passed. Clean",
        "- older: 0 ahead, 1 behind main; nothing to merge. Empty",
        "",
        "On main, not in a release (1):",
        "- aaaaaaa Head change",
        "",
        "main (latest release v1.0.0):",
        "- 0000000 Commit 0",
        "- 0000001 [v1.0.0] Commit 1",
        "- 0000002 Commit 2",
        "- 0000003 Commit 3",
        "- 0000004 Commit 4",
        "- 0000005 Commit 5",
        "- 0000006 Commit 6",
        "- 0000007 Commit 7",
        "- 0000008 Commit 8",
        "- 0000009 Commit 9",
      ].join("\n"),
    };
  }

  // mixedRunsAndSpans: covers running head NOTE, multi-failed "on each one", non-failure conclusion, passed, none, unknown, spans min/h/d, and behind>1 "none of them has a release"
  const runsA: ReleaseRun[] = [
    { at: "running", url: "https://example.com/run", started: now - 4 * 60_000 },
    {
      at: "failed",
      url: "https://example.com/canc",
      started: now - 10 * 3600_000,
      ended: now - 8 * 3600_000,
      conclusion: "cancelled",
      steps: [],
    },
    { at: "passed", url: "https://example.com/ok", started: 0, ended: 1000 },
    { at: "none" },
    { at: "unknown", why: "gh failed" },
  ];
  const uRunning: Unreleased = {
    repo,
    branch: "main",
    waiting: runsA.map((run, i) => ({ sha: `${i}aaaaaa11111`, run })),
    released: null,
  };
  const uTwoFail: Unreleased = {
    repo,
    branch: "dev",
    waiting: [
      {
        sha: shas.head,
        run: { at: "failed", url: "https://example.com/f1", started: 0, ended: now - 3 * 86400_000, conclusion: "failure", steps: [] },
      },
      {
        sha: shas.prev,
        run: { at: "failed", url: "https://example.com/f2", started: 0, ended: now + 5000, conclusion: "failure", steps: [] },
      },
    ],
    released: null,
  };
  const insts: Instance[] = [
    {
      host: "run.example.com",
      repo,
      branch: "main",
      version: "ccccccc11111",
      healthy: true,
      behind: 2,
      deploys: { mode: "commits", last: null, latest: null },
    },
    {
      host: "dev.example.com",
      repo,
      branch: "dev",
      version: "ccccccc11111",
      healthy: true,
      behind: 2,
      deploys: { mode: "commits", last: null, latest: null },
    },
  ];
  const s = stateOf({
    main: shas.head,
    instances: insts,
    branches: [],
    github: true,
    waiting: [],
    log: [],
    tags: [],
    unreleased: [uRunning, uTwoFail],
  });
  if (mode == "real") {
    return {
      blockRunning: releaseBlock(uRunning, insts, now),
      blockTwoFail: releaseBlock(uTwoFail, insts, now),
      statusSnippet: statusText(s, () => true, now),
    };
  }
  const blockRunning = [
    "NOTE  GitHub has no release of main's last 5 commits yet: its run still runs.",
    "      run.example.com stays on ccccccc11111.",
    "      0aaaaaa release runs (4 min): https://example.com/run",
    "      1aaaaaa release FAILED (cancelled) 8 h ago: https://example.com/canc",
    "      2aaaaaa no release, and its run passed: https://example.com/ok",
    "      3aaaaaa no release: GitHub started no run for it.",
    "      4aaaaaa no release (gh failed)",
    "      None of main's last 5 commits has a release.",
    "",
  ];
  const blockTwoFail = [
    "FAIL  GitHub has no release of dev's last 2 commits: its run failed on each one.",
    "      dev.example.com stays on ccccccc11111.",
    "      aaaaaaa release FAILED 3 d ago: https://example.com/f1",
    "      bbbbbbb release FAILED 0 s ago: https://example.com/f2",
    "      None of dev's last 2 commits has a release.",
    "",
  ];
  return {
    blockRunning,
    blockTwoFail,
    statusSnippet: [
      ...blockRunning,
      ...blockTwoFail,
      "main aaaaaaa11111 (as this clone knows it)",
      "",
      "Instances (.erga/config.json):",
      "- run.example.com: tracks github.com/example/app main; runs ccccccc11111, 2 commits behind main: the release of 0aaaaaa still runs (4 min); health ok",
      "- dev.example.com: tracks github.com/example/app dev; runs ccccccc11111, 2 commits behind dev: none of them has a release (FAIL above); health ok",
      "",
      "Feature branches:",
      "- none",
      "",
      "On main, not in a release (0):",
      "- none",
      "",
      "main (latest release none):",
    ].join("\n"),
  };
}

defineOracle<{ scenario: StatusScenario }, { scenario: StatusScenario }, ReturnType<typeof runStatusScenario>>({
  id: "deploy.cli.status-and-unreleased",
  owns: ["deploy/cli/flow.ts"],
  law: {
    id: "deploy.cli.status-and-unreleased.law",
    statement:
      "stateOf, listOf, tookOf, failedSteps, stayText, releaseBlock, and statusText render every instance behind-reason, upstream comparison, unreleased run state, span unit, health state, branch sort/conflicts, and tagged commit log deterministically.",
    authority: "deploy/cli/flow.ts",
  },
  histories: {
    fixed: [
      { name: "empty-and-minimal", history: { scenario: "emptyAndMinimal" } },
      { name: "unreleased-and-all-behind-reasons", history: { scenario: "unreleasedAndAllBehindReasons" } },
      { name: "mixed-runs-and-spans", history: { scenario: "mixedRunsAndSpans" } },
    ],
  },
  model: (h) => runStatusScenario(h.scenario, "toy"),
  targets: [
    { name: "real", kind: "real", drive: (h, obs) => obs("out", runStatusScenario(h.scenario, "real")) },
    { name: "toy", kind: "toy", drive: (h, obs) => obs("out", runStatusScenario(h.scenario, "toy")) },
  ],
  differential: { against: ["real", "toy"], project: (t) => t.find((o) => o.checkpoint == "out")?.value },
  check: (_h, trace, expected) => {
    const actual = trace.find((o: Observation) => o.checkpoint == "out")?.value;
    if (!actual) return violation("deploy.cli.status-and-unreleased.law", "out", "missing out");
    return differs("deploy.cli.status-and-unreleased.law", "out", actual, expected, "status/unreleased rendering diverged") ?? pass;
  },
  calibrations: [
    {
      name: "catches-missing-fail-banner-in-status",
      law: "deploy.cli.status-and-unreleased.law",
      difference: /diverged/,
      history: "unreleased-and-all-behind-reasons",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "out" ? { ...o, value: { ...(o.value as Record<string, unknown>), text: "corrupted" } } : o)),
    },
  ],
  determinism: true,
});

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
