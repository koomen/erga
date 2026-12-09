// Oracles for deploy/verify/record.ts and deploy/verify/run.ts (verify record checks,
// settings matrix, SSO config, cookie jar + signIn flow, command runner, retry loop, and route discovery).
// Imported by dev/oracles/deploy/deploy-verify-safe.oracle.test.ts.

import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Arbitrary, Effect, Schema } from "effect";
import { CHUNK, NoTable, type Sql } from "../../../deploy/deployer/instance.ts";
import { DeployError } from "../../../deploy/deployer/http.ts";
import type { Spec } from "../../../deploy/deployer/spec.ts";
import { recordChecks } from "../../../deploy/verify/record.ts";
import {
  adaSql,
  ask,
  awsHost,
  CLIENT,
  cookiesFor,
  type Jar,
  passes,
  Report,
  resultsFile,
  type Run,
  routes,
  secret,
  settingsOf,
  sh,
  signIn,
  ssoSetting,
  until,
} from "../../../deploy/verify/run.ts";
import { defineOracle, differs, pass } from "../index.ts";

// ================================================================ 1. deploy/verify/record.ts

const RecordCaseSchema = Schema.Literals([
  "happy",
  "spec-write-err",
  "spec-mismatch",
  "no-jobs-table",
  "second-unlocked",
  "second-wrong-err",
  "end-lacks",
  "bad-row-sha",
  "bad-row-state",
  "bad-row-size",
  "truncated-log",
  "open-throws",
]);
type RecordCase = typeof RecordCaseSchema.Type;

const RecordHistorySchema = Schema.Struct({
  mode: RecordCaseSchema,
  through: Schema.Literals(["Cloudflare D1", "AWS Systems Manager"]),
  targetKind: Schema.Literals(["cloudflare", "aws"]),
});
type RecordHistory = typeof RecordHistorySchema.Type;

function makeSpec(kind: "cloudflare" | "aws"): Spec {
  if (kind == "cloudflare") {
    return {
      repo: "github.com/example/erga",
      branch: "main",
      target: {
        kind: "cloudflare",
        account: "a".repeat(32),
        worker: "erga-verify-1",
        database: "erga-verify-1",
        app: { kind: "domain", zoneName: "verify-shell.example", hostname: "s1.verify-shell.example" },
        pages: { kind: "zone", zoneName: "verify-pages.example", domain: "c1.verify-pages.example" },
      },
      settings: { A: "1", B: "2" },
      secrets: ["SESSION_SECRET"],
    };
  }
  return {
    repo: "github.com/example/erga",
    branch: "main",
    target: {
      kind: "aws",
      account: "123456789012",
      region: "us-east-1",
      stack: "erga-verify-5",
      bucket: "erga-verify-5-bucket",
      machine: "i-0123456789abcdef0",
      app: "erga-verify-5.verify-shell.example",
      pages: { kind: "domain", domain: "verify-pages.example" },
    },
    settings: { A: "1" },
    secrets: ["SESSION_SECRET", "SECRETS_KEY"],
  };
}

function makeSqliteDb(): Database {
  const db = new Database(":memory:");
  db.run(`
    CREATE TABLE deploy_spec (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      spec TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE TABLE deploy_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      command TEXT NOT NULL,
      source TEXT NOT NULL,
      sha TEXT,
      started INTEGER NOT NULL,
      alive INTEGER NOT NULL,
      state TEXT NOT NULL,
      log TEXT NOT NULL DEFAULT ''
    );
  `);
  return db;
}

