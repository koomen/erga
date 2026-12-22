// The deployer's look, each minute: what GitHub has of the branch that the instance's spec names, written on the
// instance for its ops page (control.ts), and with auto-deploy on, the deploy of the branch's head. The deployer on
// AWS runs this function (lambda.ts). The deployer on Cloudflare has its own small code, with the same rules: worker.ts.
//
// One look:
//   1. The instance's spec, and what the last look wrote.
//   2. The branch's head at GitHub. Its last commits, only when the head changed. The release of each commit, as
//      GitHub's registry has it: the head's at each look until it is there, each other one's one time.
//   3. That is written on the instance: the look's time, the head, the commits. Or the look's error.
//   4. An ask of the app (an admin's: deploy this commit, or roll back), when no job runs on the instance. The look
//      takes the instance's lock with a new job, and then takes the ask off the row: an ask waits while another job
//      runs, and runs one time. A commit that is asked for must be one that the look saw: one of the branch's last
//      commits, or the newest release tag's.
//   5. Else, with auto-deploy on: no job runs on the instance, no job of the instance has the head, and the head has
//      its release. Then the look takes the lock with a new job, fetches and checks the release, and deploys it
//      (deploy.ts). The job's row has its log and its end.
//
// What auto-deploy deploys is the mode's (tags.ts): the branch's head (commits), or the repository's newest release
// tag vX.Y.Z (releases). Both come from the refs list: the look asks GitHub's API nothing.
//
// Auto-deploy tries a commit one time: a head whose job failed waits for a new commit, or for a person's ask. A
// release that is not there yet is no try: the look waits. The branch may be written again (`bun erga try` does that
// to verify): its new head deploys.
//
// The look keeps no state of its own between two runs: the instance's database has it all (rule 6: `due` is the pure
// part, the jobs and the control row are the state).

import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { DeployError, type Fetch } from "./http";
import { type Ask, type Commit, COMMITS, readControl, startOf, takeAsk, writeLook } from "./control";
import { deploy, type Ports } from "./deploy";
import { commitsAtGitHub, refsAtGitHub } from "./github";
import {
  closeRunningJob,
  holds,
  type Job,
  type JobLog,
  LEASE_MS,
  type LookJob,
  matchesRelease,
  type NoTable,
  openJob,
  readFailedAutoDeployStates,
  readLookJobs,
  readSpec,
  type Sql,
  staleRunning,
} from "./instance";
import { fetchRelease, releaseState } from "./registry";
import type { Release } from "./release-format";
import { rollback } from "./rollback";
import type { Spec } from "./spec";
import { type AutoMode, type LatestRelease, pickAutoTarget, type ReleaseTag, tagBySha } from "./tags";

/** What a look acts through. The time is Effect's Clock. */
export interface LookPorts {
  /** The instance's database: its spec, its jobs and its control row. */
  sql: Sql;
  /** The way to GitHub and to its registry. */
  fetch: Fetch;
  /** The API of the deployer's cloud, as deploy() takes it. */
  cloud: Pick<Ports, "cloudflare" | "aws">;
  /** Whether the spec's target is the instance that this deployer is installed for: it deploys to no other. */
  mine: (target: Spec["target"]) => boolean;
}

const short = (sha: string) => sha.slice(0, 12);
const wrong = (message: string) => new DeployError({ message });

/** Whether a failed job was refused only because AWS's installed edge hash did not match yet (`bun erga setup` resolves it). */
export const isGateRefusal = (why: string): boolean =>
  /^Release [0-9a-f]{12} is not deployed: (?:the release has another edge function than the one installed|setup has not recorded which edge function is installed)\./.test(
    why
  );

/** Maximum auto-deploy attempts for a commit whose prior auto-deploy job failed on a timeout (1 initial + 2 retries). */
export const TIMEOUT_TRIES = 3;

