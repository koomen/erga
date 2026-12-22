#!/usr/bin/env bun
// Erga's command line: `bun erga <command>`. Development happens on feature branches; `merge` puts a branch on main
// as one commit, and `release` tags main. An instance tracks one branch of one repository: `deploy` gives it that
// branch's head, from this machine. A deployer in the instance's own account deploys by itself, by the instance's
// auto-deploy mode (`track --auto-deploy`): each commit, or each release.
// Installing Erga for the first time?
// Cloudflare — README.md, Setup. The setup command builds and deploys Erga.
// AWS — deploy/hosts/aws/terraform/README.md. Use Terraform first. The setup command opens the first-admin page.
// `bun erga skill` is the development manual.
//
// No command ignores an argument: it applies each one, or it stops before it does anything, and says why (flags.ts).
//
//   bun erga                            prints this help (no server, no browser)
//   bun erga skill                      how an agent works in this repository (the workflow and its rules)
//   bun erga start <branch>             a new feature branch from GitHub's newest main, in a work folder of its
//                                       own (worktrees/<branch> in the main clone), with its packages installed
//   bun erga clean [--yes]              lists the work folders and local branches whose project is merged into
//                                       main, and removes them after a yes
//   bun erga review                     before the push: prints the prompt for a second reader, a fresh agent with
//                                       none of the work: the branch's diff from origin/main and three questions
//                                       (bun erga review | claude -p, or | codex exec); it changes nothing
//   bun erga laws <file>...             the laws that a file must keep, or each file of a folder: those of the oracles
//                                       that own it, each with its one sentence and the file that holds it (review's
//                                       prompt has them for the changed files); it only reads
//   bun erga push                       before each push: formats the changed lines, builds the inline code's file, runs
//                                       the quick check (bun run check), and pushes this branch only when it passes;
//                                       it runs no browser test: the suite runs one time, at the gate (bun erga test)
//   bun erga status                     each registered instance's branch, commit and health, the feature branches, each
//                                       with its tests' state (in the queue, running, passed, failed with the tests'
//                                       names), and the commits, as text; it only reads (no fetch); for an instance
//                                       that is behind its branch it says why, and it starts with the branch's commits
//                                       that GitHub has no release of, each with its run and the job that failed
//   bun erga merge <branch>... [-m text]
//                                       each branch onto main as one commit, then the gate (the suite, bun run
//                                       test, passed on the result's tree: it runs it if no run has; no flag skips
//                                       it), and the push of main; it deploys nothing; -m is for the branch before
//                                       it; then it watches GitHub's run of the commit (the build and the publish of
//                                       its release, no test) and each instance that deploys every commit, and ends
//                                       with PASS or FAIL: a failed release is exit code 1
//   bun erga try <branch>               the branch's merge with main onto the branch verify on GitHub, one try at a
//                                       time (a lock on GitHub, free after 30 minutes): GitHub's workflow builds it
//                                       and publishes its release to the package <repository>-verify, with no test;
//                                       it waits for that run and says its result; it merges and deploys nothing
//   bun erga test [--rerun] [<branch>|<commit>]
//                                       the gate's run, the suite's one run for a change: bun run test on a branch's
//                                       merge onto main, or on a commit (default: main's head), in a scratch folder,
//                                       one run at a time; a tree that ran before runs no more (--rerun clears a cached
//                                       failed tree for a confirmed load flake, and logs the rerun)
//   bun erga release [vX.Y.Z|major|minor|patch] [--dry-run]   tags main and makes a GitHub release, when the tests
//                                       passed on main's head and each instance that deploys every commit of main
//                                       runs it, healthy
//   bun erga deploy [<commit>] <host> [--no-tests]            deploys a registered instance from this machine: the head
//                                       of the branch it tracks, or a commit of that branch; no branch moves;
//                                       the release is GitHub's (its registry), waited for while GitHub builds it;
//                                       --build-here builds a commit GitHub has not built on this machine (the
//                                       audit then fails on the instance);
//                                       the commit main is origin's branch, never the clone's own;
//                                       --domain <domain> (it can repeat): the instance takes a custom domain, which
//                                       a document can be published to from now on; --remove-domain <domain> (it
//                                       can repeat) takes one away: it deletes the domain on Cloudflare, takes it
//                                       off the instance and the entry, and the server unpublishes the document
//                                       there; with --dry-run it only says so; the instance holds its spec, and
//                                       a deploy stops when the entry differs from it: --write-spec makes the
//                                       entry's values the instance's spec first
//   bun erga track <host> [--repo <repo>] [--branch <branch>] [--auto-deploy off|releases|commits]
//                    [--upstream <branch> [--upstream-repo <repo>] | --no-upstream]
//                                       the repository, the branch and the auto-deploy mode (off, releases, commits)
//                                       that a registered instance tracks (github.com/koomen/erga, main), and its
//                                       upstream: a branch (of the same repository, or of --upstream-repo) that
//                                       status compares its branch with; with no option, it prints them
//   bun erga rollback <host> [--yes]    a registered instance's Worker version from before its last deploy
//   bun erga register <host> [--repo <repo>] [--branch <branch>] [--upstream <branch> [--upstream-repo <repo>]]
//                     [--host aws [--profile <name>] [--region <region>] [--terraform <file> [--bootstrap]]]
//                                       adds an instance that runs already to .erga/config.json: its deploy facts and
//                                       its plain settings, read from its platform with this machine's login
//                                       (Cloudflare's API; with --host aws, the AWS CLI or a Terraform output file
//                                       from deploy/hosts/aws/terraform/), and the repository and branch it tracks
//   bun erga setup <host> --host cloudflare --deploys ... [--repo <repo>] [--branch <branch>] [--dry-run]
//                                       a new Cloudflare instance from the user's answers: the checks and the plan
//                                       (--dry-run), then the build; the user finishes on the new server's setup page
//                                       (AWS uses Terraform: deploy/hosts/aws/terraform/ + bun erga register --terraform), which the command opens (bun erga setup --help)
//   bun erga setup <host> [--dry-run]   an AWS instance, registered: opens its setup page, where the user becomes
//                                       the first admin
//   bun erga audit <host> [--out <dir>] checks that an instance runs exactly what the code and its entry say: its
//                                       code against GitHub's build of its commit, its settings, a stranger's requests
//                                       at its front door, and on AWS its edge and network against the setup bundle
//                                       (.erga/aws/<stack>-audit/); writes the evidence with SHA256SUMS
//                                       (deploy/hosts/aws/README.md, deploy/hosts/cloudflare/README.md)
//   bun erga verify [<setting>...|all] [--keep] [--browsers a,b] [--yes]
//                                       the verify suite, which is no part of bun run test: with no setting, it checks
//                                       the suite's prerequisites and each setting's state, and deploys nothing; with
//                                       one, it deploys a fresh Erga behind the gate to real accounts, checks it in
//                                       real browsers, removes it, and records the result (deploy/verify/cli.ts); it
//                                       says the cost and asks first; with --keep it removes nothing: the setting
//                                       stays, kept; bun erga verify update <setting>|all deploys only the code
//                                       again on a kept setting, and checks it; bun erga verify remove <setting>|all
//                                       removes a kept setting, and what a run left
//   bun erga live <host> [--browsers a,b] [--only a,b]
//                                       the live checks of a test instance (its entry in .erga/config.json has the mark), as its
//                                       test people, in real browsers, headless: sign-in and sign-out, a cold link,
//                                       two tabs, Settings, the approval pages, the documents' frames,
//                                       the gate's answers; one PASS, FAIL or SKIP line each (deploy/live/checks.ts);
//                                       bun erga live setup <host> [--test-instance] [--members --pages <domain>]
//                                       gives it its test issuer, and with --test-instance the mark: without it,
//                                       setup refuses an instance that has none; bun erga live remove <host> takes
//                                       both away (deploy/live/setup.ts)
//   bun erga feedback <host> [--no-open]
//                                       watches the feedback that people send to an instance (a registered host, or
//                                       any Erga server's address): it prints each unresolved one, with its
//                                       context, and then each new one as it arrives, until it is stopped; it only
//                                       reads; the first time, you sign it in: it opens the approval page in your
//                                       browser and prints its link and code (--no-open: prints only), where you
//                                       choose Admin power and approve; it keeps that sign-in in .erga/feedback/ for
//                                       the next run

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { flagsOf, refusalOf } from "./flags";
import { statusText } from "./flow";
import { gateRefusal } from "../../dev/workflow/gate";
import { mergeArgs, mergeProblem, PROTECTED } from "../../dev/workflow/rules";
import { ghRun, headOf, readState, releasedAt, repoOf } from "./observe";
import { isAutoMode } from "../deployer/tags";
import { fail, fastGitEnv, pass, ROOT, say, sh } from "../root";

