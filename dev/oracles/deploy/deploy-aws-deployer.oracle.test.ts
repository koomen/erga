// Oracles for deploy/hosts/aws/deployer/* (brand-new module oracle, 5/5 files):
//   1. `deploy.aws-deployer.sigv4-and-api` (`aws-api.ts`): AWS SigV4 differential vs reference model, host/path
//      allowlists, SSM JSON / S3 XML error parsing, schema validation, and secret non-leakage.
//   2. `deploy.aws-deployer.sql-firewall-and-cloud` (`aws-cloud.ts`): PERSON/DEPLOYER SQL firewall against injection/
//      cross-table reads/spec writes, rowsIn 24,000-byte limit, NoTable mapping, gateProblem (D7), cloudAws SSM polling
//      backoff, VERSION guard, and mine() 5-field check.
//   3. `deploy.aws-deployer.celld-tar` (`celld.ts`): celldProject binding/var/asset/migration mapping, ustar tar header/
//      checksum/padding/prefix-split/length-limit verification, and celldTgz gzip round-trip with -60s mtime.
//   4. `deploy.aws-deployer.steps-and-lambda` (`aws.ts`, `lambda.ts`): awsVars, liveParam/gateParam, AWS_STEPS (bucket/
//      machine/health + Unhealthy rollback boundary), awsRestore/awsBack, and lambda env validation + look wiring.

import { Clock, Duration, Effect, Schema } from "effect";
import { Hex } from "effect/encoding";
import { DeployError, type Fetch } from "../../../deploy/deployer/http.ts";
import { NoTable } from "../../../deploy/deployer/instance.ts";
import type { Release } from "../../../deploy/deployer/release-format.ts";
import type { AwsTarget } from "../../../deploy/deployer/spec.ts";
import { Aws, type AwsKeys, AwsRefusal, sign } from "../../../deploy/hosts/aws/deployer/aws-api.ts";
import {
  allowed,
  cloudAws,
  DEPLOYER,
  gateProblem,
  machineSql,
  type Own,
  PERSON,
  rowsIn,
  statementOf,
  VERSION,
} from "../../../deploy/hosts/aws/deployer/aws-cloud.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";
import "./aws-deployer-celld-steps.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

function makeInstantClock(start = 1_780_000_000_000) {
  let now = start;
  const sleeps: number[] = [];
  const nanos = () => BigInt(now) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (d) =>
      Effect.sync(() => {
        const ms = Duration.toMillis(d);
        sleeps.push(ms);
        if (sleeps.length > 30) throw new Error("sleep-loop-cap");
        now += ms;
      }),
  };
  return { clock, sleeps, now: () => now };
}

async function errOf<A, E>(eff: Effect.Effect<A, E>, clock?: Clock.Clock): Promise<E | null> {
  const e = clock ? Effect.provideService(eff, Clock.Clock, clock) : eff;
  return Effect.runPromise(Effect.match(e, { onFailure: (err) => err, onSuccess: () => null }));
}

async function okOf<A, E>(eff: Effect.Effect<A, E>, clock?: Clock.Clock): Promise<A> {
  return Effect.runPromise(clock ? Effect.provideService(eff, Clock.Clock, clock) : eff);
}

// ============================================================================
// Law 1: deploy/hosts/aws/deployer/aws-api.ts
// ============================================================================

const ApiScenarioSchema = Schema.Literals(["sigv4ReferenceAndPath", "ssmAndS3Matrix"]);
type ApiScenario = typeof ApiScenarioSchema.Type;

async function refSha256(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return Hex.encode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

async function refHmac(key: Uint8Array<ArrayBuffer>, msg: string): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}

