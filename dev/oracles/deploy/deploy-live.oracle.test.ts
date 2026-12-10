// Area Oracle for Deploy Live Checks & Test-Instance Setup:
//   - deploy/live/front.ts
//   - deploy/live/helpers.ts
//   - deploy/live/setup.ts
//   - deploy/live/agents.ts (imported from live-agents-aws-service.ts)
//   - deploy/live/aws.ts (imported from live-agents-aws-service.ts)
//   - deploy/live/service-agent.ts (imported from live-agents-aws-service.ts)

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Arbitrary, Schema } from "effect";
import type { Page } from "playwright-core";
import { UNREAD } from "../../../deploy/audit.ts";
import { type AwsEntry, entryOf, readConfig, writeConfig } from "../../../deploy/cli/config.ts";
import { cloudflareProbes, type FrontAnswer, frontFacts, frontProbes } from "../../../deploy/live/front.ts";
import {
  formatPageTrace,
  frameCssResult,
  issuerLanding,
  liveConcurrency,
  maskCallbackUrl,
  maskLiveUrl,
  removeToken,
  runPool,
  traceOf,
  watchCallback,
  watchPage,
} from "../../../deploy/live/helpers.ts";
import { loadLive, mark, PEOPLE, providerSetting, refusal, setup, setupLine } from "../../../deploy/live/setup.ts";
import { scratchRoot } from "../../../deploy/root.ts";
import { ALB_COOKIE_PREFIX, SIGNED_OUT_AT } from "../../../gate/alb.ts";
import { defineOracle, differs, pass } from "../index.ts";
import "./live-agents-aws-service.ts";

// ============================================================================
// LAW 1: deploy/live/front.ts
// ============================================================================

const FrontCaseSchema = Schema.Struct({
  alb: Schema.Boolean,
  signInSet: Schema.Boolean,
  members: Schema.Boolean,
  agentsOff: Schema.Boolean,
  answerMode: Schema.Literals(["all-pass", "wrong-status", "wrong-redirect", "null-answers"]),
});
type FrontHistory = typeof FrontCaseSchema.Type;

function makeAwsEntry(agentsOff: boolean): AwsEntry {
  return {
    host: "app.example.com",
    where: "aws",
    aws: {
      region: "us-west-2",
      stack: "erga-test",
      app: "app.example.com",
      pages: "pages.example.com",
      alb: true,
    },
    vars: agentsOff ? { EXTERNAL_AGENTS: "off" } : {},
  } as unknown as AwsEntry;
}

