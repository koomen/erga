// Oracles for deploy/deployer/http.ts and deploy/deployer/github.ts (completing 100% ownership of deploy/deployer/):
//   1. `deploy.deployer.http-errors`: EACH_MINUTE, DeployError default/explicit status, Unhealthy subclass & why,
//      and tried() Effect bridge (preserving DeployError, wrapping Error and non-Error throws).
//   2. `deploy.deployer.github-client`: TryLater vs DeployError classification across network failures, 429/5xx,
//      body-read errors, 404/403, missing branch, unparseable feeds, User-Agent header, refsAtGitHub, headAtGitHub,
//      and commitsAtGitHub.
// Imported by dev/oracles/deploy/deploy-release.oracle.test.ts.

import { Effect, Schema } from "effect";
import { commitsAtGitHub, headAtGitHub, refsAtGitHub, TryLater } from "../../../deploy/deployer/github.ts";
import { DeployError, EACH_MINUTE, type Fetch, tried, Unhealthy } from "../../../deploy/deployer/http.ts";
import { DEPLOYER_AGENT, type RepoBranch } from "../../../deploy/deployer/source.ts";
import { defineOracle, type Observation, pass, violation } from "../index.ts";

function checkEq(bad: string[], label: string, actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) != JSON.stringify(expected)) {
    bad.push(`${label}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
  }
}

// ============================================================================
// Law 1: deploy/deployer/http.ts
// ============================================================================

async function runHttpChecks(): Promise<string[]> {
  const bad: string[] = [];
  checkEq(bad, "each-minute-cron", EACH_MINUTE, "* * * * *");

  const d0 = new DeployError({ message: "boom" });
  const d4 = new DeployError({ message: "forbidden", status: 403 });
  checkEq(bad, "deploy-error-defaults", [d0._tag, d0.message, d0.status, d4.status], ["DeployError", "boom", 0, 403]);

  const u = new Unhealthy("rolled back", "db down");
  checkEq(
    bad,
    "unhealthy-is-deploy-error",
    [u instanceof DeployError, u instanceof Unhealthy, u._tag, u.message, u.why, u.status],
    [true, true, "DeployError", "rolled back", "db down", 0]
  );

  // tried() success
  const okVal = await Effect.runPromise(tried(async () => 42));
  checkEq(bad, "tried-ok", okVal, 42);

  const errOf = <A>(eff: Effect.Effect<A, DeployError>) =>
    Effect.runPromise(Effect.match(eff, { onFailure: (e) => e, onSuccess: () => null }));

  // tried() preserves existing DeployError (including status and Unhealthy identity)
  const e1 = await errOf(
    tried(async () => {
      throw d4;
    })
  );
  checkEq(bad, "tried-preserves-deploy-error", e1 ? [e1 === d4, e1.status] : null, [true, 403]);

  // tried() wraps Error -> DeployError with message
  const e2 = await errOf(
    tried(async () => {
      throw new Error("socket closed");
    })
  );
  checkEq(bad, "tried-wraps-error", e2 ? [e2 instanceof DeployError, e2.message, e2.status] : null, [true, "socket closed", 0]);

  // tried() wraps non-Error throw via String(e)
  const e3 = await errOf(
    tried(async () => {
      throw "raw-reason";
    })
  );
  checkEq(bad, "tried-wraps-string", e3 ? [e3 instanceof DeployError, e3.message] : null, [true, "raw-reason"]);
  return bad;
}

defineOracle<{ run: "http" }, { run: "http" }, null>({
  id: "deploy.deployer.http-errors",
  owns: ["deploy/deployer/http.ts"],
  law: {
    id: "deploy.deployer.http-errors.law",
    statement:
      "EACH_MINUTE is '* * * * *'; DeployError defaults status to 0; Unhealthy subclasses DeployError preserving why; tried() resolves values, preserves thrown DeployError instances, and wraps arbitrary rejections into DeployError.",
    authority: "deploy/deployer/http.ts",
  },
  histories: { fixed: [{ name: "http-primitives-matrix", history: { run: "http" } }] },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (_h, obs) => obs("failures", await runHttpChecks()) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("deploy.deployer.http-errors.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-tried-losing-deploy-error-status",
      law: "deploy.deployer.http-errors.law",
      difference: /tried-preserves-deploy-error/,
      history: "http-primitives-matrix",
      corrupt: (t) => t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["tried-preserves-deploy-error: got [false,0]"] } : o)),
    },
  ],
  determinism: true,
});

// ============================================================================
// Law 2: deploy/deployer/github.ts
// ============================================================================

const GitHubScenarioSchema = Schema.Literals(["refsHeadAndCommitsHappy", "tryLaterAndDeployErrorMatrix"]);
type GitHubScenario = typeof GitHubScenarioSchema.Type;

const SHA1 = "a".repeat(40);
const SHA2 = "b".repeat(40);
const BRANCH: RepoBranch = { repo: "github.com/example/app", branch: "main" };

async function runErrorOf<A>(eff: Effect.Effect<A, DeployError>): Promise<{ isTryLater: boolean; status: number; message: string } | null> {
  return Effect.runPromise(
    Effect.match(eff, {
      onFailure: (err) => ({ isTryLater: err instanceof TryLater, status: err.status, message: err.message }),
      onSuccess: () => null,
    })
  );
}

async function runGitHubScenario(scenario: GitHubScenario): Promise<string[]> {
  const bad: string[] = [];
  if (scenario == "refsHeadAndCommitsHappy") {
    const seen: { url: string; ua: string | null }[] = [];
    const refsBody = `001e# service=git-upload-pack\n00000040${SHA1} refs/heads/main\0multi_ack\n003e${SHA2} refs/tags/v1.2.0\n003e${SHA1} refs/tags/v1.3.0\n`;
    const feedBody = `<feed><entry><id>tag:github.com,2008:Grit::Commit/${SHA1}</id><title>Ship &amp; verify</title><updated>2026-12-09T12:00:00Z</updated></entry></feed>`;
    const fakeFetch: Fetch = async (input, init) => {
      seen.push({ url: String(input), ua: new Headers(init?.headers).get("user-agent") });
      if (String(input).includes("info/refs")) return new Response(refsBody, { status: 200 });
      return new Response(feedBody, { status: 200 });
    };

    const refs = await Effect.runPromise(refsAtGitHub(fakeFetch, BRANCH));
    const head = await Effect.runPromise(headAtGitHub(fakeFetch, BRANCH));
    const commits = await Effect.runPromise(commitsAtGitHub(fakeFetch, BRANCH));

    checkEq(bad, "refs-parsed", refs, {
      head: SHA1,
      tags: [
        { tag: "v1.3.0", sha: SHA1 },
        { tag: "v1.2.0", sha: SHA2 },
      ],
    });
    checkEq(bad, "head-parsed", head, SHA1);
    checkEq(bad, "commits-parsed", commits, [{ sha: SHA1, title: "Ship & verify", at: Date.parse("2026-12-09T12:00:00Z") }]);
    checkEq(
      bad,
      "user-agent-and-urls",
      [seen.every((s) => s.ua == DEPLOYER_AGENT), seen[0].url, seen[2].url],
      [true, "https://github.com/example/app.git/info/refs?service=git-upload-pack", "https://github.com/example/app/commits/main.atom"]
    );
    return bad;
  }

  // tryLaterAndDeployErrorMatrix
  const failFetch =
    (kind: "netErr" | "netStr" | "status429" | "status500" | "status503" | "status404" | "textFail" | "noBranch" | "badFeed"): Fetch =>
    async () => {
      if (kind == "netErr") throw new Error("ECONNRESET");
      if (kind == "netStr") throw "offline";
      if (kind == "status429") return new Response("slow", { status: 429 });
      if (kind == "status500") return new Response("oops", { status: 500 });
      if (kind == "status503") return new Response("down", { status: 503 });
      if (kind == "status404") return new Response("missing", { status: 404 });
      if (kind == "textFail")
        return {
          status: 200,
          text: () => Promise.reject(new Error("truncated")),
        } as unknown as Response;
      if (kind == "noBranch") return new Response(`003f${SHA1} refs/heads/other\n`, { status: 200 });
      return new Response("<feed><entry><id>bad</id><title>x</title><updated>nope</updated></entry></feed>", { status: 200 });
    };

  const eNet = await runErrorOf(refsAtGitHub(failFetch("netErr"), BRANCH));
  checkEq(
    bad,
    "net-err-is-trylater",
    [eNet?.isTryLater, eNet?.message.includes("ECONNRESET"), !eNet?.message.includes("Error:"), eNet?.message.includes("the head")],
    [true, true, true, true]
  );
  const eNetStr = await runErrorOf(refsAtGitHub(failFetch("netStr"), BRANCH));
  checkEq(bad, "net-str-is-trylater", [eNetStr?.isTryLater, eNetStr?.message.includes("offline")], [true, true]);
  const e429 = await runErrorOf(refsAtGitHub(failFetch("status429"), BRANCH));
  checkEq(bad, "429-is-trylater", [e429?.isTryLater, e429?.message.includes("429")], [true, true]);
  const e500 = await runErrorOf(refsAtGitHub(failFetch("status500"), BRANCH));
  checkEq(bad, "500-is-trylater", [e500?.isTryLater, e500?.message.includes("500")], [true, true]);
  const e503 = await runErrorOf(commitsAtGitHub(failFetch("status503"), BRANCH));
  checkEq(bad, "503-commits-is-trylater", [e503?.isTryLater, e503?.message.includes("the commits")], [true, true]);
  const eText = await runErrorOf(refsAtGitHub(failFetch("textFail"), BRANCH));
  checkEq(bad, "text-read-fail-is-trylater", [eText?.isTryLater, eText?.message.includes("answer stopped")], [true, true]);

  // Permanent failures MUST be DeployError, NOT TryLater
  const e404 = await runErrorOf(refsAtGitHub(failFetch("status404"), BRANCH));
  checkEq(bad, "404-is-deploy-error-not-trylater", [e404?.isTryLater, e404?.status, e404?.message.includes("public")], [false, 404, true]);
  const eNoBr = await runErrorOf(refsAtGitHub(failFetch("noBranch"), BRANCH));
  checkEq(bad, "missing-branch-is-deploy-error", [eNoBr?.isTryLater, eNoBr?.message.includes("no branch main")], [false, true]);
  const eBadFeed = await runErrorOf(commitsAtGitHub(failFetch("badFeed"), BRANCH));
  checkEq(bad, "bad-feed-is-deploy-error", [eBadFeed?.isTryLater, eBadFeed?.message.includes("doesn't understand")], [false, true]);
  return bad;
}