/** Whether a failed job's reason is a transient transport/SSM timeout (never an unhealthy release or failed rollback). */
export const isTimeoutFailure = (why: string): boolean =>
  !/\bnot healthy\b|The rollback to\b/i.test(why) &&
  /\b(?:timed?\s*out|aborted due to timeout|DeliveryTimedOut|ETIMEDOUT|TimeoutError)\b/i.test(why);

const triedFor = (jobs: readonly Pick<Job, "sha" | "source" | "state" | "alive" | "command">[], head: string) =>
  [jobs.find((j) => j.sha != null), jobs.find((j) => j.source == "auto-deploy")].find(
    (j) => j?.sha != null && j.sha.length >= 12 && head.startsWith(j.sha)
  );

/**
 * Why auto-deploy does not deploy `head` (the branch's head, or the newest release tag's commit) now, or null: it is
 * due. A job that holds the lock: wait. The instance's last job with a commit has it, or its last auto-deploy has it,
 * however that ended: a commit is tried one time — except when it failed only because AWS's installed edge hash was
 * stale and `bun erga setup` has since written a newer edge hash (`gateUpdatedAt > tried.alive`), or when an
 * auto-deploy failed on a transient timeout and fewer than `TIMEOUT_TRIES` failed auto-deploy timeout jobs exist for
 * `head`. A commit from before those is due again: the release before, when the newest tag went away, or the head of a
 * branch that was written again.
 */
export function due(
  jobs: readonly Pick<Job, "state" | "alive" | "sha" | "command" | "source">[],
  head: string,
  now: number,
  gateUpdatedAt?: number | null,
  timeoutAttempts?: number
): string | null {
  const runs = jobs.find((j) => holds(j, now));
  if (runs) return `A job runs on the instance (${runs.command}): the look waits.`;
  const tried = triedFor(jobs, head);
  if (!tried) return null;
  if (tried.state.at == "done") return `The instance has ${short(head)}: nothing to deploy.`;
  if (tried.state.at == "failed" && isGateRefusal(tried.state.why) && gateUpdatedAt != null && gateUpdatedAt > tried.alive) return null;
  if (tried.state.at == "failed" && tried.source == "auto-deploy" && isTimeoutFailure(tried.state.why) && timeoutAttempts != null) {
    if (timeoutAttempts < TIMEOUT_TRIES) return null;
    return `A job of the instance has ${short(head)} and timed out ${timeoutAttempts} times: a commit is tried ${TIMEOUT_TRIES} times on timeout.`;
  }
  return `A job of the instance has ${short(head)} and did not end well: a commit is tried one time.`;
}

/** What a look saw at GitHub. */
interface Seen {
  head: string;
  /** The branch's last commits, newest first. */
  commits: readonly Commit[];
  /** The head's release. */
  release: Commit["release"];
  latestRelease: LatestRelease | null;
}

/** A look that wrote what it saw: what its last step, a job or none, goes by. */
interface Look extends Seen {
  ports: LookPorts;
  spec: Spec;
  jobs: readonly LookJob[];
  now: number;
  /** Where the branch is: each of the look's lines starts with it. */
  at: string;
}

/**
 * The branch's last commits and the newest release tag, each with its release. `before`: what the last look wrote.
 */
