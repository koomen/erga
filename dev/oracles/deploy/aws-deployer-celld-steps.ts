// Oracles for deploy/hosts/aws/deployer/{celld,aws,lambda}.ts:
//   - `deploy.aws-deployer.celld-tar` (`celld.ts`): celldProject binding/var/asset/migration mapping, ustar tar header/
//     checksum/padding/prefix-split/length-limit verification, and celldTgz gzip round-trip with -60s mtime.
//   - `deploy.aws-deployer.steps-and-lambda` (`aws.ts`, `lambda.ts`): awsVars, liveParam/gateParam, AWS_STEPS (bucket/
//     machine/health + Unhealthy rollback boundary), awsRestore/awsBack, and lambda env validation + look wiring.
// Imported by dev/oracles/deploy/deploy-aws-deployer.oracle.test.ts.

import { Clock, Duration, Effect } from "effect";
import { DeployError, EACH_MINUTE, Unhealthy } from "../../../deploy/deployer/http.ts";
import type { Release } from "../../../deploy/deployer/release-format.ts";
import type { AwsTarget } from "../../../deploy/deployer/spec.ts";
import {
  AWS_STEPS,
  type AwsApi,
  type AwsRun,
  awsBack,
  awsRestore,
  awsVars,
  CHROME_DEVTOOLS,
  gateParam,
  liveParam,
} from "../../../deploy/hosts/aws/deployer/aws.ts";
import { celldProject, celldTgz, tar } from "../../../deploy/hosts/aws/deployer/celld.ts";
import { lambda } from "../../../deploy/hosts/aws/deployer/lambda.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

function makeInstantClock(start = 1_780_000_000_000) {
  let now = start;
  const nanos = () => BigInt(now) * 1_000_000n;
  const clock: Clock.Clock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: nanos,
    currentTimeNanos: Effect.sync(nanos),
    monotonicTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(nanos),
    sleep: (d) => Effect.sync(() => void (now += Duration.toMillis(d))),
  };
  return { clock };
}

async function errOf<A>(eff: Effect.Effect<A, DeployError>, clock?: Clock.Clock): Promise<DeployError | null> {
  const e = clock ? Effect.provideService(eff, Clock.Clock, clock) : eff;
  return Effect.runPromise(Effect.match(e, { onFailure: (err) => err, onSuccess: () => null }));
}

async function okOf<A>(eff: Effect.Effect<A, DeployError>, clock?: Clock.Clock): Promise<A> {
  return Effect.runPromise(clock ? Effect.provideService(eff, Clock.Clock, clock) : eff);
}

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

// ============================================================================
// Law 3: deploy/hosts/aws/deployer/celld.ts
// ============================================================================

function parseUstar(buf: Uint8Array) {
  const out: {
    path: string;
    prefix: string;
    typeflag: string;
    size: number;
    mtime: number;
    mode: number;
    checksumOk: boolean;
    magic: string;
    data: Uint8Array;
  }[] = [];
  const str = (start: number, len: number) => dec.decode(buf.subarray(start, start + len)).replace(/\0.*$/, "");
  let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b == 0)) break;
    const name = str(off, 100);
    const prefix = str(off + 345, 155);
    const mode = Number.parseInt(str(off + 100, 8), 8);
    const size = Number.parseInt(str(off + 124, 12), 8);
    const mtime = Number.parseInt(str(off + 136, 12), 8);
    const storedSum = Number.parseInt(str(off + 148, 8), 8);
    const typeflag = str(off + 156, 1);
    const magic = dec.decode(buf.subarray(off + 257, off + 265));
    let calc = 0;
    for (let i = 0; i < 512; i++) calc += i >= 148 && i < 156 ? 32 : h[i];
    const data = buf.slice(off + 512, off + 512 + size);
    out.push({
      path: prefix ? `${prefix}/${name}` : name,
      prefix,
      typeflag,
      size,
      mtime,
      mode,
      checksumOk: calc == storedSum,
      magic,
      data,
    });
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

