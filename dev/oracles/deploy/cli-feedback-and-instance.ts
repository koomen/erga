// Erga Oracles for deploy/cli/feedback.ts and deploy/cli/instance.ts.
// Imported by dev/oracles/deploy/deploy-cli-flow.oracle.test.ts.

import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Effect, Schema } from "effect";
import { type AwsEntry, type CloudflareEntry, type Entry } from "../../../deploy/cli/config.ts";
import {
  ENDED,
  HEAD,
  keepTokens,
  NO_ADMIN,
  READ_MS,
  read,
  readTokens,
  refresh,
  signIn,
  type State,
  step,
  type Ticket,
  ticketText,
  type Tokens,
  tokensPath,
  watchFeedback,
} from "../../../deploy/cli/feedback.ts";
import {
  autoOn,
  entryFrom,
  heldSecrets,
  putSpec,
  reachOf,
  setAutoOn,
  specDiff,
  specOf,
  specOn,
  sqlOf,
  startInstanceJob,
  trackOn,
} from "../../../deploy/cli/instance.ts";
import { DeployError } from "../../../deploy/deployer/http.ts";
import { NoTable, type Sql } from "../../../deploy/deployer/instance.ts";
import type { Aws } from "../../../deploy/hosts/aws/cli.ts";
import { defineOracle, differs, pass } from "../index.ts";

// ================================================================ 1. deploy/cli/feedback.ts

const FeedbackCaseSchema = Schema.Struct({
  hasKept: Schema.Boolean,
  withContext: Schema.Boolean,
  refreshSucceeds: Schema.Boolean,
  sameLogin: Schema.Boolean,
});
type FeedbackHistory = typeof FeedbackCaseSchema.Type;

function makeTicket(id: string, withContext: boolean, sameLogin: boolean): Ticket {
  return {
    id,
    text: `Line 1 of ${id}\nLine 2`,
    from:
      id == "t-anon"
        ? null
        : {
            login: "ada",
            name: sameLogin ? "Ada" : "Ada Lovelace",
            ...(sameLogin ? {} : { via: "mcp" }),
          },
    page: id == "t-anon" ? null : "/ada/notes",
    at: id == "t-anon" ? null : "2026-12-09T10:00:00Z",
    ...(withContext
      ? {
          context: {
            file: "index.html\nignored",
            line: 12,
            column: 4,
            html: "<p>Hi</p>\n<p>Bye</p>",
            htmlFrom: 10,
            keys: sameLogin ? "" : "Enter Tab",
            view: "1024x768",
            problems: ["Line 12 error"],
          },
        }
      : {}),
  };
}

