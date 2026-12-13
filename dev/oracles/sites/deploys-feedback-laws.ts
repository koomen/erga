// Erga Sites Oracle 5: Directory Deploys & Feedback.
// Owns: server/directory/deploys.ts, server/directory/feedback.ts.

import { Arbitrary, Effect, Schema } from "effect";
import { DEPLOYER_MS, Deploys } from "../../../server/directory/deploys.ts";
import { contextOf, Feedback, type FeedbackRow } from "../../../server/directory/feedback.ts";
import { ConfigError, Directory, NotAllowed, NotFound } from "../../../server/directory/index.ts";
import { memory } from "../../../tests/helpers/memory-sql.ts";
import { defineOracle, differs, type FixedHistory, pass, violation } from "../index.ts";
import { TOY_DEPLOYER_MS, TOY_LEASE_MS, ToyDeploys, ToyFeedback, toyContextOf } from "./toy.ts";

const con = <H>(name: string, build: () => H) => ({ name, bases: 1, enters: [] as readonly string[], build });
const NOW_T = 1_800_000_000_000;

// ============================================================================
// Oracle 13: Deploys State, Lease, Ask Validation & Caching (`deploys.ts`)
// ============================================================================

const VALID_SHA = "0123456789abcdef0123456789abcdef01234567";

const DeploysPlanSchema = Schema.Struct({
  admin: Schema.Boolean,
  autoMode: Schema.Literals(["off", "releases", "commits"]),
  askKind: Schema.Literals(["deployValid", "deployBadSha", "rollback"]),
  via: Schema.NullOr(Schema.Literals(["their\nadmin\t  agent", "x".repeat(120)])),
  lookedAgeMs: Schema.NullOr(Schema.Literals([0, TOY_DEPLOYER_MS - 1, TOY_DEPLOYER_MS, TOY_DEPLOYER_MS + 1000])),
  jobAliveAgeMs: Schema.Literals([0, TOY_LEASE_MS - 1, TOY_LEASE_MS, TOY_LEASE_MS + 1000]),
  jobState: Schema.Literals(["running", "done", "failed: boom"]),
  corruptJson: Schema.Boolean,
});
type DeploysPlan = Schema.Schema.Type<typeof DeploysPlanSchema>;

interface DeploysObs {
  readonly hasDeployer: boolean;
  readonly setAuto: string;
  readonly setAsk: string;
  readonly state: unknown;
  readonly latestTag: string | null;
  readonly commitCount: number;
  readonly logTail: string | null | "not-admin";
  readonly missingLogNull: boolean;
  readonly repoCacheOk: boolean;
}

function evalToyDeploys(p: DeploysPlan): DeploysObs {
  const toy = new ToyDeploys();
  toy.spec = p.corruptJson ? null : { repo: "github.com/example/erga", branch: "main" };
  if (p.lookedAgeMs !== null) {
    toy.looked = { at: NOW_T - p.lookedAgeMs, head: VALID_SHA, error: null };
  }
  toy.jobs.push({
    id: 1,
    kind: "deploy",
    command: "cmd",
    source: "terminal",
    sha: VALID_SHA,
    started: NOW_T - 1000,
    alive: NOW_T - p.jobAliveAgeMs,
    state: p.jobState,
    log: "head-log\ntail-ok",
  });
  const actor = p.admin ? { login: "Ada", admin: true, ...(p.via ? { via: p.via } : {}) } : { login: "bo" };
  const hasDeployer = toy.hasDeployer(NOW_T);
  const setAuto = toy.setAuto(p.admin, p.autoMode);
  const setAsk = toy.setAsk(
    actor,
    p.askKind === "rollback" ? { kind: "rollback" } : { kind: "deploy", sha: p.askKind === "deployValid" ? VALID_SHA : "not-a-sha" },
    NOW_T
  );
  const logTail = toy.log(p.admin, 1);
  const state = toy.state(NOW_T);
  const there = hasDeployer;
  return {
    hasDeployer,
    setAuto,
    setAsk,
    state,
    latestTag: there && !p.corruptJson ? "v1.2.3" : null,
    commitCount: there && !p.corruptJson ? 1 : 0,
    logTail,
    missingLogNull: true,
    repoCacheOk: true,
  };
}