function makeSqlAdapter(db: Database, mode: RecordCase, inserts: (readonly (string | number | null)[])[]): Sql {
  let jobInserts = 0;
  let logReads = 0;
  return (sqlText, params) => {
    const query = sqlText.trim();
    if (mode == "spec-write-err" && query.includes("deploy_spec")) {
      return Effect.fail(new DeployError({ message: "d1 spec down" }));
    }
    if (mode == "no-jobs-table" && query.includes("deploy_jobs")) {
      return Effect.fail(new NoTable());
    }
    if (mode == "open-throws" && query.includes("INSERT INTO deploy_jobs")) {
      return Effect.fail(new DeployError({ message: "db lock boom" }));
    }
    if (query.includes("INSERT INTO deploy_jobs")) {
      inserts.push(params);
      jobInserts++;
      if (jobInserts == 2 && mode == "second-unlocked") {
        const hex = Buffer.from(JSON.stringify({ id: 999 }))
          .toString("hex")
          .toUpperCase();
        return Effect.succeed([`erga:${hex}`]);
      }
      if (jobInserts == 2 && mode == "second-wrong-err") {
        return Effect.fail(new DeployError({ message: "network hiccup" }));
      }
    }
    if (mode == "end-lacks" && query.startsWith("UPDATE deploy_jobs")) {
      return Effect.fail(new NoTable());
    }
    return Effect.try({
      try: () => {
        const rows = db.query(query).all(...(params as (string | number | null)[])) as Record<string, unknown>[];
        if (mode == "spec-mismatch" && query.includes("FROM deploy_spec")) {
          const wrong = { ...makeSpec("aws"), settings: { CHANGED: "yes" } };
          const hex = Buffer.from(JSON.stringify(wrong)).toString("hex").toUpperCase();
          return [`erga:${hex}`];
        }
        if (
          (mode == "bad-row-sha" || mode == "bad-row-state" || mode == "bad-row-size") &&
          query.includes("FROM deploy_jobs") &&
          !query.includes("substr(CAST(log")
        ) {
          return rows.map((r) => {
            const raw = String(Object.values(r)[0] ?? "");
            const obj = JSON.parse(Buffer.from(raw.slice(5), "hex").toString("utf8")) as Record<string, unknown>;
            if (mode == "bad-row-sha") obj.sha = "1".repeat(40);
            if (mode == "bad-row-state") obj.state = "running";
            if (mode == "bad-row-size") obj.size = 1;
            return `erga:${Buffer.from(JSON.stringify(obj)).toString("hex").toUpperCase()}`;
          });
        }
        if (mode == "truncated-log" && query.includes("substr(CAST(log")) {
          logReads++;
          if (logReads >= 2) return ["erga:"];
        }
        return rows.map((r) => String(Object.values(r)[0] ?? ""));
      },
      catch: (e) => new DeployError({ message: e instanceof Error ? e.message : String(e) }),
    });
  };
}

function withMutedLog<T>(fn: () => Promise<T>): Promise<{ value: T; logs: string[] }> {
  const logs: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  return fn()
    .then((value) => ({ value, logs }))
    .finally(() => {
      console.log = orig;
    });
}

