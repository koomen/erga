// The instance's own record of its deploys, as the server reads it (server/migrations/0001_erga.sql):
// the repository and branch that it tracks (its spec), its deploys and rollbacks (by a
// machine, or by the deployer in the cloud), and the row that the server and the deployer share. The server never
// deploys, and never writes a job. For an admin it writes two things into that row: the auto-deploy switch, and an
// ask (deploy this commit, roll back). The deployer has no address: it reads the row at its next look, within a
// minute. An instance that deploys from a machine has no deployer, and no look.
//
// The other side of these tables is deploy/deployer/ (instance.ts, control.ts), which the server can't import
// (tests/rules/imports.test.ts). tests/unit/server/server-deploys.test.ts runs both sides on one database.
//
// Trap: an ask has the form that control.ts reads, and no other: `deploy <40 hex>` or `rollback`, and who asked in one
// line of 100 characters at most. The deployer refuses a row that it can't read, and then deploys nothing.

import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Sql } from "./model.ts";
import { type Actor, ConfigError, type NotAllowed, type Users } from "./index.ts";

/** How long after its last write a job that did not end still holds the instance's lock (deploy/deployer/instance.ts, LEASE_MS). */
const LEASE_MS = 30 * 60_000;
/** A deployer looks each minute: one whose last look is older than this is not there. */
export const DEPLOYER_MS = 5 * 60_000;
/** How many of the instance's last jobs the server reads. */
const JOBS = 30;
/** The most of a job's log that the server reads: its end. */
const LOG_CHARS = 200_000;

/** A deploy or a rollback of the instance. `phase`: stopped is a job that ended with no result. `from`: where its command came from. */
export interface DeployJob {
  id: number;
  kind: "deploy" | "rollback";
  command: string;
  from: string;
  commit: string | null;
  started: number;
  /** Its last write: its end, when it does not run. */
  ended: number;
  phase: "running" | "ok" | "failed" | "stopped";
  error: string | null;
}

/** A commit of the instance's branch, as the deployer's last look saw it, with GitHub's release of it. */
const Seen = Schema.Struct({
  sha: Schema.String,
  title: Schema.String,
  at: Schema.Finite,
  release: Schema.Literals(["released", "none", "refused"]),
  tag: Schema.optionalKey(Schema.String),
});
export type SeenCommit = typeof Seen.Type;

const Latest = Schema.Struct({
  tag: Schema.String,
  sha: Schema.String,
  release: Schema.Literals(["released", "none", "refused"]),
});
export type LatestRelease = typeof Latest.Type;

/** Auto-deploy mode for an instance with a cloud deployer: off, tagged vX.Y.Z releases only, or every commit. */
export type AutoDeployMode = "off" | "releases" | "commits";

/** What an admin asked the deployer for, and it has not started yet. */
export interface DeployAsk {
  kind: "deploy" | "rollback";
  /** A deploy's commit. */
  sha: string | null;
  by: string;
  at: number;
}

export interface DeployState {
  /** The repository (github.com/<owner>/<name>) and the branch whose commits the instance runs; null: it has no spec yet. */
  tracks: { repo: string; branch: string } | null;
  auto: AutoDeployMode;
  ask: DeployAsk | null;
  /** The deployer's last look at GitHub; null: no deployer looked in the last DEPLOYER_MS. */
  look: { at: number; head: string | null; error: string | null } | null;
  /** When a deployer last looked, however long ago, and what that look said; null: none ever did. */
  looked: { at: number; error: string | null } | null;
  /** The repository's newest semver release tag, as that look saw it. */
  latestRelease: LatestRelease | null;
  /** The branch's last commits, newest first, as that look saw them. */
  commits: readonly SeenCommit[];
  /** Newest first. */
  jobs: DeployJob[];
}

const SHA = /^[0-9a-f]{40}$/;

/** A JSON text as `schema` reads it, or null. */
const read = <A>(schema: Schema.Codec<A>, json: string | null | undefined): A | null =>
  json == null ? null : Option.getOrNull(Schema.decodeUnknownOption(Schema.fromJsonString(schema))(json));

export class Deploys {
  private repoCache: { at: number; value: string | null } | null = null;
  constructor(
    private sql: Sql,
    private users: Users
  ) {}

  /** Whether a deployer in the cloud looks at this instance now. For anyone: it says no more than that. */
  async hasDeployer(now = Date.now()): Promise<boolean> {
    const [row] = await this.sql.all<{ looked: number | null }>("SELECT looked FROM deploy_control WHERE id = 1");
    return row?.looked != null && Number(row.looked) > now - DEPLOYER_MS;
  }

  /** The repository this instance tracks (e.g. "github.com/owner/erga"), or null if none is recorded. Cached for 60 s once present. */
  async repo(now = Date.now()): Promise<string | null> {
    if (this.repoCache && now - this.repoCache.at < 60_000) return this.repoCache.value;
    const [row] = await this.sql.all<{ spec: string }>("SELECT spec FROM deploy_spec WHERE id = 1").catch(() => []);
    const value = read(Schema.Struct({ repo: Schema.String }), row?.spec)?.repo ?? null;
    if (value && Number.isFinite(now)) this.repoCache = { at: now, value };
    return value;
  }