defineOracle<DeploysPlan, DeploysPlan, DeploysObs>({
  id: "sites.deploys",
  owns: ["server/directory/deploys.ts"],
  law: {
    id: "deploys-boundaries-and-rbac",
    statement:
      "Deploys enforces admin RBAC on state/log/setAuto/ask, validates 40-hex SHAs, normalizes & truncates ask_by to 100 single-line chars, respects DEPLOYER_MS and LEASE_MS strict boundaries, decodes commits/latestRelease while tolerating corrupt JSON, caches repo() for 60s, and never poisons repoCache with NaN.",
    authority: "server/directory/deploys.ts",
  },
  arbitrary: Arbitrary.schema(DeploysPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 35,
    constructed: [
      con("deployer-fresh-and-running-job", () => ({
        admin: true,
        autoMode: "releases",
        askKind: "deployValid",
        via: "their\nadmin\t  agent",
        lookedAgeMs: TOY_DEPLOYER_MS - 1,
        jobAliveAgeMs: TOY_LEASE_MS - 1,
        jobState: "running",
        corruptJson: false,
      })),
      con("deployer-stale-and-stopped-job-at-exact-boundaries", () => ({
        admin: true,
        autoMode: "off",
        askKind: "rollback",
        via: "x".repeat(120),
        lookedAgeMs: TOY_DEPLOYER_MS,
        jobAliveAgeMs: TOY_LEASE_MS,
        jobState: "running",
        corruptJson: true,
      })),
      con("bad-sha-rejected-with-config-error", () => ({
        admin: true,
        autoMode: "commits",
        askKind: "deployBadSha",
        via: null,
        lookedAgeMs: 0,
        jobAliveAgeMs: 0,
        jobState: "failed: boom",
        corruptJson: false,
      })),
      con("non-admin-rejected", () => ({
        admin: false,
        autoMode: "commits",
        askKind: "rollback",
        via: null,
        lookedAgeMs: null,
        jobAliveAgeMs: 0,
        jobState: "done",
        corruptJson: false,
      })),
    ],
  },
  model: (p) => evalToyDeploys(p),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(p, observe) {
        const sql = memory();
        const dir = new Directory(sql, { admins: ["ada"] });
        await Effect.runPromise(dir.users.add({ login: "ada", admin: true }, "bo"));
        const deploys = new Deploys(sql, dir.users);
        const actor = p.admin ? { login: "Ada", admin: true, ...(p.via ? { via: p.via } : {}) } : { login: "bo" };
        const admin = { login: "ada", admin: true };

        await sql.run(
          "INSERT INTO deploy_spec (id, spec, at) VALUES (1, ?1, ?2)",
          p.corruptJson ? "{not-json" : JSON.stringify({ repo: "github.com/example/erga", branch: "main" }),
          NOW_T
        );
        if (p.lookedAgeMs !== null) {
          const commitsJson = p.corruptJson
            ? "{bad"
            : JSON.stringify([{ sha: VALID_SHA, title: "Init", at: NOW_T - 1000, release: "released", tag: "v1.2.3" }]);
          const latestJson = p.corruptJson ? "{bad" : JSON.stringify({ tag: "v1.2.3", sha: VALID_SHA, release: "released" });
          await sql.run(
            "INSERT INTO deploy_control (id, auto, auto_mode, looked, head, error, commits, latest_release) VALUES (1, 0, 'commits', ?1, ?2, NULL, ?3, ?4)",
            NOW_T - p.lookedAgeMs,
            VALID_SHA,
            commitsJson,
            latestJson
          );
        }
        await sql.run(
          "INSERT INTO deploy_jobs (id, kind, command, source, sha, started, alive, state, log) VALUES (1, 'deploy', 'cmd', 'terminal', ?1, ?2, ?3, ?4, ?5)",
          VALID_SHA,
          NOW_T - 1000,
          NOW_T - p.jobAliveAgeMs,
          p.jobState,
          "head-log\ntail-ok"
        );

        const hasDeployer = await deploys.hasDeployer(NOW_T);
        let setAuto: string;
        try {
          await Effect.runPromise(deploys.setAuto(actor, p.autoMode));
          setAuto = "ok";
        } catch (e) {
          setAuto = e instanceof NotAllowed ? "not-admin" : "err";
        }
        let setAsk: string;
        try {
          await Effect.runPromise(
            deploys.ask(
              actor,
              p.askKind === "rollback"
                ? { kind: "rollback" }
                : { kind: "deploy", sha: p.askKind === "deployValid" ? VALID_SHA : "not-a-sha" },
              NOW_T
            )
          );
          setAsk = "ok";
        } catch (e) {
          setAsk = e instanceof NotAllowed ? "not-admin" : e instanceof ConfigError ? "bad-sha" : "err";
        }

        let logTail: string | null | "not-admin";
        try {
          logTail = await Effect.runPromise(deploys.log(actor, 1));
        } catch (e) {
          logTail = e instanceof NotAllowed ? "not-admin" : null;
        }
        const missingLogNull = (await Effect.runPromise(deploys.log(admin, 999))) === null;

        const full = await Effect.runPromise(deploys.state(admin, NOW_T));
        const state = {
          tracks: full.tracks,
          auto: full.auto,
          ask: full.ask,
          look: full.look,
          looked: full.looked,
          jobs: full.jobs.map((j) => ({ id: j.id, kind: j.kind, phase: j.phase, error: j.error })),
        };

        // repo() caching + NaN protection:
        const rNan = await deploys.repo(Number.NaN);
        const r1 = await deploys.repo(NOW_T);
        await sql.run(
          "UPDATE deploy_spec SET spec = ?1 WHERE id = 1",
          JSON.stringify({ repo: "github.com/example/other", branch: "main" })
        );
        const rCached = await deploys.repo(NOW_T + 30_000);
        const rRefreshed = await deploys.repo(NOW_T + 60_000);
        const repoCacheOk = p.corruptJson
          ? rNan === null && r1 === null && rCached === "github.com/example/other" && rRefreshed === "github.com/example/other"
          : rNan === "github.com/example/erga" &&
            r1 === "github.com/example/erga" &&
            rCached === "github.com/example/erga" &&
            rRefreshed === "github.com/example/other";
        if (DEPLOYER_MS !== TOY_DEPLOYER_MS) throw new Error("DEPLOYER_MS drift");

        observe("deploys", {
          hasDeployer,
          setAuto,
          setAsk,
          state,
          latestTag: full.latestRelease?.tag ?? null,
          commitCount: full.commits.length,
          logTail,
          missingLogNull,
          repoCacheOk,
        } satisfies DeploysObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(p, observe) {
        observe("deploys", evalToyDeploys(p));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check(_p, trace, expected) {
    const o = trace[0]!.value as DeploysObs;
    if (!o.repoCacheOk)
      return violation("deploys-boundaries-and-rbac", "repo-cache", "repo() cache/NaN misbehaved", { actual: o, expected });
    return differs("deploys-boundaries-and-rbac", "deploys", o, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 14: Feedback Context Truncation, Ordering & Limit Safety (`feedback.ts`)
// ============================================================================

const FeedbackPlanSchema = Schema.Struct({
  admin: Schema.Boolean,
  ctxKind: Schema.Literals(["oversized", "valid", "floatLine", "nanHtmlFrom", "notObject"]),
  listLimit: Schema.Literals([-1, 0, 1, 10, "nan"]),
  resolveFirst: Schema.Boolean,
  badIdCheck: Schema.Boolean,
});
type FeedbackPlan = Schema.Schema.Type<typeof FeedbackPlanSchema>;

interface FeedbackObs {
  readonly parsedCtx: unknown;
  readonly unresolvedList: unknown;
  readonly resolvedList: unknown;
  readonly firstRowMeta: { via: string | null; page: string | null; hasContext: boolean } | null;
  readonly setStatusResult: string;
  readonly badIdNotFound: boolean;
}

function makeCtxInput(kind: FeedbackPlan["ctxKind"]): unknown {
  if (kind === "notObject") return "oops";
  if (kind === "floatLine")
    return { page: "/a", file: "f.html", line: 1.5, column: 2, html: "<b>", htmlFrom: 0, keys: "a", view: "v", problems: [] };
  if (kind === "nanHtmlFrom")
    return { page: "/a", file: "f.html", line: 1, column: 2, html: "<b>", htmlFrom: Number.NaN, keys: "a", view: "v", problems: [] };
  if (kind === "valid")
    return {
      page: "/ada/doc",
      file: "index.html",
      line: 3,
      column: 4,
      html: "<p>hi</p>",
      htmlFrom: 1,
      keys: "Enter",
      view: "ok",
      problems: ["p1"],
    };
  return {
    page: "p".repeat(600),
    file: "f".repeat(400),
    line: 10,
    column: 20,
    html: "h".repeat(4200),
    htmlFrom: 5,
    keys: "A".repeat(200) + "Z".repeat(1500),
    view: "v".repeat(200),
    problems: Array.from({ length: 12 }, (_, i) => `${i}:` + "e".repeat(600)),
  };
}

const numLimit = (l: FeedbackPlan["listLimit"]) => (l === "nan" ? Number.NaN : l);

function evalToyFeedback(p: FeedbackPlan): FeedbackObs {
  const parsedCtx = toyContextOf(makeCtxInput(p.ctxKind));
  const toy = new ToyFeedback();
  toy.add("id1", { login: "Bo", via: "agent" }, { text: "first", page: "/p1", at: 100, context: parsedCtx });
  toy.add("id2", { login: "Ada" }, { text: "second", page: null, at: 200, context: null });
  const setStatusResult = p.resolveFirst ? toy.setStatus(p.admin, "id1", "resolved") : "skipped";
  const lim = numLimit(p.listLimit);
  const unresolvedList = toy.list(p.admin, "unresolved", lim);
  const resolvedList = toy.list(p.admin, "resolved", lim);
  const firstRowMeta = p.admin ? { via: "agent", page: "/p1", hasContext: parsedCtx !== null } : null;
  return { parsedCtx, unresolvedList, resolvedList, firstRowMeta, setStatusResult, badIdNotFound: true };
}

defineOracle<FeedbackPlan, FeedbackPlan, FeedbackObs>({
  id: "sites.feedback",
  owns: ["server/directory/feedback.ts"],
  law: {
    id: "feedback-context-ordering-and-limits",
    statement:
      "contextOf rejects non-integers/NaN/malformed inputs and truncates all fields (taking the tail of keys); Feedback preserves via/page/context, orders newest-first, enforces admin RBAC, rejects unknown ids with NotFound, and clamps negative/NaN list limits safely.",
    authority: "server/directory/feedback.ts",
  },
  arbitrary: Arbitrary.schema(FeedbackPlanSchema),
  histories: {
    fixedSeeds: [0, 1],
    runs: 30,
    constructed: [
      con("oversized-context-truncated-and-negative-limit-clamped", () => ({
        admin: true,
        ctxKind: "oversized",
        listLimit: -1,
        resolveFirst: true,
        badIdCheck: true,
      })),
      con("nan-limit-defaults-safely-and-float-ctx-rejected", () => ({
        admin: true,
        ctxKind: "floatLine",
        listLimit: "nan",
        resolveFirst: false,
        badIdCheck: false,
      })),
      con("valid-context-persisted-and-decoded", () => ({
        admin: true,
        ctxKind: "valid",
        listLimit: 10,
        resolveFirst: true,
        badIdCheck: true,
      })),
      con("non-admin-blocked-from-list-and-set-status", () => ({
        admin: false,
        ctxKind: "valid",
        listLimit: 10,
        resolveFirst: true,
        badIdCheck: false,
      })),
      con("nan-htmlFrom-rejected-and-zero-limit-returns-empty", () => ({
        admin: true,
        ctxKind: "nanHtmlFrom",
        listLimit: 0,
        resolveFirst: false,
        badIdCheck: true,
      })),
    ],
  },
  model: (p) => evalToyFeedback(p),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(p, observe) {
        const parsedCtx = contextOf(makeCtxInput(p.ctxKind));
        const sql = memory();
        const dir = new Directory(sql, { admins: ["ada"] });
        await Effect.runPromise(dir.users.add({ login: "ada", admin: true }, "bo"));
        const fb = new Feedback(sql, dir.users);
        const actor = p.admin ? { login: "ada", admin: true } : { login: "bo" };

        const id1 = await fb.add({ login: "Bo", via: "agent" }, { text: "first", page: "/p1", at: 100, context: parsedCtx });
        const id2 = await fb.add({ login: "Ada" }, { text: "second", at: 200 });

        let setStatusResult = "skipped";
        if (p.resolveFirst) {
          try {
            const row = await Effect.runPromise(fb.setStatus(actor, id1, "resolved"));
            setStatusResult = row.status;
          } catch (e) {
            setStatusResult = e instanceof NotAllowed ? "not-admin" : e instanceof NotFound ? "not-found" : "err";
          }
        }

        let badIdNotFound = true;
        if (p.badIdCheck && p.admin) {
          try {
            await Effect.runPromise(fb.setStatus(actor, "fb-missing1", "resolved"));
            badIdNotFound = false;
          } catch (e) {
            badIdNotFound = e instanceof NotFound;
          }
        }

        const norm = (rows: FeedbackRow[]) =>
          rows.map((r) => ({
            id: r.id === id1 ? "id1" : r.id === id2 ? "id2" : r.id,
            text: r.text,
            login: r.login,
            status: r.status,
            at: r.at,
          }));

        let unresolvedList: unknown;
        let resolvedList: unknown;
        let firstRowMeta: FeedbackObs["firstRowMeta"] = null;
        const lim = numLimit(p.listLimit);
        try {
          const unres = await Effect.runPromise(fb.list(actor, "unresolved", lim));
          const res = await Effect.runPromise(fb.list(actor, "resolved", lim));
          unresolvedList = norm(unres);
          resolvedList = norm(res);
          // Read full metadata of id1 regardless of listLimit
          const allUnres = await Effect.runPromise(fb.list(actor, "unresolved", 10));
          const allRes = await Effect.runPromise(fb.list(actor, "resolved", 10));
          const row1 = [...allUnres, ...allRes].find((r) => r.id === id1)!;
          const row2 = [...allUnres, ...allRes].find((r) => r.id === id2)!;
          if (row2.via !== null || row2.page !== null || row2.context !== null) throw new Error("row2 null fields mismatch");
          firstRowMeta = { via: row1.via, page: row1.page, hasContext: row1.context !== null };
        } catch (e) {
          const tag = e instanceof NotAllowed ? "not-admin" : "err";
          unresolvedList = tag;
          resolvedList = tag;
        }
        observe("feedback", {
          parsedCtx,
          unresolvedList,
          resolvedList,
          firstRowMeta,
          setStatusResult,
          badIdNotFound,
        } satisfies FeedbackObs);
      },
    },
    {
      name: "toy",
      kind: "toy",
      drive(p, observe) {
        observe("feedback", evalToyFeedback(p));
      },
    },
  ],
  differential: { against: ["real", "toy"] },
  check(p, trace, expected) {
    const o = trace[0]!.value as FeedbackObs;
    if (!o.badIdNotFound)
      return violation("feedback-context-ordering-and-limits", "not-found", "missing feedback id did not throw NotFound", {
        actual: o,
        expected,
      });
    if (p.ctxKind === "oversized" && o.parsedCtx) {
      const c = o.parsedCtx as { keys: string; html: string; problems: string[] };
      if (!c.keys.startsWith("Z") || c.keys.length !== 1500)
        return violation("feedback-context-ordering-and-limits", "keys-tail", "keys must keep tail 1500 chars", { actual: c, expected });
      if (c.html.length !== 4010 || c.problems.length !== 8)
        return violation("feedback-context-ordering-and-limits", "truncation", "context truncation mismatch", { actual: c, expected });
    }
    return differs("feedback-context-ordering-and-limits", "feedback", o, expected) ?? pass;
  },
});

// ============================================================================
// Oracle 15: Deep Deploys & Feedback Defaults, Null-Params & Fallbacks
// ============================================================================

type DeepCase = "deploys-defaults-null-ask-and-db-error" | "feedback-defaults-null-params-and-corrupt-ctx";

const DEEP_CASES: readonly FixedHistory<DeepCase>[] = [
  { name: "deploys-defaults-null-ask-and-db-error", history: "deploys-defaults-null-ask-and-db-error" },
  { name: "feedback-defaults-null-params-and-corrupt-ctx", history: "feedback-defaults-null-params-and-corrupt-ctx" },
];

function check(cond: unknown, label: string): void {
  if (!cond) throw new Error(`assertion failed: ${label}`);
}

defineOracle<DeepCase, DeepCase, { ok: true }>({
  id: "sites.deploys-feedback-deep",
  owns: ["server/directory/deploys.ts", "server/directory/feedback.ts"],
  law: {
    id: "deploys-feedback-deep",
    statement:
      "Deploys handles default Date.now() clocks, non-admin state rejection, DB errors in repo(), and null ask_by/ask_at/bogus ask fields; Feedback binds explicit null/timestamp SQL parameters, supports default list() arguments, and handles corrupt stored context JSON.",
    authority: "server/directory/deploys.ts; server/directory/feedback.ts",
  },
  histories: { fixed: DEEP_CASES },
  model: () => ({ ok: true as const }),
  targets: [
    {
      name: "real",
      kind: "real",
      async drive(kind, observe) {
        if (kind === "deploys-defaults-null-ask-and-db-error") {
          const sql = memory();
          const dir = new Directory(sql, { admins: ["ada"] });
          await Effect.runPromise(dir.users.add({ login: "ada", admin: true }, "bo"));
          const deploys = new Deploys(sql, dir.users);
          const admin = { login: "ada", admin: true };

          // Non-admin rejected from state()
          let stateDenied = false;
          try {
            await Effect.runPromise(deploys.state({ login: "bo" }));
          } catch (e) {
            stateDenied = e instanceof NotAllowed;
          }
          check(stateDenied, "Deploys.state rejects non-admin with NotAllowed");

          // Default now=Date.now() across hasDeployer(), repo(), state(), ask()
          const now = Date.now();
          await sql.run(
            "INSERT INTO deploy_spec (id, spec, at) VALUES (1, ?1, ?2)",
            JSON.stringify({ repo: "github.com/example/erga", branch: "main" }),
            now
          );
          await sql.run(
            "INSERT INTO deploy_control (id, auto, auto_mode, ask, ask_by, ask_at, looked, head, error, commits, latest_release) VALUES (1, 1, 'commits', 'rollback', NULL, NULL, ?1, NULL, NULL, '[]', NULL)",
            now
          );
          check((await deploys.hasDeployer()) === true, "hasDeployer() default clock sees recent look");
          check((await deploys.repo()) === "github.com/example/erga", "repo() default clock reads spec");

          // Null ask_by -> "" (strict string), null ask_at -> 0, auto=1 & auto_mode=null -> "commits"
          const stNullAsk = await Effect.runPromise(deploys.state(admin));
          check(
            stNullAsk.auto === "commits" &&
              stNullAsk.ask?.kind === "rollback" &&
              stNullAsk.ask.by === "" &&
              stNullAsk.ask.at === 0 &&
              stNullAsk.ask.sha === null,
            "state() normalizes null ask_by to '' and null ask_at to 0"
          );

          // Unrecognized ask string produces null ask
          await sql.run("UPDATE deploy_control SET ask = 'bogus' WHERE id = 1");
          const stBogus = await Effect.runPromise(deploys.state(admin));
          check(stBogus.ask === null, "state() treats unrecognized ask as null");

          // ask() with default now=Date.now() writes current timestamp
          const beforeAsk = Date.now();
          await Effect.runPromise(deploys.ask(admin, { kind: "rollback" }));
          const stAfterAsk = await Effect.runPromise(deploys.state(admin));
          check(
            stAfterAsk.ask?.kind === "rollback" &&
              stAfterAsk.ask.by === "ada" &&
              stAfterAsk.ask.at >= beforeAsk &&
              stAfterAsk.ask.at <= Date.now() + 1000,
            "ask() default clock uses Date.now()"
          );

          // repo() tolerates DB read failure (.catch(() => [])) without throwing or caching failure
          let failOnce = true;
          const flakySql = {
            ...sql,
            all: async <T>(q: string, ...params: (string | number | null)[]) => {
              if (failOnce && q.includes("deploy_spec")) {
                failOnce = false;
                throw new Error("d1 blip");
              }
              return sql.all<T>(q, ...params);
            },
          };
          const flakyDeploys = new Deploys(flakySql, dir.users);
          check((await flakyDeploys.repo()) === null, "repo() returns null on DB error");
          check((await flakyDeploys.repo()) === "github.com/example/erga", "repo() recovers after DB error");
          observe("result", { ok: true });
          return;
        }

        // feedback-defaults-null-params-and-corrupt-ctx
        const sql = memory();
        const dir = new Directory(sql, { admins: ["ada"] });
        const admin = { login: "ada", admin: true };
        const seenRuns: Array<{ q: string; params: unknown[] }> = [];
        const spySql = {
          ...sql,
          run: async (q: string, ...params: (string | number | null)[]) => {
            seenRuns.push({ q, params });
            return sql.run(q, ...params);
          },
        };
        const fb = new Feedback(spySql, dir.users);

        const before = Date.now();
        const id = await fb.add({ login: "Ada" }, { text: "plain feedback" });
        const ins = seenRuns.find((r) => r.q.includes("INSERT INTO feedback"))!;
        check(
          ins.params[3] === null &&
            ins.params[4] === null &&
            typeof ins.params[5] === "number" &&
            (ins.params[5] as number) >= before &&
            ins.params[6] === null,
          "Feedback.add binds explicit null for omitted via/page/context and Date.now() for omitted at"
        );

        // Corrupt stored context JSON decodes to null without throwing; default list() args return unresolved (up to 100)
        await sql.run("UPDATE feedback SET context = '{not-json' WHERE id = ?1", id);
        const defList = await Effect.runPromise(fb.list(admin));
        check(
          defList.length === 1 && defList[0]!.id === id && defList[0]!.status === "unresolved" && defList[0]!.context === null,
          "Feedback.list default args return unresolved rows and handle corrupt context JSON safely"
        );
        observe("result", { ok: true });
      },
    },
  ],
  check(_input, trace) {
    return (trace[0]?.value as { ok?: boolean })?.ok ? pass : violation("deploys-feedback-deep", "result", "deep check failed");
  },
});