const fastPath = fastGitEnv().PATH;
if (fastPath) process.env.PATH = fastPath;

const needRepo = () => repoOf() ?? fail("This checkout's origin is not a GitHub repository.", "git remote -v");

function help(code = 0): never {
  const lines = readFileSync(new URL(import.meta.url), "utf8").split("\n");
  say(
    lines
      .slice(
        1,
        lines.findIndex((l, i) => i > 0 && !l.startsWith("//"))
      )
      .map((l) => l.slice(3))
      .join("\n")
  );
  process.exit(code);
}

// ------------------------------------------------------------------ start

async function start(name: string | undefined) {
  const { ergaDir } = await import("./config");
  const { startFolder } = await import("../../dev/workflow/folders");
  try {
    const dir = startFolder({ clone: dirname(ergaDir()), name, log: say });
    say(`NEXT  Work in ${dir}. Commit, then push: bun erga push. When Pete asks: bun erga merge ${name}`);
  } catch (e) {
    fail((e as Error).message);
  }
}

// ------------------------------------------------------------------ clean

async function clean(yes: boolean) {
  const { ergaDir } = await import("./config");
  const { cleanFolders } = await import("../../dev/workflow/folders");
  const dir = ergaDir();
  const ask = yes ? undefined : (q: string) => /^y(es)?$/i.test(prompt(q)?.trim() ?? "");
  cleanFolders({ dir, clone: dirname(dir), cwd: process.cwd(), log: say, ask });
}

// ------------------------------------------------------------------ review

async function review() {
  const { reviewOf } = await import("../../dev/workflow/review");
  try {
    const { prompt, uncommitted } = reviewOf(ROOT);
    // (The prompt alone on stdout, for a pipe into an agent; a note or a failure on stderr, so that no agent gets one as its prompt.)
    process.stdout.write(prompt);
    if (uncommitted.length) console.error(`NOTE  Not in the prompt, as no commit has them: ${uncommitted.join(", ")}`);
  } catch (e) {
    console.error(`FAIL  ${(e as Error).message}`);
    process.exit(1);
  }
}

