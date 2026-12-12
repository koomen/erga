// Specs and answer Schemas for server deploy operations (server/operations/deploys.ts).

import * as Schema from "effect/Schema";
import type { ToolSpec } from "./types.ts";

const DeployJobSchema = Schema.Struct({
  id: Schema.Int,
  kind: Schema.Literals(["deploy", "rollback"]),
  command: Schema.String,
  from: Schema.String,
  commit: Schema.NullOr(Schema.String),
  state: Schema.Literals(["running", "done", "failed", "stopped"]),
  started: Schema.NullOr(Schema.String),
  ended: Schema.optionalKey(Schema.NullOr(Schema.String)),
  error: Schema.optionalKey(Schema.String),
});

const DeployCommitSchema = Schema.Struct({
  commit: Schema.String,
  title: Schema.String,
  at: Schema.NullOr(Schema.String),
  release: Schema.Literals(["released", "none", "refused", "failed"]),
  run: Schema.optionalKey(Schema.String),
  tag: Schema.optionalKey(Schema.String),
  live: Schema.optionalKey(Schema.Literal(true)),
});

export const DEPLOY_TOOL_SPECS = {
  deploys: {
    name: "deploys",
    ui: "Deploy (/admin/deploy): Deploys, Logs and History",
    label: "Read the server's deploys",
    activity: "reading the server's deploys",
    admin: true,
    description:
      "This server's deploys: the commit it runs, its branch's last commits, auto-deploy, its deploys and rollbacks; or one job's log.",
    parameters: Schema.Struct({
      job: Schema.optionalKey(Schema.Int.annotate({ description: "A job's id: that job with its log, instead of the list" })),
    }),
    result: Schema.Union([
      Schema.Struct({ job: DeployJobSchema, log: Schema.String }),
      Schema.Struct({
        runs: Schema.NullOr(Schema.String),
        tracks: Schema.NullOr(Schema.Struct({ repo: Schema.String, branch: Schema.String })),
        deployer: Schema.Union([
          Schema.NullOr(Schema.String),
          Schema.Struct({
            looked: Schema.NullOr(Schema.String),
            head: Schema.NullOr(Schema.String),
            error: Schema.optionalKey(Schema.String),
            blocked: Schema.optionalKey(Schema.String),
          }),
        ]),
        deployerStatus: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
        autoDeploy: Schema.Union([Schema.Literals(["off", "releases", "commits"]), Schema.String]),
        latestRelease: Schema.optionalKey(
          Schema.Struct({ tag: Schema.String, sha: Schema.String, release: Schema.Literals(["released", "none", "refused"]) })
        ),
        asked: Schema.optionalKey(
          Schema.Struct({
            action: Schema.Literals(["deploy", "rollback"]),
            commit: Schema.optionalKey(Schema.String),
            by: Schema.String,
            at: Schema.NullOr(Schema.String),
          })
        ),
        commits: Schema.Array(DeployCommitSchema),
        jobs: Schema.Array(DeployJobSchema),
        note: Schema.String,
      }),
    ]),
  },
  deploy: {
    name: "deploy",
    ui: "Deploy (/admin/deploy): Deploy on a commit's row, Roll back on the live row, and the Auto-deploy setting",
    label: "Deploy the server",
    activity: "asking the deployer",
    admin: true,
    description: "Asks this server's deployer to deploy a commit or to roll back, or sets auto-deploy (off, releases, commits).",
    parameters: Schema.Struct({
      action: Schema.Literals(["deploy", "rollback", "auto"]).annotate({
        description: "deploy (commit), rollback (to the version from before the last deploy), auto (mode: off, releases, or commits)",
      }),
      commit: Schema.optionalKey(
        Schema.String.annotate({
          description:
            "deploy: one of deploys' commits (its name, its first 7+ characters, or a release tag like v0.2.0); default: the head",
        })
      ),
      mode: Schema.optionalKey(
        Schema.Literals(["off", "releases", "commits"]).annotate({
          description: "auto: off, releases (tagged vX.Y.Z releases only), or commits (every commit on the branch)",
        })
      ),
    }),
    result: Schema.Union([
      Schema.Struct({ autoDeploy: Schema.Literals(["off", "releases", "commits"]) }),
      Schema.Struct({ asked: Schema.Literal("rollback"), message: Schema.String }),
      Schema.Struct({ asked: Schema.String, commit: Schema.String, title: Schema.String, message: Schema.String }),
    ]),
  },
} as const satisfies Record<string, ToolSpec>;