const seenAtGitHub = (
  { fetch }: LookPorts,
  spec: Spec,
  { head, tags }: { head: string; tags: readonly ReleaseTag[] },
  before: { commits: readonly Commit[]; latestRelease: LatestRelease | null },
  mode: AutoMode
): Effect.Effect<Seen, DeployError> =>
  Effect.gen(function* () {
    // The commits: only when the head is not the first of those that the last look wrote. A feed that is behind the
    // head (GitHub makes it a moment later) changes nothing: the next look reads it again.
    let list: readonly Pick<Commit, "sha" | "title" | "at">[] = before.commits;
    if (before.commits[0]?.sha != head) {
      const feed = yield* commitsAtGitHub(fetch, spec);
      if (feed[0]?.sha == head) list = feed.slice(0, COMMITS);
    }
    // Each commit's release: as the last look found it, but for the head with none yet, and for a new commit.
    const bySha = tagBySha(tags);
    const found = new Map(before.commits.map((c) => [c.sha, c.release]));
    const stateOf = (sha: string, retry: boolean) => {
      const was = found.get(sha);
      return was == null || (was == "none" && retry) ? releaseState(fetch, spec, sha) : Effect.succeed(was);
    };
    // The newest release tag (vX.Y.Z) of the repository, as its refs list it: GitHub is asked nothing more about it.
    const latestTag = tags[0] ?? null;
    const commits: Commit[] = yield* Effect.forEach(
      list,
      (c) => {
        const retry = c.sha == head || (mode == "releases" && c.sha == latestTag?.sha);
        const tag = bySha.get(c.sha);
        return Effect.map(stateOf(c.sha, retry), (release) => ({
          sha: c.sha,
          title: c.title,
          at: c.at,
          release,
          ...(tag ? { tag } : {}),
        }));
      },
      { concurrency: "unbounded" }
    );
    const release = commits.find((c) => c.sha == head)?.release ?? (yield* stateOf(head, true));
    let latestRelease: LatestRelease | null = null;
    if (latestTag) {
      const inCommits = commits.find((c) => c.sha == latestTag.sha)?.release;
      const prev = before.latestRelease?.sha == latestTag.sha ? before.latestRelease.release : null;
      const relState = inCommits ?? (prev && prev != "none" ? prev : yield* releaseState(fetch, spec, latestTag.sha));
      latestRelease = { tag: latestTag.tag, sha: latestTag.sha, release: relState };
    }
    return { head, commits, release, latestRelease };
  });

/**
 * A running job that went quiet after its release already became live on AWS (e.g. its deployer stopped before closing
 * the row) is closed here instead of wedging later looks for the full lease. The result: the jobs, as they are now.
 */
const closeQuietJob = ({ sql, cloud }: LookPorts, jobs: readonly LookJob[], now: number) =>
  Effect.gen(function* () {
    const stale = jobs.find((j) => staleRunning(j, now));
    if (!stale || !cloud.aws) return jobs;
    const live = (yield* Effect.catch(cloud.aws.deployed, () => Effect.succeed([] as string[]))).at(-1);
    if (!matchesRelease(stale.sha, live)) return jobs;
    yield* closeRunningJob(sql, stale.id, `The deployer closed this job: release ${live} is already running on the machine.`);
    return jobs.map((j) => (j.id == stale.id ? { ...j, state: { at: "done" as const } } : j));
  });

/**
 * One job on the instance, which has the lock: `work` with the job's log, and the job's end, whatever stopped the work
 * (also a fault of this code). The result: the look's line. `priorTimeouts`: how often this commit's auto-deploy timed
 * out before (null: an admin's ask, which is not tried again).
 */
const runJob = (
  at: string,
  job: JobLog,
  what: string,
  work: Effect.Effect<void, DeployError | NoTable>,
  priorTimeouts: number | null
): Effect.Effect<string> =>
  Effect.gen(function* () {
    let failed = yield* work.pipe(
      Effect.catchCause((cause) => {
        const e = Cause.squash(cause);
        return Effect.fail(e instanceof DeployError ? e : wrong(`The deployer stopped: ${e instanceof Error ? e.message : String(e)}`));
      }),
      Effect.match({ onSuccess: () => null, onFailure: (e) => e.message })
    );
    if (failed) {
      if (priorTimeouts != null && isTimeoutFailure(failed) && priorTimeouts + 1 < TIMEOUT_TRIES)
        failed = `${failed} It will try again on the next run.`;
      job.line(failed);
    }
    const gap = yield* Effect.promise(() => job.end(failed ? { at: "failed", why: failed } : { at: "done" }));
    const record = gap ? ` The job's row does not have all of it: ${gap}.` : "";
    return failed ? `${at}. ${what} failed: ${failed}${record}` : `${at}. ${what} is done.${record}`;
  });