defineOracle<{ scenario: GitHubScenario }, { scenario: GitHubScenario }, null>({
  id: "deploy.deployer.github-client",
  owns: ["deploy/deployer/github.ts"],
  law: {
    id: "deploy.deployer.github-client.law",
    statement:
      "refsAtGitHub, headAtGitHub, and commitsAtGitHub send DEPLOYER_AGENT, classify network/429/5xx/body-read faults as TryLater, and classify 404, missing branches, and malformed Atom feeds as non-TryLater DeployError.",
    authority: "deploy/deployer/github.ts",
  },
  histories: {
    fixed: [
      { name: "refs-head-and-commits-happy", history: { scenario: "refsHeadAndCommitsHappy" } },
      { name: "trylater-and-deploy-error-matrix", history: { scenario: "tryLaterAndDeployErrorMatrix" } },
    ],
  },
  model: () => null,
  targets: [{ name: "real", kind: "real", drive: async (h, obs) => obs("failures", await runGitHubScenario(h.scenario)) }],
  check: (_h, trace) => {
    const f = (trace.find((o: Observation) => o.checkpoint == "failures")?.value as string[] | undefined) ?? ["missing"];
    return f.length ? violation("deploy.deployer.github-client.law", "failures", f.join("; "), { actual: f, expected: [] }) : pass;
  },
  calibrations: [
    {
      name: "catches-404-misclassified-as-trylater",
      law: "deploy.deployer.github-client.law",
      difference: /404-is-deploy-error-not-trylater/,
      history: "trylater-and-deploy-error-matrix",
      corrupt: (t) =>
        t.map((o) => (o.checkpoint == "failures" ? { ...o, value: ["404-is-deploy-error-not-trylater: got [true,404,true]"] } : o)),
    },
  ],
  determinism: true,
});
