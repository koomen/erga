// `bun erga merge <branch>... [-m text]`:
// each branch onto main as one commit, in a worktree of its own, then the gate (gate.ts) on the result, and the push
// of main. It deploys nothing: an instance that tracks main gets the commit by its auto-deploy mode (every commit, or
// the next release), or from `bun erga deploy <host>`. After the push, with the lock free again, the command watches
// what comes of the commit (watchRelease): GitHub's run of it, which builds and publishes its release, and each
// instance that deploys every commit. It ends with PASS or FAIL: on 2026-12-01 the run had failed on three merges in a
// row, the instances stayed on the commit before them for a day, and each merge had ended with PASS.
//
// The gate is the one run of the suite for a change (bun run test), on this machine, under the tests' lock: it must
// have passed on the tree of the last commit, which is the tree that the push puts on main. No push runs the suite, and
// GitHub runs no test. A tree with a record (.erga/tests/, test-run.ts: `bun erga test <branch>`) runs no test here; a
// tree with none (main moved since, or many branches) runs them now. A branch that conflicts stays out. When the tests
// fail on several branches, they go one by one, each with its own gate, and a branch that fails stays out. No flag
// skips the gate. It holds the lock .erga/jobs/main.lock, and writes its job record (jobs.ts, startJob) under "main",
// which `bun erga clean` (folders.ts) reads to find squashed branches.

import { existsSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { isAncestor, pushTo, remoteHead } from "../../deploy/cli/deploy";
import { gateHash } from "../../deploy/gate-hash";
import { type Answer, type DeployRecord, listOf, type ReleaseRun, stayText, tookOf } from "../../deploy/cli/flow";
import { testRun, type Suite } from "./test-run";
import { gateRefusal } from "./gate";
import { startJob, takeLock } from "./jobs";
import { type Merge, mergeRefusal, squashMessage } from "./rules";
import { recordTelemetry } from "./telemetry";
import { commitsIn, fetchOrigin } from "../../deploy/cli/observe";
import { ROOT, scratchRoot, sh } from "../../deploy/root";

/** What a merge did: the commits on main, in their order, and the branches that stay out, each with its reason. */
export interface Merged {
  merged: { branch: string; sha: string }[];
  left: { branch: string; why: string }[];
  /** AWS edge gate hash of the merged tip commit, when `gate/build.ts` exists in the repo. */
  gateHash?: string;
}

/**
 * Merges the branches onto main, in their order. It throws when no branch merges: the error says what stopped it,
 * and what to do next. `clone` and `suite` are for the tests: a clone of their own, and a fake.
 */
export async function mergeBranches(o: {
  dir: string;
  merges: Merge[];
  print?: (line: string) => void;
  clone?: string;
  suite?: Suite;
}): Promise<Merged> {
  const names = o.merges.map((m) => m.branch).join(" ");
  const command = `bun erga merge ${names}`;
  const clone = o.clone ?? ROOT;
  const free = takeLock(o.dir, "main", command);
  const job = startJob(o.dir, { command, host: "main", print: o.print });
  const started = new Date().toISOString();
  const t0 = Date.now();
  const log = job.log;
  const git = (...args: string[]) => sh(["git", ...args], { cwd: clone });
  let dir = "";
  try {
    const f = o.clone ? git("fetch", "--quiet", "--prune", "origin") : fetchOrigin();
    if (!f.ok) throw new Error(`git fetch failed: ${f.err}`);
    const base = git("rev-parse", "origin/main").out;

    // A worktree of its own, so this checkout stays as it is.
    dir = mkdtempSync(join(scratchRoot(), "erga-merge-"));
    const add = git("worktree", "add", "--quiet", "--detach", dir, base);
    if (!add.ok) {
      dir = "";
      throw new Error(`git worktree add failed: ${add.err}`);
    }
    const at = (...args: string[]) => sh(["git", ...args], { cwd: dir });
    const head = () => at("rev-parse", "HEAD").out;

    /** The branch as one commit on the worktree's head: the commit, or why the branch stays out (the head as it was). */
    const put = (m: Merge): { sha: string; text: string } | { why: string } => {
      const name = m.branch;
      const exists = git("rev-parse", "--verify", "--quiet", `origin/${name}^{commit}`).ok;
      const ahead = exists ? Number(git("rev-list", "--count", `origin/main..origin/${name}`).out) : 0;
      const no = mergeRefusal({ branch: name, exists, ahead, conflicts: [] });
      if (no) return { why: no };
      const was = head();
      const out = (why: string) => (at("reset", "--quiet", "--hard", was), { why });
      const sq = at("merge", "--squash", `origin/${name}`);
      if (!sq.ok) {
        const files = at("diff", "--name-only", "--diff-filter=U").out.split("\n").filter(Boolean);
        return out(
          files.length
            ? mergeRefusal({ branch: name, exists, ahead, conflicts: files })!
            : `git merge --squash ${name} failed: ${sq.err || sq.out}`
        );
      }
      const text = squashMessage(commitsIn(clone, "--no-merges", `origin/main..origin/${name}`), m.message);
      const c = sh(["git", "commit", "--quiet", "-F", "-"], { cwd: dir, input: text });
      if (!c.ok) return out(`git commit of ${name} failed: ${c.err || c.out}`);
      return { sha: head(), text: text.split("\n")[0] };
    };
    /** The gate on the worktree's head: null when the tests passed on its tree, else why not, with the failed tests. */
    const fails = async (what: string): Promise<string | null> => {
      const r = await testRun({ dir: o.dir, clone, tree: at("rev-parse", "HEAD^{tree}").out, commit: head(), what, log, suite: o.suite });
      return gateRefusal(r, what);
    };

    const result: Merged = { merged: [], left: [] };
    const leave = (branch: string, why: string) => {
      result.left.push({ branch, why });
      log(`FAIL  ${branch} stays out: ${why}`);
    };
    const texts = new Map<string, string>();
    log(`Merge ${names} onto main ${base.slice(0, 12)}, one commit for each branch:`);
    for (const m of o.merges) {
      const p = put(m);
      if ("why" in p) leave(m.branch, p.why);
      else {
        result.merged.push({ branch: m.branch, sha: p.sha });
        texts.set(m.branch, p.text);
        log(`      ${p.sha.slice(0, 12)} ${m.branch}: ${p.text}`);
      }
    }
    if (result.merged.length) job.note({ commit: head() });
    const all = result.merged;
    const on = `main ${base.slice(0, 7)}`;
    const failed = all.length
      ? await fails(all.length == 1 ? `${all[0].branch} on ${on}` : `${all.map((m) => m.branch).join(", ")} on ${on}`)
      : null;
    if (failed && all.length == 1) {
      result.merged = [];
      leave(all[0].branch, `${failed}\nFix it on ${all[0].branch}, push it, and merge again.`);
    } else if (failed) {
      // The batch fails: each branch again, on the ones that passed before it, with a test run of its own.
      log("NOTE  The tests fail on the batch. The branches go one by one.");
      at("reset", "--quiet", "--hard", base);
      result.merged = [];
      for (const { branch } of all) {
        const was = head();
        const p = put(o.merges.find((m) => m.branch == branch)!);
        if ("why" in p) {
          leave(branch, p.why);
          continue;
        }
        const why = await fails(`${branch} on ${was == base ? on : `${on} and the branches before it`}`);
        if (why) {
          at("reset", "--quiet", "--hard", was);
          leave(branch, `${why}\nFix it on ${branch}, push it, and merge again.`);
        } else {
          result.merged.push({ branch, sha: p.sha });
          log(`PASS  ${branch}: all tests passed, as ${p.sha.slice(0, 12)}.`);
        }
      }
    }
    if (!result.merged.length) throw new Error(result.left.map((l) => l.why).join("\n"));

    const sha = head();
    if (existsSync(join(dir, "gate", "build.ts"))) result.gateHash = gateHash(join(dir, "gate"), dir);
    job.note({ commit: sha });
    // main may have moved while the tests ran: then the commit would not reach the branch.
    const main = remoteHead(clone, "origin", "main");
    if (main && !isAncestor(clone, main, sha))
      throw new Error(`main moved to ${main.slice(0, 12)} while the tests ran. Nothing is pushed. Run ${command} again.`);
    pushTo({ clone, print: log }, sha, "main");
    for (const { branch, sha: s } of result.merged) {
      log(`PASS  Merged ${branch} as ${s.slice(0, 12)}: ${texts.get(branch)}`);
      const d = git("push", "--quiet", "origin", "--delete", branch);
      if (d.ok) log(`PASS  The branch ${branch} is deleted on GitHub.`);
      else log(`NOTE  The branch ${branch} is still on GitHub: ${d.err}`);
      if (git("rev-parse", "--verify", "--quiet", `refs/heads/${branch}`).ok)
        log(`NOTE  The local branch ${branch} is still here. Delete it when you are done with it: git branch -D ${branch}`);
    }
    for (const l of result.left) log(`FAIL  ${l.branch} is not merged: ${l.why.split("\n")[0]}`);
    job.end("ok");
    recordTelemetry(o.dir, {
      id: `merge:${started}:${names}`,
      kind: "merge",
      ts: started,
      endedAt: new Date().toISOString(),
      durationSec: Math.max(0, Math.round((Date.now() - t0) / 1000)),
      requested: o.merges.map((m) => m.branch),
      branches: result.merged.map((m) => m.branch),
      commits: result.merged.map((m) => m.sha),
      left: result.left.map((l) => l.branch),
      batchSize: result.merged.length,
      ok: true,
    });
    return result;
  } catch (e) {
    job.end("failed", (e as Error).message);
    recordTelemetry(o.dir, {
      id: `merge:${started}:${names}`,
      kind: "merge",
      ts: started,
      endedAt: new Date().toISOString(),
      durationSec: Math.max(0, Math.round((Date.now() - t0) / 1000)),
      requested: o.merges.map((m) => m.branch),
      branches: [],
      commits: [],
      left: o.merges.map((m) => m.branch),
      batchSize: 0,
      ok: false,
      error: (e as Error).message.slice(0, 400),
    });
    throw e;
  } finally {
    if (dir) git("worktree", "remove", "--force", dir);
    free();
  }
}

/** The time between two looks at GitHub's run, or at the instances. */
const LOOK_MS = 4_000;
/** How long GitHub has to start the run of a commit that was pushed. */
const START_MS = 10 * 60_000;
/** How long a run has: the workflow's own limits end it in 25 minutes (.github/workflows/release.yml). */
const RUN_MS = 60 * 60_000;
/** How long an instance that deploys every commit has to run a commit, after its release: its deployer looks each minute. */
const DEPLOY_MS = 5 * 60_000;
/** How many looks in a row may give no answer about the run (~48 s at 4 s/look). */
const SILENT = 12;

export interface WatchInstance {
  host: string;
  mode: DeployRecord["mode"] | null;
  needsSetup?: string;
}

/**
 * What comes of a commit that a merge pushed: GitHub's run of it, to its end, and then each instance that deploys
 * every commit, until it runs the commit, healthy. Each step ends with a PASS or a FAIL line. false: the commit has no
 * release (the lines name the job that failed, and the instances that stay where they are), or an instance does not run
 * it 5 minutes after its release. The merge stays as it is in both cases. `now` and `pause` are for the tests.
 */
export async function watchRelease(o: {
  dir?: string;
  sha: string;
  branch: string;
  /** The instances that track the branch (or a Promise resolving while GitHub builds), each with its auto-deploy mode and optional setup blocker. */
  instances: WatchInstance[] | Promise<WatchInstance[]>;
  runOf: (sha: string) => Promise<ReleaseRun>;
  /** What an instance runs now, and its health. */
  ask: (host: string) => Promise<Answer>;
  /**
   * Whether the instance's deploy job still runs (a job that can't be read counts as running). An instance runs the
   * commit only once its job ended and then it answers as the commit, healthy: on AWS the job writes the release that
   * runs before its last steps, and tf.aws answered healthy at 15:54:50Z on 2026-12-10, then gave no answer for a minute
   * while its job (81 s) still ran.
   */
  deploying?: (host: string) => Promise<boolean>;
  /** How many of the branch's last commits have no release. */
  waiting: () => Promise<number>;
  /** Optional best-effort hook called once GitHub finishes publishing the release (e.g. kick AWS deployer Lambda). */
  onReleased?: (hosts: string[]) => Promise<void> | void;
  log: (line: string) => void;
  now?: () => number;
  pause?: (ms: number) => Promise<void>;
}): Promise<boolean> {
  const { log } = o;
  const now = o.now ?? Date.now;
  const pause = o.pause ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const instancesP = Promise.resolve(o.instances);
  // Avoid unhandled rejections if GitHub polling exits early.
  instancesP.catch(() => {});
  const t0 = now();
  const started = new Date(t0).toISOString();
  const record = (fields: Record<string, unknown>) => {
    if (!o.dir) return;
    recordTelemetry(o.dir, {
      id: `release:${o.sha}:${started}`,
      kind: "release",
      ts: started,
      endedAt: new Date(now()).toISOString(),
      durationSec: Math.max(0, Math.round((now() - t0) / 1000)),
      sha: o.sha,
      branch: o.branch,
      ...fields,
    });
  };
  const short = o.sha.slice(0, 12);
  const unknown = (why: string) => (
    record({ ok: false, stage: "release", error: why }), log(`FAIL  ${why}: its release is not known.`), false
  );

  // GitHub's run, until its end (overlapped with reading instance deploy records / gate hashes).
  let run: ReleaseRun = { at: "none" };
  for (let since = now(), said = false, silent = 0; ; await pause(LOOK_MS)) {
    run = await o.runOf(o.sha);
    if ("url" in run && !said) log(`      GitHub builds ${short}: ${run.url}`);
    said ||= "url" in run;
    if (run.at == "passed" || run.at == "failed") break;
    silent = run.at == "unknown" ? silent + 1 : 0;
    if (run.at == "unknown" && silent >= SILENT) return unknown(`GitHub's run of ${short} can't be read (${run.why})`);
    if (run.at == "none" && now() - since >= START_MS) return unknown(`GitHub started no run for ${short} in ${START_MS / 60_000} minutes`);
    if (run.at == "running" && now() - run.started >= RUN_MS)
      return unknown(`GitHub's run of ${short} did not end in an hour (${run.url})`);
  }

  const instances = await instancesP;
  const blocked = instances.filter((i) => i.mode == "commits" && i.needsSetup);
  const auto = instances.filter((i) => i.mode == "commits" && !i.needsSetup);
  const answers = () => Promise.all(auto.map(async ({ host }) => ({ host, ...(await o.ask(host)) })));

  const releaseDurationSec = Math.max(0, Math.round((run.ended - run.started) / 1000));
  if (run.at == "failed") {
    const how = run.conclusion == "failure" ? "failed" : `ended with ${run.conclusion}`;
    log(`FAIL  GitHub has no release of ${short}: its run ${how} after ${tookOf(run)}.`);
    for (const t of run.steps) log(`          ${t}`);
    if (auto.length) {
      // The commit itself is one of them, whatever the registry says of the others, or when it gives no answer.
      const n = Math.max(1, await o.waiting().catch(() => 1));
      const last = n == 1 ? "commit has" : `${n} commits have`;
      log(`FAIL  ${stayText(await answers())}: ${o.branch}'s last ${last} no release.`);
    }
    log(`      The merge stays on ${o.branch}. Fix the build on a new branch: the next merge whose release passes deploys all of it.`);
    record({ ok: false, stage: "release", conclusion: run.conclusion, releaseDurationSec, failedSteps: run.steps });
    return false;
  }

  log(`PASS  GitHub released ${short} in ${tookOf(run)}.`);
  for (const { host, mode } of instances) {
    if (mode == "releases") log(`NOTE  ${host} deploys tagged releases only: it gets the commit with the next release (bun erga release).`);
    else if (mode == "off") log(`NOTE  ${host} has auto-deploy off: bun erga deploy ${host}`);
    else if (!mode) log(`NOTE  ${host} gave no record of its deploys: bun erga status says what it runs.`);
  }
  if (!auto.length) {
    for (const b of blocked)
      log(`FAIL  ${b.host} cannot auto-deploy ${short}: ${b.needsSetup} (skipping ${DEPLOY_MS / 60_000}-minute wait).`);
    record({
      ok: blocked.length == 0,
      stage: blocked.length ? "deploy" : "release",
      releaseDurationSec,
      deployDurationSec: 0,
      deployed: [],
      late: blocked.map((b) => b.host),
    });
    return blocked.length == 0;
  }
  for (const b of blocked)
    log(`NOTE  ${b.host} cannot auto-deploy ${short}: ${b.needsSetup} (skipping ${DEPLOY_MS / 60_000}-minute wait).`);
  if (o.onReleased) {
    await Promise.resolve(o.onReleased(auto.map((i) => i.host))).catch(() => {});
  }
  // Each instance that deploys every commit, until it runs this one (skipping hosts that already verified healthy).
  const deployStart = now();
  const hostDeploySec: Record<string, number> = {};
  const done = new Map<string, { host: string; busy: boolean } & Answer>();
  for (let since = deployStart; ; await pause(LOOK_MS)) {
    const pending = auto.filter((i) => !done.has(i.host));
    const polled = await Promise.all(
      pending.map(async ({ host }) => {
        const busy = o.deploying ? await o.deploying(host).catch(() => true) : false;
        return { host, busy, ...(await o.ask(host)) };
      })
    );
    const elapsed = Math.max(0, Math.round((now() - deployStart) / 1000));
    const latest = new Map(polled.map((a) => [a.host, a]));
    for (const a of polled) {
      if (!a.busy && a.version && o.sha.startsWith(a.version) && a.healthy) {
        done.set(a.host, a);
        hostDeploySec[a.host] ??= elapsed;
      }
    }
    const late = now() - since >= DEPLOY_MS;
    if (done.size < auto.length && !late) continue;
    const all = auto.map(({ host }) => done.get(host) ?? latest.get(host)!);
    const on = all.filter((a) => done.has(a.host));
    if (on.length) log(`PASS  ${listOf(on.map((a) => a.host))} ${on.length == 1 ? "runs" : "run"} ${short}, healthy.`);
    const missed = all.filter((x) => !done.has(x.host));
    for (const a of missed) {
      const said = !a.version
        ? (a.error ?? "it gave no answer")
        : !o.sha.startsWith(a.version)
          ? `it runs ${a.version}`
          : a.busy && a.healthy
            ? "its deploy job still runs"
            : `it is not healthy${a.health ? ` (${a.health})` : ""}`;
      log(`FAIL  ${a.host} does not run ${short}, ${DEPLOY_MS / 60_000} minutes after its release: ${said}. bun erga status says why.`);
    }
    for (const b of blocked) log(`FAIL  ${b.host} did not auto-deploy ${short}: ${b.needsSetup}.`);
    const ok = on.length == all.length && blocked.length == 0;
    record({
      ok,
      stage: "deploy",
      releaseDurationSec,
      deployDurationSec: Math.max(0, Math.round((now() - deployStart) / 1000)),
      deployed: on.map((a) => a.host),
      hostDeploySec,
      late: [...missed.map((a) => a.host), ...blocked.map((b) => b.host)],
    });
    return ok;
  }
}