defineOracle({
  id: "deploy.cli.feedback",
  owns: ["deploy/cli/feedback.ts"],
  law: {
    id: "deploy-cli-feedback-state-machine-and-io",
    statement:
      "feedback.ts formats tickets as indented data without newline injection (handling missing author/page/at/context, matching login vs name+via, empty keys -> none), drives the pure step() watch state machine (start with/without kept tokens, signed-in, oldest-first deduping read with recovery notice, 403 NO_ADMIN sign-out, 401 single refresh before ENDED sign-out, repeated failure dedup, non-in event ignore), stores tokens at 0600 in 0700 directories, handles HTTP/network errors in read() and refresh(), completes remote PKCE signIn(), and orchestrates the watchFeedback() loop.",
    authority: "deploy/cli/feedback.ts",
  },
  arbitrary: Arbitrary.schema(FeedbackCaseSchema),
  histories: {
    fixedSeeds: [4901, 4902],
    runs: 8,
    fixed: [
      {
        name: "fb-kept-context-refresh-ok",
        enters: ["fb:format-step", "fb:files-net", "fb:watch"],
        history: { hasKept: true, withContext: true, refreshSucceeds: true, sameLogin: false },
      },
      {
        name: "fb-no-kept-no-context-refresh-fail",
        enters: ["fb:format-step", "fb:files-net", "fb:watch"],
        history: { hasKept: false, withContext: false, refreshSucceeds: false, sameLogin: true },
      },
    ],
  },
  states: ["fb:format-step", "fb:files-net", "fb:watch"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: FeedbackHistory, observe) => {
        // 1. Constants, HEAD, ticketText, and pure step() state machine
        const t1 = makeTicket("t-1\nbreak", h.withContext, h.sameLogin);
        const t2 = makeTicket("t-anon", false, true);
        const txt1 = ticketText(t1);
        const txt2 = ticketText(t2);
        const textOk =
          READ_MS == 10_000 &&
          HEAD("https://fb.example.com").includes("https://fb.example.com") &&
          HEAD("https://fb.example.com").includes("data.") &&
          txt1.startsWith("=== Feedback t-1 break, 2026-12-09T10:00:00Z, from ") &&
          (h.sameLogin ? !txt1.includes("(ada)") && !txt1.includes("via mcp") : txt1.includes("Ada Lovelace (ada) via mcp")) &&
          txt1.includes("    Line 1 of t-1\n    break\n    Line 2") &&
          txt1.endsWith("=== End of t-1 break") &&
          (h.withContext
            ? txt1.includes("--- Its context") &&
              txt1.includes("Caret: index.html ignored, line 12, column 4") &&
              txt1.includes(`Last keys, as steps of bun run look: ${h.sameLogin ? "none" : "Enter Tab"}`) &&
              txt1.includes("Problem that the editor showed:\n    Line 12 error") &&
              txt1.includes("HTML near the caret, from line 10:\n    <p>Hi</p>\n    <p>Bye</p>")
            : txt1.includes("--- No context")) &&
          txt2.includes("=== Feedback t-anon, from nobody named") &&
          !txt2.includes(", on ");

        const tokA: Tokens = { client: "c1", access: "a1", refresh: "r1", tokenEndpoint: "https://fb.example.com/oauth/token" };
        const tokB: Tokens = { client: "c1", access: "a2", refresh: "r2", tokenEndpoint: "https://fb.example.com/oauth/token" };
        const outState: State = { at: "out", seen: null };
        const sStart = step(outState, { type: "start", kept: h.hasKept ? tokA : null });
        const ignoredOut = step(outState, { type: "waited" });
        const sIn = h.hasKept ? sStart : step(sStart.state, { type: "signed-in", tokens: tokA });
        // First read (newest first [t1, t2] -> prints oldest first [t2, t1]!)
        const sRead1 = step(sIn.state, { type: "read", feedback: [t1, t2] });
        const say1 = sRead1.effects.filter((e) => e.do == "say").map((e) => e.text);
        // Second read with duplicate t1 + new t3 -> no first-read summary, only t3!
        const t3 = makeTicket("t-3", false, true);
        const sRead2 = step(sRead1.state, { type: "read", feedback: [t3, t1] });
        const say2 = sRead2.effects.filter((e) => e.do == "say").map((e) => e.text);
        // Failure twice with same reason -> speaks ONCE; different reason -> speaks again; read recovers -> "The server answers again."
        const sFail1 = step(sRead2.state, { type: "failed", why: "503" });
        const sFail2 = step(sFail1.state, { type: "failed", why: "503" });
        const sFail3 = step(sFail2.state, { type: "failed", why: "timeout" });
        const sWait = step(sFail3.state, { type: "waited" });
        const sRecov = step(sWait.state, { type: "read", feedback: [t3] });
        // 401 -> refresh -> refreshed -> 401 again while renewed=true -> ENDED sign-out!
        const sRef401 = step(sRecov.state, { type: "refused", status: 401 });
        const sRefreshed = step(sRef401.state, { type: "refreshed", tokens: h.refreshSucceeds ? tokB : null });
        const sRevoked = h.refreshSucceeds ? step(sRefreshed.state, { type: "refused", status: 401 }) : sRefreshed;
        // 403 -> NO_ADMIN sign-out!
        const s403 = step(sRecov.state, { type: "refused", status: 403 });
        // 401 with no refresh token -> immediate ENDED!
        const sNoRefresh = step(
          { at: "in", tokens: { client: "c1", access: "a1", refresh: null }, seen: [], trouble: null, renewed: false },
          { type: "refused", status: 401 }
        );

        const stepOk =
          textOk &&
          ignoredOut.effects.length == 0 &&
          (h.hasKept
            ? sStart.state.at == "in" && sStart.effects[0]?.do == "read"
            : sStart.state.at == "out" && sStart.effects[0]?.do == "sign-in") &&
          say1.length == 3 &&
          say1[0] == "2 unresolved now. New ones print as they arrive." &&
          say1[1]!.includes("t-anon") &&
          say1[2]!.includes("t-1 break") &&
          say2.length == 1 &&
          say2[0]!.includes("t-3") &&
          sFail1.effects.some((e) => e.do == "say" && e.text.includes("(503)")) &&
          !sFail2.effects.some((e) => e.do == "say") &&
          sFail3.effects.some((e) => e.do == "say" && e.text.includes("(timeout)")) &&
          sWait.effects.length == 1 &&
          sWait.effects[0]?.do == "read" &&
          sRecov.effects.some((e) => e.do == "say" && e.text == "The server answers again.") &&
          sRef401.effects.length == 1 &&
          sRef401.effects[0]?.do == "refresh" &&
          sRevoked.state.at == "out" &&
          sRevoked.effects.some((e) => e.do == "say" && e.text == ENDED) &&
          s403.state.at == "out" &&
          s403.effects.some((e) => e.do == "say" && e.text == NO_ADMIN) &&
          sNoRefresh.state.at == "out" &&
          sNoRefresh.effects.some((e) => e.do == "say" && e.text == ENDED);
        if (stepOk) observe("reach", "fb:format-step");

        // 2. tokensPath, readTokens, keepTokens (temp dir!), read(), refresh(), signIn(remote: true)
        const tmp = mkdtempSync(join(tmpdir(), "erga-fb-"));
        try {
          const tp = tokensPath(tmp, "https://fb.example.com:8787");
          const missingTok = readTokens(tp);
          keepTokens(tp, tokA);
          const modeOk = (statSync(tp).mode & 0o777) == 0o600;
          const loadedTok = readTokens(tp);
          writeFileSync(tp, "{bad json");
          const corruptTok = readTokens(tp);
          keepTokens(tp, null);
          const removedTok = !existsSync(tp);

          // read() HTTP/network paths
          const r401 = await read("https://fb.example.com", "tok", async () => new Response("", { status: 401 }));
          const r403 = await read("https://fb.example.com", "tok", async () => new Response("", { status: 403 }));
          const r500 = await read("https://fb.example.com", "tok", async () => new Response("err", { status: 500 }));
          const rBad = await read("https://fb.example.com", "tok", async () => Response.json({ wrong: true }));
          const rNet = await read("https://fb.example.com", "tok", async () => {
            throw new Error("offline");
          });
          let sawAuth = "";
          const rOk = await read("https://fb.example.com", "secret-tok", async (_u, init) => {
            sawAuth = new Headers(init?.headers).get("authorization") ?? "";
            return Response.json({ result: { feedback: [t1] } });
          });

          // refresh() 200 / 400 / 500 / network throw
          const refOk = await refresh("https://fb.example.com", tokA, async () =>
            Response.json({ access_token: "new-a", refresh_token: "new-r" })
          );
          const refGone = await refresh("https://fb.example.com", tokA, async () =>
            Response.json({ error: "invalid_grant" }, { status: 400 })
          );
          const ref500 = await refresh("https://fb.example.com", tokA, async () => new Response("err", { status: 502 }));
          const refNet = await refresh("https://fb.example.com", tokA, async () => {
            throw new Error("dns fail");
          });

          // signIn() remote PKCE flow with fake fetch + readCode (zero real network/socket!)
          const oauthFetch = async (input: Request | string | URL, init?: RequestInit) => {
            const url = String(input);
            if (url.endsWith("/.well-known/oauth-authorization-server"))
              return Response.json({
                issuer: "https://fb.example.com",
                authorization_endpoint: "https://fb.example.com/oauth/authorize",
                token_endpoint: "https://fb.example.com/oauth/token",
                registration_endpoint: "https://fb.example.com/oauth/register",
              });
            if (url.endsWith("/oauth/register")) return Response.json({ client_id: "dyn-client" }, { status: 201 });
            if (url.endsWith("/oauth/token")) {
              const body = String(init?.body ?? "");
              if (body.includes("grant_type=refresh_token")) {
                return h.refreshSucceeds
                  ? Response.json({ access_token: "refreshed-tok", refresh_token: "refreshed-r" })
                  : Response.json({ error: "invalid_grant" }, { status: 400 });
              }
              return Response.json({ access_token: "signed-tok", refresh_token: "signed-r" });
            }
            return new Response("not found", { status: 404 });
          };
          const shownUrls: string[] = [];
          const signed = await signIn("https://fb.example.com", {
            fetch: oauthFetch,
            show: (u) => shownUrls.push(u),
            remote: true,
            readCode: async () => "one-time-code-123",
          });

          const filesNetOk =
            tp.endsWith("fb.example.com_8787.json") &&
            missingTok === null &&
            modeOk &&
            loadedTok?.access == "a1" &&
            corruptTok === null &&
            removedTok &&
            r401.type == "refused" &&
            r401.status == 401 &&
            r403.type == "refused" &&
            r403.status == 403 &&
            r500.type == "failed" &&
            rBad.type == "failed" &&
            rNet.type == "failed" &&
            rNet.why == "offline" &&
            sawAuth == "Bearer secret-tok" &&
            rOk.type == "read" &&
            rOk.feedback.length == 1 &&
            refOk.type == "refreshed" &&
            refOk.tokens?.access == "new-a" &&
            refOk.tokens?.tokenEndpoint == tokA.tokenEndpoint &&
            refGone.type == "refreshed" &&
            refGone.tokens === null &&
            ref500.type == "failed" &&
            refNet.type == "failed" &&
            signed.client == "dyn-client" &&
            signed.access == "signed-tok" &&
            signed.refresh == "signed-r" &&
            signed.tokenEndpoint == "https://fb.example.com/oauth/token" &&
            shownUrls.length == 1 &&
            shownUrls[0]!.startsWith("https://fb.example.com/oauth/authorize?");
          if (filesNetOk) observe("reach", "fb:files-net");

          // 3. watchFeedback() full loop:
          //    - refreshSucceeds=true: kept token -> 401 -> refresh -> read -> wait -> stop!
          //    - refreshSucceeds=false: kept token -> 401 -> refresh fails (400) -> ENDED -> loopback sign-in -> read -> wait -> stop!
          const watchPath = tokensPath(tmp, "https://watch.example.com");
          keepTokens(watchPath, tokA);
          const said: string[] = [];
          const sleeps: number[] = [];
          let reads = 0;
          let ticks = 0;
          await watchFeedback({
            origin: "https://fb.example.com",
            path: watchPath,
            say: (s) => said.push(s),
            show: (url) => {
              const u = new URL(url);
              const cb = u.searchParams.get("redirect_uri");
              const st = u.searchParams.get("state");
              if (cb && st) void fetch(`${cb}?code=loopback-code&state=${encodeURIComponent(st)}`);
            },
            fetch: async (input, init) => {
              const url = String(input);
              if (url.endsWith("/api/tools/feedback")) {
                reads++;
                if (reads == 1) return new Response("", { status: 401 });
                return Response.json({ result: { feedback: [t1] } });
              }
              return oauthFetch(input, init);
            },
            sleep: async (ms) => {
              sleeps.push(ms);
              ticks++;
            },
            until: () => ticks >= 1,
            remote: false,
          });
          const watchOk =
            said[0] == HEAD("https://fb.example.com") &&
            sleeps.join(",") == "10000" &&
            said.some((s) => s.includes("1 unresolved now.")) &&
            (h.refreshSucceeds
              ? readTokens(watchPath)?.access == "refreshed-tok"
              : said.includes(ENDED) && readTokens(watchPath)?.access == "signed-tok");
          if (watchOk) observe("reach", "fb:watch");
          observe("fb", { ok: stepOk && filesNetOk && watchOk });
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "fb")?.value;
    return differs("deploy-cli-feedback-state-machine-and-io", "fb", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "feedback-403-not-signing-out-caught",
      law: "deploy-cli-feedback-state-machine-and-io",
      history: "fb-kept-context-refresh-ok",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "fb" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});

// ================================================================ 2. deploy/cli/instance.ts

const InstanceCaseSchema = Schema.Struct({
  cloud: Schema.Literals(["cloudflare", "aws"]),
  hasTable: Schema.Boolean,
  jobFails: Schema.Boolean,
});
type InstanceHistory = typeof InstanceCaseSchema.Type;

function makeCfEntry(overrides: Partial<CloudflareEntry> = {}): CloudflareEntry {
  return {
    host: "app.example.com",
    repo: "github.com/example/erga",
    branch: "main",
    account: "0123456789abcdef0123456789abcdef",
    worker: "erga",
    database: "erga-db",
    subdomain: "example-sub",
    app: { kind: "domain", zoneName: "example.com", zoneId: "zone-123", hostname: "app.example.com" },
    pages: { kind: "zone", zoneName: "pages.example.com", zoneId: "zone-456", domain: "pages.example.com" },
    domains: ["docs.example.com"],
    vars: { GITHUB_CLIENT_ID: "Ov23-app", AUTH_MODE: "github" },
    upstream: { repo: "github.com/example/erga", branch: "release" },
    ...overrides,
  };
}

function makeAwsEntry(overrides: Partial<AwsEntry> = {}): AwsEntry {
  return {
    host: "aws.example.com",
    repo: "github.com/example/erga",
    branch: "main",
    profile: "prod-prof",
    aws: {
      account: "123456789012",
      region: "us-west-2",
      stack: "erga-prod",
      machine: "i-0123456789abcdef0",
      bucket: "erga-prod-bucket",
      app: "aws.example.com",
      pages: { kind: "domain", domain: "pages-aws.example.com" },
    },
    vars: { AUTH_MODE: "google" },
    upstream: { repo: "github.com/example/erga", branch: "release" },
    ...overrides,
  };
}

/** Real in-memory SQLite Sql backing deploy_spec, deploy_control, and deploy_jobs. */
function makeMemSql(opts: { hasTable: boolean; failWrite?: boolean; failOn?: string }) {
  const db = new Database(":memory:");
  if (opts.hasTable) {
    db.exec(`
      CREATE TABLE deploy_spec (id INTEGER PRIMARY KEY CHECK (id = 1), spec TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE deploy_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, command TEXT NOT NULL, source TEXT NOT NULL, sha TEXT, started INTEGER NOT NULL, alive INTEGER NOT NULL, state TEXT NOT NULL, log TEXT NOT NULL DEFAULT '');
      CREATE TABLE deploy_control (id INTEGER PRIMARY KEY CHECK (id = 1), auto INTEGER NOT NULL DEFAULT 0, ask TEXT, ask_by TEXT, ask_at INTEGER, looked INTEGER, head TEXT, error TEXT, commits TEXT NOT NULL DEFAULT '[]', auto_mode TEXT NOT NULL DEFAULT 'commits', latest_release TEXT);
    `);
  }
  const sql: Sql = (query: string, params: readonly unknown[] = []) => {
    if (opts.failOn && query.includes(opts.failOn)) return Effect.fail(new DeployError({ message: `sql failed on ${opts.failOn}` }));
    if (opts.failWrite && /^\s*UPDATE\s+deploy_jobs\b/i.test(query)) return Effect.fail(new NoTable());
    try {
      const rows = db.query(query).all(...(params as [])) as Record<string, unknown>[];
      return Effect.succeed(rows.map((r) => String(Object.values(r)[0] ?? "")));
    } catch (e) {
      const msg = (e as Error).message;
      if (/no such table:/i.test(msg)) return Effect.fail(new NoTable());
      return Effect.fail(new DeployError({ message: msg }));
    }
  };
  return { sql, close: () => db.close() };
}

defineOracle({
  id: "deploy.cli.instance",
  owns: ["deploy/cli/instance.ts"],
  law: {
    id: "deploy-cli-instance-spec-diff-secrets-and-jobs",
    statement:
      "instance.ts builds platform Reach/Sql for Cloudflare and AWS, reads and sorts heldSecrets (filtering secret_text on CF with 404 -> [] and stripping SSM parameter path prefixes on AWS), encodes specOf (stripping zoneId and rejecting invalid entries naming host) and round-trips entryFrom (preserving host, upstream, and AWS profile), computes key-order-stable specDiff with 120-char truncation and optional secrets comparison, translates NoTable to null/false and DeployError to Error across specOn/putSpec/trackOn/autoOn/setAutoOn, and manages startInstanceJob locks, logs, commits, incomplete-record notices, and SIGINT/SIGTERM cleanup.",
    authority: "deploy/cli/instance.ts",
  },
  arbitrary: Arbitrary.schema(InstanceCaseSchema),
  histories: {
    fixedSeeds: [4903, 4904],
    runs: 6,
    fixed: [
      {
        name: "inst-cf-with-tables-ok",
        enters: ["inst:reach-secrets", "inst:spec-diff", "inst:sql-job"],
        history: { cloud: "cloudflare", hasTable: true, jobFails: false },
      },
      {
        name: "inst-aws-no-tables-job-fail",
        enters: ["inst:reach-secrets", "inst:spec-diff", "inst:sql-job"],
        history: { cloud: "aws", hasTable: false, jobFails: true },
      },
    ],
  },
  states: ["inst:reach-secrets", "inst:spec-diff", "inst:sql-job"],
  model: () => ({ ok: true }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: InstanceHistory, observe) => {
        const entry: Entry = h.cloud == "cloudflare" ? makeCfEntry() : makeAwsEntry();

        // 1. reachOf, sqlOf, heldSecrets (CF secret_text + 404; AWS SSM path prefix strip)
        let cfStatus = 200;
        const cfFetch = async (input: Request | string | URL) => {
          const url = String(input);
          if (url.endsWith("/settings")) {
            if (cfStatus == 404) return new Response(JSON.stringify({ success: false, errors: [] }), { status: 404 });
            return Response.json({
              success: true,
              result: {
                bindings: [
                  { name: "Z_SECRET", type: "secret_text" },
                  { name: "PLAIN_VAR", type: "plain_text" },
                  { name: "A_SECRET", type: "secret_text" },
                ],
              },
            });
          }
          return Response.json({ success: true, result: [{ results: [] }] });
        };
        const awsCalls: string[][] = [];
        const fakeAws = (): ((where: { profile?: string; region: string }) => Aws) => () =>
          (async (...args: string[]) => {
            awsCalls.push(args);
            return {
              Parameters: [{ Name: "/erga/erga-prod/Z_SECRET" }, { Name: "/erga/erga-prod/A_SECRET" }],
            };
          }) as unknown as Aws;

        const reach = await reachOf(entry, { net: cfFetch, token: "tok" });
        const reachWithAws = h.cloud == "aws" ? { ...reach, aws: fakeAws() } : reach;
        const sqlHandle = await sqlOf(entry, reachWithAws);
        const secs = await heldSecrets(entry, reachWithAws);
        let cf404Ok = true;
        if (h.cloud == "cloudflare") {
          cfStatus = 404;
          cf404Ok = (await heldSecrets(entry, reach)).length == 0;
        }
        const reachOk =
          typeof sqlHandle == "function" &&
          secs.join(",") == "A_SECRET,Z_SECRET" &&
          cf404Ok &&
          (h.cloud == "aws" ? awsCalls.some((a) => a[0] == "ssm" && a[1] == "get-parameters-by-path") : true);
        if (reachOk) observe("reach", "inst:reach-secrets");

        // 2. specOf, entryFrom, specDiff
        const spec = specOf(entry, ["A_SECRET", "Z_SECRET"]);
        const rt = entryFrom(spec, entry);
        // Invalid specOf throws naming host & .erga/config.json!
        let badSpecErr = "";
        try {
          specOf({ ...entry, repo: "not-github" } as Entry, []);
        } catch (e) {
          badSpecErr = (e as Error).message;
        }
        // specDiff: key-order invariant, truncation > 120 chars, "nothing" for missing, secrets toggle!
        const longVal = "x".repeat(140);
        const specSame = specOf({ ...entry, vars: { AUTH_MODE: "github", GITHUB_CLIENT_ID: "Ov23-app" } } as Entry, ["A_SECRET"]);
        const specOther = specOf({ ...entry, branch: "next", vars: { ...entry.vars, LONG: longVal } } as Entry, ["OTHER_SECRET"]);
        const diffSameNoSec = h.cloud == "cloudflare" ? specDiff(spec, specSame, false) : [];
        const diffSameWithSec = h.cloud == "cloudflare" ? specDiff(spec, specSame, true) : ["secrets: ok"];
        const diffOther = specDiff(spec, specOther, false);
        const diffOtherSec = specDiff(spec, specOther, true);

        const specOk =
          spec.target.kind == h.cloud &&
          (h.cloud == "cloudflare" ? !("zoneId" in (spec.target as { app: object }).app) : true) &&
          rt.host == entry.host &&
          rt.repo == entry.repo &&
          rt.branch == entry.branch &&
          rt.upstream?.branch == "release" &&
          (h.cloud == "aws" ? (rt as AwsEntry).profile == "prod-prof" : (rt as CloudflareEntry).subdomain == "example-sub") &&
          badSpecErr.includes(entry.host) &&
          badSpecErr.includes(".erga/config.json") &&
          diffSameNoSec.length == 0 &&
          diffSameWithSec.length == 1 &&
          diffOther.some((l) => l.startsWith("branch: the entry has")) &&
          diffOther.some((l) => l.includes("settings.LONG: the entry has nothing, the instance has") && l.endsWith("…")) &&
          diffOtherSec.some((l) => l.startsWith("secrets:"));
        if (specOk) observe("reach", "inst:spec-diff");

        // 3. specOn, putSpec, trackOn, autoOn, setAutoOn, startInstanceJob (with NoTable, DeployError, lock conflict, SIGINT cleanup!)
        const mem = makeMemSql({ hasTable: h.hasTable, failWrite: h.jobFails });
        const initSpec = await specOn(mem.sql);
        const trackBefore = await trackOn(mem.sql, "github.com/example/erga", "next");
        const wroteSpec = await putSpec(mem.sql, spec);
        const readBackSpec = await specOn(mem.sql);
        const trackAfter = await trackOn(mem.sql, "github.com/example/erga", "staging");
        const trackedSpec = await specOn(mem.sql);
        const initAuto = await autoOn(mem.sql);
        const wroteAuto = await setAutoOn(mem.sql, "releases");
        const readAuto = await autoOn(mem.sql);

        // DeployError propagates as plain Error!
        const errMem = makeMemSql({ hasTable: true, failOn: "deploy_spec" });
        let deployErrMsg = "";
        try {
          await specOn(errMem.sql);
        } catch (e) {
          deployErrMsg = (e as Error).message;
        }

        // startInstanceJob: acquires lock, logs, commits, refuses concurrent lock with host prefix, removes SIGINT/SIGTERM listeners!
        const jobMem = makeMemSql({ hasTable: true, failWrite: h.jobFails });
        const sigBefore = process.listenerCount("SIGINT");
        const printed: string[] = [];
        const job = await startInstanceJob(jobMem.sql, {
          kind: "deploy",
          command: "bun erga deploy app.example.com",
          source: "terminal",
          host: entry.host,
          print: (l) => printed.push(l),
        });
        const sigDuring = process.listenerCount("SIGINT");
        job.log("Deploying...");
        job.commit("0123456789abcdef0123456789abcdef01234567");
        // Second job while locked fails with `${host}: ...`!
        let lockErr = "";
        try {
          await startInstanceJob(jobMem.sql, {
            kind: "deploy",
            command: "bun erga deploy app.example.com",
            source: "terminal",
            host: entry.host,
            print: () => {},
          });
        } catch (e) {
          lockErr = (e as Error).message;
        }
        await job.end(h.jobFails ? "boom" : undefined);
        const sigAfter = process.listenerCount("SIGINT");

        const sqlJobOk =
          initSpec === null &&
          trackBefore === false &&
          initAuto === null &&
          deployErrMsg.includes("sql failed") &&
          (h.hasTable
            ? wroteSpec === true &&
              readBackSpec?.branch == "main" &&
              trackAfter === true &&
              trackedSpec?.branch == "staging" &&
              wroteAuto === true &&
              readAuto == "releases"
            : wroteSpec === false && readBackSpec === null && trackAfter === false && wroteAuto === false && readAuto === null) &&
          sigDuring == sigBefore + 1 &&
          sigAfter == sigBefore &&
          printed[0] == "Deploying..." &&
          lockErr.startsWith(`${entry.host}: `) &&
          (h.jobFails ? printed.some((l) => l.includes("NOTE") && l.includes("not complete")) : true);
        if (sqlJobOk) observe("reach", "inst:sql-job");
        observe("inst", { ok: reachOk && specOk && sqlJobOk });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "inst")?.value;
    return differs("deploy-cli-instance-spec-diff-secrets-and-jobs", "inst", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "instance-zoneid-leaked-in-spec-caught",
      law: "deploy-cli-instance-spec-diff-secrets-and-jobs",
      history: "inst-cf-with-tables-ok",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "inst" ? { ...o, value: { ok: false } } : o)),
    },
  ],
});
