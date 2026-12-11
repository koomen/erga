// Server JSON HttpApi contracts: live page rows (/api/news/rows), admin deploy live view (/admin/deploy/view),
// health report (/api/health), and release manifest (/api/release).
// Browser code imports types only, so none of Effect lands in the browser bundle.

import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api";
import { Audited, STREAM } from "./routes.ts";

/** Encodes `{ status, error }` as wire `{ error }` with HTTP status `status`. */
const messageError = <const S extends number>(status: S) =>
  Schema.Struct({ error: Schema.String }).pipe(
    Schema.decodeTo(
      Schema.Struct({ status: Schema.Literal(status), error: Schema.String }),
      SchemaTransformation.transform({
        decode: (w) => ({ status, ...w }),
        encode: ({ error }) => ({ error }),
      })
    ),
    HttpApiSchema.status(status)
  );

// ------------------------------------------------------------ /api/news/rows

export const LiveRowSchema = Schema.NullOr(
  Schema.Struct({
    html: Schema.String,
    sort: Schema.Union([Schema.Number, Schema.String]),
  })
);
export const NewsRowsResponse = Schema.Struct({
  rows: Schema.Record(Schema.String, LiveRowSchema),
});
export type NewsRowsResponse = typeof NewsRowsResponse.Type;

export const NewsBadViewError = messageError(400);
export const NewsForbiddenError = messageError(403);

export const NewsRowsApi = HttpApi.make("news").add(
  HttpApiGroup.make("live").add(
    HttpApiEndpoint.get("rows", "/api/news/rows", {
      query: { view: Schema.optional(Schema.String), keys: Schema.optional(Schema.String) },
      success: NewsRowsResponse,
      error: [NewsBadViewError, NewsForbiddenError],
    }).annotate(Audited, {
      action: "The rows an open page shows, after they changed",
      domain: "none",
      exempt: STREAM,
    })
  )
);

// ------------------------------------------------------------ /admin/deploy/view

export const DeployViewResponse = Schema.Struct({
  html: Schema.String,
  status: Schema.String,
  token: Schema.NullOr(Schema.String),
});
export type DeployViewResponse = typeof DeployViewResponse.Type;

export const DeployViewApi = HttpApi.make("deployView").add(
  HttpApiGroup.make("admin").add(
    HttpApiEndpoint.get("view", "/admin/deploy/view", {
      query: { tab: Schema.optional(Schema.String), job: Schema.optional(Schema.String) },
      success: DeployViewResponse,
    }).annotate(Audited, {
      action: "Read the same again, for the open page (Deploy)",
      domain: "admin",
      tool: "deploys",
    })
  )
);

// ------------------------------------------------------------ /api/health

export const HealthCheckSchema = Schema.Struct({
  ok: Schema.Boolean,
  ms: Schema.Number,
  error: Schema.optional(Schema.String),
  note: Schema.optional(Schema.String),
});
export type HealthCheck = typeof HealthCheckSchema.Type;

export const HealthReportSchema = Schema.Struct({
  ok: Schema.Boolean,
  version: Schema.NullOr(Schema.String),
  upload: Schema.NullOr(Schema.String),
  checks: Schema.Record(Schema.String, HealthCheckSchema),
});
export type HealthReport = typeof HealthReportSchema.Type;

export const HealthUnhealthy = HealthReportSchema.pipe(HttpApiSchema.status(503));

export const HealthApi = HttpApi.make("health").add(
  HttpApiGroup.make("status").add(
    HttpApiEndpoint.get("check", "/api/health", {
      success: HealthReportSchema,
      error: HealthUnhealthy,
    }).annotate(Audited, {
      action: "The server's own health report",
      domain: "none",
      exempt: "anyone's read of the server's own report: on AWS, the load balancer's and the machine's deploy script's",
    })
  )
);

// ------------------------------------------------------------ /api/release

export const ReleaseResponse = Schema.Struct({
  files: Schema.Record(Schema.String, Schema.String),
  version: Schema.String,
  /** What open pages and this server say to each other (shared/assets.ts, WIRE): another one, and a page must reload soon. */
  wire: Schema.Number,
});
export type ReleaseResponse = typeof ReleaseResponse.Type;

export const ReleaseApi = HttpApi.make("release").add(
  HttpApiGroup.make("build").add(
    HttpApiEndpoint.get("current", "/api/release", {
      success: ReleaseResponse,
    }).annotate(Audited, {
      action: "An open page asks whether its code is still the server's (after a redeploy)",
      domain: "none",
      exempt: "the page's own check, not a person's action",
    })
  )
);