defineOracle({
  id: "deploy.verify.record",
  owns: ["deploy/verify/record.ts"],
  law: {
    id: "verify-record-checks",
    statement:
      "recordChecks verifies spec write/read roundtrip, single-job lock exclusion, sha/state persistence, and multi-chunk UTF-8/shell-metacharacter log fidelity through Sql, reporting precise pass/fail rows.",
    authority: "deploy/verify/record.ts",
  },
  arbitrary: Arbitrary.schema(RecordHistorySchema),
  histories: {
    fixedSeeds: [3201, 3202],
    runs: 20,
    fixed: [
      {
        name: "record-happy-cf",
        enters: ["record:both-pass"],
        history: { mode: "happy", through: "Cloudflare D1", targetKind: "cloudflare" },
      },
      {
        name: "record-happy-aws",
        enters: ["record:both-pass"],
        history: { mode: "happy", through: "AWS Systems Manager", targetKind: "aws" },
      },
      {
        name: "record-spec-err",
        enters: ["record:spec-fail"],
        history: { mode: "spec-write-err", through: "Cloudflare D1", targetKind: "cloudflare" },
      },
      {
        name: "record-spec-mismatch",
        enters: ["record:spec-fail"],
        history: { mode: "spec-mismatch", through: "Cloudflare D1", targetKind: "cloudflare" },
      },
      {
        name: "record-no-table",
        enters: ["record:job-fail"],
        history: { mode: "no-jobs-table", through: "Cloudflare D1", targetKind: "cloudflare" },
      },
      {
        name: "record-second-unlocked",
        enters: ["record:job-fail"],
        history: { mode: "second-unlocked", through: "AWS Systems Manager", targetKind: "aws" },
      },
      {
        name: "record-second-wrong-err",
        enters: ["record:job-fail"],
        history: { mode: "second-wrong-err", through: "Cloudflare D1", targetKind: "cloudflare" },
      },
      {
        name: "record-end-lacks",
        enters: ["record:job-fail"],
        history: { mode: "end-lacks", through: "Cloudflare D1", targetKind: "cloudflare" },
      },
      {
        name: "record-bad-sha",
        enters: ["record:job-fail"],
        history: { mode: "bad-row-sha", through: "Cloudflare D1", targetKind: "cloudflare" },
      },
      {
        name: "record-bad-state",
        enters: ["record:job-fail"],
        history: { mode: "bad-row-state", through: "Cloudflare D1", targetKind: "cloudflare" },
      },
      {
        name: "record-bad-size",
        enters: ["record:job-fail"],
        history: { mode: "bad-row-size", through: "Cloudflare D1", targetKind: "cloudflare" },
      },
      {
        name: "record-truncated-log",
        enters: ["record:job-fail"],
        history: { mode: "truncated-log", through: "AWS Systems Manager", targetKind: "aws" },
      },
      {
        name: "record-open-throws",
        enters: ["record:job-fail"],
        history: { mode: "open-throws", through: "Cloudflare D1", targetKind: "cloudflare" },
      },
    ],
  },
  states: ["record:both-pass", "record:spec-fail", "record:job-fail"],
  model: (h: RecordHistory) => {
    const spec = makeSpec(h.targetKind);
    const specOk = h.mode != "spec-write-err" && h.mode != "spec-mismatch";
    const jobOk = h.mode == "happy" || h.mode == "spec-write-err" || h.mode == "spec-mismatch";
    const expectedLineCount = 2 + Math.ceil(CHUNK / 80);
    return {
      rowCount: 2,
      specOk,
      jobOk,
      specCheckEndsWithThrough: true,
      jobCheckEndsWithThrough: true,
      specNoteKind:
        h.mode == "spec-write-err"
          ? "err:d1 spec down"
          : `summary:${spec.target.kind}:${Object.keys(spec.settings).length}:${spec.secrets.length}`,
      jobNoteKind: jobOk
        ? `ok:${expectedLineCount}:${CHUNK}`
        : h.mode == "no-jobs-table"
          ? "no-table"
          : h.mode == "second-unlocked"
            ? "lock-started"
            : h.mode == "second-wrong-err"
              ? "lock-other"
              : h.mode == "end-lacks"
                ? "lacks"
                : h.mode == "bad-row-sha" || h.mode == "bad-row-state"
                  ? "bad-row"
                  : h.mode == "truncated-log" || h.mode == "bad-row-size"
                    ? "truncated"
                    : "throws",
      dbHasFullMultiChunkLog: h.mode == "happy",
      insertMetaOk: h.mode != "no-jobs-table" && h.mode != "open-throws",
    };
  },
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        const db = makeSqliteDb();
        try {
          const spec = makeSpec(h.targetKind);
          const inserts: (readonly (string | number | null)[])[] = [];
          const sql = makeSqlAdapter(db, h.mode, inserts);
          const report = new Report();
          await withMutedLog(() => recordChecks(report, sql, spec, h.through));
          const [r0, r1] = report.rows;
          if (r0?.ok && r1?.ok) observe("reach", "record:both-pass");
          if (r0?.ok === false) observe("reach", "record:spec-fail");
          if (r1?.ok === false) observe("reach", "record:job-fail");

          const expectedLines = 2 + Math.ceil(CHUNK / 80);
          const classifySpecNote = (note: string): string => {
            if (note == "d1 spec down") return "err:d1 spec down";
            const m = /^(cloudflare|aws), (\d+) settings, (\d+) secrets' names; (\d+\.\d) s$/.exec(note);
            return m && Number(m[4]) < 60 ? `summary:${m[1]}:${m[2]}:${m[3]}` : `other:${note}`;
          };
          const classifyJobNote = (note: string): string => {
            if (note == "the database has no table for the jobs") return "no-table";
            if (note == "a second job did not stop at the lock: it started") return "lock-started";
            if (note == "a second job did not stop at the lock: network hiccup") return "lock-other";
            if (note.startsWith("the job's row lacks something: ")) return "lacks";
            if (note.startsWith("the job's row: ")) return "bad-row";
            if (note.startsWith("the log read back is not the log written: ")) return "truncated";
            if (note == "db lock boom") return "throws";
            const m = /^(\d+) lines, (\d+) bytes, in parts of (\d+); (\d+\.\d) s$/.exec(note);
            return m && Number(m[2]) > CHUNK && Number(m[4]) < 60 ? `ok:${m[1]}:${m[3]}` : `other:${note}`;
          };

          const jobRow = db.query("SELECT sha, state, length(CAST(log AS BLOB)) AS sz, log FROM deploy_jobs LIMIT 1").get() as {
            sha: string | null;
            state: string;
            sz: number;
            log: string;
          } | null;
          const dbHasFullMultiChunkLog =
            h.mode == "happy" &&
            jobRow != null &&
            jobRow.sha == "0".repeat(40) &&
            jobRow.state == "done" &&
            jobRow.sz > CHUNK &&
            jobRow.log.includes(`line ${expectedLines - 1}: é 😀 'quote' "double" $(id) \`x\` \\ ; --`);
          const insertMetaOk =
            inserts.length >= 2 &&
            inserts[0]?.[0] == "deploy" &&
            inserts[0]?.[1] == "bun erga verify: the record's check" &&
            inserts[0]?.[2] == "verify" &&
            inserts[1]?.[0] == "rollback" &&
            inserts[1]?.[1] == "a second job" &&
            inserts[1]?.[2] == "verify";

          observe("record", {
            rowCount: report.rows.length,
            specOk: r0?.ok === true,
            jobOk: r1?.ok === true,
            specCheckEndsWithThrough:
              Boolean(r0?.check.includes("The instance holds its spec")) && Boolean(r0?.check.endsWith(`through ${h.through}`)),
            jobCheckEndsWithThrough:
              Boolean(r1?.check.includes("A job on the instance")) && Boolean(r1?.check.endsWith(`through ${h.through}`)),
            specNoteKind: classifySpecNote(r0?.note ?? ""),
            jobNoteKind: classifyJobNote(r1?.note ?? ""),
            dbHasFullMultiChunkLog,
            insertMetaOk,
          });
        } finally {
          db.close();
        }
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "record")?.value;
    return differs("verify-record-checks", "record", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "second-job-lock-bypass-caught",
      law: "verify-record-checks",
      history: "record-second-unlocked",
      corrupt: (trace) =>
        trace.map((o) => (o.checkpoint == "record" ? { ...o, value: { ...(o.value as Record<string, unknown>), jobOk: true } } : o)),
    },
  ],
});