defineOracle({
  id: "deploy.live.front-probes",
  owns: ["deploy/live/front.ts"],
  law: {
    id: "deploy-live-front-probes-safety",
    statement:
      "frontProbes emits HTTP->HTTPS redirect always, adds 404 probes for /mcp and OAuth metadata when non-ALB EXTERNAL_AGENTS=off, and under ALB emits all 12 stranger probes (401 for /mcp, /api/agent/bridge, /tokens/new, /oauth/token, and forged ALB cookies; 400 for forged x-forwarded-host; 200 for SIGNED_OUT_AT; origin-pinned sign-in redirects for pages and OAuth endpoints); cloudflareProbes enforces refused/200 on /, 404 on agent paths when off, and 401/refused when enabled; frontFacts fails closed on null answers, requires 3xx/4xx for refused (rejecting 200 and 500), prefix-matches redirect locations, and exact-matches status codes.",
    authority: "deploy/live/front.ts",
  },
  arbitrary: Arbitrary.schema(FrontCaseSchema),
  histories: {
    fixedSeeds: [5701, 5702],
    runs: 8,
    fixed: [
      {
        name: "front-alb-signin-pass",
        enters: ["fr:aws", "fr:cf", "fr:facts"],
        history: { alb: true, signInSet: true, members: true, agentsOff: false, answerMode: "all-pass" },
      },
      {
        name: "front-alb-nosignin-wrong-redirect",
        enters: ["fr:aws", "fr:cf", "fr:facts"],
        history: { alb: true, signInSet: false, members: false, agentsOff: true, answerMode: "wrong-redirect" },
      },
      {
        name: "front-noalb-off-wrong-status",
        enters: ["fr:aws", "fr:cf", "fr:facts"],
        history: { alb: false, signInSet: false, members: true, agentsOff: true, answerMode: "wrong-status" },
      },
      {
        name: "front-noalb-on-null-answers",
        enters: ["fr:aws", "fr:cf", "fr:facts"],
        history: { alb: false, signInSet: true, members: false, agentsOff: false, answerMode: "null-answers" },
      },
    ],
  },
  states: ["fr:aws", "fr:cf", "fr:facts"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: (h: FrontHistory, observe) => {
        const bad: string[] = [];
        const check = (name: string, cond: boolean) => {
          if (!cond) bad.push(name);
          return cond;
        };

        const entry = makeAwsEntry(h.agentsOff);
        const signInUrl = h.signInSet ? "https://idp.example.com/oauth2/authorize" : null;
        const awsProbes = frontProbes(entry, h.alb, signInUrl);

        let awsOk = false;
        if (!h.alb) {
          awsOk = h.agentsOff
            ? awsProbes.length == 3 &&
              awsProbes.some((p) => p.id == "front.http-to-https" && p.method == "GET") &&
              awsProbes.some((p) => p.id == "front.mcp" && p.method == "POST" && p.expect == "404") &&
              awsProbes.some((p) => p.id == "front.oauth-metadata" && p.method == "GET" && p.expect == "404")
            : awsProbes.length == 1 && awsProbes[0]!.id == "front.http-to-https" && awsProbes[0]!.method == "GET";
        } else {
          const wantSignIn = h.signInSet ? "redirect https://idp.example.com/" : "redirect (the sign-in could not be read)";
          awsOk =
            awsProbes.length == 12 &&
            awsProbes.some((p) => p.id == "front.http-to-https" && p.method == "GET") &&
            awsProbes.some((p) => p.id == "front.mcp" && p.method == "POST" && p.expect == "401") &&
            awsProbes.some((p) => p.id == "front.mcp-get" && p.method == "GET" && p.expect == "401") &&
            awsProbes.some((p) => p.id == "front.agent-bridge" && p.method == "GET" && p.expect == "401") &&
            awsProbes.some((p) => p.id == "front.tokens-new" && p.method == "POST" && p.expect == "401") &&
            awsProbes.some((p) => p.id == "front.oauth-token" && p.method == "POST" && p.expect == "401") &&
            awsProbes.some((p) => p.id == "front.oauth-authorize" && p.method == "GET" && p.expect == wantSignIn) &&
            awsProbes.some((p) => p.id == "front.oauth-metadata" && p.method == "GET" && p.expect == wantSignIn) &&
            awsProbes.some((p) => p.id == "front.page" && p.method == "GET" && p.expect == wantSignIn) &&
            awsProbes.some(
              (p) =>
                p.id == "front.forged-host" &&
                p.method == "GET" &&
                p.headers?.["x-forwarded-host"] == "audit.example.com" &&
                p.expect == "400"
            ) &&
            awsProbes.some((p) => p.id == "front.signed-out" && p.method == "GET" && p.url.endsWith(SIGNED_OUT_AT) && p.expect == "200") &&
            awsProbes.some(
              (p) =>
                p.id == "front.forged-cookie" &&
                p.method == "GET" &&
                p.headers?.cookie == `${ALB_COOKIE_PREFIX}-0=forged` &&
                p.expect == "401"
            );
        }
        if (check("awsOk", awsOk)) observe("reach", "fr:aws");

        const cfProbes = cloudflareProbes("cf.example.com", h.members, h.agentsOff ? "off" : "oauth");
        const cfPage = cfProbes.find((p) => p.id == "front.page");
        const cfOk =
          cfProbes.some((p) => p.id == "front.http" && p.method == "GET" && p.expect == "refused") &&
          cfPage?.method == "GET" &&
          cfPage?.expect == (h.members ? "refused" : "200") &&
          (h.agentsOff
            ? cfProbes.length == 5 &&
              cfProbes.some((p) => p.id == "front.mcp" && p.method == "POST" && p.expect == "404") &&
              cfProbes.some((p) => p.id == "front.oauth-metadata" && p.method == "GET" && p.expect == "404") &&
              cfProbes.some((p) => p.id == "front.tokens-new" && p.method == "POST" && p.expect == "404")
            : cfProbes.length == 7 &&
              cfProbes.some((p) => p.id == "front.mcp" && p.method == "POST" && p.expect == "401") &&
              cfProbes.some((p) => p.id == "front.mcp-get" && p.method == "GET" && p.expect == "401") &&
              cfProbes.some((p) => p.id == "front.agent-bridge" && p.method == "GET" && p.expect == "401") &&
              cfProbes.some((p) => p.id == "front.tokens-new" && p.method == "POST" && p.expect == "refused") &&
              cfProbes.some((p) => p.id == "front.oauth-token" && p.method == "POST" && p.expect == "refused"));
        if (check("cfOk", cfOk)) observe("reach", "fr:cf");

        // Boundary checks: status 300 counts as redirect & refused; status 2000 does NOT match "200" via prefix!
        const boundFacts = frontFacts(
          [
            { id: "b1", url: "https://a.example.com/", method: "GET", expect: "refused" },
            { id: "b2", url: "https://a.example.com/", method: "GET", expect: "200" },
          ],
          { b1: { status: 300, location: null }, b2: { status: 2000, location: null } }
        );
        check("boundOk", boundFacts[0]!.ok && boundFacts[0]!.observed == "redirect " && !boundFacts[1]!.ok);

        // frontFacts evaluation across status, redirect, refused, and null answers (separately for AWS & CF probes!)
        const evalProbes = (probes: typeof awsProbes) => {
          const answers: Record<string, FrontAnswer | null> = {};
          for (const p of probes) {
            if (h.answerMode == "null-answers") {
              answers[p.id] = null;
            } else if (h.answerMode == "all-pass") {
              if (p.expect == "refused") answers[p.id] = { status: 403, location: null };
              else if (p.expect.startsWith("redirect ")) answers[p.id] = { status: 302, location: `${p.expect.slice(9)}next` };
              else answers[p.id] = { status: Number(p.expect), location: null };
            } else if (h.answerMode == "wrong-redirect") {
              answers[p.id] = p.expect.startsWith("redirect ")
                ? { status: 302, location: "https://evil.example.com/" }
                : { status: 200, location: null };
            } else {
              // wrong-status: 500 must NEVER count as refused (only 3xx/4xx)!
              answers[p.id] = { status: 500, location: null };
            }
          }
          return frontFacts(probes, answers);
        };
        const facts = [...evalProbes(awsProbes), ...evalProbes(cfProbes)];
        let factsOk = facts.length == awsProbes.length + cfProbes.length && facts.every((f) => f.group == "front");
        if (h.answerMode == "null-answers") {
          factsOk &&= facts.every((f) => !f.ok && f.observed == UNREAD);
        } else if (h.answerMode == "all-pass") {
          factsOk &&= facts.every((f) => f.ok);
        } else if (h.answerMode == "wrong-redirect") {
          factsOk &&= facts.filter((f) => f.expected.startsWith("redirect ")).every((f) => !f.ok);
        } else {
          factsOk &&= facts.every((f) => !f.ok && f.observed == "500");
        }
        if (check("factsOk", factsOk)) observe("reach", "fr:facts");

        observe("front", { failed: bad });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "front")?.value;
    return differs("deploy-live-front-probes-safety", "front", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "500-treated-as-refused-caught",
      law: "deploy-live-front-probes-safety",
      history: "front-noalb-off-wrong-status",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "front" ? { ...o, value: { failed: ["factsOk"] } } : o)),
    },
  ],
});