  /** What the instance tracks, its jobs, and what it and its deployer told each other (admins only). */
  state(by: Actor, now = Date.now()): Effect.Effect<DeployState, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      const [[spec], [control], jobs] = yield* Effect.promise(() =>
        Promise.all([
          this.sql.all<{ spec: string }>("SELECT spec FROM deploy_spec WHERE id = 1"),
          this.sql.all<{
            auto: number;
            auto_mode: string | null;
            ask: string | null;
            ask_by: string | null;
            ask_at: number | null;
            looked: number | null;
            head: string | null;
            error: string | null;
            commits: string;
            latest_release: string | null;
          }>("SELECT auto, auto_mode, ask, ask_by, ask_at, looked, head, error, commits, latest_release FROM deploy_control WHERE id = 1"),
          this.sql.all<{
            id: number;
            kind: "deploy" | "rollback";
            command: string;
            source: string;
            sha: string | null;
            started: number;
            alive: number;
            state: string;
          }>("SELECT id, kind, command, source, sha, started, alive, state FROM deploy_jobs ORDER BY id DESC LIMIT ?1", JOBS),
        ])
      );
      const tracks = read(Schema.Struct({ repo: Schema.String, branch: Schema.String }), spec?.spec);
      const there = control?.looked != null && Number(control.looked) > now - DEPLOYER_MS;
      const deploy = control?.ask?.startsWith("deploy ") ? control.ask.slice("deploy ".length) : null;
      const auto: AutoDeployMode = !control?.auto ? "off" : control.auto_mode == "releases" ? "releases" : "commits";
      return {
        tracks: tracks && { repo: tracks.repo, branch: tracks.branch },
        auto,
        ask:
          control?.ask && (deploy || control.ask == "rollback")
            ? { kind: deploy ? "deploy" : "rollback", sha: deploy, by: control.ask_by ?? "", at: Number(control.ask_at ?? 0) }
            : null,
        look: control && there ? { at: Number(control.looked), head: control.head, error: control.error } : null,
        looked: control?.looked != null ? { at: Number(control.looked), error: control.error } : null,
        latestRelease: there ? read(Latest, control?.latest_release) : null,
        commits: (there && read(Schema.Array(Seen), control?.commits)) || [],
        jobs: jobs.map((j) => {
          const alive = Number(j.alive);
          // (As deploy/deployer/instance.ts, holds: a job that runs holds the lock until LEASE_MS after its last write.)
          const phase = j.state == "running" ? (alive > now - LEASE_MS ? "running" : "stopped") : j.state == "done" ? "ok" : "failed";
          return {
            id: Number(j.id),
            kind: j.kind,
            command: j.command,
            from: j.source,
            commit: j.sha,
            started: Number(j.started),
            ended: alive,
            phase,
            error: phase == "failed" ? j.state.replace(/^failed: ?/, "") : null,
          };
        }),
      };
    });
  }

  /** The end of a job's log (admins only); null: no such job. */
  log(by: Actor, id: number): Effect.Effect<string | null, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      const [row] = yield* Effect.promise(() =>
        this.sql.all<{ log: string }>("SELECT substr(log, ?2) AS log FROM deploy_jobs WHERE id = ?1", id, -LOG_CHARS)
      );
      return row ? row.log : null;
    });
  }

  /** Sets auto-deploy (off, releases, or commits): the deployer reads it at its next look (admins only). */
  setAuto(by: Actor, mode: AutoDeployMode): Effect.Effect<void, NotAllowed> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      if (mode == "off") {
        yield* Effect.promise(() =>
          this.sql.run("INSERT INTO deploy_control (id, auto) VALUES (1, 0) ON CONFLICT (id) DO UPDATE SET auto = 0")
        );
        return;
      }
      yield* Effect.promise(() =>
        this.sql.run(
          "INSERT INTO deploy_control (id, auto, auto_mode) VALUES (1, 1, ?1) ON CONFLICT (id) DO UPDATE SET auto = 1, auto_mode = excluded.auto_mode",
          mode
        )
      );
    });
  }

  /**
   * Asks the deployer for a deploy of the commit `sha`, or for a rollback (admins only). It takes the place of an ask
   * that waits. The deployer starts it at its next look, as a job.
   */
  ask(
    by: Actor,
    ask: { kind: "deploy"; sha: string } | { kind: "rollback" },
    now = Date.now()
  ): Effect.Effect<void, NotAllowed | ConfigError> {
    return Effect.gen({ self: this }, function* () {
      yield* this.users.mustAdmin(by);
      if (ask.kind == "deploy" && !SHA.test(ask.sha))
        return yield* new ConfigError({ message: `"${ask.sha}" is not a commit's full name (40 hex characters).` });
      // One line, 100 characters at most: it goes into the job's row as where the job came from.
      const who = `${by.login.toLowerCase()}${by.via ? `, via ${by.via}` : ""}`.replace(/\s+/g, " ").slice(0, 100);
      yield* Effect.promise(() =>
        this.sql.run(
          "INSERT INTO deploy_control (id, ask, ask_by, ask_at) VALUES (1, ?1, ?2, ?3) ON CONFLICT (id) DO UPDATE SET ask = excluded.ask, ask_by = excluded.ask_by, ask_at = excluded.ask_at",
          ask.kind == "deploy" ? `deploy ${ask.sha}` : "rollback",
          who,
          now
        )
      );
    });
  }
}