/** Deploys what the registry has of `sha` (`got`), whose release must say that it is that commit. */
const deployRelease = ({ ports, spec }: Look, job: JobLog, sha: string, got: Release | null) =>
  got
    ? deploy(spec, got, {
        ...ports.cloud,
        onBranch: (version) => Effect.succeed(matchesRelease(sha, version)),
        log: job.line,
      })
    : Effect.fail(wrong(`GitHub's registry has no release of ${short(sha)}.`));

/** An admin's ask: this commit's deploy, or the rollback. It waits while another job runs, and runs one time. */
const runAsk = (look: Look, ask: Ask): Effect.Effect<string, DeployError | NoTable> =>
  Effect.gen(function* () {
    const { ports, spec, at } = look;
    const runs = look.jobs.find((j) => holds(j, look.now));
    if (runs) return `${at}. A job runs on the instance (${runs.command}): the ask of ${ask.by} waits.`;
    // Another job that took the lock a moment before is no error: the next look sees its end.
    const opened = yield* Effect.result(openJob(ports.sql, startOf(ask)));
    if (opened._tag == "Failure") return `${at}. ${opened.failure.message}`;
    const job = opened.success;
    const work = Effect.gen(function* () {
      if (!(yield* takeAsk(ports.sql, ask))) return yield* wrong("The ask changed before its job started: nothing is done.");
      // The admin said yes in the app.
      if (ask.kind == "rollback") return void (yield* rollback(spec, { ...ports.cloud, log: job.line, ok: Effect.succeed(true) }));
      job.commit(ask.sha);
      // Only a commit that the look saw, on the branch or as the newest release tag: the instance offers no other
      // (server/operations/deploys.ts).
      if (!look.commits.some((c) => c.sha == ask.sha) && look.latestRelease?.sha != ask.sha)
        return yield* wrong(
          `${short(ask.sha)} is not one of the last commits of ${spec.branch} on ${spec.repo}, or its newest release: the deployer deploys only those.`
        );
      yield* deployRelease(look, job, ask.sha, yield* fetchRelease(ports.fetch, spec, ask.sha));
    });
    return yield* runJob(at, job, `The ${ask.kind} that ${ask.by} asked for`, work, null);
  });

/**
 * Why auto-deploy does not deploy `sha` now (`due`), or null; and how often its auto-deploy timed out before. What
 * makes a failed commit due again is read only for a commit that failed that way.
 */
const waitFor = ({ ports: { sql, cloud }, jobs, now }: Look, sha: string): Effect.Effect<{ wait: string | null; timeouts: number }> =>
  Effect.gen(function* () {
    const wait = due(jobs, sha, now);
    const tried = triedFor(jobs, sha);
    if (!wait || jobs.some((j) => holds(j, now)) || tried?.state.at != "failed") return { wait, timeouts: 0 };
    if (isGateRefusal(tried.state.why) && cloud.aws?.gateUpdatedAt) {
      const updatedAt = yield* Effect.catch(cloud.aws.gateUpdatedAt, () => Effect.succeed(null));
      return { wait: due(jobs, sha, now, updatedAt), timeouts: 0 };
    }
    if (tried.source == "auto-deploy" && isTimeoutFailure(tried.state.why)) {
      const states = yield* Effect.catch(readFailedAutoDeployStates(sql, sha), () => Effect.succeed(null));
      if (states) {
        const timeouts = states.filter((s) => s.at == "failed" && isTimeoutFailure(s.why)).length;
        return { wait: due(jobs, sha, now, null, timeouts), timeouts };
      }
    }
    return { wait, timeouts: 0 };
  });