async function runCelldCheck(): Promise<string[]> {
  const bad: string[] = [];
  const eNoCelld = await errOf(celldProject(makeMiniRelease({ celld: undefined }), {}));
  const eNoLarge = await errOf(
    celldProject(makeMiniRelease({ large: [{ path: "/big.wasm", source: "vendor/big.wasm", sha256: "a".repeat(64), size: 10 }] }), {})
  );
  checkEq(
    bad,
    "celldProject-missing-celld-and-large-bytes",
    [eNoCelld?.message.includes("celld/index.js"), eNoLarge?.message.includes("vendor/big.wasm")],
    [true, true]
  );

  const largeBytes = enc.encode("WASM-BYTES");
  const rel = makeMiniRelease({
    large: [{ path: "/big.wasm", source: "vendor/big.wasm", sha256: "a".repeat(64), size: largeBytes.length, bytes: largeBytes }],
  });
  (rel.worker.env as Record<string, unknown>).OTHER = { type: "service", value: "ignored" };
  const files = await okOf(celldProject(rel, { EXTRA: "yes" }));
  const cfg = JSON.parse(dec.decode(files["wrangler.json"])) as Record<string, unknown>;
  checkEq(
    bad,
    "celldProject-wrangler-and-files",
    [
      cfg,
      dec.decode(files["index.js"]),
      dec.decode(files["assets/app.js"]),
      dec.decode(files["assets/big.wasm"]),
      dec.decode(files["migrations/0001_init.sql"]),
    ],
    [
      {
        name: "erga",
        main: "index.js",
        no_bundle: true,
        compatibility_date: "2025-01-01",
        compatibility_flags: ["nodejs_compat"],
        assets: { directory: "assets", binding: "ASSETS", html_handling: "none", not_found_handling: "none", run_worker_first: true },
        durable_objects: { bindings: [{ name: "ROOMS", class_name: "Room" }] },
        migrations: [{ tag: "v1", new_sqlite_classes: ["Room"] }],
        d1_databases: [{ binding: "DB", database_name: "erga", database_id: "erga", migrations_dir: "migrations" }],
        r2_buckets: [{ binding: "FILES", bucket_name: "erga-files" }],
        worker_loaders: [{ binding: "LOADER" }],
        kv_namespaces: [{ binding: "EDGE_CACHE", id: "edge-cache" }],
        triggers: { crons: [EACH_MINUTE] },
        vars: { PLAIN: "from-release", EMPTY_TEXT: "", EXTRA: "yes" },
      },
      "export default {};",
      "console.log(1)",
      "WASM-BYTES",
      "CREATE TABLE t(id INT);",
    ]
  );

  const relCustom = makeMiniRelease({
    worker: {
      name: "erga",
      compatibilityDate: "2025-01-01",
      assets: { htmlHandling: "auto-trailing-slash", notFoundHandling: "single-page-application", runWorkerFirst: false },
      env: {},
    } as never,
  });
  const customCfg = JSON.parse(dec.decode((await okOf(celldProject(relCustom, {})))["wrangler.json"])) as Record<string, unknown>;
  checkEq(
    bad,
    "celldProject-custom-assets",
    [customCfg.compatibility_flags, customCfg.assets, customCfg.migrations],
    [
      [],
      {
        directory: "assets",
        binding: "ASSETS",
        html_handling: "auto-trailing-slash",
        not_found_handling: "single-page-application",
        run_worker_first: false,
      },
      [{ tag: "v1", new_sqlite_classes: [] }],
    ]
  );

  const exact100 = "x".repeat(98);
  const longPath = `assets/${"d".repeat(60)}/${"e".repeat(60)}/file.js`;
  const tarFiles: Record<string, Uint8Array> = {
    "empty.txt": new Uint8Array(0),
    "exact512.bin": new Uint8Array(512).fill(7),
    [exact100]: enc.encode("e100"),
    "over512.bin": new Uint8Array(513).fill(9),
    [longPath]: enc.encode("long-ok"),
  };
  const archive = tar(tarFiles, 1_700_000_000);
  const parsed = parseUstar(archive);
  const trailingZero = archive.subarray(archive.length - 1024).every((b) => b == 0);
  checkEq(
    bad,
    "tar-ustar-entries-padding-and-long-path",
    [
      archive.length % 512,
      trailingZero,
      parsed.map((p) => ({
        path: p.path,
        hasPrefix: p.prefix.length > 0,
        typeflag: p.typeflag,
        size: p.size,
        mtime: p.mtime,
        mode: p.mode,
        checksumOk: p.checksumOk,
        magic: p.magic,
      })),
      dec.decode(parsed[4].data),
    ],
    [
      0,
      true,
      [
        {
          path: "./empty.txt",
          hasPrefix: false,
          typeflag: "0",
          size: 0,
          mtime: 1_700_000_000,
          mode: 0o644,
          checksumOk: true,
          magic: "ustar\x0000",
        },
        {
          path: "./exact512.bin",
          hasPrefix: false,
          typeflag: "0",
          size: 512,
          mtime: 1_700_000_000,
          mode: 0o644,
          checksumOk: true,
          magic: "ustar\x0000",
        },
        {
          path: `./${exact100}`,
          hasPrefix: false,
          typeflag: "0",
          size: 4,
          mtime: 1_700_000_000,
          mode: 0o644,
          checksumOk: true,
          magic: "ustar\x0000",
        },
        {
          path: "./over512.bin",
          hasPrefix: false,
          typeflag: "0",
          size: 513,
          mtime: 1_700_000_000,
          mode: 0o644,
          checksumOk: true,
          magic: "ustar\x0000",
        },
        {
          path: `./${longPath}`,
          hasPrefix: true,
          typeflag: "0",
          size: 7,
          mtime: 1_700_000_000,
          mode: 0o644,
          checksumOk: true,
          magic: "ustar\x0000",
        },
      ],
      "long-ok",
    ]
  );

  let tooLongErr: unknown = null;
  try {
    tar({ ["a".repeat(120)]: enc.encode("x") }, 1_700_000_000);
  } catch (e) {
    tooLongErr = e;
  }
  checkEq(
    bad,
    "tar-too-long-path-throws",
    [tooLongErr instanceof DeployError, (tooLongErr as Error)?.message.includes("too long")],
    [true, true]
  );

  const clock = makeInstantClock(1_780_000_120_999);
  const tgz = await okOf(celldTgz(rel, { EXTRA: "1" }), clock.clock);
  const rawTar = new Uint8Array(await new Response(new Blob([tgz]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
  const tgzEntries = parseUstar(rawTar);
  checkEq(
    bad,
    "celldTgz-gunzip-and-mtime",
    [tgzEntries.length, tgzEntries.every((e) => e.checksumOk && e.mtime == 1_780_000_060), tgzEntries.map((e) => e.path)],
    [5, true, ["./wrangler.json", "./index.js", "./assets/app.js", "./assets/big.wasm", "./migrations/0001_init.sql"]]
  );
  return bad;
}

defineOracle<{ run: true }, { run: true }, null>({
  id: "deploy.aws-deployer.celld-tar",
  owns: ["deploy/hosts/aws/deployer/celld.ts"],
  law: {
    id: "deploy.aws-deployer.celld-tar.law",
    statement:
      "celldProject translates Worker bindings/vars/assets/migrations and rejects missing celld or large bytes; tar produces valid ustar blocks with checksums and prefix splitting; celldTgz gzips with a -60s mtime.",
    authority: "deploy/hosts/aws/deployer/celld.ts",
  },
  histories: { fixed: [{ name: "celld-project-tar-and-tgz", history: { run: true } }] },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (_h, obs) => obs("failures", await runCelldCheck()) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("deploy.aws-deployer.celld-tar.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-bad-tar-checksum",
      law: "deploy.aws-deployer.celld-tar.law",
      difference: /tar-ustar-entries-padding-and-long-path/,
      history: "celld-project-tar-and-tgz",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["tar-ustar-entries-padding-and-long-path: bad sum"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 4: deploy/hosts/aws/deployer/aws.ts + deploy/hosts/aws/deployer/lambda.ts
// ============================================================================

async function runStepsAndLambdaCheck(): Promise<string[]> {
  const bad: string[] = [];
  const target: AwsTarget = {
    kind: "aws",
    account: "123456789012",
    region: "us-east-1",
    stack: "my-stack",
    bucket: "my-bucket",
    machine: "i-123",
    app: "app.example.com",
    pages: { kind: "domain", domain: "pages.example.com" },
    privateAgent: { host: "agent.internal", key: "arn:aws:secretsmanager:us-east-1:123456789012:secret:agent" },
  };
  const varsWithPa = awsVars(target, { FOO: "bar" }, "0123456789ab");
  const { privateAgent: _, ...targetNoPa } = target;
  const varsNoPa = awsVars(targetNoPa, { FOO: "bar" }, "0123456789ab");
  checkEq(
    bad,
    "awsVars-and-params",
    [
      varsWithPa,
      "PRIVATE_AGENT_HOST" in varsNoPa,
      liveParam("my-stack"),
      gateParam("my-stack"),
      liveParam("my-stack").startsWith("/erga/"),
      gateParam("my-stack").startsWith("/erga/"),
    ],
    [
      {
        FOO: "bar",
        ERGA_VERSION: "0123456789ab",
        ERGA_DEPLOY: JSON.stringify({
          aws: {
            account: "123456789012",
            region: "us-east-1",
            stack: "my-stack",
            bucket: "my-bucket",
            machine: "i-123",
            app: "app.example.com",
            pages: { kind: "domain", domain: "pages.example.com" },
            privateAgent: { host: "agent.internal", key: "arn:aws:secretsmanager:us-east-1:123456789012:secret:agent" },
          },
          vars: { FOO: "bar" },
        }),
        PAGES_DOMAIN: "pages.example.com",
        PRIVATE_AGENT_HOST: "agent.internal",
        ERGA_CHROME: `http://${CHROME_DEVTOOLS}`,
      },
      false,
      "/erga-live/my-stack",
      "/erga-gate/my-stack/installed",
      false,
      false,
    ]
  );

  const rel = makeMiniRelease();
  const makeApi = (over: Partial<AwsApi> = {}): AwsApi => ({
    putRelease: () => Effect.succeed(2_500_000),
    deployed: Effect.succeed(["000000000001", "000000000002"]),
    load: (v) => Effect.succeed(`line1\nhealthy ${v}\n`),
    back: Effect.succeed("back ok"),
    setLive: () => Effect.void,
    ...over,
  });

  const run1: AwsRun = { aws: makeApi(), target, settings: {}, release: rel };
  const [sBucket, sMachine, sHealth] = AWS_STEPS;
  const outBucket = await okOf(sBucket.run(run1));
  const outMachine = await okOf(sMachine.run(run1));
  const outHealth = await okOf(sHealth.run(run1));
  checkEq(
    bad,
    "aws-steps-happy-output-and-state",
    [outBucket, outMachine, outHealth, run1.before, run1.loaded, AWS_STEPS.map((s) => s.id)],
    [
      "release 0123456789ab is in the bucket my-bucket (2.5 MB)",
      "i-123: healthy 0123456789ab (it ran 000000000002)",
      "release 0123456789ab, healthy on the machine's own check",
      "000000000002",
      true,
      ["bucket", "machine", "health"],
    ]
  );

  const runFirst: AwsRun = { aws: makeApi({ deployed: Effect.succeed([]) }), target, settings: {}, release: rel };
  const outFirst = await okOf(sMachine.run(runFirst));
  checkEq(bad, "machine-step-first-deploy", [outFirst, runFirst.before === null], ["i-123: healthy 0123456789ab", true]);

  const eBucket = await errOf(
    sBucket.run({
      aws: makeApi({ putRelease: () => Effect.fail(new DeployError({ message: "s3 down" })) }),
      target,
      settings: {},
      release: rel,
    })
  );
  const eLoad = await errOf(
    sMachine.run({
      aws: makeApi({ load: () => Effect.fail(new DeployError({ message: "unhealthy" })) }),
      target,
      settings: {},
      release: rel,
    })
  );
  const eHealth = await errOf(
    sHealth.run({
      aws: makeApi({ setLive: () => Effect.fail(new DeployError({ message: "ssm fail" })) }),
      target,
      settings: {},
      release: rel,
    })
  );
  checkEq(
    bad,
    "steps-unhealthy-boundary",
    [!(eBucket instanceof Unhealthy) && eBucket?.message == "s3 down", eLoad instanceof Unhealthy, eHealth instanceof Unhealthy],
    [true, true, true]
  );

  const backCalls: string[] = [];
  const trackApi = makeApi({
    load: (v) => Effect.sync(() => (backCalls.push(`load:${v}`), `loaded:${v}`)),
    back: Effect.sync(() => (backCalls.push("back"), "went-back")),
  });
  const rSameNotLoaded: AwsRun = { aws: trackApi, target, settings: {}, release: rel, before: rel.version, loaded: false };
  const rSameLoaded: AwsRun = { aws: trackApi, target, settings: {}, release: rel, before: rel.version, loaded: true };
  const rOtherLoaded: AwsRun = { aws: trackApi, target, settings: {}, release: rel, before: "000000000002", loaded: true };
  const rNone: AwsRun = { aws: trackApi, target, settings: {}, release: rel };
  const b1 = await okOf(awsBack(rSameNotLoaded, rel.version));
  const b2 = await okOf(awsBack(rOtherLoaded, "000000000002"));
  checkEq(
    bad,
    "awsRestore-and-awsBack-matrix",
    [awsRestore(rSameNotLoaded), awsRestore(rSameLoaded) === null, awsRestore(rOtherLoaded), awsRestore(rNone) === null, b1, b2, backCalls],
    [rel.version, true, "000000000002", true, "went-back", "loaded:000000000002", ["back", "load:000000000002"]]
  );

  const fullEnv: Record<string, string> = {
    AWS_ACCESS_KEY_ID: "AKIA1",
    AWS_SECRET_ACCESS_KEY: "SEC1",
    AWS_SESSION_TOKEN: "TOK1",
    AWS_REGION: "us-east-1",
    ERGA_STACK: "my-stack",
    ERGA_BUCKET: "my-bucket",
    ERGA_MACHINE: "i-123",
    ERGA_DOCUMENT: "my-doc",
  };
  const required = [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_REGION",
    "ERGA_STACK",
    "ERGA_BUCKET",
    "ERGA_MACHINE",
    "ERGA_DOCUMENT",
  ];
  for (const k of required) {
    const partial = { ...fullEnv };
    delete partial[k];
    let msg = "";
    try {
      await lambda(async () => new Response("", { status: 200 }), partial)();
    } catch (e) {
      msg = (e as Error).message;
    }
    checkEq(bad, `lambda-requires-${k}`, msg.includes(k), true);
  }

  const logged: unknown[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => logged.push(args.join(" "));
  try {
    let step = 0;
    let firstUrl = "";
    let firstSend = null as Record<string, unknown> | null;
    const line = await lambda(async (u, init) => {
      step++;
      if (step == 1) {
        firstUrl = String(u);
        firstSend = JSON.parse(dec.decode(init?.body as Uint8Array)) as Record<string, unknown>;
      }
      if (step % 2 == 1) return new Response(JSON.stringify({ Command: { CommandId: `c${step}` } }), { status: 200 });
      return new Response(JSON.stringify({ Status: "Success", StandardOutputContent: "" }), { status: 200 });
    }, fullEnv)();
    checkEq(
      bad,
      "lambda-runs-look-and-logs-line",
      [typeof line == "string" && line.length > 0, logged[0] == line, firstUrl, firstSend?.DocumentName, firstSend?.InstanceIds],
      [true, true, "https://ssm.us-east-1.amazonaws.com/", "my-doc", ["i-123"]]
    );
  } finally {
    console.log = origLog;
  }
  return bad;
}

defineOracle<{ run: true }, { run: true }, null>({
  id: "deploy.aws-deployer.steps-and-lambda",
  owns: ["deploy/hosts/aws/deployer/aws.ts", "deploy/hosts/aws/deployer/lambda.ts"],
  law: {
    id: "deploy.aws-deployer.steps-and-lambda.law",
    statement:
      "awsVars/liveParam/gateParam isolate deploy state outside /erga/<stack>, AWS_STEPS promote machine/health failures to Unhealthy while keeping bucket failures DeployError, awsRestore/awsBack distinguish healthy vs unhealthy loads, and lambda enforces all 7 required env vars before running look().",
    authority: "deploy/hosts/aws/deployer/aws.ts",
  },
  histories: { fixed: [{ name: "steps-restore-and-lambda", history: { run: true } }] },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (_h, obs) => obs("failures", await runStepsAndLambdaCheck()) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("deploy.aws-deployer.steps-and-lambda.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-bucket-failure-triggering-rollback",
      law: "deploy.aws-deployer.steps-and-lambda.law",
      difference: /steps-unhealthy-boundary/,
      history: "steps-restore-and-lambda",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["steps-unhealthy-boundary: got [false,true,true]"] } : o)),
    },
  ],
  determinism: true,
});