// ------------------------------------------------------------------ laws

async function laws(typed: string[]) {
  if (!typed.length) fail("bun erga laws: name a file or a folder. Nothing ran.", "bun erga laws document/model/merge.ts");
  // (As the oracles name a file: from the repository's top, with no ./ and no slash at its end.)
  const paths = typed.map((p) => relative(ROOT, resolve(ROOT, p)));
  const none = typed.filter((_, i) => paths[i].startsWith("..") || !existsSync(join(ROOT, paths[i])));
  if (none.length) fail(`bun erga laws: ${none.join(", ")}: no file or folder of this repository. Nothing ran.`);
  const { lawsOf, lawsText, scanOracles } = await import("../../dev/oracles/map");
  say(lawsText(lawsOf(paths, scanOracles(ROOT).oracles)));
}

// ------------------------------------------------------------------ push

async function push() {
  const { pushBranch } = await import("../../dev/workflow/push");
  try {
    pushBranch({ root: ROOT, log: say });
  } catch (e) {
    fail((e as Error).message);
  }
}

// ------------------------------------------------------------------ merge

async function merge(args: string[]) {
  needRepo();
  const merges = mergeArgs(args);
  if (!merges.length) fail("Name the branch: bun erga merge <branch>.");
  const { ergaDir } = await import("./config");
  const { mergeBranches } = await import("../../dev/workflow/merge");
  const dir = ergaDir();
  const r = await mergeBranches({ dir, merges }).catch((e: Error) => fail(e.message));
  // What comes of the commit, with main's lock free again: its release on GitHub, and the instances that deploy it.
  const { isAws, readConfig, repoName } = await import("./config");
  const { watchRelease } = await import("../../dev/workflow/merge");
  const { ASKED, commitsOf, ghRun, releasedAt, unreleasedOf } = await import("./observe");
  const { instanceReader, recordReader } = await import("./running");
  const { awsCli } = await import("../hosts/aws/cli");
  const { deployerName } = await import("../hosts/aws/deployer");
  const { gateParam } = await import("../hosts/aws/deployer/aws");
  const { devNull } = await import("node:os");
  const repo = `github.com/${needRepo()}`;
  const sha = r.merged.at(-1)!.sha;
  const entries = readConfig(dir).instances.filter((e) => e.branch == "main" && repoName(e.repo) == repo);
  const record = recordReader();
  const ask = instanceReader({ expectVersion: sha });
  const installedGateOf = async (e: (typeof entries)[number]): Promise<string | null> => {
    if (!isAws(e) || !r.gateHash) return null;
    const aws = awsCli({ profile: e.profile, region: e.aws.region });
    return aws<{ Parameter: { Value: string } }>("ssm", "get-parameter", "--name", gateParam(e.aws.stack)).then(
      (p) => p.Parameter.Value,
      () => null
    );
  };
  // Overlap reading instance deploy modes / AWS gate hashes with GitHub's release build.
  const instances = Promise.all(
    entries.map(async (e) => {
      const [mode, installedGate] = await Promise.all([
        record(e).then(
          (d) => d.mode,
          () => null
        ),
        installedGateOf(e),
      ]);
      const needsSetup =
        mode == "commits" && r.gateHash && installedGate && installedGate != r.gateHash
          ? `installed gate ${installedGate.slice(0, 8)} != ${r.gateHash.slice(0, 8)}; apply Terraform for ${e.host} and re-register`
          : undefined;
      return { host: e.host, mode, ...(needsSetup ? { needsSetup } : {}) };
    })
  );
  const ok = await watchRelease({
    dir,
    sha,
    branch: "main",
    instances,
    runOf: ghRun(repo),
    ask: (host) => ask(entries.find((e) => e.host == host)!),
    deploying: (host) => record(entries.find((e) => e.host == host)!).then((d) => d.last?.at == "running"),
    onReleased: async (hosts) => {
      // Kick AWS deployer Lambdas asynchronously right on release instead of waiting up to 60 s for EventBridge cron.
      await Promise.allSettled(
        hosts.map(async (host) => {
          const e = entries.find((x) => x.host == host);
          if (!e || !isAws(e)) return;
          await awsCli({ profile: e.profile, region: e.aws.region })(
            "lambda",
            "invoke",
            "--function-name",
            deployerName(e.aws.stack),
            "--invocation-type",
            "Event",
            devNull
          );
        })
      );
    },
    waiting: async () =>
      (
        await unreleasedOf({
          repo,
          branch: "main",
          commits: commitsOf("-n", String(ASKED), sha).map((c) => c.sha),
          released: releasedAt(repo, "main"),
        })
      ).waiting.length,
    log: say,
  });
  // A release that failed, an instance that does not run the commit, or a branch that stays out: the output names it.
  if (!ok || r.left.length) process.exit(1);
}

// ------------------------------------------------------------------ test

