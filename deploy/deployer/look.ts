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
import { type Commit, readControl, startOf, takeAsk, writeLook } from "./control";
import { deploy, type Ports } from "./deploy";
import { commitsAtGitHub, refsAtGitHub } from "./github";
import {
  closeRunningJob,
  holds,
  type Job,
  type JobLog,
  LEASE_MS,
  matchesRelease,
  type NoTable,
  openJob,
  readFailedAutoDeployStates,
  readLookJobs,
  readSpec,
  type Sql,
  staleRunning,
  type Start,
} from "./instance";
import { fetchRelease, releaseState } from "./registry";
import { rollback } from "./rollback";
import type { Spec } from "./spec";
import { type LatestRelease, pickAutoTarget, tagBySha } from "./tags";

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

/** How many commits of the branch a look keeps. */
const COMMITS = 10;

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

/**
 * One look. The result is one line that says what it did. It never fails: an error is in the line, and on the
 * instance for its ops page when the instance can take it.
 */
export const look = (ports: LookPorts): Effect.Effect<string> =>
  Effect.suspend(() => {
    const { sql, fetch } = ports;
    /** The head, commits and latest release as the look knows them now: an error keeps them on the instance. */
    const known = {
      read: false,
      head: null as string | null,
      commits: [] as readonly Commit[],
      latestRelease: null as LatestRelease | null,
    };
    const body: Effect.Effect<string, DeployError | NoTable> = Effect.gen(function* () {
      const [spec, control] = yield* Effect.all([readSpec(sql), readControl(sql)], { concurrency: "unbounded" });
      if (!spec) return "The instance has no spec: nothing to look at.";
      Object.assign(known, {
        read: true,
        head: control?.head ?? null,
        commits: control?.commits ?? [],
        latestRelease: control?.latestRelease ?? null,
      });
      if (!ports.mine(spec.target))
        return yield* wrong("The instance's spec names another instance than the one that this deployer is for.");

      const { head, tags } = yield* refsAtGitHub(fetch, spec);
      known.head = head;
      // The commits: only when the head is not the first of those that the last look wrote. A feed that is behind the
      // head (GitHub makes it a moment later) changes nothing: the next look reads it again.
      const before = known.commits;
      let list: readonly Pick<Commit, "sha" | "title" | "at">[] = before;
      if (before[0]?.sha != head) {
        const feed = yield* commitsAtGitHub(fetch, spec);
        if (feed[0]?.sha == head) list = feed.slice(0, COMMITS);
      }
      // Each commit's release: as the last look found it, but for the head with none yet, and for a new commit.
      const bySha = tagBySha(tags);
      const found = new Map(before.map((c) => [c.sha, c.release]));
      const stateOf = (sha: string, retry: boolean) => {
        const was = found.get(sha);
        return was == null || (was == "none" && retry) ? releaseState(fetch, spec, sha) : Effect.succeed(was);
      };
      // The newest release tag (vX.Y.Z) of the repository, as its refs list it: GitHub is asked nothing more about it.
      const latestTag = tags[0] ?? null;
      const mode = control?.autoMode ?? "off";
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
        const prev = known.latestRelease?.sha == latestTag.sha ? known.latestRelease.release : null;
        const relState = inCommits ?? (prev && prev != "none" ? prev : yield* releaseState(fetch, spec, latestTag.sha));
        latestRelease = { tag: latestTag.tag, sha: latestTag.sha, release: relState };
      }
      known.commits = commits;
      known.latestRelease = latestRelease;
      const at = `${spec.branch} on ${spec.repo} is at ${short(head)}`;
      const now = yield* Clock.currentTimeMillis;
      let [, jobs] = yield* Effect.all([writeLook(sql, { head, commits, latestRelease, error: null }), readLookJobs(sql, now - LEASE_MS)], {
        concurrency: "unbounded",
      });
      // A running job that went quiet after its release already became live on AWS (e.g. its deployer stopped before
      // closing the row) is closed here instead of wedging later looks for the full lease.
      const stale = jobs.find((j) => staleRunning(j, now));
      if (stale && ports.cloud.aws) {
        const live = (yield* Effect.catch(ports.cloud.aws.deployed, () => Effect.succeed([] as string[]))).at(-1);
        if (matchesRelease(stale.sha, live)) {
          yield* closeRunningJob(sql, stale.id, `The deployer closed this job: release ${live} is already running on the machine.`);
          jobs = jobs.map((j) => (j.id == stale.id ? { ...j, state: { at: "done" as const } } : j));
        }
      }

      const finishJob = (
        job: JobLog,
        what: string,
        work: (job: JobLog) => Effect.Effect<void, DeployError | NoTable>,
        autoPriorTimeouts?: number
      ) =>
        Effect.gen(function* () {
          let failed = yield* work(job).pipe(
            Effect.catchCause((cause) => {
              const e = Cause.squash(cause);
              return Effect.fail(
                e instanceof DeployError ? e : wrong(`The deployer stopped: ${e instanceof Error ? e.message : String(e)}`)
              );
            }),
            Effect.match({ onSuccess: () => null, onFailure: (e) => e.message })
          );
          if (failed) {
            if (autoPriorTimeouts != null && isTimeoutFailure(failed) && autoPriorTimeouts + 1 < TIMEOUT_TRIES)
              failed = `${failed} It will try again on the next run.`;
            job.line(failed);
          }
          const gap = yield* Effect.promise(() => job.end(failed ? { at: "failed", why: failed } : { at: "done" }));
          const record = gap ? ` The job's row does not have all of it: ${gap}.` : "";
          return failed ? `${at}. ${what} failed: ${failed}${record}` : `${at}. ${what} is done.${record}`;
        });
      /**
       * One job on the instance: the lock, `work` with the job's log, and the job's end, whatever stopped the work
       * (also a fault of this code). The result: the look's line.
       */
      const inJob = (start: Start, what: string, work: (job: JobLog) => Effect.Effect<void, DeployError | NoTable>) =>
        Effect.gen(function* () {
          // Another job that took the lock a moment before is no error: the next look sees its end.
          const opened = yield* Effect.result(openJob(sql, start));
          if (opened._tag == "Failure") return `${at}. ${opened.failure.message}`;
          return yield* finishJob(opened.success, what, work);
        });
      /** The release of `sha`, fetched, checked and deployed. `onBranch`: deploy()'s port. */
      const deployOf = (job: JobLog, sha: string, onBranch: Ports["onBranch"]) =>
        fetchRelease(fetch, spec, sha).pipe(
          Effect.flatMap((got) => (got ? Effect.succeed(got) : Effect.fail(wrong(`GitHub's registry has no release of ${short(sha)}.`)))),
          Effect.flatMap((got) => deploy(spec, got, { ...ports.cloud, onBranch, log: job.line }))
        );

      const ask = control?.ask;
      if (ask) {
        const runs = jobs.find((j) => holds(j, now));
        if (runs) return `${at}. A job runs on the instance (${runs.command}): the ask of ${ask.by} waits.`;
        return yield* inJob(startOf(ask), `The ${ask.kind} that ${ask.by} asked for`, (job) =>
          Effect.gen(function* () {
            if (!(yield* takeAsk(sql, ask))) return yield* wrong("The ask changed before its job started: nothing is done.");
            // The admin said yes in the app.
            if (ask.kind == "rollback") return void (yield* rollback(spec, { ...ports.cloud, log: job.line, ok: Effect.succeed(true) }));
            job.commit(ask.sha);
            // Only a commit that the look saw, on the branch or as the newest release tag: the instance offers no other
            // (server/operations/deploys.ts).
            if (!commits.some((c) => c.sha == ask.sha) && latestRelease?.sha != ask.sha)
              return yield* wrong(
                `${short(ask.sha)} is not one of the last commits of ${spec.branch} on ${spec.repo}, or its newest release: the deployer deploys only those.`
              );
            yield* deployOf(job, ask.sha, (version) => Effect.succeed(version.length >= 12 && ask.sha.startsWith(version)));
          })
        );
      }

      const target = pickAutoTarget(mode, head, release, latestRelease);
      if ("wait" in target) return `${at}. ${target.wait}`;
      let wait = due(jobs, target.sha, now);
      let priorTimeouts = 0;
      if (wait && !jobs.some((j) => holds(j, now))) {
        const tried = triedFor(jobs, target.sha);
        if (tried?.state.at == "failed" && isGateRefusal(tried.state.why) && ports.cloud.aws?.gateUpdatedAt) {
          const updatedAt = yield* Effect.catch(ports.cloud.aws.gateUpdatedAt, () => Effect.succeed(null));
          wait = due(jobs, target.sha, now, updatedAt);
        } else if (tried?.state.at == "failed" && tried.source == "auto-deploy" && isTimeoutFailure(tried.state.why)) {
          const states = yield* Effect.catch(readFailedAutoDeployStates(sql, target.sha), () => Effect.succeed(null));
          if (states) {
            priorTimeouts = states.filter((s) => s.at == "failed" && isTimeoutFailure(s.why)).length;
            wait = due(jobs, target.sha, now, null, priorTimeouts);
          }
        }
      }
      if (wait) return `${at}. ${wait}`;
      if (target.release == "none") return `${at}. GitHub has no release of ${target.tag ?? "it"} yet: the look waits.`;
      if (target.release == "refused")
        return `${at}. What GitHub's registry has for ${target.tag ?? "it"} is not a release: it is not deployed.`;
      const command = target.tag ? `deploy ${target.tag} (${short(target.sha)})` : `deploy ${target.sha}`;
      // Overlap taking the instance lock (SSM round-trip on AWS) with fetching and verifying the release bundle from GHCR.
      const [opened, fetched] = yield* Effect.all(
        [
          Effect.result(openJob(sql, { kind: "deploy", command, source: "auto-deploy" })),
          Effect.result(fetchRelease(fetch, spec, target.sha)),
        ],
        { concurrency: "unbounded" }
      );
      if (opened._tag == "Failure") return `${at}. ${opened.failure.message}`;
      return yield* finishJob(
        opened.success,
        "Its deploy",
        (job) => {
          job.commit(target.sha);
          job.line(
            target.tag
              ? `${at}: auto-deploy deploys release ${target.tag} (${short(target.sha)}).`
              : `${at}: auto-deploy deploys its release.`
          );
          if (fetched._tag == "Failure") return Effect.fail(fetched.failure);
          if (!fetched.success) return Effect.fail(wrong(`GitHub's registry has no release of ${short(target.sha)}.`));
          // The commit is the head or release tag that GitHub gave a moment before: the release must say that it is that commit.
          return deploy(spec, fetched.success, {
            ...ports.cloud,
            onBranch: (version) => Effect.succeed(version.length >= 12 && target.sha.startsWith(version)),
            log: job.line,
          });
        },
        priorTimeouts
      );
    });
    return body.pipe(
      Effect.catchTag("NoTable", () =>
        Effect.succeed("The instance's database has no tables for its deploys yet: a deploy from a machine brings them.")
      ),
      Effect.catch((e) =>
        known.read
          ? writeLook(sql, { head: known.head, commits: [...known.commits], latestRelease: known.latestRelease, error: e.message }).pipe(
              Effect.ignore,
              Effect.as(e.message)
            )
          : Effect.succeed(e.message)
      )
    );
  });
