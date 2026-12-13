// The server's own deploys (the Deploy page, /admin/deploy): what it runs, the last commits of the branch that it tracks,
// and its deploys and rollbacks (read); and an ask to its deployer: deploy a commit, roll back, or turn auto-deploy on
// or off. The server deploys nothing itself. A deployer in the instance's own cloud account does (deploy/deployer/),
// and it has no address: an ask goes into the instance's database (server/directory/deploys.ts), and the deployer
// starts it at its next look, within a minute. An instance with no deployer deploys from a machine (`bun erga
// deploy`): then the ask refuses, and the read says why. A deployer that can't deploy now (it holds no token, or it
// does not look) takes no ask either: the operation refuses as the page's controls are off, with the same words
// (shared/deployer.ts).

import * as Effect from "effect/Effect";
import { DEPLOY_TOOL_SPECS, type ToolResult } from "../../contracts/tools/index.ts";
import { blocked, deployerOf, status } from "../../shared/deployer.ts";
import { checksUrl, githubRepo, RELEASE_FAILED, releaseFailed } from "../../shared/release-run.ts";
import { deployerNow, machineAuto } from "../admin/index.ts";
import type { ConfigError, DeployJob, DeployState, NotAllowed } from "../directory/index.ts";
import { type Args, byContract, type Caller, iso, OperationError, said } from "./operation.ts";

/** The server's host, as its messages name it. */
const hostOf = (caller: Caller) => (caller.origin ? new URL(caller.origin).host : "this server");

const jobOf = (j: DeployJob) => ({
  id: j.id,
  kind: j.kind,
  command: j.command,
  from: j.from,
  commit: j.commit,
  state: j.phase == "ok" ? ("done" as const) : j.phase,
  started: iso(j.started),
  ...(j.phase == "running" ? {} : { ended: iso(j.ended) }),
  ...(j.error ? { error: j.error } : {}),
});

/** The job that runs now, if one does. */
const running = (s: DeployState) => s.jobs.find((j) => j.phase == "running");