/** Auto-deploy: the branch's head or the newest release tag (`mode`), when it is due and has its release. */
const autoDeploy = (look: Look, mode: AutoMode): Effect.Effect<string, DeployError | NoTable> =>
  Effect.gen(function* () {
    const { ports, spec, at } = look;
    const target = pickAutoTarget(mode, look.head, look.release, look.latestRelease);
    if ("wait" in target) return `${at}. ${target.wait}`;
    const { wait, timeouts } = yield* waitFor(look, target.sha);
    if (wait) return `${at}. ${wait}`;
    if (target.release == "none") return `${at}. GitHub has no release of ${target.tag ?? "it"} yet: the look waits.`;
    if (target.release == "refused")
      return `${at}. What GitHub's registry has for ${target.tag ?? "it"} is not a release: it is not deployed.`;
    const command = target.tag ? `deploy ${target.tag} (${short(target.sha)})` : `deploy ${target.sha}`;
    // Overlap taking the instance lock (SSM round-trip on AWS) with fetching and verifying the release bundle from GHCR.
    const [opened, fetched] = yield* Effect.all(
      [
        Effect.result(openJob(ports.sql, { kind: "deploy", command, source: "auto-deploy" })),
        Effect.result(fetchRelease(ports.fetch, spec, target.sha)),
      ],
      { concurrency: "unbounded" }
    );
    if (opened._tag == "Failure") return `${at}. ${opened.failure.message}`;
    const job = opened.success;
    const work = Effect.suspend(() => {
      job.commit(target.sha);
      job.line(
        target.tag ? `${at}: auto-deploy deploys release ${target.tag} (${short(target.sha)}).` : `${at}: auto-deploy deploys its release.`
      );
      return fetched._tag == "Failure" ? Effect.fail(fetched.failure) : deployRelease(look, job, target.sha, fetched.success);
    });
    return yield* runJob(at, job, "Its deploy", work, timeouts);
  });

/**
 * One look. The result is one line that says what it did. It never fails: an error is in the line, and on the
 * instance for its ops page when the instance can take it.
 */
export const look = (ports: LookPorts): Effect.Effect<string> =>
  Effect.suspend(() => {
    const { sql, fetch } = ports;
    // The head, commits and latest release as the look knows them now: an error keeps them on the instance. Null until
    // the instance's rows are read.
    let known: { head: string | null; commits: readonly Commit[]; latestRelease: LatestRelease | null } | null = null;
    const body: Effect.Effect<string, DeployError | NoTable> = Effect.gen(function* () {
      const [spec, control] = yield* Effect.all([readSpec(sql), readControl(sql)], { concurrency: "unbounded" });
      if (!spec) return "The instance has no spec: nothing to look at.";
      const before = { commits: control?.commits ?? [], latestRelease: control?.latestRelease ?? null };
      known = { head: control?.head ?? null, ...before };
      if (!ports.mine(spec.target))
        return yield* wrong("The instance's spec names another instance than the one that this deployer is for.");

      const refs = yield* refsAtGitHub(fetch, spec);
      known = { head: refs.head, ...before };
      const mode = control?.autoMode ?? "off";
      const seen = yield* seenAtGitHub(ports, spec, refs, before, mode);
      known = seen;
      const now = yield* Clock.currentTimeMillis;
      const [, jobs] = yield* Effect.all([writeLook(sql, { ...known, error: null }), readLookJobs(sql, now - LEASE_MS)], {
        concurrency: "unbounded",
      });
      const at = `${spec.branch} on ${spec.repo} is at ${short(seen.head)}`;
      const found: Look = { ...seen, ports, spec, jobs: yield* closeQuietJob(ports, jobs, now), now, at };
      return yield* control?.ask ? runAsk(found, control.ask) : autoDeploy(found, mode);
    });
    return body.pipe(
      Effect.catchTag("NoTable", () =>
        Effect.succeed("The instance's database has no tables for its deploys yet: a deploy from a machine brings them.")
      ),
      Effect.catch((e) =>
        known ? writeLook(sql, { ...known, error: e.message }).pipe(Effect.ignore, Effect.as(e.message)) : Effect.succeed(e.message)
      )
    );
  });