// ================================================================ 2. deploy/verify/run.ts

const RunHistorySchema = Schema.Struct({
  who: Schema.Literals(["oauth", "sso", "access"]),
  nextPath: Schema.Literals(["/", "/ada/doc?a=1&b=2"]),
  cookieMode: Schema.Literals(["host-only", "domain", "delete-max-age-0", "mixed-value-eq"]),
  untilSucceedsAt: Schema.Literals([0, 2, -1]),
  shFails: Schema.Boolean,
});
type RunHistory = typeof RunHistorySchema.Type;

defineOracle({
  id: "deploy.verify.run",
  owns: ["deploy/verify/run.ts"],
  law: {
    id: "verify-run-harness",
    statement:
      "settingsOf, awsHost, ssoSetting, secret, adaSql, Report, passes, sh, until, cookiesFor/ask/signIn, resultsFile, and routes enforce exact host mapping, cookie domain scoping, sign-in handoff, transient error matching, and route normalization.",
    authority: "deploy/verify/run.ts",
  },
  arbitrary: Arbitrary.schema(RunHistorySchema),
  histories: {
    fixedSeeds: [3203, 3204],
    runs: 20,
    fixed: [
      {
        name: "run-sso-domain-cookie-retry-ok",
        enters: ["run:sso", "run:until-ok", "run:sh-ok"],
        history: { who: "sso", nextPath: "/ada/doc?a=1&b=2", cookieMode: "domain", untilSucceedsAt: 2, shFails: false },
      },
      {
        name: "run-access-delete-cookie-timeout-sh-fail",
        enters: ["run:access", "run:until-timeout", "run:sh-fail"],
        history: { who: "access", nextPath: "/", cookieMode: "delete-max-age-0", untilSucceedsAt: -1, shFails: true },
      },
      {
        name: "run-oauth-host-cookie-immediate",
        enters: ["run:oauth", "run:until-ok", "run:sh-ok"],
        history: { who: "oauth", nextPath: "/", cookieMode: "host-only", untilSucceedsAt: 0, shFails: false },
      },
      {
        name: "run-mixed-value-eq-cookie",
        enters: ["run:sso", "run:until-ok", "run:sh-ok"],
        history: { who: "sso", nextPath: "/", cookieMode: "mixed-value-eq", untilSucceedsAt: 0, shFails: false },
      },
    ],
  },
  states: ["run:oauth", "run:sso", "run:access", "run:until-ok", "run:until-timeout", "run:sh-ok", "run:sh-fail"],
  model: (h: RunHistory) => ({
    awsHostOk: true,
    settingsOk: true,
    ssoSetting:
      h.who == "oauth"
        ? null
        : h.who == "access"
          ? JSON.stringify({ access: { team: "acme", aud: "a".repeat(64) } })
          : JSON.stringify({
              oidc: {
                issuer: "https://idp.verify.example",
                authorize: "https://idp.verify.example/authorize",
                token: "https://idp.verify.example/token",
                client: CLIENT,
              },
            }),
    secretOk: true,
    adaSqlOk: true,
    reportOk: true,
    passesOk: true,
    resultsFileOk: true,
    shOk: !h.shFails,
    shErrFormatted: h.shFails,
    untilOk: h.untilSucceedsAt >= 0,
    untilCalls: h.untilSucceedsAt >= 0 ? h.untilSucceedsAt + 1 : -1,
    cookieScopingOk: true,
    signInFlowOk: true,
    routesOk: true,
  }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h, observe) => {
        observe("reach", `run:${h.who}`);

        // 1. awsHost + settingsOf
        const awsHostOk = awsHost("5", "sh.example") == "erga-verify-5.sh.example";
        const list = settingsOf({ shell: "sh.example", content: "ct.example" }, { shell: "aws-sh.example", content: "aws-ct.example" });
        const settingsOk =
          list.length == 6 &&
          list[0]?.n == 1 &&
          list[0].name == "cf-oauth" &&
          list[0].where == "cloudflare" &&
          list[0].who == "oauth" &&
          list[0].shell == "s1.sh.example" &&
          list[0].content == "c1.ct.example" &&
          list[1]?.name == "cf-sso" &&
          list[1].who == "sso" &&
          list[1].shell == "s2.sh.example" &&
          list[1].content == "c2.ct.example" &&
          list[2]?.name == "cf-sso-same" &&
          list[2].who == "sso" &&
          list[2].shell == "s3.sh.example" &&
          list[2].content == "p.s3.sh.example" &&
          list[3]?.name == "cf-access" &&
          list[3].who == "access" &&
          list[3].shell == "s4.sh.example" &&
          list[3].content == "c4.ct.example" &&
          list[4]?.name == "aws-sso" &&
          list[4].where == "aws" &&
          list[4].who == "sso" &&
          list[4].shell == "erga-verify-5.aws-sh.example" &&
          list[4].content == "aws-ct.example" &&
          list[5]?.name == "aws-oauth" &&
          list[5].where == "aws" &&
          list[5].who == "oauth" &&
          list[5].shell == "erga-verify-6.aws-sh.example" &&
          list[5].content == "aws-ct.example";

        // 2. ssoSetting
        const ssoOut = ssoSetting({
          who: h.who,
          access: h.who == "access" ? { team: "acme", aud: "a".repeat(64) } : undefined,
          idp: { url: "https://idp.verify.example", secret: "sec", password: "pw" },
        });

        // 3. secret
        const s32a = secret();
        const s32b = secret();
        const s16 = secret(16);
        const b64u = /^[A-Za-z0-9_-]+$/;
        const secretOk = s32a.length == 43 && s32b.length == 43 && s32a != s32b && s16.length == 22 && b64u.test(s32a) && b64u.test(s16);

        // 4. adaSql against real SQLite
        const db = new Database(":memory:");
        let adaSqlOk = false;
        try {
          db.run(`
            CREATE TABLE users (login TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL, created INTEGER NOT NULL, last_seen INTEGER);
            CREATE TABLE identities (provider TEXT NOT NULL, subject TEXT NOT NULL, login TEXT NOT NULL, handle TEXT, created INTEGER NOT NULL, last_used INTEGER, PRIMARY KEY (provider, subject));
          `);
          const sqlFixed = adaSql(1700000000000);
          db.exec(sqlFixed);
          db.exec(sqlFixed); // idempotent ON CONFLICT DO NOTHING
          const u = db.query("SELECT login, name, role, created, last_seen FROM users WHERE login = 'ada'").get() as Record<
            string,
            unknown
          > | null;
          const idRow = db
            .query("SELECT provider, subject, login, handle, created, last_used FROM identities WHERE login = 'ada'")
            .get() as Record<string, unknown> | null;
          const sqlNow = adaSql();
          adaSqlOk =
            u?.login == "ada" &&
            u.name == "Ada" &&
            u.role == "admin" &&
            u.created == 1700000000000 &&
            u.last_seen == 1700000000000 &&
            idRow?.provider == "github" &&
            idRow.subject == "1" &&
            idRow.handle == "ada" &&
            idRow.created == 1700000000000 &&
            idRow.last_used == 1700000000000 &&
            /VALUES \('ada', 'Ada', 'admin', \d+, \d+\)/.test(sqlNow);
        } finally {
          db.close();
        }

        // 5. Report
        const rep = new Report();
        const { logs: repLogs } = await withMutedLog(async () => {
          rep.add("check-pass", true, "fast", "chrome");
          rep.add("check-pass-2", true);
          rep.add("check-fail", false, "broken");
          rep.add("check-skip", null);
        });
        const reportOk =
          rep.rows.length == 4 &&
          rep.failed == 1 &&
          repLogs[0] == "pass    [chrome] check-pass: fast" &&
          repLogs[1] == "pass    check-pass-2" &&
          repLogs[2] == "FAIL    check-fail: broken" &&
          repLogs[3] == "not run check-skip";

        // 6. passes + resultsFile
        const passesOk =
          passes("error 10007 not found") &&
          passes("something [code: 10013]") &&
          !passes("code: 100130") &&
          !passes("10013") &&
          !passes("code: 10008") &&
          !passes("");
        const resultsFileOk = resultsFile("unit-7").endsWith("/verify/verify-unit-7-results.json");

        // 7. sh
        const tmp = mkdtempSync(join(tmpdir(), "erga-verify-run-"));
        let shOk = false;
        let shErrFormatted = false;
        try {
          if (!h.shFails) {
            const outInput = sh(["cat"], { input: "hello-in" });
            const outEnvCwd = sh(["/bin/sh", "-c", 'printf "%s|%s" "$ERGA_T" "$(pwd -P)"'], {
              cwd: tmp,
              env: { ERGA_T: "ok-val" },
            });
            shOk = outInput == "hello-in" && outEnvCwd.startsWith("ok-val|") && outEnvCwd.includes("erga-verify-run-");
            observe("reach", "run:sh-ok");
          } else {
            try {
              sh(["/bin/sh", "-c", "printf 'x%.0s' $(seq 1 2100); printf 'TAIL_ERR' >&2; exit 3", "a", "b", "c"]);
            } catch (e) {
              const msg = e instanceof Error ? e.message : String(e);
              const firstLine = msg.split("\n")[0] ?? "";
              shErrFormatted =
                firstLine.startsWith("/bin/sh -c ") &&
                firstLine.endsWith(" failed:") &&
                !firstLine.includes(" c ") &&
                msg.includes("TAIL_ERR") &&
                msg.length < 2150;
            }
            observe("reach", "run:sh-fail");
          }
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }

        // 8. until (storm cap prevents timeout if Date.now() > end is mutated to false)
        let untilCalls = 0;
        let untilOk = false;
        try {
          await until(
            "ready-check",
            async () => {
              const i = untilCalls++;
              if (h.untilSucceedsAt < 0) return untilCalls > 25;
              if (i == 1 && h.untilSucceedsAt == 2) throw new Error("transient");
              return i >= h.untilSucceedsAt;
            },
            h.untilSucceedsAt < 0 ? 5 : 500,
            1
          );
          untilOk = true;
          observe("reach", "run:until-ok");
        } catch (e) {
          untilOk = !(e instanceof Error && e.message == "Timed out: ready-check");
          untilCalls = -1;
          observe("reach", "run:until-timeout");
        }

        // 9. cookiesFor + ask + signIn (stubbed globalThis.fetch)
        const origFetch = globalThis.fetch;
        const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: string | null; redirect: string }> = [];
        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const url = String(input);
          const hdrs = (init?.headers ?? {}) as Record<string, string>;
          calls.push({
            url,
            method: init?.method ?? "GET",
            headers: { ...hdrs },
            body: typeof init?.body == "string" ? init.body : null,
            redirect: String(init?.redirect ?? ""),
          });
          const resHeaders = new Headers();
          if (url.includes("/cookie-test")) {
            if (h.cookieMode == "host-only") {
              resHeaders.append("set-cookie", "sid=abc; HttpOnly; Path=/");
              resHeaders.append("set-cookie", "pref=dark; Path=/");
            } else if (h.cookieMode == "domain") resHeaders.append("set-cookie", "dom=v1; Domain=verify.example; Path=/");
            else if (h.cookieMode == "delete-max-age-0") {
              resHeaders.append("set-cookie", "sid=dead; Max-Age=0; Path=/");
            } else {
              resHeaders.append("set-cookie", "tok=a=b=c; Path=/");
              resHeaders.append("set-cookie", "dom=d2; domain=verify.example; Path=/");
            }
            return new Response("ok-body", { status: 200, headers: resHeaders });
          }
          if (url.includes("/post-custom")) {
            resHeaders.append("set-cookie", "ignored=1; Path=/");
            return new Response("fallback", { status: 204, headers: resHeaders });
          }
          if (url.includes("/_edge/sign-in")) {
            resHeaders.set("location", "https://idp.verify.example/login?state=s1");
            resHeaders.append("set-cookie", "edge_state=st1; HttpOnly; Path=/");
            return new Response("", { status: 302, headers: resHeaders });
          }
          if (url.startsWith("https://idp.verify.example/login")) {
            resHeaders.set("location", "https://s2.verify.example/_edge/callback?code=c1");
            return new Response("", { status: 302, headers: resHeaders });
          }
          if (url.includes("/_edge/callback")) {
            resHeaders.set("location", h.nextPath);
            resHeaders.append("set-cookie", "erga_session=sess1; Domain=verify.example; HttpOnly");
            return new Response("signed-in", { status: 302, headers: resHeaders });
          }
          return new Response("fallback", { status: 204, headers: resHeaders });
        }) as unknown as typeof fetch;

        let cookieScopingOk = false;
        let signInFlowOk = false;
        try {
          const jar: Jar = new Map();
          if (h.cookieMode == "delete-max-age-0") {
            jar.set("=s2.verify.example", new Map([["sid", "old"]]));
          }
          const ans1 = await ask("https://s2.verify.example/cookie-test", {
            jar,
            dest: "document",
            headers: { cookie: "explicit=1" },
          });
          const ansPost = await ask("https://s2.verify.example/post-default", { body: "a=1", jar });
          const ansJson = await ask("https://s2.verify.example/post-custom", {
            method: "PUT",
            body: '{"x":1}',
            headers: { "content-type": "application/json" },
          });

          const cExact = cookiesFor(jar, "s2.verify.example");
          const cApex = cookiesFor(jar, "verify.example");
          const cSub = cookiesFor(jar, "other.verify.example");
          const cEvil = cookiesFor(jar, "evilverify.example");

          const postCall = calls[1];
          const putCall = calls[2];
          const firstCall = calls[0];
          const modeCheck =
            h.cookieMode == "host-only"
              ? cExact == "sid=abc; pref=dark" && cSub == "" && cApex == "" && cEvil == ""
              : h.cookieMode == "domain"
                ? cExact == "dom=v1" && cApex == "dom=v1" && cSub == "dom=v1" && cEvil == ""
                : h.cookieMode == "delete-max-age-0"
                  ? cExact == "" && firstCall?.headers.cookie == "explicit=1; sid=old"
                  : cExact == "tok=a=b=c; dom=d2" && cSub == "dom=d2" && cEvil == "";

          cookieScopingOk =
            ans1.status == 200 &&
            ans1.text == "ok-body" &&
            ans1.url == "https://s2.verify.example/cookie-test" &&
            ans1.set.length >= 1 &&
            firstCall?.method == "GET" &&
            firstCall.headers["sec-fetch-dest"] == "document" &&
            firstCall.redirect == "manual" &&
            ansPost.status == 204 &&
            postCall?.method == "POST" &&
            postCall.headers["content-type"] == "application/x-www-form-urlencoded" &&
            !("sec-fetch-dest" in postCall.headers) &&
            ansJson.status == 204 &&
            putCall?.method == "PUT" &&
            putCall.headers["content-type"] == "application/json" &&
            !("cookie" in putCall.headers) &&
            modeCheck;

          calls.length = 0;
          const signJar: Jar = new Map();
          const fakeRun = {
            n: 2,
            name: "cf-sso",
            where: "cloudflare",
            who: "sso",
            shell: "s2.verify.example",
            content: "c2.verify.example",
            key: "k",
            parts: {},
            idp: { url: "https://idp.verify.example", secret: "s", password: "p&w" },
            erga: { database: "", version: "", session: "", factory: "", docs: [] },
          } satisfies Run;
          const answers = h.nextPath == "/" ? await signIn(fakeRun, "ada", signJar) : await signIn(fakeRun, "ada", signJar, h.nextPath);
          signInFlowOk =
            answers.length == 3 &&
            calls[0]?.url == `https://s2.verify.example/_edge/sign-in?next=${encodeURIComponent(h.nextPath)}` &&
            calls[0].headers["sec-fetch-dest"] == "document" &&
            calls[1]?.url == "https://idp.verify.example/login?state=s1" &&
            calls[1].method == "POST" &&
            calls[1].body == "who=ada&pass=p%26w" &&
            calls[2]?.url == "https://s2.verify.example/_edge/callback?code=c1" &&
            calls[2].headers["sec-fetch-dest"] == "document" &&
            calls[2].headers.cookie == "edge_state=st1" &&
            cookiesFor(signJar, "c2.verify.example") == "erga_session=sess1" &&
            answers[2]?.text == "signed-in";
        } finally {
          globalThis.fetch = origFetch;
        }

        // 10. routes()
        const rs = routes();
        const keys = new Set(rs.map((r) => `${r.method} ${r.path}`));
        const routesOk =
          rs.length > 50 &&
          keys.size == rs.length &&
          !keys.has("POST /__erga/migrate") &&
          keys.has("GET /_edge/sign-in") &&
          keys.has("POST /_edge/sign-in") &&
          keys.has("OPTIONS /_edge/sign-in") &&
          keys.has("POST /mcp") &&
          keys.has("WS /d/x1/api/room") &&
          keys.has("WS /t/pass/room") &&
          keys.has("GET /t/pass/file.txt") &&
          keys.has("GET /.well-known/openid-configuration") &&
          keys.has("GET /api/health") &&
          keys.has("POST /api/tools/x1") &&
          keys.has("POST /d/x1/api/operations/x1") &&
          rs.every((r) => !/<[^>]+>|:\w+/.test(r.path));

        observe("run", {
          awsHostOk,
          settingsOk,
          ssoSetting: ssoOut,
          secretOk,
          adaSqlOk,
          reportOk,
          passesOk,
          resultsFileOk,
          shOk,
          shErrFormatted,
          untilOk,
          untilCalls,
          cookieScopingOk,
          signInFlowOk,
          routesOk,
        });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "run")?.value;
    return differs("verify-run-harness", "run", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "cookie-domain-leak-to-evil-suffix-caught",
      law: "verify-run-harness",
      history: "run-sso-domain-cookie-retry-ok",
      corrupt: (trace) =>
        trace.map((o) =>
          o.checkpoint == "run" ? { ...o, value: { ...(o.value as Record<string, unknown>), cookieScopingOk: false } } : o
        ),
    },
  ],
});