async function test(name: string | undefined, rerun = false) {
  const { ergaDir } = await import("./config");
  const { testRun, treeOf } = await import("../../dev/workflow/test-run");
  const { mergeTree } = await import("./observe");
  const dir = ergaDir();
  const clone = dirname(dir);
  const has = (ref: string) => sh(["git", "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: process.cwd() });
  const log = (line: string) => say(line);
  // A feature branch: the tree of its merge onto main, as `bun erga merge` tests it.
  if (name && !(PROTECTED as readonly string[]).includes(name) && has(`origin/${name}`).ok) {
    const m = mergeTree("origin/main", `origin/${name}`, clone);
    if (!m.tree) fail(`${name} conflicts with main in ${m.conflicts.join(", ")}.`, "Rebase it on origin/main, and push it.");
    const what = `${name} on main ${has("origin/main").out.slice(0, 7)}`;
    const r = await testRun({ dir, clone, tree: m.tree!, what, branch: name, rerun, log }).catch((e: Error) => fail(e.message));
    if (r.state != "passed") fail(gateRefusal(r, what)!);
    return;
  }
  // A commit: the name is read where the command is typed (HEAD is this folder's commit).
  const sha = has(name ?? "origin/main").out;
  if (!sha) fail(`This clone has no branch origin/${name} and no commit ${name ?? "origin/main"}.`, "git fetch");
  const r = await testRun({ dir, clone, tree: treeOf(clone, sha)!, commit: sha, what: sha.slice(0, 12), rerun, log }).catch((e: Error) =>
    fail(e.message)
  );
  if (r.state != "passed") fail(gateRefusal(r, sha.slice(0, 12))!);
}

// ------------------------------------------------------------------ release

async function release(asked: string | undefined, dry: boolean) {
  const repo = needRepo();
  const { ergaDir } = await import("./config");
  const { runRelease } = await import("./release");
  const r = await runRelease({ dir: ergaDir(), asked, dry, repo, log: say }).catch((e: Error) => fail(e.message));
  if (r.url) pass(`${r.version} is released: ${r.url}`);
}

// ------------------------------------------------------------------ deploy and rollback

/** A host from a host or a URL. */
const hostOf = async (arg: string) => new URL((await import("./config")).originOf(arg)).host;

async function deploy(
  args: string[],
  noTests: boolean,
  domains: string[],
  writeSpec: boolean,
  removeDomains: string[],
  dry: boolean,
  buildHere: boolean
) {
  if (!args.length || args.length > 2)
    fail(
      "Name the instance: bun erga deploy [<commit>] <host> [--no-tests] [--build-here] [--write-spec] [--domain <domain>]... [--remove-domain <domain> [--dry-run]]..."
    );
  const [commit, host] = args.length == 2 ? [args[0], await hostOf(args[1])] : [undefined, await hostOf(args[0])];
  const { ergaDir, entryOf, isAws, readConfig } = await import("./config");
  const entry = entryOf(readConfig(ergaDir()), host);
  if (entry && !isAws(entry)) {
    const { siblingPages, pagesWarning } = await import("../own/plan");
    const pages = entry.pages.domain ?? entry.pages.zoneName;
    if (siblingPages(host, pages)) say(pagesWarning(host, pages));
  }
  if (dry) {
    if (!removeDomains.length) fail("--dry-run goes with --remove-domain: it says what the removal does.");
    const { removalPlan } = await import("./remove-domain");
    const [first, ...lines] = await removalPlan({ dir: ergaDir(), host, domains: removeDomains }).catch((e: Error) => fail(e.message));
    say(`NOTE  ${first}`);
    return lines.forEach(say);
  }
  const { deployInstance } = await import("./deploy");
  const command = [
    "bun erga deploy",
    ...args,
    ...(noTests ? ["--no-tests"] : []),
    ...(buildHere ? ["--build-here"] : []),
    ...(writeSpec ? ["--write-spec"] : []),
    ...domains.flatMap((d) => ["--domain", d]),
    ...removeDomains.flatMap((d) => ["--remove-domain", d]),
  ].join(" ");
  const sha = await deployInstance({
    dir: ergaDir(),
    host,
    commit,
    noTests,
    ...(buildHere ? { build: "here" as const } : {}),
    command,
    writeSpec,
    ...(domains.length ? { domains } : {}),
    ...(removeDomains.length ? { removeDomains } : {}),
  }).catch((e: Error) => fail(e.message));
  pass(`${host} runs ${sha.slice(0, 12)}, healthy.`);
}

async function rollback(arg: string | undefined, yes: boolean) {
  if (!arg) return fail("Name the instance: bun erga rollback <host> [--yes].");
  const { ergaDir } = await import("./config");
  const { rollbackInstance } = await import("./deploy");
  const host = await hostOf(arg);
  const ask = yes ? undefined : (q: string) => /^y(es)?$/i.test(prompt(q)?.trim() ?? "");
  await rollbackInstance({ dir: ergaDir(), host, ask }).catch((e: Error) => fail(e.message));
  say("NOTE  The next deploy goes forward again.");
}

// ------------------------------------------------------------------ register

/** An instance's host and address, from a host or a URL. */
const instanceOf = async (arg: string | undefined, usage: string) => {
  if (!arg) return fail(`Name the instance: ${usage}.`);
  const { originOf } = await import("./config");
  const origin = originOf(arg);
  return { origin, host: new URL(origin).host };
};

async function register(
  arg: string | undefined,
  o: {
    repo?: string;
    branch?: string;
    where?: string;
    profile?: string;
    region?: string;
    terraform?: string;
    bootstrap?: boolean;
  } & UpstreamOptions
) {
  const { host } = await instanceOf(
    arg,
    "bun erga register <host> [--repo <repo>] [--branch <branch>] [--upstream <branch> [--upstream-repo <repo>]] [--host aws [--profile <name>] [--region <region>] [--terraform <file> [--bootstrap]]]"
  );
  if (o.where && o.where != "aws" && o.where != "cloudflare") fail(`--host ${o.where}: cloudflare (the default) or aws.`);
  const {
    configPath,
    DEFAULT_BRANCH,
    DEFAULT_REPO,
    entryOf,
    ergaDir,
    isAws,
    readConfig,
    repoName,
    upstreamName,
    withEntry,
    withUpstream,
    writeConfig,
  } = await import("./config");
  const dir = ergaDir();
  const had = entryOf(readConfig(dir), host);
  if (o.terraform) {
    const { awsEntryFromTerraform, bootstrapTerraformMachine, parseTerraformBootstrap, terraformDiff, writeTerraformAuditBundle } =
      await import("../hosts/aws/terraform");
    const { auditDir } = await import("../hosts/aws/audit");
    const b = parseTerraformBootstrap(readFileSync(o.terraform, "utf8"));
    if (b.app != host) fail(`${o.terraform} is for ${b.app}, not ${host}.`);
    if (o.region && o.region != b.region) fail(`--region ${o.region} differs from ${o.terraform}'s region ${b.region}.`);
    const existingAws = had && isAws(had) ? had : null;
    const built = awsEntryFromTerraform(b, {
      repo: o.repo ? repoName(o.repo) : undefined,
      branch: o.branch,
      profile: o.profile,
      existing: existingAws,
    });
    const made = withUpstream(built, o);
    const entry = typeof made == "string" ? fail(made) : made;
    const diff = isAws(entry) ? terraformDiff(existingAws, entry) : { machineChanged: false, oldMachine: null, changed: [] };
    const manifest = await writeTerraformAuditBundle(dir, b);
    writeConfig(dir, withEntry(readConfig(dir), entry));
    pass(
      `${host} is registered in ${configPath(dir)}: it tracks ${entry.repo} ${entry.branch}${entry.upstream ? `, with the upstream ${upstreamName({ repo: entry.repo, upstream: entry.upstream })}` : ""}.`
    );
    say(
      `      AWS account ${b.account}, ${b.region}, stack ${b.stack}, machine ${b.machine}, audit bundle ${auditDir(dir, b.stack)} (sha256:${manifest.bundleHash.slice(0, 12)}).`
    );
    if (diff.changed.length) say(`      Synced Terraform output changes: ${diff.changed.join(", ")}.`);
    if (o.bootstrap) {
      if (!isAws(entry)) return fail(`${host} is not an AWS entry.`);
      await bootstrapTerraformMachine(entry, say, { dir });
      say(`NEXT  Deploy the release: bun erga deploy ${host}${diff.changed.length ? " --write-spec" : ""}`);
    } else if (diff.machineChanged) {
      say(
        `NEXT  Machine changed (${diff.oldMachine} -> ${b.machine}): run again with --bootstrap to reprovision and sync the deployer, then bun erga deploy ${host} --write-spec`
      );
    }
    return;
  }
  const { entryAt } = await import("./running");
  // The platform's own login is the authority: the instance is asked nothing. The instance's spec, when it has one,
  // says what it tracks and what deploys: the entry takes it.
  const {
    entry: found,
    facts,
    version,
    spec,
  } = await entryAt(host, {
    where: o.where == "aws" ? "aws" : "cloudflare",
    profile: o.profile,
    region: o.region,
  });
  const other = spec && ((o.repo && repoName(o.repo) != spec.repo) || (o.branch && o.branch != spec.branch));
  if (spec && other)
    fail(
      `${host}'s spec on the instance tracks ${spec.repo} ${spec.branch}. Register it as it is; then change what it tracks: bun erga track ${host}`
    );
  // Else the entry keeps what it tracks.
  const repo = spec?.repo ?? (o.repo ? repoName(o.repo) : (had?.repo ?? DEFAULT_REPO));
  const branch = spec?.branch ?? o.branch ?? had?.branch ?? DEFAULT_BRANCH;
  const made = withUpstream({ ...found, repo, branch, ...(had?.upstream ? { upstream: had.upstream } : {}) }, o);
  const entry = typeof made == "string" ? fail(made) : made;
  writeConfig(dir, withEntry(readConfig(dir), entry));
  pass(
    `${host} is registered in ${configPath(dir)}: it tracks ${repo} ${branch}${entry.upstream ? `, with the upstream ${upstreamName({ repo, upstream: entry.upstream })}` : ""}.`
  );
  const where =
    "aws" in facts
      ? `AWS account ${facts.aws.account}, ${facts.aws.region}, stack ${facts.aws.stack}`
      : `Worker ${facts.worker}, database ${facts.database}, account ${facts.account}`;
  say(`      ${where}, ${Object.keys(facts.vars).length} plain settings. It runs ${version ?? "no known commit"}.`);
}

/** The options of an instance's upstream: --upstream <branch> [--upstream-repo <repo>], or --no-upstream. */
interface UpstreamOptions {
  upstream?: string;
  upstreamRepo?: string;
  noUpstream?: boolean;
}

/**
 * `bun erga track <host> [--repo <repo>] [--branch <branch>] [--auto-deploy off|releases|commits] [--upstream <branch> [--upstream-repo <repo>] | --no-upstream]`:
 * what a registered instance tracks, its auto-deploy mode, and the upstream that `bun erga status` compares its branch with. It deploys nothing.
 */
async function track(arg: string | undefined, o: { repo?: string; branch?: string; autoDeploy?: string } & UpstreamOptions) {
  const { host } = await instanceOf(
    arg,
    "bun erga track <host> [--repo <repo>] [--branch <branch>] [--auto-deploy off|releases|commits] [--upstream <branch> [--upstream-repo <repo>] | --no-upstream]"
  );
  const { configPath, entryOf, ergaDir, readConfig, remoteOf, repoName, upstreamName, withEntry, withUpstream, writeConfig } = await import(
    "./config"
  );
  const dir = ergaDir();
  const had = entryOf(readConfig(dir), host) ?? fail(`${host} has no entry in ${configPath(dir)}.`, `bun erga register ${host}`);
  const upstreamOf = (e: typeof had) =>
    e.upstream ? `Its upstream is ${upstreamName({ repo: e.repo, upstream: e.upstream })}.` : "It has no upstream.";
  const autoMode =
    o.autoDeploy == undefined
      ? undefined
      : isAutoMode(o.autoDeploy)
        ? o.autoDeploy
        : fail(`--auto-deploy ${o.autoDeploy}: off, releases or commits.`);
  if (!o.repo && !o.branch && !o.upstream && !o.upstreamRepo && !o.noUpstream && autoMode == undefined)
    return say(`${host} tracks ${had.repo} ${had.branch}. ${upstreamOf(had)}`);
  const tracked = { ...had, repo: o.repo ? repoName(o.repo) : had.repo, branch: o.branch ?? had.branch };
  const made = withUpstream(tracked, o);
  const entry = typeof made == "string" ? fail(made) : made;
  const moved = entry.repo != had.repo || entry.branch != had.branch;
  const changedUpstream = !!(o.upstream || o.upstreamRepo || o.noUpstream);
  let head: string | null = null;
  if (moved || changedUpstream) {
    // The branch must be there: a deploy takes its head. The upstream's branch too: the comparison needs it.
    const { remoteHead } = await import("./deploy");
    head =
      remoteHead(dirname(dir), remoteOf(dirname(dir), entry.repo), entry.branch) ??
      fail(`${entry.repo} has no branch ${entry.branch}. ${host} tracks ${had.repo} ${had.branch}, as before.`);
    if (
      entry.upstream &&
      (o.upstream || o.upstreamRepo) &&
      !remoteHead(dirname(dir), remoteOf(dirname(dir), entry.upstream.repo), entry.upstream.branch)
    )
      fail(
        `${entry.upstream.repo} has no branch ${entry.upstream.branch}, or this machine can't read it. ${host} is as before. ${upstreamOf(had)}`
      );
  }
  if (moved || autoMode != undefined) {
    const { reachOf, setAutoOn, sqlOf, trackOn } = await import("./instance");
    const sql = await sqlOf(had, await reachOf(had)).catch((e: Error) => fail(`${host}: ${e.message}`));
    if (moved)
      await trackOn(sql, entry.repo, entry.branch).catch((e: Error) =>
        fail(`${host}'s spec on the instance did not change: ${e.message}\n${host} tracks ${had.repo} ${had.branch}, as before.`)
      );
    if (autoMode != undefined) {
      const wrote = await setAutoOn(sql, autoMode).catch((e: Error) => fail(`${host}'s auto-deploy mode did not change: ${e.message}`));
      if (!wrote) fail(`${host}'s database has no table for auto-deploy yet: deploy it once first.`);
    }
  }
  if (moved || changedUpstream) writeConfig(dir, withEntry(readConfig(dir), entry));
  if (autoMode != undefined && !moved && !changedUpstream) {
    pass(`${host} auto-deploy is set to ${autoMode}.`);
    return say("NOTE  Nothing deployed. The deployer reads the new setting at its next look.");
  }
  pass(
    `${host} tracks ${entry.repo} ${entry.branch}${moved ? ` (before: ${had.repo} ${had.branch})` : ""}${autoMode != undefined ? `, auto-deploy ${autoMode}` : ""}.${head ? ` Its head is ${head.slice(0, 12)}.` : ""} ${upstreamOf(entry)}`
  );
  say(
    moved
      ? `NEXT  Nothing deployed. To deploy the branch's head: bun erga deploy ${host}`
      : "NOTE  Nothing deployed, and no branch moved. Run bun erga status to compare the two."
  );
}

// ------------------------------------------------------------------ the commands

export async function main(argv: string[]) {
  const [cmd, ...rest] = argv.length ? argv : [""];
  // Before anything runs: --help prints the manual only, and a flag that the command does not take stops it.
  // No argument is ignored: one that the command can't apply stops it here, with why (flags.ts).
  const asked = flagsOf(cmd, rest);
  if (asked.help) return help();
  const refusal = refusalOf(cmd, asked);
  if (refusal) fail(refusal, "bun erga --help");
  const flag = (f: string) => rest.includes(f);
  const opt = (f: string) => {
    const i = rest.indexOf(f);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const plain = asked.words;
  const upstream = { upstream: opt("--upstream"), upstreamRepo: opt("--upstream-repo"), noUpstream: flag("--no-upstream") };
  /** An argument that the command takes, but that does nothing beside the others: the command stops. */
  const idle = (why: string) => fail(`bun erga${cmd ? ` ${cmd}` : ""}: ${why} Nothing ran.`, "bun erga --help");
  switch (cmd) {
    case "skill":
      return say(readFileSync(join(ROOT, "dev/workflow/SKILL.md"), "utf8"));
    case "start":
      return start(plain[0]);
    case "clean":
      return clean(flag("--yes"));
    case "review":
      return review();
    case "laws":
      return laws(plain);
    case "push":
      return push();
    case "status": {
      const { ergaDir, readConfig } = await import("./config");
      const { readRuns } = await import("../../dev/workflow/test-run");
      const { testOf, testText } = await import("../../dev/workflow/gate");
      const { instanceReader, recordReader } = await import("./running");
      const s = await readState(readConfig(ergaDir()), instanceReader(), { record: recordReader(), released: releasedAt, runOf: ghRun });
      const runs = readRuns(ergaDir());
      s.branches = s.branches.map((b) => {
        const t = testOf({ name: b.name, tree: b.tree ?? null }, runs);
        const failed = t.at == "failed" ? gateRefusal(t.run, b.name)!.split("\n").slice(1) : [];
        return { ...b, tests: t.at == "none" ? [] : [testText(t, Date.now()), ...failed] };
      });
      return say(flag("--json") ? JSON.stringify(s, null, 2) : statusText(s, (sha) => headOf(sha) != null));
    }
    case "":
      return help();
    case "merge": {
      const wrong = mergeProblem(rest);
      if (wrong) idle(wrong);
      return merge(rest);
    }
    case "try": {
      const { tryBranch } = await import("../../dev/workflow/try");
      return void (await tryBranch({ branch: plain[0], log: say }).catch((e: Error) => fail(e.message)));
    }
    case "test":
      return test(plain[0], flag("--rerun"));
    case "release":
      return release(plain[0], flag("--dry-run"));
    case "deploy":
      // The dry run says what --remove-domain does, and nothing else: an argument for the deploy does nothing there.
      if (flag("--dry-run") && opt("--remove-domain")) {
        const more = [
          ...(plain.length > 1 ? ["a commit"] : []),
          ...["--no-tests", "--build-here", "--write-spec", "--domain"].filter((f) => flag(f)),
        ];
        if (more.length) idle(`--dry-run only says what --remove-domain does: leave out ${more.join(", ")}.`);
      }
      return deploy(
        plain,
        flag("--no-tests"),
        rest.flatMap((x, i) => (rest[i - 1] == "--domain" ? [x] : [])),
        flag("--write-spec"),
        rest.flatMap((x, i) => (rest[i - 1] == "--remove-domain" ? [x] : [])),
        flag("--dry-run"),
        flag("--build-here")
      );
    case "rollback":
      return rollback(plain[0], flag("--yes"));
    case "register":
      if (opt("--host") != "aws" && (opt("--profile") || opt("--region") || opt("--terraform") || flag("--bootstrap")))
        idle("--profile, --region, --terraform and --bootstrap go with --host aws only: leave them out.");
      if (flag("--bootstrap") && !opt("--terraform")) idle("--bootstrap goes with --terraform <file> only.");
      // The platform's or the file's error, in its own words.
      return register(plain[0], {
        repo: opt("--repo"),
        branch: opt("--branch"),
        where: opt("--host"),
        profile: opt("--profile"),
        region: opt("--region"),
        terraform: opt("--terraform"),
        bootstrap: flag("--bootstrap"),
        ...upstream,
      }).catch((e: Error) => fail(e.message));
    case "track":
      return track(plain[0], { repo: opt("--repo"), branch: opt("--branch"), autoDeploy: opt("--auto-deploy"), ...upstream }).catch(
        (e: Error) => fail(e.message)
      );
    case "verify": {
      const { verifyMain } = await import("../verify/cli");
      return verifyMain(rest);
    }
    case "live": {
      const live = await import("../live/setup");
      const setupOnly = [
        ...["--members", "--test-instance"].filter((f) => flag(f)),
        ...["--pages", "--host", "--profile", "--region", "--private-mcp", "--private-principal"].filter((o) => !!opt(o)),
      ];
      if (plain[0] == "setup" || plain[0] == "remove") {
        if (!plain[1]) return fail(`Name the test instance: bun erga live ${plain[0]} <host>.`);
        if (plain[0] == "remove" && setupOnly.length) return fail(`remove takes no ${setupOnly.join(", ")}.`);
        const where = opt("--host");
        if (where && where != "cloudflare" && where != "aws") return fail(`--host is cloudflare or aws, not ${where}.`);
        const awsOpts = ["--profile", "--region", "--private-mcp", "--private-principal"].filter((o) => !!opt(o));
        if (where == "cloudflare" && awsOpts.length) return fail(`${awsOpts.join(", ")} go with --host aws only.`);
        if (where == "aws" && !flag("--members")) return fail("--host aws live test instances use --members --pages <domain>.");
        if (!!opt("--pages") != flag("--members"))
          return fail("--members and --pages <domain> go together: a members-only instance's pages.");
        const principals = rest.flatMap((x, i) => (rest[i - 1] == "--private-principal" ? [x] : []));
        const lines = await (plain[0] == "setup"
          ? live.setup(plain[1], {
              members: flag("--members"),
              pages: opt("--pages"),
              mark: flag("--test-instance"),
              where: where as "cloudflare" | "aws" | undefined,
              profile: opt("--profile"),
              region: opt("--region"),
              privateMcp: opt("--private-mcp"),
              privatePrincipals: principals,
            })
          : live.remove(plain[1])
        ).catch((e: Error) => fail(e.message));
        for (const line of lines) say(line);
        return;
      }
      if (!plain[0] || plain[1]) return fail("bun erga live <host>, or bun erga live setup|remove <host>.");
      if (setupOnly.length) return fail(`${setupOnly.join(", ")} are for bun erga live setup.`);
      const { BROWSERS, liveChecks } = await import("../live/checks");
      const list = (v: string | undefined) =>
        v
          ? v
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean)
          : null;
      const failed = await liveChecks(plain[0], { browsers: list(opt("--browsers")) ?? BROWSERS, only: list(opt("--only")) }).catch(
        (e: Error) => fail(e.message)
      );
      return process.exit(failed ? 1 : 0);
    }
    case "setup": {
      const { setupMain } = await import("../own/cli");
      return setupMain(rest);
    }
    case "audit": {
      if (!plain[0]) return fail("Name the instance: bun erga audit <host>.");
      const { entryOf, ergaDir, readConfig } = await import("./config");
      const entry = entryOf(readConfig(ergaDir()), plain[0]);
      if (!entry) return fail(`${plain[0]} is not in .erga/config.json.`);
      const at = new Date();
      const stamp = at.toISOString().replace(/[-:]|\.\d+/g, "");
      const report = (facts: { id: string; ok: boolean; expected: string; observed: string }[], out: string, hash: string) => {
        for (const f of facts)
          say(
            f.ok
              ? `      ok    ${f.id.padEnd(38)} ${f.observed.slice(0, 72)}`
              : `      FAIL  ${f.id}: expected ${f.expected}, observed ${f.observed}`
          );
        say(`      Evidence: ${out} (SHA256SUMS sha256:${hash})`);
        const failed = facts.filter((f) => !f.ok);
        if (failed.length) fail(`${failed.length} of ${facts.length} facts differ from what the code and the entry say.`);
      };
      if (!("aws" in entry)) {
        const { specOf } = await import("./instance");
        const { netOf } = await import("./deploy");
        const { auditCloudflare, realCloudflareOutside, writeCloudflareEvidence } = await import("../hosts/cloudflare/audit");
        const spec = specOf(entry, []);
        if (spec.target.kind != "cloudflare") return fail(`${plain[0]} is not a Cloudflare instance.`);
        const { net, token } = await netOf({});
        const run = await auditCloudflare({ settings: spec.settings, target: spec.target }, net, token, realCloudflareOutside(entry)).catch(
          (e: Error) => fail(e.message)
        );
        const out = opt("--out") ?? join(ergaDir(), "audits", `${entry.worker}-evidence-${stamp}`);
        report(run.facts, out, writeCloudflareEvidence(out, entry, run, at));
        say(`PASS  ${run.facts.length} facts: ${entry.host} runs ${run.observed.version?.id}, exactly as the code and the entry say.`);
        return;
      }
      const { awsCli } = await import("../hosts/aws/cli");
      const { awsDir, CERT_REGION } = await import("../hosts/aws/machine");
      const { auditDir, auditInstance, writeEvidence } = await import("../hosts/aws/audit");
      const dir = ergaDir();
      const mainAws = awsCli({ profile: entry.profile, region: entry.aws.region });
      const edgeAws = awsCli({ profile: entry.profile, region: CERT_REGION });
      const run = await auditInstance(entry, dir, mainAws, edgeAws).catch((e: Error) => fail(e.message));
      for (const h of run.hints) say(`NEXT  ${h}`);
      const out = opt("--out") ?? join(awsDir(dir), `${entry.aws.stack}-evidence-${stamp}`);
      report(run.facts, out, writeEvidence(out, entry, run, auditDir(dir, entry.aws.stack), at));
      say(`PASS  ${run.facts.length} facts: ${entry.aws.app} runs ${run.observed.live}, exactly as the code and the entry say.`);
      return;
    }
    case "feedback": {
      if (!plain[0]) return fail("Name the instance: bun erga feedback <host>.");
      const { ergaDir, originOf } = await import("./config");
      const { tokensPath, watchFeedback } = await import("./feedback");
      const { openBrowser, shouldOpenBrowser } = await import("../../bridge/core/auth");
      const origin = originOf(plain[0]);
      const open = shouldOpenBrowser({ open: flag("--no-open") ? false : undefined });
      return watchFeedback({
        origin,
        path: tokensPath(ergaDir(), origin),
        say,
        show: (url) => {
          say(
            `NEXT  Sign in: approve this command in your browser, with Admin power.${open ? " The page opens now:" : " Open:"}\n      ${url}`
          );
          if (open) void openBrowser(url);
        },
      }).catch((e: Error) => fail(e.message));
    }
    case "help":
    case "--help":
    case "-h":
      return help();
    default:
      say(`No command ${cmd}.`);
      help(2);
  }
}

if (import.meta.main) await main(process.argv.slice(2));