// ============================================================================
// LAW 2: deploy/live/helpers.ts & deploy/live/setup.ts
// ============================================================================

const LiveHelpersCaseSchema = Schema.Struct({
  cbStatus: Schema.Literals([200, 302, 403, 500]),
  cbPath: Schema.Literals(["/_edge/callback", "/oauth2/idpresponse", "/other"]),
  where: Schema.Literals(["cloudflare", "aws"]),
  markedLive: Schema.Boolean,
  concurrency: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(4)),
});
type LiveHelpersHistory = typeof LiveHelpersCaseSchema.Type;

function makeFakePage(bodyText = "Access denied") {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const mainFrame = { id: "main" };
  return {
    mainFrame: () => mainFrame,
    on: (ev: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(ev) ?? [];
      list.push(fn);
      listeners.set(ev, list);
    },
    emit: (ev: string, ...args: unknown[]) => {
      for (const fn of listeners.get(ev) ?? []) fn(...args);
    },
    innerText: async () => bodyText,
    listenerCount: (ev: string) => (listeners.get(ev) ?? []).length,
  };
}

defineOracle({
  id: "deploy.live.helpers-and-setup",
  owns: ["deploy/live/helpers.ts", "deploy/live/setup.ts"],
  law: {
    id: "deploy-live-helpers-and-setup-safety",
    statement:
      "maskLiveUrl and maskCallbackUrl mask sensitive query params (erga-pass, t, code, state) while preserving safe params; watchPage is idempotent per page, records masked nav pending/last doc, caps reqFailed at 4 (80 chars) and pageErrors at 2 (120 chars), and formatPageTrace formats DOM+trace diagnostics; watchCallback flags >=400 responses on /_edge/callback and /oauth2/idpresponse for matching origin only; issuerLanding classifies issuer vs done while rejecting auth-transit paths; frameCssResult enforces rgb(0, 128, 128); removeToken removes by value; runPool bounds active workers to max(1, concurrency); setup.ts refusal/setup() refuse any host not explicitly marked live:true in config.json (never by name), mark() toggles only the target host, loadLive/providerSetting/setupLine build accurate AWS and Cloudflare test-instance configuration strictly inside the provided dir.",
    authority: "deploy/live/helpers.ts, deploy/live/setup.ts",
  },
  arbitrary: Arbitrary.schema(LiveHelpersCaseSchema),
  histories: {
    fixedSeeds: [5703, 5704],
    runs: 8,
    fixed: [
      {
        name: "live-cb403-aws-marked",
        enters: ["lh:mask-and-trace", "lh:callback-and-pool", "lh:setup-guard"],
        history: { cbStatus: 403, cbPath: "/_edge/callback", where: "aws", markedLive: true, concurrency: 2 },
      },
      {
        name: "live-cb500-idpresponse-cf-unmarked",
        enters: ["lh:mask-and-trace", "lh:callback-and-pool", "lh:setup-guard"],
        history: { cbStatus: 500, cbPath: "/oauth2/idpresponse", where: "cloudflare", markedLive: false, concurrency: 0 },
      },
      {
        name: "live-cb200-other-cf-marked",
        enters: ["lh:mask-and-trace", "lh:callback-and-pool", "lh:setup-guard"],
        history: { cbStatus: 200, cbPath: "/other", where: "cloudflare", markedLive: true, concurrency: 3 },
      },
    ],
  },
  states: ["lh:mask-and-trace", "lh:callback-and-pool", "lh:setup-guard"],
  model: () => ({ failed: [] as string[] }),
  targets: [
    {
      name: "real",
      kind: "real",
      drive: async (h: LiveHelpersHistory, observe) => {
        const bad: string[] = [];
        const check = (name: string, cond: boolean) => {
          if (!cond) bad.push(name);
          return cond;
        };

        // 1. URL masking, watchPage (idempotent + caps), traceOf, formatPageTrace, issuerLanding, frameCssResult
        const maskedLive = maskLiveUrl("https://app.example.com/cb?erga-pass=p1&t=tok&code=c1&state=s1&keep=ok#frag");
        const maskedCb = maskCallbackUrl("https://app.example.com/cb?code=secret&state=st&ok=1");
        const maskOk =
          !maskedLive.includes("p1") &&
          !maskedLive.includes("tok") &&
          !maskedLive.includes("c1") &&
          !maskedLive.includes("s1") &&
          maskedLive.includes("erga-pass=<masked>") &&
          maskedLive.includes("keep=ok#frag") &&
          !maskedCb.includes("secret") &&
          !maskedCb.includes("=st") &&
          maskedCb.includes("ok=1") &&
          maskCallbackUrl("not a url") == "not a url";

        const fp = makeFakePage("Blocked by policy");
        const page = fp as unknown as Page;
        const tBefore = traceOf(page);
        const tr1 = watchPage(page);
        const tr2 = watchPage(page); // idempotent: MUST NOT attach duplicate listeners!
        const mf = fp.mainFrame();
        const subFrame = { id: "sub" };

        // Subframe navigation ignored; mainFrame nav tracked & masked!
        fp.emit("request", { isNavigationRequest: () => true, frame: () => subFrame, url: () => "https://sub.example.com/" });
        const subIgnored = tr1.pendingDoc === null;
        fp.emit("request", {
          isNavigationRequest: () => true,
          frame: () => mf,
          url: () => "https://app.example.com/d?t=secret123",
        });
        const pendingMasked = tr1.pendingDoc?.url == "https://app.example.com/d?t=<masked>";
        fp.emit("response", {
          request: () => ({ isNavigationRequest: () => true, frame: () => mf }),
          url: () => "https://app.example.com/d?code=xyz",
          status: () => 200,
          headers: () => ({ "content-length": "512" }),
        });
        for (let i = 0; i < 6; i++) {
          fp.emit("requestfailed", {
            isNavigationRequest: () => i == 0,
            frame: () => mf,
            resourceType: () => "script",
            url: () => `https://app.example.com/a${i}.js?t=sec`,
            failure: () => ({ errorText: "E".repeat(100) }),
          });
        }
        for (let i = 0; i < 4; i++) fp.emit("pageerror", new Error(`${"X".repeat(140)}\nsecond line`));

        const formatted = formatPageTrace(tr1, { readyState: "complete", htmlLen: 1000, hasFrame: true, opacity: "1" }, Date.now());
        const traceOk =
          tBefore === null &&
          tr1 === tr2 &&
          traceOf(page) === tr1 &&
          fp.listenerCount("request") == 1 &&
          subIgnored &&
          pendingMasked &&
          tr1.pendingDoc === null &&
          tr1.lastDoc?.status == 200 &&
          tr1.lastDoc?.url == "https://app.example.com/d?code=<masked>" &&
          tr1.reqFailed.length == 4 &&
          tr1.reqFailed[0]!.err.length == 80 &&
          tr1.pageErrors.length == 2 &&
          tr1.pageErrors[0]!.length == 120 &&
          formatted.includes("dom=complete/1000B/iframe=1") &&
          formatted.includes("opacity=1") &&
          formatted.includes("doc=200(512B)") &&
          formatted.includes("reqfail=[") &&
          formatted.includes("pageerr=[") &&
          formatPageTrace(null, null) == "";

        const landingOk =
          issuerLanding("https://idp.example.com/login", {
            origin: "https://app.example.com",
            issuer: "https://idp.example.com",
            doneAt: "/d/",
          }) == "issuer" &&
          issuerLanding("https://app.example.com/d/doc-1", {
            origin: "https://app.example.com",
            issuer: "https://idp.example.com",
            doneAt: "/d/",
          }) == "done" &&
          issuerLanding("https://app.example.com/auth/username", {
            origin: "https://app.example.com",
            issuer: "https://idp.example.com",
            doneAt: "/d/",
          }) == "done" &&
          issuerLanding("https://app.example.com/_edge/callback?code=1", {
            origin: "https://app.example.com",
            issuer: "https://idp.example.com",
            doneAt: "/",
          }) === null &&
          issuerLanding("https://app.example.com/auth/oidc", {
            origin: "https://app.example.com",
            issuer: "https://idp.example.com",
            doneAt: "/",
          }) === null &&
          issuerLanding(":::bad", { origin: "https://app.example.com", issuer: "https://idp.example.com" }) === null &&
          frameCssResult({ h1Color: "rgb(0, 128, 128)" }).ok === true &&
          frameCssResult({ h1Color: "rgb(0, 0, 0)" }).ok === false;

        if (check("maskOk", maskOk) && check("traceOk", traceOk) && check("landingOk", landingOk)) {
          observe("reach", "lh:mask-and-trace");
        }

        // 2. watchCallback, removeToken, runPool bounded concurrency, liveConcurrency
        const cbPage = makeFakePage("Fallback body");
        const cb = watchCallback(cbPage as unknown as Page, "https://app.example.com");
        // Foreign origin callback MUST be ignored!
        cbPage.emit("response", {
          url: () => "https://other.example.com/_edge/callback",
          status: () => 500,
          text: async () => "foreign",
        });
        const foreignIgnored = !cb.failed();
        cbPage.emit("response", {
          url: () => `https://app.example.com${h.cbPath}`,
          status: () => h.cbStatus,
          text: async () => "Callback   detail",
        });
        await Promise.resolve();
        await Promise.resolve();
        const isWatchedPath = h.cbPath == "/_edge/callback" || h.cbPath == "/oauth2/idpresponse";
        const cbDetail = await cb.detail();
        const cbOk =
          foreignIgnored &&
          cb.failed() === (isWatchedPath && h.cbStatus >= 400) &&
          (isWatchedPath ? cbDetail == ` (callback ${h.cbStatus}: Callback detail)` : cbDetail == " (Fallback body)");

        const toks = ["a", "b", "c"];
        removeToken(toks, "b");
        removeToken(toks, "missing");
        let active = 0;
        let peak = 0;
        const done: number[] = [];
        await runPool(
          Array.from({ length: 6 }, (_, i) => async () => {
            active++;
            peak = Math.max(peak, active);
            await Promise.resolve();
            done.push(i);
            active--;
          }),
          h.concurrency
        );
        const poolOk =
          toks.join(",") == "a,c" &&
          done.length == 6 &&
          peak <= Math.max(1, h.concurrency) &&
          liveConcurrency(true).cleanupConcurrency == 4 &&
          liveConcurrency(false).cleanupConcurrency == 6;

        if (check("cbOk", cbOk) && check("poolOk", poolOk)) {
          observe("reach", "lh:callback-and-pool");
        }

        // 3. deploy/live/setup.ts in isolated scratch dir (NEVER real .erga!)
        const dir = mkdtempSync(join(scratchRoot(), "erga-live-setup-oracle-"));
        try {
          writeConfig(dir, {
            instances: [
              {
                host: "prod.example.com",
                repo: "github.com/acme/erga",
                branch: "main",
                account: "acc-1",
                worker: "erga-prod",
                database: "db-1",
                app: { kind: "domain", zoneName: "example.com", hostname: "prod.example.com" },
                pages: { kind: "zone", zoneName: "pages.example.com" },
                vars: {},
              },
              {
                host: "test.example.com",
                repo: "github.com/acme/erga",
                branch: "main",
                account: "acc-1",
                worker: "erga-test",
                database: "db-2",
                app: { kind: "domain", zoneName: "example.com", hostname: "test.example.com" },
                pages: { kind: "zone", zoneName: "pages.example.com" },
                vars: {},
                ...(h.markedLive ? { live: true as const } : {}),
              },
            ],
          });

          const prodRefused = refusal("prod.example.com", dir);
          const testRefused = refusal("test.example.com", dir);
          const missingRefused = refusal("unknown.example.com", dir);

          // setup() without mark:true refuses unmarked host BEFORE touching Cloudflare credentials!
          let setupRefusedOk = true;
          if (!h.markedLive) {
            try {
              await setup("test.example.com", { members: false, mark: false }, dir);
              setupRefusedOk = false;
            } catch (e) {
              setupRefusedOk = String(e).includes("not marked as a test instance");
            }
          }

          // mark() toggles ONLY target host, leaving prod.example.com untouched!
          mark("test.example.com", !h.markedLive, dir);
          const afterToggle = readConfig(dir);
          const markToggledOk =
            Boolean(entryOf(afterToggle, "test.example.com")?.live) === !h.markedLive && !entryOf(afterToggle, "prod.example.com")?.live;

          // loadLive, providerSetting, setupLine, PEOPLE
          const missingLive = loadLive("test.example.com", dir);
          mkdirSync(join(dir, "live"), { recursive: true });
          const sampleLive = {
            host: "test.example.com",
            mode: "members" as const,
            where: h.where,
            aws: h.where == "aws" ? { profile: "dev", region: "us-west-2", stack: "erga-test", privateMcp: "mcp.internal" } : undefined,
            account: "acc-1",
            issuer: { worker: "erga-live-test", url: "https://erga-live-test.example.workers.dev" },
            client: "erga-live",
            secret: "s",
            password: "p",
            key: "k",
            signingKey: { kid: "live" },
          };
          writeFileSync(join(dir, "live/test.example.com.json"), JSON.stringify(sampleLive));
          const loaded = loadLive("test.example.com", dir);
          const prov = JSON.parse(providerSetting(sampleLive)) as {
            label: string;
            oidc: { issuer: string; authorize: string; token: string; client: string };
          };
          const line = setupLine(sampleLive, "pages.example.com");

          const setupOk =
            PEOPLE.ada.role == "admin" &&
            PEOPLE.bob.role == "user" &&
            PEOPLE.cy.role == "user" &&
            prodRefused != null &&
            prodRefused.includes("--test-instance") &&
            missingRefused != null &&
            (h.markedLive ? testRefused === null : testRefused != null) &&
            setupRefusedOk &&
            markToggledOk &&
            missingLive === null &&
            loaded?.host == "test.example.com" &&
            prov.label == "Test issuer" &&
            prov.oidc.authorize == `${sampleLive.issuer.url}/authorize` &&
            prov.oidc.token == `${sampleLive.issuer.url}/token` &&
            prov.oidc.client == "erga-live" &&
            // AWS: Terraform makes the instance and `register --bootstrap` takes it; `bun erga setup` is Cloudflare's only.
            (h.where == "aws"
              ? line ==
                `Apply deploy/hosts/aws/terraform/ for test.example.com (pages=pages.example.com, issuer=${sampleLive.issuer.url}, client=erga-live (private_agent host=mcp.internal)), export erga_bootstrap, then: bun erga register test.example.com --host aws --profile dev --terraform erga-bootstrap.json --bootstrap`
              : line ==
                `bun erga setup test.example.com --host cloudflare --deploys cloud --auto-deploy commits --sign-in sso --issuer ${sampleLive.issuer.url} --client erga-live --pages pages.example.com`);

          if (check("setupOk", setupOk)) observe("reach", "lh:setup-guard");
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }

        observe("lh", { failed: bad });
      },
    },
  ],
  check: (_h, trace, expected) => {
    const actual = trace.find((o) => o.checkpoint == "lh")?.value;
    return differs("deploy-live-helpers-and-setup-safety", "lh", actual, expected) ?? pass;
  },
  calibrations: [
    {
      name: "unmarked-prod-instance-accepted-caught",
      law: "deploy-live-helpers-and-setup-safety",
      history: "live-cb500-idpresponse-cf-unmarked",
      corrupt: (trace) => trace.map((o) => (o.checkpoint == "lh" ? { ...o, value: { failed: ["setupOk"] } } : o)),
    },
  ],
});