export const DEPLOY_OPERATIONS = byContract([
  {
    ...DEPLOY_TOOL_SPECS.deploys,
    run: Effect.fnUntraced(function* (args: Args, caller: Caller): Effect.fn.Return<ToolResult<"deploys">, OperationError | NotAllowed> {
      const { dir, who } = caller;
      const state = yield* dir.deploys.state(who);
      if (args.job != null) {
        const job = state.jobs.find((j) => j.id == args.job);
        const log = job ? yield* dir.deploys.log(who, job.id) : null;
        if (!job || log == null)
          return yield* new OperationError({ message: `There's no job ${said(args.job)}: deploys lists them.`, status: 404 });
        return { job: jobOf(job), log };
      }
      const runs = caller.platform?.deploy.version ?? null;
      const deployer = yield* Effect.promise(() => deployerNow(caller.platform, !!state.look));
      const { at } = deployer;
      const why = blocked(at, hostOf(caller));
      const looked = { looked: state.looked?.at ?? null, error: state.looked?.error ?? null };
      const github = state.tracks ? githubRepo(state.tracks.repo) : null;
      return {
        runs,
        tracks: state.tracks,
        deployer: state.look
          ? {
              looked: iso(state.look.at),
              head: state.look.head,
              ...(state.look.error ? { error: state.look.error } : {}),
              ...(why ? { blocked: why } : {}),
            }
          : why,
        // The deployer's status, in the Deploy page's words: its state, its last look, its own code, its last update of it.
        ...(deployer.at == "none"
          ? {}
          : { deployerStatus: Object.fromEntries(status(deployer, { ...looked, runs, now: Date.now() }).map((l) => [l.key, l.text])) }),
        // With no deployer the switch is nobody's: auto-deploy is a machine's, and the read says what the server knows of it.
        autoDeploy: at == "none" ? machineAuto(state.jobs, Date.now()) : state.auto,
        ...(state.latestRelease ? { latestRelease: state.latestRelease } : {}),
        ...(state.ask
          ? {
              asked: {
                action: state.ask.kind,
                ...(state.ask.sha ? { commit: state.ask.sha } : {}),
                by: state.ask.by,
                at: iso(state.ask.at),
              },
            }
          : {}),
        commits: state.commits.map((c) => ({
          commit: c.sha,
          title: c.title,
          at: iso(c.at),
          release: releaseFailed(c, Date.now()) ? "failed" : c.release,
          ...(c.release == "none" && github ? { run: checksUrl(github, c.sha) } : {}),
          ...(c.tag ? { tag: c.tag } : {}),
          ...(runs && c.sha.startsWith(runs) ? { live: true } : {}),
        })),
        jobs: state.jobs.map(jobOf),
        note: "commits: the last ones of the branch, newest first, as the deployer saw them at its last look. release: released (deploy takes it), none (GitHub has no release of it yet), failed (none an hour after the commit: its build failed on GitHub, and auto-deploy waits for a commit with a release) or refused. run: where GitHub shows the run of a commit with no release. autoDeploy: off, releases (tagged vX.Y.Z releases only) or commits (every commit): the saved mode. deployer.blocked: why the deployer deploys nothing now, and takes no ask. deployerStatus: its state, its last look, the release that its own code is of (code), and how its last update of that code went (update). An ask starts within a minute, as a job.",
      };
    }),
  },
  {
    ...DEPLOY_TOOL_SPECS.deploy,
    // (Whether the deployer holds its token is asked when an ask runs, not for each list of the tools.)
    off: async (caller) =>
      (await caller.dir.deploys.hasDeployer())
        ? null
        : blocked(
            deployerOf(false, caller.platform?.deploy.deployer ? { ok: true, ready: true, head: null, version: "", renewed: null } : null)
              .at,
            hostOf(caller)
          ),
    beforeAsk: Effect.fnUntraced(function* (args: Args, caller: Caller): Effect.fn.Return<Args, OperationError> {
      if (args.action === "auto" && !args.mode)
        return yield* new OperationError({ message: "auto needs mode: off, releases or commits.", status: 400 });
      const why = blocked((yield* Effect.promise(() => deployerNow(caller.platform, true))).at, hostOf(caller));
      if (why) return yield* new OperationError({ message: why, status: 409 });
      return args;
    }),
    asks: (args) =>
      args.action == "auto"
        ? args.mode == "off"
          ? "Turn auto-deploy off for this server"
          : args.mode == "releases"
            ? "Set auto-deploy to releases only for this server"
            : "Set auto-deploy to every commit for this server"
        : args.action == "rollback"
          ? "Roll this server back to the version from before its last deploy"
          : `Deploy ${args.commit ? `the commit ${said(args.commit)}` : "the head of its branch"} to this server`,
    run: Effect.fnUntraced(function* (
      args: Args,
      caller: Caller
    ): Effect.fn.Return<ToolResult<"deploy">, OperationError | NotAllowed | ConfigError> {
      const { dir, who } = caller;
      if (args.action !== "deploy" && args.action !== "rollback" && args.action !== "auto")
        return yield* new OperationError({ message: "action: deploy, rollback or auto.", status: 400 });
      const why = blocked((yield* Effect.promise(() => deployerNow(caller.platform, true))).at, hostOf(caller));
      if (why) return yield* new OperationError({ message: why, status: 409 });
      if (args.action == "auto") {
        const mode = args.mode;
        if (mode !== "off" && mode !== "releases" && mode !== "commits")
          return yield* new OperationError({ message: "auto needs mode: off, releases or commits.", status: 400 });
        yield* dir.deploys.setAuto(who, mode);
        return { autoDeploy: mode };
      }
      const state = yield* dir.deploys.state(who);
      const no = (message: string, status = 409) => new OperationError({ message, status });
      const job = running(state);
      if (job) return yield* no(`Another job runs: ${job.command} (from ${job.from}). Wait for it to end.`);
      const soon = "The deployer starts it at its next look, within a minute, as a job: deploys shows it.";
      if (args.action == "rollback") {
        yield* dir.deploys.ask(who, { kind: "rollback" });
        return { asked: "rollback", message: soon };
      }
      const branch = state.tracks?.branch ?? "its branch";
      const raw = typeof args.commit == "string" ? args.commit.trim() : "";
      const byTag = /^v\d+\.\d+\.\d+$/.test(raw);
      const wanted = byTag ? raw : raw.toLowerCase();
      if (wanted && !byTag && !/^[0-9a-f]{7,40}$/.test(wanted))
        return yield* no(`"${said(args.commit)}" is not a commit's name: deploys lists the commits.`, 400);
      const latest = state.latestRelease;
      const fromLatest =
        latest && ((byTag && latest.tag == wanted) || (!byTag && wanted && latest.sha.startsWith(wanted)))
          ? { sha: latest.sha, title: latest.tag, release: latest.release }
          : null;
      const found = wanted ? state.commits.filter((c) => (byTag ? c.tag == wanted : c.sha.startsWith(wanted))) : state.commits.slice(0, 1);
      const commit = found.length == 1 ? found[0] : found.length == 0 ? fromLatest : null;
      if (!commit)
        return yield* no(
          state.commits.length
            ? `${wanted} is not one of the last ${state.commits.length} commits of ${branch}: deploys lists them. An older one deploys from a machine.`
            : `The deployer has not seen the commits of ${branch} yet${state.look?.error ? `: ${state.look.error}` : "."}`,
          404
        );
      const short = commit.sha.slice(0, 12);
      const runs = caller.platform?.deploy.version;
      if (runs && commit.sha.startsWith(runs)) return yield* no(`${hostOf(caller)} runs ${short} already.`);
      if ("at" in commit && releaseFailed(commit, Date.now())) return yield* no(RELEASE_FAILED.replace("this commit", short));
      if (commit.release == "none") return yield* no(`GitHub has no release of ${short} yet: its build runs.`);
      if (commit.release == "refused")
        return yield* no(`GitHub's release of ${short} is not one release of Erga's: the deployer refuses it.`);
      yield* dir.deploys.ask(who, { kind: "deploy", sha: commit.sha });
      return { asked: `deploy ${short}`, commit: commit.sha, title: commit.title, message: soon };
    }),
  },
]);