async function refSigV4(
  req: { method: string; path: string; headers: Record<string, string>; body: Uint8Array<ArrayBuffer> },
  keys: AwsKeys,
  region: string,
  service: string,
  now: number
): Promise<Record<string, string>> {
  const d = new Date(now);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  const day = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const at = `${day}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
  const headers: Record<string, string> = {
    ...req.headers,
    "x-amz-date": at,
    ...(keys.token ? { "x-amz-security-token": keys.token } : {}),
  };
  const entries = Object.entries(headers)
    .map(([k, v]) => [k.toLowerCase(), v.trim().replace(/\s+/g, " ")] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const signedHeaders = entries.map(([k]) => k).join(";");
  const canonical = [req.method, req.path, "", ...entries.map(([k, v]) => `${k}:${v}`), "", signedHeaders, await refSha256(req.body)].join(
    "\n"
  );
  const scope = `${day}/${region}/${service}/aws4_request`;
  const kDate = await refHmac(enc.encode(`AWS4${keys.secret}`), day);
  const kRegion = await refHmac(kDate, region);
  const kService = await refHmac(kRegion, service);
  const kSigning = await refHmac(kService, "aws4_request");
  const sig = Hex.encode(await refHmac(kSigning, `AWS4-HMAC-SHA256\n${at}\n${scope}\n${await refSha256(enc.encode(canonical))}`));
  return { ...headers, Authorization: `AWS4-HMAC-SHA256 Credential=${keys.id}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}` };
}

async function runApiScenario(scenario: ApiScenario): Promise<string[]> {
  const bad: string[] = [];
  const keys: AwsKeys = { id: "AKIAEXAMPLEKEY1234", secret: "SUPER_SECRET_AWS_KEY_VALUE_999", token: "SESSION_TOK_SECRET_888" };
  const keysNoTok: AwsKeys = { id: "AKIAEXAMPLEKEY1234", secret: "SUPER_SECRET_AWS_KEY_VALUE_999" };

  if (scenario == "sigv4ReferenceAndPath") {
    const t = Date.UTC(2026, 11, 9, 14, 5, 7, 123);
    const body = enc.encode('{"Name":"/erga-live/app"}');
    const req1 = {
      method: "POST",
      path: "/",
      headers: { Host: "ssm.us-east-1.amazonaws.com", "X-Custom": "  a   b \t c  " },
      body,
    };
    const got1 = await sign(req1, keys, "us-east-1", "ssm", t);
    const exp1 = await refSigV4(req1, keys, "us-east-1", "ssm", t);
    checkEq(bad, "sigv4-with-token-matches-reference", got1, exp1);

    const req2 = {
      method: "PUT",
      path: "/releases/0123456789ab.tgz",
      headers: { host: "bkt.s3.eu-west-1.amazonaws.com", "x-amz-content-sha256": await refSha256(body) },
      body,
    };
    const got2 = await sign(req2, keysNoTok, "eu-west-1", "s3", t);
    const exp2 = await refSigV4(req2, keysNoTok, "eu-west-1", "s3", t);
    checkEq(bad, "sigv4-without-token-matches-reference", [got2, "x-amz-security-token" in got2], [exp2, false]);

    // Invalid paths rejected before signing
    for (const badPath of ["no-leading-slash", "/a?x=1", "/a b", "/a%20b", ""]) {
      let err: unknown = null;
      try {
        await sign({ ...req2, path: badPath }, keys, "us-east-1", "s3", t);
      } catch (e) {
        err = e;
      }
      checkEq(
        bad,
        `sign-rejects-path-${badPath || "empty"}`,
        [err instanceof DeployError, (err as Error)?.message.includes("not a path")],
        [true, true]
      );
    }
    return bad;
  }

  // ssmAndS3Matrix
  const clock = makeInstantClock(Date.UTC(2026, 11, 9, 12, 0, 0));
  const seen: { url: string; method: string; headers: Record<string, string>; bodyLen: number }[] = [];
  const queue: (() => Response | Promise<Response>)[] = [];
  const fakeFetch: Fetch = async (input, init) => {
    const h = Object.fromEntries(new Headers(init?.headers).entries());
    const b = init?.body as Uint8Array | undefined;
    seen.push({ url: String(input), method: init?.method ?? "GET", headers: h, bodyLen: b?.byteLength ?? 0 });
    return queue.shift()!();
  };
  const noSecretLeak = (label: string, msg: string | undefined) => {
    const leaked = !!msg && (msg.includes(keys.secret) || msg.includes(keys.id) || msg.includes(keys.token!) || msg.includes("Signature="));
    checkEq(bad, `no-secret-leak-${label}`, leaked, false);
  };

  // Host allowlist rejects spoofed region/bucket BEFORE calling fetch
  const badRegionAws = new Aws(keys, "us-east-1.evil.com/x", fakeFetch);
  const eBadHost = await errOf(badRegionAws.ssm("GetParameter", {}, Schema.Struct({}), "read param"), clock.clock);
  checkEq(bad, "bad-region-host-refused", [seen.length, eBadHost?.message.includes("not a host of AWS")], [0, true]);
  noSecretLeak("bad-host", eBadHost?.message);

  const aws = new Aws(keys, "us-east-1", fakeFetch);
  const eBadBucket = await errOf(aws.putObject("BAD_BUCKET", "k", enc.encode("x"), "upload"), clock.clock);
  const eLeadDash = await errOf(aws.putObject("-bad", "k", enc.encode("x"), "upload"), clock.clock);
  const eBadKey = await errOf(aws.putObject("good-bucket", "a?b=1", enc.encode("x"), "upload"), clock.clock);
  checkEq(
    bad,
    "bad-bucket-and-key-refused-before-fetch",
    [
      seen.length,
      eBadBucket?.message.includes("not a host of AWS"),
      eLeadDash?.message.includes("not a host of AWS"),
      eBadKey?.message.includes("not a path") && !eBadKey?.message.includes("Couldn't reach"),
    ],
    [0, true, true, true]
  );

  // SSM happy path + empty body "{}" fallback + no `host` header leaked to fetch
  queue.push(
    () => new Response(JSON.stringify({ ok: "yes" }), { status: 200 }),
    () => new Response("", { status: 200 })
  );
  const res1 = await okOf(aws.ssm("GetParameter", { Name: "/x" }, Schema.Struct({ ok: Schema.String }), "read x"), clock.clock);
  const res2 = await okOf(aws.ssm("PutParameter", { Name: "/x" }, Schema.Struct({}), "write x"), clock.clock);
  checkEq(
    bad,
    "ssm-happy-and-empty-body",
    [
      res1,
      res2,
      seen[0].url,
      seen[0].method,
      seen[0].headers["x-amz-target"],
      seen[0].headers["content-type"],
      "host" in seen[0].headers,
      seen[0].headers.authorization?.includes("/us-east-1/ssm/aws4_request"),
    ],
    [{ ok: "yes" }, {}, "https://ssm.us-east-1.amazonaws.com/", "POST", "AmazonSSM.GetParameter", "application/x-amz-json-1.1", false, true]
  );

  // SSM schema mismatch, JSON refusals (__type#code, message, Message, 300-char slice, non-JSON), text() throw, network Error & non-Error
  const longMsg = "Z".repeat(350);
  queue.push(
    () => new Response(JSON.stringify({ ok: 123 }), { status: 200 }),
    () => new Response(JSON.stringify({ __type: "com.amazonaws.ssm#ParameterNotFound", message: longMsg }), { status: 400 }),
    () => new Response(JSON.stringify({ __type: "AccessDeniedException", Message: "Not allowed" }), { status: 403 }),
    () => new Response("plain error", { status: 502 }),
    () => ({ status: 503, text: () => Promise.reject(new Error("cut")) }) as unknown as Response,
    () => Promise.reject(new Error("ECONNRESET")),
    () => Promise.reject("offline-str")
  );
  const eSchema = await errOf(aws.ssm("GetParameter", {}, Schema.Struct({ ok: Schema.String }), "read x"), clock.clock);
  const ePnf = await errOf(aws.ssm("GetParameter", {}, Schema.Struct({}), "read p"), clock.clock);
  const eDenied = await errOf(aws.ssm("GetParameter", {}, Schema.Struct({}), "read p"), clock.clock);
  const e502 = await errOf(aws.ssm("GetParameter", {}, Schema.Struct({}), "read p"), clock.clock);
  const e503 = await errOf(aws.ssm("GetParameter", {}, Schema.Struct({}), "read p"), clock.clock);
  const eNet = await errOf(aws.ssm("GetParameter", {}, Schema.Struct({}), "read p"), clock.clock);
  const eStr = await errOf(aws.ssm("GetParameter", {}, Schema.Struct({}), "read p"), clock.clock);
  checkEq(
    bad,
    "ssm-error-matrix",
    [
      eSchema?.message.includes("doesn't understand"),
      ePnf instanceof AwsRefusal &&
        ePnf.status == 400 &&
        ePnf.code == "ParameterNotFound" &&
        ePnf.message.includes("(400: ParameterNotFound: ") &&
        !ePnf.message.includes("Z".repeat(301)) &&
        ePnf.message.includes("Z".repeat(300)),
      eDenied instanceof AwsRefusal &&
        eDenied.status == 403 &&
        eDenied.code == "AccessDeniedException" &&
        eDenied.message.includes("Not allowed"),
      e502 instanceof AwsRefusal && e502.status == 502 && e502.code == "" && e502.message.includes("(502)"),
      e503 instanceof AwsRefusal && e503.status == 503 && e503.code == "",
      eNet?.message.includes("ECONNRESET") && !eNet?.message.includes("Error:") && !(eNet instanceof AwsRefusal),
      eStr?.message.includes("offline-str"),
    ],
    [true, true, true, true, true, true, true]
  );
  for (const [lbl, err] of [
    ["schema", eSchema],
    ["pnf", ePnf],
    ["denied", eDenied],
    ["net", eNet],
  ] as const)
    noSecretLeak(lbl, err?.message);

  // S3 putObject: 200 ok + sha256 header, XML <Code> refusal, non-XML refusal
  const payload = enc.encode("tar-gzip-bytes");
  const expectedSha = await refSha256(payload);
  queue.push(
    () => new Response("", { status: 200 }),
    () => new Response("<Error><Code>AccessDenied</Code><Message>Secret details</Message></Error>", { status: 403 }),
    () => new Response("gateway down", { status: 502 })
  );
  await okOf(aws.putObject("my-bucket", "releases/0123456789ab.tgz", payload, "put release"), clock.clock);
  const s3Req = seen.at(-1)!;
  const eS3Xml = await errOf(aws.putObject("my-bucket", "releases/0123456789ab.tgz", payload, "put release"), clock.clock);
  const eS3Raw = await errOf(aws.putObject("my-bucket", "releases/0123456789ab.tgz", payload, "put release"), clock.clock);
  checkEq(
    bad,
    "s3-put-and-xml-refusals",
    [
      s3Req.url,
      s3Req.method,
      s3Req.headers["x-amz-content-sha256"],
      s3Req.headers.authorization?.includes("/us-east-1/s3/aws4_request"),
      eS3Xml instanceof AwsRefusal &&
        eS3Xml.status == 403 &&
        eS3Xml.code == "AccessDenied" &&
        eS3Xml.message.includes("(403: AccessDenied)") &&
        !eS3Xml.message.includes("Secret details"),
      eS3Raw instanceof AwsRefusal && eS3Raw.status == 502 && eS3Raw.code == "",
    ],
    ["https://my-bucket.s3.us-east-1.amazonaws.com/releases/0123456789ab.tgz", "PUT", expectedSha, true, true, true]
  );
  noSecretLeak("s3-xml", eS3Xml?.message);
  return bad;
}

defineOracle<{ scenario: ApiScenario }, { scenario: ApiScenario }, null>({
  id: "deploy.aws-deployer.sigv4-and-api",
  owns: ["deploy/hosts/aws/deployer/aws-api.ts"],
  law: {
    id: "deploy.aws-deployer.sigv4-and-api.law",
    statement:
      "sign() matches AWS SigV4 specification and rejects invalid paths; Aws enforces *.amazonaws.com host allowlist, strips Host before fetch, parses SSM JSON & S3 XML refusals, validates schemas, and never leaks keys or signatures in errors.",
    authority: "deploy/hosts/aws/deployer/aws-api.ts",
  },
  histories: {
    fixed: [
      { name: "sigv4-reference-and-path", history: { scenario: "sigv4ReferenceAndPath" } },
      { name: "ssm-and-s3-matrix", history: { scenario: "ssmAndS3Matrix" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runApiScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("deploy.aws-deployer.sigv4-and-api.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-bad-host-not-refused",
      law: "deploy.aws-deployer.sigv4-and-api.law",
      difference: /bad-region-host-refused/,
      history: "ssm-and-s3-matrix",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["bad-region-host-refused: got [1,false]"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: deploy/hosts/aws/deployer/aws-cloud.ts
// ============================================================================

const CloudScenarioSchema = Schema.Literals(["sqlFirewallRowsAndGate", "cloudAwsPollingAndOps"]);
type CloudScenario = typeof CloudScenarioSchema.Type;

function makeMiniRelease(overrides: Partial<Release> = {}): Release {
  return {
    version: "0123456789ab",
    commit: "a".repeat(40),
    gate: "gatehash1234",
    celld: enc.encode("export default {};"),
    worker: {
      name: "erga",
      compatibilityDate: "2025-01-01",
      compatibilityFlags: ["nodejs_compat"],
      env: {
        ROOMS: { type: "durable-object", exportName: "Room" },
        DB: { type: "d1" },
        FILES: { type: "r2", name: "erga-files" },
        LOADER: { type: "worker-loader" },
        PLAIN: { type: "text", value: "from-release" },
        EMPTY_TEXT: { type: "text" },
      },
      exports: { Room: { type: "durable-object" }, other: { type: "default" } },
    },
    assets: { "/app.js": enc.encode("console.log(1)") },
    migrations: { "0001_init.sql": "CREATE TABLE t(id INT);" },
    ...overrides,
  } as unknown as Release;
}

async function runCloudScenario(scenario: CloudScenario): Promise<string[]> {
  const bad: string[] = [];
  if (scenario == "sqlFirewallRowsAndGate") {
    // 1) SQL firewall: PERSON vs DEPLOYER write permissions + injection/cross-table refusals
    const validBoth = [
      "SELECT id FROM deploy_spec",
      "SELECT id FROM deploy_jobs WHERE id = 1 ORDER BY id LIMIT 5",
      "SELECT (SELECT id FROM deploy_control)",
      "SELECT (SELECT id FROM deploy_jobs), (SELECT id FROM deploy_control)",
      "INSERT INTO deploy_jobs (id, line) VALUES (1, 'ok')",
      "UPDATE deploy_control SET admin = 1 WHERE id = 1",
    ];
    for (const q of validBoth) {
      checkEq(bad, `allowed-both-${q.slice(0, 22)}`, [allowed(q, PERSON), allowed(q, DEPLOYER)], [true, true]);
    }
    const personOnly = ["INSERT INTO deploy_spec (id) VALUES (1)", "UPDATE deploy_spec SET spec = 'x' WHERE id = 1"];
    for (const q of personOnly) {
      checkEq(bad, `person-only-${q.slice(0, 22)}`, [allowed(q, PERSON), allowed(q, DEPLOYER)], [true, false]);
    }
    const blockedAll = [
      "SELECT * FROM users",
      "SELECT * FROM deploy_jobs, users",
      "SELECT * FROM deploy_jobs JOIN users ON 1=1",
      "SELECT * FROM deploy_jobs WHERE id IN (1)",
      "SELECT * FROM deploy_jobs WHERE id iN (1)",
      "SELECT * FROM deploy_jobs; DROP TABLE users",
      "SELECT * FROM deploy_jobs -- comment",
      "SELECT * FROM deploy_jobs /* c */",
      "DELETE FROM deploy_jobs",
      "PRAGMA table_info(users)",
      "SELECT * FROM deploy_jobs UNION SELECT * FROM users",
      "SELECT * FROM deploy_jobs WHERE from_col = 1",
      "INSERT INTO users (id) VALUES (1)",
    ];
    for (const q of blockedAll) {
      checkEq(bad, `blocked-${q.slice(0, 24)}`, [allowed(q, PERSON), allowed(q, DEPLOYER)], [false, false]);
    }

    // 2) statementOf hex-encodes arbitrary dangerous strings, truncates floats, converts null, checks param counts
    const evilStr = "'; DROP TABLE users; -- from join in ?";
    const built = statementOf("UPDATE deploy_jobs SET log = ?, n = ?, err = ? WHERE id = ?", [evilStr, 3.9, null, 7], DEPLOYER);
    const expectedHex = Hex.encode(enc.encode(evilStr));
    checkEq(
      bad,
      "statementOf-hex-trunc-null",
      built,
      `UPDATE deploy_jobs SET log = CAST(X'${expectedHex}' AS TEXT), n = 3, err = NULL WHERE id = 7`
    );
    checkEq(
      bad,
      "statementOf-param-mismatch-and-neg-blocked",
      [
        statementOf("SELECT id FROM deploy_jobs WHERE id = ?", [], DEPLOYER),
        statementOf("SELECT id FROM deploy_jobs WHERE id = ?", [1, 2], DEPLOYER),
        statementOf("SELECT id FROM deploy_jobs WHERE id = ?", [-1], DEPLOYER),
        statementOf("INSERT INTO deploy_spec (id) VALUES (?)", [1], DEPLOYER),
      ],
      [null, null, null, null]
    );

    // 3) rowsIn exact 24,000 boundary + hex token extraction
    const okOut = await okOf(rowsIn("noise erga:48656C6C6F mid erga:574F524C44 " + "x".repeat(23_950)));
    const emptyOut = await okOf(rowsIn("no markers here"));
    const cutErr = await errOf(rowsIn("x".repeat(24_000)));
    checkEq(
      bad,
      "rowsIn-extract-and-24k-limit",
      [okOut, emptyOut, cutErr?.message.includes("longer than Systems Manager")],
      [["erga:48656C6C6F", "erga:574F524C44"], [], true]
    );

    // 4) machineSql blocks disallowed SQL before calling run, maps "no such table" -> NoTable, preserves other errors
    let runCalls = 0;
    const sqlBlocked = machineSql(() => {
      runCalls++;
      return Effect.succeed("erga:41");
    }, DEPLOYER);
    const eDisallowed = await errOf(sqlBlocked("SELECT * FROM users", []));
    const eNoTable = await errOf(
      machineSql(() => Effect.fail(new DeployError({ message: "SQLite: no such table: deploy_jobs" })), DEPLOYER)(
        "SELECT id FROM deploy_jobs",
        []
      )
    );
    const eOther = await errOf(
      machineSql(() => Effect.fail(new DeployError({ message: "permission denied" })), DEPLOYER)("SELECT id FROM deploy_jobs", [])
    );
    const okRows = await okOf(sqlBlocked("SELECT id FROM deploy_jobs WHERE id = ?", [1]));
    checkEq(
      bad,
      "machineSql-guard-and-errors",
      [
        runCalls,
        eDisallowed?.message.includes("not one that the machine may run"),
        eNoTable instanceof NoTable,
        !(eOther instanceof NoTable) && eOther?.message == "permission denied",
        okRows,
      ],
      [1, true, true, true, ["erga:41"]]
    );

    // 5) gateProblem (D7) & VERSION regex
    checkEq(
      bad,
      "gateProblem-matrix",
      [
        gateProblem({ version: "0123456789ab", gate: "g1" }, "g1"),
        gateProblem({ version: "0123456789ab", gate: "g1" }, null)?.includes("has not recorded"),
        gateProblem({ version: "0123456789ab", gate: undefined }, "g1")?.includes("does not say which edge function"),
        gateProblem({ version: "0123456789ab", gate: "g2" }, "g1")?.includes("another edge function"),
        [VERSION.test("0123456789ab"), VERSION.test("0123456789AB"), VERSION.test("0123456789a"), VERSION.test("0123456789abc")],
      ],
      [null, true, true, true, [true, false, false, false]]
    );
    return bad;
  }

  // cloudAwsPollingAndOps
  const clock = makeInstantClock(Date.UTC(2026, 11, 9, 12, 0, 0));
  const own: Own = { stack: "erga-prod", bucket: "erga-bkt", machine: "i-0abc123", document: "erga-doc" };
  const ssmCalls: { op: string; input: Record<string, unknown> }[] = [];
  const s3Puts: { url: string; len: number }[] = [];
  const ssmReplies: (() => Response)[] = [];
  let s3Reply: () => Response = () => new Response("", { status: 200 });

  const fakeFetch: Fetch = async (input, init) => {
    const url = String(input);
    const h = new Headers(init?.headers);
    if (url.includes(".s3.")) {
      s3Puts.push({ url, len: (init?.body as Uint8Array | undefined)?.byteLength ?? 0 });
      return s3Reply();
    }
    const op = (h.get("x-amz-target") ?? "").replace("AmazonSSM.", "");
    const body = JSON.parse(dec.decode(init?.body as Uint8Array)) as Record<string, unknown>;
    ssmCalls.push({ op, input: body });
    return ssmReplies.shift()!();
  };

  const aws = new Aws({ id: "AKIA1", secret: "SEC1" }, "us-east-1", fakeFetch);
  const cloud = cloudAws(aws, own);

  // 1) putRelease rejects bad VERSION and gate mismatch (incl. ParameterNotFound) BEFORE touching S3
  const eBadVer = await errOf(cloud.api.putRelease(makeMiniRelease({ version: "BAD" }), {}), clock.clock);
  ssmReplies.push(() => new Response(JSON.stringify({ __type: "AccessDeniedException" }), { status: 403 }));
  const eGateDenied = await errOf(cloud.api.putRelease(makeMiniRelease(), {}), clock.clock);
  ssmReplies.push(() => new Response(JSON.stringify({ __type: "ParameterNotFound" }), { status: 400 }));
  const eNoGate = await errOf(cloud.api.putRelease(makeMiniRelease(), {}), clock.clock);
  ssmReplies.push(() => new Response(JSON.stringify({ Parameter: { Value: "different-gate" } }), { status: 200 }));
  const eWrongGate = await errOf(cloud.api.putRelease(makeMiniRelease(), {}), clock.clock);
  checkEq(
    bad,
    "putRelease-rejects-version-and-gate-before-s3",
    [
      s3Puts.length,
      eBadVer?.message.includes("12 hex"),
      eGateDenied instanceof AwsRefusal && eGateDenied.message.includes("read which gate setup installed"),
      eNoGate?.message.includes("has not recorded"),
      eWrongGate?.message.includes("another edge function"),
      ssmCalls[0],
    ],
    [0, true, true, true, true, { op: "GetParameter", input: { Name: "/erga-gate/erga-prod/installed" } }]
  );

  // 2) putRelease happy path packs celldTgz and PUTs releases/<version>.tgz
  ssmReplies.push(() => new Response(JSON.stringify({ Parameter: { Value: "gatehash1234" } }), { status: 200 }));
  const size = await okOf(cloud.api.putRelease(makeMiniRelease(), { EXTRA: "1" }), clock.clock);
  checkEq(
    bad,
    "putRelease-uploads-tgz",
    [size > 0 && size == s3Puts[0]?.len, s3Puts[0]?.url],
    [true, "https://erga-bkt.s3.us-east-1.amazonaws.com/releases/0123456789ab.tgz"]
  );

  // 3) deployed() polls through InvocationDoesNotExist + all 4 WAITS states with exact backoff [250,500,1000,2000,3000,3000]
  ssmReplies.push(
    () => new Response(JSON.stringify({ Command: { CommandId: "cmd-1" } }), { status: 200 }),
    () => new Response(JSON.stringify({ __type: "InvocationDoesNotExist" }), { status: 400 }),
    () => new Response(JSON.stringify({ Status: "Pending" }), { status: 200 }),
    () => new Response(JSON.stringify({ Status: "InProgress" }), { status: 200 }),
    () => new Response(JSON.stringify({ Status: "Delayed" }), { status: 200 }),
    () => new Response(JSON.stringify({ Status: "Cancelling" }), { status: 200 }),
    () => new Response(JSON.stringify({ Status: "InProgress" }), { status: 200 }),
    () => new Response(JSON.stringify({ Status: "Success", StandardOutputContent: "000000000001\n\n000000000002\n" }), { status: 200 })
  );
  const deployed = await okOf(cloud.api.deployed, clock.clock);
  const sendCall = ssmCalls.find((c) => c.op == "SendCommand")!;
  const getInvCall = ssmCalls.find((c) => c.op == "GetCommandInvocation")!;
  checkEq(
    bad,
    "deployed-polls-backoff-and-parses-lines",
    [deployed, clock.sleeps, sendCall.input, getInvCall.input],
    [
      ["000000000001", "000000000002"],
      [250, 500, 1000, 1500, 1500, 1500],
      { DocumentName: "erga-doc", InstanceIds: ["i-0abc123"], TimeoutSeconds: 60, Parameters: { action: ["deployed"] } },
      { CommandId: "cmd-1", InstanceId: "i-0abc123" },
    ]
  );

  const eBadLoad = await errOf(cloud.api.load("not-hex"), clock.clock);
  ssmReplies.push(
    () => new Response(JSON.stringify({ Command: { CommandId: "cmd-2" } }), { status: 200 }),
    () => new Response(JSON.stringify({ Status: "Success", StandardOutputContent: "loaded ok" }), { status: 200 }),
    () => new Response(JSON.stringify({ Command: { CommandId: "cmd-3" } }), { status: 200 }),
    () =>
      new Response(JSON.stringify({ Status: "Failed", StandardOutputContent: "l1\nl2\nl3\nl4", StandardErrorContent: "e1\ne2\ne3\ne4" }), {
        status: 200,
      }),
    () => new Response(JSON.stringify({ Command: { CommandId: "cmd-3b" } }), { status: 200 }),
    () => new Response(JSON.stringify({ __type: "AccessDeniedException" }), { status: 403 }),
    () => new Response(JSON.stringify({ Command: { CommandId: "cmd-3c" } }), { status: 200 }),
    () => new Response(JSON.stringify({ Status: "Failed" }), { status: 200 }),
    () => new Response(JSON.stringify({}), { status: 200 }),
    () => new Response(JSON.stringify({ Command: { CommandId: "cmd-4" } }), { status: 200 }),
    () => new Response(JSON.stringify({ Status: "Success", StandardOutputContent: "erga:4F4B" }), { status: 200 })
  );
  const loadOut = await okOf(cloud.api.load("0123456789ab"), clock.clock);
  const backErr = await errOf(cloud.api.back, clock.clock);
  const invDenied = await errOf(cloud.api.back, clock.clock);
  const emptyFail = await errOf(cloud.api.back, clock.clock);
  await okOf(cloud.api.setLive("0123456789ab"), clock.clock);
  const putParamCall = ssmCalls.find((c) => c.op == "PutParameter")!;
  const sqlOk = await okOf(cloud.sql("SELECT id FROM deploy_jobs", []), clock.clock);
  const sqlNoSpecWrite = await errOf(cloud.sql("UPDATE deploy_spec SET id = 1", []), clock.clock);
  const sendActions = ssmCalls.filter((c) => c.op == "SendCommand").map((c) => (c.input.Parameters as { action: string[] }).action[0]);

  const baseTarget: AwsTarget = {
    kind: "aws",
    account: "123456789012",
    region: "us-east-1",
    stack: "erga-prod",
    bucket: "erga-bkt",
    machine: "i-0abc123",
    app: "app.example.com",
    pages: { kind: "domain", domain: "pages.example.com" },
  };
  checkEq(
    bad,
    "load-back-setLive-sql-and-mine",
    [
      eBadLoad?.message.includes("12 hex"),
      loadOut,
      backErr?.message,
      invDenied instanceof AwsRefusal && invDenied.message.includes("read the command's end"),
      emptyFail?.message == "on the machine (Failed): ",
      sendActions,
      putParamCall.input,
      sqlOk,
      sqlNoSpecWrite?.message.includes("not one that the machine may run"),
      [
        cloud.mine(baseTarget),
        cloud.mine({ kind: "cloudflare", account: "a", worker: "w", database: "d", bucket: "b", pages: "p" } as never),
        cloud.mine({ ...baseTarget, region: "us-west-2" }),
        cloud.mine({ ...baseTarget, stack: "other" }),
        cloud.mine({ ...baseTarget, bucket: "other" }),
        cloud.mine({ ...baseTarget, machine: "other" }),
      ],
    ],
    [
      true,
      "loaded ok",
      "on the machine (Failed): l3\nl4\ne1\ne2\ne3\ne4",
      true,
      true,
      ["deployed", "load", "back", "back", "back", "sql"],
      { Name: "/erga-live/erga-prod", Value: "0123456789ab", Type: "String", Overwrite: true },
      ["erga:4F4B"],
      true,
      [true, false, false, false, false, false],
    ]
  );
  return bad;
}

defineOracle<{ scenario: CloudScenario }, { scenario: CloudScenario }, null>({
  id: "deploy.aws-deployer.sql-firewall-and-cloud",
  owns: ["deploy/hosts/aws/deployer/aws-cloud.ts"],
  law: {
    id: "deploy.aws-deployer.sql-firewall-and-cloud.law",
    statement:
      "PERSON/DEPLOYER SQL firewall restricts tables and hex-encodes params, rowsIn rejects >=24000-byte output, gateProblem blocks gate mismatch before S3 upload, cloudAws polls SSM with capped exponential backoff, and mine() checks all 5 target fields.",
    authority: "deploy/hosts/aws/deployer/aws-cloud.ts",
  },
  histories: {
    fixed: [
      { name: "sql-firewall-rows-and-gate", history: { scenario: "sqlFirewallRowsAndGate" } },
      { name: "cloud-aws-polling-and-ops", history: { scenario: "cloudAwsPollingAndOps" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runCloudScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length
      ? violation("deploy.aws-deployer.sql-firewall-and-cloud.law", "failures", f.join("; "), { actual: f, expected: [] })
      : pass;
  },
  calibrations: [
    {
      name: "catches-deployer-writing-deploy-spec",
      law: "deploy.aws-deployer.sql-firewall-and-cloud.law",
      difference: /person-only/,
      history: "sql-firewall-rows-and-gate",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["person-only-INSERT INTO deploy_spec: got [true,true]"] } : o)),
    },
  ],
  determinism: true,
});
